// Overhang Staircase III — a dispersed-probe, pyramid-add pump.fun paper bot.
//
// Thesis: most new curves die under one whale's overhang, so we only probe
// young mints whose buying is already spread across many wallets with the
// creator still holding, then we let winners prove themselves in steps:
// each +18% leg earns a 4x larger add, and the exit is a trailing stop
// with no fixed take-profit, so the right tail pays for the many small
// scratches. Bleed control is the whole game: a hard -6% stop, a fast
// scratch when a probe fails to confirm, and an immediate exit when the
// creator or a whale starts dumping into us.
//
// Guardrail shape: the final window is 6 hours and needs round trips of at
// least 0.01 SOL on 20+ coins with drawdown under 50%. A pace governor
// watches the probe rate against a 26-per-6-hours target and loosens the
// entry shape in steps when we fall behind, so a quiet window still fills
// the funnel instead of ranking below every qualifying bot.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

// ---- entry shape (the strict tier; the governor loosens from here) ----
const PROBE_SOL = 0.03;          // first ticket, before the 1%-of-reserve cap
const MIN_REAL_SOL = 0.8;        // curve must already hold real SOL
const MAX_REAL_SOL = 3.25;       // past this the easy multiple is gone
const MIN_BUYERS = 9;            // unique buyers seen so far
const MAX_TOP_SHARE = 0.45;      // largest buyer / net bought
const MAX_SELL_SHARE = 0.45;     // sell volume / total volume
const MIN_VELOCITY_SOL = 1.0;    // buy SOL inside the velocity window
const VELOCITY_SLOTS = 300;
const MAX_AGE_SLOTS = 2500;      // only young curves (~17 minutes)
const CREATOR_DUMP_SOL = 0.4;    // creator selling this much = overhang live
const WHALE_DUMP_SOL = 1.2;      // any single sell this large = get out

// ---- pyramid + exits ----
const ADD_STEP = 1.18;           // price multiple that earns the next add
const ADD_MULT = 4.0;            // each add is this many times the previous
const MAX_ADDS = 5;
const MAX_POSITION_SOL = 1.6;    // total spent on one mint, adds included
const HARD_STOP = 0.94;          // exit at -6% versus average cost
const SCRATCH_SLOTS = 200;       // unconfirmed probes are scratched fast
const SCRATCH_CONFIRM = 1.15;    // peak gain that counts as confirmation
const CONFIRM_GAIN = 1.40;       // trailing stop arms after +40%
const TRAIL = 0.30;              // trailing distance once armed
const TRAIL_AFTER_DOUBLE = 0.24; // tighter once the peak has doubled cost
const MAX_HOLD_SLOTS = 6000;     // dead money frees its slot (~40 minutes)

// ---- pace governor ----
const PACE_TARGET = 24;          // round trips aimed at per 6 hours
const SIX_HOURS_SLOTS = 100800;  // dev window: 403k slots per 24 hours
const FILLER_SOL = 0.012;        // loosened-shape probes stay near the guardrail minimum

const LAMPORTS = 1e9;
const sol = (lamports: bigint): number => Number(lamports) / LAMPORTS;

interface MintStats {
  creator: string | null;
  firstSlot: number;
  buyers: Map<string, number>;   // user -> net bought SOL (buys minus sells)
  buyVol: number;
  sellVol: number;
  creatorSold: number;
  recent: { slot: number; sol: number; buy: boolean }[];
  lastPrice: number;
}

interface Held {
  entrySlot: number;
  adds: number;
  lastAddPrice: number;
  lastAddSol: number;
  spentSol: number;
  peakPrice: number;
  exitSent: boolean;
}

const stats = new Map<string, MintStats>();
const held = new Map<string, Held>();
const probed = new Set<string>();       // mints we have ever probed
const counted = new Set<string>();      // probes whose fill actually landed
let startSlot = -1;
let probesDone = 0;
const probeSlots: number[] = [];

function statsFor(mint: string, slot: number): MintStats {
  let s = stats.get(mint);
  if (s === undefined) {
    s = {
      creator: null, firstSlot: slot, buyers: new Map(),
      buyVol: 0, sellVol: 0, creatorSold: 0, recent: [], lastPrice: 0,
    };
    stats.set(mint, s);
  }
  return s;
}

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt); // lamports per raw token unit
}

/**
 * Pace governor, judged per 6-hour block (the final window is one block;
 * the 24-hour dev window is four). The strict shape gets the first half of
 * each block untouched. Only when the projected round trips for the block
 * fall short of the guardrail do we loosen — and loosened probes are sized
 * near the 0.01 SOL guardrail minimum, so filling the funnel costs a
 * little bleed instead of a full ticket on a weaker mint.
 */
function loosenLevel(slot: number): number {
  if (startSlot < 0) return 0;
  const elapsed = slot - startSlot;
  const block = Math.floor(elapsed / SIX_HOURS_SLOTS);
  const blockElapsed = elapsed - block * SIX_HOURS_SLOTS;
  if (blockElapsed < SIX_HOURS_SLOTS / 2) return 0;
  const blockStart = startSlot + block * SIX_HOURS_SLOTS;
  const inBlock = probeSlots.filter((s) => s >= blockStart).length;
  const projected = (inBlock * SIX_HOURS_SLOTS) / Math.max(1, blockElapsed);
  if (projected >= PACE_TARGET) return 0;
  if (blockElapsed >= (SIX_HOURS_SLOTS * 3) / 4 && projected < 20) return 2;
  return 1;
}

interface Shape { minReal: number; minBuyers: number; maxSellShare: number; minVelocity: number }
function shapeFor(level: number): Shape {
  if (level === 1) return { minReal: 0.5, minBuyers: 7, maxSellShare: 0.5, minVelocity: 0.6 };
  if (level >= 2) return { minReal: 0.4, minBuyers: 6, maxSellShare: 0.55, minVelocity: 0.4 };
  return { minReal: MIN_REAL_SOL, minBuyers: MIN_BUYERS, maxSellShare: MAX_SELL_SHARE, minVelocity: MIN_VELOCITY_SOL };
}

/** The dispersed-demand test a fresh mint must pass before we probe it. */
function entryOk(s: MintStats, slot: number, realSol: number, shape: Shape): boolean {
  if (realSol < shape.minReal || realSol > MAX_REAL_SOL) return false;
  if (slot - s.firstSlot > MAX_AGE_SLOTS) return false;
  if (s.creatorSold >= CREATOR_DUMP_SOL) return false;
  const totalVol = s.buyVol + s.sellVol;
  if (totalVol <= 0) return false;
  if (s.sellVol / totalVol > shape.maxSellShare) return false;

  let uniqueBuyers = 0;
  let netBought = 0;
  let topBuyer = 0;
  for (const net of s.buyers.values()) {
    if (net > 0.001) uniqueBuyers += 1;
    if (net > 0) {
      netBought += net;
      if (net > topBuyer) topBuyer = net;
    }
  }
  if (uniqueBuyers < shape.minBuyers) return false;
  if (netBought <= 0 || topBuyer / netBought > MAX_TOP_SHARE) return false;

  let velocity = 0;
  for (const r of s.recent) {
    if (r.buy && slot - r.slot <= VELOCITY_SLOTS) velocity += r.sol;
  }
  return velocity >= shape.minVelocity;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (startSlot < 0) startSlot = slot;
    const orders: OrderInput[] = [];
    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);
    const dumpSignal = new Set<string>();

    // ---- fold this batch's events into per-mint statistics ----
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const s = statsFor(e.mint, slot);
        s.creator = e.creator;
        s.firstSlot = slot;
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      const s = statsFor(e.mint, slot);
      if (s.creator === null) s.creator = e.creator;
      const amount = sol(BigInt(e.quote_amount));
      const signed = e.is_buy ? amount : -amount;
      s.buyers.set(e.user, (s.buyers.get(e.user) ?? 0) + signed);
      if (e.is_buy) s.buyVol += amount; else s.sellVol += amount;
      if (!e.is_buy && e.user === s.creator) s.creatorSold += amount;
      s.recent.push({ slot, sol: amount, buy: e.is_buy });
      while (s.recent.length > 0 && slot - s.recent[0].slot > VELOCITY_SLOTS * 2) s.recent.shift();
      s.lastPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (!e.is_buy && held.has(e.mint)) {
        if ((e.user === s.creator && amount >= CREATOR_DUMP_SOL) || amount >= WHALE_DUMP_SOL) {
          dumpSignal.add(e.mint);
        }
      }
    }

    // ---- register fills: new positions, adds, completed exits ----
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') {
        const spent = sol(BigInt(f.quote_lamports));
        const existing = held.get(f.mint);
        if (existing === undefined) {
          held.set(f.mint, {
            entrySlot: slot, adds: 0, lastAddPrice: 0, lastAddSol: spent,
            spentSol: spent, peakPrice: 0, exitSent: false,
          });
          if (!counted.has(f.mint)) {
            counted.add(f.mint);
            probesDone += 1;
            probeSlots.push(slot);
          }
        } else {
          existing.spentSol += spent;
          existing.lastAddSol = spent;
        }
      }
    }
    // Positions the account no longer reports are closed; forget them.
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && !pendingMints.has(mint)) held.delete(mint);
    }

    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // ---- exits first: stops, scratches, dumps, trailing ----
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      if (pos === undefined || pos.token_amount === 0n) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;
      if (h.lastAddPrice === 0) h.lastAddPrice = price;
      if (price > h.peakPrice) h.peakPrice = price;
      const avgCost = Number(pos.cost_lamports) / Number(pos.token_amount);
      if (avgCost <= 0) continue;
      const age = slot - h.entrySlot;
      let exit = false;
      if (dumpSignal.has(mint)) exit = true;
      else if (price < avgCost * HARD_STOP) exit = true;
      else if (age > SCRATCH_SLOTS && h.peakPrice < avgCost * SCRATCH_CONFIRM && h.adds === 0) exit = true;
      else if (age > MAX_HOLD_SLOTS && h.peakPrice < avgCost * CONFIRM_GAIN) exit = true;
      else if (h.peakPrice >= avgCost * CONFIRM_GAIN) {
        const trail = h.peakPrice >= avgCost * 2 ? TRAIL_AFTER_DOUBLE : TRAIL;
        if (price < h.peakPrice * (1 - trail)) exit = true;
      }
      if (exit && !h.exitSent && !pendingMints.has(mint) && orders.length < maxOrders) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 3000 });
        h.exitSent = true;
        pendingMints.add(mint);
      }
    }

    // ---- pyramid adds on confirmed winners ----
    for (const [mint, h] of held) {
      if (h.exitSent || pendingMints.has(mint) || orders.length >= maxOrders) continue;
      if (h.adds >= MAX_ADDS || h.spentSol >= MAX_POSITION_SOL) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0 || h.lastAddPrice <= 0) continue;
      if (price < h.lastAddPrice * ADD_STEP) continue;
      const capSol = sol(state.maxBuyLamports(mint));
      const want = Math.min(h.lastAddSol * ADD_MULT, MAX_POSITION_SOL - h.spentSol, capSol);
      if (want < 0.01) continue;
      const lamports = BigInt(Math.floor(want * LAMPORTS));
      if (free < lamports + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: 1500 });
      free -= lamports + tx;
      h.adds += 1;
      h.lastAddPrice = price;
      pendingMints.add(mint);
    }

    // ---- fresh probes while position slots remain ----
    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (slotsFree > 0 && orders.length < maxOrders) {
      const level = loosenLevel(slot);
      const shape = shapeFor(level);
      // Youngest, most dispersed candidates first: scan stats in arrival
      // order but prefer higher velocity by checking recent mints last-in.
      const strict = shapeFor(0);
      const candidates: { mint: string; realSol: number; full: boolean }[] = [];
      for (const [mint, s] of stats) {
        if (held.has(mint) || probed.has(mint) || pendingMints.has(mint)) continue;
        if (slot - s.firstSlot > MAX_AGE_SLOTS) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const realSol = sol(curve.real_quote_reserves);
        if (entryOk(s, slot, realSol, shape)) {
          candidates.push({ mint, realSol, full: level === 0 || entryOk(s, slot, realSol, strict) });
        }
      }
      candidates.sort((a, b) => b.realSol - a.realSol);
      for (const c of candidates) {
        if (slotsFree <= 0 || orders.length >= maxOrders) break;
        const capSol = sol(state.maxBuyLamports(c.mint));
        const ticket = c.full ? PROBE_SOL : FILLER_SOL;
        const want = Math.min(ticket, capSol);
        if (want < 0.01) continue; // guardrail round trip needs >= 0.01 SOL
        const lamports = BigInt(Math.floor(want * LAMPORTS));
        if (free < lamports + tx) break;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: lamports, max_slippage_bps: 1500 });
        free -= lamports + tx;
        slotsFree -= 1;
        pendingMints.add(c.mint);
        // Reserve the mint now so a failed fill does not re-probe endlessly;
        // the fill handler counts it once it actually lands.
        probed.add(c.mint);
      }
    }

    // ---- prune stale stats so a 24h dev window stays light ----
    if (slot % 2000 < 2) {
      for (const [mint, s] of stats) {
        if (!held.has(mint) && slot - s.firstSlot > MAX_AGE_SLOTS * 2) stats.delete(mint);
      }
    }

    return orders;
  },
});
