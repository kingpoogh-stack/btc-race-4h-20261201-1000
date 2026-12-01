import { BPS, runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const FAST_BARS = 8;
const SLOW_BARS = 21;
const MAX_SLIPPAGE_BPS = 100;

// Strategy parameters (Variant f: Main TP60/SL80, Probe TP25/SL15/mh6)
const MAIN_TP_BPS = 60n;
const MAIN_SL_BPS = 80n;
const PROBE_ENABLED = true;
const PROBE_SIZE = 100_000_000n; // 100 USDC in micro-USDC
const PROBE_TP_BPS = 25n;
const PROBE_SL_BPS = 15n;
const PROBE_MAX_HOLD = 6;

interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

interface Series {
  fast: Ema;
  slow: Ema;
  gap: number | null;
  now: number | null;
  down: boolean;
}

const series = new Map<string, Series>();

function step(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
}

function push(bar: Bar): { s: Series; crossUp: boolean; crossDown: boolean } {
  let s = series.get(bar.symbol);
  if (s === undefined) {
    s = { fast: { span: FAST_BARS, warm: [], value: null }, slow: { span: SLOW_BARS, warm: [], value: null }, gap: null, now: null, down: false };
    series.set(bar.symbol, s);
  }
  const c = Number(bar.c);
  step(s.fast, c);
  step(s.slow, c);
  s.gap = s.now;
  s.now = s.fast.value !== null && s.slow.value !== null ? s.fast.value - s.slow.value : null;

  let crossUp = false;
  let crossDown = false;
  if (s.gap !== null && s.now !== null && bar.v !== '0') {
    if (s.now > 0 && s.gap <= 0) crossUp = true;
    if (s.now < 0 && s.gap >= 0) crossDown = true;
  }
  if (s.now === null || s.now >= 0) s.down = false;
  return { s, crossUp, crossDown };
}

interface PositionMeta {
  type: 'main' | 'probe';
  barsHeld: number;
}

const positionsMeta = new Map<string, PositionMeta>();

await runBars({
  onBatch(state, batch) {
    const crossUpSet = new Set<string>();
    const uptrendSet = new Set<string>();
    const fresh = new Set<string>();

    for (const bar of batch.bars) {
      fresh.add(bar.symbol);
      const { s, crossUp } = push(bar);
      if (s.now !== null && s.now > 0) {
        uptrendSet.add(bar.symbol);
      }
      if (crossUp) {
        crossUpSet.add(bar.symbol);
      }
    }

    for (const symbol of positionsMeta.keys()) {
      if (!state.positions.has(symbol)) {
        positionsMeta.delete(symbol);
      }
    }
    for (const meta of positionsMeta.values()) {
      meta.barsHeld++;
    }

    if (state.warmingUp) return [];

    const { caps, fees } = state.hello;
    const sells: SellInput[] = [];
    const entries: { symbol: string; type: 'main' | 'probe'; notional?: bigint }[] = [];

    for (const { symbol } of state.hello.symbols) {
      if (!fresh.has(symbol)) continue;
      const held = state.positions.get(symbol);
      const meta = positionsMeta.get(symbol);

      if (held !== undefined && meta !== undefined) {
        const value = state.value(symbol, held.qty);
        let exit = false;

        if (meta.type === 'main') {
          const tpValue = (held.cost * (10000n + MAIN_TP_BPS)) / BPS;
          const slValue = (held.cost * (10000n - MAIN_SL_BPS)) / BPS;
          const s = series.get(symbol);
          const sellSignal = s ? s.down : false;

          if (value >= tpValue || value <= slValue || sellSignal) {
            exit = true;
          }
        } else {
          const tpValue = (held.cost * (10000n + PROBE_TP_BPS)) / BPS;
          const slValue = (held.cost * (10000n - PROBE_SL_BPS)) / BPS;

          if (value >= tpValue || value <= slValue || meta.barsHeld >= PROBE_MAX_HOLD) {
            exit = true;
          }
        }

        if (exit) {
          sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          positionsMeta.delete(symbol);
        }
      } else if (held === undefined && !positionsMeta.has(symbol)) {
        if (crossUpSet.has(symbol)) {
          entries.push({ symbol, type: 'main' });
        } else if (PROBE_ENABLED && uptrendSet.has(symbol)) {
          entries.push({ symbol, type: 'probe', notional: PROBE_SIZE });
        }
      }
    }

    const orders: (SellInput | BuyInput)[] = sells.slice(0, caps.max_orders_per_bar);
    const slots = Math.min(state.hello.symbols.length, caps.max_open_positions);
    const stake = state.equity / BigInt(slots);
    const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
    let room = slots - state.positions.size + sells.length;
    let cash = state.cash;

    for (const entry of entries) {
      if (room <= 0 || orders.length >= caps.max_orders_per_bar) break;
      let slice: bigint;
      if (entry.type === 'main') {
        slice = stake < byWeight ? stake : byWeight;
        if (cash < slice) slice = cash;
      } else {
        slice = entry.notional!;
        if (cash < slice) slice = cash;
      }

      if (slice === 0n || slice < BigInt(fees.min_notional_quote_units)) continue;

      orders.push({ side: 'buy', symbol: entry.symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
      positionsMeta.set(entry.symbol, { type: entry.type, barsHeld: 0 });
      cash -= slice;
      room--;
    }

    return orders;
  },
});
