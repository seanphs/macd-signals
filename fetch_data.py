"""Nightly price fetch for the MACD Signals web page.

Reads universe.txt (one ticker per line), pulls two years of daily prices for every ticker
from Yahoo Finance and publishes the latest year of them: MACD (12/26/9), RSI (14) and the
three-stage peak/valley signals for every day of that year, computed on that year alone
exactly as a one-year download would give them. The year before it is only there for three
descriptive numbers that need a longer look back: the 200-day average of the close, the
past-year return skipping the latest month, and the day's volume against its 50-day average
(docs/COMBOS.md). For each stock it also asks Yahoo for the latest trailing P/E and PEG ratio its
Statistics page shows (docs/VALUATION.md), one value each, not a history; a failure there only
means the stock keeps the values its previous file had. It writes one JSON file per ticker plus
index.json and screener.json into site/data/. The web page reads those files; nothing else is
needed. screener.json is a one-line-per-ticker summary of the latest trading day (the Screener
tab shows it); its exact contents are described in docs/SCREENER.md and docs/COMBOS.md.

The math is copied unchanged from macd_scan.py, the daily scanner this page grew out of:
same EMA seeding (simple average of the first n values), same MACD and RSI definitions,
same signal rules. The scanner looks at the latest day only; this script records every day.

Three signal stages, earliest to latest. Each fires only on the day it first appears:
  1 early     - histogram shrank 2 days in a row after its own high/low (momentum fading)
  2 turn      - the MACD line itself changed direction (above zero for a peak, below for a valley)
  3 confirmed - MACD crossed the signal line (histogram changed sign / bar color)
These describe what the indicator did. They are not advice to buy or sell anything.

If Yahoo cannot be reached for a ticker and last night's file is still in the output folder,
that file is kept as it is and the ticker is marked "stale" in index.json together with the
error. A ticker with no file at all is listed under "failed". A file is never written half-way.

A night when Yahoo is down or blocking us must still end with a readable summary and last
night's files republished, so the run keeps itself short: after TROUBLE_LIMIT fetch failures
in a row each remaining ticker gets a single quick try, and once TIME_BUDGET has passed no
more fetching is attempted at all; the remaining tickers keep their file (stale) or are
listed as failed with the reason "the run was out of time".

Exit code 0 normally. Exit code 1 when universe.txt is missing or empty, or when fewer than
half of the universe ended up with a usable file (fresh or kept), so a broken night fails
visibly instead of publishing an empty site. The --only and --limit switches are for testing
a few tickers by hand; a run with --only always exits 0 and simply reports its counts.

Standard library only (Python 3.9+). The only network traffic is to Yahoo Finance.

Usage:  python -I fetch_data.py [--universe universe.txt] [--out site/data] [--only T1,T2,...]
                                [--limit N] [--sleep 0.25] [--range 2y] [--no-valuation]
                                [--no-profiles]
"""
import argparse
import collections
import datetime as dt
import http.cookiejar
import json
import math
import os
import re
import statistics
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
URL = "https://query1.finance.yahoo.com/v8/finance/chart/{sym}?range={range}&interval=1d"
FAST, SLOW, SIG = 12, 26, 9
RSI_N = 14
# |MACD| under this % of price means MACD is hugging zero; signals there are mostly chop.
# The page uses this value (from index.json) to mark such days as choppy.
WEAK_PCT = 0.25
# What a ticker may look like after normalisation. The '^' prefix is for indexes (^GSPC),
# '=' appears in futures symbols (GC=F), '-' in class shares (BRK-B).
SYMBOL_RE = re.compile(r"^[A-Z0-9^=.-]{1,12}$")
ATTEMPTS = 3
BACKOFF = (2, 4, 8)         # seconds to wait after the 1st, 2nd, 3rd failed attempt
RATE_LIMIT_WAIT = 15        # seconds to wait after an HTTP 429 ("too many requests")
TIMEOUT = 20                # seconds to wait for one answer from Yahoo
# When Yahoo is down or blocking us, the usual retries would make 800 tickers take hours and
# the nightly job would be cancelled before it could write index.json. So: after this many
# fetch failures in a row, every remaining ticker gets one try with a short timeout ...
TROUBLE_LIMIT = 10
HURRY_TIMEOUT = 10
# ... and after this many seconds nothing is fetched any more; the leftovers keep last
# night's file (marked stale) or are listed as failed. Well under the workflow's 150-minute
# `timeout` wrapper and its 180-minute job limit.
TIME_BUDGET = 40 * 60
MIN_BARS = SLOW + SIG + 5   # same minimum history as macd_scan.py (40 completed days)
PROGRESS_EVERY = 50
# The descriptive conditions of docs/COMBOS.md. They need more than a year of bars, which is
# why the default download is two years while the page still shows one.
MA_BARS = 200               # "200-day average": mean close over the last 200 bars
MOM_BARS, MOM_SKIP = 252, 21   # past-year return (252 bars back) skipping the latest month (21 bars)
VOL_BARS = 50               # volume is compared with its mean over the 50 bars before
LATELY = 10                 # "lately" = on at least one of the last 10 trading days
RSI_LO, RSI_HI = 30, 70     # RSI under 30 / over 70
HEAVY_X = 2                 # heavy volume = at least twice the 50-day mean
MEDIAN_GROUP = "S&P 500"    # the group whose median past-year return splits strong from weak
MEDIAN_MIN = 100            # a day gets a median only when at least this many tickers have a value
# P/E and PEG (docs/VALUATION.md): the "Trailing P/E" and "PEG Ratio (current)" that Yahoo's own
# Statistics page shows for each stock. They come from Yahoo's fundamentals-timeseries service,
# which needs no login cookie, under the coded series names that page itself asks for:
# EQMJM_TTM is the trailing P/E, EQLXT_TTM the PEG. (The same service's "trailingPegRatio",
# also what quoteSummary calls pegRatio, is a different PEG that often disagrees with the page,
# e.g. 4.4 against 37.5 for TSLA in Nov 2026; it is deliberately not used.) Asked only for
# tickers whose chart says they are a stock (instrumentType EQUITY): funds, indexes, futures
# and crypto have no earnings.
VAL_URL = ("https://query1.finance.yahoo.com/ws/fundamentals-timeseries/v1/finance/timeseries/{sym}"
           "?symbol={sym}&type=EQMJM_TTM,EQLXT_TTM&period1={start}&period2={end}")
VAL_TYPES = (("EQMJM_TTM", "pe"), ("EQLXT_TTM", "peg"))   # Yahoo's series name, the file's name
VAL_CHECK_MIN = 20          # with this many stocks asked and not one value back, warn in the log
VAL_DAYS = 31               # a value older than this many days counts as none (P/E moves with the price)
# The values are extra. One try each with a short timeout, and after this many failures in a row
# no more are asked for that night: every remaining stock keeps the values its previous file had.
VAL_TIMEOUT = 10
VAL_TROUBLE_LIMIT = 10
# Company and fund profiles (docs/HELPER.md): sector, next earnings date, fund fee,
# largest holdings and sector mix, all in one file, profiles.json. Yahoo's quoteSummary service wants
# a cookie and a matching "crumb", fetched once per run. The facts change slowly, so a profile is
# asked for again only when it is PROFILE_DAYS old or its earnings date is near or past. Everything
# here is extra: on any failure the previous profile is kept and the prices are not affected.
COOKIE_URL = "https://fc.yahoo.com/"
CRUMB_URL = "https://query1.finance.yahoo.com/v1/test/getcrumb"
PROFILE_URL = "https://query1.finance.yahoo.com/v10/finance/quoteSummary/{sym}?modules={modules}&crumb={crumb}"
PROFILE_MODULES = {"stock": "assetProfile,calendarEvents",
                   "fund": "topHoldings,fundProfile"}
KINDS = {"EQUITY": "stock", "ETF": "fund", "MUTUALFUND": "fund"}   # Yahoo's instrumentType -> ours
BROWSER = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) "
           "Chrome/130.0 Safari/537.36")
PROFILE_DAYS = 6
PROFILE_MAX_DAYS = 60       # a profile nobody could refresh for this long is dropped
PROFILE_TIMEOUT = 10
PROFILE_TROUBLE_LIMIT = 10  # failures in a row before giving up for the night
PROFILE_BUDGET = 15 * 60    # seconds the whole profile step may take


class YahooBlocked(ValueError):
    """Yahoo answered with something that is not JSON (a block or consent page, usually)."""


# ---------------------------------------------------------------- the ticker list

def normalise(raw):
    """Upper-case a ticker and write class shares the way Yahoo does (BRK.B -> BRK-B)."""
    return raw.strip().upper().replace(".", "-")


def read_universe(path):
    """Return the tickers of universe.txt in file order, duplicates dropped.

    '#' starts a comment; blank lines and [section] headers are skipped. The '## Group'
    lines that name a group are comments too, so they are skipped here just the same
    (read_universe_groups below is the one that reads them). Tickers are normalised here
    but not validated: main() reports odd ones under "failed".
    """
    tickers = []
    for raw in Path(path).read_text(encoding="utf-8").splitlines():
        line = raw.split("#", 1)[0].strip()
        if not line or (line.startswith("[") and line.endswith("]")):
            continue
        sym = normalise(line)
        if sym not in tickers:
            tickers.append(sym)
    return tickers


DEFAULT_GROUP = "Other stocks"


def read_universe_groups(path):
    """Return {ticker: group} for universe.txt, parsed exactly like read_universe().

    A line starting with '## ' names the group that every ticker after it belongs to, until
    the next '## ' line ('## ETFs', '## Added by the owner', ...). A ticker above the first
    '## ' line, or under a '##' line with no name after it, belongs to "Other stocks".
    The first occurrence of a ticker decides its group, as read_universe keeps the first.
    """
    groups = {}
    group = DEFAULT_GROUP
    for raw in Path(path).read_text(encoding="utf-8").splitlines():
        stripped = raw.strip()
        if stripped.startswith("##"):
            group = stripped[2:].strip() or DEFAULT_GROUP
            continue
        line = raw.split("#", 1)[0].strip()
        if not line or (line.startswith("[") and line.endswith("]")):
            continue
        sym = normalise(line)
        if sym not in groups:
            groups[sym] = group
    return groups


# ---------------------------------------------------------------- fetching from Yahoo

def fetch_chart(sym, range_="1y", attempts=ATTEMPTS, timeout=TIMEOUT):
    """Download Yahoo's daily chart for one ticker and return its "result" object.

    Up to `attempts` tries with growing waits in between. After an HTTP 429 (Yahoo asking us
    to slow down) the wait is longer. An HTTP 404 means Yahoo does not know the ticker, so
    that one is not retried. An answer that is not JSON (a block page) counts as a failure.
    """
    url = URL.format(sym=urllib.parse.quote(sym, safe=""), range=range_)
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    for attempt in range(attempts):
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                try:
                    data = json.load(resp)
                except json.JSONDecodeError:
                    raise YahooBlocked("Yahoo did not return data (blocked or unavailable)") from None
            break
        except urllib.error.HTTPError as e:
            if e.code == 404 or attempt == attempts - 1:
                raise
            time.sleep(RATE_LIMIT_WAIT if e.code == 429 else BACKOFF[attempt])
        except Exception:
            if attempt == attempts - 1:
                raise
            time.sleep(BACKOFF[attempt])
    chart = data.get("chart") or {}
    if not chart.get("result"):
        error = chart.get("error") or {}
        raise ValueError(error.get("description") or "Yahoo returned no data")
    return chart["result"][0]


def fetch_valuation(sym, timeout=VAL_TIMEOUT, now=None):
    """Yahoo's latest trailing P/E and PEG ratio for one stock, as its Statistics page shows them,
    in one try (docs/VALUATION.md).

    Returns parse_valuation()'s object. Raises on a network error, an HTTP error or an answer
    that is not the expected JSON; the caller then keeps the previous file's values.
    """
    now = time.time() if now is None else now
    url = VAL_URL.format(sym=urllib.parse.quote(sym, safe=""), start=int(now - VAL_DAYS * 86400),
                         end=int(now + 86400))
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        try:
            data = json.load(resp)
        except json.JSONDecodeError:
            raise YahooBlocked("Yahoo did not return data (blocked or unavailable)") from None
    results = (data.get("timeseries") or {}).get("result") if isinstance(data, dict) else None
    if not isinstance(results, list):
        raise ValueError("Yahoo returned no P/E or PEG data")
    cutoff = dt.datetime.fromtimestamp(now - VAL_DAYS * 86400, dt.timezone.utc).date().isoformat()
    return parse_valuation(results, cutoff)


def parse_valuation(results, cutoff):
    """{"pe": .., "peg": .., "date": ..} from the "result" list of Yahoo's timeseries answer.

    Each value is the newest point of its series dated on or after `cutoff` (an ISO date), rounded
    to 2 decimals, or None when Yahoo has no such point (a company with losses has no P/E; one
    without an analysts' growth estimate has no PEG). `date` is the newer of the two points'
    dates, None when neither exists. Points that are not a finite number with an ISO date are
    ignored.
    """
    out, dates = {"pe": None, "peg": None, "date": None}, []
    for yahoo_name, key in VAL_TYPES:
        best = None
        for result in results:
            meta = result.get("meta") if isinstance(result, dict) else None
            if not isinstance(meta, dict) or yahoo_name not in (meta.get("type") or []):
                continue
            for point in result.get(yahoo_name) or []:
                if not isinstance(point, dict):
                    continue
                day, raw = point.get("asOfDate"), (point.get("reportedValue") or {}).get("raw")
                if (isinstance(day, str) and re.fullmatch(r"\d{4}-\d\d-\d\d", day) and day >= cutoff
                        and is_num(raw) and (best is None or day > best[0])):
                    best = (day, raw)
        if best:
            out[key] = round(best[1], 2) + 0.0
            dates.append(best[0])
    out["date"] = max(dates) if dates else None
    return out


QUOTE_FILLS = []   # bars whose close was taken from the closing quote (see completed_bars)


def completed_bars(res):
    """Return (dates, closes, adjcloses, volumes) of completed daily bars, selected exactly as
    macd_scan.py does. The last two are Yahoo's dividend-adjusted close and the day's volume
    for the same bars, None where Yahoo sent none (the quote-filled last bar below usually
    has neither)."""
    if not res.get("timestamp"):
        raise ValueError("Yahoo returned no price bars")
    ts = res["timestamp"]
    closes = res["indicators"]["quote"][0]["close"]

    def aligned(values):
        # one value per timestamp, None where the series is missing or shorter
        values = values if isinstance(values, list) else []
        return [values[k] if k < len(values) else None for k in range(len(ts))]

    adjs = aligned(((res["indicators"].get("adjclose") or [{}])[0] or {}).get("adjclose"))
    vols = aligned(res["indicators"]["quote"][0].get("volume"))
    meta = res["meta"]
    # Drop today's bar while the session is still open; it is a partial candle.
    reg = meta.get("currentTradingPeriod", {}).get("regular", {})
    if reg and ts[-1] >= reg["start"] and time.time() < reg["end"]:
        ts, closes, adjs, vols = ts[:-1], closes[:-1], adjs[:-1], vols[:-1]
    # Yahoo's evening quirk: for an hour or two after the close, today's bar comes back with a
    # null close while the meta still carries the closing quote (regularMarketPrice, stamped at
    # the close). Take that quote so the nightly job is not a day behind. By the morning, when
    # macd_scan.py runs, the bar is settled and this never applies. The bar keeps whatever
    # adjusted close and volume Yahoo sent for it.
    quote, quote_time = meta.get("regularMarketPrice"), meta.get("regularMarketTime", 0)
    if (reg and closes and closes[-1] is None and ts[-1] >= reg["start"] and time.time() >= reg["end"]
            and reg["start"] <= quote_time and isinstance(quote, (int, float))):
        closes = closes[:-1] + [float(quote)]
        QUOTE_FILLS.append(ts[-1])
    offset = meta.get("gmtoffset", 0)
    bars = [(t, c, a, v) for t, c, a, v in zip(ts, closes, adjs, vols) if c is not None]
    dates = [dt.datetime.fromtimestamp(t + offset, dt.timezone.utc).date() for t, _, _, _ in bars]
    return dates, [c for _, c, _, _ in bars], [a for _, _, a, _ in bars], [v for _, _, _, v in bars]


def published_start(dates):
    """Index of the first bar of the published year: the bars dated later than the same
    calendar day one year before the last bar (29 Feb counts as 28 Feb). That is the window a
    one-year download from Yahoo returns, so everything computed on it is unchanged."""
    if not dates:
        return 0
    last = dates[-1]
    try:
        cutoff = last.replace(year=last.year - 1)
    except ValueError:  # 29 February
        cutoff = last.replace(year=last.year - 1, day=28)
    return next((k for k, d in enumerate(dates) if d > cutoff), len(dates))


# ---------------------------------------------------------------- the math (verbatim from macd_scan.py)

def ema(values, n):
    """EMA seeded with the simple average of the first n values."""
    out = [None] * len(values)
    out[n - 1] = sum(values[:n]) / n
    k = 2 / (n + 1)
    for i in range(n, len(values)):
        out[i] = values[i] * k + out[i - 1] * (1 - k)
    return out


def macd(closes):
    fast, slow = ema(closes, FAST), ema(closes, SLOW)
    line = [f - s for f, s in zip(fast[SLOW - 1:], slow[SLOW - 1:])]
    sig = ema(line, SIG)[SIG - 1:]
    line = line[SIG - 1:]
    hist = [m - s for m, s in zip(line, sig)]
    return line, sig, hist


def rsi(closes, n=14):
    """Wilder's RSI of the last bar."""
    gains = [max(b - a, 0) for a, b in zip(closes, closes[1:])]
    losses = [max(a - b, 0) for a, b in zip(closes, closes[1:])]
    avg_gain, avg_loss = sum(gains[:n]) / n, sum(losses[:n]) / n
    for g, l in zip(gains[n:], losses[n:]):
        avg_gain = (avg_gain * (n - 1) + g) / n
        avg_loss = (avg_loss * (n - 1) + l) / n
    return 100.0 if avg_loss == 0 else 100 - 100 / (1 + avg_gain / avg_loss)


def detect(m, h):
    """Return [(direction, stage, description)] that first appeared on the last bar."""
    out = []
    if h[-1] > 0 and h[-1] < h[-2] < h[-3] and h[-3] >= h[-4]:
        out.append(("PEAK", 1, "histogram shrinking 2 days after its high"))
    if h[-1] < 0 and h[-1] > h[-2] > h[-3] and h[-3] <= h[-4]:
        out.append(("VALLEY", 1, "histogram shrinking 2 days after its low"))
    if m[-2] > 0 and m[-1] < m[-2] and m[-2] >= m[-3]:
        out.append(("PEAK", 2, "MACD line turned down above zero"))
    if m[-2] < 0 and m[-1] > m[-2] and m[-2] <= m[-3]:
        out.append(("VALLEY", 2, "MACD line turned up below zero"))
    if h[-2] > 0 >= h[-1]:
        out.append(("PEAK", 3, "MACD crossed below signal line"))
    if h[-2] < 0 <= h[-1]:
        out.append(("VALLEY", 3, "MACD crossed above signal line"))
    return out


# ---------------------------------------------------------------- the same math for every day

def rsi_series(closes, n=14):
    """Wilder's RSI for every bar: None for the first n bars, then the same arithmetic as
    rsi() above step by step, so the last value is identical to rsi(closes)."""
    gains = [max(b - a, 0) for a, b in zip(closes, closes[1:])]
    losses = [max(a - b, 0) for a, b in zip(closes, closes[1:])]
    out = [None] * len(closes)
    avg_gain, avg_loss = sum(gains[:n]) / n, sum(losses[:n]) / n
    out[n] = 100.0 if avg_loss == 0 else 100 - 100 / (1 + avg_gain / avg_loss)
    for i, (g, l) in enumerate(zip(gains[n:], losses[n:]), start=n + 1):
        avg_gain = (avg_gain * (n - 1) + g) / n
        avg_loss = (avg_loss * (n - 1) + l) / n
        out[i] = 100.0 if avg_loss == 0 else 100 - 100 / (1 + avg_gain / avg_loss)
    return out


def events_by_day(dates, line, hist):
    """Run detect() as of every day, as if the scanner had run each morning.

    `line` and `hist` are the MACD line and histogram as macd() returns them (no padding).
    Returns {date: [event, ...]} with a key only for days that had at least one signal.
    """
    first = len(dates) - len(line)  # index in `dates` of the first MACD value
    out = {}
    for k in range(4, len(line) + 1):  # detect() looks back 4 bars
        found = detect(line[:k], hist[:k])
        if found:
            day = dates[first + k - 1].isoformat()
            out[day] = [{"dir": d, "stage": st, "detail": txt} for d, st, txt in found]
    return out


# ---------------------------------------------------------------- descriptive conditions (docs/COMBOS.md)
# These describe where a stock stands; they are not part of the signals. Each is computed over
# the whole download (two years) and then cut to the published year, so the first days of the
# year have values too.

def is_num(v):
    """True for a real, finite number (not None, not a bool, not NaN)."""
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)


def sma_series(closes, n=MA_BARS):
    """The mean close over the n bars ending at each bar; None until n bars exist."""
    return [None if k < n - 1 else sum(closes[k - n + 1:k + 1]) / n for k in range(len(closes))]


def momentum_series(adj, bars=MOM_BARS, skip=MOM_SKIP):
    """Past-year return skipping the latest month, in percent: adj[k-21] / adj[k-252] - 1.
    None when the history is too short or either adjusted close is missing or not positive."""
    out = [None] * len(adj)
    for k in range(bars, len(adj)):
        recent, past = adj[k - skip], adj[k - bars]
        if is_num(recent) and is_num(past) and recent > 0 and past > 0:
            out[k] = (recent / past - 1) * 100
    return out


def volume_ratio_series(volumes, n=VOL_BARS):
    """Each day's volume divided by the mean volume of the n bars before it (a missing volume
    counts as 0 in the mean). None when fewer than n bars come before, the mean is 0, or the
    day's own volume is missing."""
    out = [None] * len(volumes)
    for k in range(n, len(volumes)):
        mean = sum(v if is_num(v) else 0 for v in volumes[k - n:k]) / n
        if mean > 0 and is_num(volumes[k]):
            out[k] = volumes[k] / mean
    return out


def adjusted_series(adj, closes):
    """Yahoo's dividend- and split-adjusted closes, for returns that include dividends. The newest
    adjusted close always equals the close, so a missing last value (the quote-filled bar) is
    filled from it; any other gap stays None."""
    out = [v if is_num(v) and v > 0 else None for v in adj]
    if out and out[-1] is None:
        out[-1] = closes[-1]
    return out


def build_record(sym, res, fetched_at):
    """Turn one Yahoo result into the dictionary that becomes site/data/<SYM>.json.

    The download covers two years; the file covers the latest one (published_start). The
    signal numbers are computed on that year alone, exactly as from a one-year download; the
    three condition series use the whole download and are then cut to the same year.
    """
    all_dates, all_closes, all_adj, all_vols = completed_bars(res)
    start = published_start(all_dates)
    dates, closes = all_dates[start:], all_closes[start:]
    if len(closes) < MIN_BARS:
        raise ValueError(f"only {len(closes)} daily bars (need {MIN_BARS})")
    meta = res["meta"]
    line, sig, hist = macd(closes)
    pad = [None] * (len(closes) - len(line))  # the warm-up days have no MACD yet

    def rounded(values, places):
        return [None if v is None else round(v, places) for v in values]

    def rounded_cond(values, places):
        # the condition series; "+ 0.0" turns a rounded -0.0 into 0.0
        return [None if v is None else round(v, places) + 0.0 for v in values]

    return {
        "symbol": sym,
        "name": meta.get("shortName") or meta.get("longName") or sym,
        "currency": meta.get("currency"),
        "type": KINDS.get(meta.get("instrumentType"), "other"),   # stock, fund or other
        "exchange": meta.get("exchangeName"),
        "fetched": fetched_at,
        "stale": False,
        "dates": [d.isoformat() for d in dates],
        "close": rounded(closes, 4),
        # the same closes with dividends counted in; used for returns only, never for the signals
        "adj": rounded(adjusted_series(all_adj, all_closes)[start:], 4),
        "macd": rounded(pad + line, 4),
        "signal": rounded(pad + sig, 4),
        "hist": rounded(pad + hist, 4),
        "rsi": rounded(rsi_series(closes, RSI_N), 2),
        "events": events_by_day(dates, line, hist),
        "sma200": rounded_cond(sma_series(all_closes)[start:], 4),
        "mom": rounded_cond(momentum_series(all_adj)[start:], 2),
        "volx": rounded_cond(volume_ratio_series(all_vols)[start:], 2),
    }


# ---------------------------------------------------------------- files and bookkeeping

def now_utc():
    return dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def write_json(path, obj):
    """Write the whole file under a temporary name, then rename it into place, so a reader
    (or a crash) never sees a half-written file."""
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(obj, separators=(",", ":")), encoding="utf-8")
    os.replace(tmp, path)


def cached_summary(path):
    """(name, last_bar) of a ticker file left from an earlier run, or None if there is none."""
    if not path.is_file():
        return None
    data = json.loads(path.read_text(encoding="utf-8"))
    return data["name"], data["dates"][-1]


def previous_valuation(path, now=None):
    """The "val" object of the ticker file left from an earlier run, or None when there is no
    such file, it cannot be read, it has no usable values, or they are dated more than VAL_DAYS
    days ago, so that weeks of failed requests never leave a P/E older than that on the page
    (docs/VALUATION.md)."""
    try:
        val = json.loads(path.read_text(encoding="utf-8")).get("val")
    except Exception:
        return None
    if not isinstance(val, dict) or not (is_num(val.get("pe")) or is_num(val.get("peg"))):
        return None
    now = time.time() if now is None else now
    cutoff = dt.datetime.fromtimestamp(now - VAL_DAYS * 86400, dt.timezone.utc).date().isoformat()
    if not isinstance(val.get("date"), str) or val["date"] < cutoff:
        return None
    return {"pe": val["pe"] if is_num(val.get("pe")) else None,
            "peg": val["peg"] if is_num(val.get("peg")) else None,
            "date": val["date"] if isinstance(val.get("date"), str) else None}


def describe(e):
    """One plain line about why a ticker failed, for index.json and the log."""
    if isinstance(e, urllib.error.HTTPError):
        return str(e)  # e.g. "HTTP Error 404: Not Found"
    if isinstance(e, urllib.error.URLError):
        return f"could not reach Yahoo ({e.reason})"
    text = str(e).strip()
    if isinstance(e, ValueError) and text:
        return text  # our own messages, e.g. "only 12 daily bars (need 40)"
    return f"{e.__class__.__name__}: {text}" if text else e.__class__.__name__


def looks_like_outage(e):
    """True when an error says Yahoo itself is unreachable or blocking us (timeouts, refused
    connections, HTTP 403/429/5xx, block pages), as opposed to one ticker being odd (HTTP 404,
    too few bars, "no data for symbol")."""
    if isinstance(e, urllib.error.HTTPError):
        return e.code != 404
    # URLError and socket timeouts are both kinds of OSError.
    return isinstance(e, (OSError, YahooBlocked))


def most_common(values):
    """The value that appears most often; a tie goes to the latest one. None if empty."""
    counts = collections.Counter(values)
    return max(counts, key=lambda v: (counts[v], v)) if counts else None


# ---------------------------------------------------------------- screener.json (latest day, every ticker)

RECENT_BARS = 21      # the "Recent" strip on the Screener covers the last 21 trading days
CHANGE_BARS = {"chg_1m": 21, "chg_3m": 63}   # "1M change" = close vs 21 bars earlier, "3M" = 63


def direction(values):
    """"rising", "falling" or "flat": the last value against the one before it.
    "flat" also when there is no previous value to compare with (first day after warm-up)."""
    if len(values) < 2 or values[-1] is None or values[-2] is None:
        return "flat"
    if values[-1] > values[-2]:
        return "rising"
    if values[-1] < values[-2]:
        return "falling"
    return "flat"


def pairs(events):
    """[["VALLEY", 3], ...] from one day's event list: direction and stage, no detail text."""
    return [[e["dir"], e["stage"]] for e in events]


def conditions_at(record, i, mom_median=None):
    """Where the ticker stands at bar i, with the same rules as the page (docs/COMBOS.md).

    Uses the file's own (rounded) arrays. A file written before the condition series existed
    has no sma200 / mom / volx; such an array counts as all missing, and a condition whose
    inputs are missing is None ("unknown"), never True or False.
    """
    dates = record["dates"]

    def series(key):
        values = record.get(key)
        return values if isinstance(values, list) and len(values) == len(dates) else [None] * len(dates)

    close, rsi_vals = series("close"), series("rsi")
    sma, mom, volx = series("sma200"), series("mom"), series("volx")

    def lately(values, test):
        # True when the test holds on at least one of the last LATELY bars; None when any of
        # those bars has no value (or there are not that many bars yet)
        if i < LATELY - 1:
            return None
        window = values[i - LATELY + 1:i + 1]
        if not all(is_num(v) for v in window):
            return None
        return any(test(v) for v in window)

    above = close[i] > sma[i] if is_num(sma[i]) and is_num(close[i]) else None
    median = (mom_median or {}).get(dates[i])
    year = None
    if is_num(mom[i]) and is_num(median):
        year = "strong" if mom[i] > median else "weak" if mom[i] < median else "mid"
    return {
        "above200": above,
        "rsi_lo": lately(rsi_vals, lambda v: v < RSI_LO),
        "rsi_hi": lately(rsi_vals, lambda v: v > RSI_HI),
        "heavy": lately(volx, lambda v: v >= HEAVY_X),
        "year": year,
        "mom": mom[i] if is_num(mom[i]) else None,
        "volx": volx[i] if is_num(volx[i]) else None,
    }


def build_mom_median(out, tickers, groups):
    """{date: median past-year return} over the MEDIAN_GROUP (S&P 500) tickers, for index.json.

    Reads the files in `out` for every ticker of that group in `tickers` (fresh or stale) and
    takes, per date, the median of the `mom` values as written there (2 decimals). Only dates
    with at least MEDIAN_MIN values get a key. A file that cannot be read is simply not
    counted (the screener's log line names it).
    """
    by_day = collections.defaultdict(list)
    for sym in tickers:
        if groups.get(sym) != MEDIAN_GROUP:
            continue
        try:
            record = json.loads((Path(out) / f"{sym}.json").read_text(encoding="utf-8"))
        except Exception:
            continue
        dates, mom = record.get("dates"), record.get("mom")
        if not isinstance(dates, list) or not isinstance(mom, list) or len(mom) != len(dates):
            continue
        for day, value in zip(dates, mom):
            if is_num(value):
                by_day[day].append(value)
    return {day: round(statistics.median(values), 2) + 0.0
            for day, values in sorted(by_day.items()) if len(values) >= MEDIAN_MIN}


def screener_entry(record, group=DEFAULT_GROUP, stale=False, weak_pct=WEAK_PCT, mom_median=None):
    """The Screener's summary of one ticker file, as of the file's last bar (see SCREENER.md).

    `record` is the parsed <SYM>.json. Returns None when the last bar has no MACD value yet
    (a ticker still in its warm-up), so the caller leaves the ticker out. All numbers come
    from the file's already-rounded arrays; only the few derived ones are rounded here.
    `mom_median` is index.json's map of the S&P 500 median past-year return per date, for
    the "strong / weak past year" condition (docs/COMBOS.md).
    """
    dates, closes = record["dates"], record["close"]
    macd_line, sig, hist, rsi_vals = record["macd"], record["signal"], record["hist"], record["rsi"]
    if not dates or macd_line[-1] is None or hist[-1] is None:
        return None
    last_bar, close = dates[-1], closes[-1]
    m, h = macd_line[-1], hist[-1]
    pct_of_price = round(abs(m) / close * 100, 2)
    highest = max(c for c in closes if c is not None)

    # Returns count dividends (the adjusted closes); a file from before they existed uses the close.
    adj = record.get("adj")
    if not isinstance(adj, list) or len(adj) != len(dates):
        adj = closes

    def change(bars_back):
        # today against `bars_back` trading days earlier, dividends included, in percent.
        # "+ 0.0" turns a rounded -0.0 into 0.0 so the page never prints "-0.0%".
        if len(adj) <= bars_back or adj[-1] is None or adj[-1 - bars_back] in (None, 0):
            return None
        return round((adj[-1] / adj[-1 - bars_back] - 1) * 100, 1) + 0.0

    events = record.get("events") or {}
    val = record.get("val") if isinstance(record.get("val"), dict) else {}
    recent = {}
    for day in dates[-RECENT_BARS:]:
        if day in events:
            recent[day] = pairs(events[day])
    cross = None
    for back, day in enumerate(reversed(dates)):          # newest day first
        confirmed = [e for e in events.get(day, []) if e["stage"] == 3]
        if confirmed:
            cross = {"dir": confirmed[0]["dir"], "date": day, "days": back}
            break

    return {
        "name": record["name"],
        "group": group,
        "last_bar": last_bar,
        "stale": bool(stale),
        "close": close,
        "rsi": rsi_vals[-1],
        "macd": m, "signal": sig[-1], "hist": h,
        "pct_of_price": pct_of_price,
        # compared on the unrounded ratio, exactly as the scanner and the Dashboard do
        "weak": abs(m) / close * 100 < weak_pct,
        "pct_below_high": round((1 - close / highest) * 100, 1) + 0.0,
        "chg_1m": change(CHANGE_BARS["chg_1m"]),
        "chg_3m": change(CHANGE_BARS["chg_3m"]),
        "side": "above" if h >= 0 else "below",
        "trend": direction(hist),
        "macd_dir": direction(macd_line),
        "today": pairs(events.get(last_bar, [])),
        "recent": recent,
        "cross": cross,
        "cond": conditions_at(record, len(dates) - 1, mom_median),
        # Yahoo's latest P/E and PEG (docs/VALUATION.md); null for funds, indexes, stocks Yahoo
        # has none for, and files written before the values existed
        "pe": val.get("pe") if is_num(val.get("pe")) else None,
        "peg": val.get("peg") if is_num(val.get("peg")) else None,
        "val_date": val.get("date") if isinstance(val.get("date"), str) else None,
    }


def build_screener(out, tickers, groups, params, generated, last_bar, mom_median=None):
    """Build the screener.json object from the ticker files in `out`.

    `tickers` is index.json's tickers map (fresh and stale alike), `groups` is
    read_universe_groups()' {ticker: group}, `mom_median` is build_mom_median()'s map (empty
    when it could not be computed: then no ticker's past year is "strong" or "weak").
    Returns (screener, left_out): the object to write and how many tickers were skipped
    because their file could not be read or has no MACD value on its last bar. One bad file
    never stops the others.
    """
    entries, left_out = {}, 0
    for sym, info in tickers.items():
        try:
            record = json.loads((Path(out) / f"{sym}.json").read_text(encoding="utf-8"))
            entry = screener_entry(record, groups.get(sym, DEFAULT_GROUP),
                                   info.get("stale", False), params["weak_pct"], mom_median or {})
        except Exception as e:
            entry = None
            print(f"  {sym}: left out of the screener ({describe(e)})", flush=True)
        if entry is None:
            left_out += 1
        else:
            entries[sym] = entry
    # the groups that occur, in universe.txt order (a group only read_universe_groups never
    # saw, i.e. the default for tickers outside universe.txt, goes last)
    present = {entry["group"] for entry in entries.values()}
    ordered = []
    for group in list(groups.values()) + [DEFAULT_GROUP]:
        if group in present and group not in ordered:
            ordered.append(group)
    return {
        "generated": generated,
        "last_bar": last_bar,
        "params": params,
        "groups": ordered,
        "tickers": entries,
    }, left_out


# ---------------------------------------------------------------- profiles.json (docs/HELPER.md)

def raw(node, *path):
    """The number at node[path...]["raw"] (or the plain number there); None when missing."""
    for key in path:
        node = node.get(key) if isinstance(node, dict) else None
    if isinstance(node, dict):
        node = node.get("raw")
    return node if is_num(node) else None


def is_day(text):
    try:
        return isinstance(text, str) and len(text) == 10 and bool(dt.date.fromisoformat(text))
    except ValueError:
        return False


def fill_gaps(new, old, today):
    """Yahoo sometimes answers with a part left out. Keep the previous value of anything that came
    back empty, except an earnings date that has passed."""
    if isinstance(old, dict) and old.get("kind") == new["kind"]:
        for key, value in new.items():
            past = key == "earn" and not (old.get(key) and is_day(old[key].get("date")) and old[key]["date"] >= today)
            if value in (None, [], {}) and old.get(key) and not past:
                new[key] = old[key]
    return new


def percent(value, places=2):
    return None if value is None else round(value * 100, places) + 0.0


def parse_profile(result, kind, today):
    """The small profile object the page reads, from one quoteSummary result.

    stock: sector, industry, earn ({"date", "est"}: the next report on or after `today`).
    fund: category, fee, bonds (percent of the fund in bonds and cash), top (its largest
    holdings as [symbol, name, percent]) and sectors ({name: percent of its stocks}).
    """
    out = {"kind": kind, "asof": today}
    if kind == "stock":
        about = result.get("assetProfile") or {}
        earnings = (result.get("calendarEvents") or {}).get("earnings") or {}
        out["sector"], out["industry"] = about.get("sector") or None, about.get("industry") or None
        days = sorted(d["fmt"] for d in earnings.get("earningsDate") or []
                      if isinstance(d, dict) and is_day(d.get("fmt")) and d["fmt"] >= today)
        out["earn"] = {"date": days[0], "est": bool(earnings.get("isEarningsDateEstimate"))} if days else None
        return out
    fund, top = result.get("fundProfile") or {}, result.get("topHoldings") or {}
    out["category"] = fund.get("categoryName") or None
    out["fee"] = percent(raw(fund, "feesExpensesInvestment", "annualReportExpenseRatio"))
    parts = [raw(top, "bondPosition"), raw(top, "cashPosition")]
    out["bonds"] = percent(sum(p for p in parts if p is not None), 1) if any(p is not None for p in parts) else None
    out["top"] = [[h["symbol"], h.get("holdingName") or h["symbol"], percent(raw(h, "holdingPercent"))]
                  for h in top.get("holdings") or [] if isinstance(h, dict) and h.get("symbol")
                  and raw(h, "holdingPercent") is not None]
    out["sectors"] = {name: percent(raw(entry, name), 1) for entry in top.get("sectorWeightings") or []
                      if isinstance(entry, dict) for name in entry if raw(entry, name)}
    return out


def yahoo_session():
    """(opener, crumb): a cookie-keeping opener and the crumb Yahoo ties to that cookie."""
    opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
    opener.addheaders = [("User-Agent", BROWSER)]
    try:
        opener.open(COOKIE_URL, timeout=PROFILE_TIMEOUT).close()
    except urllib.error.HTTPError:
        pass   # this address answers 404 and still sets the cookie
    with opener.open(CRUMB_URL, timeout=PROFILE_TIMEOUT) as resp:
        crumb = resp.read().decode("utf-8", "replace").strip()
    if not crumb or len(crumb) > 40 or "<" in crumb or " " in crumb:
        raise YahooBlocked("Yahoo gave no crumb (blocked or unavailable)")
    return opener, crumb


def fetch_profile(sym, kind, session, today):
    opener, crumb = session
    url = PROFILE_URL.format(sym=urllib.parse.quote(sym, safe=""), modules=PROFILE_MODULES[kind],
                             crumb=urllib.parse.quote(crumb, safe=""))
    with opener.open(url, timeout=PROFILE_TIMEOUT) as resp:
        try:
            data = json.load(resp)
        except json.JSONDecodeError:
            raise YahooBlocked("Yahoo did not return data (blocked or unavailable)") from None
    results = (data.get("quoteSummary") or {}).get("result") if isinstance(data, dict) else None
    if not results:
        raise ValueError("Yahoo returned no profile")
    return parse_profile(results[0], kind, today)


def profile_due(profile, today):
    """True when a stored profile should be asked for again."""
    if not isinstance(profile, dict) or not is_day(profile.get("asof")):
        return True
    now = dt.date.fromisoformat(today)
    if (now - dt.date.fromisoformat(profile["asof"])).days >= PROFILE_DAYS:
        return True
    earn = profile.get("earn")
    if profile["asof"] == today or not earn:
        return False
    if not is_day(earn.get("date")):
        return True
    return (dt.date.fromisoformat(earn["date"]) - now).days <= 7   # near: dates get confirmed or moved


def update_profiles(out, tickers, sleep, fetch=True):
    """Refresh profiles.json for the stocks and funds in `tickers`; returns a one-line summary."""
    today = dt.datetime.now(dt.timezone.utc).date().isoformat()
    path = Path(out) / "profiles.json"
    try:
        old = json.loads(path.read_text(encoding="utf-8"))["tickers"]
    except Exception:
        old = {}
    oldest = (dt.date.fromisoformat(today) - dt.timedelta(days=PROFILE_MAX_DAYS)).isoformat()
    kept = {s: p for s, p in old.items() if isinstance(p, dict) and str(p.get("asof")) >= oldest}
    counts, trouble, started = collections.Counter(), 0, time.time()
    todo = []
    for sym in tickers:
        try:
            kind = json.loads((Path(out) / f"{sym}.json").read_text(encoding="utf-8")).get("type")
        except Exception:
            kind = None
        if kind in PROFILE_MODULES and profile_due(kept.get(sym), today):
            todo.append((sym, kind))
    todo.sort(key=lambda t: (kept.get(t[0]) or {}).get("asof") or "")   # never fetched first, then oldest
    session = None
    if fetch and todo:
        try:
            session = yahoo_session()
        except Exception as e:
            print(f"  profiles: no Yahoo session ({describe(e)}); keeping the previous ones", flush=True)
    for sym, kind in todo if session else []:
        if trouble >= PROFILE_TROUBLE_LIMIT or time.time() - started > PROFILE_BUDGET:
            counts["not asked"] += 1
            continue
        try:
            kept[sym] = fill_gaps(fetch_profile(sym, kind, session, today), kept.get(sym), today)
            counts["fetched"] += 1
            trouble = 0
        except Exception as e:
            counts["failed"] += 1
            if looks_like_outage(e):
                trouble += 1
            print(f"  {sym}: profile not fetched ({describe(e)})", flush=True)
        time.sleep(sleep)
    if kept:   # with nothing to show, no file: the page then says the details are not available
        write_json(path, {"generated": now_utc(), "tickers": kept})
    return (f"profiles: {len(kept)} on file, " +
            (", ".join(f"{k} {n}" for k, n in sorted(counts.items())) or "none fetched"))


# ---------------------------------------------------------------- main

def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--universe", default=HERE / "universe.txt",
                    help="ticker list, one per line (default: universe.txt next to this script)")
    ap.add_argument("--out", default=HERE / "site" / "data",
                    help="folder for the JSON files (default: site/data next to this script)")
    ap.add_argument("--only", help="comma-separated tickers to fetch instead of the universe (testing)")
    ap.add_argument("--limit", type=int, help="fetch only the first N tickers (testing)")
    ap.add_argument("--sleep", type=float, default=0.25, help="seconds to pause between tickers")
    ap.add_argument("--range", default="2y",
                    help="how much history to ask Yahoo for (default 2y: the files cover the latest "
                         "year, but the 200-day average and the past-year return need more than a "
                         "year of bars; with 1y those two are mostly empty)")
    ap.add_argument("--no-valuation", action="store_true",
                    help="do not ask Yahoo for P/E and PEG; each stock keeps the values its previous "
                         "file had (docs/VALUATION.md)")
    ap.add_argument("--no-profiles", action="store_true",
                    help="do not ask Yahoo for company and fund profiles; keep the previous ones "
                         "(docs/HELPER.md)")
    args = ap.parse_args(argv)
    started = time.time()

    if args.only:
        requested = []
        for raw in args.only.split(","):
            sym = normalise(raw)
            if sym and sym not in requested:
                requested.append(sym)
    else:
        if not Path(args.universe).is_file():
            print(f"Cannot find the ticker list {args.universe}")
            return 1
        requested = read_universe(args.universe)
    if args.limit is not None:
        requested = requested[:args.limit]
    if not requested:
        print("No tickers to fetch.")
        return 1

    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    tickers, failed = {}, {}
    fetched = stale = 0
    trouble = 0            # fetch failures in a row that look like Yahoo being down
    out_of_time = False    # set once TIME_BUDGET has passed; no fetching after that
    # P/E and PEG (docs/VALUATION.md): counted by outcome for one log line at the end
    val_counts = collections.Counter()
    val_state = {"trouble": 0, "off": bool(args.no_valuation)}

    def valuation(sym, res, path, hurry):
        """The "val" object for a freshly fetched stock: Yahoo's values, or the previous file's
        when they cannot be fetched tonight; None for a ticker that is not a stock."""
        if (res.get("meta") or {}).get("instrumentType") != "EQUITY":
            val_counts["not a stock"] += 1
            return None
        if val_state["off"] or hurry:
            kept = previous_valuation(path)
            val_counts["kept from the previous file" if kept else "not asked"] += 1
            return kept
        time.sleep(args.sleep)  # the same pause as between tickers, so Yahoo sees no burst
        try:
            val = fetch_valuation(sym)
        except Exception as e:
            kept = previous_valuation(path)
            val_counts["kept from the previous file" if kept else "failed"] += 1
            val_state["trouble"] += 1
            print(f"  {sym}: P/E and PEG not fetched ({describe(e)})"
                  f"{' -> keeping the previous values' if kept else ''}", flush=True)
            if val_state["trouble"] >= VAL_TROUBLE_LIMIT:
                val_state["off"] = True
                print(f"{VAL_TROUBLE_LIMIT} P/E and PEG requests in a row failed; not asking for "
                      "more tonight. The remaining stocks keep their previous values.", flush=True)
            return kept
        val_state["trouble"] = 0
        val_counts["fetched" if val["pe"] is not None or val["peg"] is not None else "none at Yahoo"] += 1
        return val

    for i, sym in enumerate(requested, 1):
        if not SYMBOL_RE.match(sym):
            failed[sym] = "bad symbol"
            print(f"  {sym}: bad symbol", flush=True)
        else:
            path = out / f"{sym}.json"
            if not out_of_time and time.time() - started > TIME_BUDGET:
                out_of_time = True
                print(f"Out of time after {TIME_BUDGET // 60} minutes. The remaining tickers keep "
                      "last night's file (marked stale) or are listed as failed.", flush=True)
            try:
                if out_of_time:
                    raise ValueError("not fetched: the run was out of time")
                hurry = trouble >= TROUBLE_LIMIT
                try:
                    res = fetch_chart(sym, args.range, attempts=1 if hurry else ATTEMPTS,
                                      timeout=HURRY_TIMEOUT if hurry else TIMEOUT)
                except Exception as e:
                    if looks_like_outage(e):
                        trouble += 1
                        if trouble == TROUBLE_LIMIT:
                            print(f"{trouble} fetches in a row failed; Yahoo looks down or blocking. "
                                  "Trying each remaining ticker once, with a short timeout.", flush=True)
                    raise
                trouble = 0
                record = build_record(sym, res, now_utc())
                record["val"] = valuation(sym, res, path, hurry)
                write_json(path, record)
                tickers[sym] = {"name": record["name"], "last_bar": record["dates"][-1], "stale": False}
                fetched += 1
            except Exception as e:
                reason = describe(e)
                try:
                    cached = cached_summary(path)
                except Exception as cache_error:
                    cached, reason = None, f"{reason}; kept file unreadable: {describe(cache_error)}"
                if cached:
                    name, last_bar = cached
                    tickers[sym] = {"name": name, "last_bar": last_bar, "stale": True, "error": reason}
                    stale += 1
                    print(f"  {sym}: {reason} -> keeping the file from {last_bar}", flush=True)
                else:
                    failed[sym] = reason
                    print(f"  {sym}: {reason}", flush=True)
            if i < len(requested):
                time.sleep(args.sleep)
        if i % PROGRESS_EVERY == 0:
            print(f"{i}/{len(requested)}  fetched {fetched}  stale {stale}  failed {len(failed)}"
                  f"  ({time.time() - started:.0f}s)", flush=True)

    if QUOTE_FILLS:
        print(f"{len(QUOTE_FILLS)} tickers: the latest close was taken from Yahoo's closing quote "
              f"because the daily bar was still empty", flush=True)
    if val_counts:
        print("P/E and PEG: " + ", ".join(f"{k} {n}" for k, n in sorted(val_counts.items())), flush=True)
    stocks = sum(n for k, n in val_counts.items() if k != "not a stock")
    if not args.no_valuation and stocks >= VAL_CHECK_MIN and not val_counts["fetched"]:
        # Not one stock got a value: Yahoo was blocking, or (an answer of HTTP 404 "No timeseries
        # type(s) specified" for every stock) the series names in VAL_TYPES were renamed.
        print("Warning: no stock got a P/E or PEG from Yahoo tonight; the lines above say why. "
              "If it happens every night, see docs/VALUATION.md.", flush=True)
    last_bar = most_common(t["last_bar"] for t in tickers.values())
    generated = now_utc()
    params = {"fast": FAST, "slow": SLOW, "signal": SIG, "rsi": RSI_N, "weak_pct": WEAK_PCT}

    def universe_groups():
        return read_universe_groups(args.universe) if Path(args.universe).is_file() else {}

    # mom_median: per date, the S&P 500 median of the past-year return, for the "strong / weak
    # past year" condition. Like screener.json it is extra, so a failure is logged and skipped.
    try:
        mom_median = build_mom_median(out, tickers, universe_groups())
        print(f"mom_median: {len(mom_median)} trading days", flush=True)
    except Exception as e:
        mom_median = {}
        print(f"mom_median was not computed: {describe(e)}", flush=True)

    # screener.json: the latest day for every ticker that has a file. If anything about it
    # goes wrong the run carries on, because index.json and the summary line matter more.
    try:
        groups = universe_groups()
        screener, left_out = build_screener(out, tickers, groups, params, generated, last_bar, mom_median)
        write_json(out / "screener.json", screener)
        print(f"screener: {len(screener['tickers'])} tickers, {left_out} left out", flush=True)
    except Exception as e:
        print(f"screener.json was not written: {describe(e)}", flush=True)

    try:
        print(update_profiles(out, tickers, args.sleep, fetch=not args.no_profiles and not out_of_time),
              flush=True)
    except Exception as e:
        print(f"profiles.json was not updated: {describe(e)}", flush=True)

    write_json(out / "index.json", {
        "generated": generated,
        "last_bar": last_bar,
        "count": len(tickers),
        "params": params,
        "tickers": tickers,
        "failed": failed,
        "mom_median": mom_median,
    })
    print(f"fetched {fetched}  stale {stale}  failed {len(failed)}  last_bar {last_bar}"
          f"  elapsed {time.time() - started:.0f}s", flush=True)

    if not args.only and len(tickers) * 2 < len(requested):
        print(f"Only {len(tickers)} of {len(requested)} tickers have a usable file. "
              "Something is wrong with the data source; see the lines above.")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
