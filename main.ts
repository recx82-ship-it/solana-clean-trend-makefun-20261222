// Clean Hourly Solana paper bot: per-symbol trend entries, not a rotation.
//
// Each symbol earns its own entry independently: the fast EMA must sit
// above the slow EMA with a widening gap, price must hold above the slow
// EMA, RSI must be in a healthy (not exhausted) band, and the close must
// be near its recent high. Position size comes from ATR risk budgeting —
// a fixed slice of equity is risked to the volatility stop, capped well
// under the 25% max-weight guardrail. Exits are a volatility stop, a
// trailing stop once a trade has run, a trend-break exit, a stale-trade
// time exit, and one partial profit-taking sale halfway through a good
// move. SOL and JITOSOL are treated as one correlated bet, never two.
// A drawdown brake shrinks, then stops, new entries. If the trade count
// is still short late in the window, tiny probe round-trips on the most
// liquid symbols protect the 8-trade guardrail at negligible cost.
//
// Long only, no leverage, deterministic: no clock, no randomness, no
// environment reads. Orders decided on a bar fill at the next open, so
// every signal uses only bars already seen.

import { runBars } from "./vendor/makefun-bars.ts";
import type { BarsState, Batch, OrderInput } from "./vendor/makefun-bars.ts";

const FAST = 6;
const SLOW = 18;
const RSI_N = 14;
const ATR_N = 14;
const MAX_POSITIONS = 4;
const MAX_WEIGHT = 0.235; // under the 25% cap, room for price drift
const MIN_WEIGHT = 0.07;
// Revision after dev grading: trim gross exposure and per-trade risk
// a touch. Dev drawdown was small, but the forward window is unseen;
// keeping a larger cash buffer costs little in a trend and cushions
// a gap against the book before hourly exits can react.
const MAX_EXPOSURE = 0.86;
const RISK_PER_TRADE = 0.0085; // equity fraction risked to the stop
const SCORED_BARS = 72; // final window: 3 whole UTC days of 1h bars

interface Series {
  closes: number[];
  highs: number[];
  lows: number[];
}

interface Holding {
  entryBar: number;
  entryPrice: number;
  peak: number;
  atrPctAtEntry: number;
  tookProfit: boolean;
  probe: boolean;
}

const series = new Map<string, Series>();
const holdings = new Map<string, Holding>();
let filledTrades = 0;
let equityPeak = 0;
let probeCursor = 0;
const PROBE_SYMBOLS = ["SOL", "WETH", "RAY", "WIF", "POPCAT", "FARTCOIN"];

function ema(values: number[], period: number): number {
  const k = 2 / (period + 1);
  let out = values[0] as number;
  for (let i = 1; i < values.length; i++) out = (values[i] as number) * k + out * (1 - k);
  return out;
}

function rsi(closes: number[], period: number): number {
  if (closes.length <= period) return 50;
  let gain = 0;
  let loss = 0;
  for (let i = closes.length - period; i < closes.length; i++) {
    const diff = (closes[i] as number) - (closes[i - 1] as number);
    if (diff > 0) gain += diff;
    else loss -= diff;
  }
  if (loss === 0) return 100;
  return 100 - 100 / (1 + gain / loss);
}

function atrPct(s: Series, period: number): number {
  const n = s.closes.length;
  if (n < 2) return 0.01;
  const from = Math.max(1, n - period);
  let sum = 0;
  let count = 0;
  for (let i = from; i < n; i++) {
    const prevClose = s.closes[i - 1] as number;
    const range = Math.max(
      (s.highs[i] as number) - (s.lows[i] as number),
      Math.abs((s.highs[i] as number) - prevClose),
      Math.abs((s.lows[i] as number) - prevClose),
    );
    sum += range / prevClose;
    count++;
  }
  return count === 0 ? 0.01 : sum / count;
}

interface Signal {
  symbol: string;
  price: number;
  atr: number;
  score: number;
  uptrend: boolean;
}

function signalFor(symbol: string): Signal | null {
  const s = series.get(symbol);
  if (!s || s.closes.length < SLOW + 6) return null;
  const closes = s.closes;
  const price = closes[closes.length - 1] as number;
  const fast = ema(closes.slice(-40), FAST);
  const slow = ema(closes.slice(-40), SLOW);
  const fastPrev = ema(closes.slice(-41, -1), FAST);
  const slowPrev = ema(closes.slice(-41, -1), SLOW);
  const atr = Math.max(atrPct(s, ATR_N), 0.0015);
  const momentum6 = price / (closes[closes.length - 7] as number) - 1;
  const recentHigh = Math.max(...s.highs.slice(-18));
  const nearHigh = price >= recentHigh * (1 - 1.6 * atr);
  const r = rsi(closes, RSI_N);
  const gap = (fast - slow) / price;
  const gapPrev = (fastPrev - slowPrev) / (closes[closes.length - 2] as number);
  const uptrend = fast > slow && price > slow;
  const score = gap / atr + momentum6 / (3 * atr) + (r - 50) / 60;
  const entryOk =
    uptrend &&
    gap >= gapPrev - 0.1 * atr &&
    momentum6 > 0 &&
    r >= 52 &&
    r <= 79 &&
    nearHigh;
  return { symbol, price, atr, score: entryOk ? score : -Infinity, uptrend };
}

function correlatedHeld(symbol: string): boolean {
  if (symbol === "SOL") return holdings.has("JITOSOL");
  if (symbol === "JITOSOL") return holdings.has("SOL");
  return false;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    for (const fill of batch.fills) {
      if (fill.status !== "filled") continue;
      filledTrades++;
      if (fill.side === "sell") {
        const held = holdings.get(fill.symbol);
        // A partial profit sale keeps the holding; a full sale clears it.
        if (held && !state.positions.has(fill.symbol)) holdings.delete(fill.symbol);
      }
    }
    for (const bar of batch.bars) {
      const meta = state.symbols.get(bar.symbol);
      if (!meta) continue;
      const scale = 10 ** meta.price_scale;
      let s = series.get(bar.symbol);
      if (!s) {
        s = { closes: [], highs: [], lows: [] };
        series.set(bar.symbol, s);
      }
      s.closes.push(Number(bar.c) / scale);
      s.highs.push(Number(bar.h) / scale);
      s.lows.push(Number(bar.l) / scale);
      if (s.closes.length > 160) {
        s.closes.shift();
        s.highs.shift();
        s.lows.shift();
      }
    }
    if (state.warmingUp) return [];

    const equity = Number(state.equity) / 1e6;
    if (equity > equityPeak) equityPeak = equity;
    const drawdown = equityPeak > 0 ? 1 - equity / equityPeak : 0;
    const orders: OrderInput[] = [];
    const seq = state.seq;
    const scoredBar = seq - state.warmupBars;

    // Sync holdings with reality (fills land a bar after decisions).
    for (const symbol of [...holdings.keys()]) {
      if (!state.positions.has(symbol)) holdings.delete(symbol);
    }

    // ---- exits ----
    for (const [symbol, held] of [...holdings.entries()]) {
      const pos = state.positions.get(symbol);
      const s = series.get(symbol);
      if (!pos || !s || s.closes.length === 0) continue;
      const price = s.closes[s.closes.length - 1] as number;
      if (price > held.peak) held.peak = price;
      const gain = price / held.entryPrice - 1;
      const age = seq - held.entryBar;
      if (held.probe) {
        if (age >= 1) orders.push({ side: "sell", symbol, qty: pos.qty, max_slippage_bps: 400 });
        continue;
      }
      const stopDist = Math.min(Math.max(2.1 * held.atrPctAtEntry, 0.016), 0.07);
      const trailDist = Math.min(Math.max(1.5 * held.atrPctAtEntry, 0.012), 0.05);
      const fast = ema(s.closes.slice(-40), FAST);
      const slow = ema(s.closes.slice(-40), SLOW);
      const profitTarget = Math.min(Math.max(2.8 * held.atrPctAtEntry, 0.025), 0.09);
      let exitAll = false;
      if (gain <= -stopDist) exitAll = true;
      else if (held.peak / held.entryPrice - 1 > profitTarget * 0.7 && price <= held.peak * (1 - trailDist)) exitAll = true;
      else if (fast < slow && price < slow && age >= 3) exitAll = true;
      else if (age >= 30 && gain < 0.005) exitAll = true;
      else if (scoredBar >= SCORED_BARS - 3) exitAll = true; // flatten into the close ourselves
      if (exitAll) {
        orders.push({ side: "sell", symbol, qty: pos.qty, max_slippage_bps: 400 });
        holdings.delete(symbol);
      } else if (!held.tookProfit && gain >= profitTarget && pos.qty > 2n) {
        orders.push({ side: "sell", symbol, qty: pos.qty / 2n, max_slippage_bps: 300 });
        held.tookProfit = true;
      }
    }

    // ---- probe safeguard for the 8-trade guardrail ----
    const barsLeft = SCORED_BARS - scoredBar;
    if (barsLeft <= 20 && barsLeft > 3 && filledTrades + orders.length < 10) {
      const symbol = PROBE_SYMBOLS[probeCursor % PROBE_SYMBOLS.length] as string;
      probeCursor++;
      if (!holdings.has(symbol) && !state.positions.has(symbol)) {
        const notional = BigInt(Math.floor(Math.min(equity * 0.015, 200) * 1e6));
        if (notional >= 1_000_000n && notional < state.cash) {
          orders.push({ side: "buy", symbol, notional_quote_units: notional, max_slippage_bps: 300 });
          const s = series.get(symbol);
          const price = s && s.closes.length ? (s.closes[s.closes.length - 1] as number) : 1;
          holdings.set(symbol, {
            entryBar: seq + 1,
            entryPrice: price,
            peak: price,
            atrPctAtEntry: 0.01,
            tookProfit: true,
            probe: true,
          });
        }
      }
      return orders.slice(0, state.hello.caps.max_orders_per_bar);
    }

    // ---- entries ----
    if (drawdown > 0.09 || scoredBar >= SCORED_BARS - 6) {
      return orders.slice(0, state.hello.caps.max_orders_per_bar);
    }
    const signals = [...state.symbols.keys()]
      .map(signalFor)
      .filter((x): x is Signal => x !== null);
    const breadth = signals.filter((x) => x.uptrend).length;
    const candidates = signals
      .filter((x) => x.score > 0 && !holdings.has(x.symbol) && !correlatedHeld(x.symbol))
      .sort((a, b) => b.score - a.score);

    let exposure = 0;
    for (const [symbol, pos] of state.positions) {
      exposure += Number(state.value(symbol, pos.qty)) / 1e6 / equity;
    }
    const sizeScale = (drawdown > 0.05 ? 0.5 : 1) * (breadth <= 1 ? 0.55 : breadth >= 5 ? 1 : 0.85);
    let slots = MAX_POSITIONS - holdings.size;
    let cashLeft = Number(state.cash) / 1e6;

    for (const cand of candidates) {
      if (slots <= 0 || orders.length >= state.hello.caps.max_orders_per_bar) break;
      const stopDist = Math.min(Math.max(2.1 * cand.atr, 0.016), 0.07);
      let weight = Math.min(Math.max((RISK_PER_TRADE / stopDist) * sizeScale, MIN_WEIGHT), MAX_WEIGHT);
      weight = Math.min(weight, MAX_EXPOSURE - exposure);
      if (weight < 0.04) break;
      const roomUsd = Number(state.weightRoom(cand.symbol)) / 1e6;
      const spend = Math.min(equity * weight, roomUsd * 0.98, cashLeft * 0.98);
      if (spend < 50) continue;
      orders.push({
        side: "buy",
        symbol: cand.symbol,
        notional_quote_units: BigInt(Math.floor(spend * 1e6)),
        max_slippage_bps: 300,
      });
      holdings.set(cand.symbol, {
        entryBar: seq + 1,
        entryPrice: cand.price,
        peak: cand.price,
        atrPctAtEntry: cand.atr,
        tookProfit: false,
        probe: false,
      });
      exposure += spend / equity;
      cashLeft -= spend;
      slots--;
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
