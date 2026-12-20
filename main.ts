import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const WINDOW = 72;
const MIN_TRADES = 8;
const BPS = 10_000n;
const min = (a: bigint, b: bigint) => a < b ? a : b;
const clamp = (x: number, lo: number, hi: number) => Math.max(lo, Math.min(x, hi));

type Style = 'trend' | 'dip' | 'probe';
type Entry = { style: Style; vol: number };
type Holding = Entry & { opened: number; high: number; exiting: boolean };
const history = new Map<string, number[]>();
const pending = new Map<string, Entry>();
const holdings = new Map<string, Holding>();
const eligibleAt = new Map<string, number>();
let filled = 0;
let peak = 0n;
let halted = false;

// Seven-period simple RSI. A flat tape is neutral, never a washout.
function rsi(c: number[], end: number) {
  let up = 0, down = 0;
  for (let i = Math.max(1, end - 6); i <= end; ++i) {
    const change = c[i] - c[i - 1];
    up += Math.max(change, 0);
    down += Math.max(-change, 0);
  }
  return up + down ? 100 * up / (up + down) : 50;
}

function signal(symbol: string, c: number[]) {
  const n = c.length - 1;
  const price = c[n];
  const ret = (hours: number) => price / c[Math.max(0, n - hours)] - 1;
  // Hourly RMS return, with a floor so a quiet stretch cannot magnify noise.
  let squares = 0, path = 0;
  for (let i = Math.max(1, n - 17); i <= n; ++i) {
    squares += (c[i] / c[i - 1] - 1) ** 2;
    path += Math.abs(c[i] - c[i - 1]);
  }
  // Signed efficiency ratio. A rebound that merely retraces a selloff
  // contributes little to breadth, even when its six-hour return is high.
  const efficiency = path ? (price - c[Math.max(0, n - 18)]) / path : 0;
  const vol = Math.max(0.0045, Math.sqrt(squares / clamp(n, 1, 18)));
  const fast = ret(3), mid = ret(6), slow = ret(12);
  const recent = c.slice(-9);
  const average = recent.reduce((sum, v) => sum + v, 0) / recent.length;
  const rising = n >= 4 && efficiency >= 0.25 && mid > Math.max(0.006, vol) &&
    slow > 0 && price > average;
  const breakout = n >= 4 && price >= Math.max(...c.slice(-7, -1));
  const pullback = price >= Math.max(...recent) * (1 - 1.5 * vol) && ret(1) > 0;
  const leader = rising && fast > 0 && ret(1) < 3 * vol && (breakout || pullback);
  // Keep absolute momentum in the ranking while discounting volatile outliers.
  const strength = (mid + 0.65 * slow + 0.35 * fast) / Math.sqrt(vol);

  // Test oversold conditions AT the trough, before the rebound changes RSI.
  // Require two improving closes, or a single decisive reclaim of the prior two.
  let dip = 0;
  if (n >= 10 && ret(1) > 0) {
    const low = c[n - 1] >= c[n - 2] ? n - 2 : n - 1;
    const bounce = price / c[low] - 1;
    const draw = 1 - c[low] / Math.max(...c.slice(Math.max(0, low - 23), low + 1));
    const flush = 1 - c[low] / c[low - 5];
    const reclaimed = low === n - 2 || (price > c[n - 2] && price > c[n - 3]);
    if (draw >= Math.max(0.04, 4 * vol) && flush > 2 * vol && rsi(c, low) <= 26 &&
        reclaimed && bounce >= 0.55 * vol && bounce < 0.65 * draw) {
      dip = (draw + flush - bounce) / vol;
    }
  }
  return { symbol, price, vol, efficiency, rising, leader, strength, dip, fast, mid, average,
    last: ret(1), rsi: rsi(c, n) };
}
type Signal = ReturnType<typeof signal>;

function slippage(state: BarsState, symbol: string, size: bigint, vol: number, sell: boolean) {
  const impact = Number(state.impactBps(symbol, size) ?? 0n);
  // Limits include the close-to-open gap. Give protective exits more room.
  const buffer = Math.ceil(Math.max(200, 20_000 * vol)) + (sell ? 150 : 0);
  return Math.min(sell ? 750 : 500, state.hello.fees.slippage_bps + impact + buffer);
}

function shouldExit(h: Holding, s: Signal, gain: number, age: number, weak: boolean) {
  const trend = h.style === 'trend';
  const stop = clamp(2.4 * h.vol, 0.018, 0.05);
  const trail = clamp((trend && !weak ? 2.8 : 1.8) * h.vol, 0.015, 0.045);
  if (gain <= -stop || s.price <= h.high * (1 - trail)) return true;

  // Let steady rallies compound. RSI alone can stay pinned in a strong trend.
  if (gain > 0.012 && (s.last > 3 * h.vol || (s.rsi > 88 && s.fast > 4 * h.vol))) return true;
  if (!trend) return gain >= Math.max(0.018, 2.2 * h.vol) || s.rsi >= 75 || age >= 7;
  if (weak && s.price < s.average && s.fast < 0) return true;
  return age >= 12 && (gain < 0.005 || s.mid <= 0);
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  const signals: Signal[] = [];
  for (const bar of batch.bars) {
    const c = history.get(bar.symbol) ?? [];
    c.push(Number(bar.c));
    if (c.length > 26) c.shift();
    history.set(bar.symbol, c);
    signals.push(signal(bar.symbol, c));
  }
  if (state.warmingUp) return [];

  const hour = batch.seq - state.warmupBars;
  const left = WINDOW - 1 - hour; // remaining fill opportunities, excluding this close
  const { caps, fees } = state.hello;
  // With one-bar latency every previous order has resolved. Only confirmed
  // fills change counters, start holding periods or activate cooldowns.
  for (const fill of batch.fills) {
    const { symbol, side } = fill;
    if (fill.status !== 'filled') {
      if (side === 'buy') eligibleAt.set(symbol, hour + 1);
      continue;
    }
    ++filled;
    if (side === 'buy') {
      const entry = pending.get(symbol)!;
      holdings.set(symbol, { ...entry, opened: hour, high: Number(fill.price), exiting: false });
    } else {
      holdings.delete(symbol);
      eligibleAt.set(symbol, hour + 4);
    }
  }
  pending.clear();
  if (!peak) peak = BigInt(state.hello.capital.quote_units);
  if (state.equity > peak) peak = state.equity;
  if (state.equity * 100n <= peak * 93n) halted = true;

  // Missing symbols do not vote for risk. Five of seven must be advancing
  // with conviction before the portfolio can approach full investment.
  const breadth = signals.filter(s => s.rising).length;
  const strong = signals.filter(s =>
    s.rising && s.efficiency >= 0.35 && s.mid >= 1.6 * s.vol).length >= 5;
  const weak = breadth < 3;
  const orders: OrderInput[] = [];
  for (const [symbol, pos] of state.positions) {
    const h = holdings.get(symbol)!;
    const s = signals.find(x => x.symbol === symbol);
    const value = state.value(symbol, pos.qty);
    if (s) {
      h.high = Math.max(h.high, s.price);
      const gain = Number(value) / Number(pos.cost) - 1;
      h.exiting ||= shouldExit(h, s, gain, hour - h.opened + 1, weak);
    }
    // An automatic flatten won't count. Start early enough for rejected exits.
    h.exiting ||= h.style === 'probe' || halted || (left <= 4 && filled < MIN_TRADES);
    if (h.exiting && orders.length < caps.max_orders_per_bar) {
      orders.push({ symbol, side: 'sell', qty: pos.qty,
        max_slippage_bps: slippage(state, symbol, value, h.vol, true) });
    }
  }

  // Neither sale proceeds nor vacated slots are available until the next batch.
  const limit = Math.min(4, caps.max_open_positions);
  const available = signals.filter(s => !state.positions.has(s.symbol) &&
    hour >= (eligibleAt.get(s.symbol) ?? 0));
  let cash = state.cash;
  const minimum = BigInt(fees.min_notional_quote_units);
  function buy(s: Signal, style: Style, target: bigint) {
    const symbol = s.symbol;
    if (pending.has(symbol) || state.positions.size + pending.size >= limit ||
        orders.length >= caps.max_orders_per_bar) return;
    const size = min(min(cash, state.weightRoom(symbol)), target);
    if (size < minimum) return;
    orders.push({ side: 'buy', symbol, notional_quote_units: size,
      max_slippage_bps: slippage(state, symbol, size, s.vol, false) });
    pending.set(symbol, { style, vol: s.vol });
    cash -= size;
  }

  // The protocol has no end time. Pause entries around the expected finish,
  // then resume normally if more scored batches actually arrive.
  if (!halted && (left > 4 || left < 0)) {
    const slots = strong ? 4 : 2;
    const reserve = state.equity * (strong ? 1n : 45n) / 100n;
    const isTrend = (s: Signal) => breadth >= 4 && s.leader;
    const candidates = available.filter(s => isTrend(s) || s.dip > 0);
    // Rank trends first, then use any free slots for confirmed rebounds.
    candidates.sort((a, b) => Number(isTrend(b)) - Number(isTrend(a)) ||
      (isTrend(a) ? b.strength - a.strength : b.dip - a.dip));
    for (const s of candidates) {
      if (state.positions.size + pending.size >= slots || cash <= reserve) break;
      // Avoid allocating two slots to essentially the same SOL exposure.
      const twin = s.symbol === 'SOL' ? 'JITOSOL' : s.symbol === 'JITOSOL' ? 'SOL' : null;
      if (twin && (state.positions.has(twin) || pending.has(twin))) continue;
      const trend = isTrend(s);
      const base = trend ? (strong ? 2500 : 1900) : 1100;
      const weight = Math.floor(base * clamp(0.013 / s.vol, 0.4, 1));
      const target = state.equity * BigInt(weight) / BPS;
      if (cash - reserve >= target / 2n) buy(s, trend ? 'trend' : 'dip', min(target, cash - reserve));
    }
  }

  // One round trip due every ten scored hours through hour 40. Budget one
  // future sale per holding, but never credit it to the actual fill count.
  // Probes are the sole exception to the brake, each just five minimum lots.
  const due = Math.min(MIN_TRADES, 2 * Math.floor((hour + 1) / 10));
  if (filled < due && left !== 0) {
    available.sort((a, b) => a.vol - b.vol);
    for (const s of available) {
      if (filled + state.positions.size + 2 * pending.size >= due) break;
      buy(s, 'probe', 5n * minimum);
    }
  }
  return orders;
}

await runBars({ onBatch });
