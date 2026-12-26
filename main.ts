// Solana 1H bar paper sprint bot: core first, leaders second, cash on regime breaks.
//
// The final window is 72 hourly bars with no guaranteed warm-up, ranked by
// net PnL against an equal weight buy-and-hold book. That shapes every choice
// here. The bot cannot wait a day for indicators, but it also cannot afford
// to ride the whole universe down for three days, and it cannot sit in cash
// through a rising window either. So it opens with a defensive core, rotates
// into the strongest names once half a day of bars exists, and lets a market
// wide regime gauge decide how much of the book is invested at all.
//
// Determinism: no clock, no environment, no randomness, no network. Every
// order is a pure function of the bars and account state received so far, so
// the two graded executions produce identical action logs.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

// Opening core, as a share of equity. SOL and WETH are the deepest pools in
// the universe, JITOSOL tracks SOL with staking yield, RAY is the liquid
// Solana native name. Together they are 56 percent invested: enough to keep
// up if the window rises from the first bar, little enough that a falling
// open costs roughly half of what the always invested baseline loses, and
// the remaining cash funds the first rotation without waiting for sells.
const CORE: ReadonlyArray<readonly [string, number]> = [
  ['SOL', 0.16],
  ['WETH', 0.16],
  ['JITOSOL', 0.14],
  ['RAY', 0.1],
];

const REBALANCE_EVERY = 12; // bars between rotations
const MIN_HISTORY = 13; // closes needed before the first rotation
const TOP_N = 5; // most names held after a rotation
const SCORE_FLOOR = 0; // a new name needs a positive score to enter
const INCUMBENT_BUFFER = 0.4; // a held name may dip this far below the floor
const TARGET_CAP = 0.235; // per name target ceiling, under the 25 percent house cap
const MIN_TRADE_SHARE = 0.025; // ignore gaps smaller than 2.5 percent of equity
const KEEP_BAND_SHARE = 0.035; // tolerate this much overweight in a held name
const TRAILING_STOP = -0.09; // exit a name 9 percent below its peak since entry
const ENTRY_STOP = -0.08; // or 8 percent below its average entry
const BUY_SLIPPAGE_BPS = 150; // do not chase a name that jumped since the decision close
const SELL_SLIPPAGE_BPS = 500; // exits matter more than a few bps of price
const MAX_CLOSES = 240; // history kept per symbol, far above the longest lookback

interface Track {
  closes: number[];
  entryPrice: number;
  peakSinceEntry: number;
}

const tracks = new Map<string, Track>();
let started = false;
let barsSeen = 0;
let lastRotationSeq = -100;
let buysPending = false;
let peakEquity = 0;
let ordersSent = 0;

function track(symbol: string): Track {
  let t = tracks.get(symbol);
  if (!t) {
    t = { closes: [], entryPrice: 0, peakSinceEntry: 0 };
    tracks.set(symbol, t);
  }
  return t;
}

function usable(p: number): boolean {
  return Number.isFinite(p) && p > 0;
}

function priceOf(state: BarsState, symbol: string): number {
  const bar = state.latest.get(symbol);
  const meta = state.symbols.get(symbol);
  if (!bar || !meta) return 0;
  const p = Number(BigInt(bar.c)) / 10 ** meta.price_scale;
  return usable(p) ? p : 0;
}

function clamp(x: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, x));
}

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const sorted = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

// Return over the last `bars` closes. With less history than asked for it
// measures from the first close seen, which is the best available estimate
// early in a window with no warm-up.
function trailingReturn(closes: number[], bars: number): number {
  if (closes.length < 2) return 0;
  const now = closes[closes.length - 1]!;
  const then = closes[Math.max(0, closes.length - 1 - bars)]!;
  // Defensive: closes are only recorded when usable, but a non-finite or
  // non-positive endpoint must never leak NaN/Infinity into the ranking.
  if (!usable(now) || !usable(then)) return 0;
  const ret = now / then - 1;
  return Number.isFinite(ret) ? ret : 0;
}

// Hourly volatility: standard deviation of the last 18 log returns, floored
// so a dead calm name cannot win the ranking on a rounding error.
function hourlyVolatility(closes: number[]): number {
  const n = Math.min(18, closes.length - 1);
  if (n < 2) return 0.01;
  const rs: number[] = [];
  for (let i = closes.length - n; i < closes.length; i++) {
    const a = closes[i - 1]!;
    const b = closes[i]!;
    if (a > 0 && b > 0) rs.push(Math.log(b / a));
  }
  if (rs.length < 2) return 0.01;
  const mean = rs.reduce((s, x) => s + x, 0) / rs.length;
  const variance = rs.reduce((s, x) => s + (x - mean) ** 2, 0) / rs.length;
  return Math.max(0.002, Math.sqrt(variance));
}

function ema(closes: number[], span: number): number {
  if (closes.length === 0) return 0;
  const k = 2 / (span + 1);
  let e = closes[0]!;
  for (let i = 1; i < closes.length; i++) e += k * (closes[i]! - e);
  return e;
}

interface Scored {
  symbol: string;
  score: number;
  vol: number;
  ret12: number;
}

// Leadership score. The 18 hour return carries the most weight because the
// window is three days and hourly noise is expensive to trade; the 6 hour
// return and the fast over slow EMA gap catch a fresh turn before the slow
// term sees it; distance below the 24 hour high rewards names pressing
// their highs over names bouncing far below them. Dividing by the name's
// own volatility means a calm steady riser outranks a wild coin flip with
// the same raw return.
function scoreSymbol(symbol: string): Scored {
  const closes = track(symbol).closes;
  const vol = hourlyVolatility(closes);
  const emaGap = closes.length >= 8 ? ema(closes, 8) / ema(closes, 21) - 1 : 0;
  const high24 = closes.length > 0 ? Math.max(...closes.slice(-24)) : 0;
  const belowHigh = high24 > 0 ? closes[closes.length - 1]! / high24 - 1 : 0;
  const raw =
    0.25 * trailingReturn(closes, 6) +
    0.75 * trailingReturn(closes, 18) +
    0.8 * emaGap +
    0.2 * belowHigh;
  return { symbol, score: raw / vol, vol, ret12: trailingReturn(closes, 12) };
}

// How much of the book to keep invested. The median 12 hour return across
// the universe is the regime gauge: a broad fall (median under minus 2
// percent) cuts target weights to under a third, a soft tape trims them to
// three quarters, and a rising tape leaves them whole. This asymmetry is
// the main edge over buy-and-hold in a falling window, while full weights
// in a rising window plus concentration in the leaders is the edge there.
// A drawdown guard sits underneath: the deeper equity is below its peak,
// the smaller every target gets, whatever the tape says.
function regimeScale(scored: Scored[], equity: number): number {
  const med12 = median(scored.map((s) => s.ret12));
  let scale = 1;
  if (med12 < -0.02) scale = 0.3;
  else if (med12 < 0) scale = 0.75;
  if (peakEquity > 0 && equity > 0) {
    const drawdown = clamp(1 - equity / peakEquity, 0, 1);
    if (drawdown > 0.12) scale *= 0.4;
    else if (drawdown > 0.07) scale *= 0.7;
  }
  return scale;
}

function computeTargets(state: BarsState, symbols: string[], equity: number): Map<string, number> {
  const scored = symbols.map(scoreSymbol);
  const scale = regimeScale(scored, equity);
  const venueCap = state.hello.caps.max_weight_bps / 10000 - 0.015;
  const cap = Math.max(0, Math.min(TARGET_CAP, venueCap));
  const targets = new Map<string, number>();
  if (cap <= 0) return targets;

  // New names need a positive score; a name already held gets a buffer
  // below the floor so borderline names are not sold and rebought every
  // rotation, paying the fee and impact each time. Ties break on the
  // symbol name so the ranking never depends on map iteration order.
  const ranked = scored
    .filter((s) => Number.isFinite(s.score) && (s.score > SCORE_FLOOR || (state.positions.has(s.symbol) && s.score > SCORE_FLOOR - INCUMBENT_BUFFER)))
    .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1))
    .slice(0, TOP_N);

  const medianVol = median(scored.map((s) => s.vol));
  let total = 0;
  for (const s of ranked) {
    // Stronger scores earn weights nearer the cap; calmer names get a mild
    // inverse volatility tilt, bounded so it can shade a weight but never
    // dominate the ranking.
    const strength = 0.75 + 0.25 * clamp(s.score / 2, 0, 1);
    // Defensive: vol is floored in hourlyVolatility, but never let a
    // non-finite or non-positive vol/median produce a NaN tilt or weight.
    const volRatio = usable(s.vol) && usable(medianVol) ? medianVol / s.vol : 1;
    const tilt = clamp(volRatio ** 0.35, 0.8, 1.05);
    const weight = clamp(cap * strength * tilt, 0, cap) * scale;
    targets.set(s.symbol, weight);
    total += weight;
  }
  if (total > 0.97) {
    for (const [symbol, weight] of targets) targets.set(symbol, (weight * 0.97) / total);
  }
  return targets;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const meta = state.symbols.get(bar.symbol);
      if (!meta) continue;
      const p = Number(BigInt(bar.c)) / 10 ** meta.price_scale;
      if (usable(p)) {
        const closes = track(bar.symbol).closes;
        closes.push(p);
        if (closes.length > MAX_CLOSES) closes.splice(0, closes.length - MAX_CLOSES);
      }
    }
    barsSeen++;
    const equity = Number(state.equity);
    if (Number.isFinite(equity) && equity > peakEquity) peakEquity = equity;
    if (state.warmingUp) return [];

    const symbols = state.hello.symbols.map((s) => s.symbol).filter((s) => state.close(s) !== null);
    if (symbols.length === 0 || !Number.isFinite(equity) || equity <= 0) return [];

    const orders: OrderInput[] = [];
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const maxOrders = Math.max(0, state.hello.caps.max_orders_per_bar);
    const heldValue = (symbol: string): number => {
      const pos = state.positions.get(symbol);
      return pos ? Number(state.value(symbol, pos.qty)) : 0;
    };

    const placeBuy = (symbol: string, amount: bigint, cashLeft: bigint): bigint => {
      if (orders.length >= maxOrders || amount < minNotional) return cashLeft;
      if (amount > cashLeft) amount = cashLeft;
      const room = state.weightRoom(symbol);
      if (amount > room) amount = room;
      if (amount < minNotional) return cashLeft;
      // Pool impact is a real cost on top of the fee. A name whose pool is
      // too thin for the size is skipped, and a merely expensive one is
      // halved rather than chased at full size.
      const impact = state.impactBps(symbol, amount);
      if (impact !== null && impact > 250n) return cashLeft;
      if (impact !== null && impact > 100n) amount = amount / 2n;
      if (amount < minNotional) return cashLeft;
      orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      ordersSent++;
      const t = track(symbol);
      const p = priceOf(state, symbol);
      const held = heldValue(symbol);
      if (p > 0 && held > 0 && t.entryPrice > 0) {
        // Adding to a position moves its average entry; without this the
        // entry stop would judge the combined position against the older,
        // cheaper fill and understate the loss.
        const oldQty = held / p;
        const addQty = Number(amount) / p;
        t.entryPrice = (oldQty * t.entryPrice + Number(amount)) / (oldQty + addQty);
        if (p > t.peakSinceEntry) t.peakSinceEntry = p;
      } else if (p > 0) {
        t.entryPrice = p;
        t.peakSinceEntry = p;
      }
      return cashLeft - amount;
    };

    // First tradable bar: open the defensive core and keep the rest in cash
    // for the first rotation. If none of the core names is in the universe,
    // spread the same 56 percent evenly over whatever is priced.
    if (!started) {
      started = true;
      lastRotationSeq = state.seq;
      let cashLeft = state.cash > 0n ? state.cash : 0n;
      const corePresent = CORE.filter(([symbol]) => symbols.includes(symbol));
      if (corePresent.length > 0) {
        for (const [symbol, share] of corePresent) {
          cashLeft = placeBuy(symbol, BigInt(Math.floor(equity * share)), cashLeft);
        }
      } else {
        const each = BigInt(Math.floor((equity * 0.56) / symbols.length));
        for (const symbol of symbols) cashLeft = placeBuy(symbol, each, cashLeft);
      }
      return orders;
    }

    // Track each held name's peak for the trailing stop.
    for (const symbol of symbols) {
      const t = track(symbol);
      const p = priceOf(state, symbol);
      if (p <= 0) continue;
      if (state.positions.has(symbol)) {
        if (p > t.peakSinceEntry) t.peakSinceEntry = p;
      } else {
        t.peakSinceEntry = p;
        t.entryPrice = 0;
      }
    }

    const rotationDue = state.seq - lastRotationSeq >= REBALANCE_EVERY && barsSeen >= MIN_HISTORY;

    // Hard risk exits run every bar, not just on rotation bars: a name that
    // falls 9 percent from its peak or 8 percent from entry is sold whole,
    // whatever its score says. In a three day window one collapsing name
    // held at a fifth of the book can erase every other decision.
    const exitedThisBar = new Set<string>();
    let soldThisBar = false;
    for (const symbol of symbols) {
      if (orders.length >= maxOrders) break;
      const pos = state.positions.get(symbol);
      if (!pos || pos.qty === 0n) continue;
      const t = track(symbol);
      const p = priceOf(state, symbol);
      if (p <= 0) continue;
      const fromPeak = t.peakSinceEntry > 0 ? p / t.peakSinceEntry - 1 : 0;
      const fromEntry = t.entryPrice > 0 ? p / t.entryPrice - 1 : 0;
      if (fromPeak < TRAILING_STOP || fromEntry < ENTRY_STOP) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        ordersSent++;
        exitedThisBar.add(symbol);
        soldThisBar = true;
        t.entryPrice = 0;
      }
    }
    if (soldThisBar && !rotationDue && !buysPending) {
      // Redeploy the proceeds on the next bar, once they have landed; sell
      // proceeds cannot fund buys in the same reply.
      buysPending = true;
      return orders;
    }
    if (!rotationDue && !buysPending) return orders;

    const targets = computeTargets(state, symbols, equity);
    // Late in the window, if somehow fewer than eight orders have gone out
    // (the guardrail minimum), accept smaller gaps so the book still
    // rotates into its targets instead of standing still.
    const minTrade = equity * (ordersSent < 8 && barsSeen >= 60 ? 0.008 : MIN_TRADE_SHARE);

    if (!buysPending) {
      // Sell phase: trim or exit anything above target. A small overweight
      // in a name still wanted is kept, because the round trip fee and
      // impact cost more than the drift does.
      let cashNeeded = 0;
      for (const [symbol, weight] of targets) {
        cashNeeded += Math.max(0, weight * equity - heldValue(symbol));
      }
      for (const symbol of symbols) {
        if (orders.length >= maxOrders) break;
        if (exitedThisBar.has(symbol)) continue;
        const pos = state.positions.get(symbol);
        if (!pos || pos.qty === 0n) continue;
        const value = heldValue(symbol);
        if (value <= 0) continue;
        const target = (targets.get(symbol) ?? 0) * equity;
        const excess = value - target;
        const threshold = Math.max(minTrade, target > 0 ? equity * KEEP_BAND_SHARE : minTrade);
        if (excess <= threshold) continue;
        const fraction = Math.min(1, excess / value);
        const qty = fraction >= 0.999 ? pos.qty : (pos.qty * BigInt(Math.round(fraction * 10000))) / 10000n;
        if (qty > 0n && Number(state.value(symbol, qty)) >= Number(minNotional)) {
          orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
          ordersSent++;
          soldThisBar = true;
        }
      }
      lastRotationSeq = state.seq;
      if (soldThisBar && Number(state.cash) < cashNeeded * 0.9) {
        buysPending = true;
        return orders;
      }
    }

    // Buy phase: fill underweight targets from available cash, largest
    // target first, never rebuying a name stopped out on this same bar.
    buysPending = false;
    let cashLeft = state.cash > 0n ? state.cash : 0n;
    const byTarget = [...targets.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
    for (const [symbol, weight] of byTarget) {
      if (orders.length >= maxOrders) break;
      if (exitedThisBar.has(symbol)) continue;
      const gap = weight * equity - heldValue(symbol);
      if (!Number.isFinite(gap) || gap < minTrade) continue;
      cashLeft = placeBuy(symbol, BigInt(Math.floor(gap)), cashLeft);
    }
    if (rotationDue) lastRotationSeq = state.seq;
    return orders.slice(0, maxOrders);
  },
});
