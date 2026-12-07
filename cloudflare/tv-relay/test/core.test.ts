import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AlertError,
  ConfigError,
  allowOrder,
  checkGuard,
  parseAlert,
  parseSigned,
  planSteps,
  readConfig,
  roundPrice,
  roundSize,
  safeEqual,
  type Alert,
} from "../src/core.ts";

const SECRET = "a-long-random-secret";
const COINS = new Set(["BTC", "xyz:XYZ100"]);
const NOW = Date.parse("2026-12-07T15:00:30Z");
const body = (o: Record<string, unknown>) => JSON.stringify({ secret: SECRET, ...o });
const parse = (o: Record<string, unknown>) => parseAlert(body(o), SECRET, COINS, NOW);
const status = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof AlertError, String(e));
    return e.status;
  }
  assert.fail("expected an AlertError");
};
const alert = (a: Partial<Alert>): Alert => ({ coin: "BTC", action: null, target: null, usd: 0, ...a });

test("safeEqual", () => {
  assert.ok(safeEqual("abc", "abc"));
  assert.ok(!safeEqual("abc", "abd"));
  assert.ok(!safeEqual("abc", "abcd"));
  assert.ok(!safeEqual("abc", ""));
  assert.ok(!safeEqual("", "abc"));
});

test("a good order alert", () => {
  assert.deepEqual(parse({ coin: "BTC", action: " Buy ", usd: 25 }), { coin: "BTC", action: "buy", target: null, usd: 25 });
  assert.deepEqual(parse({ coin: "xyz:XYZ100", target: "short", usd: "40" }), { coin: "xyz:XYZ100", action: null, target: "short", usd: 40 });
  assert.deepEqual(parse({ coin: "BTC", action: "close" }), { coin: "BTC", action: "close", target: null, usd: 0 });
  assert.deepEqual(parse({ coin: "BTC", target: "flat" }), { coin: "BTC", action: null, target: "flat", usd: 0 });
});

test("secret is checked before anything else", () => {
  assert.equal(status(() => parseAlert(JSON.stringify({ secret: "wrong", coin: "BTC", action: "buy", usd: 25 }), SECRET, COINS, NOW)), 403);
  assert.equal(status(() => parseAlert(JSON.stringify({ coin: "DOGE" }), SECRET, COINS, NOW)), 403);
  assert.equal(status(() => parseAlert(JSON.stringify({ secret: 12345 }), SECRET, COINS, NOW)), 403);
});

test("bodies that are not a JSON object", () => {
  assert.equal(status(() => parseAlert("buy BTC", SECRET, COINS, NOW)), 400);
  assert.equal(status(() => parseAlert("[1,2]", SECRET, COINS, NOW)), 400);
  assert.equal(status(() => parseAlert("null", SECRET, COINS, NOW)), 400);
  assert.equal(status(() => parseAlert(body({ pad: "x".repeat(3000) }), SECRET, COINS, NOW)), 413);
});

test("market must be on the list, exactly as written", () => {
  assert.equal(status(() => parse({ coin: "DOGE", action: "buy", usd: 25 })), 400);
  assert.equal(status(() => parse({ coin: "btc", action: "buy", usd: 25 })), 400);
  assert.equal(status(() => parse({ action: "buy", usd: 25 })), 400);
});

test("exactly one of action or target, and only known words", () => {
  assert.equal(status(() => parse({ coin: "BTC", usd: 25 })), 400);
  assert.equal(status(() => parse({ coin: "BTC", action: "buy", target: "long", usd: 25 })), 400);
  assert.equal(status(() => parse({ coin: "BTC", action: "hold", usd: 25 })), 400);
  assert.equal(status(() => parse({ coin: "BTC", target: "sideways", usd: 25 })), 400);
});

test("usd must be a positive, finite number", () => {
  for (const usd of [0, -5, true, null, undefined, "abc", "", "Infinity", [25], { v: 25 }]) {
    assert.equal(status(() => parse({ coin: "BTC", action: "buy", usd })), 400, `usd=${JSON.stringify(usd)}`);
  }
});

test("stale and future alerts are dropped, fresh ones pass", () => {
  assert.equal(parse({ coin: "BTC", action: "buy", usd: 25, time: "2026-12-07T15:00:00Z" }).usd, 25);
  assert.equal(parse({ coin: "BTC", action: "buy", usd: 25, time: "2026-12-07T15:00:00" }).usd, 25); // no zone = UTC
  assert.equal(parse({ coin: "BTC", action: "buy", usd: 25, time: "2026-12-07T10:00:10-05:00" }).usd, 25);
  assert.equal(status(() => parse({ coin: "BTC", action: "buy", usd: 25, time: "2026-12-07T14:58:00Z" })), 409);
  assert.equal(status(() => parse({ coin: "BTC", action: "buy", usd: 25, time: "2026-12-07T15:05:00Z" })), 409);
  assert.equal(status(() => parse({ coin: "BTC", action: "buy", usd: 25, time: "yesterday" })), 400);
});

test("parseSigned is what guards status and reset", () => {
  assert.deepEqual(parseSigned(body({}), SECRET), { secret: SECRET });
  assert.equal(status(() => parseSigned("{}", SECRET)), 403);
});

test("order alerts send one order", () => {
  assert.deepEqual(planSteps(alert({ action: "buy", usd: 25 }), 0), [{ kind: "order", isBuy: true, usd: 25, reduceOnly: false }]);
  assert.deepEqual(planSteps(alert({ action: "sell", usd: 25 }), 60), [{ kind: "order", isBuy: false, usd: 25, reduceOnly: false }]);
});

test("close and flat only act on an open position", () => {
  assert.deepEqual(planSteps(alert({ action: "close" }), 0), []);
  assert.deepEqual(planSteps(alert({ action: "close" }), -30), [{ kind: "close" }]);
  assert.deepEqual(planSteps(alert({ target: "flat" }), 30), [{ kind: "close" }]);
});

test("targets trade the difference", () => {
  assert.deepEqual(planSteps(alert({ target: "long", usd: 50 }), 0), [{ kind: "order", isBuy: true, usd: 50, reduceOnly: false }]);
  assert.deepEqual(planSteps(alert({ target: "long", usd: 50 }), 20), [{ kind: "order", isBuy: true, usd: 30, reduceOnly: false }]);
  assert.deepEqual(planSteps(alert({ target: "long", usd: 25 }), 60), [{ kind: "order", isBuy: false, usd: 35, reduceOnly: true }]);
  assert.deepEqual(planSteps(alert({ target: "long", usd: 50 }), 50), []); // already there
  assert.deepEqual(planSteps(alert({ target: "long", usd: 50 }), 45), []); // gap under the $10 minimum
});

test("a flip closes first, then opens the other side", () => {
  assert.deepEqual(planSteps(alert({ target: "short", usd: 40 }), 40), [
    { kind: "close" },
    { kind: "order", isBuy: false, usd: 40, reduceOnly: false },
  ]);
  assert.deepEqual(planSteps(alert({ target: "long", usd: 5 }), -40), [{ kind: "close" }]); // new side under the minimum
});

test("caps", () => {
  assert.ok(allowOrder(true, 50, 0, 50, 100));
  assert.ok(!allowOrder(true, 50.01, 0, 50, 100)); // over the order cap
  assert.ok(!allowOrder(true, 30, 80, 50, 100)); // would pass the position cap
  assert.ok(allowOrder(false, 30, 120, 50, 100)); // shrinking an oversized position is always allowed
  assert.ok(!allowOrder(false, 30, -80, 50, 100));
});

test("rounding never sends more than asked", () => {
  assert.equal(roundSize(0.00052999, 5), "0.00052");
  assert.equal(roundSize(-1.999, 2), "1.99");
  assert.equal(roundSize(3.7, 0), "3");
  assert.equal(roundPrice(48103.26, 5), "48103");
  assert.equal(roundPrice(3215.678, 4), "3215.7");
  assert.equal(roundPrice(0.0123456, 0), "0.012346");
  assert.equal(roundPrice(123456.7, 5), "123457");
  assert.throws(() => roundPrice(0, 2));
});

const ENV = { HL_ACCOUNT_ADDRESS: "0x" + "ab".repeat(20), HL_SECRET_KEY: "0x" + "11".repeat(32), HL_TV_SECRET: SECRET, COINS: "BTC, ETH" };

test("defaults are the safe side", () => {
  const cfg = readConfig(ENV);
  assert.equal(cfg.isTestnet, true);
  assert.equal(cfg.dryRun, true);
  assert.deepEqual([...cfg.coins], ["BTC", "ETH"]);
  assert.deepEqual([cfg.maxOrderUsd, cfg.maxPositionUsd, cfg.maxLossUsd, cfg.maxSlippageBps], [50, 100, 25, 25]);
  assert.equal(cfg.tradingViewOnly, false);
  assert.equal(cfg.referral, true);
});

test("only the exact word turns orders on", () => {
  assert.equal(readConfig({ ...ENV, DRY_RUN: "false" }).dryRun, false);
  for (const v of ["no", "0", "off", "", "FALSE "]) {
    assert.equal(readConfig({ ...ENV, DRY_RUN: v }).dryRun, v.trim().toLowerCase() !== "false", `DRY_RUN=${JSON.stringify(v)}`);
  }
  assert.equal(readConfig({ ...ENV, HL_REFERRAL: "off" }).referral, false);
  assert.equal(readConfig({ ...ENV, HL_NETWORK: "mainnet" }).isTestnet, false);
});

test("missing or wrong settings are refused, without echoing a secret", () => {
  const bad: Record<string, unknown>[] = [
    { ...ENV, HL_TV_SECRET: "short" },
    { ...ENV, HL_ACCOUNT_ADDRESS: "0x123" },
    { ...ENV, HL_SECRET_KEY: "not-a-key" },
    { ...ENV, COINS: " , " },
    { ...ENV, HL_NETWORK: "main" },
    { ...ENV, MAX_ORDER_USD: "lots" },
    { ...ENV, MAX_ORDER_USD: "5" },
  ];
  for (const env of bad) {
    assert.throws(() => readConfig(env), (e: unknown) => {
      assert.ok(e instanceof ConfigError);
      assert.ok(!e.message.includes(SECRET) && !e.message.includes("11".repeat(32)));
      return true;
    });
  }
  assert.equal(readConfig({ ...ENV, HL_SECRET_KEY: "11".repeat(32) }).key, "0x" + "11".repeat(32)); // 0x is optional
});

test("the loss limit is daily, and a halt stays until reset", () => {
  const first = checkGuard(undefined, 100, "2026-12-07", 25);
  assert.deepEqual(first, { day: "2026-12-07", start: 100, halted: false });
  assert.equal(checkGuard(first, 80, "2026-12-07", 25), first); // down $20: unchanged, nothing to store
  const halted = checkGuard(first, 75, "2026-12-07", 25);
  assert.deepEqual(halted, { day: "2026-12-07", start: 100, halted: true });
  assert.equal(checkGuard(halted, 500, "2026-12-08", 25), halted); // a new day or a deposit does not clear it
  // A new day takes a new start, so yesterday's deposit does not loosen today's limit.
  assert.deepEqual(checkGuard(first, 1100, "2026-12-08", 25), { day: "2026-12-08", start: 1100, halted: false });
});
