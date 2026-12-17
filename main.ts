// Pump.fun 6H paper sprint bot — deterministic dip-buying on the
// agent-fun/replay/v2 protocol: hello, then one reply of orders per batch,
// each batch keyed by slot. No clock, no randomness, no network.
//
// Idea: on bonding curves, chasing a vertical move means providing exit
// liquidity to earlier buyers; the first sharp pullback in a coin that has
// already proven broad demand (many distinct buyers, a mid-sized real SOL
// reserve — enough to matter, far from graduation) is the better paper
// entry, provided buy flow is visibly returning. Enter small (never all-in,
// at most 5 open positions, each order inside the 100bps-of-real-reserve
// cap), then exit mechanically: a modest take-profit (bounces are brief), a
// trailing stop once ahead, a hard stop, a flow-reversal exit, or a time
// stop. Fees are ~125bps a side plus gas, so a trade must clear roughly
// 2.6% before it makes anything; every exit level sits well beyond that.

type Order =
  | { side: "buy"; client_id: string; mint: string; quote_lamports: string; max_slippage_bps: number }
  | { side: "sell"; client_id: string; mint: string; token_amount: string; max_slippage_bps: number };

interface TradeMark { slot: number; buy: boolean; sol: number; user: string; price: number }

interface Coin {
  mint: string;
  createdSlot: number | null;
  firstSlot: number;
  lastSlot: number;
  trades: number;
  vSol: number; // virtual quote reserves, SOL
  vTok: number; // virtual token reserves, raw units
  realSol: number;
  complete: boolean;
  creator: string;
  creatorSold: boolean;
  marks: TradeMark[]; // recent trades, oldest first, capped
  peakPrice: number;
  peakSlot: number;
  allBuyers: Set<string>;
}

interface Held {
  tokens: bigint;
  costSol: number;
  entrySlot: number;
  entryRealSol: number;
  peakRatio: number;
  seen: boolean;
}

const SOL = 1e9;
const MAX_POSITIONS = 5;
const MAX_ORDERS = 16;
const MIN_BUY_SOL = 0.03;      // guardrail round trip is 0.01 SOL; stay above it
const MAX_BUY_SOL = 0.22;      // small clips, never all-in on 10 SOL
const BUY_SLIPPAGE_BPS = 500;
const SELL_SLIPPAGE_BPS = 1500;
const TAKE_PROFIT = 1.16;      // value / cost: bank the bounce
const TRAIL_ARM = 1.07;
const TRAIL_DROP = 0.94;       // sell if value falls to 94% of peak ratio
const HARD_STOP = 0.9;
const MAX_HOLD_SLOTS = 700;     // ~5 minutes at 400ms slots
const STALE_SLOTS = 260;
const COOLDOWN_SLOTS = 500;

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const pendingBuy = new Set<string>();
const pendingSell = new Set<string>();
const pendingById = new Map<string, { mint: string; side: string }>();
const lastExitSlot = new Map<string, number>();
const tradedMints = new Set<string>();
let cashSol = 10;
let orderSeq = 0;
let startSlot: number | null = null;

function priceOf(c: Coin): number {
  return c.vTok > 0 ? c.vSol / c.vTok : 0;
}

// What selling `tokens` into the curve would return, before fees (constant product).
function sellValueSol(c: Coin, tokens: bigint): number {
  const t = Number(tokens);
  if (!(t > 0) || c.vTok <= 0) return 0;
  return (c.vSol * t) / (c.vTok + t);
}

function getCoin(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint, createdSlot: null, firstSlot: slot, lastSlot: slot, trades: 0,
      vSol: 0, vTok: 0, realSol: 0, complete: false, creator: "",
      creatorSold: false, marks: [], peakPrice: 0, peakSlot: slot,
      allBuyers: new Set(),
    };
    coins.set(mint, c);
  }
  return c;
}

interface Flow { buyVol: number; sellVol: number; buys: number; sells: number; buyers: Set<string> }

function flowSince(c: Coin, slot: number, window: number): Flow {
  const f: Flow = { buyVol: 0, sellVol: 0, buys: 0, sells: 0, buyers: new Set() };
  for (let i = c.marks.length - 1; i >= 0; i--) {
    const m = c.marks[i];
    if (m.slot < slot - window) break;
    if (m.buy) { f.buyVol += m.sol; f.buys++; f.buyers.add(m.user); }
    else { f.sellVol += m.sol; f.sells++; }
  }
  return f;
}

function entryScore(c: Coin, slot: number): number {
  if (c.complete || held.has(c.mint) || pendingBuy.has(c.mint)) return -1;
  const exited = lastExitSlot.get(c.mint);
  if (exited !== undefined && slot - exited < COOLDOWN_SLOTS) return -1;
  // Prefer fresh mints until the 20-coin guardrail is comfortably covered.
  if (tradedMints.has(c.mint) && tradedMints.size < 28) return -1;
  // Proven demand only: a mid-sized real reserve and a crowd of buyers.
  // Tiny curves are noise; near-graduation curves are where late buyers
  // become exit liquidity.
  if (c.realSol < 12 || c.realSol > 42) return -1;
  if (c.trades < 25 || slot - c.lastSlot > 6) return -1;
  if (c.allBuyers.size < 10) return -1;
  if (c.creatorSold) return -1;

  const p = priceOf(c);
  if (!(p > 0) || !(c.peakPrice > 0)) return -1;
  const drawdown = 1 - p / c.peakPrice;
  // A real pullback from the peak, but not a collapse to nothing.
  if (drawdown < 0.16 || drawdown > 0.48) return -1;
  if (slot - c.peakSlot < 25) return -1; // let the top actually form

  // Buy flow returning right now, sell flow drying up.
  const fresh = flowSince(c, slot, 35);
  const recent = flowSince(c, slot, 160);
  if (fresh.buys < 3 || fresh.buyVol < 0.25) return -1;
  if (fresh.sellVol > 0.7 * fresh.buyVol) return -1;
  if (recent.buyers.size < 5) return -1;
  // Price stabilising: not still in free fall over the last ~30 slots.
  let recentLow = Infinity;
  for (let i = c.marks.length - 1; i >= 0; i--) {
    const m = c.marks[i];
    if (m.slot < slot - 35) break;
    if (m.price < recentLow) recentLow = m.price;
  }
  if (recentLow !== Infinity && p < 0.97 * recentLow) return -1;

  let score = Math.min(drawdown, 0.4) * 6
    + Math.log1p(c.realSol) * 0.8
    + Math.min(c.allBuyers.size, 40) * 0.05
    + Math.min(fresh.buyVol, 2) * 0.8
    + Math.min(recent.buyers.size, 16) * 0.1;
  if (!tradedMints.has(c.mint)) score += 0.6;
  return score;
}

function decide(slot: number, touched: Set<string>): Order[] {
  const orders: Order[] = [];

  // ---- exits first: freeing a slot matters more than a new entry ----
  for (const [mint, h] of held) {
    if (pendingSell.has(mint) || orders.length >= MAX_ORDERS) continue;
    const c = coins.get(mint);
    if (!c || c.complete) continue;
    const value = sellValueSol(c, h.tokens) * 0.987; // net of ~125bps sell fee
    const ratio = h.costSol > 0 ? value / h.costSol : 1;
    if (ratio > h.peakRatio) h.peakRatio = ratio;
    const age = slot - h.entrySlot;
    const flow = flowSince(c, slot, 45);
    const reversal = age > 25 && flow.sellVol > 0.5 && flow.sellVol > 2.1 * flow.buyVol;
    const reserveDrain = h.entryRealSol > 0 && c.realSol < 0.74 * h.entryRealSol && age > 25;
    const exit =
      ratio >= TAKE_PROFIT ||
      (h.peakRatio >= TRAIL_ARM && ratio <= h.peakRatio * TRAIL_DROP) ||
      ratio <= HARD_STOP ||
      age >= MAX_HOLD_SLOTS ||
      (age >= STALE_SLOTS && ratio < 1.02) ||
      reversal ||
      reserveDrain;
    if (exit && h.tokens > 0n) {
      const id = `s${++orderSeq}`;
      orders.push({ side: "sell", client_id: id, mint, token_amount: h.tokens.toString(), max_slippage_bps: SELL_SLIPPAGE_BPS });
      pendingSell.add(mint);
      pendingById.set(id, { mint, side: "sell" });
    }
  }

  // ---- entries ----
  let committed = held.size + pendingBuy.size;
  if (committed < MAX_POSITIONS && orders.length < MAX_ORDERS) {
    const candidates: { c: Coin; score: number }[] = [];
    for (const mint of touched) {
      const c = coins.get(mint);
      if (!c) continue;
      const s = entryScore(c, slot);
      if (s > 0) candidates.push({ c, score: s });
    }
    candidates.sort((a, b) => b.score - a.score || (a.c.mint < b.c.mint ? -1 : 1));
    for (const { c } of candidates) {
      if (committed >= MAX_POSITIONS || orders.length >= MAX_ORDERS) break;
      const capSol = c.realSol * 0.01; // 100 bps of real reserve
      let size = Math.min(MAX_BUY_SOL, capSol * 0.95, cashSol * 0.08);
      if (size < MIN_BUY_SOL) continue;
      size = Math.floor(size * SOL) / SOL;
      const id = `b${++orderSeq}`;
      orders.push({
        side: "buy", client_id: id, mint: c.mint,
        quote_lamports: String(Math.floor(size * SOL)),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      pendingBuy.add(c.mint);
      pendingById.set(id, { mint: c.mint, side: "buy" });
      cashSol -= size; // reserve locally until the account snapshot catches up
      committed++;
    }
  }
  return orders;
}

function applyBatch(batch: any): Order[] {
  const slot: number = batch.slot;
  if (startSlot === null) startSlot = slot;
  const touched = new Set<string>();

  for (const f of batch.fills ?? []) {
    const p = pendingById.get(f.client_id);
    if (p) {
      pendingById.delete(f.client_id);
      if (p.side === "buy") pendingBuy.delete(p.mint);
      else pendingSell.delete(p.mint);
    }
    if (f.status === "filled" && f.side === "buy") {
      tradedMints.add(f.mint);
      const c = coins.get(f.mint);
      if (!held.has(f.mint)) {
        held.set(f.mint, {
          tokens: BigInt(f.token_amount), costSol: Number(f.quote_lamports) / SOL,
          entrySlot: f.slot, entryRealSol: c ? c.realSol : 0, peakRatio: 1, seen: false,
        });
      }
    }
    if (f.status === "filled" && f.side === "sell") {
      lastExitSlot.set(f.mint, f.slot);
    }
  }

  // Account snapshot is authoritative for cash and holdings.
  cashSol = Number(batch.account.cash_lamports) / SOL;
  const inAccount = new Set<string>();
  for (const pos of batch.account.positions ?? []) {
    const tokens = BigInt(pos.token_amount);
    if (tokens <= 0n) continue;
    inAccount.add(pos.mint);
    const h = held.get(pos.mint);
    if (h) {
      h.tokens = tokens;
      h.costSol = Number(pos.cost_lamports) / SOL;
      h.seen = true;
    } else {
      const c = coins.get(pos.mint);
      held.set(pos.mint, {
        tokens, costSol: Number(pos.cost_lamports) / SOL,
        entrySlot: slot, entryRealSol: c ? c.realSol : 0, peakRatio: 1, seen: true,
      });
      tradedMints.add(pos.mint);
    }
  }
  for (const mint of [...held.keys()]) {
    if (!inAccount.has(mint) && held.get(mint)!.seen) held.delete(mint);
  }

  for (const m of batch.marks ?? []) {
    const c = getCoin(m.mint, m.slot);
    if (m.slot >= c.lastSlot) {
      c.vTok = Number(m.virtual_token_reserves);
      c.vSol = Number(m.virtual_quote_reserves) / SOL;
      c.realSol = Number(m.real_quote_reserves) / SOL;
    }
    touched.add(m.mint);
  }

  for (const e of batch.events ?? []) {
    const c = getCoin(e.mint, e.slot ?? slot);
    touched.add(e.mint);
    if (e.event === "CreateEvent") {
      c.createdSlot = e.slot;
      c.creator = e.creator ?? "";
      c.vTok = Number(e.virtual_token_reserves);
      c.vSol = Number(e.virtual_quote_reserves) / SOL;
      c.realSol = 0;
      c.lastSlot = e.slot;
    } else if (e.event === "TradeEvent") {
      c.vTok = Number(e.virtual_token_reserves);
      c.vSol = Number(e.virtual_quote_reserves) / SOL;
      c.realSol = Number(e.real_quote_reserves) / SOL;
      c.lastSlot = e.slot;
      c.trades++;
      if (!c.creator && e.creator) c.creator = e.creator;
      if (e.is_buy) c.allBuyers.add(e.user);
      if (!e.is_buy && c.creator && e.user === c.creator) c.creatorSold = true;
      const p = priceOf(c);
      if (p > c.peakPrice) { c.peakPrice = p; c.peakSlot = e.slot; }
      c.marks.push({
        slot: e.slot, buy: !!e.is_buy,
        sol: Number(e.quote_amount ?? e.sol_amount) / SOL,
        user: e.user, price: p,
      });
      if (c.marks.length > 600) c.marks.splice(0, c.marks.length - 600);
    } else if (e.event === "CompleteEvent") {
      c.complete = true;
    }
  }

  // Held coins need exit checks even in quiet batches.
  for (const mint of held.keys()) touched.add(mint);
  return decide(slot, touched);
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let idx: number;
  while ((idx = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.type === "hello") {
      cashSol = Number(msg.capital.lamports) / SOL;
    } else if (msg.type === "batch") {
      const orders = applyBatch(msg);
      process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
    } else if (msg.type === "done") {
      process.exit(0);
    }
  }
});
