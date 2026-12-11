// Dawn Chorus — an early-crowd momentum scalper for agent-fun/replay/v2
// (pump.fun bonding curves).
//
// Idea: a launch is worth chasing only once the crowd is visibly arriving.
// Every coin is watched from its CreateEvent. A first buy needs, inside its
// opening slots, a growing set of distinct non-creator buyers, buy-dominant
// net flow, a creator who has not sold, and a price that has not already run
// away. The bot then rides the early momentum with a trailing stop, banks
// half the position at +20%, lets the rest run to +30% (or breakeven after
// the partial), and recycles capital fast so the breadth guardrail (round
// trips on at least 20 coins) is met with room to spare. A pure function of
// the batches it is fed: no clock, no randomness, no I/O.

import { BPS, type BotState, type Batch, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Youngest age (slots since create) at which a coin may be bought. */
  minAge: number;
  /** Oldest age at which a first buy may still be decided. */
  maxAge: number;
  /** Lamports per first buy (each reply is still capped at 1% of real SOL). */
  stakeLamports: number;
  /** Smallest single buy worth paying the tx fee for. */
  minBuyLamports: number;
  /** Lamports for the single add. */
  addLamports: number;
  /** An add needs the price at least this far (bps) above the last buy's decision price. */
  addStepBps: number;
  /** An add waits this many slots after the previous buy was decided. */
  addDelay: number;
  /** Real SOL reserve window at decision time (lamports). */
  minRealSol: number;
  maxRealSol: number;
  /** Creator's own buys in the create slot, at most (lamports). */
  maxDevBuy: number;
  /** Creator's own buys in the create slot, at least (lamports). */
  minDevBuy: number;
  /** Distinct non-creator buyers seen before entry, at least. */
  minBuyers: number;
  /** Distinct non-creator buyers needed when breadth pace is behind. */
  relaxedMinBuyers: number;
  /** Net buy flow (lamports) seen before entry, at least. */
  minFlowLamports: number;
  /** Net buy flow needed when breadth pace is behind. */
  relaxedMinFlowLamports: number;
  /** New distinct buyers that must have arrived in the last few slots. */
  minNewBuyers: number;
  /** Window (slots) for the new-buyer check. */
  newBuyerWindow: number;
  /** Largest single non-creator sell seen, as bps of the real SOL reserve before it, at most. */
  maxBigSellBps: number;
  /** Price now over the create price, as bps of the create price (10000 = flat). */
  minRunupBps: number;
  maxRunupBps: number;
  /** Creator sold before entry: skip the coin. */
  skipDevSold: boolean;
  /** Slippage allowed on buys (bps). */
  buySlippageBps: number;
  /** Partial take-profit: sell this share once up tp1Bps over cost. */
  tp1Bps: number;
  tp1PartBps: number;
  /** Exit when the position is worth this much over its cost (bps). */
  tpBps: number;
  /** Exit when it is worth this much under its cost (bps). */
  slBps: number;
  /** Trailing stop: once up at least trailArmBps, exit on a fall of trailBps from the best value. */
  trailArmBps: number;
  trailBps: number;
  /** Exit after holding this many slots. */
  maxHold: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** Exit when the recent net flow falls below minus this many lamports. */
  exitFlowLamports: number;
  /** Window (slots) for the exit-flow check. */
  exitFlowWindow: number;
  /** Breadth target: distinct coins to trade over the window. */
  breadthTarget: number;
  /** Window length (seconds of block time) the breadth target is paced over. */
  windowSeconds: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 0,
  maxAge: 10,
  stakeLamports: 100_000_000,
  minBuyLamports: 10_000_000,
  addLamports: 50_000_000,
  addStepBps: 800,
  addDelay: 4,
  minRealSol: 20_000_000,
  maxRealSol: 40_000_000_000,
  maxDevBuy: 2_500_000_000,
  minDevBuy: 0,
  minBuyers: 3,
  relaxedMinBuyers: 3,
  minFlowLamports: 10_000_000,
  relaxedMinFlowLamports: 10_000_000,
  minNewBuyers: 1,
  newBuyerWindow: 5,
  maxBigSellBps: 800,
  minRunupBps: 9_800,
  maxRunupBps: 11_500,
  skipDevSold: true,
  buySlippageBps: 10_000,
  tp1Bps: 1_200,
  tp1PartBps: 5_000,
  tpBps: 2_000,
  slBps: 800,
  trailArmBps: 1_500,
  trailBps: 500,
  maxHold: 60,
  exitOnDevSell: true,
  staleSlots: 25,
  exitFlowLamports: 80_000_000,
  exitFlowWindow: 10,
  breadthTarget: 40,
  windowSeconds: 21_600,
};

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: Pubkey;
}

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  vq0: bigint;
  vt0: bigint;
  devBuy: bigint;
  trades: number;
  buyers: Set<Pubkey>;
  /** First slot each buyer was seen (for the new-arrival check). */
  buyerSince: Map<Pubkey, number>;
  bought: bigint;
  soldByOthers: bigint;
  bigSellBps: bigint;
  devSold: boolean;
  lastTradeSlot: number;
  recent: Tick[];
  buysSent: number;
  lastBuyVq: bigint;
  lastBuyVt: bigint;
  lastBuySlot: number;
  /** Never buy it again (exited, filtered out for good, or completed). */
  done: boolean;
  complete: boolean;
}

interface Held {
  openedSlot: number;
  txPaid: bigint;
  best: bigint;
  devSoldAtOpen: boolean;
  tookPartial: boolean;
}

export interface Strategy {
  onBatch(state: BotState, batch: Batch): OrderInput[];
  diagnostics(): Record<string, number>;
}

/** Curve fee on a sell: protocol 95 bps + creator 30 bps. */
const FEE_BPS = 125n;

/** What selling `tokens` against (vq, vt) would pay after curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

export function createStrategy(params: Params = DEFAULT_PARAMS): Strategy {
  const P = params;
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  const selling = new Set<Pubkey>();
  /** Mints with at least one filled buy (breadth pacing). */
  const traded = new Set<Pubkey>();
  const stake = BigInt(P.stakeLamports);
  const minBuy = BigInt(P.minBuyLamports);
  let firstTime: number | null = null;
  let nowTime = 0;
  const diag: Record<string, number> = {
    evaluated: 0,
    passReserve: 0,
    passDevBuy: 0,
    passBuyers: 0,
    passNewBuyers: 0,
    passFlow: 0,
    passBigSell: 0,
    passRunup: 0,
    passSize: 0,
    buys: 0,
    adds: 0,
    exits: 0,
  };

  /** True while the distinct-coin count lags its pace over the window. */
  function breadthBehind(): boolean {
    if (firstTime === null) return false;
    const elapsed = Math.max(0, Math.min(P.windowSeconds, nowTime - firstTime));
    if (elapsed <= 0) return false;
    const due = (P.breadthTarget * elapsed) / P.windowSeconds;
    return traded.size < due;
  }

  function readEvents(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, {
          mint: e.mint,
          createSlot: e.slot,
          creator: e.creator,
          vq0: BigInt(e.virtual_quote_reserves),
          vt0: BigInt(e.virtual_token_reserves),
          devBuy: 0n,
          trades: 0,
          buyers: new Set(),
          buyerSince: new Map(),
          bought: 0n,
          soldByOthers: 0n,
          bigSellBps: 0n,
          devSold: false,
          lastTradeSlot: e.slot,
          recent: [],
          buysSent: 0,
          lastBuyVq: 0n,
          lastBuyVt: 1n,
          lastBuySlot: 0,
          done: false,
          complete: false,
        });
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (c === undefined) continue;
        const sol = BigInt(e.sol_amount);
        c.trades += 1;
        c.lastTradeSlot = e.slot;
        c.recent.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user });
        const isDev = e.user === c.creator;
        if (e.is_buy) {
          c.bought += sol;
          if (isDev && e.slot === c.createSlot) c.devBuy += sol;
          else if (!isDev) {
            if (!c.buyers.has(e.user)) c.buyerSince.set(e.user, e.slot);
            c.buyers.add(e.user);
          }
        } else if (isDev) {
          c.devSold = true;
        } else {
          c.soldByOthers += sol;
          const rqBefore = BigInt(e.real_quote_reserves) + sol;
          if (rqBefore > 0n) {
            const bps = (sol * BPS) / rqBefore;
            if (bps > c.bigSellBps) c.bigSellBps = bps;
          }
        }
      } else {
        const c = coins.get(e.mint);
        if (c !== undefined) {
          c.complete = true;
          c.done = true;
        }
      }
    }
  }

  /** Net lamports bought minus sold over the last `window` slots; drops older ticks. */
  function flow(c: Coin, slot: number, window: number): bigint {
    const from = slot - window;
    let drop = 0;
    while (drop < c.recent.length && c.recent[drop]!.slot <= from) drop++;
    if (drop > 0) c.recent.splice(0, drop);
    let net = 0n;
    for (const t of c.recent) net += t.isBuy ? t.sol : -t.sol;
    return net;
  }

  /** Distinct buyers first seen in the last `window` slots. */
  function newBuyers(c: Coin, slot: number, window: number): number {
    let n = 0;
    for (const since of c.buyerSince.values()) if (since > slot - window) n++;
    return n;
  }

  function hasPendingBuy(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === 'buy') return true;
    return false;
  }

  function hasPendingSell(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === 'sell') return true;
    return false;
  }

  return {
    onBatch(state, batch) {
      readEvents(batch);
      for (const e of batch.events) {
        if (e.block_time === null) continue;
        if (firstTime === null) firstTime = e.block_time;
        if (e.block_time > nowTime) nowTime = e.block_time;
      }
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });

      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          selling.delete(f.mint);
          continue;
        }
        if (f.side === 'buy' && f.status === 'filled') traded.add(f.mint);
        const h = held.get(f.mint);
        if (f.status !== 'rejected' && h !== undefined) h.txPaid += BigInt(f.tx_fee_lamports);
        if (f.side === 'buy' && f.status === 'filled' && h === undefined) {
          held.set(f.mint, { openedSlot: f.slot, txPaid: BigInt(f.tx_fee_lamports), best: 0n, devSoldAtOpen: coins.get(f.mint)?.devSold ?? false, tookPartial: false });
        }
      }
      for (const mint of [...selling]) if (!hasPendingSell(state, mint)) selling.delete(mint);
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint) && !hasPendingBuy(state, mint)) held.delete(mint);
      }
      const relaxed = breadthBehind();

      // Exits first.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint)) continue;
        const c = coins.get(mint);
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: state.slot, txPaid: tx, best: 0n, devSoldAtOpen: c?.devSold ?? false, tookPartial: false };
          held.set(mint, h);
        }
        let mk = marks.get(mint);
        if (mk === undefined) {
          const cv = state.curves.get(mint);
          if (cv === undefined) continue;
          mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
        }
        const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
        const basis = pos.cost_lamports + h.txPaid;
        if (value > h.best) h.best = value;
        let exit = false;
        if (basis > 0n) {
          if (!h.tookPartial && value * BPS >= basis * (BPS + BigInt(P.tp1Bps))) {
            const part = (pos.token_amount * BigInt(P.tp1PartBps)) / BPS;
            if (part > 0n && part < pos.token_amount) {
              orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
              selling.add(mint);
              h.tookPartial = true;
              h.best = 0n;
              continue;
            }
          }
          if (value * BPS >= basis * (BPS + BigInt(P.tpBps))) exit = true;
          // After the partial, the remainder stops out at breakeven instead of the full stop.
          const sl = h.tookPartial ? 0n : BigInt(P.slBps);
          if (value * BPS <= basis * (BPS - sl)) exit = true;
          if (h.best * BPS >= basis * (BPS + BigInt(P.trailArmBps)) && value * BPS <= h.best * (BPS - BigInt(P.trailBps))) exit = true;
        }
        if (state.slot - h.openedSlot >= P.maxHold) exit = true;
        if (c !== undefined) {
          if (P.exitOnDevSell && c.devSold && !h.devSoldAtOpen) exit = true;
          if (state.slot - c.lastTradeSlot >= P.staleSlots) exit = true;
          if (flow(c, state.slot, P.exitFlowWindow) < -BigInt(P.exitFlowLamports)) exit = true;
        }
        if (!exit) continue;
        diag.exits++;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        selling.add(mint);
        if (c !== undefined) c.done = true;
      }

      // Entries and the single add.
      let free = state.freeCashLamports() - tx * BigInt(orders.length);
      let open = state.committedPositionCount();
      for (const c of coins.values()) {
        if (orders.length >= cap) break;
        if (c.done || c.complete) continue;
        const age = state.slot - c.createSlot;
        const isAdd = c.buysSent > 0;
        if (!isAdd && age > P.maxAge) {
          c.done = true;
          continue;
        }
        if (age < P.minAge) continue;
        if (isAdd) {
          if (c.buysSent > 1) continue;
          if (!state.positions.has(c.mint) || selling.has(c.mint) || hasPendingBuy(state, c.mint)) continue;
        } else if (open >= state.hello.caps.max_open_positions) continue;
        const curve = state.curves.get(c.mint);
        if (curve === undefined || curve.complete) continue;
        if (c.devSold && P.skipDevSold) {
          if (!isAdd) c.done = true;
          continue;
        }
        const vq = curve.virtual_quote_reserves;
        const vt = curve.virtual_token_reserves;
        if (isAdd) {
          // One confirmation add while the launch keeps climbing on fresh flow.
          if (state.slot - c.lastBuySlot < P.addDelay) continue;
          if (vq * c.lastBuyVt * BPS < c.lastBuyVq * vt * (BPS + BigInt(P.addStepBps))) continue;
          if (flow(c, state.slot, P.exitFlowWindow) <= 0n) continue;
          const maxAdd = state.maxBuyLamports(c.mint);
          const want = BigInt(P.addLamports);
          const amount = want < maxAdd ? want : maxAdd;
          if (amount < minBuy || free < amount + tx) continue;
          orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
          free -= amount + tx;
          c.buysSent += 1;
          diag.adds++;
          c.lastBuyVq = vq;
          c.lastBuyVt = vt;
          c.lastBuySlot = state.slot;
          continue;
        }
        // Entry filter: the crowd must be arriving, not just present.
        diag.evaluated++;
        const rq = curve.real_quote_reserves;
        if (rq < BigInt(P.minRealSol) || rq > BigInt(P.maxRealSol)) continue;
        diag.passReserve++;
        if (c.devBuy > BigInt(P.maxDevBuy) || c.devBuy < BigInt(P.minDevBuy)) continue;
        diag.passDevBuy++;
        const needBuyers = relaxed ? P.relaxedMinBuyers : P.minBuyers;
        const needFlow = relaxed ? BigInt(P.relaxedMinFlowLamports) : BigInt(P.minFlowLamports);
        if (c.buyers.size < needBuyers) continue;
        diag.passBuyers++;
        if (newBuyers(c, state.slot, P.newBuyerWindow) < P.minNewBuyers) continue;
        diag.passNewBuyers++;
        if (c.bought < needFlow) continue;
        diag.passFlow++;
        if (c.bigSellBps > BigInt(P.maxBigSellBps)) continue;
        diag.passBigSell++;
        const runup = (vq * c.vt0 * BPS) / (vt * c.vq0);
        if (runup > BigInt(P.maxRunupBps) || runup < BigInt(P.minRunupBps)) continue;
        diag.passRunup++;
        const maxBuy = state.maxBuyLamports(c.mint);
        const amount = stake < maxBuy ? stake : maxBuy;
        if (amount < minBuy) continue;
        if (free < amount + tx) continue;
        diag.passSize++;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
        free -= amount + tx;
        c.buysSent += 1;
        diag.buys++;
        c.lastBuyVq = vq;
        c.lastBuyVt = vt;
        c.lastBuySlot = state.slot;
        open += 1;
      }
      return orders;
    },
    diagnostics() {
      return { ...diag, coinsTracked: coins.size, traded: traded.size };
    },
  };
}
