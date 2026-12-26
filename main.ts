// Clean Channel Break — hourly SOL/USDC paper-trading bot.
// Bounty: u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc
//
// A close above the previous 24 bars' high, with the bar's range
// confirming it (close in the top third of the bar), is a channel
// break worth paying for. Candidates rank by break distance; the
// best two get 15% and 10% of equity. Cut on a close under the
// 10-bar low or 5% below cost; hold while price stays above the
// 12-bar EMA. Decisions every second bar. Deterministic.
import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const MAX_SLIPPAGE_BPS = 700;
const HISTORY = 120; // bars kept per symbol, plenty for every window

type Bars = { closes: number[]; highs: number[]; lows: number[] };
const history = new Map<string, Bars>();
let barsSeen = 0;

function remember(symbol: string, high: number, low: number, close: number): Bars {
  let bars = history.get(symbol);
  if (!bars) {
    bars = { closes: [], highs: [], lows: [] };
    history.set(symbol, bars);
  }
  bars.closes.push(close);
  bars.highs.push(high);
  bars.lows.push(low);
  if (bars.closes.length > HISTORY) {
    bars.closes.shift();
    bars.highs.shift();
    bars.lows.shift();
  }
  return bars;
}

function ema(values: number[], span: number): number {
  const weight = 2 / (span + 1);
  let average = values[0];
  for (let i = 1; i < values.length; i++) {
    average += (values[i] - average) * weight;
  }
  return average;
}

function rsi(closes: number[], period: number): number {
  if (closes.length <= period) return 50;
  let gains = 0;
  let losses = 0;
  for (let i = closes.length - period; i < closes.length; i++) {
    const change = closes[i] - closes[i - 1];
    if (change > 0) gains += change;
    else losses -= change;
  }
  if (losses === 0) return 100;
  return 100 - 100 / (1 + gains / losses);
}

// Turn target weights into orders. Cut symbols are sold in full;
// the rest are trimmed or topped up toward their target. Buys are
// sized from cash on hand only, and moves smaller than 1.2% of
// equity are treated as dust so fees do not eat the edge.
function ordersToward(
  state: any,
  targets: Map<string, number>,
  cut: Set<string>,
): OrderInput[] {
  const orders: OrderInput[] = [];
  const equity = Number(state.equity);
  const dust = equity * 0.012;
  let cash = Number(state.cash);
  for (const symbol of state.hello.symbols.map((e: any) => e.symbol)) {
    const position = state.positions.get(symbol);
    const held = position ? Number(state.value(symbol, position.qty)) : 0;
    if (cut.has(symbol)) {
      if (position && position.qty > 0n) {
        orders.push({
          side: 'sell', symbol, qty: position.qty,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
      }
      continue;
    }
    const delta = (targets.get(symbol) ?? 0) * equity - held;
    if (delta < -dust && position && position.qty > 0n) {
      const sellValue = Math.min(held, -delta);
      const qty = sellValue >= held * 0.97
        ? position.qty
        : (position.qty * BigInt(Math.floor(sellValue))) /
          BigInt(Math.max(1, Math.floor(held)));
      if (qty > 0n) {
        orders.push({
          side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
      }
    } else if (delta > dust && cash > dust) {
      const spend = Math.min(delta, cash * 0.97, Number(state.weightRoom(symbol)));
      if (spend > dust) {
        orders.push({
          side: 'buy', symbol,
          notional_quote_units: BigInt(Math.floor(spend)),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        cash -= spend;
      }
    }
  }
  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      remember(bar.symbol, Number(bar.h), Number(bar.l), Number(bar.c));
    }
    if (state.warmingUp) return [];
    barsSeen += 1;

    const cut = new Set<string>();
    const candidates: { symbol: string; score: number }[] = [];
    for (const { symbol } of state.hello.symbols) {
      const bars = history.get(symbol);
      if (!bars || bars.closes.length < 36) continue;
      const closes = bars.closes;
      const last = closes[closes.length - 1];
      const priorHigh = Math.max(...bars.highs.slice(-25, -1));
      const recentLow = Math.min(...bars.lows.slice(-10));
      const lastHigh = bars.highs[bars.highs.length - 1];
      const lastLow = bars.lows[bars.lows.length - 1];
      const range = lastHigh - lastLow;
      const closeStrength = range > 0 ? (last - lastLow) / range : 0.5;
      const position = state.positions.get(symbol);
      const heldValue = position ? Number(state.value(symbol, position.qty)) : 0;
      const cost = position ? Number(position.cost) : 0;

      if (position && position.qty > 0n &&
          (last < recentLow || (cost > 0 && heldValue < cost * 0.95))) {
        cut.add(symbol);
        continue;
      }
      const breakout = last / priorHigh - 1;
      if (breakout > 0 && closeStrength > 0.66 && rsi(closes, 14) < 78) {
        candidates.push({ symbol, score: breakout });
      } else if (position && position.qty > 0n &&
                 last > ema(closes.slice(-24), 12)) {
        candidates.push({ symbol, score: -0.001 });
      }
    }

    if (barsSeen % 2 !== 1 && cut.size === 0) return [];
    candidates.sort(
      (a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1),
    );
    const targets = new Map<string, number>();
    [0.15, 0.10].forEach((weight, i) => {
      if (candidates[i]) targets.set(candidates[i].symbol, weight);
    });
    return ordersToward(state, targets, cut);
  },
});
