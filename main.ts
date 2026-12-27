/**
 * Rebound entries with price-based exits.
 *
 * The exit thresholds compare each new close with the entry fill price observed in
 * batch.fills, not with the cost carried in state.positions. That cost is an aggregate
 * quote-unit total for the whole position and includes fees; a close or fill price is a
 * per-unit price at the symbol's price scale. Comparing those two kinds of values
 * directly would be meaningless, and even cost divided by quantity would make the 6%
 * profit / 5% loss bands include fees rather than just the market move. The fill record
 * is the authoritative execution price actually paid, so it is the matching per-unit
 * baseline for later closes.
 */
import { runBars } from './vendor/makefun-bars.ts';
import type { OrderInput } from './vendor/makefun-bars.ts';

type SymbolState = {
  closePriceHistory: number[];
  entryFillPrice: number | null;
  batchesHeldSinceEntry: number;
  lastExitBatchSeq: number | null;
};

const symbolStates = new Map<string, SymbolState>();

function getSymbolState(symbol: string): SymbolState {
  let state = symbolStates.get(symbol);
  if (state === undefined) {
    state = { closePriceHistory: [], entryFillPrice: null, batchesHeldSinceEntry: 0, lastExitBatchSeq: null };
    symbolStates.set(symbol, state);
  }
  return state;
}

function minAmount(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

function shouldExitPosition(latestClose: number, entryFillPrice: number, batchesHeldSinceEntry: number): boolean {
  return latestClose >= entryFillPrice * 1.06 || latestClose <= entryFillPrice * 0.95 || batchesHeldSinceEntry >= 72;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      getSymbolState(bar.symbol).closePriceHistory.push(Number(bar.c));
    }

    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      const symbolState = getSymbolState(fill.symbol);
      if (fill.side === 'buy') {
        symbolState.entryFillPrice = Number(fill.price);
        symbolState.batchesHeldSinceEntry = 0;
      } else {
        symbolState.entryFillPrice = null;
        symbolState.batchesHeldSinceEntry = 0;
        symbolState.lastExitBatchSeq = batch.seq;
      }
    }

    for (const [symbol, position] of state.positions) {
      if (position.qty > 0n) getSymbolState(symbol).batchesHeldSinceEntry += 1;
    }

    if (state.warmingUp) return [];

    const orders: OrderInput[] = [];

    for (const [symbol, position] of state.positions) {
      if (position.qty <= 0n) continue;
      const symbolState = getSymbolState(symbol);
      const closePriceHistory = symbolState.closePriceHistory;
      const latestClose = closePriceHistory[closePriceHistory.length - 1];
      if (latestClose === undefined || symbolState.entryFillPrice === null) continue;
      if (shouldExitPosition(latestClose, symbolState.entryFillPrice, symbolState.batchesHeldSinceEntry)) {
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

        const symbolState = getSymbolState(symbol);
        if (symbolState.lastExitBatchSeq !== null && batch.seq - symbolState.lastExitBatchSeq < 12) continue;

        const closePriceHistory = symbolState.closePriceHistory;
        if (closePriceHistory.length <= 24) continue;

        const latestClose = closePriceHistory[closePriceHistory.length - 1]!;
        const close24BarsAgo = closePriceHistory[closePriceHistory.length - 25]!;
        if (!(latestClose <= close24BarsAgo * 0.96)) continue;

        let lowestRecentClose = Infinity;
        for (let i = closePriceHistory.length - 24; i < closePriceHistory.length; i++) {
          const close = closePriceHistory[i]!;
          if (close < lowestRecentClose) lowestRecentClose = close;
        }
        if (!(latestClose > lowestRecentClose * 1.01)) continue;
        if (stake <= 0n || stake < minNotional) continue;

        orders.push({ side: 'buy', symbol, notional_quote_units: stake, max_slippage_bps: 100 });
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
