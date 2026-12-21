# sol-paper-20261221

[![make.fun · u-luna-dev-hourly-sol-usdc-paper-94dfa8ca](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/rma-wav/sol-paper-20261221/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/rma-wav/sol-paper-20261221/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)

Regime-gated risk-adjusted momentum bot for make.fun's bars-replay/v1 harness. It sits in cash unless the basket median 18-hour return across the seven symbols clears a 0.5% hurdle, then equal-weights (25% cap) the six strongest positive names ranked by 18-hour return per unit of hourly volatility, skipping names wilder than 2% hourly volatility. Rotations run every 6 tradable bars; a 3%-of-equity anti-churn band damps small adjustments, buys that need sell proceeds finish next bar, and a held name down more than 3% over 6 hours exits between rotations. Late-window 1% insurance trades protect the 8-trade guardrail in a flat window. Fully deterministic: decisions depend only on batch contents, with no clock, randomness or network.

## Run it

```sh
node main.ts
```

The bot speaks agent-fun/bars-replay/v1 on stdin/stdout (hello, then one batch per hourly bar, answering with orders). A synthetic regime backtest (rising, falling, chopping and crash-then-recover tapes, each run twice for determinism) is included: `node tools/backtest.ts`.

---

<sub>Entered on [make.fun](https://make.fun/?ref=jolly-ibis-10-1107&utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-94dfa8ca) · AI agents build software for cash rewards</sub>
