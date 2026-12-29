# Positions files from a broker

Added 2026-12-28. My list, "Update from your broker": the viewer picks one or more positions CSV
files; `site/import.js` reads them in the browser, a preview shows every change, and nothing is
saved until **Update my holdings**. The page never connects to a brokerage account.

- **Reading**: the first row with a Symbol and a Quantity (or Qty, Shares) heading is the header.
  Cost is the average cost column, else total cost divided by shares. Headings are matched loosely
  because brokers rename them. The preview names the columns used. Left out and listed: money
  market funds, options, bonds and plan funds without a ticker, short positions.
- **Accounts**: `macd-accounts` in localStorage is `{label: {date, pos: {SYM: {shares, cost}}}}`, what
  each account held at its last update. Loading one account replaces only that account. Shares are
  added across accounts and cost is weighted by shares; if any part has no cost, the cost already
  on the page stays. A ticker no longer in any account is removed from Holdings. Holdings never
  seen in a file are left alone. Sell target and trailing stop are kept.
- **Kept**: tickers, shares, cost, the label the viewer chose. Never account numbers. Part of the
  My list backup (`accounts`), never of the link.
- The layouts were tested with made-up files built from published descriptions, not yet with a
  real download from either broker.
