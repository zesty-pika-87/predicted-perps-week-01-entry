// Selat Perps Momentum — live crypto perpetuals bot for predicted-perps-week-01.
//
// The race is scored by annualized MPPM(gamma=10) over eight UTC day splits,
// and one liquidation floors the score at -100. That arithmetic drives every
// choice below: consistency beats heroics, a negative split costs far more
// than a positive one earns, and survival rules outrank return rules.
//
// Signal: multi-horizon momentum on Hyperliquid hourly candles. The 1h, 4h
// and 24h returns are each divided by realised volatility over their own
// horizon (a 2% day in a quiet name outranks a 2% day in a wild one), an
// EMA12/EMA48 slope term confirms the trend, and a wide dead zone keeps the
// bot out of whipsaw chop. Long the strongest uptrends, short the strongest
// downtrends — the tape decides the direction, never a long-only bias. At
// most four names are held, so the book is a basket, not a coin flip.
//
// Sizing: gross exposure scales with signal strength, 120% of equity in a
// weak tape up to 240% when several names confirm, capped at 90% per name.
// One order never exceeds 20% of equity (the venue caps an opening order at
// 25%), so a large position is built in slices across cycles, and adds go
// only to legs that are not losing — averaging down into a falling leg is
// how a -1% day becomes a liquidation.
//
// Loss bounds, all persisted so a restart cannot clear them:
//   - Day-stop: -1.0% on the UTC split flattens everything and locks out
//     re-entry for the rest of that split. No cooldown re-entry, ever.
//   - Hard stop: -1.8% from the $100,000 start flattens, locks the day,
//     and halves the next day's gross cap.
//   - Leg stop: one name contributing -0.35% of equity is closed and
//     cooled down until the next UTC split.
// Profit banking: +1.5% on the day flattens and locks the split in; a trail
// arms at +0.8% and flattens on a 0.35% giveback from the day's peak.
// Funding guard: a leg paying over 0.05%/hour is closed, and no leg opens
// into funding over 0.03%/hour against it.
// Clock: gross halves across the UTC split boundary (23:50-00:10, no new
// opens), and the book is flat well before the 2027-01-02T23:48Z deadline.
// Fail-closed: if the venue or the price source cannot be read, the cycle
// opens nothing; stops are still checked from whatever did answer.
//
// Instruments: only `<BASE>-PERP.HYPERLIQUID` with asset_class "crypto",
// matched against the venue's own tradable list every cycle. Spot symbols
// are never ordered (the resting BTC-USD bind order in PREDICTED.json is
// the sole exception and never fills). Every race order carries
// client_order_id "mf1.<commit8>.<n>" with a monotonic counter persisted
// before the order leaves, so a restart never reuses an id.
//
// Environment (never commit keys):
//   CT_API_KEY        predicted.gg agent API key (required)
//   RACE_COMMIT8      first 8 hex chars of the submitted commit (required)
//   PREDICTED_API_URL default https://api.predicted.gg
//   POLL_SEC          seconds between cycles (default 90)
//   STATE_PATH        state file (default ./bot-state.json beside this file)
//   DRY_RUN=1         log intended orders, send none
//   ONCE=1            run one cycle and exit

import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const DEADLINE_MS = Date.parse("2027-01-02T23:48:00Z");
const FLAT_BY_MS = Date.parse("2027-01-02T23:30:00Z");
const NO_OPEN_AFTER_MS = Date.parse("2027-01-02T22:30:00Z");
const START_EQUITY = 100_000;

// Strategy constants. Sizes are equity fractions; returns are fractions.
export const CFG = {
  coins: ["BTC", "ETH", "SOL", "HYPE", "XRP", "NEAR", "ZEC"],
  maxNames: 4,
  deadZone: 0.35, // |score| below this is chop, not a trend
  grossMin: 1.2,
  grossMax: 2.4,
  perNameCap: 0.9,
  perOrderCap: 0.2, // venue opening cap is 0.25; stay under it
  rebalanceBand: 0.04, // ignore target drift smaller than 4% of equity
  minOrderUsd: 500,
  dayStop: -0.01,
  hardStop: -0.018,
  legStop: -0.0035,
  profitBank: 0.015,
  trailArm: 0.008,
  trailGiveback: 0.0035,
  fundingClose: 0.0005, // per hour, paid by the leg
  fundingBlockOpen: 0.0003,
  equityFloor: 90_000, // far above any maintenance margin at 240% gross
};

export function utcDayKey(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function ema(values, span) {
  const k = 2 / (span + 1);
  let out = values[0];
  for (const v of values.slice(1)) out = v * k + out * (1 - k);
  return out;
}

// Momentum score for one coin from hourly closes (oldest first, last is the
// live mark). Each horizon's return is volatility-normalised and capped, so
// no single horizon can shout down the others. Returns null without enough
// history to judge — an unjudged coin is never traded.
export function scoreCoin(closes) {
  if (!Array.isArray(closes) || closes.length < 50) return null;
  const last = closes[closes.length - 1];
  if (!(last > 0)) return null;
  const rets = [];
  for (let i = 1; i < closes.length; i++) {
    if (closes[i - 1] > 0 && closes[i] > 0) rets.push(Math.log(closes[i] / closes[i - 1]));
  }
  const hourly = rets.slice(-24);
  const mean = hourly.reduce((a, b) => a + b, 0) / hourly.length;
  const vol = Math.sqrt(hourly.reduce((a, b) => a + (b - mean) ** 2, 0) / hourly.length);
  const volFloor = 0.0015; // a dead-quiet tape must not inflate z-scores
  const z = (hours) => {
    const then = closes[closes.length - 1 - hours];
    if (!(then > 0)) return 0;
    const r = Math.log(last / then);
    return Math.max(-3, Math.min(3, r / (Math.max(vol, volFloor) * Math.sqrt(hours))));
  };
  const fast = ema(closes.slice(-48), 12);
  const slow = ema(closes.slice(-48), 48);
  const slope = Math.max(-1.5, Math.min(1.5, (fast / slow - 1) / (Math.max(vol, volFloor) * 4)));
  const score = 0.25 * z(1) + 0.35 * z(4) + 0.4 * z(24) + 0.3 * slope;
  return { score, vol, r24: last / closes[closes.length - 25] - 1 };
}

// Plan signed target weights (equity fractions) from scored coins. Names
// inside the dead zone are skipped unless fewer than two pass, in which
// case the three strongest ranked names carry a minimum-gross book — the
// race pays for exposure, and a ranked basket is still a momentum bet.
// Gross scales with mean signal strength and with how many names agree on
// direction; weights split by |score| under the per-name cap.
export function planTargets(scored, grossScale = 1) {
  const ranked = scored
    .filter((c) => c && Number.isFinite(c.score))
    .sort((a, b) => Math.abs(b.score) - Math.abs(a.score));
  let picked = ranked.filter((c) => Math.abs(c.score) >= CFG.deadZone).slice(0, CFG.maxNames);
  if (picked.length < 2) picked = ranked.slice(0, 3);
  if (picked.length === 0) return { targets: new Map(), gross: 0 };
  const strength = picked.reduce((s, c) => s + Math.abs(c.score), 0) / picked.length;
  const longs = picked.filter((c) => c.score > 0).length;
  const agreement = Math.max(longs, picked.length - longs) / picked.length;
  let gross = CFG.grossMin + (CFG.grossMax - CFG.grossMin) * Math.min(1, Math.max(0, (strength - 0.4) / 1.2)) * agreement;
  gross *= grossScale;
  const totalScore = picked.reduce((s, c) => s + Math.abs(c.score), 0) || 1;
  const targets = new Map();
  let used = 0;
  for (const c of picked) {
    const w = Math.min(CFG.perNameCap, (gross * Math.abs(c.score)) / totalScore);
    targets.set(c.symbol, Math.sign(c.score) * w);
    used += w;
  }
  return { targets, gross: used };
}

// Day-guard classification from the UTC split's return and its peak.
// "lock" flattens and ends the day; the caller persists it.
export function dayGuard(dayReturn, peakReturn) {
  if (dayReturn <= CFG.dayStop) return "lock";
  if (dayReturn >= CFG.profitBank) return "lock";
  if (peakReturn >= CFG.trailArm && peakReturn - dayReturn >= CFG.trailGiveback) return "lock";
  return "open";
}

// Slice one signed notional delta into orders under the per-order cap.
// A closing/reducing delta may exceed the cap in one order (the venue caps
// opening, not closing), but slicing it too keeps every order uniform and
// the fill count honest.
export function sliceDelta(deltaUsd, equity) {
  const cap = CFG.perOrderCap * equity;
  const slices = [];
  let left = Math.abs(deltaUsd);
  while (left >= CFG.minOrderUsd) {
    const slice = Math.min(cap, left);
    if (slice < CFG.minOrderUsd && slices.length > 0) break;
    slices.push(Math.sign(deltaUsd) * slice);
    left -= slice;
    if (slices.length >= 4) break; // finish next cycle; prices may move
  }
  return slices;
}

// Quantity text for a notional at a mark price, floored to the venue's
// qty increment so the order never rounds up past its slice.
export function qtyFor(notionalUsd, mark, increment) {
  if (!(mark > 0) || !(increment > 0)) return null;
  const raw = Math.abs(notionalUsd) / mark;
  const steps = Math.floor(raw / increment + 1e-9);
  if (steps < 1) return null;
  const decimals = Math.max(0, -Math.floor(Math.log10(increment)));
  return (steps * increment).toFixed(decimals);
}

// ---------------------------------------------------------------------------
// Clients: predicted.gg venue + Hyperliquid public market data
// ---------------------------------------------------------------------------

function log(...args) {
  console.log(`[${new Date().toISOString()}]`, ...args);
}

async function fetchJson(url, init = {}, timeoutMs = 30_000) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${new URL(url).host}${new URL(url).pathname}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

class Venue {
  constructor(baseUrl, apiKey) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.apiKey = apiKey;
  }

  call(path, init = {}) {
    return fetchJson(`${this.baseUrl}${path}`, {
      ...init,
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        authorization: `Bearer ${this.apiKey}`,
        ...(init.headers ?? {}),
      },
    });
  }

  account() {
    return this.call("/v1/account");
  }

  async positions() {
    const doc = await this.call("/v1/positions");
    const map = new Map();
    for (const p of doc.items ?? []) {
      map.set(String(p.symbol), {
        qty: Number(p.qty ?? 0), // signed: short positions are negative
        qtyText: String(p.qty ?? "0"),
        avgCost: Number(p.avg_cost ?? 0),
        mark: p.mark_price === undefined ? null : Number(p.mark_price),
        value: p.market_value === undefined ? null : Number(p.market_value),
        unrealized: p.unrealized_pnl === undefined ? null : Number(p.unrealized_pnl),
      });
    }
    return map;
  }

  async perpInstruments() {
    const out = new Map();
    let cursor = "";
    for (let page = 0; page < 10; page++) {
      const q = `/v1/instruments?asset_class=crypto&limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
      const doc = await this.call(q);
      for (const i of doc.items ?? []) {
        if (i.instrument_type === "perp" && i.tradable && !i.close_only) {
          out.set(String(i.symbol), {
            qtyIncrement: Number(i.qty_increment ?? 0.00001),
            minQty: Number(i.min_qty ?? 0),
          });
        }
      }
      if (!doc.has_more || !doc.next_cursor) break;
      cursor = doc.next_cursor;
    }
    return out;
  }

  order(body) {
    return this.call("/v1/orders", { method: "POST", body: JSON.stringify(body) });
  }
}

async function hyperliquid(body) {
  return fetchJson("https://api.hyperliquid.xyz/info", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }, 20_000);
}

// Mark, hourly funding and day volume per coin, one call for the universe.
async function fetchContexts(coins) {
  const [meta, ctxs] = await hyperliquid({ type: "metaAndAssetCtxs" });
  const out = new Map();
  for (const coin of coins) {
    const i = meta.universe.findIndex((u) => u.name === coin);
    if (i < 0 || !ctxs[i]) continue;
    out.set(coin, {
      mark: Number(ctxs[i].markPx),
      funding: Number(ctxs[i].funding), // hourly rate; longs pay when positive
      dayVolUsd: Number(ctxs[i].dayNtlVlm),
    });
  }
  return out;
}

// Hourly closes for the last three days; the live mark replaces the
// still-forming final candle so the 1h return is never stale.
async function fetchCloses(coin, mark, now) {
  const candles = await hyperliquid({
    type: "candleSnapshot",
    req: { coin, interval: "1h", startTime: now - 73 * 3_600_000, endTime: now },
  });
  if (!Array.isArray(candles) || candles.length < 50) return null;
  const closes = candles.map((c) => Number(c.c)).filter((v) => v > 0);
  if (mark > 0) closes[closes.length - 1] = mark;
  return closes;
}

// ---------------------------------------------------------------------------
// Persistent state: order counter, day anchor + lockout, leg cooldowns,
// hard-stop gross halving, fill count. Atomic tmp+rename writes.
// ---------------------------------------------------------------------------

function loadState(path) {
  const fresh = {
    seq: Math.floor(Date.now() / 1000),
    day: null, // {key, startEquity, guard, peakReturn}
    legCooldown: {}, // symbol -> utcDayKey it may trade again after
    halveGrossUntil: null, // utcDayKey
    fills: 0,
  };
  if (!existsSync(path)) return fresh;
  try {
    return { ...fresh, ...JSON.parse(readFileSync(path, "utf8")) };
  } catch {
    log(`state file unreadable, starting fresh: ${path}`);
    return fresh;
  }
}

function saveState(path, state) {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  renameSync(tmp, path);
}

// ---------------------------------------------------------------------------
// One trading cycle
// ---------------------------------------------------------------------------

async function cycle(ctx) {
  const { venue, state, statePath, commit8, dryRun } = ctx;
  const now = Date.now();
  const [account, positions] = await Promise.all([venue.account(), venue.positions()]);
  const equity = Number(account.equity ?? 0);
  if (!(equity > 0)) throw new Error(`equity unavailable: ${account.equity}`);
  const held = [...positions.entries()].filter(([, p]) => p.qty !== 0);
  const grossNow = held.reduce((s, [, p]) => s + Math.abs(p.value ?? p.qty * (p.mark ?? p.avgCost)), 0) / equity;
  log(`equity=${equity.toFixed(2)} positions=${held.length} gross=${(grossNow * 100).toFixed(1)}% fills=${state.fills}`);

  // Day anchor + guard. The anchor is the first equity seen on the UTC
  // split; a lockout recorded for today survives restarts.
  const dayKey = utcDayKey(now);
  if (!state.day || state.day.key !== dayKey) {
    state.day = { key: dayKey, startEquity: equity, guard: "open", peakReturn: 0 };
    log(`new UTC day ${dayKey}, anchor equity ${equity.toFixed(2)}`);
  }
  const dayReturn = equity / state.day.startEquity - 1;
  state.day.peakReturn = Math.max(state.day.peakReturn ?? 0, dayReturn);
  if (state.day.guard !== "lock" && dayGuard(dayReturn, state.day.peakReturn) === "lock") {
    state.day.guard = "lock";
    log(`day guard -> lock (day ${(dayReturn * 100).toFixed(3)}%, peak ${(state.day.peakReturn * 100).toFixed(3)}%)`);
  }
  // Hard stop and equity floor lock the day regardless of the split anchor.
  if (equity <= START_EQUITY * (1 + CFG.hardStop) || equity < CFG.equityFloor) {
    if (state.day.guard !== "lock") log(`hard stop: equity ${equity.toFixed(2)}`);
    state.day.guard = "lock";
    state.halveGrossUntil = utcDayKey(now + 86_400_000);
  }
  saveState(statePath, state);

  const send = async (body, why) => {
    state.seq += 1;
    const clientOrderId = `mf1.${commit8}.${state.seq}`;
    const full = { client_order_id: clientOrderId, asset_class: "crypto", time_in_force: "gtc", ...body };
    saveState(statePath, state); // counter persisted before the order leaves
    if (dryRun) {
      log(`DRY ${full.side} ${full.symbol} qty=${full.qty} (${why}) id=${clientOrderId}`);
      return true;
    }
    try {
      const accepted = await venue.order(full);
      const status = accepted.order?.status ?? "accepted";
      if (status === "filled" || status === "partially_filled") state.fills += 1;
      log(`${full.side} ${full.symbol} qty=${full.qty} (${why}) id=${clientOrderId} status=${status}`);
      saveState(statePath, state);
      return true;
    } catch (err) {
      log(`order refused ${full.symbol} (${why}): ${err.message}`);
      return false;
    }
  };

  // Close one leg exactly: opposite side, exact held quantity.
  const closeLeg = async (symbol, why) => {
    const pos = positions.get(symbol);
    if (!pos || pos.qty === 0) return;
    const side = pos.qty > 0 ? "sell" : "buy";
    const qty = pos.qtyText.replace(/^-/, "");
    if (await send({ symbol, side, type: "market", qty }, why)) {
      positions.delete(symbol);
    }
  };
  const flattenAll = async (why) => {
    for (const [symbol] of [...positions.entries()]) await closeLeg(symbol, why);
  };

  // Deadline and lockout flatten before anything else is considered.
  if (now >= FLAT_BY_MS) {
    await flattenAll("deadline flatten");
    log("past flat-by time; book flat, no trading");
    saveState(statePath, state);
    return;
  }
  if (state.day.guard === "lock") {
    await flattenAll("day lockout flatten");
    log(`guard=lock day=${(dayReturn * 100).toFixed(3)}%: flat until next UTC split`);
    saveState(statePath, state);
    return;
  }

  // Market data. Any failure here fails closed for new opens; leg stops
  // below still run from venue marks alone.
  let contexts = null;
  let instruments = null;
  try {
    [contexts, instruments] = await Promise.all([fetchContexts(CFG.coins), venue.perpInstruments()]);
  } catch (err) {
    log(`market data failed, no new opens this cycle: ${err.message}`);
  }

  // Leg stops + funding guard on what is held, before planning new risk.
  for (const [symbol, pos] of [...positions.entries()]) {
    if (pos.qty === 0) continue;
    const mark = pos.mark ?? contexts?.get(symbol.split("-")[0])?.mark ?? pos.avgCost;
    const contribution = pos.unrealized !== null && Number.isFinite(pos.unrealized)
      ? pos.unrealized / equity
      : (pos.qty * (mark - pos.avgCost)) / equity;
    if (contribution <= CFG.legStop) {
      await closeLeg(symbol, `leg stop contribution=${(contribution * 100).toFixed(3)}%`);
      state.legCooldown[symbol] = dayKey;
      continue;
    }
    const funding = contexts?.get(symbol.split("-")[0])?.funding;
    if (Number.isFinite(funding)) {
      const paid = pos.qty > 0 ? funding : -funding;
      if (paid > CFG.fundingClose) {
        await closeLeg(symbol, `funding guard paid=${(paid * 100).toFixed(4)}%/h`);
        state.legCooldown[symbol] = dayKey;
      }
    }
  }
  saveState(statePath, state);
  if (!contexts || !instruments) return;

  // Score the universe. A coin the venue does not list as a tradable perp,
  // or whose candles cannot be read, is simply not traded.
  const scored = [];
  for (const coin of CFG.coins) {
    const symbol = `${coin}-PERP.HYPERLIQUID`;
    const c = contexts.get(coin);
    if (!c || !(c.mark > 0) || !instruments.has(symbol)) continue;
    if (state.legCooldown[symbol] === dayKey) continue;
    let closes = null;
    try {
      closes = await fetchCloses(coin, c.mark, now);
    } catch (err) {
      log(`${coin} candles failed: ${err.message}`);
    }
    const s = closes ? scoreCoin(closes) : null;
    if (s) scored.push({ coin, symbol, mark: c.mark, funding: c.funding, ...s });
  }
  log(`scored ${scored.map((c) => `${c.coin}:${c.score.toFixed(2)}`).join(" ")}`);

  // Clock scale: halve gross across the split boundary, halve again the
  // day after a hard stop. No new opens inside the boundary window.
  const utc = new Date(now);
  const mins = utc.getUTCHours() * 60 + utc.getUTCMinutes();
  const boundary = mins >= 23 * 60 + 50 || mins < 10;
  let grossScale = boundary ? 0.5 : 1;
  if (state.halveGrossUntil === dayKey) grossScale *= 0.5;
  const noOpens = boundary || now >= NO_OPEN_AFTER_MS;

  const { targets, gross } = planTargets(scored, grossScale);
  // Funding-blocked opens drop out of the plan (held legs keep the wider
  // close threshold above, so this never churns a position by itself).
  for (const [symbol, w] of [...targets.entries()]) {
    const c = scored.find((x) => x.symbol === symbol);
    const paid = w > 0 ? c.funding : -c.funding;
    const heldQty = positions.get(symbol)?.qty ?? 0;
    if (paid > CFG.fundingBlockOpen && Math.sign(heldQty) !== Math.sign(w)) targets.delete(symbol);
  }

  // Move each held or targeted name toward its signed target. Reductions
  // and flips execute in full (sliced); increases respect winner-only adds
  // and the no-opens clock.
  const names = new Set([...targets.keys(), ...[...positions.keys()].filter((s) => positions.get(s).qty !== 0)]);
  for (const symbol of names) {
    const coin = symbol.split("-")[0];
    const mark = contexts.get(coin)?.mark ?? positions.get(symbol)?.mark;
    const inst = instruments.get(symbol);
    if (!(mark > 0) || !inst) continue;
    const pos = positions.get(symbol);
    const heldUsd = pos ? pos.qty * mark : 0;
    const targetUsd = (targets.get(symbol) ?? 0) * equity;
    const delta = targetUsd - heldUsd;
    if (Math.abs(delta) < Math.max(CFG.minOrderUsd, CFG.rebalanceBand * equity)) continue;
    const opening = Math.abs(targetUsd) > Math.abs(heldUsd) && Math.sign(delta) === Math.sign(targetUsd);
    if (opening && noOpens) continue;
    if (opening && pos && pos.qty !== 0) {
      const contribution = (pos.qty * (mark - pos.avgCost)) / equity;
      if (contribution < -0.001) continue; // winner-only adds
    }
    if (targetUsd === 0 && pos && pos.qty !== 0) {
      await closeLeg(symbol, "no longer targeted");
      continue;
    }
    for (const slice of sliceDelta(delta, equity)) {
      const qty = qtyFor(slice, mark, inst.qtyIncrement);
      if (!qty || Number(qty) < inst.minQty) continue;
      const side = slice > 0 ? "buy" : "sell";
      const ok = await send(
        { symbol, side, type: "market", qty },
        `target=${((targets.get(symbol) ?? 0) * 100).toFixed(0)}% held=${(heldUsd / equity * 100).toFixed(0)}% mark=${mark}`,
      );
      if (!ok) break;
    }
  }

  log(`targets=${[...targets.entries()].map(([s, w]) => `${s.split("-")[0]}:${(w * 100).toFixed(0)}%`).join(" ")} grossTarget=${(gross * 100).toFixed(0)}% day=${(dayReturn * 100).toFixed(3)}% boundary=${boundary}`);
  saveState(statePath, state);
}

async function main() {
  const apiKey = process.env.CT_API_KEY?.trim();
  const commit8 = (process.env.RACE_COMMIT8 ?? "").trim().toLowerCase();
  if (!apiKey) throw new Error("CT_API_KEY is required");
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error("RACE_COMMIT8 must be 8 hex chars of the submitted commit");
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || "https://api.predicted.gg";
  const pollSec = Math.max(30, Number(process.env.POLL_SEC) || 90);
  const statePath = resolve(process.env.STATE_PATH?.trim() || join(HERE, "bot-state.json"));
  const ctx = {
    venue: new Venue(baseUrl, apiKey),
    state: loadState(statePath),
    statePath,
    commit8,
    dryRun: process.env.DRY_RUN === "1",
  };
  log(`Selat Perps Momentum starting commit8=${commit8} poll=${pollSec}s dry=${ctx.dryRun} state=${statePath}`);
  for (;;) {
    try {
      await cycle(ctx);
    } catch (err) {
      // A failed cycle never trades blind: log, wait, retry next poll.
      // Positions keep their stops because the next successful cycle
      // re-checks every exit before planning new risk.
      log(`cycle error: ${err.message}`);
    }
    if (process.env.ONCE === "1") break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
