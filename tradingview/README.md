# Pine Script templates for the TradingView relay

Three small Pine Script v6 files that send the alert message the relays in this repo expect: [`bots/tv_webhook.py`](../bots/tv_webhook.py) on your own machine, or the [Cloudflare Worker](../cloudflare/tv-relay/) version. Each alert says where the position should be now (`long`, `short` or `flat`), and the relay does the rest inside the caps you set.

They are teaching code with no proven edge. Results in the Strategy Tester say little about live trading. Read the [disclaimer](../DISCLAIMER.md), and run everything on testnet or in dry-run first.

| File | What it is | Use it to |
|---|---|---|
| [`test_signal.pine`](test_signal.pine) | An indicator that alternates between long and flat every few bars | Check the whole path from TradingView to your relay in a few minutes |
| [`target_alerts_indicator.pine`](target_alerts_indicator.pine) | An indicator with an EMA signal block you replace with your own logic | Send alerts from an indicator, with the JSON built in the script |
| [`ema_cross_atr_stop_strategy.pine`](ema_cross_atr_stop_strategy.pine) | A strategy with EMA cross entries and a fixed ATR stop | Send alerts from a strategy, so stops and flips reach the relay too |

## Add one to a chart

1. Open a chart on TradingView, then the **Pine Editor** tab at the bottom.
2. Paste the file's contents over whatever is there and press **Add to chart**. Saving scripts needs a TradingView account.
3. Open the script's settings and fill in **Secret** (the shared secret your relay checks, never a wallet key) and **Market** (the name your relay expects, such as `BTC`). The strategy file has no such inputs: its values go in the alert message instead.

## Create the alert

**Indicators** (`test_signal`, `target_alerts_indicator`): create an alert with Condition set to the indicator and **Any alert() function call**. Leave the Message box alone, because the script writes the message.

**Strategy** (`ema_cross_atr_stop_strategy`): create an alert with Condition set to the strategy and **Order fills only**, then paste this into the Message box as one line with your own values:

```json
{"secret":"your-secret","coin":"BTC","target":"{{strategy.market_position}}","usd":25,"time":"{{timenow}}"}
```

In both cases, tick **Webhook URL** on the Notifications tab and paste your relay's `/tv` address. Webhook alerts need a paid TradingView plan with two-factor authentication turned on.

## Good to know

- Alerts fire when a bar closes, so a signal that appears and disappears inside one bar sends nothing.
- The `time` field lets the relay drop an alert that arrives late or is replayed.
- The secret travels inside the alert message. Anyone who can see your alert can see it, so keep alerts private and change the secret if you ever share a screenshot of one.
- Start with `test_signal` on a 1-minute chart while the relay is in dry-run, and delete that alert when you are done.

The full walkthrough, with screenshots of each TradingView screen: [TradingView alerts to Hyperliquid](https://hyperliquidguide.com/guides/trading/tradingview-alerts-to-hyperliquid).
