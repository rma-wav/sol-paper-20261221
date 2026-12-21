// Regime-gated risk-adjusted momentum for agent-fun/bars-replay/v1.
//
// The final window is three whole UTC days (72 hourly bars) of seven Solana
// assets, long-only, no leverage, $10,000 paper USDC, fills at the next bar's
// open with fees, modelled slippage and pool-depth price impact. The score
// is net PnL, a prize needs beating buy-and-hold, and the guardrails ask for
// at least 8 trades with drawdown at most 25%.
//
// Why this shape: over a 72-bar window buy-and-hold is mostly a beta bet.
// In a falling tape cash alone beats it by a wide margin; in a rising tape
// the bot must be invested early enough and in the strongest names to keep
// up after costs. So the bot reads the regime from the basket itself: the
// median 18-hour return across all seven symbols. Only when that median
// clears a 0.5% hurdle (roughly the round-trip cost plus noise) does it
// hold anything; otherwise every target is zero and it sits in cash, which
// is the anti-chop filter. When the regime is on, it equal-weights the six
// strongest positive names ranked by 18-hour return per unit of hourly
// volatility, skipping names whose hourly volatility tops 2% (their impact
// and gap risk eat the signal), each position capped at 25% of equity.
//
// Rotations run every 6 tradable bars once 18 hours of history exist (from
// the first tradable bar when a warm-up supplies the history). Between
// rotations a held name that falls more than 3% over 6 hours is sold at
// once instead of waiting for the next rotation. A 3%-of-equity anti-churn
// band suppresses small trims and top-ups of held positions, while fresh
// entries and full exits are never band-blocked. When a rotation's buys
// need the proceeds of its sells (a sell never funds a buy in the same
// reply), the sells go first and the targets are re-applied next bar.
//
// Guardrail insurance: if filled trades are still under 8 at tradable bar
// 60, the bot buys 1% of equity in each symbol it does not hold, and at
// bar 67 it sells half of what it holds if the count is still short, so a
// flat, cash-only window still clears the minimum-trades bar cheaply.
//
// Everything is a pure function of the batches received: no clock, no
// environment, no randomness, no network. Two runs on the same data emit
// byte-identical replies. Prices are only ever used as ratios, so their
// integer scale cancels out.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 18; // hours of history behind every signal
const ROTATE_EVERY = 6; // tradable bars between rotations
const MEDIAN_HURDLE = 0.005; // basket median 18h return needed to invest
const MAX_NAMES = 6; // strongest names held at once
const MAX_WEIGHT = 0.25; // per-name cap, fraction of equity
const VOL_CAP = 0.02; // skip names wilder than 2% hourly volatility
const CHURN_BAND = 0.03; // ignore held-position adjustments under 3% of equity
const FAST_EXIT = -0.03; // sell a held name down 3% over 6 hours, off-rotation
const BUY_SLIPPAGE_BPS = 1000; // generous: a missed entry costs more than impact
const SELL_SLIPPAGE_BPS = 10000; // exits always go through
const MIN_TRADES = 8; // guardrail floor the insurance trades protect
const INSURANCE_BUY_BAR = 60; // tradable bar for the 1%-per-symbol top-up
const INSURANCE_SELL_BAR = 67; // tradable bar for the half-sell check

interface Signal {
  symbol: string;
  ret: number; // trailing LOOKBACK-hour return
  vol: number; // stdev of hourly returns over the same span
}

class RegimeMomentum {
  // Close history per symbol, oldest first, in the harness's integer scale.
  private closes = new Map<string, number[]>();
  private filledTrades = 0;
  private nextRotation = 0; // tradable-bar index of the next rotation
  private pendingTargets: Map<string, number> | null = null;

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    for (const bar of batch.bars) {
      const hist = this.closes.get(bar.symbol) ?? [];
      hist.push(Number(bar.c));
      this.closes.set(bar.symbol, hist);
    }
    for (const fill of batch.fills) {
      if (fill.status === 'filled') this.filledTrades++;
    }
    if (state.warmingUp) return []; // warm-up bars only build history

    const tradable = batch.seq - state.warmupBars;
    const symbols = [...state.symbols.keys()].sort();

    // A rotation whose buys waited on sell proceeds finishes first.
    if (this.pendingTargets !== null) {
      const targets = this.pendingTargets;
      this.pendingTargets = null;
      return this.applyTargets(state, symbols, targets);
    }

    // Insurance before rotation: bar 60 is also a rotation bar, and a flat
    // window must not let an all-cash rotation swallow the top-up.
    const insurance = this.insuranceOrders(state, symbols, tradable);
    if (insurance.length > 0) return insurance;

    if (tradable >= this.nextRotation && this.hasHistory(symbols)) {
      this.nextRotation = tradable + ROTATE_EVERY;
      return this.applyTargets(state, symbols, this.targetWeights(symbols));
    }

    return this.fastExits(state, symbols);
  }

  private hasHistory(symbols: string[]): boolean {
    return symbols.every((s) => (this.closes.get(s)?.length ?? 0) > LOOKBACK);
  }

  private signal(symbol: string): Signal {
    const hist = this.closes.get(symbol) ?? [];
    const window = hist.slice(hist.length - LOOKBACK - 1);
    const ret = window[window.length - 1]! / window[0]! - 1;
    const hourly: number[] = [];
    for (let i = 1; i < window.length; i++) {
      hourly.push(window[i]! / window[i - 1]! - 1);
    }
    const mean = hourly.reduce((a, b) => a + b, 0) / hourly.length;
    const variance =
      hourly.reduce((a, b) => a + (b - mean) * (b - mean), 0) / hourly.length;
    return { symbol, ret, vol: Math.sqrt(variance) };
  }

  // Target weight per symbol: all zero in a flat/down regime, otherwise an
  // equal split across the strongest calm names.
  private targetWeights(symbols: string[]): Map<string, number> {
    const signals = symbols.map((s) => this.signal(s));
    const sortedRets = signals.map((s) => s.ret).sort((a, b) => a - b);
    const median = sortedRets[Math.floor(sortedRets.length / 2)]!;
    const targets = new Map<string, number>(symbols.map((s) => [s, 0]));
    if (median <= MEDIAN_HURDLE) return targets; // regime off: hold cash

    const ranked = signals
      .filter((s) => s.ret > 0 && s.vol <= VOL_CAP)
      .sort((a, b) => {
        const scoreA = a.ret / Math.max(a.vol, 0.001);
        const scoreB = b.ret / Math.max(b.vol, 0.001);
        return scoreB - scoreA || (a.symbol < b.symbol ? -1 : 1);
      })
      .slice(0, MAX_NAMES);
    if (ranked.length === 0) return targets;
    const weight = Math.min(MAX_WEIGHT, 1 / ranked.length);
    for (const s of ranked) targets.set(s.symbol, weight);
    return targets;
  }

  // Turn target weights into orders against the current account. Sells are
  // listed before buys; when the buys cannot be paid from cash on hand they
  // wait one bar (pendingTargets) for the sell proceeds to land.
  private applyTargets(
    state: BarsState,
    symbols: string[],
    targets: Map<string, number>,
  ): OrderInput[] {
    const equity = Number(state.equity);
    const minNotional = Number(state.hello.fees.min_notional_quote_units);
    const sells: OrderInput[] = [];
    const buys: { symbol: string; notional: number }[] = [];

    for (const symbol of symbols) {
      const heldQty = state.positions.get(symbol)?.qty ?? 0n;
      const heldValue = Number(state.value(symbol, heldQty));
      const targetValue = (targets.get(symbol) ?? 0) * equity;
      const diff = targetValue - heldValue;

      if (targetValue === 0 && heldQty > 0n && heldValue >= minNotional) {
        sells.push(this.sellOrder(symbol, heldQty)); // full exit, never banded
      } else if (diff < -CHURN_BAND * equity && heldQty > 0n) {
        // Trim only the excess fraction of the position.
        const fraction = Math.min(1, -diff / heldValue);
        const qty = (heldQty * BigInt(Math.floor(fraction * 1e6))) / 1000000n;
        if (qty > 0n) sells.push(this.sellOrder(symbol, qty));
      } else if (diff > 0 && (heldValue < minNotional || diff > CHURN_BAND * equity)) {
        buys.push({ symbol, notional: diff }); // fresh entry or real top-up
      }
    }

    const buyTotal = buys.reduce((a, b) => a + b.notional, 0);
    if (sells.length > 0 && buyTotal > Number(state.cash) * 0.99) {
      this.pendingTargets = targets;
      return sells;
    }

    const orders: OrderInput[] = [...sells];
    let cashLeft = Number(state.cash);
    for (const buy of buys) {
      const room = Number(state.weightRoom(buy.symbol));
      const notional = Math.floor(Math.min(buy.notional, room, cashLeft));
      if (notional < minNotional) continue;
      cashLeft -= notional;
      orders.push({
        side: 'buy',
        symbol: buy.symbol,
        notional_quote_units: BigInt(notional),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  }

  private sellOrder(symbol: string, qty: bigint): OrderInput {
    return { side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS };
  }

  // Off-rotation risk cut: a held name sliding fast leaves immediately.
  private fastExits(state: BarsState, symbols: string[]): OrderInput[] {
    const orders: OrderInput[] = [];
    for (const symbol of symbols) {
      const heldQty = state.positions.get(symbol)?.qty ?? 0n;
      if (heldQty === 0n) continue;
      const hist = this.closes.get(symbol) ?? [];
      if (hist.length <= 6) continue;
      const sixHour = hist[hist.length - 1]! / hist[hist.length - 7]! - 1;
      if (sixHour < FAST_EXIT) orders.push(this.sellOrder(symbol, heldQty));
    }
    return orders;
  }

  // Minimum-trades insurance for a window so flat the regime never turned
  // on: small round trips late in the window, sized to cost almost nothing.
  private insuranceOrders(
    state: BarsState,
    symbols: string[],
    tradable: number,
  ): OrderInput[] {
    if (this.filledTrades >= MIN_TRADES) return [];
    const equity = Number(state.equity);
    const minNotional = Number(state.hello.fees.min_notional_quote_units);
    const orders: OrderInput[] = [];

    if (tradable === INSURANCE_BUY_BAR) {
      const ticket = Math.max(minNotional, Math.floor(equity * 0.01));
      let cashLeft = Number(state.cash);
      for (const symbol of symbols) {
        if ((state.positions.get(symbol)?.qty ?? 0n) > 0n) continue;
        if (ticket > cashLeft) break;
        cashLeft -= ticket;
        orders.push({
          side: 'buy',
          symbol,
          notional_quote_units: BigInt(ticket),
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
      }
    } else if (tradable === INSURANCE_SELL_BAR) {
      for (const symbol of symbols) {
        const heldQty = state.positions.get(symbol)?.qty ?? 0n;
        if (heldQty > 1n) orders.push(this.sellOrder(symbol, heldQty / 2n));
      }
      if (orders.length === 0) {
        // Nothing held and still short: one more round of small buys.
        const ticket = Math.max(minNotional, Math.floor(equity * 0.01));
        for (const symbol of symbols) {
          orders.push({
            side: 'buy',
            symbol,
            notional_quote_units: BigInt(ticket),
            max_slippage_bps: BUY_SLIPPAGE_BPS,
          });
        }
      }
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  }
}

const bot = new RegimeMomentum();

await runBars({
  onBatch(state, batch) {
    return bot.onBatch(state, batch);
  },
});
