"""Send the morning Discord message about the tickers on the owner's list.

The last step of the nightly job runs this after the site is published. It needs two secrets,
set on GitHub under Settings > Secrets and variables > Actions:

  DISCORD_WEBHOOK_URL   where to post
  MY_LIST               the link the site's "Copy link" button makes, or just tickers

This repository and its logs are public, so nothing printed here may contain a ticker from the
list, the message, or the webhook address. The message has no share counts or amounts: those stay in the viewer's
browser and this program never sees them.

It describes what happened. The rules are the ones on the Today tab (site/helper.js). No advice.

Try it on a PC without sending anything:  python notify.py --dry-run --list "AAPL MSFT"
"""
import argparse
import datetime as dt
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

DATA = os.path.join(os.path.dirname(os.path.abspath(__file__)), "site", "data")
SITE = "https://seanphs.github.io/macd-signals/"
SYM = re.compile(r"^[A-Z0-9^=.-]{1,12}$")
BIG_X, BIG_MIN, TYPICAL_DAYS, EARN_SOON, YEAR_MIN = 2.5, 1.5, 60, 7, 240  # same as helper.js
SHOW = 12  # most lines in one section


def parse_list(text):
    """Holdings and watch tickers from a copied link, or from plain tickers (all holdings)."""
    text = (text or "").strip()
    if "#" in text:
        q = urllib.parse.parse_qs(text.split("#", 1)[1])
        parts = [q.get("h", [""])[0], q.get("w", [""])[0]]
    else:
        parts = [text, ""]
    out = []
    for p in parts:
        syms = [s.upper().replace(".", "-") for s in re.split(r"[\s,;]+", p) if s]
        out.append([s for s in dict.fromkeys(syms) if SYM.match(s)])
    return out[0], [s for s in out[1] if s not in out[0]]


def load(name):
    try:
        with open(os.path.join(DATA, name + ".json"), encoding="utf-8") as fh:
            return json.load(fh)
    except (OSError, ValueError):
        return None


def num(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)


def change(a, i, j):
    return (a[j] / a[i] - 1) * 100 if 0 <= i < j and num(a[i]) and a[i] > 0 and num(a[j]) else None


def facts(sym, f):
    """What the last bar of one ticker's file says."""
    adj = f.get("adj") or []
    a = adj if len(adj) == len(f["dates"]) else f["close"]
    i = len(a) - 1
    past = [c for c in (change(a, k - 1, k) for k in range(max(1, i - TYPICAL_DAYS), i)) if c is not None]
    typical = statistics.stdev(past) if len(past) >= 20 else None
    day = change(a, i - 1, i)
    before = [c for c in f["close"][:i] if num(c)]
    close, mark = f["close"][i], None
    if i >= YEAR_MIN and num(close) and before and not (f.get("type") == "fund" and (typical or 0) <= 0.05):
        mark = "high" if close > max(before) else "low" if close < min(before) else None
    sig = [tuple(e) if isinstance(e, list) else (e.get("dir"), e.get("stage"))
           for e in (f.get("events") or {}).get(f["dates"][i], [])]
    return {"sym": sym, "date": f["dates"][i], "day": day, "month": change(a, i - 21, i), "mark": mark, "sig": sig,
            "big": day is not None and typical is not None and abs(day) >= BIG_MIN and abs(day) >= BIG_X * typical}


def nice(day):
    d = dt.date.fromisoformat(day)
    return f"{d:%A}, {d:%B} {d.day}"


def section(title, lines):
    if not lines:
        return []
    extra = len(lines) - SHOW
    return ["", f"**{title}**"] + lines[:SHOW] + ([f"and {extra} more on the dashboard"] if extra > 0 else [])


def build(holdings, watch, today, link=SITE):
    index, profiles = load("index"), (load("profiles") or {}).get("tickers", {})
    if not index:
        return None
    last = index["last_bar"]
    if last < previous_weekday(today).isoformat():
        return (f"**No new closing prices last night.** The markets may have been closed, or the download failed. "
                f"The dashboard still shows {nice(last)}.\n\n[Open the dashboard]({link})")
    rows, missing = {}, []
    for s in holdings + watch:
        f = load(s) if s in index["tickers"] else None
        r = facts(s, f) if f and f.get("dates") else None
        if r and r["date"] == last:
            rows[s] = r
        else:
            missing.append(s)
    own = [rows[s] for s in holdings if s in rows]
    tag = lambda s: "" if s in holdings else " (watch)"
    out = [f"**Your stocks at the close on {nice(last)}**"]
    spy = load("SPY")
    if spy:
        m = facts("SPY", spy)
        if m["date"] == last and m["day"] is not None:
            out.append(f"S&P 500 (SPY): {m['day']:+.1f}% on the day" + (f", {m['month']:+.1f}% over the past month." if m["month"] is not None else "."))
    moved = sorted((r for r in own if r["day"] is not None), key=lambda r: -r["day"])
    if moved:
        out.append(f"{sum(r['day'] > 0 for r in moved)} of your {len(moved)} holdings rose.")
        ups, downs = [r for r in moved[:3] if r["day"] > 0], [r for r in moved[::-1][:3] if r["day"] < 0]
        show = lambda rs: ", ".join(f"{r['sym']} {r['day']:+.1f}%" for r in rs)
        out += [f"Up most: {show(ups)}"] if ups else []
        out += [f"Down most: {show(downs)}"] if downs else []
    alls = list(rows.values())
    look = [f"{r['sym']}{tag(r['sym'])}: {'rose' if r['day'] > 0 else 'fell'} {abs(r['day']):.1f}%, far more than its usual day" for r in alls if r["big"]]
    soon = []
    for s in rows:
        e = (profiles.get(s) or {}).get("earn")
        n = (dt.date.fromisoformat(e["date"]) - today).days if e else -1
        if 0 <= n <= EARN_SOON:
            soon.append((n, f"{s}{tag(s)}: {'today' if n == 0 else 'tomorrow' if n == 1 else nice(e['date'])}{' (estimated)' if e.get('est') else ''}"))
    marks = [f"{r['sym']}: {r['mark']}est close in a year" for r in own if r["mark"]]
    macd = []
    for d, words in (("PEAK", "Peak"), ("VALLEY", "Valley")):
        hit = [r["sym"] for r in own if (d, 3) in r["sig"]]
        macd += [f"{words}: {', '.join(hit)}"] if hit else []
    out += section("Unusual moves", look) + section("Earnings in the next week", [t for _, t in sorted(soon)])
    out += section("One-year highs and lows", marks) + section("Confirmed MACD signals (no predictive edge in this site's tests)", macd)
    if not (look or soon or marks or macd):
        out += ["", "Nothing unusual on your list."]
    if missing:
        out += ["", f"No fresh price for: {', '.join(missing[:20])}"]
    tail = f"\n\n[Open the dashboard]({link})"
    return "\n".join(out)[:1990 - len(tail)] + tail


def previous_weekday(d):
    d -= dt.timedelta(days=1)
    while d.weekday() > 4:
        d -= dt.timedelta(days=1)
    return d


def post(url, text):
    body = json.dumps({"content": text, "flags": 4, "allowed_mentions": {"parse": []}}).encode()  # 4 = no link preview
    for attempt in range(3):
        try:
            req = urllib.request.Request(url, data=body, headers={"Content-Type": "application/json", "User-Agent": "dashboard-notify/1.0"})
            with urllib.request.urlopen(req, timeout=20):
                return None
        except urllib.error.HTTPError as e:
            why = f"Discord answered HTTP {e.code}"
            if e.code != 429 and e.code < 500:
                return why
        except Exception as e:  # the text of the error could contain the address, so only its kind is kept
            why = f"could not reach Discord ({type(e).__name__})"
        if attempt < 2:
            time.sleep(5 * (attempt + 1))
    return why


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true", help="print the message instead of sending it (PC only)")
    ap.add_argument("--list", help="tickers or a copied link, instead of the MY_LIST secret")
    ap.add_argument("--today", help="pretend today is this date (YYYY-MM-DD)")
    a = ap.parse_args()
    if a.dry_run and os.environ.get("GITHUB_ACTIONS"):
        sys.exit("--dry-run would print the list in a public log.")
    today = dt.date.fromisoformat(a.today) if a.today else dt.datetime.now(dt.timezone.utc).date()
    url = os.environ.get("DISCORD_WEBHOOK_URL", "").strip()
    if not url and not a.dry_run:
        print("::notice title=Discord message::Not set up (no DISCORD_WEBHOOK_URL secret), so nothing was sent.")
        return
    holdings, watch = parse_list(a.list or os.environ.get("MY_LIST"))
    if os.environ.get("PUBLISHED", "success") != "success":
        text = f"**The nightly update failed**, so the dashboard still has older prices.\n\n[Open the dashboard]({SITE})"
    elif not holdings and not watch:
        text = f"**The dashboard is updated.** To see your own stocks here, add the MY_LIST secret on GitHub.\n\n[Open the dashboard]({SITE})"
    else:
        try:
            text = build(holdings, watch, today)
        except Exception as e:
            print(f"::warning title=Discord message::Could not write the summary ({type(e).__name__}).")
            text = None
        text = text or f"**The dashboard is updated**, but the summary could not be written.\n\n[Open the dashboard]({SITE})"
    if a.dry_run:
        sys.stdout.reconfigure(encoding="utf-8")
        print(text)
        return
    problem = post(url, text)
    print(f"::warning title=Discord message::Not sent: {problem}." if problem else "Discord message sent.")


if __name__ == "__main__":
    main()
