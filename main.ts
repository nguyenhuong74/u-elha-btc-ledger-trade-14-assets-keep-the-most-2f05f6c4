// BTC Ledger bot: conservative trend-following in ETH/SOL/RAY quoted in BTC.
//
// Score is final BTC x (1 - worst drawdown) and every trade costs 0.3%, so
// this bot trades rarely: it only buys an asset showing a strong, broad
// uptrend against BTC, sizes 20-40% of holdings, and exits on a stop-loss
// or a trailing giveback. If no trend ever qualifies, one small fallback
// trade guarantees the at-least-one-filled-trade eligibility bar.
// Deterministic, no network, one JSON answer per input line.

type Asset = "ETH" | "SOL" | "RAY";
const ASSETS: Asset[] = ["ETH", "SOL", "RAY"];

// Strategy parameters (steps are 15 minutes; 288 steps in the window).
const MOM_FAST = 8;            // 2h momentum
const MOM_SLOW = 32;           // 8h momentum
const ENTRY_MOM_FAST = 0.006;  // +0.6% over 2h
const ENTRY_MOM_SLOW = 0.018;  // +1.8% over 8h
const VOL_CAP = 0.008;         // skip entries when 15m vol above 0.8%
const MAX_POSITIONS = 2;       // a second asset may join a broad trend...
const EXPOSURE_CAP = 0.5;      // ...but total altcoin share stays <= 50%
const COOLDOWN = 48;           // steps to wait after an exit (12h)
const STOP_PCT = 0.02;         // base stop-loss from entry
const STOP_VOL_MULT = 4;       // stop widens with volatility...
const STOP_CAP = 0.03;         // ...but never beyond 3%
const TRAIL_ARM = 0.022;       // trailing exit arms after +2.2% peak gain
const TRAIL_GIVE = 0.016;      // exit on 1.6% pullback from the peak close
const MAX_HOLD = 128;          // force exit after 32h in a position
const ENTRY_CUTOFF = 256;      // no new entries in the last 8h
const EXIT_ALL_STEP = 282;     // flatten near the end of the 288-step window
const FALLBACK_STEP = 192;     // eligibility trade if nothing filled by day 2 end
const STEP_MS = 900000;

interface Position {
  pendingBuy: boolean;
  pendingSell: boolean;
  fallback: boolean;
  entry: number;   // approximate fill price (BTC per unit)
  peak: number;    // highest close since entry
  since: number;   // step the buy filled
}
interface Pending {
  action: "buy" | "sell";
  pct: number;
  step: number;    // step the order was decided
  spend: number;   // BTC to spend (buy)
  qty: number;     // units to sell (sell)
  fallback: boolean;
}

const closes: Record<Asset, number[]> = { ETH: [], SOL: [], RAY: [] };
const latest: Record<Asset, number> = { ETH: 0, SOL: 0, RAY: 0 };
const emaFast: Record<Asset, number> = { ETH: 0, SOL: 0, RAY: 0 };
const emaSlow: Record<Asset, number> = { ETH: 0, SOL: 0, RAY: 0 };
const qty: Record<Asset, number> = { ETH: 0, SOL: 0, RAY: 0 };
const position: Record<Asset, Position | null> = { ETH: null, SOL: null, RAY: null };
const pending: Record<Asset, Pending | null> = { ETH: null, SOL: null, RAY: null };
const cooldownUntil: Record<Asset, number> = { ETH: -1, SOL: -1, RAY: -1 };

let cash = 1;               // BTC balance (paper), starts at 1
let peakEquity = 1;         // highest equity seen; guards new entries
let filledTrades = 0;
let fallbackStarted = false;
let firstT = -1;
let step = 0;

function equity(): number {
  let e = cash;
  for (const a of ASSETS) e += qty[a] * latest[a];
  return e;
}
function exposure(): number {
  const e = equity();
  if (e <= 0) return 0;
  let v = 0;
  for (const a of ASSETS) v += qty[a] * latest[a];
  return v / e;
}
function reservedCash(): number {
  let r = 0;
  for (const a of ASSETS) {
    const p = pending[a];
    if (p && p.action === "buy") r += p.spend;
  }
  return r;
}
function momentum(a: Asset, n: number): number | null {
  const h = closes[a];
  if (h.length <= n) return null;
  return h[h.length - 1] / h[h.length - 1 - n] - 1;
}
function volatility(a: Asset): number {
  const h = closes[a];
  const rets: number[] = [];
  for (let i = Math.max(1, h.length - 32); i < h.length; i++) {
    rets.push(Math.log(h[i] / h[i - 1]));
  }
  if (rets.length < 5) return 0.004;
  const mean = rets.reduce((s, x) => s + x, 0) / rets.length;
  const varSum = rets.reduce((s, x) => s + (x - mean) * (x - mean), 0);
  return Math.sqrt(varSum / rets.length);
}

// Apply a pending order for this asset when its next candle arrives.
// It fills at this candle's open only if this is the very next step;
// otherwise the engine rejects it and so do we.
function settlePending(a: Asset, open: number): void {
  const p = pending[a];
  if (!p) return;
  pending[a] = null;
  const pos = position[a];
  if (p.step !== step - 1) {
    if (p.action === "buy" && pos && pos.pendingBuy) {
      position[a] = null;
      if (p.fallback) fallbackStarted = false; // retry eligibility trade
    }
    if (p.action === "sell" && pos) pos.pendingSell = false;
    return;
  }
  if (p.action === "buy") {
    if (p.spend > cash) {
      if (pos && pos.pendingBuy) position[a] = null;
      if (p.fallback) fallbackStarted = false;
      return;
    }
    cash -= p.spend;
    qty[a] += (p.spend * 0.997) / open;
    filledTrades++;
    position[a] = {
      pendingBuy: false, pendingSell: false, fallback: p.fallback,
      entry: open, peak: open, since: step,
    };
  } else {
    const sellQty = Math.min(qty[a], p.qty);
    if (sellQty <= 0) {
      if (pos) pos.pendingSell = false;
      return;
    }
    qty[a] -= sellQty;
    cash += sellQty * open * 0.997;
    filledTrades++;
    if (qty[a] < 1e-15) {
      qty[a] = 0;
      position[a] = null;
      cooldownUntil[a] = step + COOLDOWN;
    } else if (pos) {
      pos.pendingSell = false;
    }
  }
}

function decide(a: Asset, close: number): string {
  const pos = position[a];
  // --- exits ---
  if (pos && !pos.pendingBuy && !pos.pendingSell && qty[a] > 0) {
    pos.peak = Math.max(pos.peak, close);
    const gain = close / pos.entry - 1;
    const held = step - pos.since;
    const stop = Math.min(STOP_CAP, Math.max(STOP_PCT, STOP_VOL_MULT * volatility(a)));
    let exitNow = false;
    if (step >= EXIT_ALL_STEP) exitNow = true;
    else if (pos.fallback && held >= 1) exitNow = true;
    else if (gain <= -stop) exitNow = true;
    else if (pos.peak / pos.entry - 1 >= TRAIL_ARM && close <= pos.peak * (1 - TRAIL_GIVE)) exitNow = true;
    else if (held >= MAX_HOLD) exitNow = true;
    if (exitNow) {
      pending[a] = {
        action: "sell", pct: 100, step,
        spend: 0, qty: Math.min(qty[a], equity() / close), fallback: pos.fallback,
      };
      pos.pendingSell = true;
      return JSON.stringify({ action: "sell", pct: 100 });
    }
    return JSON.stringify({ action: "hold" });
  }
  if (pos) return JSON.stringify({ action: "hold" }); // order in flight

  // --- fallback eligibility trade ---
  if (filledTrades === 0 && !fallbackStarted && step >= FALLBACK_STEP && step < EXIT_ALL_STEP - 2) {
    // Prefer ETH (lowest volatility); take another asset only if it is
    // clearly stronger over the last 4h.
    let chosen: Asset = "ETH";
    let bestScore = -Infinity;
    const scores: Record<Asset, number> = { ETH: -9, SOL: -9, RAY: -9 };
    for (const x of ASSETS) {
      const m = momentum(x, 16);
      scores[x] = m === null ? -9 : m;
      if (scores[x] > bestScore) { bestScore = scores[x]; chosen = x; }
    }
    if (!(bestScore > scores.ETH + 0.01)) chosen = "ETH";
    // Late in the window, take whichever asset line arrives first rather
    // than risk finishing with no filled trade at all.
    if ((a === chosen || step >= 272) && exposure() < 0.5) {
      const spend = equity() * 0.2;
      if (spend <= cash - reservedCash()) {
        pending[a] = { action: "buy", pct: 20, step, spend, qty: 0, fallback: true };
        position[a] = { pendingBuy: true, pendingSell: false, fallback: true, entry: close, peak: close, since: step };
        fallbackStarted = true;
        return JSON.stringify({ action: "buy", pct: 20 });
      }
    }
    return JSON.stringify({ action: "hold" });
  }

  // --- trend entries ---
  if (step >= ENTRY_CUTOFF) return JSON.stringify({ action: "hold" });
  // Capital guard: after a 2.5% equity drawdown, stop opening new risk;
  // the score already carries that drawdown, do not deepen it.
  if (equity() < peakEquity * 0.975) return JSON.stringify({ action: "hold" });
  if (step < cooldownUntil[a]) return JSON.stringify({ action: "hold" });
  const openPositions = ASSETS.filter((x) => position[x] !== null).length;
  if (openPositions >= MAX_POSITIONS) return JSON.stringify({ action: "hold" });
  const momFast = momentum(a, MOM_FAST);
  const momSlow = momentum(a, MOM_SLOW);
  if (momFast === null || momSlow === null) return JSON.stringify({ action: "hold" });
  if (momFast < ENTRY_MOM_FAST || momSlow < ENTRY_MOM_SLOW) return JSON.stringify({ action: "hold" });
  if (close < emaFast[a] || emaFast[a] < emaSlow[a]) return JSON.stringify({ action: "hold" });
  const vol = volatility(a);
  if (vol > VOL_CAP) return JSON.stringify({ action: "hold" });
  // Only the strongest asset (by 8h momentum) may be bought.
  for (const x of ASSETS) {
    const m = momentum(x, MOM_SLOW);
    if (m !== null && momSlow < m - 0.002) return JSON.stringify({ action: "hold" });
  }
  // Breakout: close must be near the highest close of the prior 48 steps.
  const h = closes[a];
  const lookback = h.slice(-49, -1);
  if (lookback.length > 0 && close < Math.max(...lookback) * 0.998) {
    return JSON.stringify({ action: "hold" });
  }
  // Do not chase a vertical last-hour spike.
  const mom4 = momentum(a, 4);
  if (mom4 !== null && mom4 > 0.025) return JSON.stringify({ action: "hold" });

  let size = 20;
  if (momSlow >= 0.02 && momFast >= 0.008) size = 30;
  if (momSlow >= 0.035 && momFast >= 0.012 && vol < 0.005) size = 40;
  if (exposure() + size / 100 > EXPOSURE_CAP) return JSON.stringify({ action: "hold" });
  const spend = (equity() * size) / 100;
  if (spend > cash - reservedCash()) return JSON.stringify({ action: "hold" });
  pending[a] = { action: "buy", pct: size, step, spend, qty: 0, fallback: false };
  position[a] = { pendingBuy: true, pendingSell: false, fallback: false, entry: close, peak: close, since: step };
  return JSON.stringify({ action: "buy", pct: size });
}

function handleLine(line: string): string {
  let obj: any;
  try {
    obj = JSON.parse(line);
  } catch {
    return JSON.stringify({ action: "hold" });
  }
  const a = obj?.asset;
  const t = obj?.t;
  const open = Number(obj?.open) / 1e12;
  const close = Number(obj?.close) / 1e12;
  if (!ASSETS.includes(a) || typeof t !== "number" || !Number.isFinite(t)
      || !(open > 0) || !(close > 0)) {
    return JSON.stringify({ action: "hold" });
  }
  if (firstT < 0) firstT = t;
  const s = Math.round((t - firstT) / STEP_MS);
  if (s > step) step = s;
  settlePending(a, open);
  latest[a] = close;
  peakEquity = Math.max(peakEquity, equity());
  closes[a].push(close);
  const kf = 2 / 9;
  const ks = 2 / 33;
  emaFast[a] = emaFast[a] === 0 ? close : emaFast[a] + kf * (close - emaFast[a]);
  emaSlow[a] = emaSlow[a] === 0 ? close : emaSlow[a] + ks * (close - emaSlow[a]);
  return decide(a, close);
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let idx: number;
  while ((idx = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    process.stdout.write(handleLine(line) + "\n");
  }
});
process.stdin.on("end", () => {
  if (buffer.length > 0) {
    process.stdout.write(handleLine(buffer) + "\n");
    buffer = "";
  }
});
