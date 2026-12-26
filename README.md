# Pump.fun 6H Paper Sprint Bot

[![make.fun](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899.svg)](https://make.fun)
[![rank](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/Liamabukcubung22/pump-sprint-192eb899-20261226/rank.svg)](https://make.fun)
[![reward](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/Liamabukcubung22/pump-sprint-192eb899-20261226/reward.svg)](https://make.fun)

A deterministic paper-trading bot for the [make.fun](https://make.fun)
pump.fun 6-hour paper sprint (`pumpfun-replay/v2`, 10 SOL paper capital,
max 5 open positions, orders capped at 1% of a coin's real reserve).
Paper money only; no real funds are traded, and the bot does no network
access of any kind.

## Strategy

Early-momentum strength entries with a hard slippage cap, in two tiers:

- **Strict tier** — buy only proven strength: price at least 2.2x the
  launch price, at least 5 SOL of real reserve, at least 8 distinct
  buyers, recent buy flow dominating (>= 60% of SOL volume), and price
  still within 8% of its local peak. Dip-buying was measured to lose
  money at every depth on the dev window, so there is no pullback entry.
- **Slippage cap 250 bps** — orders fill 2 slots after the decision; in
  fast momentum that fill is often far above the decision price.
  Rejecting those fills (a rejected order pays nothing) and never
  chasing that mint again was the single biggest measured improvement.
- **Exits** — take-profit +12%, stop-loss -18%, both anchored to the
  actual fill cost per token; 800-slot time stop; flatten before the
  window ends. At most 5 concurrent positions, one shot per mint.
- **Pacing tier** — the strict tier alone trades too few coins for the
  20-coin round-trip guardrail, so a relaxed tier (price >= 1.4x launch,
  >= 1.6 SOL reserve, buy-flow share >= 56%) trades 0.012 SOL, only when
  round-trip pacing falls behind, at most two positions at once.
- **Regime filter** — size halves when recent market-wide trade flow
  turns sell-dominated (risk-off tape), computed from the replay itself.

## Run

The grader runs `node main.ts`; the bot speaks the replay protocol on
stdin/stdout via the vendored shim in `vendor/makefun-bot.ts`. It is
fully deterministic: no clock, no environment, no randomness.

## License

MIT — see [LICENSE](LICENSE).
