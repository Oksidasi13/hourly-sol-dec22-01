// Hourly Solana Trading Bot Challenge (Dec 22) — "Basket With a Trailing Guard".
//
// The final window is only 72 hourly bars with no warm-up, so the bot starts
// fully invested like the buy-and-hold baseline and earns its margin by
// cutting losers early instead of by timing an entry:
//
//   1. First tradable bar: buy an equal notional slice of every priced symbol
//      (capped by max_weight_bps), exactly the baseline's basket.
//   2. Trailing guard: track each position's peak close since entry; if the
//      close falls 2.5% or more below that peak, sell the whole position.
//      In a falling tape this banks the basket into cash asset by asset; in a
//      rising tape it only trims names that have already rolled over.
//   3. Re-entry (once per symbol): at least 12 bars after an exit, only if the
//      18-bar return is above +3% and the 6-bar return is positive — a proven
//      recovery, not a dip. Size is one basket slice (equity / universe).
//   4. Leader top-up: every 6 bars, a held symbol up more than 5% over 18 bars
//      and below 20% weight is topped up toward 20% from idle cash, so freed
//      cash concentrates in proven strength rather than sitting out a rally.
//   5. Trade-count insurance: the guardrails require at least 8 trades. If by
//      bar 54 fewer than 12 orders have been sent (a smooth, guard-free tape),
//      rebalance the held basket back to equal weights; if still short at bar
//      60, trim 5% of the largest position.
//
// Deterministic: no clock, no environment, no randomness. Slippage is left
// wide open like the house baselines (max_slippage_bps = 10_000) so a guard
// exit always fills at the next open; the modelled fee/slippage/impact is
// charged by the replay regardless.

import { BPS, runBars, type BarsState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const MAX_SLIPPAGE_BPS = 10_000;
const TRAIL = 0.025; // exit when close <= peak close * (1 - TRAIL)
const REENTRY_COOLDOWN_BARS = 12;
const REENTRY_LOOKBACK = 18;
const REENTRY_MIN_RETURN = 0.03;
const TOPUP_EVERY_BARS = 6;
const TOPUP_LOOKBACK = 18;
const TOPUP_MIN_RETURN = 0.05;
const TOPUP_TARGET_WEIGHT = 0.2;
const REBALANCE_BAR = 54;
const TRIM_BAR = 60;

/** Close history per symbol (as plain numbers; ratios are all we need). */
const closes = new Map<string, number[]>();
/** Peak close since entry, per held symbol. */
const peak = new Map<string, number>();
/** Relative bar of the last guard exit, and re-entries used, per symbol. */
const exitBar = new Map<string, number>();
const reentries = new Map<string, number>();

let started = false;
const openingAttempted = new Set<string>();
const openingRetried = new Set<string>();
let ordersSent = 0;
let pendingRebalanceBuys = false;

function price(state: BarsState, symbol: string): number | null {
  const bar = state.latest.get(symbol);
  const meta = state.symbols.get(symbol);
  if (bar === undefined || meta === undefined) return null;
  return Number(BigInt(bar.c)) / 10 ** meta.price_scale;
}

/** Trailing return over `lookback` bars, or null without enough history. */
function trailingReturn(symbol: string, lookback: number): number | null {
  const h = closes.get(symbol);
  if (h === undefined || h.length <= lookback) return null;
  const then = h[h.length - 1 - lookback];
  if (then === undefined || then <= 0) return null;
  return h[h.length - 1] / then - 1;
}

function weight(state: BarsState, symbol: string): number {
  const held = state.positions.get(symbol);
  if (held === undefined || state.equity === 0n) return 0;
  return Number(state.value(symbol, held.qty)) / Number(state.equity);
}

function buy(state: BarsState, symbol: string, notional: bigint): BuyInput | null {
  const room = state.weightRoom(symbol);
  const slice = notional < room ? notional : room;
  if (slice < BigInt(state.hello.fees.min_notional_quote_units)) return null;
  return { side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

await runBars({
  onBatch(state, batch) {
    const symbols = state.hello.symbols.map((s) => s.symbol);
    for (const symbol of symbols) {
      const p = price(state, symbol);
      if (p !== null) {
        const h = closes.get(symbol) ?? [];
        h.push(p);
        closes.set(symbol, h);
      }
    }
    if (state.warmingUp) return [];
    const rel = batch.seq - state.warmupBars;
    const { caps } = state.hello;

    const reply = (orders: OrderInput[]): OrderInput[] => {
      ordersSent += orders.length;
      return orders.slice(0, caps.max_orders_per_bar);
    };

    // 1. Opening basket: equal slices of everything priced.
    if (!started) {
      const priced = symbols.filter((s) => state.close(s) !== null);
      if (priced.length === 0) return [];
      if (priced.length < symbols.length && rel < 3) return []; // brief wait for a full basket
      started = true;
      const n = Math.min(priced.length, caps.max_open_positions, caps.max_orders_per_bar);
      const even = state.cash / BigInt(n);
      const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
      const slice = even < byWeight ? even : byWeight;
      const orders: BuyInput[] = [];
      for (const symbol of priced.slice(0, n)) {
        const order = buy(state, symbol, slice);
        if (order !== null) {
          orders.push(order);
          openingAttempted.add(symbol);
          const p = price(state, symbol);
          if (p !== null) peak.set(symbol, p);
        }
      }
      return reply(orders);
    }

    // 1b. Retry an opening slice that never filled (e.g. no bar at the fill
    // open), once per symbol and only in the first few bars.
    if (rel <= 6 && state.cash > 0n) {
      const missing = symbols.filter(
        (s) => openingAttempted.has(s) && !openingRetried.has(s) && !state.positions.has(s) && !exitBar.has(s) && state.close(s) !== null,
      );
      if (missing.length > 0) {
        const slice = state.equity / BigInt(symbols.length);
        let cash = state.cash;
        const orders: BuyInput[] = [];
        for (const symbol of missing) {
          if (cash === 0n) break;
          const order = buy(state, symbol, slice < cash ? slice : cash);
          openingRetried.add(symbol);
          if (order !== null) {
            orders.push(order);
            cash -= BigInt(order.notional_quote_units as bigint);
            const p = price(state, symbol);
            if (p !== null) peak.set(symbol, p);
          }
        }
        if (orders.length > 0) return reply(orders);
      }
    }

    // 2. Trailing guard exits (checked every bar, sold in full).
    const sells: SellInput[] = [];
    for (const symbol of symbols) {
      const held = state.positions.get(symbol);
      const p = price(state, symbol);
      if (held === undefined || p === null) continue;
      const pk = Math.max(peak.get(symbol) ?? p, p);
      peak.set(symbol, pk);
      if (p <= pk * (1 - TRAIL)) {
        sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        peak.delete(symbol);
        exitBar.set(symbol, rel);
      }
    }
    if (sells.length > 0) return reply(sells);

    // 5a. Second half of the trade-count rebalance: buys funded by its sells.
    if (pendingRebalanceBuys) {
      pendingRebalanceBuys = false;
      const held = symbols.filter((s) => state.positions.has(s));
      if (held.length > 0 && state.cash > 0n) {
        const target = 1 / held.length;
        let cash = state.cash;
        const orders: BuyInput[] = [];
        for (const symbol of held) {
          const w = weight(state, symbol);
          if (w >= target - 0.02 || cash === 0n) continue;
          const want = BigInt(Math.floor((target - w) * Number(state.equity)));
          const order = buy(state, symbol, want < cash ? want : cash);
          if (order !== null) {
            orders.push(order);
            cash -= BigInt(order.notional_quote_units as bigint);
          }
        }
        if (orders.length > 0) return reply(orders);
      }
    }

    // 3. Re-entry into a proven recovery, once per symbol.
    const recoveries = symbols
      .filter((s) => !state.positions.has(s) && exitBar.has(s) && (reentries.get(s) ?? 0) < 1)
      .filter((s) => rel - (exitBar.get(s) ?? 0) >= REENTRY_COOLDOWN_BARS)
      .map((s) => ({ s, r18: trailingReturn(s, REENTRY_LOOKBACK), r6: trailingReturn(s, 6) }))
      .filter((x) => x.r18 !== null && x.r18 > REENTRY_MIN_RETURN && x.r6 !== null && x.r6 > 0)
      .sort((a, b) => (b.r18 ?? 0) - (a.r18 ?? 0));
    if (recoveries.length > 0 && state.cash > 0n) {
      const slice = state.equity / BigInt(symbols.length);
      let cash = state.cash;
      const orders: BuyInput[] = [];
      for (const { s } of recoveries) {
        if (cash === 0n || orders.length >= caps.max_orders_per_bar) break;
        const order = buy(state, s, slice < cash ? slice : cash);
        if (order !== null) {
          orders.push(order);
          cash -= BigInt(order.notional_quote_units as bigint);
          reentries.set(s, (reentries.get(s) ?? 0) + 1);
          const p = price(state, s);
          if (p !== null) peak.set(s, p);
        }
      }
      if (orders.length > 0) return reply(orders);
    }

    // 4. Top up proven leaders from idle cash.
    if (rel % TOPUP_EVERY_BARS === 0 && state.cash * 25n > state.equity) {
      const leaders = symbols
        .filter((s) => state.positions.has(s) && weight(state, s) < TOPUP_TARGET_WEIGHT - 0.01)
        .map((s) => ({ s, r: trailingReturn(s, TOPUP_LOOKBACK) }))
        .filter((x) => x.r !== null && x.r > TOPUP_MIN_RETURN)
        .sort((a, b) => (b.r ?? 0) - (a.r ?? 0))
        .slice(0, 3);
      let cash = state.cash;
      const orders: BuyInput[] = [];
      for (const { s } of leaders) {
        if (cash === 0n) break;
        const want = BigInt(Math.floor((TOPUP_TARGET_WEIGHT - weight(state, s)) * Number(state.equity)));
        const order = buy(state, s, want < cash ? want : cash);
        if (order !== null) {
          orders.push(order);
          cash -= BigInt(order.notional_quote_units as bigint);
        }
      }
      if (orders.length > 0) return reply(orders);
    }

    // 5b. Trade-count insurance: equal-weight rebalance, then a small trim.
    if (rel === REBALANCE_BAR && ordersSent < 12) {
      const held = symbols.filter((s) => state.positions.has(s));
      if (held.length >= 2) {
        const target = 1 / held.length;
        const orders: SellInput[] = [];
        for (const symbol of held) {
          const w = weight(state, symbol);
          const pos = state.positions.get(symbol)!;
          if (w > target + 0.02) {
            const qty = (pos.qty * BigInt(Math.floor(((w - target) / w) * 1_000_000))) / 1_000_000n;
            if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          }
        }
        if (orders.length > 0) {
          pendingRebalanceBuys = true;
          return reply(orders);
        }
      }
    }
    if (rel === TRIM_BAR && ordersSent < 10) {
      const held = symbols
        .filter((s) => state.positions.has(s))
        .sort((a, b) => weight(state, b) - weight(state, a));
      const top = held[0];
      if (top !== undefined) {
        const qty = state.positions.get(top)!.qty / 20n;
        if (qty > 0n) return reply([{ side: 'sell', symbol: top, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }]);
      }
    }

    return [];
  },
});
