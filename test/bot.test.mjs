// Unit tests for Selat Perps Momentum's pure strategy functions.
// Run: node --test test/bot.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import { CFG, dayGuard, planTargets, qtyFor, scoreCoin, sliceDelta, utcDayKey } from "../node/bot.mjs";

const ramp = (n, step, start = 100) =>
  Array.from({ length: n }, (_, i) => start * (1 + step) ** i);

test("scoreCoin signs a steady uptrend positive and a downtrend negative", () => {
  assert.ok(scoreCoin(ramp(73, 0.002)).score > CFG.deadZone);
  assert.ok(scoreCoin(ramp(73, -0.002)).score < -CFG.deadZone);
});

test("scoreCoin is near zero on a flat tape and null without history", () => {
  assert.ok(Math.abs(scoreCoin(ramp(73, 0)).score) < 0.1);
  assert.equal(scoreCoin(ramp(20, 0.01)), null);
  assert.equal(scoreCoin(null), null);
});

test("scoreCoin volatility-normalises: same return, wilder path, lower score", () => {
  const calm = ramp(73, 0.001);
  const wild = calm.map((v, i) => v * (i % 2 ? 1.02 : 0.98));
  assert.ok(scoreCoin(calm).score > scoreCoin(wild).score);
});

test("planTargets caps per-name weight and gross, shorts negative scores", () => {
  const scored = [
    { symbol: "BTC-PERP.HYPERLIQUID", score: 2.5 },
    { symbol: "ETH-PERP.HYPERLIQUID", score: 2.0 },
    { symbol: "SOL-PERP.HYPERLIQUID", score: -1.8 },
    { symbol: "HYPE-PERP.HYPERLIQUID", score: 0.1 },
  ];
  const { targets, gross } = planTargets(scored);
  assert.ok(gross <= CFG.grossMax + 1e-9);
  for (const w of targets.values()) assert.ok(Math.abs(w) <= CFG.perNameCap + 1e-9);
  assert.ok(targets.get("SOL-PERP.HYPERLIQUID") < 0);
  assert.ok(targets.get("BTC-PERP.HYPERLIQUID") > 0);
  assert.equal(targets.has("HYPE-PERP.HYPERLIQUID"), false); // dead zone
});

test("planTargets keeps a minimum-gross ranked book in chop", () => {
  const scored = [
    { symbol: "BTC-PERP.HYPERLIQUID", score: 0.2 },
    { symbol: "ETH-PERP.HYPERLIQUID", score: -0.15 },
    { symbol: "SOL-PERP.HYPERLIQUID", score: 0.1 },
    { symbol: "XRP-PERP.HYPERLIQUID", score: 0.05 },
  ];
  const { targets, gross } = planTargets(scored);
  assert.equal(targets.size, 3);
  assert.ok(gross >= CFG.grossMin - 0.05);
});

test("planTargets grossScale halves the book across the split boundary", () => {
  const scored = [
    { symbol: "BTC-PERP.HYPERLIQUID", score: 1 },
    { symbol: "ETH-PERP.HYPERLIQUID", score: 1 },
    { symbol: "SOL-PERP.HYPERLIQUID", score: 1 },
    { symbol: "ZEC-PERP.HYPERLIQUID", score: 1 },
  ];
  const full = planTargets(scored, 1).gross;
  const half = planTargets(scored, 0.5).gross;
  assert.ok(Math.abs(half - full / 2) < 1e-9);
});

test("dayGuard locks on day-stop, profit bank and trail giveback", () => {
  assert.equal(dayGuard(-0.011, 0), "lock");
  assert.equal(dayGuard(0.016, 0.016), "lock");
  assert.equal(dayGuard(0.005, 0.009), "lock"); // trail: armed, gave back 0.4%
  assert.equal(dayGuard(0.005, 0.007), "open"); // trail not armed yet
  assert.equal(dayGuard(-0.005, 0), "open");
  assert.equal(dayGuard(0.01, 0.011), "open");
});

test("sliceDelta respects the 20% per-order cap and the minimum order", () => {
  const slices = sliceDelta(65_000, 100_000);
  assert.ok(slices.every((s) => Math.abs(s) <= 20_000));
  assert.ok(slices.reduce((a, b) => a + b, 0) <= 65_000);
  assert.deepEqual(sliceDelta(300, 100_000), []);
  assert.ok(sliceDelta(-45_000, 100_000).every((s) => s < 0));
});

test("qtyFor floors to the venue increment and refuses dust", () => {
  assert.equal(qtyFor(20_000, 49_302.4, 0.00001), "0.40565");
  assert.equal(qtyFor(20_000, 0.80239, 0.1), "24925.5");
  assert.equal(qtyFor(10, 49_302.4, 0.00001), "0.00020");
  assert.equal(qtyFor(20_000, 0, 0.00001), null);
});

test("utcDayKey is the UTC calendar day", () => {
  assert.equal(utcDayKey(Date.parse("2026-12-27T23:59:59Z")), "2026-12-27");
  assert.equal(utcDayKey(Date.parse("2026-12-28T00:00:01Z")), "2026-12-28");
});
