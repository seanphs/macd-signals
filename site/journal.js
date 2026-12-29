/* The Journal tab: the viewer's own choices, compared with VOO since the day of each (docs/JOURNAL.md).
   Loaded before app.js, which calls Journal.start(api). Entries stay in localStorage "macd-journal".
   It measures what happened after a choice. It does not predict or recommend. */
'use strict';
(function (root) {

const isNum = v => typeof v === 'number' && isFinite(v);
const BENCH = 'VOO';
const MIN_BARS = 20;      // trading days before a choice counts in the totals
const FEW = 10;           // fewer counted choices than this gets a "too few" sentence
const CK_DAYS = 7;        // a saved checkpoint is renewed when it is this many days old
// key: [label, +1 when a rise against VOO favors the choice, words before the date]
const ACTS = {buy: ['Bought', 1], sell: ['Sold', -1], keep: ['Decided to keep', 1], pass: ['Decided not to buy', -1]};

function isoDay(s) { if (typeof s !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(s)) return false; const t = Date.parse(s + 'T00:00:00Z'); return !isNaN(t) && new Date(t).toISOString().slice(0, 10) === s; }
function cleanEntry(o, okSym) {
  if (!o || typeof o !== 'object' || typeof o.id !== 'string' || !/^[a-z0-9]{1,40}$/.test(o.id) || typeof o.sym !== 'string' || !okSym(o.sym) || !Object.prototype.hasOwnProperty.call(ACTS, o.act)) return null;
  const e = {id: o.id, sym: o.sym, act: o.act};
  if (isoDay(o.on)) e.on = o.on; else if (!o.draft) return null;
  if (o.draft) e.draft = true;
  if (isNum(o.shares) && o.shares > 0) e.shares = o.shares;
  if (typeof o.why === 'string' && o.why.trim()) e.why = o.why.trim().slice(0, 1000);
  if (isoDay(o.since)) e.since = o.since;
  if (isNum(o.at) && o.at > 0) e.at = o.at;
  const c = o.ck;
  if (c && isoDay(c.d) && isNum(c.s) && c.s > 0 && isNum(c.v) && c.v > 0 && isNum(c.n) && c.n >= 0) e.ck = {d: c.d, s: c.s, v: c.v, n: c.n};
  return e;
}
function clean(a, okSym) {
  const seen = new Set();
  return (Array.isArray(a) ? a : []).map(o => cleanEntry(o, okSym)).filter(e => e && !seen.has(e.id) && seen.add(e.id));
}
const adjOf = f => Array.isArray(f.adj) && f.adj.length === f.dates.length ? f.adj : f.close;
function at(f, day) { let k = -1; while (k + 1 < f.dates.length && f.dates[k + 1] <= day) k++; return k; }   // last bar on or before the day
// Growth of the stock and of VOO from the entry's day to the newest day both have.
// {s, v: growth factors, n: trading days, end, close} or {why: the reason there is no answer}
function measure(e, f, b) {
  if (!f) return {why: 'no price data on this site'};
  if (!b) return {why: 'VOO could not be loaded'};
  const fa = adjOf(f), ba = adjOf(b), end = [f.dates[f.dates.length - 1], b.dates[b.dates.length - 1]].sort()[0];
  if (e.on > end) return {why: 'waiting for the closing price'};
  const fe = at(f, end), be = at(b, end);
  const span = day => { const i = at(f, day), j = at(b, day); return i < 0 || j < 0 || !(fa[i] > 0) || !(ba[j] > 0) || !(fa[fe] > 0) || !(ba[be] > 0) ? null : {s: fa[fe] / fa[i], v: ba[be] / ba[j], n: be - j, i}; };
  const d = span(e.on);
  if (d) return {s: d.s, v: d.v, n: d.n, end, close: f.close[d.i]};
  // Older than the price files: carry on from the growth saved earlier.
  const c = e.ck && span(e.ck.d);
  if (c) return {s: e.ck.s * c.s, v: e.ck.v * c.v, n: e.ck.n + c.n, end};
  if (e.ck) return {s: e.ck.s, v: e.ck.v, n: e.ck.n, end: e.ck.d, old: true};
  return {why: 'older than the price history'};
}
// The result from the viewer's side: points, and dollars when the shares are known. For a sale or
// a pass it is VOO minus the stock, as if the money went into VOO that day.
function effect(e, m) {
  const side = ACTS[e.act][1], price = e.at || m.close;
  const money = (e.act === 'buy' || e.act === 'sell') && isNum(e.shares) && isNum(price) ? side * (m.s - m.v) * e.shares * price : null;
  return {stock: (m.s - 1) * 100, voo: (m.v - 1) * 100, pts: side * (m.s - m.v) * 100, money};
}
function median(a) { if (!a.length) return null; const x = a.slice().sort((p, q) => p - q), h = x.length >> 1; return x.length % 2 ? x[h] : (x[h - 1] + x[h]) / 2; }
// Shares that changed in the accounts just loaded -> drafts. Accounts seen for the first time say
// nothing about trades. An increase of 1% or less is taken as a reinvested dividend.
function draftsFrom(saved, fresh) {
  const sum = {}, out = [];
  Object.keys(fresh).filter(l => saved[l]).forEach(l => {
    [[saved[l], 0], [fresh[l], 1]].forEach(([a, k]) => Object.keys(a.pos).forEach(s => { (sum[s] = sum[s] || [0, 0, ''])[k] += a.pos[s].shares; }));
    Object.keys(sum).forEach(s => { if (saved[l].date > sum[s][2]) sum[s][2] = saved[l].date; });
  });
  Object.keys(sum).sort().forEach(sym => {
    const [a, b, since] = sum[sym], d = b - a;
    if (Math.abs(d) < 1e-6 || (d > 0 && a > 0 && d <= a * 0.01)) return;
    out.push({sym, act: d > 0 ? 'buy' : 'sell', shares: +Math.abs(d).toFixed(6), since});
  });
  return out;
}

// ---- page --------------------------------------------------------------------
let A = null, editing = null;
const $ = id => document.getElementById(id);
function read() { try { return clean(JSON.parse(A.lsGet('macd-journal') || 'null'), A.okSym); } catch (e) { return []; } }
function write(list) { A.lsSet('macd-journal', JSON.stringify(list)); A.changed(); }
let count = 0;
function newId() { return Date.now().toString(36) + (count++).toString(36) + Math.random().toString(36).slice(2, 6); }
function syms() { return [...new Set(read().map(e => e.sym).concat(BENCH))]; }
function result(e) { const m = measure(e, A.S.files[e.sym], A.S.files[BENCH]); return m.why ? {e, why: m.why} : Object.assign({e, m}, effect(e, m)); }
// Save each entry's starting price and its growth so far, so it can outlive the one-year files.
function checkpoint() {
  const list = read(); let changed = false;
  list.forEach(e => {
    if (e.draft) return;
    const m = measure(e, A.S.files[e.sym], A.S.files[BENCH]);
    if (m.why || m.old) return;
    if (!e.at && m.close > 0) { e.at = m.close; changed = true; }
    if (!e.ck || (Date.parse(m.end) - Date.parse(e.ck.d)) / 864e5 >= CK_DAYS) { e.ck = {d: m.end, s: m.s, v: m.v, n: m.n}; changed = true; }
  });
  if (changed) write(list);
}
const sgn = (v, d, u) => `<span class="${v > 0 ? 'up' : v < 0 ? 'down' : ''}">${v > 0 ? '+' : ''}${v.toFixed(d)}${u}</span>`;
const usd = v => `<span class="${v > 0 ? 'up' : v < 0 ? 'down' : ''}">${v < 0 ? '-' : v > 0 ? '+' : ''}$${Math.abs(v).toLocaleString('en-US', {maximumFractionDigits: 0})}</span>`;
function summaryHTML(rs) {
  const done = rs.filter(r => r.m && r.m.n >= MIN_BARS && r.e.sym !== BENCH);
  if (!done.length) return `<div class="notice"><p>Choices start to count here after ${MIN_BARS} trading days, about a month. Shorter than that is mostly noise.</p></div>`;
  const line = (label, xs) => {
    if (!xs.length) return '';
    const cash = xs.filter(r => isNum(r.money));
    return `<tr><td>${label}</td><td class="num">${xs.length}</td><td class="num">${xs.filter(r => r.pts > 0).length} of ${xs.length}</td><td class="num">${sgn(median(xs.map(r => r.pts)), 1, ' pts')}</td><td class="num">${cash.length ? usd(cash.reduce((t, r) => t + r.money, 0)) + (cash.length < xs.length ? ` <span class="sub">(${cash.length} with shares)</span>` : '') : '–'}</td></tr>`;
  };
  return `<div class="scroll"><table class="plain"><thead><tr><th>Choices at least a month old</th><th class="num">Count</th><th class="num">Did better than VOO</th><th class="num">Middle result</th><th class="num">Dollars vs VOO</th></tr></thead><tbody>
    ${Object.keys(ACTS).map(k => line(ACTS[k][0], done.filter(r => r.e.act === k))).join('')}${line('<b>All</b>', done)}</tbody></table></div>
    <p class="sub">${done.length < FEW ? `With only ${done.length} choice${done.length === 1 ? '' : 's'}, this cannot tell skill from luck. ` : 'Choices made around the same time tend to win or lose together, so even a good count can be luck. '}Dollars cover buys and sales with a share count.</p>`;
}
const shareText = n => `${+n.toFixed(4)} share${n === 1 ? '' : 's'}`;
function rowHTML(r) {
  const e = r.e, s = A.esc(e.sym), good = r.pts > 0, buyish = ACTS[e.act][1] > 0;
  const res = r.why ? `<div class="sub">Not measured: ${A.esc(r.why)}.</div>`
    : e.sym === BENCH ? '<div class="sub">This is VOO itself, so there is nothing to compare.</div>'
    : `<div>Since then: ${s} ${sgn(r.stock, 1, '%')}, VOO ${sgn(r.voo, 1, '%')}. <b>${Math.abs(r.pts) < 0.05 ? 'About the same as VOO' : buyish ? (good ? 'Ahead of VOO' : 'Behind VOO') : (good ? 'VOO did better, so this helped' : `${s} did better, so this cost you`)}</b> by ${Math.abs(r.pts).toFixed(1)} points${isNum(r.money) ? ` (${usd(r.money)})` : ''}.</div>
      <div class="sub">${r.m.n} trading days, through ${A.esc(r.m.end)}.${r.m.n < MIN_BARS ? ' Too early to count.' : ''}${r.m.old ? ' Newer prices no longer connect to this entry.' : ''}</div>`;
  return `<article class="ws" data-jr="${e.id}"><div class="ws-head"><b>${ACTS[e.act][0]}</b> ${A.known(e.sym) ? A.symlink(e.sym) : `<b>${s}</b>`}<span class="name">${A.esc(e.on)}${isNum(e.shares) ? `, ${shareText(e.shares)}` : ''}</span>
    <span class="ws-dec"><button data-jredit="${e.id}" aria-label="Edit ${s} ${A.esc(e.on)}">Edit</button> <button data-jrdel="${e.id}" aria-label="Delete ${s} ${A.esc(e.on)}">Delete</button></span></div>
    <div class="ws-flags">${res}</div>${e.why ? `<div class="jr-why">${A.esc(e.why)}</div>` : '<div class="sub">No reason written.</div>'}</article>`;
}
function render() {
  const all = read(), drafts = all.filter(e => e.draft), rs = all.filter(e => !e.draft).sort((a, b) => b.on.localeCompare(a.on) || b.id.localeCompare(a.id)).map(result);
  $('jr-on').max = A.todayISO();
  $('jr-drafts').innerHTML = drafts.length ? `<section><h2>Finish these <span class="note">found in your broker file; add the day and your reason, or discard</span></h2>${drafts.map(e =>
    `<div class="jr-draft"><span><b>${ACTS[e.act][0]}</b> ${A.esc(e.sym)}, ${shareText(e.shares)}${e.since ? ` <span class="sub">some time after ${A.esc(e.since)}</span>` : ''}</span><span><button data-jredit="${e.id}">Finish</button> <button data-jrdel="${e.id}">Discard</button></span></div>`).join('')}</section>` : '';
  const loading = !A.S.indexDone || syms().some(s => A.known(s) && !A.S.files[s] && !A.S.fileErrors[s]);
  $('jr-sum').innerHTML = rs.length && !loading ? summaryHTML(rs) : '';
  $('jr-list').innerHTML = loading && rs.length ? '<div class="empty">Loading prices…</div>' : rs.length ? rs.map(rowHTML).join('') : '<div class="empty">No entries yet. Write down your next choice, including the ones where you decide to do nothing.</div>';
}
function fillForm(e) {
  editing = e ? e.id : null;
  $('jr-act').value = e ? e.act : 'buy'; $('jr-sym').value = e ? e.sym : ''; $('jr-on').value = e ? e.on || '' : A.todayISO();
  $('jr-shares').value = e && e.shares ? String(e.shares) : ''; $('jr-why').value = e && e.why || '';
  $('jr-save').textContent = e ? 'Save entry' : 'Add entry'; $('jr-cancel').hidden = !e; $('jr-msg').textContent = '';
  if (e) { $('jr-form').scrollIntoView({block: 'nearest'}); $(e.on ? 'jr-why' : 'jr-on').focus(); }
}
async function save() {
  const sym = A.norm($('jr-sym').value), on = $('jr-on').value, act = $('jr-act').value, text = $('jr-shares').value.replace(/[,\s]/g, ''), shares = Number(text);
  const b = A.S.files[BENCH], list = read(), old = list.find(e => e.id === editing), moved = !old || old.sym !== sym || old.on !== on;
  const bad = !A.okSym(sym) ? 'Enter a ticker.' : !isoDay(on) ? 'Enter the day of the choice.' : on > A.todayISO() ? 'The day cannot be in the future.'
    : moved && b && on < b.dates[0] ? `Prices here start on ${b.dates[0]}, so an earlier choice cannot be measured.`
    : text && !(isNum(shares) && shares > 0) ? 'Shares must be a number above 0, or empty.' : '';
  $('jr-msg').textContent = bad;
  if (bad) return;
  const e = {id: old ? old.id : newId(), sym, on, act, shares: text ? shares : undefined, why: $('jr-why').value};
  if (!moved) { e.at = old.at; e.ck = old.ck; }
  write(list.filter(x => x.id !== e.id).concat(cleanEntry(e, A.okSym)));
  fillForm(null);
  render();
  if (A.known(sym)) await A.loadFiles([sym]);
  checkpoint(); render();
}
function start(api) {
  A = api;
  $('jr-act').innerHTML = Object.keys(ACTS).map(k => `<option value="${k}">${ACTS[k][0]}</option>`).join('');
  fillForm(null);
  $('jr-form').addEventListener('submit', ev => { ev.preventDefault(); save(); });
  $('jr-cancel').addEventListener('click', () => fillForm(null));
  $('view-journal').addEventListener('click', ev => {
    const ed = ev.target.closest('[data-jredit]'), del = ev.target.closest('[data-jrdel]');
    if (ed) { const e = read().find(x => x.id === ed.dataset.jredit); if (e) fillForm(e); }
    if (del) {
      const e = read().find(x => x.id === del.dataset.jrdel);
      if (e && (e.draft || root.confirm(`Delete this entry for ${e.sym}?`))) { write(read().filter(x => x.id !== e.id)); if (editing === e.id) fillForm(null); render(); }
    }
  });
  root.addEventListener('storage', e => { if (e.key === 'macd-journal') { A.changed(); render(); } });
}
// After a broker file: the trades it shows become drafts. Returns how many.
function addDrafts(saved, fresh) {
  const d = draftsFrom(saved, fresh).map(x => cleanEntry(Object.assign({id: newId(), draft: true}, x), A.okSym)).filter(Boolean);
  if (d.length) write(read().concat(d));
  return d.length;
}
// For the Backup box. An entry in the backup replaces the one with the same id; others stay.
function restore(a) {
  const got = clean(a, A.okSym), ids = new Set(got.map(e => e.id));
  if (got.length) write(read().filter(e => !ids.has(e.id)).concat(got));
  return got.length;
}
root.Journal = {start, render, syms, checkpoint, addDrafts, restore, backup: () => A ? read() : [], calc: {clean, measure, effect, draftsFrom, median}};
})(typeof window !== 'undefined' ? window : globalThis);
