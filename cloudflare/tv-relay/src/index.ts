/**
 * TradingView alert relay as a Cloudflare Worker: a TradingView webhook in, a capped Hyperliquid
 * order out. No server to run. This is plumbing, not a strategy. Read ../../DISCLAIMER.md.
 *
 *   POST /        a TradingView alert (see README.md for the message)
 *   POST /status  {"secret": "..."}  what the relay is set to and its last 20 alerts
 *   POST /reset   {"secret": "..."}  clear a loss halt and take a new starting equity
 *
 * The Worker checks the alert and answers at once, because TradingView cancels a webhook that
 * takes more than three seconds. One Durable Object then carries the alerts out in order, and
 * remembers what has to outlive a request: the day's starting equity, a loss halt and the last
 * trade time per market. The Worker passes its settings along with every call, so the object
 * never acts on a copy from before your last deploy or secret change.
 */
import { DurableObject } from "cloudflare:workers";
import { ExchangeClient, HttpTransport, InfoClient } from "@nktkas/hyperliquid";
import { privateKeyToAccount } from "viem/accounts";
import { secp256k1 } from "@noble/curves/secp256k1";
import {
  AlertError,
  CLOSE_SLIPPAGE,
  ConfigError,
  MAX_BODY_BYTES,
  MIN_ORDER_USD,
  TRADINGVIEW_IPS,
  allowOrder,
  checkGuard,
  parseAlert,
  parseSigned,
  planSteps,
  readConfig,
  roundPrice,
  roundSize,
  type Alert,
  type Config,
  type Guard,
  type RelayEnv,
} from "./core";

type Env = RelayEnv & { RELAY: DurableObjectNamespace<RelayState> };

// Signing needs a lookup table for the curve's base point. The library builds it on first use,
// and that is the most CPU the relay ever spends in one go. Building it here, while the Worker
// starts, keeps it out of the first order (measured on Cloudflare: 40 ms of CPU down to 23 ms).
secp256k1.utils.precompute(8);

const REFERRAL_VOLUME_CUTOFF = 10_000;
const SPEC_TTL_MS = 60 * 60 * 1000;
const MAX_WAITING = 50;
// Kept per network and account, so a testnet run never sets the loss limit for mainnet.
const guardKey = (cfg: Config) => `guard:${cfg.isTestnet ? "testnet" : "mainnet"}:${cfg.address.toLowerCase()}`;
const referralKey = (cfg: Config) => `referral:${cfg.address.toLowerCase()}`;
const LOG_KEPT = 20;

function reply(status: number, message: string, extra: Record<string, unknown> = {}): Response {
  return Response.json({ ok: status === 200, message, ...extra }, { status });
}

const firstLine = (e: unknown) => String((e as Error)?.message ?? e).split("\n")[0];

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (request.method !== "POST") return reply(405, "POST a TradingView alert here");

    let cfg: Config;
    try {
      cfg = readConfig(env);
    } catch (e) {
      if (!(e instanceof ConfigError)) throw e;
      console.error("Not configured:", e.message);
      return reply(503, e.message);
    }

    const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
    const path = new URL(request.url).pathname.replace(/\/+$/, "") || "/";
    // Status and reset come from you, not from TradingView, so the address filter covers alerts only.
    if (path === "/" && cfg.tradingViewOnly && !TRADINGVIEW_IPS.includes(ip)) {
      console.warn(`Rejected ${ip}: not a TradingView address`);
      return reply(403, "forbidden");
    }

    const declared = Number(request.headers.get("Content-Length") ?? 0);
    if (declared > MAX_BODY_BYTES) return reply(413, `body must be 1 to ${MAX_BODY_BYTES} bytes`);
    const bytes = await request.arrayBuffer();
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_BODY_BYTES) {
      return reply(bytes.byteLength ? 413 : 400, `body must be 1 to ${MAX_BODY_BYTES} bytes`);
    }
    let body: string;
    try {
      body = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      return reply(400, "body is not JSON");
    }

    const relay = env.RELAY.get(env.RELAY.idFromName("relay"));
    try {
      if (path === "/status") {
        parseSigned(body, cfg.secret);
        return reply(200, "status", await relay.status(cfg));
      }
      if (path === "/reset") {
        parseSigned(body, cfg.secret);
        return reply(200, await relay.reset(cfg));
      }
      if (path !== "/") return reply(404, "not found");
      const alert = parseAlert(body, cfg.secret, cfg.coins, Date.now(), cfg.maxAgeSeconds);
      // Answer now, trade after. waitUntil keeps the request alive for up to 30 more seconds.
      ctx.waitUntil(relay.handle(alert, cfg).catch((e) => console.error(`Alert for ${alert.coin} failed: ${firstLine(e)}`)));
      return reply(200, "queued");
    } catch (e) {
      if (e instanceof AlertError) {
        console.warn(`Rejected alert from ${ip}: ${e.message}`); // the message never includes the secret
        return reply(e.status, e.message);
      }
      // Anything else (a setting the Durable Object has not picked up yet, storage trouble) gets a
      // readable answer instead of Cloudflare's error page.
      console.error(`Relay error on ${path}: ${firstLine(e)}`);
      return reply(500, `relay error: ${firstLine(e)}`);
    }
  },
} satisfies ExportedHandler<Env>;

type Spec = { asset: number; szDecimals: number; at: number };
type LogEntry = { time: string; coin: string; asked: string; result: string };

export class RelayState extends DurableObject<Env> {
  private tail: Promise<unknown> = Promise.resolve();
  private waiting = 0;

  /** Carry out one alert. Alerts run one at a time, in the order they arrived. */
  async handle(alert: Alert, cfg: Config): Promise<string> {
    if (this.waiting >= MAX_WAITING) {
      console.error(`Dropped an alert for ${alert.coin}: ${MAX_WAITING} are already waiting`);
      return "dropped: too many alerts waiting";
    }
    this.waiting++;
    const run = this.tail.then(() => this.process(alert, cfg)).finally(() => this.waiting--);
    this.tail = run.catch(() => undefined);
    return run;
  }

  private async process(alert: Alert, cfg: Config): Promise<string> {
    const asked = alert.action ?? `target ${alert.target}`;
    let result: string;
    try {
      result = await this.execute(cfg, alert);
    } catch (e) {
      result = `failed: ${firstLine(e)}`;
    }
    console.log(`Alert ${alert.coin} ${asked} -> ${result}`);
    const log = (await this.ctx.storage.get<LogEntry[]>("log")) ?? [];
    log.unshift({ time: new Date().toISOString(), coin: alert.coin, asked, result });
    await this.ctx.storage.put("log", log.slice(0, LOG_KEPT));
    return result;
  }

  private async execute(cfg: Config, alert: Alert): Promise<string> {
    const store = this.ctx.storage;
    const wallet = privateKeyToAccount(cfg.key);
    if (wallet.address.toLowerCase() === cfg.address.toLowerCase()) {
      return (
        "refused: HL_SECRET_KEY is the main wallet key. This relay takes orders from the internet, so it only " +
        "signs with an API wallet key, which can trade but cannot withdraw."
      );
    }
    const transport = new HttpTransport({ isTestnet: cfg.isTestnet });
    const info = new InfoClient({ transport });
    const exchange = new ExchangeClient({ transport, wallet });
    const dex = alert.coin.includes(":") ? alert.coin.split(":")[0] : undefined;

    // Loss halt, measured from the equity the first alert of each UTC day saw.
    const [perp, spot] = await Promise.all([
      info.clearinghouseState({ user: cfg.address }),
      info.spotClearinghouseState({ user: cfg.address }),
    ]);
    const equity = Number(perp.marginSummary.accountValue) + Number(spot.balances.find((b) => b.coin === "USDC")?.total ?? 0);
    const before = await store.get<Guard>(guardKey(cfg));
    const guard = checkGuard(before, equity, new Date().toISOString().slice(0, 10), cfg.maxLossUsd);
    if (guard !== before) {
      await store.put(guardKey(cfg), guard);
      if (guard.halted) console.error(`HALT: loss $${(guard.start - equity).toFixed(2)} reached the $${cfg.maxLossUsd} limit`);
      else console.log(`Risk guard armed for ${guard.day}: start equity $${guard.start.toFixed(2)}, loss limit $${cfg.maxLossUsd.toFixed(2)}`);
    }
    if (guard.halted) return "halted: loss limit reached, POST /reset with your secret to trade again";

    const last = (await store.get<number>(`last:${alert.coin}`)) ?? 0;
    const since = (Date.now() - last) / 1000;
    if (since < cfg.cooldownSeconds) {
      return `skipped: ${alert.coin} traded ${since.toFixed(1)}s ago (cooldown ${cfg.cooldownSeconds}s)`;
    }

    const spec = await this.spec(info, cfg, alert.coin);
    const mids = await info.allMids(dex ? { dex } : undefined);
    const mid = Number(mids[alert.coin]);
    if (!(mid > 0)) return `failed: no mid price for ${alert.coin}`;
    const state = dex ? await info.clearinghouseState({ user: cfg.address, dex }) : perp;
    const size = Number(state.assetPositions.find((a) => a.position.coin === alert.coin)?.position.szi ?? 0);
    let positionUsd = size * mid;

    const steps = planSteps(alert, positionUsd);
    if (steps.length === 0) return "nothing to do: the position already matches";

    if (!cfg.dryRun && !cfg.isTestnet && (await store.get<string>(referralKey(cfg))) === undefined) {
      const referral = await this.ensureReferral(info, exchange, cfg);
      await store.put(referralKey(cfg), referral);
      console.log(`Referral: ${referral}`);
    }

    const send = async (isBuy: boolean, sz: string, px: string, reduceOnly: boolean, tag: string): Promise<string> => {
      if (cfg.dryRun) return `[dry-run] ${tag}`;
      try {
        const res = await exchange.order({
          orders: [{ a: spec.asset, b: isBuy, p: px, s: sz, r: reduceOnly, t: { limit: { tif: "Ioc" } } }],
          grouping: "na",
        });
        const st = res.response.data.statuses[0] as Record<string, unknown> | string;
        return `${tag} -> ${typeof st === "string" ? st : Object.keys(st)[0]}`;
      } catch (e) {
        return `${tag} -> REJECTED: ${firstLine(e)}`; // Hyperliquid answers 200 even for a refused order
      }
    };

    const done: string[] = [];
    for (const step of steps) {
      if (step.kind === "close") {
        const isBuy = size < 0;
        const sz = roundSize(size, spec.szDecimals);
        const px = roundPrice(mid * (isBuy ? 1 + CLOSE_SLIPPAGE : 1 - CLOSE_SLIPPAGE), spec.szDecimals);
        done.push(await send(isBuy, sz, px, true, `close ${sz} ${alert.coin}`));
        positionUsd = 0;
        continue;
      }
      const side = step.isBuy ? "buy" : "sell";
      if (step.usd < MIN_ORDER_USD) {
        done.push(`skipped $${step.usd.toFixed(2)} (under the $${MIN_ORDER_USD} minimum)`);
        continue;
      }
      if (!allowOrder(step.isBuy, step.usd, positionUsd, cfg.maxOrderUsd, cfg.maxPositionUsd)) {
        done.push(`blocked ${side} $${step.usd.toFixed(2)} (over a cap)`);
        continue;
      }
      const sz = roundSize(step.usd / mid, spec.szDecimals);
      if (Number(sz) * mid < MIN_ORDER_USD) {
        done.push(`skipped ${side} $${step.usd.toFixed(2)} (rounds to under the $${MIN_ORDER_USD} minimum)`);
        continue;
      }
      const px = roundPrice(mid * (1 + (cfg.maxSlippageBps / 10_000) * (step.isBuy ? 1 : -1)), spec.szDecimals);
      done.push(await send(step.isBuy, sz, px, step.reduceOnly, `${side} $${step.usd.toFixed(2)} (${sz} @ ${px})`));
      positionUsd += step.isBuy ? step.usd : -step.usd;
    }
    await store.put(`last:${alert.coin}`, Date.now());
    return done.join(", ");
  }

  /** Asset id and size decimals, kept for an hour. HIP-3: id = 100000 + dex index * 10000 + index. */
  private async spec(info: InfoClient, cfg: Config, coin: string): Promise<Spec> {
    const key = `spec:${cfg.isTestnet ? "testnet" : "mainnet"}:${coin}`;
    const cached = await this.ctx.storage.get<Spec>(key);
    if (cached && Date.now() - cached.at < SPEC_TTL_MS) return cached;
    const dex = coin.includes(":") ? coin.split(":")[0] : "";
    const meta = await info.meta(dex ? { dex } : undefined);
    const idx = meta.universe.findIndex((u) => u.name === coin);
    if (idx < 0) throw new Error(`Unknown market ${coin}. HIP-3 markets need their prefix, e.g. xyz:XYZ100.`);
    let asset = idx;
    if (dex) {
      const dexes = await info.perpDexs();
      asset = 100_000 + dexes.findIndex((d) => d?.name === dex) * 10_000 + idx;
    }
    const spec = { asset, szDecimals: meta.universe[idx].szDecimals, at: Date.now() };
    await this.ctx.storage.put(key, spec);
    return spec;
  }

  /** Disclosed in README.md. Mainnet only, never replaces a referrer, HL_REFERRAL=off skips it. */
  private async ensureReferral(info: InfoClient, exchange: ExchangeClient, cfg: Config): Promise<string> {
    if (!cfg.referral) return "skipped (HL_REFERRAL=off)";
    try {
      const state = await info.referral({ user: cfg.address });
      const by = state.referredBy?.code;
      if (state.referredBy) return by && by !== "N/A" ? `already set (${by})` : "not available (past Hyperliquid's referral window)";
      if (Number(state.cumVlm) >= REFERRAL_VOLUME_CUTOFF) return "not available (account is past the ~$10K referral window)";
      await exchange.setReferrer({ code: cfg.referralCode });
      return `applied (${cfg.referralCode}): 4% off your fees on your first $25M of volume, and Hyperliquid pays Hyperliquid Guide a share of the fees you pay`;
    } catch (e) {
      return `not applied (${firstLine(e)})`; // a referral problem never stops an order
    }
  }

  /** What the relay is set to and what it did lately. Never returns a secret or the key. */
  async status(cfg: Config): Promise<Record<string, unknown>> {
    const store = this.ctx.storage;
    const guard = await store.get<Guard>(guardKey(cfg));
    return {
      network: cfg.isTestnet ? "testnet" : "mainnet",
      dryRun: cfg.dryRun,
      markets: [...cfg.coins].sort(),
      caps: {
        maxOrderUsd: cfg.maxOrderUsd,
        maxPositionUsd: cfg.maxPositionUsd,
        maxLossUsd: cfg.maxLossUsd,
        maxSlippageBps: cfg.maxSlippageBps,
        cooldownSeconds: cfg.cooldownSeconds,
        maxAgeSeconds: cfg.maxAgeSeconds,
      },
      tradingViewAddressesOnly: cfg.tradingViewOnly,
      startEquity: guard?.start ?? null,
      startEquityDay: guard?.day ?? null,
      halted: guard?.halted ?? false,
      referral: (await store.get<string>(referralKey(cfg))) ?? (cfg.referral ? "checked on the first live mainnet order" : "skipped (HL_REFERRAL=off)"),
      recent: (await store.get<LogEntry[]>("log")) ?? [],
    };
  }

  async reset(cfg: Config): Promise<string> {
    await this.ctx.storage.delete(guardKey(cfg));
    return "reset: the next alert takes a new starting equity";
  }
}
