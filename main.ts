// Pump.fun 6H Paper Trading Sprint bot (agent-fun/replay/v2).
//
// Strategy, designed from the dev window's own statistics:
//  1. Slow-cross sleeve (the PnL engine). Most pump.fun coins cross
//     1.2 SOL of real reserves within a few slots of creation, driven by
//     the dev and bundled snipers; those entries bleed after the 2-slot
//     execution latency. The rare coins that take >= 30 slots to cross
//     1.2 SOL are growing organically. We record that first crossing,
//     wait 200 slots for confirmation (price still >= 95% of the
//     crossing price, at least 3 distinct recent buyers), then buy the
//     maximum the 1%-of-real-reserve cap allows.
//  2. Runner adds. A slow-cross position that is up >= 15% with real
//     reserves >= 6 SOL gets pyramided, one capped order at a time, up
//     to 0.9 SOL of cost. Adds are where position size comes from,
//     because the entry cap on a young coin is only ~0.012 SOL.
//  3. Quota sleeve (the guardrail engine). The minimum bar needs a
//     >= 0.01 SOL round trip on >= 20 coins. Slow-cross entries alone
//     are too rare (~4 per 6h), so when round trips lag the elapsed
//     clock we take small 0.016 SOL trades in liquid, buy-pressured
//     coins with tight exits. Their expected bleed is a few thousandths
//     of a SOL; they exist to clear the bar with margin.
// Exits are laddered take-profits, a trailing stop once a position has
// run, a hard stop, a stale exit for positions that go nowhere, and an
// immediate exit as a coin nears completion. A drawdown guard stops
// new slow-cross entries if equity falls 30% from its peak (the bar
// allows 50%; we never want to be near it).
//
// Everything is deterministic: no randomness, no wall clock, no network.
// Decisions depend only on the event stream, and candidate ordering is
// fully sorted, so two runs produce byte-identical replies.

import { createInterface } from "node:readline";

const LAMPORTS = 1_000_000_000;

// ---- strategy constants (slots are the only clock; ~4.7 slots/sec) ----
const CROSS_REAL = 1.2 * LAMPORTS; // first-crossing threshold
const CROSS_MIN_AGE = 30; // slots from creation to crossing, at least
const CROSS_MAX_AGE = 3000; // ... and at most
const CONFIRM_SLOTS = 200; // wait after crossing before entering
const CONFIRM_WINDOW = 600; // entry must happen within this window
const CONFIRM_HOLD = 0.95; // price vs crossing price
const CONFIRM_MIN_USERS = 3; // distinct recent buyers
const SLOW_STOP = 0.1;
const SLOW_TP1 = 0.5;
const SLOW_TP1_FRAC = 0.35;
const SLOW_TP2 = 1.8;
const SLOW_TP2_FRAC = 0.4;
const TRAIL_ARM = 0.45;
const TRAIL_DD = 0.26;
const SLOW_STALE = 600;
const SLOW_STALE_GAIN = 0.1;
const SLOW_MAX_HOLD = 12000;
const ADD_MIN_GAIN = 0.15;
const ADD_MIN_REAL = 6 * LAMPORTS;
const ADD_TARGET_COST = 0.9 * LAMPORTS;
const ADD_MAX = 6;
const QUOTA_SIZE = 16_000_000; // 0.016 SOL, above the 0.01 bar
const QUOTA_TARGET = 22; // round trips to aim for (bar is 20)
const QUOTA_START = 12000; // slots before quota pressure begins
const QUOTA_HORIZON = 90000; // slots over which to pace round trips
const QUOTA_STOP = 0.06;
const QUOTA_TP = 0.06;
const QUOTA_STALE = 400;
const DECIDE_EVERY = 25; // slots between quota/add scans
const COMPLETE_REAL = 78 * LAMPORTS; // exit before bonding completes
const DD_STOP_NEW = 0.3;
const BUY_SLIPPAGE_BPS = 4000;
const SELL_SLIPPAGE_BPS = 9000;

type RecentTrade = {
  slot: number;
  price: number;
  buy: number;
  sell: number;
  user: string;
};

type MintState = {
  mint: string;
  created: number;
  seenCreate: boolean;
  price: number; // lamports per token unit, from virtual reserves
  real: number; // real SOL reserves, lamports
  peak: number;
  lastSlot: number;
  complete: boolean;
  recent: RecentTrade[];
  crossSlot: number; // -1 until first crossing of CROSS_REAL
  crossPrice: number;
  enteredSlow: boolean;
};

type PositionMeta = {
  kind: "slow" | "quota";
  entrySlot: number;
  peak: number;
  stage: number;
  adds: number;
};

const mints = new Map<string, MintState>();
const meta = new Map<string, PositionMeta>();
const pendingBuy = new Set<string>();
const pendingSell = new Set<string>();
const boughtTotal = new Map<string, number>();
const roundTripped = new Set<string>();
let maxPositions = 5;
let maxOrdersPerBatch = 16;
let cash = 10 * LAMPORTS;
let accountPositions = new Map<string, { tokens: number; cost: number }>();
let firstSlot = -1;
let lastDecideSlot = -1_000_000_000;
let equityPeak = 0;
let orderCounter = 0;

function mintState(mint: string, slot: number): MintState {
  let m = mints.get(mint);
  if (!m) {
    m = {
      mint,
      created: slot,
      seenCreate: false,
      price: 0,
      real: 0,
      peak: 0,
      lastSlot: slot,
      complete: false,
      recent: [],
      crossSlot: -1,
      crossPrice: 0,
      enteredSlow: false,
    };
    mints.set(mint, m);
  }
  return m;
}

function priceFromReserves(virtualQuote: string, virtualToken: string): number {
  const q = Number(virtualQuote);
  const t = Number(virtualToken);
  return t > 0 ? q / t : 0;
}

function recentStats(m: MintState, slot: number, window: number) {
  let buy = 0;
  let sell = 0;
  let n = 0;
  let firstPrice = 0;
  const users = new Set<string>();
  for (const r of m.recent) {
    if (slot - r.slot > window) continue;
    buy += r.buy;
    sell += r.sell;
    n += 1;
    users.add(r.user);
    if (firstPrice === 0) firstPrice = r.price;
  }
  const pressure = buy + sell > 0 ? buy / (buy + sell) : 0;
  const momentum = firstPrice > 0 ? m.price / firstPrice - 1 : 0;
  return { buy, sell, n, users: users.size, pressure, momentum };
}

function equity(): number {
  let eq = cash;
  for (const [mint, pos] of accountPositions) {
    const m = mints.get(mint);
    if (m && m.price > 0) eq += pos.tokens * m.price * 0.9875;
  }
  return eq;
}

function slotsFree(): number {
  return maxPositions - accountPositions.size - pendingBuy.size;
}

type Order = Record<string, unknown>;

function buyOrder(mint: string, quote: number): Order {
  orderCounter += 1;
  pendingBuy.add(mint);
  return {
    side: "buy",
    client_id: `o${orderCounter}`,
    mint,
    quote_lamports: String(Math.floor(quote)),
    max_slippage_bps: BUY_SLIPPAGE_BPS,
  };
}

function sellOrder(mint: string, tokens: number): Order {
  orderCounter += 1;
  pendingSell.add(mint);
  return {
    side: "sell",
    client_id: `o${orderCounter}`,
    mint,
    token_amount: String(Math.floor(tokens)),
    max_slippage_bps: SELL_SLIPPAGE_BPS,
  };
}

// Cap from the harness rule: one order <= 1% of real reserves. Stay a
// hair under it so reserve shrinkage during latency cannot reject us.
function cappedQuote(m: MintState, desired: number): number {
  return Math.floor(Math.min(desired, m.real * 0.0099));
}

function exitOrders(slot: number, orders: Order[]): void {
  for (const [mint, pos] of accountPositions) {
    if (pendingSell.has(mint)) continue;
    const m = mints.get(mint);
    const info = meta.get(mint);
    if (!m || !info || m.price <= 0 || pos.tokens <= 0) continue;
    info.peak = Math.max(info.peak, m.price);
    const avg = pos.cost / pos.tokens;
    const gain = avg > 0 ? m.price / avg - 1 : 0;
    const ddFromPeak = info.peak > 0 ? 1 - m.price / info.peak : 0;
    const held = slot - info.entrySlot;
    let frac = 0;
    if (info.kind === "quota") {
      if (gain <= -QUOTA_STOP || gain >= QUOTA_TP) frac = 1;
      else if (held >= QUOTA_STALE) frac = 1;
      else if (m.real >= COMPLETE_REAL) frac = 1;
    } else {
      if (gain <= -SLOW_STOP) frac = 1;
      else if (m.real >= COMPLETE_REAL) frac = 1;
      else if (gain >= SLOW_TP2 && info.stage < 2) {
        frac = SLOW_TP2_FRAC;
        info.stage = 2;
      } else if (gain >= SLOW_TP1 && info.stage < 1) {
        frac = SLOW_TP1_FRAC;
        info.stage = 1;
      } else if (avg > 0 && info.peak / avg - 1 >= TRAIL_ARM && ddFromPeak >= TRAIL_DD) {
        frac = 1;
      } else if (held >= SLOW_MAX_HOLD) frac = 1;
      else if (held >= SLOW_STALE && gain < SLOW_STALE_GAIN) frac = 1;
    }
    if (frac > 0) orders.push(sellOrder(mint, pos.tokens * frac));
  }
}

function slowEntryOrders(slot: number, orders: Order[], drawdown: number): void {
  if (drawdown > DD_STOP_NEW) return;
  // Deterministic candidate order: earliest crossing first, then mint.
  const candidates: MintState[] = [];
  for (const m of mints.values()) {
    if (m.complete || m.enteredSlow || !m.seenCreate) continue;
    if (m.crossSlot < 0) continue;
    const crossAge = m.crossSlot - m.created;
    if (crossAge < CROSS_MIN_AGE || crossAge > CROSS_MAX_AGE) continue;
    const sinceCross = slot - m.crossSlot;
    if (sinceCross < CONFIRM_SLOTS || sinceCross > CONFIRM_SLOTS + CONFIRM_WINDOW) continue;
    if (m.price < m.crossPrice * CONFIRM_HOLD) continue;
    // Confirmation is meant to catch a coin holding its level, not one
    // that already parabolic-ran during the wait: buying +60% above the
    // crossing price pays for the move the sleeve exists to ride.
    if (m.price > m.crossPrice * 1.6) continue;
    if (m.real < 1.1 * LAMPORTS) continue;
    if (accountPositions.has(m.mint) || pendingBuy.has(m.mint)) continue;
    candidates.push(m);
  }
  candidates.sort((a, b) => a.crossSlot - b.crossSlot || (a.mint < b.mint ? -1 : 1));
  for (const m of candidates) {
    if (slotsFree() <= 0 || orders.length >= maxOrdersPerBatch) break;
    const stats = recentStats(m, slot, 1700);
    if (stats.users < CONFIRM_MIN_USERS) continue;
    const quote = cappedQuote(m, Number.MAX_SAFE_INTEGER);
    if (quote < 11_000_000) continue;
    if (quote + 200_000 > cash) continue;
    m.enteredSlow = true;
    meta.set(m.mint, { kind: "slow", entrySlot: slot, peak: m.price, stage: 0, adds: 0 });
    orders.push(buyOrder(m.mint, quote));
  }
}

function addOrders(slot: number, orders: Order[]): void {
  for (const [mint, pos] of accountPositions) {
    const info = meta.get(mint);
    const m = mints.get(mint);
    if (!info || !m || info.kind !== "slow") continue;
    if (pendingBuy.has(mint) || pendingSell.has(mint)) continue;
    if (info.adds >= ADD_MAX || pos.cost >= ADD_TARGET_COST) continue;
    if (slot - m.lastSlot > 200) continue;
    if (m.real < ADD_MIN_REAL) continue;
    const avg = pos.tokens > 0 ? pos.cost / pos.tokens : m.price;
    const gain = avg > 0 ? m.price / avg - 1 : 0;
    if (gain < ADD_MIN_GAIN) continue;
    const quote = cappedQuote(m, ADD_TARGET_COST - pos.cost);
    if (quote < 20_000_000) continue;
    if (quote + 200_000 > cash * 0.5) continue;
    info.adds += 1;
    orders.push(buyOrder(mint, quote));
    if (orders.length >= maxOrdersPerBatch) break;
  }
}

function quotaOrders(slot: number, orders: Order[]): void {
  const elapsed = slot - firstSlot;
  if (elapsed <= QUOTA_START) return;
  const pace = Math.min(1, elapsed / QUOTA_HORIZON + 0.3);
  if (roundTripped.size >= QUOTA_TARGET * pace) return;
  type Cand = { m: MintState; score: number };
  const candidates: Cand[] = [];
  for (const m of mints.values()) {
    if (m.complete || m.price <= 0) continue;
    if (slot - m.lastSlot > 200) continue;
    if (m.real < 8 * LAMPORTS) continue;
    if (roundTripped.has(m.mint)) continue;
    if (accountPositions.has(m.mint) || pendingBuy.has(m.mint)) continue;
    const stats = recentStats(m, slot, 200);
    if (stats.n < 4 || stats.users < 4) continue;
    if (stats.pressure < 0.7 || stats.momentum <= -0.02) continue;
    candidates.push({ m, score: stats.pressure + stats.momentum });
  }
  candidates.sort(
    (a, b) => b.score - a.score || (a.m.mint < b.m.mint ? -1 : a.m.mint > b.m.mint ? 1 : 0),
  );
  let placed = 0;
  for (const { m } of candidates) {
    if (placed >= 2 || slotsFree() <= 0 || orders.length >= maxOrdersPerBatch) break;
    const quote = cappedQuote(m, QUOTA_SIZE);
    if (quote < 12_000_000) continue;
    if (quote + 200_000 > cash) continue;
    meta.set(m.mint, { kind: "quota", entrySlot: slot, peak: m.price, stage: 0, adds: 0 });
    orders.push(buyOrder(m.mint, quote));
    placed += 1;
  }
}

function handleBatch(msg: any): Order[] {
  const slot: number = msg.slot;
  if (firstSlot < 0) firstSlot = slot;
  // Fills clear pending flags and feed round-trip accounting.
  for (const fill of msg.fills ?? []) {
    if (fill.side === "buy") pendingBuy.delete(fill.mint);
    if (fill.side === "sell") pendingSell.delete(fill.mint);
    if (fill.status === "filled" && fill.side === "buy") {
      boughtTotal.set(fill.mint, (boughtTotal.get(fill.mint) ?? 0) + Number(fill.quote_lamports));
    }
  }
  // Account is authoritative for cash and positions.
  cash = Number(msg.account.cash_lamports);
  const nextPositions = new Map<string, { tokens: number; cost: number }>();
  for (const p of msg.account.positions ?? []) {
    nextPositions.set(p.mint, { tokens: Number(p.token_amount), cost: Number(p.cost_lamports) });
  }
  for (const mint of accountPositions.keys()) {
    if (!nextPositions.has(mint)) {
      if ((boughtTotal.get(mint) ?? 0) >= 10_000_000) roundTripped.add(mint);
      meta.delete(mint);
    }
  }
  accountPositions = nextPositions;
  // Events update mint state.
  for (const e of msg.events ?? []) {
    const m = mintState(e.mint, slot);
    m.lastSlot = slot;
    if (e.event === "CreateEvent") {
      m.created = e.slot;
      m.seenCreate = true;
      m.price = priceFromReserves(e.virtual_sol_reserves, e.virtual_token_reserves);
      m.real = 0;
    } else if (e.event === "CompleteEvent") {
      m.complete = true;
    } else if (e.event === "TradeEvent") {
      m.price = priceFromReserves(e.virtual_sol_reserves, e.virtual_token_reserves);
      m.real = Number(e.real_sol_reserves);
      m.peak = Math.max(m.peak, m.price);
      const sol = Number(e.sol_amount);
      m.recent.push({
        slot: e.slot,
        price: m.price,
        buy: e.is_buy ? sol : 0,
        sell: e.is_buy ? 0 : sol,
        user: e.user,
      });
      while (m.recent.length > 0 && slot - m.recent[0].slot > 1700) m.recent.shift();
      if (m.crossSlot < 0 && m.real >= CROSS_REAL) {
        m.crossSlot = e.slot;
        m.crossPrice = m.price;
      }
    }
  }
  for (const mark of msg.marks ?? []) {
    const m = mintState(mark.mint, slot);
    m.price = priceFromReserves(mark.virtual_quote_reserves, mark.virtual_token_reserves);
    m.real = Number(mark.real_quote_reserves);
    m.peak = Math.max(m.peak, m.price);
  }
  const eq = equity();
  equityPeak = Math.max(equityPeak, eq);
  const drawdown = equityPeak > 0 ? 1 - eq / equityPeak : 0;
  const orders: Order[] = [];
  exitOrders(slot, orders);
  slowEntryOrders(slot, orders, drawdown);
  if (slot - lastDecideSlot >= DECIDE_EVERY) {
    lastDecideSlot = slot;
    addOrders(slot, orders);
    quotaOrders(slot, orders);
  }
  return orders.slice(0, maxOrdersPerBatch);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line: string) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg: any;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (msg.type === "hello") {
    if (msg.caps) {
      maxPositions = msg.caps.max_open_positions ?? maxPositions;
      maxOrdersPerBatch = msg.caps.max_orders_per_batch ?? maxOrdersPerBatch;
    }
    if (msg.capital) cash = Number(msg.capital.lamports);
    equityPeak = cash;
    return;
  }
  if (msg.type === "batch") {
    const orders = handleBatch(msg);
    process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
    return;
  }
  if (msg.type === "done") {
    process.exit(0);
  }
});
