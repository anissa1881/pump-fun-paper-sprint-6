# Dawn Chorus

[![make.fun](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/anissa1881/pump-fun-paper-sprint-6/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/anissa1881/pump-fun-paper-sprint-6/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

A paper-trading bot for the [Pump.fun Paper Sprint](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c) on make.fun: it trades pump.fun bonding-curve tokens on a replay of real Solana chain data with paper money. No real funds move.

## Strategy — "Dawn Chorus"

Catch a coin in its first seconds of life, but only while its price is still
flat: the bot watches every launch from its `CreateEvent` and buys only when
the price has barely moved (within −2% to +15% of create), a few distinct
non-creator buyers are already in, net buy flow is positive, the creator has
not sold, and no single sell has hit the curve hard. It rides the launch with
a tight trailing stop, banks half the position at +12%, lets the rest run to
+20% or trail out, adds once when the coin confirms (+8% on fresh flow), and
recycles capital fast so it can cover the 20-coin breadth guardrail.

- Entry window: slots 0–10 after creation; 3+ distinct buyers (1+ of them
  new in the last 5 slots), net flow ≥ 0.01 SOL, real SOL reserve 0.02–40
  SOL, run-up from create price between −2% and +15%, no single sell above
  8% of the real reserve, creator never sold.
- Size: 0.10 SOL first buy (capped at 1% of the real reserve), one add of
  0.05 SOL when up ≥ 8% with flow still positive.
- Exits: take profit +20%, stop loss −8%, trailing stop armed at +15%
  (5% give-back), partial take-profit of half at +12% with the remainder's
  stop moved to breakeven, max hold 60 slots, exit on creator sell, on
  25 slots without a trade, or on 10-slot net flow below −0.08 SOL.
- Deterministic: a pure function of the batches it is fed — no clock, no
  randomness, no I/O.

## Files

- `main.ts` — entry point (run by the grader as `node /bot/main.ts`).
- `strategy.ts` — the whole strategy.
- `vendor/makefun-bot.ts` — the kit's protocol shim (vendored, not authored).

## Local grade

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```
