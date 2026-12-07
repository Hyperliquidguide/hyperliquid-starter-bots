/**
 * The relay's rules, with no network and no Cloudflare APIs, so they can be tested anywhere.
 * Same checks and defaults as the Python relay in ../../bots/tv_webhook.py.
 */

export const MIN_ORDER_USD = 10;
export const MIN_SECRET_LENGTH = 16;
export const MAX_BODY_BYTES = 2048;
/** How far from the mid a closing order may fill. Matches the Python SDK's market close. */
export const CLOSE_SLIPPAGE = 0.05;
/** The addresses TradingView says its webhooks come from (its help page, read 2026-12-07). */
export const TRADINGVIEW_IPS = ["52.89.214.238", "34.212.75.30", "54.218.53.128", "52.32.178.7"];

const ACTIONS = ["buy", "sell", "close"] as const;
const TARGETS = ["long", "short", "flat"] as const;

/** A webhook body we will not act on. `status` is the HTTP status to answer with. */
export class AlertError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

/** A setting that is missing or wrong. The message never contains a secret. */
export class ConfigError extends Error {}

export type Alert = {
  coin: string;
  action: (typeof ACTIONS)[number] | null;
  target: (typeof TARGETS)[number] | null;
  usd: number;
};

export type Step = { kind: "close" } | { kind: "order"; isBuy: boolean; usd: number; reduceOnly: boolean };

/** Compare two strings without stopping at the first difference. */
export function safeEqual(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i % Math.max(y.length, 1)];
  return diff === 0;
}

/** Parse a body that must be a JSON object carrying the right secret. Used by every route. */
export function parseSigned(body: string, secret: string): Record<string, unknown> {
  if (new TextEncoder().encode(body).length > MAX_BODY_BYTES) throw new AlertError("body too large", 413);
  let data: unknown;
  try {
    data = JSON.parse(body);
  } catch {
    throw new AlertError("body is not JSON");
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) throw new AlertError("body must be a JSON object");
  const given = (data as Record<string, unknown>).secret;
  if (typeof given !== "string" || !safeEqual(given, secret)) throw new AlertError("bad secret", 403);
  return data as Record<string, unknown>;
}

/** Validate a webhook body. Throws AlertError for anything we should not trade on. */
export function parseAlert(body: string, secret: string, coins: Set<string>, nowMs: number, maxAgeSeconds = 60): Alert {
  const data = parseSigned(body, secret);

  const coin = data.coin;
  if (typeof coin !== "string" || !coins.has(coin)) throw new AlertError(`coin ${JSON.stringify(coin ?? null)} is not in COINS`);
  const action = typeof data.action === "string" ? data.action.trim().toLowerCase() : null;
  const target = typeof data.target === "string" ? data.target.trim().toLowerCase() : null;
  if ((action === null) === (target === null)) throw new AlertError("send exactly one of action or target");
  if (action !== null && !(ACTIONS as readonly string[]).includes(action)) throw new AlertError(`action must be one of ${ACTIONS.join(", ")}`);
  if (target !== null && !(TARGETS as readonly string[]).includes(target)) throw new AlertError(`target must be one of ${TARGETS.join(", ")}`);

  let usd = 0;
  if (action === "buy" || action === "sell" || target === "long" || target === "short") {
    const raw = data.usd;
    if (typeof raw !== "number" && !(typeof raw === "string" && raw.trim() !== "")) throw new AlertError("usd must be a number");
    usd = Number(raw);
    if (Number.isNaN(usd)) throw new AlertError("usd must be a number");
    if (!(usd > 0) || !Number.isFinite(usd)) throw new AlertError("usd must be a positive number");
  }

  if (data.time !== undefined && data.time !== null) {
    let stamp = String(data.time).trim();
    if (!/(z|[+-]\d\d:?\d\d)$/i.test(stamp)) stamp += "Z"; // no zone given: read it as UTC
    const sent = Date.parse(stamp);
    if (Number.isNaN(sent)) throw new AlertError("time must be an ISO timestamp, e.g. {{timenow}}");
    const age = (nowMs - sent) / 1000;
    if (Math.abs(age) > maxAgeSeconds) throw new AlertError(`alert is ${age.toFixed(0)}s old, limit ${maxAgeSeconds}s`, 409);
  }
  return { coin, action: action as Alert["action"], target: target as Alert["target"], usd };
}

/** Orders that carry out one alert. positionUsd is signed: positive long, negative short. */
export function planSteps(alert: Alert, positionUsd: number, minUsd = MIN_ORDER_USD): Step[] {
  if (alert.action === "close" || alert.target === "flat") return positionUsd !== 0 ? [{ kind: "close" }] : [];
  if (alert.action === "buy" || alert.action === "sell") {
    return [{ kind: "order", isBuy: alert.action === "buy", usd: alert.usd, reduceOnly: false }];
  }
  const want = alert.target === "long" ? alert.usd : -alert.usd;
  const steps: Step[] = [];
  if (positionUsd !== 0 && positionUsd > 0 !== want > 0) {
    steps.push({ kind: "close" }); // flip: flatten first, so each order stays under the caps
    positionUsd = 0;
  }
  const delta = want - positionUsd;
  if (Math.abs(delta) < minUsd) return steps; // already there, or the gap is under Hyperliquid's minimum order
  const reducing = positionUsd !== 0 && Math.abs(want) < Math.abs(positionUsd);
  steps.push({ kind: "order", isBuy: delta > 0, usd: Math.abs(delta), reduceOnly: reducing });
  return steps;
}

/** Caps on one order. An order that shrinks the position is allowed even past the position cap. */
export function allowOrder(isBuy: boolean, usd: number, positionUsd: number, maxOrderUsd: number, maxPositionUsd: number): boolean {
  if (usd > maxOrderUsd + 1e-9) return false;
  const after = positionUsd + (isBuy ? usd : -usd);
  return !(Math.abs(after) > maxPositionUsd + 1e-9 && Math.abs(after) > Math.abs(positionUsd));
}

/** The loss halt's memory: the UTC day, the equity that day's first alert saw, and whether trading is stopped. */
export type Guard = { day: string; start: number; halted: boolean };

/**
 * The loss limit. The starting equity is taken again on the first alert of each UTC day, so a
 * deposit or withdrawal only skews the limit for the rest of that day. A halt does not clear
 * itself: it stays until /reset.
 */
export function checkGuard(prev: Guard | undefined, equity: number, day: string, maxLossUsd: number): Guard {
  if (prev?.halted) return prev;
  const guard = prev && prev.day === day ? prev : { day, start: equity, halted: false };
  return guard.start - equity >= maxLossUsd ? { ...guard, halted: true } : guard;
}

/** Round DOWN to the lot size, so we never send more than intended. */
export function roundSize(size: number, szDecimals: number): string {
  const f = 10 ** szDecimals;
  return (Math.floor(Math.abs(size) * f + 1e-9) / f).toFixed(szDecimals);
}

/** Perp prices: at most 5 significant figures and 6 - szDecimals decimals. Integers are always valid. */
export function roundPrice(px: number, szDecimals: number): string {
  if (!(px > 0)) throw new Error(`price must be positive, got ${px}`);
  if (px >= 1e5) return String(Math.round(px));
  const maxDec = Math.max(6 - szDecimals, 0);
  return String(Number(Number(px.toPrecision(5)).toFixed(maxDec)));
}

// ---------- settings ----------

/** Everything the relay reads from wrangler.toml [vars] and from secrets. */
export type RelayEnv = {
  HL_ACCOUNT_ADDRESS?: string;
  HL_SECRET_KEY?: string;
  HL_TV_SECRET?: string;
  HL_NETWORK?: string;
  HL_REFERRAL?: string;
  HL_REFERRAL_CODE?: string;
  COINS?: string;
  DRY_RUN?: string;
  MAX_ORDER_USD?: string;
  MAX_POSITION_USD?: string;
  MAX_LOSS_USD?: string;
  MAX_SLIPPAGE_BPS?: string;
  COOLDOWN_SECONDS?: string;
  MAX_AGE_SECONDS?: string;
  TRADINGVIEW_IPS_ONLY?: string;
};

export type Config = {
  address: `0x${string}`;
  key: `0x${string}`;
  secret: string;
  isTestnet: boolean;
  dryRun: boolean;
  coins: Set<string>;
  maxOrderUsd: number;
  maxPositionUsd: number;
  maxLossUsd: number;
  maxSlippageBps: number;
  cooldownSeconds: number;
  maxAgeSeconds: number;
  tradingViewOnly: boolean;
  referral: boolean;
  referralCode: string;
};

function num(env: RelayEnv, name: keyof RelayEnv, fallback: number, min = 0): number {
  const raw = env[name];
  if (raw === undefined || String(raw).trim() === "") return fallback;
  const v = Number(raw);
  if (!Number.isFinite(v) || v < min) throw new ConfigError(`${name} must be a number of at least ${min}`);
  return v;
}

/** Read and check the settings. Anything unsafe to guess is an error, and the default is the safe side. */
export function readConfig(env: RelayEnv): Config {
  const secret = (env.HL_TV_SECRET ?? "").trim();
  if (secret.length < MIN_SECRET_LENGTH) {
    throw new ConfigError(`Set the HL_TV_SECRET secret to at least ${MIN_SECRET_LENGTH} random characters: npx wrangler secret put HL_TV_SECRET`);
  }
  const address = (env.HL_ACCOUNT_ADDRESS ?? "").trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) {
    throw new ConfigError("Set the HL_ACCOUNT_ADDRESS secret to your main Hyperliquid account address (0x followed by 40 hex characters)");
  }
  let key = (env.HL_SECRET_KEY ?? "").trim();
  if (/^[0-9a-fA-F]{64}$/.test(key)) key = `0x${key}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) {
    throw new ConfigError("Set the HL_SECRET_KEY secret to your API wallet's private key (64 hex characters)");
  }
  const coins = new Set((env.COINS ?? "").split(",").map((c) => c.trim()).filter(Boolean));
  if (coins.size === 0) throw new ConfigError('Set COINS in wrangler.toml to the markets this relay may trade, e.g. "BTC,ETH"');
  const network = (env.HL_NETWORK ?? "testnet").trim().toLowerCase();
  if (network !== "testnet" && network !== "mainnet") throw new ConfigError('HL_NETWORK must be "testnet" or "mainnet"');
  return {
    address: address as `0x${string}`,
    key: key as `0x${string}`,
    secret,
    isTestnet: network !== "mainnet",
    dryRun: (env.DRY_RUN ?? "true").trim().toLowerCase() !== "false", // only the exact word turns orders on
    coins,
    maxOrderUsd: num(env, "MAX_ORDER_USD", 50, MIN_ORDER_USD),
    maxPositionUsd: num(env, "MAX_POSITION_USD", 100, MIN_ORDER_USD),
    maxLossUsd: num(env, "MAX_LOSS_USD", 25, 1),
    maxSlippageBps: num(env, "MAX_SLIPPAGE_BPS", 25, 0),
    cooldownSeconds: num(env, "COOLDOWN_SECONDS", 5, 0),
    maxAgeSeconds: num(env, "MAX_AGE_SECONDS", 60, 1),
    tradingViewOnly: (env.TRADINGVIEW_IPS_ONLY ?? "false").trim().toLowerCase() === "true",
    referral: (env.HL_REFERRAL ?? "on").trim().toLowerCase() !== "off",
    referralCode: (env.HL_REFERRAL_CODE ?? "CONCEPT211").trim(),
  };
}
