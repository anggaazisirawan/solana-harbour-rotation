// Harbour Rotation — a cross-sectional momentum bot for hourly Solana bars.
//
// Idea: in a 72-hour final window there is no time to wait for a slow signal
// to prove itself, so the bot ranks the whole universe every eight bars and
// simply owns the current leaders, provided their own trend is not broken.
// Cash is a position too: when fewer than three symbols pass the trend gate,
// the empty slots stay in cash instead of forcing a weak name into the book,
// which is what keeps drawdown inside the guardrail on a falling tape while
// still beating buy-and-hold (which owns the fall in full).
//
// Ranking score blends a fast leg (8-bar return) with a slower leg (24-bar
// return) and the distance above the 24-bar mean, so a one-bar spike with no
// trend behind it cannot outrank a steady climber. Volatility is penalised
// lightly: among near-equal momentum, the calmer path compounds better after
// fees and impact.
//
// Exits are deliberately boring: a position leaves at a rebalance when it
// drops out of the desired set, immediately on a 5% loss versus cost, or on
// a 7% retreat from the highest close seen while holding it. Buys are sized
// at 18% of equity (under the 25% weight cap), three slots maximum, and a buy
// waits a bar rather than undersizing when rotation proceeds have not landed
// yet. Everything is a pure function of the bars received: no clock, no
// randomness, no network.

import { BPS, runBars, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SLOTS = 3;
const WEIGHT_BPS = 1800n;
const REBALANCE_EVERY = 8;
const TRAIL = 0.93; // close at or below 93% of the holding-period peak exits
const SLIPPAGE_BPS = 200;

interface Tape {
  closes: number[];
  peak: number; // highest close while held; 0 when flat
}

const tapes = new Map<string, Tape>();
let desired = new Set<string>();
let tradableBars = 0;

function tapeFor(symbol: string): Tape {
  let tape = tapes.get(symbol);
  if (tape === undefined) {
    tape = { closes: [], peak: 0 };
    tapes.set(symbol, tape);
  }
  return tape;
}

function mean(values: number[]): number {
  let total = 0;
  for (const value of values) total += value;
  return total / values.length;
}

/** Return over the last `span` bars, or null until that much history exists. */
function legReturn(closes: number[], span: number): number | null {
  if (closes.length <= span) return null;
  const then = closes[closes.length - 1 - span];
  if (then <= 0) return null;
  return closes[closes.length - 1] / then - 1;
}

/** Mean absolute hourly move over the last day — a cheap calmness gauge. */
function chop(closes: number[]): number {
  const window = closes.slice(-25);
  if (window.length < 3) return 0;
  let total = 0;
  for (let i = 1; i < window.length; i++) {
    if (window[i - 1] > 0) total += Math.abs(window[i] / window[i - 1] - 1);
  }
  return total / (window.length - 1);
}

interface Ranked {
  symbol: string;
  score: number;
  eligible: boolean;
}

function rank(symbol: string): Ranked | null {
  const closes = tapeFor(symbol).closes;
  const fast = legReturn(closes, 8);
  const slow = legReturn(closes, 24);
  if (fast === null || slow === null) return null;
  const last = closes[closes.length - 1];
  const trendMean = mean(closes.slice(-24));
  const trendGap = trendMean > 0 ? last / trendMean - 1 : 0;
  const score = 0.45 * fast + 0.4 * slow + 0.15 * trendGap - 0.35 * chop(closes);
  // Trend gate: the slower leg must not be clearly negative and price must
  // not sit well under its day mean. A leader in a falling market can still
  // pass on relative strength if its own tape is merely flat.
  const eligible = slow > -0.01 && fast > -0.01 && trendGap > -0.005;
  return { symbol, score, eligible };
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const tape = tapeFor(bar.symbol);
      const close = Number(bar.c);
      tape.closes.push(close);
      if (tape.closes.length > 96) tape.closes.shift();
      if (state.positions.has(bar.symbol) && close > tape.peak) tape.peak = close;
    }
    if (state.warmingUp) return [];

    const isRebalance = tradableBars % REBALANCE_EVERY === 0;
    tradableBars += 1;

    if (isRebalance) {
      const ranked: Ranked[] = [];
      for (const { symbol } of state.hello.symbols) {
        const row = rank(symbol);
        if (row !== null && row.eligible) ranked.push(row);
      }
      ranked.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
      desired = new Set(ranked.slice(0, SLOTS).map((row) => row.symbol));
    }

    const sells: SellInput[] = [];
    const soldNow = new Set<string>();
    for (const [symbol, held] of state.positions) {
      const tape = tapeFor(symbol);
      const value = state.value(symbol, held.qty);
      const stopped = value * 100n <= held.cost * 95n;
      const last = tape.closes[tape.closes.length - 1];
      const trailed = tape.peak > 0 && last !== undefined && last <= tape.peak * TRAIL;
      const rotatedOut = isRebalance && !desired.has(symbol);
      if (stopped || trailed || rotatedOut) {
        sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SLIPPAGE_BPS });
        soldNow.add(symbol);
        tape.peak = 0;
      }
    }

    const orders: (SellInput | BuyInput)[] = sells.slice(0, state.hello.caps.max_orders_per_bar);
    const target = (state.equity * WEIGHT_BPS) / BPS;
    const capByWeight = (state.equity * BigInt(state.hello.caps.max_weight_bps)) / BPS;
    const slice = target < capByWeight ? target : capByWeight;
    let cash = state.cash;
    let openSlots = SLOTS - (state.positions.size - soldNow.size);
    // Buy in rank order as stored in `desired` (insertion order = rank).
    for (const symbol of desired) {
      if (openSlots <= 0 || orders.length >= state.hello.caps.max_orders_per_bar) break;
      if (state.positions.has(symbol) || soldNow.has(symbol)) continue;
      // Wait for rotation proceeds rather than opening a stub position.
      if (cash < slice / 2n) continue;
      const spend = cash < slice ? cash : slice;
      if (spend < BigInt(state.hello.fees.min_notional_quote_units)) continue;
      orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: SLIPPAGE_BPS });
      cash -= spend;
      openSlots -= 1;
      tapeFor(symbol).peak = tapeFor(symbol).closes[tapeFor(symbol).closes.length - 1] ?? 0;
    }
    return orders;
  },
});
