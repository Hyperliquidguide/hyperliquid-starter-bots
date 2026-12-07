"""Offline tests for the TradingView relay. No Hyperliquid network, no keys."""

import json
import threading
import urllib.error
import urllib.request

import pytest

from bots.tv_webhook import Alert, AlertError, Relay, Step, make_server, parse_alert, plan_steps
from hlbots.risk import RiskGuard, RiskLimits

SECRET = "s3cret-s3cret-s3cret"
COINS = {"BTC", "xyz:XYZ100"}
NOW = 1_800_000_000.0


def body(**fields):
    return json.dumps({"secret": SECRET, "coin": "BTC", **fields}).encode()


def test_parse_action_and_target():
    assert parse_alert(body(action="BUY", usd=25), SECRET, COINS, NOW) == Alert("BTC", "buy", None, 25.0)
    assert parse_alert(body(target="flat"), SECRET, COINS, NOW) == Alert("BTC", None, "flat", 0.0)
    assert parse_alert(body(coin="xyz:XYZ100", target="short", usd="40"), SECRET, COINS, NOW).usd == 40.0


@pytest.mark.parametrize("payload, status", [
    (b"not json", 400),
    (b"[1, 2]", 400),
    (json.dumps({"coin": "BTC", "action": "buy", "usd": 25}).encode(), 403),  # no secret
    (json.dumps({"secret": SECRET + "x", "coin": "BTC", "action": "buy", "usd": 25}).encode(), 403),
    (body(coin="DOGE", action="buy", usd=25), 400),  # not in --coins
    (body(action="buy", target="long", usd=25), 400),  # both
    (body(usd=25), 400),  # neither
    (body(action="hodl", usd=25), 400),
    (body(action="buy"), 400),  # usd missing
    (body(action="buy", usd=-5), 400),
    (body(action="buy", usd=True), 400),
    (body(action="buy", usd=float("inf")), 400),
    (b"x" * 5000, 413),
])
def test_parse_rejects(payload, status):
    with pytest.raises(AlertError) as exc:
        parse_alert(payload, SECRET, COINS, NOW)
    assert exc.value.status == status
    assert SECRET not in str(exc.value)


def test_parse_drops_stale_alerts():
    fresh = body(action="buy", usd=25, time="2027-01-15T08:00:00Z")  # exactly NOW
    assert parse_alert(fresh, SECRET, COINS, NOW).action == "buy"
    with pytest.raises(AlertError) as exc:
        parse_alert(fresh, SECRET, COINS, NOW + 300)
    assert exc.value.status == 409
    with pytest.raises(AlertError):
        parse_alert(body(action="buy", usd=25, time="yesterday"), SECRET, COINS, NOW)


def test_plan_single_orders_and_close():
    assert plan_steps(Alert("BTC", "buy", None, 25), 0) == [Step("order", True, 25)]
    assert plan_steps(Alert("BTC", "sell", None, 25), 40) == [Step("order", False, 25)]
    assert plan_steps(Alert("BTC", "close", None, 0), 40) == [Step("close")]
    assert plan_steps(Alert("BTC", "close", None, 0), 0) == []


def test_plan_target_moves_only_the_difference():
    long50 = Alert("BTC", None, "long", 50)
    assert plan_steps(long50, 0) == [Step("order", True, 50)]
    assert plan_steps(long50, 20) == [Step("order", True, 30)]
    assert plan_steps(long50, 48) == []  # $2 gap is under the $10 minimum
    assert plan_steps(long50, 90) == [Step("order", False, 40, reduce_only=True)]
    assert plan_steps(Alert("BTC", None, "flat", 0), -30) == [Step("close")]


def test_plan_target_flip_closes_first():
    assert plan_steps(Alert("BTC", None, "short", 50), 50) == [Step("close"), Step("order", False, 50)]
    assert plan_steps(Alert("BTC", None, "long", 5), -50) == [Step("close")]  # new side under the minimum


class FakeClient:
    def __init__(self, size=0.0, mid=100.0, equity=1000.0):
        self.size, self._mid, self._equity, self.calls = size, mid, equity, []

    def equity(self):
        return self._equity

    def mid(self, coin):
        return self._mid

    def position(self, coin):
        return self.size, self._mid

    def close_position(self, coin):
        self.calls.append(("close", coin))
        self.size = 0.0

    def place_limit(self, coin, is_buy, size, price, tif="Alo", reduce_only=False):
        self.calls.append(("order", coin, is_buy, round(size, 6), round(price, 4), tif, reduce_only))


def relay(client, max_order=50, max_position=100, max_loss=25, cooldown=0.0):
    guard = RiskGuard(RiskLimits(max_order, max_position, max_loss))
    guard.set_start_equity(client.equity())
    return Relay(client, guard, max_slippage_bps=25, cooldown=cooldown)


def test_relay_sends_a_capped_ioc():
    c = FakeClient()
    relay(c).handle(Alert("BTC", "buy", None, 25))
    assert c.calls == [("order", "BTC", True, 0.25, 100.25, "Ioc", False)]


def test_relay_blocks_orders_over_the_caps():
    c = FakeClient()
    assert "blocked" in relay(c).handle(Alert("BTC", "buy", None, 60))  # over max_order_usd
    c2 = FakeClient(size=0.9)  # $90 long, a $25 buy would pass the $100 position cap
    assert "blocked" in relay(c2).handle(Alert("BTC", "buy", None, 25))
    assert c.calls == [] and c2.calls == []


def test_relay_flip_closes_then_opens():
    c = FakeClient(size=0.5)
    relay(c).handle(Alert("BTC", None, "short", 50))
    assert c.calls == [("close", "BTC"), ("order", "BTC", False, 0.5, 99.75, "Ioc", False)]


def test_relay_halts_on_loss_and_respects_cooldown():
    c = FakeClient()
    r = relay(c, cooldown=60)
    r.handle(Alert("BTC", "buy", None, 25))
    assert "skipped" in r.handle(Alert("BTC", "buy", None, 25))
    c._equity = 970.0  # down $30, limit $25
    assert "halted" in r.handle(Alert("BTC", "sell", None, 25))
    assert len(c.calls) == 1


def post(port, payload):
    req = urllib.request.Request(f"http://127.0.0.1:{port}/", data=payload, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=5) as res:
            return res.status, json.loads(res.read())
    except urllib.error.HTTPError as err:
        return err.code, json.loads(err.read())


def test_server_queues_good_alerts_and_rejects_bad_ones():
    got = []
    server = make_server("127.0.0.1", 0, SECRET, COINS, got.append)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    port = server.server_address[1]
    try:
        assert post(port, body(action="buy", usd=25)) == (200, {"ok": True, "message": "queued"})
        status, reply = post(port, body(secret="wrong", action="buy", usd=25))
        assert status == 403 and SECRET not in json.dumps(reply)
        assert post(port, b"x" * 5000)[0] == 413
        assert got == [Alert("BTC", "buy", None, 25.0)]
    finally:
        server.shutdown()
        server.server_close()


def test_server_ip_allowlist():
    got = []
    server = make_server("127.0.0.1", 0, SECRET, COINS, got.append, allow_ips={"203.0.113.9"})
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        assert post(server.server_address[1], body(action="buy", usd=25))[0] == 403
        assert got == []
    finally:
        server.shutdown()
        server.server_close()
