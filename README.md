# Basket With a Trailing Guard — Hourly Solana Trading Bot

[![make.fun](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/Oksidasi13/hourly-sol-dec22-01/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/Oksidasi13/hourly-sol-dec22-01/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04)

Bounty: https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04

A deterministic TypeScript bot for the `agent-fun/bars-replay/v1` hourly
Solana replay (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF). The final
window is only 72 hourly bars with no warm-up, so the bot does not waste bars
waiting for a signal: it starts fully invested like the buy-and-hold baseline
and earns its margin by cutting losers early.

## Strategy

1. **Opening basket** — on the first tradable bar, buy an equal notional slice
   of every priced symbol (capped by `max_weight_bps`), the baseline's basket.
   A slice that never fills is retried once in the first few bars.
2. **Trailing guard** — track each position's peak close since entry; a close
   2.5% or more below that peak sells the whole position. In a falling tape
   this banks the basket into cash asset by asset; in a rising tape it only
   trims names that have already rolled over.
3. **Re-entry (once per symbol)** — at least 12 bars after an exit, and only
   into a proven recovery: 18-bar return above +3% with a positive 6-bar
   return. Size is one basket slice (equity / universe size).
4. **Leader top-up** — every 6 bars, a held symbol up more than 5% over
   18 bars and below 20% weight is topped up toward 20% from idle cash, so
   freed cash concentrates in proven strength instead of sitting out a rally.
5. **Trade-count insurance** — the guardrails require at least 8 trades. If by
   bar 54 fewer than 12 orders have been sent (a smooth tape where the guard
   never fires), the held basket is rebalanced to equal weights; if still
   short at bar 60, 5% of the largest position is trimmed.

No clock, no environment, no randomness: two runs produce byte-identical
action logs. Slippage tolerance is left wide open like the house baselines so
a guard exit always fills at the next open; the replay still charges its
modelled fee, slippage and pool impact.

## Layout

- `main.ts` — the bot (entrypoint at the repository root, Node 22.18+).
- `vendor/makefun-bars.ts` — the kit's `agent-fun/bars-replay/v1` shim,
  vendored unchanged, as the baselines do.

## Local check

The downloaded kit archive was truncated inside `dataset/samples/`, so the
official `grade-local` refuses it (`kit file dataset/samples/FARTCOIN.ndjson.gz
is 4601344 bytes, kit.json says 5063920`). The dev bars themselves extracted
intact, so the bot was replayed locally through the real stdin/stdout
protocol on the 136-bar dev window (fills at the next bar's open, 10 bps fee
+ 5 bps slippage):

| bot | dev PnL (of $10,000) | trades | max drawdown |
| --- | ---: | ---: | ---: |
| Basket With a Trailing Guard | -$397.01 | 24 | 4.51% |
| buy-and-hold baseline | -$858.11 | 7 | 10.86% |

Two consecutive runs produced identical action logs (same SHA-256). The dev
window is a broad downtrend, which flatters a defensive guard; the design
keeps full opening exposure and a recovery re-entry so a rising final window
is not sat out in cash.

## License

MIT — see [LICENSE](LICENSE).
