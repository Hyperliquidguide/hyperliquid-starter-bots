"""TradingView alert relay: turns a TradingView webhook into a Hyperliquid order.

This is plumbing, not a strategy. It places the orders your own TradingView alerts ask for, inside
limits you set here. Read DISCLAIMER.md.

    python -m bots.tv_webhook --coins BTC,ETH --dry-run
    python -m bots.tv_webhook --coins BTC --max-order-usd 50 --max-position-usd 100

Set a long random secret first (it is read from the environment, never from the command line):

    HL_TV_SECRET=<at least 16 random characters>     # in .env

Then point a TradingView alert's Webhook URL at this server and use a JSON message like:

    {"secret": "<the same secret>", "coin": "BTC", "action": "{{strategy.order.action}}", "usd": 25}

or, to follow a strategy's position (long, short or flat) instead of single orders:

    {"secret": "<the same secret>", "coin": "BTC", "target": "{{strategy.market_position}}",
     "usd": 25, "time": "{{timenow}}"}

Fields:
- secret   required. TradingView cannot send headers, so the secret travels in the message body.
- coin     required. Must be in --coins. HIP-3 markets use their prefix, e.g. "xyz:XYZ100".
- action   "buy", "sell" or "close". Use this or target, not both.
- target   "long", "short" or "flat". The relay trades the difference from your current position.
- usd      order value (action) or position value (target). Not needed for close or flat.
- time     optional ISO timestamp ({{timenow}}). Alerts older than --max-age-seconds are dropped.

What it will not do:
- It refuses a main-wallet key. It only signs with an API wallet, which can trade but cannot withdraw.
- It only trades markets in --coins, and never past --max-order-usd or --max-position-usd.
- It stops for good once equity is down --max-loss-usd from where it started.
- It listens on 127.0.0.1 unless you pass --host. TradingView needs a public HTTPS URL on port
  443, so put a tunnel or a reverse proxy with TLS in front of it. Do not expose plain HTTP.

Every order is an IOC limit within --max-slippage-bps of the mid, so a thin book cannot fill you
far from the price the alert fired at. An order that does not fill is not retried.
"""

from __future__ import annotations

import argparse
import hmac
import json
import logging
import os
import queue
import threading
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Callable

from hlbots import setup_logging
from hlbots.risk import RiskGuard, RiskLimits

log = logging.getLogger("tv_webhook")

MIN_ORDER_USD = 10.0
MIN_SECRET_LENGTH = 16
MAX_BODY_BYTES = 2048
ACTIONS = ("buy", "sell", "close")
TARGETS = ("long", "short", "flat")


class AlertError(ValueError):
    """A webhook body we will not act on. `status` is the HTTP status to answer with."""

    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.status = status


@dataclass(frozen=True)
class Alert:
    coin: str
    action: str | None  # buy, sell, close
    target: str | None  # long, short, flat
    usd: float


@dataclass(frozen=True)
class Step:
    kind: str  # "close" or "order"
    is_buy: bool = False
    usd: float = 0.0
    reduce_only: bool = False


def parse_alert(body: bytes, secret: str, coins: set[str], now: float, max_age: float = 60.0) -> Alert:
    """Validate a webhook body. Raises AlertError for anything we should not trade on."""
    if len(body) > MAX_BODY_BYTES:
        raise AlertError("body too large", 413)
    try:
        data = json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        raise AlertError("body is not JSON") from None
    if not isinstance(data, dict):
        raise AlertError("body must be a JSON object")
    given = data.get("secret")
    if not isinstance(given, str) or not hmac.compare_digest(given.encode(), secret.encode()):
        raise AlertError("bad secret", 403)

    coin = data.get("coin")
    if not isinstance(coin, str) or coin not in coins:
        raise AlertError(f"coin {coin!r} is not in --coins")
    action, target = data.get("action"), data.get("target")
    action = action.strip().lower() if isinstance(action, str) else None
    target = target.strip().lower() if isinstance(target, str) else None
    if (action is None) == (target is None):
        raise AlertError("send exactly one of action or target")
    if action is not None and action not in ACTIONS:
        raise AlertError(f"action must be one of {', '.join(ACTIONS)}")
    if target is not None and target not in TARGETS:
        raise AlertError(f"target must be one of {', '.join(TARGETS)}")

    needs_usd = action in ("buy", "sell") or target in ("long", "short")
    usd = 0.0
    if needs_usd:
        raw = data.get("usd")
        try:
            usd = float("nan") if isinstance(raw, bool) else float(raw)
        except (TypeError, ValueError):
            raise AlertError("usd must be a number") from None
        if not usd > 0 or usd != usd or usd == float("inf"):
            raise AlertError("usd must be a positive number")

    stamp = data.get("time")
    if stamp is not None:
        try:
            sent = datetime.fromisoformat(str(stamp).replace("Z", "+00:00"))
        except ValueError:
            raise AlertError("time must be an ISO timestamp, e.g. {{timenow}}") from None
        if sent.tzinfo is None:
            sent = sent.replace(tzinfo=timezone.utc)
        age = now - sent.timestamp()
        if age > max_age or age < -max_age:
            raise AlertError(f"alert is {age:.0f}s old, limit {max_age:.0f}s", 409)
    return Alert(coin, action, target, usd)


def plan_steps(alert: Alert, position_usd: float, min_usd: float = MIN_ORDER_USD) -> list[Step]:
    """Orders that carry out one alert. position_usd is signed: positive long, negative short."""
    if alert.action == "close" or alert.target == "flat":
        return [Step("close")] if position_usd != 0 else []
    if alert.action in ("buy", "sell"):
        return [Step("order", is_buy=alert.action == "buy", usd=alert.usd)]

    want = alert.usd if alert.target == "long" else -alert.usd
    steps: list[Step] = []
    if position_usd != 0 and (position_usd > 0) != (want > 0):
        steps.append(Step("close"))  # flip: flatten first, so each order stays under the caps
        position_usd = 0.0
    delta = want - position_usd
    if abs(delta) < min_usd:
        return steps  # already there, or the gap is under Hyperliquid's minimum order
    reducing = position_usd != 0 and abs(want) < abs(position_usd)
    steps.append(Step("order", is_buy=delta > 0, usd=abs(delta), reduce_only=reducing))
    return steps


class Relay:
    """Carries out alerts one at a time against one account."""

    def __init__(self, client: Any, guard: RiskGuard, max_slippage_bps: float, cooldown: float):
        self.client = client
        self.guard = guard
        self.max_slippage_bps = max_slippage_bps
        self.cooldown = cooldown
        self._last: dict[str, float] = {}

    def handle(self, alert: Alert) -> str:
        c = self.client
        if not self.guard.check_equity(c.equity()):
            return "halted: loss limit reached, restart the relay to trade again"
        since = time.time() - self._last.get(alert.coin, 0.0)
        if since < self.cooldown:
            return f"skipped: {alert.coin} traded {since:.1f}s ago (cooldown {self.cooldown:.0f}s)"
        mid = c.mid(alert.coin)
        size, _ = c.position(alert.coin)
        position_usd = size * mid
        steps = plan_steps(alert, position_usd)
        if not steps:
            return "nothing to do: the position already matches"
        done = []
        for step in steps:
            if step.kind == "close":
                c.close_position(alert.coin)
                position_usd = 0.0
                done.append("closed")
                continue
            if step.usd < MIN_ORDER_USD:
                done.append(f"skipped ${step.usd:.2f} (under the ${MIN_ORDER_USD:.0f} minimum)")
                continue
            if not self.guard.allow_order(step.is_buy, step.usd, position_usd):
                done.append(f"blocked {'buy' if step.is_buy else 'sell'} ${step.usd:.2f} (over a cap)")
                continue
            px = mid * (1 + self.max_slippage_bps / 10_000 * (1 if step.is_buy else -1))
            c.place_limit(alert.coin, step.is_buy, step.usd / mid, px, tif="Ioc", reduce_only=step.reduce_only)
            position_usd += step.usd if step.is_buy else -step.usd
            done.append(f"{'buy' if step.is_buy else 'sell'} ${step.usd:.2f}")
        self._last[alert.coin] = time.time()
        return ", ".join(done)


def make_server(host: str, port: int, secret: str, coins: set[str], on_alert: Callable[[Alert], None],
                max_age: float = 60.0, allow_ips: set[str] | None = None) -> ThreadingHTTPServer:
    """HTTP server that validates webhooks and hands good ones to on_alert. It answers at once,
    because TradingView gives a webhook about three seconds before it counts it as failed."""

    class Handler(BaseHTTPRequestHandler):
        server_version = "hl-tv-relay"
        sys_version = ""

        def _reply(self, status: int, message: str) -> None:
            body = json.dumps({"ok": status == 200, "message": message}).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self) -> None:  # noqa: N802 (http.server naming)
            self._reply(405, "POST a TradingView alert here")

        def do_POST(self) -> None:  # noqa: N802
            ip = self.client_address[0]
            if allow_ips and ip not in allow_ips:
                log.warning("Rejected %s: not in --allow-ip", ip)
                return self._reply(403, "forbidden")
            try:
                length = int(self.headers.get("Content-Length") or 0)
            except ValueError:
                return self._reply(400, "bad Content-Length")
            if length <= 0 or length > MAX_BODY_BYTES:
                return self._reply(413 if length > MAX_BODY_BYTES else 400, "body must be 1 to 2048 bytes")
            try:
                alert = parse_alert(self.rfile.read(length), secret, coins, time.time(), max_age)
            except AlertError as exc:
                log.warning("Rejected alert from %s: %s", ip, exc)  # the message never includes the secret
                return self._reply(exc.status, str(exc))
            on_alert(alert)
            self._reply(200, "queued")

        def log_message(self, fmt: str, *args: Any) -> None:  # quiet the default per-request stderr line
            log.debug("%s %s", self.client_address[0], fmt % args)

    return ThreadingHTTPServer((host, port), Handler)


def run(args: argparse.Namespace) -> None:
    import eth_account

    from hlbots.client import HLClient
    from hlbots.config import get_settings
    from hlbots.referral import ensure_referral

    settings = get_settings()
    secret = os.environ.get("HL_TV_SECRET", "").strip()
    if len(secret) < MIN_SECRET_LENGTH:
        raise SystemExit(f"Set HL_TV_SECRET in .env to at least {MIN_SECRET_LENGTH} random characters.")
    if eth_account.Account.from_key(settings.secret_key).address.lower() == settings.account_address.lower():
        raise SystemExit(
            "HL_SECRET_KEY is the main wallet key. This relay accepts orders from the network, so it only runs "
            "with an API wallet key, which can trade but cannot withdraw. Run `python -m scripts.setup_wallet`."
        )
    coins = {c.strip() for c in args.coins.split(",") if c.strip()}
    client = HLClient(settings, sorted(coins), dry_run=args.dry_run)
    for coin in coins:
        client.spec(coin)  # fail now, not on the first alert, if a market name is wrong
    log.info("Network: %s | markets: %s | dry-run: %s", settings.network, ", ".join(sorted(coins)), args.dry_run)
    log.info("Referral: %s", ensure_referral(client.exchange, client.info, client.address, settings.referral_code, settings.referral_enabled, settings.is_mainnet))

    guard = RiskGuard(RiskLimits(args.max_order_usd, args.max_position_usd, args.max_loss_usd))
    guard.set_start_equity(client.equity())
    relay = Relay(client, guard, args.max_slippage_bps, args.cooldown)

    alerts: queue.Queue[Alert] = queue.Queue(maxsize=50)

    def enqueue(alert: Alert) -> None:
        try:
            alerts.put_nowait(alert)
        except queue.Full:
            log.error("Dropped an alert for %s: 50 are already waiting", alert.coin)

    def worker() -> None:
        while True:
            alert = alerts.get()
            try:
                log.info("Alert %s %s -> %s", alert.coin, alert.action or f"target {alert.target}", relay.handle(alert))
            except SystemExit as exc:  # the bot library exits on config errors; keep the relay alive
                log.error("Alert for %s failed: %s", alert.coin, exc)
            except Exception:
                log.exception("Alert for %s failed", alert.coin)

    threading.Thread(target=worker, daemon=True).start()
    server = make_server(args.host, args.port, secret, coins, enqueue, args.max_age_seconds, set(args.allow_ip) or None)
    if args.host not in ("127.0.0.1", "localhost", "::1"):
        log.warning("Listening on %s. Anyone who can reach this port can try the secret; put TLS in front of it.", args.host)
    log.info("Listening on http://%s:%d (Ctrl+C to stop)", args.host, args.port)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        log.info("Stopping. Open positions and resting orders are left as they are.")
    finally:
        server.server_close()


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--coins", required=True, help="comma-separated markets this relay may trade, e.g. BTC,ETH,xyz:XYZ100")
    p.add_argument("--host", default="127.0.0.1", help="address to listen on (default: this machine only)")
    p.add_argument("--port", type=int, default=8787)
    p.add_argument("--max-order-usd", type=float, default=50.0, help="largest single order")
    p.add_argument("--max-position-usd", type=float, default=100.0, help="largest position per market")
    p.add_argument("--max-loss-usd", type=float, default=25.0, help="stop for good when equity drops this much")
    p.add_argument("--max-slippage-bps", type=float, default=25.0, help="IOC limit distance from the mid, in basis points")
    p.add_argument("--cooldown", type=float, default=5.0, help="seconds to ignore repeat alerts for the same market")
    p.add_argument("--max-age-seconds", type=float, default=60.0, help="drop alerts whose time field is older than this")
    p.add_argument("--allow-ip", action="append", default=[], help="only accept webhooks from this IP (repeatable)")
    p.add_argument("--dry-run", action="store_true", help="log orders instead of sending them")
    p.add_argument("-v", "--verbose", action="store_true")
    args = p.parse_args()
    setup_logging(args.verbose)
    run(args)


if __name__ == "__main__":
    main()
