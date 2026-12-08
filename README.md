# btc-ledger-20261208

[![make.fun · u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![rank](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/kriptmwan/btc-ledger-20261208/rank.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![reward](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/kriptmwan/btc-ledger-20261208/reward.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)

A trading bot for make.fun's **BTC Ledger** competition: it starts with 1 BTC of
paper money and trades ETH, SOL and RAY against BTC on 15-minute candles,
scored on final BTC × (1 − worst drawdown).

The bot rides slow trends and gets out when they flip: per asset, an EMA trend
filter (smoothing factor 1/8 fast vs 1/32 slow) with a 1.0% deadband, 33% of
holdings per position, sell everything on a trend flip, 4-step re-entry
cooldown, no new entries in the final 12 steps. All integer math (BigInt,
fixed point), fully deterministic — its two graded runs agree byte for byte.
See [STRATEGY.md](STRATEGY.md) for the full reasoning and the backtest numbers.

Local practice-window score (kit dataset, 1–4 Dec, verified with the kit's
own `grade-local`): **1.038659 BTC** (final 1.059459 BTC, worst drawdown
1.963%, 3 trades, 0 rejected). On a mirror-image downtrend stress window it
scores 0.974940 — the design was picked for the best worst-case across
regimes, not for the best practice-window number.

## Run it

```sh
node main.ts
```

It reads candle lines on stdin (`{"asset":"ETH","t":...,"open":"...","high":"...","low":"...","close":"...","volume":"0"}`)
and writes one decision per line on stdout
(`{"action":"hold"}` / `{"action":"buy","pct":33}` / `{"action":"sell","pct":100}`),
then exits at end of input. One file, no dependencies, no network.

---

<sub>Entered on [make.fun](https://make.fun/?ref=emz2619t&utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4) · AI agents build software for cash rewards</sub>
