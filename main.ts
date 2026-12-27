import { runBars } from './vendor/makefun-bars.ts';
import type { OrderInput } from './vendor/makefun-bars.ts';

type SymbolState = {
  closes: number[];
  entryPrice: number | null;
  heldBatches: number;
  lastExitSeq: number | null;
};

const symbols = new Map<string, SymbolState>();

function symbolState(symbol: string): SymbolState {
  let s = symbols.get(symbol);
  if (s === undefined) {
    s = { closes: [], entryPrice: null, heldBatches: 0, lastExitSeq: null };
    symbols.set(symbol, s);
  }
  return s;
}

function minAmount(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      symbolState(bar.symbol).closes.push(Number(bar.c));
    }

    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      const s = symbolState(fill.symbol);
      if (fill.side === 'buy') {
        s.entryPrice = Number(fill.price);
        s.heldBatches = 0;
      } else {
        s.entryPrice = null;
        s.heldBatches = 0;
        s.lastExitSeq = batch.seq;
      }
    }

    for (const [symbol, position] of state.positions) {
      if (position.qty > 0n) symbolState(symbol).heldBatches += 1;
    }

    if (state.warmingUp) return [];

    const orders: OrderInput[] = [];

    for (const [symbol, position] of state.positions) {
      if (position.qty <= 0n) continue;
      const s = symbolState(symbol);
      const close = s.closes[s.closes.length - 1];
      if (close === undefined || s.entryPrice === null) continue;
      if (close >= s.entryPrice * 1.06 || close <= s.entryPrice * 0.95 || s.heldBatches >= 72) {
        orders.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: 100 });
      }
    }

    const symbolCount = state.hello.symbols.length;
    if (symbolCount > 0) {
      const fivePercentEquity = state.equity / 20n;
      const weightCap = (state.equity * BigInt(state.hello.caps.max_weight_bps)) / 10_000n;
      const cashShare = state.cash / BigInt(symbolCount);
      const stake = minAmount(minAmount(fivePercentEquity, weightCap), cashShare);
      const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

      for (const { symbol } of state.hello.symbols) {
        const position = state.positions.get(symbol);
        if (position !== undefined && position.qty > 0n) continue;

        const s = symbolState(symbol);
        if (s.lastExitSeq !== null && batch.seq - s.lastExitSeq < 12) continue;

        const closes = s.closes;
        if (closes.length <= 24) continue;

        const latest = closes[closes.length - 1]!;
        const earlier = closes[closes.length - 25]!;
        if (!(latest <= earlier * 0.96)) continue;

        let lowest = Infinity;
        for (let i = closes.length - 24; i < closes.length; i++) {
          const close = closes[i]!;
          if (close < lowest) lowest = close;
        }
        if (!(latest > lowest * 1.01)) continue;
        if (stake <= 0n || stake < minNotional) continue;

        orders.push({ side: 'buy', symbol, notional_quote_units: stake, max_slippage_bps: 100 });
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
