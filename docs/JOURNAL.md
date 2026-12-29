# Decision journal

Added 2026-12-29. The Journal tab (`site/journal.js`) records the viewer's choices and compares each
with VOO since that day. It describes what happened; it never predicts or recommends.

- **Entry** (`macd-journal`, an array): `id`, `sym`, `on` (day), `act` (`buy`, `sell`, `keep`, `pass`), optional
  `shares` and `why`. `at` is the close that day; `ck` is a checkpoint `{d, s, v, n}`: growth of the stock
  and of VOO, and trading days, through day `d`. `draft` marks a trade found in a broker file.
- **Measure**: dividend-adjusted closes from the entry's day (or the last trading day before it) to the
  newest day both files have. The viewer's own trade price is not used, so both sides start at a close.
- **Result**: buy and keep = stock minus VOO. Sell and pass = VOO minus stock, as if the money went
  into VOO. Dollars (buy and sell with shares only) = that difference times shares times `at`. A buy keeps
  counting after a sale; the sale's own entry offsets it, so the total is right.
- **Totals** count choices at least 20 trading days old, without VOO itself. Under ten, the page says it
  cannot tell skill from luck.
- **Older than a year**: the files hold one year, so the checkpoint is renewed about weekly when the site
  is opened and later growth is chained onto it. If the site is not opened for a year, the last
  saved result stays and the page says so.
- **Drafts**: loading a broker file compares each account with its previous load. Accounts seen for the
  first time give none; an increase of 1% or less is taken as a reinvested dividend. A stock split
  shows up as a buy and should be discarded.
- Entries are in the My list backup (`journal`), never in the link.
