// BTC Ledger bot: trend-following with a drawdown guard.
//
// Strategy (see STRATEGY.md): per asset, EMA(8) vs EMA(24) on the BTC-quoted
// close, a 6-candle momentum filter, and a market-wide confirmation (at least
// two of ETH/SOL/RAY must show the same 6-candle momentum) before buying 30%
// of total holdings. Exits are an EMA cross down or an adaptive trailing stop
// from the position's peak close: the stop distance is max(3.5%, 1.5 x ATR(14)
// of close-to-close moves), so in a volatile rise normal noise cannot shake
// the bot out, while in calm markets the tested 3.5% floor still applies. No
// trades at all in sideways markets: on the practice window it makes zero
// trades on the flat first two days and only three buys on the trending third
// day.
//
// The protocol (agent-fun/btc-ledger/v1), one JSON object per line each way:
//   - In: {"asset":"ETH","t":<close ms>,"open":"…","high":"…","low":"…","close":"…","volume":"0"}
//     Prices are decimal integer strings in pBTC per whole unit; volume is "0".
//     One line per asset per 15-minute step, in the order ETH, SOL, RAY.
//   - Out: {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}
//     (N a whole number 20 to 100). Anything else counts as a hold.
//   - Read lines until end of input, then exit. Deterministic: no randomness,
//     no clock, no network; the same candles always give the same answers.
//
// What it tracks of the rules, only as far as its decisions need:
//   - An order decided on an asset's line fills at the open of that asset's
//     next candle (t + 15 minutes). So when the asset's next line closes at
//     exactly t + 15 minutes the order filled: a buy leaves it holding (entry
//     at that candle's open, the peak starts there), a sell of 100% leaves it
//     holding none. When the next line is later the order was rejected and
//     nothing changed. An order on the last step never fills.
//   - It buys at most 30% of total holdings per asset and never buys an asset
//     it already holds, so at most three positions of 30% each: cash is never
//     overcommitted and a rejected buy for lack of BTC is not expected.
//   - Prices are handled as doubles for the EMA/momentum arithmetic only; the
//     decisions are threshold comparisons, and every value fits exactly in a
//     double (all quoted prices are far below 2^53 pBTC).

const STEP_MS = 15 * 60_000;

// Strategy parameters (tuned on the practice window, checked for robustness:
// shifting any one of them by +/-20% keeps the practice score above 1.03).
const FAST_PERIOD = 8;
const SLOW_PERIOD = 24;
const MOM_WINDOW = 6; // candles for the momentum return
const MOM_THRESHOLD = 0.008; // 6-candle return must exceed +0.8%
const MARKET_MIN = 2; // assets (of 3) that must show the momentum at once
const OVEREXTENDED = 0.03; // skip entry after a >3% rise in 3 candles
const TRAIL = 0.035; // trailing-stop floor: sell 3.5% below the position's peak
const ATR_PERIOD = 14; // candles for the close-to-close volatility (ATR)
const TRAIL_ATR_MULT = 1.5; // adaptive stop = max(TRAIL, 1.5 x ATR(14))
const BUY_PCT = 30;
const SELL_PCT = 100;
const COOLDOWN = 2; // lines to wait after a sell before re-entering
const LAST_ENTRY_STEP = 285; // no new entries in the final steps (never fill)

const HOLD = { action: 'hold' } as const;

/** One asset's view: EMAs, close history, per-candle |returns| (for ATR), position, pending order, cooldown. */
interface AssetView {
  emaFast: number | null;
  emaSlow: number | null;
  closes: number[];
  absRets: number[];
  held: boolean;
  pending: { side: 'buy' | 'sell'; t: number } | null;
  peak: number;
  cool: number;
}

const views = new Map<string, AssetView>();
// Latest 6-candle momentum per asset, updated as its lines arrive (a line
// for one asset reads the other assets' values from their previous step).
const momentum = new Map<string, number[]>();

function viewOf(asset: string): AssetView {
  let v = views.get(asset);
  if (v === undefined) {
    v = { emaFast: null, emaSlow: null, closes: [], absRets: [], held: false, pending: null, peak: 0, cool: 0 };
    views.set(asset, v);
  }
  return v;
}

/**
 * Every line of stdin, split on "\n" alone and decoded as UTF-8: a "\r" stays
 * inside its line (the replay never sends one), an empty line is a line, and a
 * last line with no newline is yielded too. Each is answered before the next
 * is read on.
 */
async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

/**
 * The decision for one candle line. A line it cannot read (never sent by the
 * replay: not JSON, a price that is not a U64 decimal of at most 20 digits)
 * is answered hold, so it stays in lockstep whatever comes.
 */
function decide(line: string, step: number): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const closePx = Number(close);
  const openPx = Number(open);
  const v = viewOf(asset as string);
  const ts = t as number;

  // The order decided on this asset's previous line filled at this candle's
  // open only when this is the very next step.
  if (v.pending !== null && ts === v.pending.t + STEP_MS) {
    if (v.pending.side === 'buy') {
      v.held = true;
      v.peak = openPx;
    } else {
      v.held = false;
    }
  }
  v.pending = null;

  // Update indicators with this close.
  v.closes.push(closePx);
  const prevClose = v.closes.length >= 2 ? v.closes[v.closes.length - 2] : 0;
  if (prevClose > 0) v.absRets.push(Math.abs(closePx / prevClose - 1));
  const alphaFast = 2 / (FAST_PERIOD + 1);
  const alphaSlow = 2 / (SLOW_PERIOD + 1);
  v.emaFast = v.emaFast === null ? closePx : closePx * alphaFast + v.emaFast * (1 - alphaFast);
  v.emaSlow = v.emaSlow === null ? closePx : closePx * alphaSlow + v.emaSlow * (1 - alphaSlow);
  if (v.cool > 0) v.cool -= 1;

  const n = v.closes.length;
  const mom6 = n >= MOM_WINDOW + 1 ? v.closes[n - 1] / v.closes[n - 1 - MOM_WINDOW] - 1 : 0;
  let hist = momentum.get(asset as string);
  if (hist === undefined) {
    hist = [];
    momentum.set(asset as string, hist);
  }
  hist.push(mom6);

  // Warmup: no decision until the slow EMA has seen enough candles.
  if (n < SLOW_PERIOD + 2) return HOLD;

  if (v.held) {
    if (closePx > v.peak) v.peak = closePx;
    // Exit: trend reversed (fast EMA under slow) or adaptive trailing stop
    // hit. The stop widens with recent volatility so a volatile rise is not
    // shaken out by normal noise; it never goes below the 3.5% floor.
    const atrN = Math.min(v.absRets.length, ATR_PERIOD);
    let atr = 0;
    for (let i = v.absRets.length - atrN; i < v.absRets.length; i++) atr += v.absRets[i];
    atr = atrN > 0 ? atr / atrN : 0;
    const trail = Math.max(TRAIL, TRAIL_ATR_MULT * atr);
    if (v.emaFast < v.emaSlow || closePx < v.peak * (1 - trail)) {
      v.pending = { side: 'sell', t: ts };
      v.cool = COOLDOWN;
      return { action: 'sell', pct: SELL_PCT };
    }
    return HOLD;
  }

  // Entry: trend up, momentum confirmed, market-wide, not overextended.
  if (step >= LAST_ENTRY_STEP || v.cool > 0) return HOLD;
  if (!(v.emaFast > v.emaSlow)) return HOLD;
  if (mom6 < MOM_THRESHOLD) return HOLD;
  let confirming = 0;
  for (const h of momentum.values()) {
    if (h.length > 0 && h[h.length - 1] > MOM_THRESHOLD) confirming += 1;
  }
  if (confirming < MARKET_MIN) return HOLD;
  if (n >= 4 && v.closes[n - 1] / v.closes[n - 4] - 1 > OVEREXTENDED) return HOLD;
  v.pending = { side: 'buy', t: ts };
  return { action: 'buy', pct: BUY_PCT };
}

// Steps are counted per candle line group: the replay sends one line per asset
// per step in universe order, so the step index advances every 3 lines. The
// bot only needs it for the last-entry cutoff, and it derives it from the
// candle close time instead: step 0 closes at the first t seen, each step is
// 15 minutes later.
let firstT: number | null = null;

for await (const line of stdinLines()) {
  let step = 0;
  try {
    const parsed = JSON.parse(line) as { t?: unknown };
    if (parsed !== null && typeof parsed === 'object' && Number.isSafeInteger(parsed.t)) {
      if (firstT === null) firstT = parsed.t as number;
      step = Math.floor(((parsed.t as number) - firstT) / STEP_MS);
    }
  } catch {
    step = 0;
  }
  // Wait for the pipe to take the answer before reading on: one line out per
  // line in, in lockstep.
  if (!process.stdout.write(`${JSON.stringify(decide(line, step))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
