# Strategy

The bot trades ETH, SOL and RAY quoted in BTC over 288 fifteen-minute
steps, starting from 1 BTC of paper money. The score is
`final BTC x (1 - worst drawdown)`, and every trade pays a 0.3% fee, so
the strategy is deliberately conservative: trade rarely, only with a
strong trend, keep at most half the equity in altcoins, and protect the
equity peak because drawdown is charged against the final result.

## Entry

An asset is bought only when all of these hold on its candle close:

- 2-hour momentum (8 steps) is at least +0.6% against BTC and 8-hour
  momentum (32 steps) is at least +1.8%.
- The close is above the 8-step EMA, and the 8-step EMA is above the
  32-step EMA.
- The close is within 0.2% of the highest close of the prior 48 steps
  (a breakout, not a bounce inside a range).
- It is (nearly) the strongest asset by 8-hour momentum — within 0.2
  percentage points of the best of ETH/SOL/RAY.
- 15-minute volatility over the last 32 steps is at most 0.8%, and the
  last hour is not a vertical spike (4-step momentum at most +2.5%),
  so the bot does not chase blow-off moves.
- Equity is within 2.5% of its peak (capital guard), the asset is not
  in its 48-step post-exit cooldown, fewer than 2 positions are open,
  total altcoin exposure after the buy stays at or below 50%, and the
  step is before 256 (no new entries in the last 8 hours).

Position size is 20% of total holdings normally, 30% when 8-hour
momentum is at least +2% with 2-hour momentum at least +0.8%, and 40%
only on the strongest signal (8-hour momentum at least +3.5%, 2-hour
at least +1.2%, volatility below 0.5%).

## Exit

A position is sold in full (sell 100%, which closes it) when any of
these happens:

- Stop-loss: price falls to the entry fill minus
  `min(3%, max(2%, 4 x 15-minute volatility))`.
- Trailing exit: after the peak close since entry is at least +2.2%
  above entry, price pulls back 1.6% from that peak.
- The position has been held 128 steps (32 hours).
- Step 282 is reached, flattening before the window ends.

There is no trend-break exit: in backtests it whipsawed the bot out of
winning trends and the extra round-trip fees cost more than it saved.

## Eligibility fallback

At least one filled trade is required to win a prize. If no trade has
filled by step 192, the bot buys 20% of the strongest asset (ETH unless
another asset beats it by more than 1 percentage point over 4 hours,
ETH being the least volatile) and sells it again at the first
opportunity after the fill. The round trip costs about 0.12% of equity
in fees plus one candle of market move. If that order is rejected
(missing next candle), the fallback retries, and from step 272 it takes
whichever asset line arrives first. A later genuine trend entry is
still allowed after the fallback trade.

## Bookkeeping

The bot tracks its own cash, quantities and pending orders, mirroring
the engine: an order decided on one step fills at that asset's next
candle open only if it is the very next step, with the 0.3% fee;
otherwise it is treated as rejected. Malformed input lines are answered
with `hold`. The bot is deterministic and uses no network.
