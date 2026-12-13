// agent-fun/replay/v2 paper-trading bot for the house pump.fun replay harness.
//
// This file owns the wire: it reads one JSON line at a time from stdin (hello, batch, done), keeps a
// small view of the world up to date (cash, positions, every curve's latest reserves, the orders
// still in flight) and writes exactly one reply per batch, echoing the batch's seq. The trading
// decisions live in strategy.ts.
//
// Determinism: no clock, no environment, no randomness. Every map is iterated in insertion order and
// every number that reaches an order is derived from the batch stream alone, so the two graded
// executions produce byte-identical action logs.

import { decide, newBook, type Book } from './strategy.ts';

export const PROTOCOL = 'agent-fun/replay/v2';
export const LAMPORTS_PER_SOL = 1_000_000_000;
const MAX_REPLY_BYTES = 65_536;

export type U64 = string;

export type Caps = {
  max_open_positions: number;
  max_order_bps_of_real_reserve: number;
  max_orders_per_batch: number;
};

export type Hello = {
  type: 'hello';
  protocol: string;
  seed: U64;
  capital: { lamports: U64 };
  caps: Caps;
  latency_slots: number;
  fees: {
    protocol_bps_fallback: number;
    creator_bps_fallback: number;
    base_fee_lamports: U64;
    priority_fee_lamports: U64;
    failed_tx_bps: number;
  };
};

export type ChainEvent = {
  event: 'CreateEvent' | 'TradeEvent' | 'CompleteEvent';
  mint: string;
  slot: number;
  block_time: number | null;
  chain_seq: number;
  // TradeEvent
  is_buy?: boolean;
  sol_amount?: U64;
  user?: string;
  virtual_quote_reserves?: U64;
  virtual_token_reserves?: U64;
  real_quote_reserves?: U64;
  real_token_reserves?: U64;
};

export type Mark = {
  mint: string;
  slot: number;
  virtual_token_reserves: U64;
  virtual_quote_reserves: U64;
  real_token_reserves: U64;
  real_quote_reserves: U64;
};

export type Fill = {
  client_id: string;
  mint: string;
  side: 'buy' | 'sell';
  status: 'filled' | 'rejected' | 'failed';
  reason: string | null;
  decided_slot: number;
  slot: number;
  quote_lamports: U64;
  token_amount: U64;
};

export type Batch = {
  type: 'batch';
  seq: number;
  slot: number;
  events: ChainEvent[];
  marks: Mark[];
  fills: Fill[];
  account: { cash_lamports: U64; positions: { mint: string; token_amount: U64; cost_lamports: U64 }[] };
};

/** A bonding curve as the bot last saw it. */
export type Curve = {
  mint: string;
  createdSlot: number | null;
  vq: number;
  vt: number;
  rq: number;
  reservesSlot: number;
  trades: number;
  complete: boolean;
};

export type Holding = { tokens: number; cost: number };

/** An order sent and not yet reported back in a fill. */
export type Pending = { side: 'buy' | 'sell'; mint: string; lamports: number; decidedSlot: number };

/** Everything the strategy may look at, rebuilt from the batch stream. */
export type World = {
  hello: Hello;
  slot: number;
  seq: number;
  cash: number;
  txFee: number;
  curves: Map<string, Curve>;
  positions: Map<string, Holding>;
  pending: Map<string, Pending>;
  /** Mints touched by an event on this batch, in arrival order. */
  touched: string[];
  book: Book;
};

export type OrderOut =
  | { side: 'buy'; client_id: string; mint: string; quote_lamports: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; mint: string; token_amount: string; max_slippage_bps: number };

export type Intent =
  | { side: 'buy'; mint: string; lamports: number; slipBps: number }
  | { side: 'sell'; mint: string; tokens: number; slipBps: number };

function curveOf(world: World, mint: string, slot: number): Curve {
  let c = world.curves.get(mint);
  if (c === undefined) {
    c = { mint, createdSlot: null, vq: 0, vt: 0, rq: 0, reservesSlot: slot, trades: 0, complete: false };
    world.curves.set(mint, c);
  }
  return c;
}

/** Fold a batch into the world: fills first, then the account, the marks and the events. */
export function applyBatch(world: World, batch: Batch): void {
  world.seq = batch.seq;
  world.slot = batch.slot;
  for (const f of batch.fills) world.pending.delete(f.client_id);
  world.cash = Number(batch.account.cash_lamports);
  world.positions.clear();
  for (const p of batch.account.positions) {
    const tokens = Number(p.token_amount);
    if (tokens > 0) world.positions.set(p.mint, { tokens, cost: Number(p.cost_lamports) });
  }
  for (const m of batch.marks) {
    const c = curveOf(world, m.mint, m.slot);
    if (m.slot < c.reservesSlot) continue;
    c.vq = Number(m.virtual_quote_reserves);
    c.vt = Number(m.virtual_token_reserves);
    c.rq = Number(m.real_quote_reserves);
    c.reservesSlot = m.slot;
  }
  world.touched = [];
  const seen = new Set<string>();
  for (const e of batch.events) {
    const c = curveOf(world, e.mint, e.slot);
    if (e.event === 'CreateEvent') {
      c.createdSlot = e.slot;
      c.vq = Number(e.virtual_quote_reserves ?? '0');
      c.vt = Number(e.virtual_token_reserves ?? '0');
      c.rq = 0;
      c.reservesSlot = e.slot;
    } else if (e.event === 'TradeEvent') {
      c.vq = Number(e.virtual_quote_reserves ?? '0');
      c.vt = Number(e.virtual_token_reserves ?? '0');
      c.rq = Number(e.real_quote_reserves ?? '0');
      c.reservesSlot = e.slot;
      c.trades += 1;
    } else {
      c.complete = true;
    }
    if (!seen.has(e.mint)) {
      seen.add(e.mint);
      world.touched.push(e.mint);
    }
  }
}

/** The most this batch's buys on one mint may spend together: 1% of its real SOL reserve. */
export function maxBuyLamports(world: World, mint: string): number {
  const c = world.curves.get(mint);
  if (c === undefined || c.complete) return 0;
  return Math.floor((c.rq * world.hello.caps.max_order_bps_of_real_reserve) / 10_000);
}

/** Cash minus what the orders in flight will take if they fill. */
export function freeCash(world: World): number {
  let free = world.cash;
  for (const p of world.pending.values()) {
    free -= world.txFee;
    if (p.side === 'buy') free -= p.lamports;
  }
  return free;
}

/** Mints held or with a buy in flight: what counts against caps.max_open_positions. */
export function committedMints(world: World): Set<string> {
  const mints = new Set<string>(world.positions.keys());
  for (const p of world.pending.values()) if (p.side === 'buy') mints.add(p.mint);
  return mints;
}

function toOrders(world: World, intents: Intent[], nextId: { n: number }): OrderOut[] {
  const cap = world.hello.caps.max_orders_per_batch;
  const out: OrderOut[] = [];
  for (const it of intents) {
    if (out.length >= cap) break;
    const client_id = `o${nextId.n++}`;
    if (it.side === 'buy') {
      const lamports = Math.floor(it.lamports);
      if (lamports <= 0) continue;
      out.push({ side: 'buy', client_id, mint: it.mint, quote_lamports: String(lamports), max_slippage_bps: it.slipBps });
      world.pending.set(client_id, { side: 'buy', mint: it.mint, lamports, decidedSlot: world.slot });
    } else {
      const tokens = Math.floor(it.tokens);
      if (tokens <= 0) continue;
      out.push({ side: 'sell', client_id, mint: it.mint, token_amount: String(tokens), max_slippage_bps: it.slipBps });
      world.pending.set(client_id, { side: 'sell', mint: it.mint, lamports: 0, decidedSlot: world.slot });
    }
  }
  return out;
}

async function* readLines(input: AsyncIterable<Uint8Array | string>): AsyncGenerator<string> {
  const decoder = new TextDecoder('utf-8');
  let buf = '';
  for await (const chunk of input) {
    buf += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
    for (;;) {
      const nl = buf.indexOf('\n');
      if (nl === -1) break;
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      yield line.endsWith('\r') ? line.slice(0, -1) : line;
    }
  }
  if (buf.length > 0) yield buf;
}

function write(text: string): Promise<void> | void {
  const ok = process.stdout.write(text);
  if (ok === false) return new Promise<void>((resolve) => process.stdout.once('drain', () => resolve()));
}

export async function main(): Promise<void> {
  let world: World | null = null;
  const nextId = { n: 1 };
  for await (const line of readLines(process.stdin)) {
    if (line.trim() === '') continue;
    const msg = JSON.parse(line) as { type?: string };
    if (msg.type === 'hello') {
      const hello = msg as unknown as Hello;
      world = {
        hello,
        slot: -1,
        seq: -1,
        cash: Number(hello.capital.lamports),
        txFee: Number(hello.fees.base_fee_lamports) + Number(hello.fees.priority_fee_lamports),
        curves: new Map<string, Curve>(),
        positions: new Map<string, Holding>(),
        pending: new Map<string, Pending>(),
        touched: [],
        book: newBook(),
      };
    } else if (msg.type === 'batch') {
      if (world === null) throw new Error('batch before hello');
      const batch = msg as unknown as Batch;
      applyBatch(world, batch);
      const orders = toOrders(world, decide(world, batch), nextId);
      let text = JSON.stringify({ type: 'reply', seq: batch.seq, orders });
      if (text.length > MAX_REPLY_BYTES) text = JSON.stringify({ type: 'reply', seq: batch.seq, orders: orders.slice(0, 4) });
      await write(`${text}\n`);
    } else if (msg.type === 'done') {
      return;
    }
  }
}

await main();
