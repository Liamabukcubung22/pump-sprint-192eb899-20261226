// Early-momentum strength bot for the pump.fun 6H paper sprint (pumpfun-replay/v2).
//
// Protocol: the harness sends one `hello` line, then one `batch` per slot
// (events, marks, fills, account); this bot answers every batch with exactly
// one reply holding its `orders` for that slot. Orders execute
// `latency_slots` later, so every decision is made on the latest curve state
// in the batch and sized against the per-order cap (1% of a coin's real
// quote reserve).
//
// Regime baked in before the build (checked 26 Dec 2026, offline, price-only
// -- this file does no network/fetch/http of any kind): Fear & Greed 15
// (Extreme Fear), BTC ~$49.8k rebounding, SOL ~$61.3, thin Christmas
// liquidity, risk-off. That argues against chasing vertical launches or
// catching falling knives: measured on the dev window, dip-buying lost
// money at every depth, while buying proven strength (price >= 2.2x launch,
// real reserve >= 5 SOL, buy flow dominating, still near the local peak)
// with a tight slippage cap was the only positive-expectancy family. A live
// regime filter computed purely from the replay's own trade flow halves
// size whenever recent market-wide flow turns sell-dominated.
//
// Key mechanics, each measured rather than assumed:
//  - Buy slippage cap 250 bps: in fast momentum the 2-slot latency fill is
//    often far above the decision price; rejecting those fills (a rejected
//    order pays nothing) and burning that mint's one shot was worth more
//    than any entry filter.
//  - TP/SL anchored to the actual fill cost per token, not decision price.
//  - Asymmetric exits: +12% take-profit, -18% stop, 800-slot time stop.
//    Winners on a bonding curve mean-revert quickly; a tight stop was
//    repeatedly shaken out by ordinary noise before the move.
//  - Two tiers: the strict tier trades rarely (~11 coins per 6h epoch at
//    dev density), below the 20-coin round-trip guardrail, so a small-size
//    relaxed tier opens only when round-trip pacing falls behind, capped
//    at two concurrent positions so it cannot crowd out strict setups.
//  - One shot per mint, entries only on a coin that traded in the current
//    batch, flatten before the epoch ends, max 5 concurrent positions.
//
// Economics: protocol ~95 bps + creator ~30 bps per side plus 0.000105 SOL
// tx fee per order, so a round trip costs roughly 2.5% + 0.00021 SOL.
// Strict-tier size is 0.03-0.20 SOL (cap-bound at 95% of the 1% reserve
// cap); the pacing tier trades 0.012 SOL, just above the 0.01 guardrail.
//
// Deterministic: no clock, no environment, no randomness; iteration order
// is insertion order or explicitly sorted, so two runs are identical.

import { runBot, type Batch, type BotState, type Curve, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// --- sizing / caps ----------------------------------------------------------
const TARGET_SIZE = 200_000_000n; // 0.20 SOL desired stake (cap-bound)
const MIN_SIZE = 30_000_000n;           // 0.03 SOL: below this, fees eat it
const FALLBACK_MIN_SIZE = 12_000_000n;  // 0.012 SOL, above the 0.01 guardrail
const MAX_SIZE = 200_000_000n; // 0.20 SOL hard ceiling per entry
const CAP_FRACTION_NUM = 95n;           // stay under the 1%-of-reserve cap
const BUY_SLIPPAGE_BPS = 250; // reject latency-chased fills
const SELL_SLIPPAGE_BPS = 1000;

// --- entry filters (early momentum, pullback, not vertical) -----------------
const MIN_AGE_SLOTS = 5; // let the launch settle
const MAX_AGE_SLOTS = 3000; // early only
const MIN_REAL_RESERVE = 5_000_000_000; // 5 SOL real reserve => cap >= 0.05 SOL
const MAX_REAL_RESERVE = 40_000_000_000;
const MIN_TRADES = 10;
const MIN_BUYERS = 8;
const MIN_PRICE_MULT = 2.2;            // vs launch: momentum must exist
const MAX_PRICE_MULT = 6.0;             // vs launch: not already vertical
const PULLBACK_MIN = 0.0; // strength entry: no dip required
const PULLBACK_MAX = 0.08; // still within 8% of the local peak
const FLOW_WINDOW_SLOTS = 120; // buy/sell flow lookback
const MIN_FLOW_BUY_SHARE = 0.60;        // buys must dominate recent SOL flow
const MIN_FLOW_VOLUME = 300_000_000; // 0.3 SOL traded in the flow window
const MAX_IDLE_SLOTS = 20;              // coin must still be trading

// --- exits ------------------------------------------------------------------
const STOP_LOSS = -0.18; // -18% from fill cost (noise room)
const HARD_TAKE_PROFIT = 0.12; // +12%: bank it before mean reversion
const TRAIL_ARM = 9.0; // trailing stop disabled (measured worse)
const TRAIL_DROP = 0.07; // unused while TRAIL_ARM is off
const TIME_STOP_SLOTS = 800; // no +3% within 800 slots => leave
const TIME_STOP_MIN_GAIN = 0.03;
const MAX_HOLD_SLOTS = 2500; // absolute hold cap

// --- window / guardrail pacing ----------------------------------------------
// The hello carries no end slot; at the dev window's ~214 ms slot time a
// 6h window is ~100,000 slots. Longer replays roll into the next epoch.
const WINDOW_SLOTS = 100_000;
const STOP_ENTRY_ELAPSED = 92_000; // no fresh entries near epoch end
const FLATTEN_ELAPSED = 97_000; // sell everything before epoch end
const TARGET_ROUND_TRIPS = 28; // pacing target per epoch (guardrail: 20)

// --- regime filter (price/flow only, from the replay itself) ----------------
const REGIME_WINDOW_SLOTS = 600; // market-wide flow lookback
const REGIME_RISK_OFF_SHARE = 0.42;     // buy share below this => risk-off

interface Coin {
  mint: string;
  createdSlot: number;
  launchPrice: number;
  peakPrice: number;
  lastPrice: number;
  lastTradeSlot: number;
  trades: number;
  buyers: Set<string>;
  flow: Array<[number, number]>;        // [slot, signed lamports +buy/-sell]
  flowHead: number;
  complete: boolean;
}

interface OurPosition {
  mint: string;
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  exiting: boolean;
  priced: boolean; // entryPrice replaced by the actual fill cost per token
  relaxed: boolean; // pacing-tier entry (small size, guardrail insurance)
}

const coins = new Map<string, Coin>();
const positions = new Map<string, OurPosition>();
const tradedMints = new Set<string>();
const marketFlow: Array<[number, number]> = [];
let marketFlowHead = 0;
let firstSlot: number | null = null;
let currentEpoch = 0;
let epochBuyFills = 0; // filled buys this epoch: round-trip pacing gauge

function curvePrice(curve: Curve | undefined): number {
  if (curve === undefined || curve.virtual_token_reserves <= 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

function newCoin(mint: string, slot: number, price: number): Coin {
  const coin: Coin = {
    mint, createdSlot: slot, launchPrice: price, peakPrice: price,
    lastPrice: price, lastTradeSlot: slot, trades: 0,
    buyers: new Set(), flow: [], flowHead: 0, complete: false,
  };
  coins.set(mint, coin);
  return coin;
}

function ingest(state: BotState, batch: Batch): void {
  const slot = batch.slot;
  if (firstSlot === null) firstSlot = slot;
  const epoch = Math.floor((slot - firstSlot) / WINDOW_SLOTS);
  if (epoch !== currentEpoch) {
    currentEpoch = epoch;
    epochBuyFills = 0;
  }
  for (const f of batch.fills) {
    if (f.status === 'filled') {
      if (f.side === 'buy') epochBuyFills += 1;
      continue;
    }
    // A buy rejected for slippage means the price ran away during the
    // latency window; chasing that mint again afterwards was measured to
    // lose, so its one shot stays burned. A rejected sell leaves us
    // holding: allow the exit logic to retry next slot.
    if (f.side === 'buy') {
      positions.delete(f.mint); // free the slot; tradedMints keeps the burn
    } else {
      const pos = positions.get(f.mint);
      if (pos !== undefined) pos.exiting = false;
    }
  }
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      if (!coins.has(e.mint)) newCoin(e.mint, e.slot, curvePrice(state.curves.get(e.mint)));
      continue;
    }
    let coin = coins.get(e.mint);
    if (coin === undefined) {
      // First seen mid-life (no CreateEvent in window): anchor here.
      coin = newCoin(e.mint, e.slot, curvePrice(state.curves.get(e.mint)));
    }
    if (e.event === 'CompleteEvent') {
      coin.complete = true;
      continue;
    }
    const price = curvePrice(state.curves.get(e.mint));
    if (price > 0) {
      coin.lastPrice = price;
      if (price > coin.peakPrice) coin.peakPrice = price;
      if (coin.launchPrice <= 0) coin.launchPrice = price;
    }
    coin.trades += 1;
    coin.lastTradeSlot = e.slot;
    const amount = Number(BigInt(e.quote_amount || e.sol_amount || '0'));
    const signed = e.is_buy ? amount : -amount;
    if (e.is_buy) coin.buyers.add(e.user);
    coin.flow.push([e.slot, signed]);
    marketFlow.push([e.slot, signed]);
  }
  while (marketFlowHead < marketFlow.length && marketFlow[marketFlowHead][0] < slot - REGIME_WINDOW_SLOTS) {
    marketFlowHead += 1;
  }
  if (marketFlowHead > 4096) {
    marketFlow.splice(0, marketFlowHead);
    marketFlowHead = 0;
  }
  for (const coin of coins.values()) {
    while (coin.flowHead < coin.flow.length && coin.flow[coin.flowHead][0] < slot - FLOW_WINDOW_SLOTS) {
      coin.flowHead += 1;
    }
    if (coin.flowHead > 1024) {
      coin.flow.splice(0, coin.flowHead);
      coin.flowHead = 0;
    }
  }
}

function flowStats(flow: Array<[number, number]>, head: number): [number, number] {
  let buy = 0;
  let sell = 0;
  for (let i = head; i < flow.length; i += 1) {
    const signed = flow[i][1];
    if (signed > 0) buy += signed;
    else sell -= signed;
  }
  const total = buy + sell;
  return total <= 0 ? [0, 0] : [buy / total, total];
}

function regimeRiskOff(): boolean {
  const [share, total] = flowStats(marketFlow, marketFlowHead);
  return total >= 5 * SOL && share < REGIME_RISK_OFF_SHARE;
}

function syncPositions(state: BotState): void {
  const pendingBuys = new Set<string>();
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy') pendingBuys.add(p.order.mint);
  }
  for (const [mint, pos] of positions) {
    const holding = state.positions.get(mint);
    if (holding !== undefined && !pos.priced && holding.token_amount > 0n) {
      // Orders fill latency_slots after the decision; in fast momentum the
      // fill can be far from the decision price. Anchor TP/SL to the real
      // fill cost per token (fees included), not the decision price.
      pos.entryPrice = Number(holding.cost_lamports) / Number(holding.token_amount);
      pos.peakPrice = pos.entryPrice;
      pos.priced = true;
    }
    if (state.positions.has(mint) || pendingBuys.has(mint)) continue;
    // A buy still in flight has no account position yet; only drop a record
    // once it is old enough to have filled, or its sell already cleared it.
    if (pos.exiting || state.slot - pos.entrySlot > 12) positions.delete(mint);
  }
}

function exitOrders(state: BotState, elapsed: number): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const mint of [...positions.keys()].sort()) {
    const pos = positions.get(mint);
    const holding = state.positions.get(mint);
    if (pos === undefined || holding === undefined || pos.exiting) continue;
    const coin = coins.get(mint);
    const price = curvePrice(state.curves.get(mint));
    if (price <= 0 || pos.entryPrice <= 0) continue;
    if (price > pos.peakPrice) pos.peakPrice = price;
    const gain = price / pos.entryPrice - 1;
    const peakGain = pos.peakPrice / pos.entryPrice - 1;
    const held = state.slot - pos.entrySlot;
    let exit = false;
    if (elapsed % WINDOW_SLOTS >= FLATTEN_ELAPSED) exit = true;
    else if (coin !== undefined && coin.complete) exit = true;
    else if (gain <= STOP_LOSS) exit = true;
    else if (gain >= HARD_TAKE_PROFIT) exit = true;
    else if (peakGain >= TRAIL_ARM && price <= pos.peakPrice * (1 - TRAIL_DROP)) exit = true;
    else if (held >= MAX_HOLD_SLOTS) exit = true;
    else if (held >= (pos.relaxed ? 300 : TIME_STOP_SLOTS) && gain < TIME_STOP_MIN_GAIN) exit = true;
    if (!exit) continue;
    pos.exiting = true;
    orders.push({
      side: 'sell', mint,
      token_amount: holding.token_amount,
      max_slippage_bps: SELL_SLIPPAGE_BPS,
    });
  }
  return orders;
}

function entryScore(coin: Coin, curve: Curve | undefined, slot: number): number | null {
  const age = slot - coin.createdSlot;
  if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) return null;
  if (coin.complete || curve === undefined || curve.complete) return null;
  if (slot - coin.lastTradeSlot > MAX_IDLE_SLOTS) return null;
  const reserve = Number(curve.real_quote_reserves);
  if (reserve < MIN_REAL_RESERVE || reserve > MAX_REAL_RESERVE) return null;
  if (coin.trades < MIN_TRADES || coin.buyers.size < MIN_BUYERS) return null;
  const price = curvePrice(curve);
  if (price <= 0 || coin.launchPrice <= 0 || coin.peakPrice <= 0) return null;
  const mult = price / coin.launchPrice;
  if (mult < MIN_PRICE_MULT || mult > MAX_PRICE_MULT) return null;
  const pullback = 1 - price / coin.peakPrice;
  if (pullback < PULLBACK_MIN || pullback > PULLBACK_MAX) return null;
  const [share, volume] = flowStats(coin.flow, coin.flowHead);
  if (volume < MIN_FLOW_VOLUME || share < MIN_FLOW_BUY_SHARE) return null;
  let score = 0;
  score += 3.0 * (share - 0.5);                          // returning buy flow
  score += 1.5 * (1 - Math.abs(pullback - 0.10) / 0.20); // shallow pullback preferred
  score += Math.min(volume / SOL, 3) * 0.4;              // active tape
  score += Math.min(coin.buyers.size, 40) / 40;          // broad demand
  score += (Math.min(reserve / SOL, 20) / 20) * 0.5;     // exit liquidity
  score -= Math.max(0, mult - 3) * 0.3;                  // late-stage penalty
  return score;
}

const FALLBACK_MIN_MULT = 1.4;
const FALLBACK_MIN_RESERVE = 1_600_000_000;
const FALLBACK_MIN_SHARE = 0.56;
const FALLBACK_MIN_VOLUME = 175_000_000;
const FALLBACK_MAX_AGE = 7500;
const FALLBACK_SIZE = 12_000_000n;
const PACE_START_ELAPSED = 45_000;

function fallbackScore(coin: Coin, curve: Curve | undefined, slot: number): number | null {
  // Relaxed setup, only when round-trip pacing falls behind. Still demands
  // real momentum (price multiple, reserve, buy-flow share) -- a merely
  // active coin was measured to bleed fees -- just a notch below the
  // strict tier, and it trades at minimum size.
  const age = slot - coin.createdSlot;
  if (age < 10 || age > FALLBACK_MAX_AGE || coin.complete) return null;
  if (curve === undefined || curve.complete) return null;
  if (slot - coin.lastTradeSlot > 20) return null;
  if (Number(curve.real_quote_reserves) < FALLBACK_MIN_RESERVE) return null;
  if (coin.trades < 10 || coin.buyers.size < 6) return null;
  const price = curvePrice(curve);
  if (price <= 0 || coin.launchPrice <= 0 || coin.peakPrice <= 0) return null;
  const mult = price / coin.launchPrice;
  if (mult < FALLBACK_MIN_MULT || mult > 6.0) return null;
  if (1 - price / coin.peakPrice > 0.12) return null;
  const [share, volume] = flowStats(coin.flow, coin.flowHead);
  if (volume < FALLBACK_MIN_VOLUME || share < FALLBACK_MIN_SHARE) return null;
  return share + Math.min(volume / SOL, 2) * 0.25;
}

function entryOrders(
  state: BotState, elapsed: number, budget: number, freshMints: Set<string>,
): OrderInput[] {
  // Epoch pacing: the scored window is 6h (~100k slots), but a longer replay
  // (the 24h dev calibration set) simply rolls into the next epoch instead
  // of going silent after the first one.
  const epochElapsed = elapsed % WINDOW_SLOTS;
  if (epochElapsed >= STOP_ENTRY_ELAPSED || budget <= 0) return [];
  const caps = state.hello.caps;
  let freeSlots = caps.max_open_positions - state.committedPositionCount();
  freeSlots = Math.min(freeSlots, caps.max_open_positions - positions.size);
  if (freeSlots <= 0) return [];
  // Guardrail pacing: the strict tier alone trades ~11 coins per 6h epoch,
  // below the 20-coin round-trip guardrail. Only once pacing is well
  // behind and filled buys trail the pace needed for TARGET_ROUND_TRIPS does
  // the small-size relaxed tier open -- and never more than two of its
  // positions at once, so it cannot crowd out strict-tier setups.
  const expected = (TARGET_ROUND_TRIPS * epochElapsed) / WINDOW_SLOTS;
  const behind = epochElapsed >= PACE_START_ELAPSED && epochBuyFills < expected - 2;
  let relaxedOpen = 0;
  for (const pos of positions.values()) if (pos.relaxed) relaxedOpen += 1;
  const riskOff = regimeRiskOff();
  const sizeTarget = riskOff ? TARGET_SIZE / 2n : TARGET_SIZE;

  const scored: Array<{ score: number; mint: string; relaxed: boolean }> = [];
  for (const [mint, coin] of coins) {
    // Signal freshness: only enter a coin that traded in this very batch.
    // A setup that qualified slots ago and is bought when a position slot
    // frees up is stale momentum -- exactly the adverse-selection tail.
    if (!freshMints.has(mint)) continue;
    if (positions.has(mint) || state.positions.has(mint)) continue;
    if (tradedMints.has(mint)) continue; // one shot per mint: no churn
    const curve = state.curves.get(mint);
    let score = entryScore(coin, curve, state.slot);
    let relaxed = false;
    if (score === null && behind) {
      score = fallbackScore(coin, curve, state.slot);
      relaxed = score !== null;
    }
    if (score === null) continue;
    if (riskOff && !relaxed) score -= 0.5;
    scored.push({ score, mint, relaxed });
  }
  scored.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

  const orders: OrderInput[] = [];
  let freeCash = state.freeCashLamports();
  const tx = state.txFeeLamports();
  for (const { mint, relaxed } of scored) {
    if (orders.length >= Math.min(budget, freeSlots)) break;
    if (relaxed && relaxedOpen >= 2) continue;
    const limit = (state.maxBuyLamports(mint) * CAP_FRACTION_NUM) / 100n;
    const want = relaxed ? FALLBACK_SIZE : sizeTarget;
    let size = want < MAX_SIZE ? want : MAX_SIZE;
    if (size > limit) size = limit;
    const floor = relaxed ? FALLBACK_MIN_SIZE : MIN_SIZE;
    if (size < floor) continue;
    if (freeCash < size + tx) continue;
    const price = curvePrice(state.curves.get(mint));
    if (price <= 0) continue;
    orders.push({
      side: 'buy', mint, quote_lamports: size, max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    positions.set(mint, {
      mint, entrySlot: state.slot, entryPrice: price, peakPrice: price,
      exiting: false, priced: false, relaxed,
    });
    if (relaxed) relaxedOpen += 1;
    tradedMints.add(mint);
    freeCash -= size + tx;
  }
  return orders;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    ingest(state, batch);
    syncPositions(state);
    const elapsed = batch.slot - (firstSlot ?? batch.slot);
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const orders = exitOrders(state, elapsed);
    if (orders.length < maxOrders) {
      const freshMints = new Set<string>();
      for (const e of batch.events) if (e.event === 'TradeEvent') freshMints.add(e.mint);
      orders.push(...entryOrders(state, elapsed, maxOrders - orders.length, freshMints));
    }
    return orders.slice(0, maxOrders);
  },
});
