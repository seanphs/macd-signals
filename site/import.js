/* Reads a positions file downloaded from a broker (docs/IMPORT.md).
   Loaded before app.js. Everything happens in the browser: the file is never sent anywhere, and
   account numbers and names in it are never kept. Only tickers, share counts and average cost are.
   Columns are found by their headings, because brokers move and rename them. */
'use strict';
(function (root) {

const SHARES = ['quantity', 'qty', 'shares'];
const AVG_COST = ['average cost basis', 'avg cost basis', 'average cost', 'avg cost', 'cost basis per share', 'cost per share', 'cost/share', 'price paid', 'unit cost'];
const TOTAL_COST = ['cost basis total', 'total cost basis', 'total cost', 'cost basis'];
// Brokers write class shares in their own way; the site uses a dash.
const ALIASES = {BRKB: 'BRK-B', BRKA: 'BRK-A', BFB: 'BF-B', BFA: 'BF-A'};

// CSV text -> rows of cells. Handles quotes, commas inside quotes, and any line ending.
function csv(text) {
  const rows = []; let row = [], cell = '', q = false;
  const s = String(text).replace(/^\uFEFF/, '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c !== '"') cell += c; else if (s[i + 1] === '"') { cell += '"'; i++; } else q = false; }
    else if (c === '"') q = true;
    else if (c === ',') { row.push(cell.trim()); cell = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && s[i + 1] === '\n') i++; row.push(cell.trim()); rows.push(row); row = []; cell = ''; }
    else cell += c;
  }
  if (cell || row.length) { row.push(cell.trim()); rows.push(row); }
  return rows;
}
// "$1,234.50" -> 1234.5, "(5)" -> -5; blank, "--" and "n/a" -> null.
function num(v) {
  let s = String(v == null ? '' : v).replace(/[$,\s]/g, '');
  const neg = /^\(.*\)$/.test(s); if (neg) s = s.slice(1, -1);
  return /^[-+]?(\d+\.?\d*|\.\d+)$/.test(s) ? (neg ? -1 : 1) * Number(s) : null;
}
// "Price Paid $" and "Qty #" -> "price paid" and "qty"
const heading = h => String(h).toLowerCase().replace(/[$#%*]/g, '').replace(/\s+/g, ' ').trim();
function find(heads, names) { for (const n of names) { const i = heads.indexOf(n); if (i >= 0) return i; } return -1; }

// The text of one file -> {broker, rows: [{sym, shares, cost}], skipped: [[what, why]], cols, error}
function parse(text) {
  const out = {broker: 'Broker', rows: [], skipped: [], cols: {}, error: null};
  if (/^PK/.test(text)) { out.error = 'This is an Excel file. Open it in Excel, save it as CSV, and choose that file.'; return out; }
  const all = csv(text);
  let at = -1, sy = -1, qt = -1, heads = [];
  for (let i = 0; i < all.length && at < 0; i++) {
    const h = all[i].map(heading), s = find(h, ['symbol', 'ticker']), n = find(h, SHARES);
    if (s >= 0 && n >= 0) { at = i; sy = s; qt = n; heads = h; }
  }
  if (at < 0) { out.error = 'No table with a Symbol column and a Quantity column was found. Download your positions (what you hold now), not your statements.'; return out; }
  if (find(heads, ['run date', 'transaction date', 'trade date', 'activity type', 'transaction type', 'action']) >= 0) {
    out.error = 'This looks like a list of past trades. Download your positions (what you hold now) instead.'; return out;
  }
  const avg = find(heads, AVG_COST), tot = find(heads, TOTAL_COST);
  out.broker = /e\s*\*?\s*trade/i.test(text) || heads.includes('price paid') ? 'E*TRADE' : /fidelity/i.test(text) || heads.includes('average cost basis') ? 'Fidelity' : 'Broker';
  out.cols = {shares: all[at][qt], cost: avg >= 0 ? all[at][avg] : tot >= 0 ? all[at][tot] + ' divided by shares' : null};
  const got = new Map();
  for (const r of all.slice(at + 1)) {
    const raw = r[sy] || '';
    if (!raw) continue;                                     // blank lines, pending activity, sub-rows
    const bare = raw.replace(/\*+$/, '').trim().toUpperCase();
    if (/^(cash|total|totals|account total|pending activity)$/i.test(bare)) continue;
    if (r.length <= qt) continue;                           // footer sentences
    const skip = why => out.skipped.push([raw.slice(0, 40), why]);
    if (/\*\*$/.test(raw) || /^[A-Z]{3}XX$/.test(bare)) { skip('cash or money market fund'); continue; }
    if (/^-/.test(bare) || /\d{6}[CP]\d/.test(bare) || /\b(CALL|PUT)\b/.test(bare)) { skip('option'); continue; }
    if (/^[0-9][0-9A-Z]{8}$/.test(bare)) { skip('bond, CD or plan fund without a ticker'); continue; }
    const sym = ALIASES[bare] || bare.replace(/[.\/ ]([A-Z])$/, '-$1');
    if (!/^[A-Z][A-Z0-9-]{0,11}$/.test(sym)) { skip('not a ticker'); continue; }
    const shares = num(r[qt]);
    if (shares === null) { skip('no share count'); continue; }
    if (shares <= 0) { skip(shares ? 'short position' : 'zero shares'); continue; }
    let cost = avg >= 0 ? num(r[avg]) : null;
    if (cost === null && tot >= 0) { const t = num(r[tot]); cost = t === null ? null : t / shares; }
    if (cost !== null && !(cost > 0)) cost = null;
    if (!got.has(sym)) got.set(sym, []);
    got.get(sym).push({shares, cost});
  }
  got.forEach((lots, sym) => out.rows.push(Object.assign({sym, times: lots.length}, merge(lots))));
  if (!out.rows.length) out.error = 'The table was found, but it has no stocks or funds with a share count.';
  return out;
}
// Several positions in one ticker -> total shares and the average cost over all of them. If any
// part has no cost the average would be wrong, so there is none.
function merge(lots) {
  const shares = lots.reduce((a, l) => a + l.shares, 0);
  const cost = lots.every(l => l.cost > 0) ? lots.reduce((a, l) => a + l.shares * l.cost, 0) / shares : null;
  return {shares: +shares.toFixed(6), cost: cost === null ? null : +cost.toFixed(6)};
}
// Saved accounts: {label: {date, pos: {SYM: {shares, cost}}}}. Anything invalid is dropped.
function clean(o, okSym) {
  const res = {};
  if (!o || typeof o !== 'object' || Array.isArray(o)) return res;
  Object.keys(o).slice(0, 20).forEach(label => {
    const a = o[label], pos = Object.create(null);
    if (label === '__proto__' || !a || typeof a !== 'object' || !a.pos || typeof a.pos !== 'object') return;
    Object.keys(a.pos).forEach(s => {
      const p = a.pos[s];
      if (okSym(s) && p && typeof p.shares === 'number' && isFinite(p.shares) && p.shares > 0) pos[s] = {shares: p.shares, cost: typeof p.cost === 'number' && isFinite(p.cost) && p.cost > 0 ? p.cost : null};
    });
    if (Object.keys(pos).length) res[label.slice(0, 40)] = {date: /^\d{4}-\d\d-\d\d$/.test(a.date) ? a.date : '', pos};
  });
  return res;
}
// What loading `fresh` accounts over the `saved` ones means for the list. Only tickers in the
// accounts being loaded (now, or last time) are touched; everything else is left alone.
function plan(saved, fresh, holdings, details) {
  const next = Object.assign({}, saved, fresh), touched = new Set(), changes = [];
  Object.keys(fresh).forEach(l => { Object.keys(fresh[l].pos).forEach(s => touched.add(s)); if (saved[l]) Object.keys(saved[l].pos).forEach(s => touched.add(s)); });
  [...touched].sort().forEach(sym => {
    const lots = Object.keys(next).filter(l => next[l].pos[sym]).map(l => next[l].pos[sym]);
    const old = details[sym] || {}, on = holdings.includes(sym);
    if (!lots.length) { if (on) changes.push({sym, kind: 'gone', from: old.shares}); return; }
    const m = merge(lots), cost = m.cost === null ? old.cost : m.cost;
    const same = (a, b) => a === b || (typeof a === 'number' && typeof b === 'number' && Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(b)));
    changes.push({sym, kind: !on ? 'new' : same(old.shares, m.shares) && same(old.cost, cost) ? 'same' : 'changed', from: old.shares, fromCost: old.cost, shares: m.shares, cost, accounts: lots.length});
  });
  return {accounts: next, changes, untouched: holdings.filter(s => !touched.has(s) && !Object.keys(next).some(l => next[l].pos[s]))};
}

root.Import = {parse, merge, clean, plan};
})(typeof window !== 'undefined' ? window : globalThis);
