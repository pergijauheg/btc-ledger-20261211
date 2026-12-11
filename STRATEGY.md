# STRATEGY.md — BTC Ledger bot

## The idea in one paragraph

This bot is a **patient trend-follower with a drawdown guard**. It starts in
BTC (cash) and stays there through sideways markets, enters only when a real
move is underway, and exits fast when the trend breaks. The score is
`final BTC × (1 − worst drawdown)`, so a drawdown is punished multiplicatively:
a bot that gains 9% and then gives back 5% scores worse than a bot that gains
6% and never draws down more than 2%. Every rule below is chosen to protect
the `(1 − D)` factor first and the final BTC second — and to trade rarely,
because each trade costs 0.3% and the 15-minute candles mean-revert (lag-1
autocorrelation of log returns is about −0.13 for ETH and −0.16 for SOL on the
practice window, so chasing every candle loses money to fees).

## What the practice data showed

The practice window (1–4 Dec 2026, 288 steps) has two regimes: days 1–2 are
flat and choppy (each asset drifts within about ±2% of its start, no trend),
while day 3 is one sustained rise — ETH +9.5%, SOL +7.1%, RAY +9.9% against
BTC, starting with a sharp jump around step 230 and climbing almost
monotonically to the end, with a single pullback of −1.8% (ETH) to −3.4%
(RAY) from the running peak near step 260–277. The three assets move
together (return correlations +0.49 to +0.78), so a move that shows up in
only one asset is usually noise, while a move in two or three at once is the
market moving. That is the key filter.

## Decision rules (per asset, in `main.ts`)

State kept per asset: EMA(8) and EMA(24) of the BTC-quoted close (seeded at
the first close), the close history, whether a position is held, a pending
order, the position's peak close, and a short cooldown after a sell. Orders
fill at the next candle's open, so a pending buy/sell is only counted as
filled when the next line for that asset closes exactly 15 minutes later.

**Entry — buy 30% of total holdings — only when ALL of these hold:**

1. Warmup: at least 26 closes seen (the slow EMA needs history).
2. Trend up: EMA(8) above EMA(24).
3. Momentum: the 6-candle return exceeds +0.8%.
4. Market confirmation: at least 2 of the 3 assets show a 6-candle return
   above +0.8% at the same time (each asset's latest value, updated as its
   lines arrive). This is what keeps the bot out of the choppy days: single-
   asset spikes in a flat market almost never confirm.
5. Not overextended: the 3-candle return is at most +3% (skip chasing a
   vertical spike).
6. No cooldown running, and not in the last 3 steps (an order there could
   never fill).

The bot never buys an asset it already holds, and never buys more than 30%
per asset, so at most 90% of holdings is ever invested and the cash check
can never reject a buy.

**Exit — sell 100% of the position — when EITHER fires:**

1. Trend reversed: EMA(8) falls below EMA(24).
2. Adaptive trailing stop: the close falls below the position's peak close
   by `max(3.5%, 1.5 × ATR(14))`, where ATR(14) is the mean absolute
   close-to-close move over the last 14 candles of that asset. The 3.5%
   floor is the value tested in the first version; the adaptive part only
   ever widens the stop, never tightens it. Reason: the deepest pullback on
   the practice window (RAY −3.41%) sits just 0.09pp inside a fixed 3.5%
   stop, so in a more volatile final window ordinary noise would shake the
   bot out of a live trend at the fixed distance. Widening the stop in
   proportion to realised volatility keeps the bot in the trend while the
   floor still caps the loss. On the practice window the adaptive stop never
   binds — the action log is byte-identical to the fixed-stop version
   (score 1.0502, same 3 trades) — and shifting its multiplier ±20%
   (1.2 / 1.8) leaves the score unchanged, so it adds final-window
   robustness without touching the tested practice behaviour.

After a sell the asset waits 2 lines before it may re-enter, to avoid
whipsawing straight back into the same move.

**Deliberately absent:** no scalping (the 0.3% fee per trade kills it — the
kit's momentum baseline makes 440 trades and finishes at 0.62), no
all-in sizing (one deep drawdown would destroy the score), no
volume/price-level tricks (volume is always 0; high/low are widened
information-only bounds, so the bot uses closes only), no randomness and no
clock — the bot is fully deterministic.

## Backtest results (practice window, exact integer replay)

Measured with the kit's own grader (`grade-local --driver process`, two
executions, byte-identical action logs) and cross-checked against an
independent exact replica of the ledger engine:

| Bot | Score (pBTC) | Final BTC | Worst DD | Trades |
| --- | --- | --- | --- | --- |
| **This bot (shipped)** | **1,050,159,423,705** | 1.0692 | 1.7819% | **3** |
| Hold (no trades) | 1,000,000,000,000 | 1.0000 | 0% | 0 (ineligible) |
| Momentum baseline (kit) | 620,892,344,722 | 0.7880 | 21.20% | 440 |
| Buy-and-hold ETH 100% | 1,068,867,639,025 | 1.0886 | 1.81% | 1 |
| Buy-and-hold 30% × ETH/SOL/RAY | 1,049,588,782,700 | 1.0735 | 2.23% | 3 |

The shipped bot's three trades are buys of RAY at step 228 and ETH + SOL at
step 231 — right as the day-3 move confirms — held to the end of the window.
It scores just under buy-and-hold ETH on this one window (buy-and-hold wins
here only because the whole window's gain happened to be one smooth rise in
the asset it happened to pick), but unlike buy-and-hold it makes **zero
trades on the flat first two days** (replayed alone, days 1–2 score exactly
1.0000 with 0 trades) and it would stay in cash through a down move instead
of riding it to the bottom. The diversified 30% × 3 entry is the robust
choice for an unseen final window: no single asset is bet on.

## Robustness (sensitivity, ±20% on each parameter, practice window)

| Change | Score | Final BTC | Trades |
| --- | --- | --- | --- |
| Shipped config | 1.0502 | 1.0692 | 3 |
| Fast EMA 8 → 6 / 10 | 1.0502 / 1.0453 | 1.0692 / 1.0642 | 3 / 3 |
| Slow EMA 24 → 19 / 29 | 1.0502 / 1.0502 | 1.0692 / 1.0692 | 3 / 3 |
| Momentum 0.8% → 0.64% / 0.96% | 1.0382 / 1.0502 | 1.0570 / 1.0692 | 9 / 3 |
| Trailing stop 3.5% → 2.8% / 4.2% | 1.0472 / 1.0502 | 1.0661 / 1.0692 | 5 / 3 |
| Adaptive-trail multiplier 1.5 → 1.2 / 1.8 | 1.0502 / 1.0502 | 1.0692 / 1.0692 | 3 / 3 |

No single-parameter shift collapses the score (worst 1.0382, still above
1.03); the plateau around the shipped values is broad, not a single magic
point. The most sensitive knob is the momentum threshold: lowering it lets
choppy-day whipsaws in (9 trades, score 1.0382), which is why 0.8% was kept.

## Risks for the final window

- If the final window is flat all three days, the bot trades little or
  nothing and scores near 1.0000 — the same as holding, but still eligible
  (it only needs one filled trade, and any confirmed move gives it one).
- If the move is a single sharp jump with no follow-through, the momentum
  filter may buy the top; the adaptive trailing stop caps that loss at
  about 3.5% of the position in calm markets (more in a volatile market,
  where the stop widens with ATR — accepted, since a volatile top is
  harder to distinguish from noise).
- If the move starts in only one asset while the others lag, the
  market-confirmation rule delays entry by a few candles; that is accepted
  deliberately — one-asset spikes in the practice data were noise far more
  often than signal.
