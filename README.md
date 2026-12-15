# Slow-Cross Confirmation Bot — Pump.fun 6H Paper Trading Sprint

[![make.fun bounty](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/rsronihasan5/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5-entry/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/rsronihasan5/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5-entry/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)

A deterministic paper-trading bot for the [make.fun](https://make.fun)
Pump.fun 6H Paper Trading Sprint (`agent-fun/replay/v2`, entrypoint
`main.ts`, Node 22, no dependencies).

## What the dev data showed

Backtesting on the kit's frozen dev window (128,058 events, 1,222
mints) killed the obvious strategies: momentum chasing, dip buying,
surge following and smart-wallet copying all lost money after the
2-slot execution latency and the 1.25%-per-side fees. One pattern
survived: coins that take at least 30 slots to first cross 1.2 SOL of
real reserves are growing organically, while instant crossings are
dev/bundle driven and dump into late buyers.

## Strategy

- **Slow-cross sleeve.** Record each coin's first crossing of 1.2 SOL
  real reserves. If it took 30–3000 slots from creation, wait 200
  slots; if the price still holds ≥ 95% of the crossing price and at
  least 3 distinct buyers were recently active, buy the maximum the
  1%-of-real-reserve order cap allows.
- **Runner adds.** Pyramid a slow-cross position that is up ≥ 15%
  with ≥ 6 SOL real reserves, one capped order at a time, up to
  0.9 SOL of cost — the entry cap on a young coin is only ~0.012 SOL,
  so size has to be built as the coin proves itself.
- **Quota sleeve.** The guardrail needs ≥ 0.01 SOL round trips on
  ≥ 20 coins; slow-cross entries are too rare alone. When round trips
  lag the elapsed clock, take small 0.016 SOL trades in liquid,
  buy-pressured coins with tight exits.
- **Exits.** Laddered take-profits (+50% sells 35%, +180% sells 40%
  of the remainder), a trailing stop after a +45% run, a −10% hard
  stop, a stale exit, and an immediate exit near bonding-curve
  completion. A drawdown guard halts new slow-cross entries at −30%
  equity drawdown (the bar allows −50%).

No randomness, no wall clock, no network: identical input produces
byte-identical orders.

## Run

The harness speaks newline-delimited JSON on stdin/stdout
(hello, batch…, done; one reply per batch):

```sh
node main.ts
```
