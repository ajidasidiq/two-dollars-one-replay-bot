// SnipeLoop: a deterministic paper-trading bot for the pump.fun bonding-curve replay.
//
// Idea in one line: most new curves bleed out, a few run hard and fast, so buy small and only
// when the tape proves real, broad buy pressure on a still-small curve, then cut losers fast
// with a hard stop and ride winners with a trailing stop.
//
// Entry: over a curve's last LOOKBACK trades, at least MIN_BUYS buys from MIN_BUYERS distinct
// wallets, net inflow of at least MIN_NET_SOL, price up between MIN_RISE and MAX_RISE from the
// oldest trade in the window, and price sitting within NEAR_HIGH of the window high. The curve
// must be young (created within MAX_AGE slots) and small (real SOL between MIN_REAL_SOL and
// MAX_REAL_SOL), so the bot buys near the launch price instead of chasing a run. One entry per
// coin, one buy per position, ENTRY_SOL at most, capped by the harness's 1%-of-real-reserve
// size limit.
//
// Exit: the whole position goes on the first of a STOP_LOSS drop against cost, a TRAIL_DROP
// fall from the peak once the peak cleared TRAIL_ARM above cost, or MAX_HOLD slots held.
// A curve that completes is closed by the replay itself.
//
// Guardrail pacer: the entry needs round trips of at least 0.01 SOL on 20+ distinct coins.
// When the bot's own filled buys lag a pace of TARGET_COINS over PACE_SECONDS of block time,
// it opens a tiny PROBE_SOL round trip on a liquid curve and sells it as soon as the buy
// lands, so a quiet stretch cannot strand the entry below the coin bar. Probes cost about
// two tx fees plus drift each, and at most one is ever in flight.
//
// Deterministic by construction: no clock, no randomness, no environment reads; every
// iteration follows insertion order of maps fed by the batch stream, and every decision is
// a pure function of the batches seen so far.

import {
  runBot,
  LAMPORTS_PER_SOL,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from "./vendor/makefun-bot.ts";

// ------------------------------------------------------------------ tuning
const LOOKBACK = 18; // trades in the entry window
const MIN_NET_SOL = 1.0; // net SOL inflow (buys minus sells) over the window
const MIN_BUYS = 12; // buy trades in the window
const MIN_BUYERS = 3; // distinct buying wallets in the window
const MIN_RISE = 0.12; // price now vs oldest window trade, minus 1
const MAX_RISE = 1.0; // upper bound on that rise: never chase a run
const NEAR_HIGH = 0.95; // price now at least this share of the window high
const MIN_REAL_SOL = 0.5; // real SOL reserve at entry, lower bound
const MAX_REAL_SOL = 12; // real SOL reserve at entry, upper bound
const MAX_AGE_SLOTS = 400; // slots since CreateEvent before entry closes
const ENTRY_SOL = 0.08; // SOL per position (one buy, no adds)
const MIN_BUY_SOL = 0.01; // smallest buy worth sending
const BUY_SLIPPAGE_BPS = 1500; // buys refuse a fill >15% worse than decision
const SELL_SLIPPAGE_BPS = 10_000; // sells always go out wide open
const STOP_LOSS = 0.12; // exit when close value falls this far under cost
const TRAIL_DROP = 0.3; // exit when close value falls this far under its peak
const TRAIL_ARM = 0.05; // trailing stop arms once value clears cost * (1 + this)
const MAX_HOLD_SLOTS = 600; // exit after this many slots held
const COOLDOWN_SLOTS = 200; // slots to wait after an exit before re-entering a coin
const MAX_ENTRIES_PER_COIN = 1;
const PROBE_SOL = 0.012; // guardrail probe round-trip size
const PROBE_MIN_REAL_SOL = 1.8; // probe only on curves this liquid or better
const PROBE_MAX_REAL_SOL = 30;
const TARGET_COINS = 30; // guardrail pace target (bar is 20)
const PACE_SECONDS = 14_400; // pace reaches its target after this much block time

const LAMPORTS = 1_000_000_000;
const CURVE_FEE_BPS = 95;
const CREATOR_FEE_BPS = 30;

// ------------------------------------------------------------------ tape
interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number; // virtual quote per virtual token, lamports per token unit
}

interface CurveTape {
  createdSlot: number | null;
  trades: TapeTrade[];
  entries: number;
  lastExitSlot: number;
}

interface OpenPosition {
  openedSlot: number;
  peakSol: number;
  investedSol: number;
  exiting: boolean;
  filled: boolean;
  lastValueSol: number;
}

const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;

/** Net SOL a sale of `tokens` against these reserves pays, curve and tx fees deducted. */
function closeValueSol(
  tokens: bigint,
  virtualQuote: bigint,
  virtualTokens: bigint,
  txFeeLamports: bigint,
): number {
  if (tokens <= 0n || virtualTokens <= 0n) return -1;
  const out = (tokens * virtualQuote) / (virtualTokens + tokens);
  const fee = ceilDiv(out * BigInt(CURVE_FEE_BPS), 10_000n);
  const creatorFee = ceilDiv(out * BigInt(CREATOR_FEE_BPS), 10_000n);
  const net = out - fee - creatorFee - txFeeLamports;
  return Number(net) / LAMPORTS;
}

// Persistent per-run books, one set for the whole replay.
const books = newBooks();

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    const txFeeSol = Number(state.txFeeLamports()) / LAMPORTS;
    return decide(state, batch, books, now, txFeeSol);
  },
});

interface Books {
  tapes: Map<Pubkey, CurveTape>;
  held: Map<Pubkey, OpenPosition>;
  probes: Map<Pubkey, boolean>; // false while buying, true once selling
  boughtCoins: Set<Pubkey>; // coins with at least one of our buys filled
  firstBlockTime: number | null;
  lastBlockTime: number | null;
}

function newBooks(): Books {
  return {
    tapes: new Map(),
    held: new Map(),
    probes: new Map(),
    boughtCoins: new Set(),
    firstBlockTime: null,
    lastBlockTime: null,
  };
}

function tapeOf(books: Books, mint: Pubkey): CurveTape {
  let tape = books.tapes.get(mint);
  if (tape === undefined) {
    tape = { createdSlot: null, trades: [], entries: 0, lastExitSlot: -1e12 };
    books.tapes.set(mint, tape);
  }
  return tape;
}

/** Does this curve's tape clear the entry bar right now? */
function entryClear(
  tape: CurveTape,
  priceNow: number,
  realSol: number,
  ageSlots: number,
): boolean {
  if (ageSlots > MAX_AGE_SLOTS) return false;
  if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) return false;
  if (tape.entries >= MAX_ENTRIES_PER_COIN) return false;
  const window = tape.trades.slice(-LOOKBACK);
  if (window.length < LOOKBACK) return false;
  let buys = 0;
  let net = 0;
  let high = 0;
  const buyers = new Set<string>();
  for (const trade of window) {
    net += trade.buy ? trade.sol : -trade.sol;
    if (trade.buy) {
      buys++;
      buyers.add(trade.user);
    }
    if (trade.price > high) high = trade.price;
  }
  if (buys < MIN_BUYS || buyers.size < MIN_BUYERS) return false;
  if (net < MIN_NET_SOL) return false;
  const firstPrice = window[0]!.price;
  if (firstPrice <= 0) return false;
  const rise = priceNow / firstPrice - 1;
  if (rise < MIN_RISE || rise > MAX_RISE) return false;
  if (priceNow < high * NEAR_HIGH) return false;
  return true;
}

function decide(
  state: BotState,
  batch: Batch,
  books: Books,
  now: number,
  txFeeSol: number,
): OrderInput[] {
  const orders: OrderInput[] = [];
  const maxOrders = state.hello.caps.max_orders_per_batch;
  const traded: Pubkey[] = [];
  const seenTraded = new Set<Pubkey>();

  for (const fill of batch.fills) {
    if (fill.status === "filled" && !fill.client_id.startsWith("_") && fill.side === "buy") {
      books.boughtCoins.add(fill.mint);
    }
  }
  for (const event of batch.events) {
    if (event.block_time !== null) {
      if (books.firstBlockTime === null) books.firstBlockTime = event.block_time;
      if (books.lastBlockTime === null || event.block_time > books.lastBlockTime) {
        books.lastBlockTime = event.block_time;
      }
    }
    if (event.event === "CreateEvent") {
      tapeOf(books, event.mint).createdSlot = event.slot;
      if (!seenTraded.has(event.mint)) {
        seenTraded.add(event.mint);
        traded.push(event.mint);
      }
    } else if (event.event === "TradeEvent") {
      const tape = tapeOf(books, event.mint);
      const price =
        Number(event.virtual_token_reserves) === 0
          ? 0
          : Number(event.virtual_quote_reserves) / Number(event.virtual_token_reserves);
      tape.trades.push({
        slot: event.slot,
        buy: event.is_buy,
        sol: Number(event.sol_amount) / LAMPORTS,
        user: event.user,
        price,
      });
      if (!seenTraded.has(event.mint)) {
        seenTraded.add(event.mint);
        traded.push(event.mint);
      }
    }
  }
  // Prune old tape entries so memory stays bounded; keep enough for the window.
  for (const mint of traded) {
    const tape = books.tapes.get(mint)!;
    if (tape.trades.length > LOOKBACK * 3) {
      tape.trades.splice(0, tape.trades.length - LOOKBACK * 3);
    }
  }

  const pendingByMint = new Map<Pubkey, number>();
  for (const pending of state.pending.values()) {
    pendingByMint.set(pending.order.mint, (pendingByMint.get(pending.order.mint) ?? 0) + 1);
  }

  // ---- exits: stop loss, trailing stop, time limit, in that order ----
  for (const [mint, held] of books.held) {
    const position = state.positions.get(mint);
    if (position === undefined) {
      if (!pendingByMint.has(mint)) {
        books.held.delete(mint);
        const tape = tapeOf(books, mint);
        if (held.filled) tape.lastExitSlot = now;
        else tape.entries -= 1;
      }
      continue;
    }
    held.filled = true;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const value = closeValueSol(
      position.token_amount,
      curve.virtual_quote_reserves,
      curve.virtual_token_reserves,
      state.txFeeLamports(),
    );
    const cost = Number(position.cost_lamports) / LAMPORTS;
    if (value > held.peakSol) held.peakSol = value;
    held.lastValueSol = value;
    let exit = held.exiting;
    if (!exit && value < cost * (1 - STOP_LOSS)) exit = true;
    if (
      !exit &&
      held.peakSol >= cost * (1 + TRAIL_ARM) &&
      value < held.peakSol * (1 - TRAIL_DROP)
    ) {
      exit = true;
    }
    if (!exit && now - held.openedSlot > MAX_HOLD_SLOTS) exit = true;
    if (!exit) continue;
    held.exiting = true;
    if (pendingByMint.has(mint)) continue;
    if (orders.length >= maxOrders) break;
    orders.push({
      side: "sell",
      mint,
      token_amount: position.token_amount,
      max_slippage_bps: SELL_SLIPPAGE_BPS,
    });
    pendingByMint.set(mint, 1);
  }

  // ---- guardrail pacer: probe round trips when the coin pace lags ----
  if (books.probes.size === 0 && books.firstBlockTime !== null && books.lastBlockTime !== null) {
    const pace = Math.min(1, (books.lastBlockTime - books.firstBlockTime) / PACE_SECONDS);
    const wantCoins = Math.ceil(TARGET_COINS * pace);
    if (books.boughtCoins.size < wantCoins) {
      const committed = new Set<Pubkey>(state.positions.keys());
      for (const pending of state.pending.values()) {
        if (pending.order.side === "buy") committed.add(pending.order.mint);
      }
      if (committed.size < state.hello.caps.max_open_positions) {
        let free = Number(state.freeCashLamports()) / LAMPORTS;
        for (const mint of traded) {
          if (orders.length >= maxOrders) break;
          if (books.held.has(mint) || books.probes.has(mint)) continue;
          if (pendingByMint.has(mint) || state.positions.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
          if (realSol < PROBE_MIN_REAL_SOL || realSol > PROBE_MAX_REAL_SOL) continue;
          if (Number(state.maxBuyLamports(mint)) / LAMPORTS < PROBE_SOL * 1.05) continue;
          if (free < PROBE_SOL + 2 * txFeeSol) break;
          orders.push({
            side: "buy",
            mint,
            quote_lamports: BigInt(Math.floor(PROBE_SOL * LAMPORTS)),
            max_slippage_bps: BUY_SLIPPAGE_BPS,
          });
          books.probes.set(mint, false);
          pendingByMint.set(mint, 1);
          free -= PROBE_SOL + txFeeSol;
          break;
        }
      }
    }
  }

  // ---- probe sells: dump the probe as soon as its buy lands ----
  for (const [mint, selling] of books.probes) {
    const position = state.positions.get(mint);
    if (position === undefined) {
      if (!pendingByMint.has(mint)) books.probes.delete(mint);
      continue;
    }
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
    if (orders.length >= maxOrders) break;
    orders.push({
      side: "sell",
      mint,
      token_amount: position.token_amount,
      max_slippage_bps: SELL_SLIPPAGE_BPS,
    });
    pendingByMint.set(mint, 1);
    if (!selling) books.probes.set(mint, true);
  }

  // ---- entries ----
  let free = Number(state.freeCashLamports()) / LAMPORTS;
  for (const order of orders) {
    if (order.side === "buy") free -= Number(order.quote_lamports) / LAMPORTS + txFeeSol;
  }
  const committed = new Set<Pubkey>(state.positions.keys());
  for (const pending of state.pending.values()) {
    if (pending.order.side === "buy") committed.add(pending.order.mint);
  }
  let slotsLeft = state.hello.caps.max_open_positions - committed.size;

  for (const mint of traded) {
    if (orders.length >= maxOrders) break;
    if (slotsLeft <= 0) break;
    if (pendingByMint.has(mint) || books.probes.has(mint)) continue;
    if (books.held.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const tape = books.tapes.get(mint)!;
    if (tape.createdSlot === null) continue;
    if (now - tape.lastExitSlot < COOLDOWN_SLOTS) continue;
    const age = now - tape.createdSlot;
    const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
    const price =
      Number(curve.virtual_token_reserves) === 0
        ? 0
        : Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
    if (!entryClear(tape, price, realSol, age)) continue;
    const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
    let amount = Math.min(capSol, ENTRY_SOL);
    if (amount > free - txFeeSol) amount = free - txFeeSol;
    if (amount < MIN_BUY_SOL) continue;
    orders.push({
      side: "buy",
      mint,
      quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    free -= amount + txFeeSol;
    slotsLeft--;
    books.held.set(mint, {
      openedSlot: now,
      peakSol: 0,
      investedSol: amount,
      exiting: false,
      filled: false,
      lastValueSol: 0,
    });
    tape.entries += 1;
  }

  return orders;
}
