# Overhang Staircase III: dispersed probes, pyramid adds, trailing exit

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/indra260/pump-paper-dec14-1214/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/indra260/pump-paper-dec14-1214/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

A deterministic paper-trading bot for make.fun's `pumpfun-forward-6h`
template, ranked by net PnL. Paper money only; no real funds traded.

## How it trades

- **Dispersed probes.** A young mint (real reserve 0.8–3.25 SOL) earns a
  0.03 SOL probe only when buying is already spread out: at least 9 unique
  buyers, the largest buyer at most 45% of net bought, sell share at most
  45%, at least 1 SOL of buy velocity inside 300 slots, and the creator has
  not started dumping. One whale's overhang is the thing we refuse to fund.
- **Pyramid adds.** Every +18% price leg earns an add 4x the previous
  ticket, up to 5 adds and 1.6 SOL total per mint, always inside the
  1%-of-real-reserve order cap. Size follows proof, never hope.
- **Mechanical exits.** Hard stop at -6% versus average cost, a fast
  scratch after 200 slots when a probe never confirms +15%, immediate exit
  on a creator sell of 0.4 SOL or any whale sell of 1.2 SOL, and a 30%
  trailing stop (24% after the peak doubles cost) armed at +40%. There is
  no fixed take-profit: the right tail pays for the scratches.
- **Pace governor.** The guardrail needs round trips on 20+ coins in the
  6-hour final. The strict shape gets the first half of each 6-hour block
  untouched; after that, if the projected pace falls short of 24 round
  trips, the entry shape loosens in two steps and loosened probes are sized
  near the 0.01 SOL guardrail minimum, so filling the funnel costs a
  little bleed instead of a full ticket on a weaker mint. Mints that pass
  the strict shape always get the full probe.

## Layout

- `main.ts` — the whole strategy, written for this competition.
- `vendor/makefun-bot.ts` — the kit's TypeScript SDK shim, vendored as the
  kit instructs.
- `LICENSE` — MIT.

Run by the grader as `node main.ts` on Node 22.18 or later. Deterministic:
no randomness, no clock reads, no network — the same event stream always
produces the same orders.
