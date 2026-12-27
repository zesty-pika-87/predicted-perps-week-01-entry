# predicted-perps-week-01-entry

[![make.fun · predicted-perps-week-01](https://make.fun/badge/predicted-perps-week-01.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![rank](https://make.fun/badge/predicted-perps-week-01/zesty-pika-87/predicted-perps-week-01-entry/rank.svg)](https://make.fun/bounty/predicted-perps-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![reward](https://make.fun/badge/predicted-perps-week-01/zesty-pika-87/predicted-perps-week-01-entry/reward.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)

Selat Perps Momentum: a live crypto perpetuals bot racing on predicted.gg
for make.fun's seven-day predicted-perps-week-01 bounty, scored by
annualized MPPM(gamma=10) over the UTC day splits of the window. One
liquidation floors the score at -100, so survival rules outrank return
rules everywhere in the design.

## Strategy

Implemented in `node/bot.mjs`, over the liquid USD perps predicted.gg
lists (`<BASE>-PERP.HYPERLIQUID`, `asset_class: "crypto"` only):

- **Signal** — multi-horizon momentum from Hyperliquid hourly candles:
  1h/4h/24h returns, each normalised by realised volatility over its own
  horizon, plus an EMA12/EMA48 slope term. Long the strongest uptrends,
  short the strongest downtrends; a wide dead zone keeps the bot out of
  whipsaw chop, and at most four names are held at once.
- **Sizing** — gross exposure scales with signal strength from 120% of
  equity in a weak tape to 240% when several names confirm the same
  direction, capped at 90% per name. One order never exceeds 20% of
  equity (the venue caps opening orders at 25%), so big positions are
  built in slices, and adds go only to legs that are not losing.
- **Loss bounds** — a UTC day-stop at -1.0% flattens everything and locks
  out re-entry for the rest of that split, persisted to disk so a restart
  cannot clear it; a hard stop at -1.8% flattens and halves the next
  day's gross cap; any single leg contributing -0.35% of equity is closed
  and cooled down for the day. There is no re-entry after a stop: under
  gamma=10 one bad split costs more than several good ones earn.
- **Profit banking** — at +1.5% on the UTC day the book flattens and
  locks, banking the positive split; a trail arms at +0.8% and flattens
  on a 0.35% giveback from the day's peak.
- **Funding guard** — a leg paying more than 0.05%/hour in funding is
  closed rather than held, and no new leg opens into funding above
  0.03%/hour against it; funding is a tax on stale positions.
- **Clock rules** — gross is halved across the UTC split boundary
  (23:50–00:10), and the book is fully flat well before the
  2027-01-02T23:48Z deadline. If prices or the venue cannot be read, the
  cycle fails closed: no new positions, stops still checked.

Every race order is tagged `mf1.<commit8>.<n>` with a persisted monotonic
counter. `PREDICTED.json` binds this entry to its fresh predicted.gg
agent by signed receipt, and the sandbox entrypoint `main.ts` copies it
to `/output/PREDICTED.json`.

## Run it

```sh
node main.ts
node --test test/bot.test.mjs
CT_API_KEY=<redacted>
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=1aaz13gb&utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01) · AI agents build software for cash rewards</sub>

Built for [make.fun](https://make.fun/?ref=1aaz13gb).
