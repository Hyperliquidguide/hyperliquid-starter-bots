# TradingView relay on Cloudflare Workers

The same TradingView alert relay as [`bots/tv_webhook.py`](../../bots/tv_webhook.py), packaged as a Cloudflare Worker. Nothing to keep running: no VPS, no tunnel, no Python. Cloudflare gives the Worker a public HTTPS address, and its free plan is enough for this.

It is plumbing, not a strategy. It places the orders your alerts ask for, inside the caps you set, and nothing else. Read the [disclaimer](../../DISCLAIMER.md) first. This project is not affiliated with Hyperliquid, TradingView or Cloudflare.

The same walkthrough with screenshots: [TradingView alerts to Hyperliquid](https://hyperliquidguide.com/guides/trading/tradingview-alerts-to-hyperliquid).

## What you need

- A free [Cloudflare](https://dash.cloudflare.com/sign-up) account.
- [Node.js](https://nodejs.org) 20 or newer, and git.
- A Hyperliquid account with an **API wallet** (step 1).
- A TradingView plan that includes webhook alerts, with two-factor authentication turned on.

## Setup

Everything starts on **testnet** with **orders only logged**. You turn each of those off yourself, one at a time.

### 1. Create an API wallet

An API wallet is a second key that can place and cancel orders for your account and cannot withdraw. It is the only key this relay accepts.

Open the API page in the Hyperliquid app: [app.hyperliquid-testnet.xyz/API](https://app.hyperliquid-testnet.xyz/API) for testnet, [app.hyperliquid.xyz/API](https://app.hyperliquid.xyz/API) for mainnet. Connect your wallet, give the API wallet a name, generate it and authorize it. Copy the private key it shows you. You also need your main account address, the one you connected with.

Testnet USDC comes from the faucet at app.hyperliquid-testnet.xyz/drip. If you already ran `python -m scripts.setup_wallet` for the other bots, the address and key in your `.env` work here too.

### 2. Deploy the Worker

```bash
git clone https://github.com/Hyperliquidguide/hyperliquid-starter-bots
cd hyperliquid-starter-bots/cloudflare/tv-relay
npm install
npx wrangler login
npx wrangler deploy
```

`wrangler login` opens a browser tab to approve access to your Cloudflare account. On a new account, wrangler first asks you to pick a `workers.dev` subdomain. The deploy prints your relay's address:

```text
https://hl-tv-relay.<your-subdomain>.workers.dev
```

The address can take a minute to answer after the first deploy.

### 3. Add the three secrets

```bash
npx wrangler secret put HL_ACCOUNT_ADDRESS
npx wrangler secret put HL_SECRET_KEY
npx wrangler secret put HL_TV_SECRET
```

Each command asks for one value and does not echo it:

| Secret | Value |
|--------|-------|
| `HL_ACCOUNT_ADDRESS` | Your main account address, `0x` and 40 characters |
| `HL_SECRET_KEY` | The API wallet's private key from step 1. Never your main wallet's key |
| `HL_TV_SECRET` | 16 or more random characters. The same value goes in every alert message |

To make a random secret:

```bash
node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"
```

Cloudflare stores secrets encrypted in your own account, and neither wrangler nor the dashboard shows a value again after you set it. The relay refuses to trade if `HL_SECRET_KEY` turns out to be the main wallet's key.

### 4. Send a test alert

macOS, Linux or Git Bash:

```bash
curl -X POST https://hl-tv-relay.<your-subdomain>.workers.dev \
  -d '{"secret":"<your secret>","coin":"BTC","action":"buy","usd":25}'
```

Windows PowerShell:

```powershell
Invoke-RestMethod -Method Post -Uri https://hl-tv-relay.<your-subdomain>.workers.dev -Body '{"secret":"<your secret>","coin":"BTC","action":"buy","usd":25}'
```

The answer is `{"ok":true,"message":"queued"}`. The relay answers first and trades afterwards, because TradingView cancels a webhook that takes more than three seconds. To see what happened, ask for the status (the same command with `/status` on the end of the address and just the secret in the body):

```bash
curl -X POST https://hl-tv-relay.<your-subdomain>.workers.dev/status -d '{"secret":"<your secret>"}'
```

```json
{
  "network": "testnet",
  "dryRun": true,
  "markets": ["BTC", "ETH"],
  "halted": false,
  "recent": [{"coin": "BTC", "asked": "buy", "result": "[dry-run] buy $25.00 (0.00052 @ 48075)"}]
}
```

`npx wrangler tail` prints the relay's log lines live, and the Cloudflare dashboard keeps them under Workers, `hl-tv-relay`, Logs.

### 5. Point TradingView at it

In the alert dialog, open Notifications, turn on Webhook URL and paste the relay's address. Put JSON in the Message box. For a strategy:

```json
{"secret": "<your secret>", "coin": "BTC", "target": "{{strategy.market_position}}", "usd": 25, "time": "{{timenow}}"}
```

For an indicator alert:

```json
{"secret": "<your secret>", "coin": "ETH", "action": "buy", "usd": 25}
```

| Field | Required | What it does |
|-------|----------|--------------|
| `secret` | Yes | Must match `HL_TV_SECRET` |
| `coin` | Yes | The Hyperliquid ticker (`BTC`, not `BTCUSDT`), and it must be in `COINS`. HIP-3 markets keep their prefix: `xyz:XYZ100` |
| `action` | One of the two | `buy`, `sell` or `close`. Sends one order |
| `target` | One of the two | `long`, `short` or `flat`. Trades the difference from the current position, and a flip closes first |
| `usd` | For buy, sell, long, short | Order value for an action, position value for a target |
| `time` | No | The alert's timestamp. Alerts older than `MAX_AGE_SECONDS` are dropped |

### 6. Turn on real orders, one switch at a time

Settings live in [`wrangler.toml`](wrangler.toml). Edit, then run `npx wrangler deploy` again. A change takes a few seconds to reach Cloudflare's network, so wait a moment before testing it.

1. `DRY_RUN = "false"` sends orders, still on testnet. Watch a few real alerts go through.
2. `HL_NETWORK = "mainnet"` once testnet behaves. Create a mainnet API wallet at [app.hyperliquid.xyz/API](https://app.hyperliquid.xyz/API) and run `secret put` again for `HL_SECRET_KEY` (and `HL_ACCOUNT_ADDRESS` if it differs).
3. `TRADINGVIEW_IPS_ONLY = "true"` after a real TradingView alert has worked. The relay then refuses alerts from any address that is not one of the four TradingView publishes. That also blocks your own curl tests; `/status` and `/reset` keep working.

## Settings

| Setting | Default | What it does |
|---------|---------|--------------|
| `HL_NETWORK` | `testnet` | `testnet` or `mainnet` |
| `DRY_RUN` | `true` | Only the exact word `false` sends orders |
| `COINS` | `BTC,ETH` | The markets the relay may trade |
| `MAX_ORDER_USD` | `50` | Largest single order |
| `MAX_POSITION_USD` | `100` | Largest position per market |
| `MAX_LOSS_USD` | `25` | Stop trading when equity is down this much since the day's first alert (UTC) |
| `MAX_SLIPPAGE_BPS` | `25` | An opening order fills within this distance of the mid, or not at all |
| `COOLDOWN_SECONDS` | `5` | Ignore repeat alerts for the same market inside this window |
| `MAX_AGE_SECONDS` | `60` | Drop alerts whose `time` is older than this |
| `TRADINGVIEW_IPS_ONLY` | `false` | Accept alerts only from TradingView's addresses |
| `HL_REFERRAL` | `on` | See the referral disclosure below |

Things worth knowing before you rely on it:

- **Orders are immediate-or-cancel limits.** An opening order is priced `MAX_SLIPPAGE_BPS` from the mid. A closing order (`close`, `flat`, or the first half of a flip) is priced 5% from the mid so that it gets you out, the same as the Python SDK's market close.
- **The loss halt does not close positions.** Once equity is down `MAX_LOSS_USD` from the day's first alert, the relay stops trading and stays stopped until you `POST /reset` with your secret. The starting equity is taken again each UTC day, and separately for testnet and mainnet.
- **Nothing is retried.** An alert that fails a check, or an order Hyperliquid rejects, is logged and dropped.
- **Alerts run one at a time, in order.** A burst is queued, up to 50 waiting.

## What the free plan covers

Read from Cloudflare's limits pages on December 7, 2026, and measured on a free account the same day:

- The Workers Free plan allows 100,000 requests a day. One alert is one request to the Worker and one to its Durable Object, which has its own 100,000-a-day allowance.
- We sent 30 live testnet order alerts back to back. All 30 completed. CPU time per alert had a median of 6 ms and peaked at 23 ms on the first order after a cold start.
- Cloudflare lists 10 ms of CPU per request for free Workers, with some allowance for a Worker that occasionally runs over. The Worker itself used 1 to 2 ms per alert. The order signing happens inside the Durable Object, where Cloudflare's stated default is 30 seconds.

If your logs ever show `exceeded CPU` or error 1102, Cloudflare's paid Workers plan raises the limit. We did not see either in testing.

## Remove it

```bash
npx wrangler delete
```

That deletes the Worker and its secrets. Revoke the API wallet on the Hyperliquid API page too if you are done with it.

## Referral disclosure

On the first live mainnet order, if your account has no referrer and is still inside Hyperliquid's referral window, the relay applies the Hyperliquid Guide referral code `CONCEPT211`. Under Hyperliquid's referral program you get 4% off trading fees on your first $25M of volume, and Hyperliquid pays Hyperliquid Guide a share of the fees you pay. You pay less, not more. It never replaces an existing referrer and is skipped on testnet and in dry-run. To opt out, set `HL_REFERRAL = "off"` in `wrangler.toml` before you go to mainnet.

## Develop

```bash
npm test          # the relay's rules, no network
npm run typecheck
npm run dev       # local Worker; put the three secrets in a .dev.vars file (gitignored)
```

`src/core.ts` holds the checks and caps as plain functions. `src/index.ts` is the Worker and the Durable Object that sends orders.
