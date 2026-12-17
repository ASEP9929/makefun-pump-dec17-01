# Dip-and-Bounce Paper Bot

![bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)
![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/ASEP9929/makefun-pump-dec17-01/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/ASEP9929/makefun-pump-dec17-01/reward.svg)

Entry for [Pump.fun 6H Paper Sprint (Dec 17)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
on make.fun: a deterministic paper-trading bot for the `pumpfun-replay/v2`
harness (10 SOL paper capital, at most 5 open positions, orders capped at
100 bps of a coin's real SOL reserve, 2-slot latency, ~125 bps fees a side).

## Strategy

Chasing a vertical bonding-curve move usually means providing exit liquidity
to earlier buyers. This bot instead buys the first sharp pullback in a coin
that has already proven broad demand:

- **Proven demand:** real SOL reserve in a mid range (enough to matter, far
  from graduation), dozens of trades, and at least ten distinct buyers.
- **A real dip:** price 16–48% below its peak, with the peak at least a few
  seconds old — a pullback, not a collapse, and the creator has not sold.
- **Flow returning:** several fresh buys in the last few seconds outweigh
  fresh sells, and price has stopped making new lows.
- **Small clips:** each buy is a fraction of a SOL, inside the reserve cap,
  never all-in; fresh mints are preferred so the book stays diversified
  across well over 20 coins.
- **Mechanical exits:** bank a modest bounce at take-profit, trail once
  ahead, cut at a hard stop, leave on sell-flow reversal or reserve drain,
  and time out stale positions. Round-trip fees are ~2.6%, so every exit
  level sits well beyond break-even.

The bot is a single dependency-free `main.ts` speaking newline-delimited
JSON (`hello` / `batch` / `orders`, keyed by `slot`): no clock, no
randomness, no network, so two runs produce identical action logs.

## Run

```sh
node main.ts
```

It reads harness messages on stdin and writes one reply per batch on stdout.
