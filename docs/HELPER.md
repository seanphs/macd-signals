# Investment helper: Today, Portfolio, Worksheet

Added 2026-12-26. Three tabs in front of the MACD pages, drawn by `site/helper.js`. They describe
what happened and check holdings against limits the viewer set. They never predict or recommend.

## Data (fetch_data.py)
- `<SYM>.json` gains `adj` (dividend-adjusted closes, same length as `dates`) and `type` (`stock`,
  `fund`, `other`). Returns (1M, 3M, 1Y, vs SPY, day move, correlation) use `adj`. The close is still
  used for highs, targets, stops, gain since cost and all MACD/RSI signals. Files without `adj` fall
  back to `close`.
- `profiles.json`: `{"generated", "tickers": {SYM: profile}}`. Stock: `sector`, `industry`, `earn`
  (`{"date", "est"}` or null). Fund: `category`, `fee` (% a year), `bonds` (% in bonds and cash),
  `top` (up to ten `[symbol, name, %]`), `sectors`. Every profile has `kind` and `asof`.
  Refreshed after 6 days, or daily when earnings are within 7 days or past. Needs a Yahoo cookie and
  crumb; on any failure the old profile stays (dropped after 60 days). `--no-profiles` skips it.
- Not used because it was wrong when checked: Yahoo's fund yield (far too low for some income funds). `bonds` is used
  only for funds with no stock sectors (at least one stock fund reports a large bond share).

## Pages
- **Today**: worth a look = stop or target reached or within 3%, review date due, a move of at least
  1.5% and 2.5 times the 60-day typical day, earnings within 7 days. Good to know = 200-day average
  crossed after 20 days on the other side, highest or lowest close in a year.
- Limits and notes: `macd-rules` holds the numbers plus `off` (limits switched off). A limit that cannot be
  checked is listed as not checked, never as passed; size limits need a share count for every holding.
- **Portfolio**: weights by value for holdings with shares in USD; with no shares, all equal and the
  page says so. Pairs with correlation of 0.90 or more; companies owned directly and through funds
  (a minimum: only each fund's top ten are known); sector mix; returns with dividends.
- **Worksheet**: seven limits (`macd-rules`) and per-holding decision, reasons and review
  date (`macd-notes`). Both stay in localStorage and in the My list backup (`format: 2`; the older
  backup, details alone, still restores).
