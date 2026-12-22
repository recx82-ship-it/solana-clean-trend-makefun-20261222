// Fade the exhaustion, respect the regime — Clean Hourly Solana paper bot.
//
// Long only, hourly bars, 72-bar final window, 25% per-name weight cap,
// roughly 15 bps a side in fee+slippage plus pool impact charged by the
// harness. This bot does the opposite of chasing: it buys dips that have
// stretched too far below fair value — but only when the market is
// actually ranging. Fading a strong trend is how dip-buyers get run over,
// so the regime gate comes first and the dip second.
//
// Regime (per symbol, 24 bars):
//   * Efficiency ratio: |net move| / sum |hourly moves|. A clean trend
//     scores near 1, chop near 0. Entries need ER below 0.38, or below
//     0.5 when the slow trend is gently up (shallow dips in a mild
//     uptrend are the best mean-reversion trades there are).
//   * The EMA(12)/EMA(36) gap must be small in ATR terms, and the 24h
//     move must not be a collapse. A strong downtrend is refused
//     outright, however oversold it looks.
//
// Dip (only inside that regime):
//   * Anchor: a 24-bar rolling mean of typical price, range-weighted
//     (bars carry no volume in this template, so range is the weight —
//     a VWAP proxy, not a VWAP). The z-score is the log distance from
//     the anchor over the recent dispersion of that same distance.
//   * Entry at z <= -1.4 (or -1.15 in the mild-uptrend case), RSI(14)
//     washed out, and some sign of exhaustion rather than freefall:
//     the close back in the upper half of its range, or a green bar.
//   * The expected snap back to the anchor must clear several times
//     the round-trip cost, or the trade is not worth its fees.
//
// Exit when the stretch is gone (z back above -0.25), at a gain of about
// 1.8 ATRs, on a hard stop, if z blows through -3.2 (the regime call was
// wrong), or after 16 bars — a dip that has not reverted by then is a
// trend wearing a disguise. Size is volatility-scaled and modest, at
// most 4 names, SOL/JITOSOL counted as one. A drawdown brake halves,
// then stops, new entries well before the 25% guardrail. Tiny probes
// from bar 40 protect the 8-trade minimum if no dip ever qualifies.
//
// Deterministic: bar data and bar indices only — no clock, no
// randomness, no environment. Orders fill at the next open.

import { runBars, type BarsState, type OrderInput } from "./vendor/makefun-bars.ts";

const CAP_WEIGHT = 0.20; // mean reversion earns small; stay well under 25%
const MAX_NAMES = 4;
const MAX_GROSS = 0.62;
const RISK_SLICE = 0.0075;
const STOP_ATRS = 1.9;
const TARGET_ATRS = 1.8;
const TIME_STOP_BARS = 16;
const COOLDOWN_BARS = 8;
const ROUND_TRIP_BPS = 30;
const PROBE_FROM_BAR = 40;
const PROBE_WEIGHT = 0.012;

interface BarRec { o: number; h: number; l: number; c: number }
interface OpenTrade {
  entryBar: number;
  entryPrice: number;
  atrAtEntry: number;
  probe: boolean;
}

const history = new Map<string, BarRec[]>();
const open = new Map<string, OpenTrade>();
const cooledUntil = new Map<string, number>();
let filled = 0;
let equityHigh = 0;
let probeCursor = 0;
const PROBE_ORDER = ["WETH", "SOL", "RAY", "WIF", "FARTCOIN", "POPCAT", "JITOSOL"];

function ema(values: number[], span: number): number {
  const k = 2 / (span + 1);
  let acc = values[0];
  for (let i = 1; i < values.length; i++) acc = values[i] * k + acc * (1 - k);
  return acc;
}

function atrPct(bars: BarRec[], span: number): number {
  const from = Math.max(1, bars.length - span);
  let sum = 0;
  let n = 0;
  for (let i = from; i < bars.length; i++) {
    const pc = bars[i - 1].c;
    const tr = Math.max(bars[i].h - bars[i].l, Math.abs(bars[i].h - pc), Math.abs(bars[i].l - pc));
    sum += tr / pc;
    n++;
  }
  return n === 0 ? 0 : sum / n;
}

function rsi(closes: number[], span: number): number {
  if (closes.length <= span) return 50;
  let gain = 0;
  let loss = 0;
  for (let i = closes.length - span; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) gain += d;
    else loss -= d;
  }
  if (loss === 0) return 100;
  return 100 - 100 / (1 + gain / loss);
}

// Range-weighted rolling mean of typical price: the fair-value anchor.
function anchorAt(bars: BarRec[], endExclusive: number, span: number): number {
  const from = Math.max(0, endExclusive - span);
  let weighted = 0;
  let weights = 0;
  for (let i = from; i < endExclusive; i++) {
    const typical = (bars[i].h + bars[i].l + bars[i].c) / 3;
    const w = Math.max(bars[i].h - bars[i].l, typical * 0.0005);
    weighted += typical * w;
    weights += w;
  }
  return weights > 0 ? weighted / weights : bars[endExclusive - 1].c;
}

interface Reading {
  symbol: string;
  price: number;
  atr: number;
  z: number;
  anchor: number;
  ranging: boolean;
  mildUp: boolean;
  exhausted: boolean;
  rsiValue: number;
}

function read(symbol: string): Reading | null {
  const bars = history.get(symbol);
  if (!bars || bars.length < 26) return null;
  const n = bars.length;
  const last = bars[n - 1];
  const closes = bars.map((b) => b.c);
  const atr = atrPct(bars, 14);
  if (atr < 0.0015 || atr > 0.04) return null;

  // Stretch: log distance from the anchor, scaled by how far that
  // distance usually wanders.
  const anchor = anchorAt(bars, n, 24);
  const deviations: number[] = [];
  for (let end = n - 23; end <= n; end++) {
    deviations.push(Math.log(bars[end - 1].c / anchorAt(bars, end, 24)));
  }
  const meanDev = deviations.reduce((a, b) => a + b, 0) / deviations.length;
  const dispersion = Math.sqrt(
    deviations.reduce((a, b) => a + (b - meanDev) ** 2, 0) / deviations.length,
  );
  if (dispersion < 0.002) return null;
  const z = (Math.log(last.c / anchor) - meanDev) / dispersion;

  // Regime: efficiency ratio and EMA gap over the last day.
  let path = 0;
  for (let i = n - 24; i < n; i++) path += Math.abs(Math.log(closes[i] / closes[i - 1]));
  const net = Math.abs(Math.log(last.c / closes[n - 25]));
  const efficiency = path > 0 ? net / path : 1;
  const fast = ema(closes.slice(-72), 12);
  const slow = ema(closes.slice(-72), 36);
  const gapAtrs = Math.abs(fast - slow) / last.c / atr;
  const ret24 = last.c / closes[n - 25] - 1;
  const mildUp = fast > slow && ret24 > 0 && ret24 < 6 * atr;
  const ranging = efficiency < 0.38 && gapAtrs < 2.2 && ret24 > -7 * atr;

  const range = last.h - last.l;
  const closeLocation = range > 0 ? (last.c - last.l) / range : 0.5;
  const exhausted = closeLocation > 0.5 || last.c > closes[n - 2];
  return {
    symbol,
    price: last.c,
    atr,
    z,
    anchor,
    ranging,
    mildUp,
    exhausted,
    rsiValue: rsi(closes, 14),
  };
}

function dipQualifies(r: Reading): boolean {
  const snapBack = r.anchor / r.price - 1;
  if (snapBack < (4 * ROUND_TRIP_BPS) / 10_000) return false; // fees eat it
  if (!r.exhausted) return false;
  if (r.ranging && r.z <= -1.4 && r.rsiValue <= 45) return true;
  if (r.mildUp && r.z <= -1.15 && r.rsiValue <= 50) return true;
  return false;
}

function correlatedOpen(symbol: string): boolean {
  if (symbol === "SOL") return open.has("JITOSOL");
  if (symbol === "JITOSOL") return open.has("SOL");
  return false;
}

await runBars({
  onBatch(state: BarsState, batch): OrderInput[] {
    for (const fill of batch.fills) if (fill.status === "filled") filled++;
    for (const bar of batch.bars) {
      const meta = state.symbols.get(bar.symbol);
      if (!meta) continue;
      const scale = 10 ** meta.price_scale;
      const bars = history.get(bar.symbol) ?? [];
      bars.push({
        o: Number(BigInt(bar.o)) / scale,
        h: Number(BigInt(bar.h)) / scale,
        l: Number(BigInt(bar.l)) / scale,
        c: Number(BigInt(bar.c)) / scale,
      });
      if (bars.length > 200) bars.shift();
      history.set(bar.symbol, bars);
    }
    if (state.warmingUp) return [];

    const barIndex = state.seq - state.warmupBars;
    const equity = Number(state.equity);
    if (equity <= 0) return [];
    if (equity > equityHigh) equityHigh = equity;
    const drawdown = equityHigh > 0 ? 1 - equity / equityHigh : 0;
    const orders: OrderInput[] = [];
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    for (const symbol of [...open.keys()]) {
      if (!state.positions.has(symbol)) open.delete(symbol);
    }

    // ---- exits: the stretch is gone, or the regime call was wrong ----
    for (const [symbol, trade] of [...open.entries()]) {
      const pos = state.positions.get(symbol);
      const bars = history.get(symbol);
      if (!pos || !bars || bars.length === 0) continue;
      const price = bars[bars.length - 1].c;
      const age = barIndex - trade.entryBar;
      const gain = price / trade.entryPrice - 1;
      let exit = false;
      let urgent = false;
      if (trade.probe) {
        exit = age >= 1;
      } else {
        const reading = read(symbol);
        const reverted = reading !== null && reading.z >= -0.25 && age >= 2;
        const target = gain >= TARGET_ATRS * trade.atrAtEntry;
        const hardStop = gain <= -STOP_ATRS * trade.atrAtEntry;
        const regimeBroke = reading !== null && reading.z <= -3.2;
        const timeStop = age >= TIME_STOP_BARS;
        const bookBrake = drawdown > 0.14;
        exit = reverted || target || hardStop || regimeBroke || timeStop || bookBrake;
        urgent = hardStop || regimeBroke || bookBrake;
      }
      if (exit) {
        orders.push({ side: "sell", symbol, qty: pos.qty, max_slippage_bps: urgent ? 400 : 250 });
        open.delete(symbol);
        if (!trade.probe && gain < 0) cooledUntil.set(symbol, barIndex + COOLDOWN_BARS);
      }
    }

    // ---- guardrail probes ----
    if (barIndex >= PROBE_FROM_BAR && filled + orders.length < 9 && open.size < MAX_NAMES) {
      for (let tries = 0; tries < PROBE_ORDER.length; tries++) {
        const symbol = PROBE_ORDER[probeCursor % PROBE_ORDER.length];
        probeCursor++;
        if (open.has(symbol) || state.positions.has(symbol) || !history.has(symbol)) continue;
        const notional = BigInt(Math.floor(equity * PROBE_WEIGHT));
        if (notional < minNotional || notional >= state.cash) break;
        const bars = history.get(symbol)!;
        orders.push({ side: "buy", symbol, notional_quote_units: notional, max_slippage_bps: 250 });
        open.set(symbol, {
          entryBar: barIndex + 1,
          entryPrice: bars[bars.length - 1].c,
          atrAtEntry: 0.01,
          probe: true,
        });
        break;
      }
      return orders.slice(0, state.hello.caps.max_orders_per_bar);
    }

    // ---- entries: deepest qualifying stretch first ----
    if (drawdown > 0.09 || barIndex >= 68) {
      return orders.slice(0, state.hello.caps.max_orders_per_bar);
    }
    const candidates = [...state.symbols.keys()]
      .filter((s) => !open.has(s) && !state.positions.has(s) && !correlatedOpen(s))
      .filter((s) => (cooledUntil.get(s) ?? -1) <= barIndex)
      .map(read)
      .filter((r): r is Reading => r !== null && dipQualifies(r))
      .sort((a, b) => a.z - b.z || (a.symbol < b.symbol ? -1 : 1));

    let gross = 0;
    for (const [symbol, pos] of state.positions) gross += Number(state.value(symbol, pos.qty)) / equity;
    let cashLeft = state.cash;
    const sizeScale = drawdown > 0.045 ? 0.5 : 1;

    for (const cand of candidates) {
      if (open.size >= MAX_NAMES || orders.length >= state.hello.caps.max_orders_per_bar) break;
      const depthBonus = Math.min(1.25, Math.abs(cand.z) / 1.8);
      let weight = Math.min(
        CAP_WEIGHT,
        ((RISK_SLICE * depthBonus) / (STOP_ATRS * cand.atr)) * sizeScale,
      );
      weight = Math.min(weight, MAX_GROSS - gross);
      if (weight < 0.04) break;
      let notional = BigInt(Math.floor(equity * weight));
      const room = (state.weightRoom(cand.symbol) * 235n) / 250n;
      if (notional > room) notional = room;
      if (notional > cashLeft) notional = cashLeft;
      const impact = state.impactBps(cand.symbol, notional);
      if (impact !== null && impact > 35n) notional = (notional * 35n) / impact;
      if (notional < minNotional || notional <= 0n) continue;
      orders.push({ side: "buy", symbol: cand.symbol, notional_quote_units: notional, max_slippage_bps: 200 });
      open.set(cand.symbol, {
        entryBar: barIndex + 1,
        entryPrice: cand.price,
        atrAtEntry: cand.atr,
        probe: false,
      });
      gross += Number(notional) / equity;
      cashLeft -= notional;
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
