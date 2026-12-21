// Synthetic regime backtest: drives main.ts over the real
// agent-fun/bars-replay/v1 line protocol with generated hourly bars
// (rising, falling and chopping tapes), simulating next-bar-open fills,
// 10 bps fees, 5 bps slippage and pool-depth impact. Deterministic: the
// price paths come from a seeded generator, and each regime runs twice to
// confirm byte-identical replies.
//
//   node tools/backtest.ts

import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const SYMBOLS = ['FARTCOIN', 'JITOSOL', 'POPCAT', 'RAY', 'SOL', 'WETH', 'WIF'];
const BARS = 72;
const CAPITAL = 10_000_000_000n; // $10,000 at 6 decimals
const PRICE_SCALE = 6;
const DEPTH = 3_000_000_000_000n; // ~$3M pool depth per hop, raw units

// Small deterministic generator so every run sees the same tapes.
function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

interface Tape {
  name: string;
  drift: number; // mean hourly log drift of the basket
  vol: number;
  seed: number;
}

const TAPES: Tape[] = [
  { name: 'rising', drift: 0.004, vol: 0.006, seed: 11 },
  { name: 'falling', drift: -0.004, vol: 0.006, seed: 23 },
  { name: 'chopping', drift: 0.0, vol: 0.008, seed: 37 },
  { name: 'crash-then-recover', drift: 0.001, vol: 0.009, seed: 53 },
];

function makeBars(tape: Tape): Map<string, bigint[]> {
  const rand = lcg(tape.seed);
  const bars = new Map<string, bigint[]>();
  for (const symbol of SYMBOLS) {
    const beta = 0.7 + rand() * 0.8; // each name levers the basket move
    let price = 100 + rand() * 50;
    const closes: bigint[] = [];
    for (let i = 0; i < BARS; i++) {
      let drift = tape.drift;
      if (tape.name === 'crash-then-recover') {
        drift = i < 30 ? -0.006 : 0.005;
      }
      const shock = (rand() * 2 - 1) * tape.vol;
      price *= Math.exp(drift * beta + shock);
      closes.push(BigInt(Math.round(price * 10 ** PRICE_SCALE)));
    }
    bars.set(symbol, closes);
  }
  return bars;
}

interface FillRecord {
  client_id: string;
  symbol: string;
  side: string;
  status: string;
  reason: string | null;
  decided_bar: number;
  fill_bar: number;
  price: string;
  qty: string;
  notional_quote_units: string;
  fee_quote_units: string;
}

async function runTape(tape: Tape): Promise<{ pnl: number; trades: number; replies: string }> {
  const closes = makeBars(tape);
  const child = spawn('node', ['main.ts'], { stdio: ['pipe', 'pipe', 'inherit'] });
  const lines = createInterface({ input: child.stdout });
  const replyIter = lines[Symbol.asyncIterator]();

  let cash = CAPITAL;
  const qty = new Map<string, bigint>(SYMBOLS.map((s) => [s, 0n]));
  let pending: { side: string; symbol: string; amount: bigint; client_id: string }[] = [];
  let trades = 0;
  const replyLog: string[] = [];

  const valueAt = (symbol: string, bar: number): bigint =>
    (qty.get(symbol)! * closes.get(symbol)![bar]!) / 10n ** BigInt(PRICE_SCALE);
  const equityAt = (bar: number): bigint =>
    cash + SYMBOLS.reduce((a, s) => a + valueAt(s, bar), 0n);
  const accountAt = (bar: number) => ({
    cash_quote_units: cash.toString(),
    positions: SYMBOLS.filter((s) => qty.get(s)! > 0n).map((s) => ({
      symbol: s,
      qty: qty.get(s)!.toString(),
      cost_quote_units: '0',
    })),
    equity_quote_units: equityAt(bar).toString(),
  });

  child.stdin.write(
    JSON.stringify({
      type: 'hello',
      protocol: 'agent-fun/bars-replay/v1',
      seed: '1',
      symbols: SYMBOLS.map((symbol) => ({
        symbol,
        mint: 'So11111111111111111111111111111111111111112',
        price_scale: PRICE_SCALE,
        qty_scale: 6,
      })),
      capital: { quote: 'USDC', quote_scale: 6, quote_units: CAPITAL.toString() },
      bar_interval: '1h',
      first_close_ms: 0,
      caps: { max_open_positions: 10, max_orders_per_bar: 16, max_weight_bps: 2500, shorts: false, leverage: false },
      fees: { fee_bps: 10, slippage_bps: 5, min_notional_quote_units: '1000000' },
      latency_bars: 1,
    }) + '\n',
  );

  for (let bar = 0; bar < BARS; bar++) {
    // Fill yesterday's orders at this bar's open (the previous close here).
    const fills: FillRecord[] = [];
    for (const order of pending) {
      const open = closes.get(order.symbol)![Math.max(0, bar - 1)]!;
      const impact = Number(order.amount) / Number(DEPTH);
      if (order.side === 'buy' && order.amount <= cash) {
        const fee = (order.amount * 10n) / 10000n;
        const effPrice = Number(open) * (1 + 0.0005 + impact);
        const bought = BigInt(Math.floor((Number(order.amount - fee) / effPrice) * 1e6));
        qty.set(order.symbol, qty.get(order.symbol)! + bought);
        cash -= order.amount;
        trades++;
        fills.push({
          client_id: order.client_id, symbol: order.symbol, side: 'buy', status: 'filled',
          reason: null, decided_bar: bar - 1, fill_bar: bar, price: open.toString(),
          qty: bought.toString(), notional_quote_units: order.amount.toString(),
          fee_quote_units: fee.toString(),
        });
      } else if (order.side === 'sell' && order.amount > 0n && order.amount <= qty.get(order.symbol)!) {
        const gross = (order.amount * open) / 10n ** BigInt(PRICE_SCALE);
        const proceeds = BigInt(Math.floor(Number(gross) * (1 - 0.0005 - impact)));
        const fee = (proceeds * 10n) / 10000n;
        qty.set(order.symbol, qty.get(order.symbol)! - order.amount);
        cash += proceeds - fee;
        trades++;
        fills.push({
          client_id: order.client_id, symbol: order.symbol, side: 'sell', status: 'filled',
          reason: null, decided_bar: bar - 1, fill_bar: bar, price: open.toString(),
          qty: order.amount.toString(), notional_quote_units: gross.toString(),
          fee_quote_units: fee.toString(),
        });
      }
    }
    pending = [];

    child.stdin.write(
      JSON.stringify({
        type: 'batch',
        seq: bar,
        t: bar * 3600000,
        bars: SYMBOLS.map((symbol) => {
          const c = closes.get(symbol)![bar]!;
          return {
            symbol, t: bar * 3600000, o: c.toString(), h: c.toString(), l: c.toString(),
            c: c.toString(), v: null, o_depth: [DEPTH.toString()], c_depth: [DEPTH.toString()],
          };
        }),
        fills,
        account: accountAt(bar),
      }) + '\n',
    );
    const reply = await replyIter.next();
    const text = String(reply.value);
    replyLog.push(text);
    const parsed = JSON.parse(text) as { orders: Record<string, string>[] };
    if (bar < BARS - 1) {
      pending = parsed.orders.map((o) => ({
        side: o.side!,
        symbol: o.symbol!,
        amount: BigInt(o.side === 'buy' ? o.notional_quote_units! : o.qty!),
        client_id: o.client_id!,
      }));
    }
  }

  child.stdin.write(
    JSON.stringify({ type: 'done', seq: BARS, reason: 'end_of_data', account: accountAt(BARS - 1) }) + '\n',
  );
  child.stdin.end();
  await new Promise<void>((resolve) => child.on('exit', () => resolve()));

  // Flatten at the last close, less fee and slippage.
  let final = cash;
  for (const s of SYMBOLS) final += (valueAt(s, BARS - 1) * 9985n) / 10000n;
  return { pnl: Number(final - CAPITAL) / 1e6, trades, replies: replyLog.join('\n') };
}

function buyAndHold(tape: Tape): number {
  const closes = makeBars(tape);
  let pnl = 0;
  for (const s of SYMBOLS) {
    const start = Number(closes.get(s)![0]!);
    const end = Number(closes.get(s)![BARS - 1]!);
    pnl += (10000 / SYMBOLS.length) * (end / start - 1) * 0.998;
  }
  return pnl;
}

for (const tape of TAPES) {
  const first = await runTape(tape);
  const second = await runTape(tape);
  const deterministic = first.replies === second.replies;
  console.log(
    `${tape.name}: bot $${first.pnl.toFixed(2)} vs buy-and-hold $${buyAndHold(tape).toFixed(2)}, ` +
      `${first.trades} trades, deterministic ${deterministic}`,
  );
  if (!deterministic) process.exitCode = 1;
}
