/* Investment helper: the Today, Portfolio and Worksheet tabs (docs/HELPER.md).
   Loaded before app.js, which calls Helper.start(api) with the small functions these pages share.
   The calculations are separate from the drawing so they can be tested on their own.
   Everything describes what has happened or checks holdings against limits the viewer set.
   Nothing here predicts prices or recommends a trade. */
'use strict';
(function (root) {

const isNum = v => typeof v === 'number' && isFinite(v);
const MONTH = 21, QUARTER = 63, YEAR_MIN = 240;   // trading days; a "1-year" return needs at least YEAR_MIN bars
const SAME_MOVE = 0.90;        // the Portfolio tab lists pairs of holdings at or above this correlation
const CORR_MIN = 120;          // shared days a correlation needs
const EARN_SOON = 7, EARN_AHEAD = 45;   // days: "reports soon" on Today, and the Coming up list
const BIG_X = 2.5, BIG_MIN = 1.5;       // unusual day: this many times its typical day, and at least this percent
const TYPICAL_DAYS = 60;
const CROSS_DAYS = 20;         // a 200-day average crossing counts after this many days on the other side
const SECTOR_NAMES = {realestate: 'Real Estate', consumer_cyclical: 'Consumer Cyclical', basic_materials: 'Basic Materials',
  consumer_defensive: 'Consumer Defensive', technology: 'Technology', communication_services: 'Communication Services',
  financial_services: 'Financial Services', utilities: 'Utilities', industrials: 'Industrials', energy: 'Energy', healthcare: 'Healthcare'};
const SAME_COMPANY = {GOOG: 'GOOGL', 'BRK-A': 'BRK-B', FOX: 'FOXA', NWS: 'NWSA'};   // share classes of one company
const STAGES = {1: 'early', 2: 'turned', 3: 'confirmed'};
const DECISIONS = [['', 'Undecided'], ['keep', 'Keep'], ['review', 'Review'], ['trim', 'Trim'], ['sell', 'Sell']];
// The viewer's limits: key, starting value, smallest, largest, unit, label, explanation.
const RULES = [
  ['maxWeight', 10, 1, 100, '%', 'One stock is more than', 'of the portfolio. Funds are exempt because they already spread the money out. Needs share counts.'],
  ['minWeight', 1, 0.1, 50, '%', 'A holding is less than', 'of the portfolio, so it barely affects the result either way. Needs share counts.'],
  ['maxDrop', 40, 5, 95, '%', 'It is down more than', 'from its highest close in the past year.'],
  ['maxLag', 20, 1, 200, 'pts', 'It is behind SPY by more than', 'over the past year, dividends included.'],
  ['maxSame', 0.95, 0.5, 1, '', 'Its daily moves match another holding at', 'correlation or more (1 = identical), so the two do nearly the same job.'],
  ['maxFee', 0.5, 0.01, 5, '%', 'A fund charges more than', 'a year.'],
  ['noProfit', 1, 0, 1, 'yes', 'The company has no trailing P/E', 'at Yahoo, which usually means it lost money over the past year.'],
];

// ---- calculations ----------------------------------------------------------
// Closes with dividends counted in; a file from before they were recorded falls back to the close.
function adjOf(f) { return Array.isArray(f.adj) && f.adj.length === f.dates.length ? f.adj : f.close; }
function hasAdj(f) { return adjOf(f) !== f.close; }
function change(a, from, to) { return from >= 0 && isNum(a[from]) && a[from] > 0 && isNum(a[to]) ? (a[to] / a[from] - 1) * 100 : null; }
function back(f, i, n) { return change(adjOf(f), i - n, i); }        // return over the last n bars, dividends in
function yearReturn(f, i) { return i >= YEAR_MIN ? change(adjOf(f), 0, i) : null; }
function yearPrice(f, i) { return i >= YEAR_MIN ? change(f.close, 0, i) : null; }
function spanText(f, i) { return i >= YEAR_MIN ? 'in the past year' : `since ${f.dates[0]}`; }   // what "the file so far" covers
function moves(f, i) {   // Map date -> that day's fractional move, up to bar i
  const a = adjOf(f), m = new Map();
  for (let k = 1; k <= i; k++) if (isNum(a[k]) && isNum(a[k - 1]) && a[k - 1] > 0) m.set(f.dates[k], a[k] / a[k - 1] - 1);
  return m;
}
function stdev(x) {
  if (x.length < 2) return null;
  const m = x.reduce((s, v) => s + v, 0) / x.length;
  return Math.sqrt(x.reduce((s, v) => s + (v - m) * (v - m), 0) / (x.length - 1));
}
function correlation(ma, mb) {
  const x = [], y = [];
  ma.forEach((v, d) => { if (mb.has(d)) { x.push(v); y.push(mb.get(d)); } });
  if (x.length < CORR_MIN) return null;
  const mx = x.reduce((s, v) => s + v, 0) / x.length, my = y.reduce((s, v) => s + v, 0) / y.length;
  let xy = 0, xx = 0, yy = 0;
  for (let k = 0; k < x.length; k++) { const a = x[k] - mx, b = y[k] - my; xy += a * b; xx += a * a; yy += b * b; }
  return xx > 0 && yy > 0 ? xy / Math.sqrt(xx * yy) : null;
}
function swing(m) { const s = stdev([...m.values()]); return s === null || m.size < CORR_MIN ? null : s * Math.sqrt(252) * 100; }
function worstDrop(f, i) {   // the largest fall from an earlier high within the file, percent
  const a = adjOf(f); let high = 0, worst = 0;
  for (let k = 0; k <= i; k++) if (isNum(a[k])) { if (a[k] > high) high = a[k]; worst = Math.max(worst, (1 - a[k] / high) * 100); }
  return worst;
}
function typicalDay(f, i) {  // standard deviation of the daily moves before bar i, percent
  const a = adjOf(f), x = [];
  for (let k = Math.max(1, i - TYPICAL_DAYS); k < i; k++) { const c = change(a, k - 1, k); if (c !== null) x.push(c); }
  return x.length >= 20 ? stdev(x) : null;
}
// "up"/"down" when bar i closed across its 200-day average after CROSS_DAYS closes on the other side.
function maCross(f, i) {
  const s = f.sma200;
  if (!Array.isArray(s) || i < CROSS_DAYS || !isNum(s[i])) return null;
  const above = k => f.close[k] > s[k], now = above(i);
  for (let k = i - CROSS_DAYS; k < i; k++) if (!isNum(s[k]) || above(k) === now) return null;
  return now ? 'up' : 'down';
}
function daysBetween(a, b) { return Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000); }

// Pairs of holdings that move together, highest first. rows: [{sym, f, i}]
function pairs(rows) {
  const m = rows.map(r => moves(r.f, r.i)), out = [];
  out.short = rows.filter((r, k) => m[k].size < CORR_MIN).map(r => r.sym);   // too little history to compare
  for (let a = 0; a < rows.length; a++) for (let b = a + 1; b < rows.length; b++) {
    const c = correlation(m[a], m[b]);
    if (c !== null) out.push({a: rows[a].sym, b: rows[b].sym, c, days: Math.min(m[a].size, m[b].size)});
  }
  return out.sort((x, y) => y.c - x.c);   // sorts in place, so .short stays
}
// Percent weights. With share counts: by value, over the holdings that have them (US dollars only,
// because values in different currencies cannot be added). Without any: every holding equal.
function weights(rows) {
  const valued = rows.filter(r => r.pos && isNum(r.pos.value) && r.pos.value > 0 && r.pos.currency === 'USD');
  const w = {};
  if (valued.length) {
    const total = valued.reduce((s, r) => s + r.pos.value, 0);
    valued.forEach(r => { w[r.sym] = r.pos.value / total * 100; });
    const left = rows.filter(r => !(r.sym in w)).map(r => r.sym);
    return {real: true, full: !left.length, w, left};
  }
  rows.forEach(r => { w[r.sym] = 100 / rows.length; });
  return {real: false, full: false, w, left: []};
}
// Money in each company, held directly and inside funds. Funds list only their largest holdings,
// so the fund part is a minimum.
function lookThrough(w, profiles) {
  const out = {}, at = (s, name) => out[s] || (out[s] = {sym: s, name, direct: 0, via: 0, funds: []});
  Object.keys(w).forEach(sym => {
    const p = profiles[sym];
    if (p && p.kind === 'fund') (p.top || []).forEach(([s, name, pct]) => {
      const o = at(SAME_COMPANY[s] || s, name), add = w[sym] * pct / 100;
      o.via += add; if (!o.funds.includes(sym)) o.funds.push(sym);
    });
    else if (p && p.kind === 'stock') { const s = SAME_COMPANY[sym] || sym; at(s, '').direct += w[sym]; }
  });
  return Object.values(out).map(o => Object.assign(o, {total: o.direct + o.via})).sort((a, b) => b.total - a.total);
}
function sectorMix(w, profiles) {
  const out = {}, add = (k, v) => { out[k] = (out[k] || 0) + v; };
  Object.keys(w).forEach(sym => {
    const p = profiles[sym] || {}, parts = Object.entries(p.sectors || {}), sum = parts.reduce((s, [, v]) => s + v, 0);
    if (p.kind === 'stock' && p.sector) add(p.sector, w[sym]);
    else if (sum > 0) parts.forEach(([k, v]) => add(SECTOR_NAMES[k] || k, w[sym] * v / sum));
    // Yahoo counts the cash behind some stock funds' contracts as "bonds and cash", so that figure
    // is used only for a fund that reports no stock sectors at all.
    else if (p.kind === 'fund' && p.bonds >= 50) add('Bonds and cash', w[sym]);
    else add('Unknown', w[sym]);
  });
  return Object.entries(out).sort((a, b) => b[1] - a[1]);
}
// The average of a per-holding number over the holdings that have one: {value, covered (percent of weight)}.
function weighted(w, get) {
  let sum = 0, cov = 0;
  Object.keys(w).forEach(s => { const v = get(s); if (isNum(v)) { sum += w[s] * v; cov += w[s]; } });
  return {value: cov > 0 ? sum / cov : null, covered: cov};
}
// What today's shares returned if held all year: worked back to what they were worth a year ago.
// (Averaging returns with today's weights would favour whatever already went up.)
function sharesReturn(w, get) {
  let now = 0, then = 0;
  Object.keys(w).forEach(s => { const r = get(s); if (isNum(r) && r > -100) { now += w[s]; then += w[s] / (1 + r / 100); } });
  return {value: then > 0 ? (now / then - 1) * 100 : null, covered: now};
}
// Which of the viewer's limits a holding trips ({out: [[title, sentence]]}) and which ones that are
// switched on could not be checked for it ({unknown: [text]}), so a gap never reads as a pass.
function flags(r, ctx) {
  const R = active(ctx.rules), p = ctx.profiles[r.sym] || {}, out = [], unknown = [], one = v => v.toFixed(1);
  const wt = ctx.weights.full ? ctx.weights.w[r.sym] : null, fund = p.kind === 'fund' || r.f.type === 'fund', stock = p.kind === 'stock' || r.f.type === 'stock';
  if (isNum(wt)) {
    if (R.maxWeight != null && !fund && wt > R.maxWeight) out.push(['Large position', `${one(wt)}% of your portfolio in one stock; your limit is ${R.maxWeight}%`]);
    if (R.minWeight != null && wt < R.minWeight) out.push(['Tiny position', `${wt.toFixed(2)}% of your portfolio; your minimum is ${R.minWeight}%`]);
  }   // without every share count the size limits are off; the notice at the top of the page says so once
  if (R.maxDrop != null && r.pct > R.maxDrop) out.push([`Down ${r.pct.toFixed(0)}%`, `${one(r.pct)}% below its highest close ${spanText(r.f, r.i)}; your limit is ${R.maxDrop}%`]);
  const y = yearReturn(r.f, r.i), spy = ctx.spyAt(r.date);
  if (R.maxLag != null) {
    if (!isNum(y) || !isNum(spy)) unknown.push('comparison with SPY (needs a full year of data)');
    else if (!hasAdj(r.f)) unknown.push('comparison with SPY (dividends are missing from its data)');
    else if (spy - y > R.maxLag) out.push([`${(spy - y).toFixed(0)} pts behind SPY`, `Returned ${one(y)}% in the past year against ${one(spy)}% for SPY, dividends included; your limit is ${R.maxLag} points`]);
  }
  if (R.maxSame != null) {
    if (ctx.pairs.short.includes(r.sym)) unknown.push('overlap with other holdings (too little history)');
    const twins = ctx.pairs.filter(q => q.c >= R.maxSame && (q.a === r.sym || q.b === r.sym)).map(q => [q.a === r.sym ? q.b : q.a, q.c]);
    if (twins.length) out.push([`Moves almost exactly like ${twins.map(t => t[0]).join(', ')}`, `Daily moves ${spanText(r.f, r.i)}: ${twins.map(t => `${t[1].toFixed(2)} with ${t[0]}`).join(', ')} (1 = identical)`]);
  }
  if (R.maxFee != null && fund) {
    if (!isNum(p.fee)) unknown.push('fund fee (not available)');
    else if (p.fee > R.maxFee) out.push([`${p.fee}% fee`, `This fund charges ${p.fee}% a year; your limit is ${R.maxFee}%`]);
  }
  if (R.noProfit && !fund) {
    const v = r.f.val;
    if (!stock || !v || typeof v !== 'object') unknown.push('recent profit (not available)');
    else if (!isNum(v.pe)) out.push(['No recent profit', 'Yahoo has no trailing P/E for it, which usually means the company lost money over the past year']);
  }
  return {out, unknown, sized: isNum(wt) || (R.maxWeight == null && R.minWeight == null)};
}
// What happened to one ticker on its bar: [{level: 'look' or 'note', text, why}]
function happenings(r, ctx) {
  const f = r.f, i = r.i, out = [], add = (level, text, why) => out.push({sym: r.sym, level, text, why});
  const p = r.pos, prof = ctx.profiles[r.sym] || {}, m2 = v => v.toFixed(2);
  if (p && isNum(p.toStop) && p.toStop <= 3) add('look', p.toStop < 0 ? `Closed below your trailing stop (${m2(p.stopPrice)}).` : `${p.toStop.toFixed(1)}% above your trailing stop (${m2(p.stopPrice)}).`,
    `That is your ${p.trail}% below the highest close ${p.stopFrom ? 'since you bought' : `${spanText(f, i)}; ${p.date ? 'you bought before the data starts' : 'enter a purchase date to count only from then'}`}.`);
  if (p && isNum(p.toTarget) && p.toTarget <= 3) add('look', p.toTarget > 0 ? `${p.toTarget.toFixed(1)}% below your sell target (${m2(p.target)}).` : `Reached your sell target (${m2(p.target)}).`, 'You set this level.');
  const note = ctx.notes[r.sym];
  if (r.group === 'holdings' && note && note.by && note.by <= ctx.today) add('look', `Your review date was ${note.by}.`, 'You asked to look at this again.');
  const d = back(f, i, 1), typ = typicalDay(f, i);
  if (isNum(d) && isNum(typ) && Math.abs(d) >= BIG_MIN && Math.abs(d) >= BIG_X * typ) add('look', `${d > 0 ? 'Rose' : 'Fell'} ${Math.abs(d).toFixed(1)}% in one day.`, `Its typical day is about ${typ.toFixed(1)}%, so something probably happened. Check the news.`);
  if (prof.earn && ctx.latest) {
    const n = daysBetween(ctx.today, prof.earn.date);
    if (n >= 0 && n <= EARN_SOON) add('look', `Reports earnings ${n === 0 ? 'today' : n === 1 ? 'tomorrow' : `in ${n} days`} (${prof.earn.date}${prof.earn.est ? ', estimated' : ''}).`, 'Prices often jump either way on results.');
  }
  const x = maCross(f, i);
  if (x) add('note', `Closed ${x === 'up' ? 'above' : 'below'} its 200-day average for the first time in at least ${CROSS_DAYS} days.`, 'A common way to describe the long-term trend changing. It often reverses.');
  if (i >= YEAR_MIN) {
    const past = f.close.slice(0, i).filter(isNum);
    if (f.type !== 'fund' || typ > 0.05) {   // money-market style funds make "highs" every day
      if (r.close > Math.max(...past)) add('note', 'Highest close in a year.', 'Describes strength so far, not what comes next.');
      if (r.close < Math.min(...past)) add('note', 'Lowest close in a year.', 'Worth checking whether your reason for owning it still holds.');
    }
  }
  return out;
}

// ---- saved in this browser: notes, decisions and limits ---------------------
function isoDay(s) { return typeof s === 'string' && /^\d{4}-\d\d-\d\d$/.test(s) && !isNaN(Date.parse(s + 'T00:00:00Z')); }
function cleanNote(o) {
  const n = {};
  if (!o || typeof o !== 'object') return n;
  if (DECISIONS.some(d => d[0] && d[0] === o.d)) {
    n.d = o.d;
    if (isoDay(o.on)) n.on = o.on;
    if (isNum(o.at) && o.at > 0) n.at = o.at;
  }
  ['why', 'exit'].forEach(k => { if (typeof o[k] === 'string' && o[k].trim()) n[k] = o[k].trim().slice(0, 1000); });
  if (isoDay(o.by)) n.by = o.by;
  return n;
}
function cleanNotes(o, okSym) {
  const out = {};
  if (o && typeof o === 'object' && !Array.isArray(o)) Object.keys(o).forEach(s => { const n = cleanNote(o[s]); if (okSym(s) && Object.keys(n).length) out[s] = n; });
  return out;
}
// off: the limits the viewer switched off; their numbers are kept for when they switch them on again.
function defaultRules() { const r = {off: []}; RULES.forEach(([k, v]) => { r[k] = v; }); return r; }
function active(R) { const r = {}; RULES.forEach(([k]) => { r[k] = R.off.includes(k) ? null : R[k]; }); return r; }
function cleanRules(o, base) {   // anything missing or invalid keeps the value in base (or the starting one)
  const r = Object.assign(defaultRules(), base), good = o && typeof o === 'object' && !Array.isArray(o);
  r.off = r.off.slice();
  if (!good) return r;
  RULES.forEach(([k, , lo, hi]) => { if (isNum(o[k]) && o[k] >= lo && o[k] <= hi) r[k] = o[k]; });
  if (Array.isArray(o.off)) r.off = RULES.map(x => x[0]).filter(k => o.off.includes(k));
  return r;
}

// ---- pages -------------------------------------------------------------------
let A = null;                                    // app.js's shared functions (see Helper.start)
const H = {profiles: {}, profilesError: false, notes: {}, rules: defaultRules(), filter: 'all', cache: null};
const $ = id => document.getElementById(id);
const pct = (v, d) => isNum(v) ? `<span class="${v > 0 ? 'up' : v < 0 ? 'down' : ''}">${v > 0 ? '+' : ''}${v.toFixed(d === undefined ? 1 : d)}%</span>` : '–';
const plain = (v, d) => isNum(v) ? v.toFixed(d === undefined ? 1 : d) + '%' : '–';

function saveNotes() { A.lsSet('macd-notes', JSON.stringify(H.notes)); }
function saveRules() { A.lsSet('macd-rules', JSON.stringify(H.rules)); }
// Another tab may have saved since this one loaded, so read again before every change.
function reread() { H.notes = cleanNotes(parse('macd-notes'), A.okSym); H.rules = cleanRules(parse('macd-rules')); }
function parse(k) { try { return JSON.parse(A.lsGet(k) || 'null'); } catch (e) { return null; } }
// Everything the three pages need for the selected day, worked out once per day, list or details change.
function context() {
  const S = A.S, key = [S.day, S.lists.h.join(), S.lists.w.join(), JSON.stringify(S.holdDetails), Object.keys(S.files).length, Object.keys(H.profiles).length].join('|');
  if (!H.cache || H.cache.key !== key) {
    const rows = A.loadedListed().map(s => A.row(s, S.day)).filter(Boolean);
    const hold = rows.filter(r => r.group === 'holdings'), watch = rows.filter(r => r.group !== 'holdings');
    hold.forEach(r => { r.pos = A.position(r, S.day); });
    const spy = S.files.SPY ? A.row('SPY', S.day) : null;
    const spyAt = d => { const r = S.files.SPY ? A.row('SPY', d) : null; return r ? yearReturn(r.f, r.i) : null; };   // SPY's year up to the holding's own last day
    H.cache = {key, hold, watch, spy, spyAt, spyYear: spyAt(S.day), pairs: pairs(hold), weights: weights(hold)};
  }
  return Object.assign({}, H.cache, {rules: H.rules, notes: H.notes, profiles: H.profiles, today: A.todayISO(), latest: S.index && S.day === S.index.last_bar});
}
function weightNote(W) {
  if (!W.real) return '<div class="notice"><p><b>Every holding is counted equally</b> because no share counts are entered. The percentages below show the shape of your list, not where your money is.</p><p><button data-goto="list">Enter share counts</button></p></div>';
  return W.left.length ? `<div class="notice"><p><b>Percentages cover only the ${Object.keys(W.w).length} holdings with a share count.</b> Left out (no share count, or not in US dollars): ${A.esc(W.left.join(', '))}.</p></div>` : '';
}
function happeningHTML(list) {
  const by = new Map();
  list.forEach(h => { if (!by.has(h.sym)) by.set(h.sym, []); by.get(h.sym).push(h); });
  return `<div class="feed">${[...by].map(([sym, hs]) => {
    const r = hs[0].r, d = back(r.f, r.i, 1);
    return `<div class="feed-row"><div class="feed-sym">${A.symlink(sym)}${r.group === 'holdings' ? '' : ' <span class="sub">(watch)</span>'}${A.staleBadge(r)}<div class="sub">${A.fmtClose(r.close)} ${pct(d)}</div></div>
      <div>${hs.map(h => `<p>${A.esc(h.text)} <span class="sub">${A.esc(h.why)}</span></p>`).join('')}</div></div>`;
  }).join('')}</div>`;
}
function renderToday() {
  const S = A.S, C = context(), all = [];
  C.hold.concat(C.watch).forEach(r => happenings(r, C).forEach(h => all.push(Object.assign(h, {r}))));
  const look = all.filter(h => h.level === 'look'), note = all.filter(h => h.level === 'note');
  const up = C.hold.filter(r => back(r.f, r.i, 1) > 0).length;
  let market = '';
  if (C.spy) {
    const s = C.spy, d = back(s.f, s.i, 1), ab = s.cond.above200;
    market = `The S&amp;P 500 (SPY) ${d >= 0 ? 'rose' : 'fell'} ${Math.abs(d).toFixed(1)}% on the day and is ${pct(back(s.f, s.i, MONTH))} over the past month. It is ${plain(s.pct)} below its highest close ${spanText(s.f, s.i)}${ab === null ? '' : ` and ${ab ? 'above' : 'below'} its 200-day average`}.`;
  }
  const looked = new Set(look.map(h => h.sym)).size;
  $('today-head').innerHTML = `<p class="lead">${looked ? `${looked} ticker${looked === 1 ? '' : 's'} worth a look.` : 'Nothing unusual on your list.'}</p>
    <p>${market}${C.hold.length ? ` ${up} of your ${C.hold.length} holdings rose.` : ''}</p>`;
  const ps = A.portfolioStats(C.hold);
  $('today-stats').innerHTML = ps; $('today-stats').hidden = !ps;
  $('today-look').innerHTML = look.length ? happeningHTML(look) : `<div class="empty">No unusual moves, reached levels or due reviews${C.latest && !H.profilesError ? ', and no known earnings in the next week' : '. Earnings were not checked' + (C.latest ? ' because the dates are not available' : ' for a past day')}.</div>`;
  $('today-note').innerHTML = note.length ? happeningHTML(note) : '<div class="empty">Nothing else to report on this day.</div>';
  const soon = C.hold.concat(C.watch).map(r => ({r, e: (H.profiles[r.sym] || {}).earn})).filter(x => x.e && x.e.date >= C.today && daysBetween(C.today, x.e.date) <= EARN_AHEAD)
    .sort((a, b) => a.e.date.localeCompare(b.e.date) || a.r.sym.localeCompare(b.r.sym));
  const days = new Map(); soon.forEach(x => { if (!days.has(x.e.date)) days.set(x.e.date, []); days.get(x.e.date).push(x); });
  $('today-next').innerHTML = H.profilesError ? '<div class="empty">Earnings dates are not available yet; they come with the next nightly run.</div>'
    : days.size ? `<div class="scroll"><table class="plain"><thead><tr><th>Date</th><th>Reporting earnings</th></tr></thead><tbody>${[...days].map(([d, xs]) =>
      `<tr><td>${A.esc(d)} <span class="sub">in ${daysBetween(C.today, d)} days</span></td><td class="wrapcell">${xs.map(x => A.symlink(x.r.sym) + (x.r.group === 'holdings' ? '' : ' <span class="sub">(watch)</span>') + (x.e.est ? '' : ' <span class="sub">confirmed</span>')).join(', ')}</td></tr>`).join('')}</tbody></table></div>`
    : `<div class="empty">No known dates in the next ${EARN_AHEAD} days.</div>`;
  const undated = H.profilesError ? [] : C.hold.filter(r => r.f.type === 'stock' && !((H.profiles[r.sym] || {}).earn && H.profiles[r.sym].earn.date >= C.today)).map(r => r.sym);
  if (undated.length) $('today-next').insertAdjacentHTML('beforeend', `<p class="sub">No earnings date known for: ${A.esc(undated.join(', '))}.</p>`);
  const sig = dir => C.hold.filter(r => r.sigs.some(s => s.dir === dir)).map(r => `${A.symlink(r.sym)} <span class="sub">(${STAGES[Math.max(...r.sigs.filter(s => s.dir === dir).map(s => s.stage))]})</span>`).join(', ') || 'none';
  $('today-macd').innerHTML = `Peak signals: ${sig('PEAK')}. Valley signals: ${sig('VALLEY')}. <span class="sub">The site's ten-year test covered confirmed signals on S&amp;P 500 stocks and found no useful edge. Early signals and funds were not tested. Results are on the Info tab.</span>`;
}

function bars(items, max) {
  return `<div class="hbars">${items.map(([label, v, extra]) => `<div class="hbar"><span class="hl-label">${label}</span><span class="hl-track"><i style="width:${Math.min(100, v / max * 100).toFixed(1)}%"></i></span><span class="hl-val">${v.toFixed(1)}%${extra || ''}</span></div>`).join('')}</div>`;
}
function renderPortfolio() {
  const C = context(), W = C.weights, P = H.profiles, by = {};
  if (!C.hold.length) { $('port-body').innerHTML = '<div class="empty">No holdings with data. Add some on the My list tab.</div>'; return; }
  C.hold.forEach(r => { by[r.sym] = r; });
  const y = (W.real ? sharesReturn : weighted)(W.w, s => yearReturn(by[s].f, by[s].i)), noYear = C.spyYear === null, fee = weighted(W.w, s => (P[s] || {}).kind === 'fund' ? P[s].fee : (P[s] || {}).kind === 'stock' ? 0 : null);
  const sorted = Object.entries(W.w).sort((a, b) => b[1] - a[1]), top5 = sorted.slice(0, 5).reduce((s, x) => s + x[1], 0);
  const look = lookThrough(W.w, P), same = C.pairs.filter(q => q.c >= SAME_MOVE), mix = sectorMix(W.w, P);
  const stat = (l, v, s) => `<div class="stat"><div class="label">${l}</div><div class="value money">${v}</div><div class="sub">${s}</div></div>`;
  const stats = [
    stat('Holdings', C.hold.length, `${C.hold.filter(r => (P[r.sym] || {}).kind === 'fund').length} funds, ${C.hold.filter(r => (P[r.sym] || {}).kind === 'stock').length} stocks`),
    W.real ? stat('Largest holding', `${A.esc(sorted[0][0])} ${plain(sorted[0][1])}`, `your five largest are ${plain(top5)}`) : '',
    noYear ? '' : stat(W.real ? 'These shares, held all year' : 'Average 1-year return', pct(y.value), `SPY ${pct(C.spyYear)}, dividends included${y.covered < 99.5 ? `; covers ${y.covered.toFixed(0)}% of the ${W.real ? 'value' : 'list'}` : ''}. ${W.real ? 'Not your actual result: it ignores when you bought.' : 'Not your result: every holding counts the same.'}`),
    stat('Fund fees', isNum(fee.value) ? plain(fee.value, 2) : '–', 'a year, averaged over everything including stocks'),
  ].join('');
  const pairRows = same.map(q => {
    const cell = s => `<td><b>${A.symlink(s)}</b></td><td class="num">${pct(yearReturn(by[s].f, by[s].i))}</td><td class="num">${isNum((P[s] || {}).fee) ? plain(P[s].fee, 2) : '–'}</td>`;
    return `<tr>${cell(q.a)}${cell(q.b)}<td class="num">${q.c.toFixed(2)}</td></tr>`;
  }).join('');
  const multiAll = look.filter(o => o.funds.length && (o.direct > 0 || o.funds.length > 1)), multi = multiAll.slice(0, 12);
  const lookRows = multi.map(o => `<tr><td><b>${A.known(o.sym) ? A.symlink(o.sym) : A.esc(o.name || o.sym)}</b></td><td class="num">${o.direct ? plain(o.direct) : '–'}</td><td class="num">${plain(o.via)}</td><td class="num"><b>${plain(o.total)}</b></td><td class="wrapcell">${A.esc(o.funds.join(', '))}</td></tr>`).join('');
  const holdRows = C.hold.slice().sort((a, b) => (W.w[b.sym] || 0) - (W.w[a.sym] || 0) || a.sym.localeCompare(b.sym)).map(r => {
    const yr = yearReturn(r.f, r.i), yp = yearPrice(r.f, r.i), adj = hasAdj(r.f), spy = C.spyAt(r.date), vs = adj && isNum(yr) && isNum(spy) ? yr - spy : null;
    return `<tr><td><b>${A.symlink(r.sym)}</b>${A.staleBadge(r)}${adj ? '' : ' <span class="badge stale" title="Dividends are missing from its data">price only</span>'}</td>${W.real ? `<td class="num">${plain(W.w[r.sym])}</td>` : ''}<td class="num">${pct(back(r.f, r.i, MONTH))}</td><td class="num">${pct(back(r.f, r.i, QUARTER))}</td><td class="num">${pct(yr)}</td>
      <td class="num">${adj && isNum(yr) ? (yr - yp).toFixed(1) + ' pts' : '–'}</td><td class="num">${isNum(vs) ? `<span class="${vs > 0 ? 'up' : 'down'}">${vs > 0 ? '+' : ''}${vs.toFixed(1)} pts</span>` : '–'}</td><td class="num">${plain(swing(moves(r.f, r.i)), 0)}</td><td class="num">${plain(worstDrop(r.f, r.i), 0)}</td></tr>`;
  }).join('');
  const spySwing = C.spy ? swing(moves(C.spy.f, C.spy.i)) : null;
  const noProfiles = '<div class="empty">Company and fund details are not available yet; they come with the next nightly run.</div>';
  $('port-body').innerHTML = `${weightNote(W)}${noYear ? '<div class="notice"><p>One-year figures are available only for about the last ten trading days, because the site keeps one year of prices. Pick the latest day to see them.</p></div>' : ''}<div class="stats">${stats}</div>
  <section><h2>Holdings that rise and fall together <span class="note">pairs whose daily moves matched at ${SAME_MOVE.toFixed(2)} or more (1 = identical)</span></h2>
    ${same.length ? `<div class="scroll"><table class="plain"><thead><tr><th>Holding</th><th class="num">1 year</th><th class="num">Fee</th><th>Holding</th><th class="num">1 year</th><th class="num">Fee</th><th class="num">Match</th></tr></thead><tbody>${pairRows}</tbody></table></div><p class="sub">Match is the correlation of their daily moves. Owning both adds less variety than it seems, but the two can still differ in return, risk, fee and income.</p>` : C.pairs.length ? '<div class="empty">No pair moves that closely together.</div>' : ''}
    ${C.pairs.short.length ? `<p class="sub">Not compared, because they have under ${CORR_MIN} trading days of history on this day: ${C.pairs.short.length === C.hold.length ? 'all holdings' : A.esc(C.pairs.short.join(', '))}.</p>` : ''}</section>
  <section><h2>Companies you own more than once <span class="note">directly and inside your funds, as a share of the ${W.real ? 'portfolio' : 'list, each holding counted equally'}</span></h2>
    ${!Object.keys(P).length ? noProfiles : multi.length ? `<div class="scroll"><table class="plain"><thead><tr><th>Company</th><th class="num">Direct</th><th class="num">Through funds</th><th class="num">Total</th><th>Funds that hold it</th></tr></thead><tbody>${lookRows}</tbody></table></div><p class="sub">${multiAll.length > multi.length ? `Showing the ${multi.length} largest of ${multiAll.length}. ` : ''}The fund part is a minimum, because Yahoo lists only each fund's ten largest holdings. A company missing here may still be inside a fund.</p>` : '<div class="empty">No company shows up more than once.</div>'}</section>
  <section><h2>Sector mix <span class="note">stocks and funds together, as a share of the ${W.real ? 'portfolio' : 'list, each holding counted equally'}</span></h2>
    ${Object.keys(P).length ? bars(mix.map(([k, v]) => [A.esc(k), v]), Math.max(mix[0][1], 1)) : noProfiles}</section>
  <section><h2>Returns with dividends <span class="note">${noYear ? '' : `compared with ${pct(C.spyYear)} for SPY over the past year`}</span></h2>
    <div class="scroll"><table class="plain"><thead><tr><th>Holding</th>${W.real ? '<th class="num">Weight</th>' : ''}<th class="num">1 month</th><th class="num">3 months</th><th class="num">1 year</th><th class="num" title="How much of the 1-year return came from dividends">From dividends</th><th class="num">vs SPY</th><th class="num" title="How widely the daily moves spread over a year; higher is bumpier">Yearly swing</th><th class="num" title="The largest fall from a high to a later low within the past year">Worst drop</th></tr></thead><tbody>${holdRows}</tbody></table></div>
    <p class="sub"><b>From dividends</b>: how much of the 1-year return was dividends. <b>Yearly swing</b>: how bumpy the ride was, higher is bumpier${isNum(spySwing) ? `; SPY's was ${spySwing.toFixed(0)}%` : ''}. <b>Worst drop</b>: the largest fall from a high to a later low in the data. "–" means there is not enough history up to this day.</p></section>`;
}

// "Decided ... price up x% since". The price then is read from the file, which Yahoo corrects for
// stock splits; the saved price is only for a decision older than the file.
function stampText(sym, r) {
  const n = H.notes[sym];
  if (!n || !n.d || !n.on) return '';
  const f = r.f; let k = -1;
  while (k + 1 < f.dates.length && f.dates[k + 1] <= n.on) k++;
  const at = k >= 0 ? f.close[k] : n.at, move = isNum(at) && at > 0 && isNum(r.close) ? (r.close / at - 1) * 100 : null;
  return `Decided ${n.on}${isNum(at) ? ` at ${A.fmtClose(at)}` : ''}${isNum(move) && n.on < r.date ? `; price ${move >= 0 ? 'up' : 'down'} ${Math.abs(move).toFixed(1)}% since` : ''}`;
}
function decisionOf(sym) { return (H.notes[sym] || {}).d || 'none'; }
function countLabels(hold) {
  return [['all', 'All', hold.length]].concat(DECISIONS.map(([k, l]) => [k || 'none', l, hold.filter(r => decisionOf(r.sym) === (k || 'none')).length])).map(([k, l, n]) => [k, `${l} ${n}`]);
}
function flagsHTML(fl) {
  const no = fl.unknown.length ? `<div class="sub">Not checked: ${A.esc(fl.unknown.join('; '))}.</div>` : '';
  return (fl.out.length ? fl.out.map(([t, why]) => `<div><b>${A.esc(t)}</b> <span class="sub">${A.esc(why)}</span></div>`).join('') : `<div class="sub">${no ? 'No limit tripped among those that could be checked.' : fl.sized ? 'Within all your limits.' : 'Within your other limits.'}</div>`) + no;
}
function renderSheet() {
  const C = context(), W = C.weights;
  $('ws-note').innerHTML = W.full ? '' : `<div class="notice"><p><b>Position size is not checked</b> until every holding has a share count${W.real ? ` (missing: ${A.esc(W.left.join(', '))})` : ''}.</p><p><button data-goto="list">Enter share counts</button></p></div>`;
  $('ws-rules').innerHTML = RULES.map(([k, , , , unit, label, tail]) => {
    const on = !H.rules.off.includes(k);
    const box = unit === 'yes' ? '' : ` <input type="text" inputmode="decimal" data-rule="${k}" value="${H.rules[k]}" ${on ? '' : 'disabled'} aria-label="${label}">${unit === 'pts' ? ' points' : unit}`;
    return `<div class="rule"><label><input type="checkbox" data-ruleon="${k}" ${on ? 'checked' : ''}> ${label}</label>${box} <span class="sub">${tail}</span></div>`;
  }).join('');
  $('ws-counts').innerHTML = countLabels(C.hold).map(([k, t]) => `<button data-wsfilter="${k}" class="${H.filter === k ? 'on' : ''}">${t}</button>`).join('');
  const rows = C.hold.map(r => ({r, fl: flags(r, C)})).sort((a, b) => b.fl.out.length - a.fl.out.length || a.r.sym.localeCompare(b.r.sym))
    .filter(({r}) => H.filter === 'all' || H.filter === decisionOf(r.sym));
  $('ws-list').innerHTML = rows.length ? rows.map(({r, fl}) => {
    const s = A.esc(r.sym), n = H.notes[r.sym] || {}, p = H.profiles[r.sym] || {}, w = W.real ? W.w[r.sym] : null, y = yearReturn(r.f, r.i);
    const facts = [A.esc(p.sector || p.category || ''), isNum(w) ? `${w.toFixed(1)}% of ${W.full ? 'portfolio' : 'the holdings with share counts'}` : '', isNum(y) ? `1 year ${pct(y)}${hasAdj(r.f) ? '' : ' (price only)'}` : '', isNum(r.pos.gainPct) ? `since you bought ${pct(r.pos.gainPct)} before dividends` : '', isNum(p.fee) ? `fee ${p.fee}%` : ''].filter(Boolean);
    return `<article class="ws ${n.d ? 'd-' + n.d : ''}" data-ws="${s}">
      <div class="ws-head"><span class="sym">${A.symlink(r.sym)}</span><span class="name">${A.esc(r.name)}</span>${A.staleBadge(r)}
        <label class="ws-dec">Decision <select data-note="d" aria-label="Decision for ${s}">${DECISIONS.map(([k, l]) => `<option value="${k}"${(n.d || '') === k ? ' selected' : ''}>${l}</option>`).join('')}</select></label></div>
      <div class="sub">${facts.join(' · ')}</div>
      <div class="ws-flags">${flagsHTML(fl)}</div>
      <div class="ws-in"><label>Why I own it<textarea data-note="why" rows="2" maxlength="1000">${A.esc(n.why)}</textarea></label>
        <label>What would make me sell<textarea data-note="exit" rows="2" maxlength="1000">${A.esc(n.exit)}</textarea></label>
        <label>Look again on<input type="date" data-note="by" value="${A.esc(n.by)}"></label></div>
      <div class="sub ws-stamp">${A.esc(stampText(r.sym, r))}</div></article>`;
  }).join('') : '<div class="empty">No holdings here.</div>';
}
// A field on a card changed (text is saved on every keystroke). Only small parts are updated, and
// no button or box is rebuilt, so a click or typing already under way is never lost.
function noteChanged(el) {
  reread();
  const card = el.closest('[data-ws]'), sym = card.dataset.ws, k = el.dataset.note, C = context(), r = C.hold.find(x => x.sym === sym);
  const n = Object.assign({}, H.notes[sym]);
  n[k] = el.value;
  if (k === 'd') { delete n.on; delete n.at; if (el.value && r) { n.on = C.today; n.at = r.f.close[r.f.close.length - 1]; } }
  const c = cleanNote(n);
  if (Object.keys(c).length) H.notes[sym] = c; else delete H.notes[sym];
  saveNotes(); A.changed();
  if (k !== 'd') return;
  card.className = 'ws ' + (c.d ? 'd-' + c.d : '');
  if (r) card.querySelector('.ws-stamp').textContent = stampText(sym, r);
  countLabels(C.hold).forEach(([key, t]) => { const b = document.querySelector(`[data-wsfilter="${key}"]`); if (b) b.textContent = t; });
}
function ruleChanged(el) {
  reread();
  const k = el.dataset.rule || el.dataset.ruleon, def = RULES.find(x => x[0] === k), msg = $('ws-rulemsg');
  msg.textContent = '';
  if (el.dataset.ruleon) {
    H.rules.off = H.rules.off.filter(x => x !== k).concat(el.checked ? [] : [k]);
    const box = document.querySelector(`[data-rule="${k}"]`); if (box) box.disabled = !el.checked;
  } else {
    const t = String(el.value).replace(/[%,\s]/g, ''), v = Number(t);
    if (t && isNum(v) && v >= def[2] && v <= def[3]) H.rules[k] = v;
    else msg.textContent = `Enter a number from ${def[2]} to ${def[3]}. The previous limit was kept.`;
    el.value = H.rules[k];
  }
  saveRules(); A.changed();
  const C = context();
  document.querySelectorAll('#ws-list [data-ws]').forEach(card => { const r = C.hold.find(x => x.sym === card.dataset.ws); if (r) card.querySelector('.ws-flags').innerHTML = flagsHTML(flags(r, C)); });
}

const PAGES = {today: ['today-msg', 'today-body', renderToday], port: ['port-msg', 'port-body', renderPortfolio], sheet: ['sheet-msg', 'sheet-body', renderSheet]};
function render(tab) {
  const pg = PAGES[tab];
  if (!pg) return;
  const S = A.S, msg = $(pg[0]);
  let html = '';
  const list = A.listed(), loading = !S.index || list.some(s => A.known(s) && !S.files[s] && !S.fileErrors[s]);
  const failed = list.filter(s => S.fileErrors[s]), names = a => A.esc(a.join(', '));
  if (S.indexError) html = '<div class="notice error"><p>The data could not be loaded. Try again in a minute.</p></div>';
  else if (!list.length) html = '<div class="notice"><p>No tickers yet. Add the ones you own and the ones you are watching.</p><p><button class="primary" data-goto="list">Open My list</button></p></div>';
  else if (!S.day && loading) html = '<div class="notice"><p>Loading…</p></div>';
  else if (!S.day) html = `<div class="notice error"><p>${failed.length ? `The data for ${names(failed)} could not be loaded. Reload the page to try again.` : `None of your tickers are in the data set: ${names(list)}.`}</p><p><button data-goto="list">Open My list</button></p></div>`;
  const blocked = !!html;
  // A list that is only partly loaded must never look complete.
  const gone = blocked ? [] : list.filter(s => !A.row(s, S.day)), mine = gone.filter(s => S.lists.h.includes(s));
  if (gone.length && loading) html = '<div class="notice"><p>Still loading some of your tickers…</p></div>';
  else if (gone.length) html = `<div class="notice error"><p><b>${mine.length ? `${mine.length} of your ${S.lists.h.length} holdings are missing from this page` : 'Some watched tickers are missing from this page'}</b>: ${names(mine.length ? mine : gone)}.${mine.length ? ' Totals and percentages leave them out.' : ''} ${failed.length ? 'Reload the page to try again.' : 'They have no data for this day.'}</p></div>`;
  msg.innerHTML = html; msg.hidden = !html; $(pg[1]).hidden = blocked;
  if (!blocked) pg[2]();
}
function start(api) {
  A = api;
  reread();
  document.addEventListener('input', e => { if (e.target.dataset && e.target.dataset.note && e.target.dataset.note !== 'd') noteChanged(e.target); });
  // Another tab saved something: show it here, unless the viewer is typing on this page.
  root.addEventListener('storage', e => {
    if (e.key !== 'macd-notes' && e.key !== 'macd-rules') return;
    reread(); A.changed();
    const at = document.activeElement;
    if (!(at && at.dataset && (at.dataset.note || at.dataset.rule))) render(A.S.tab);
  });
  document.addEventListener('change', e => {
    if (e.target.dataset && e.target.dataset.note === 'd') noteChanged(e.target);
    else if (e.target.dataset && (e.target.dataset.rule || e.target.dataset.ruleon)) ruleChanged(e.target);
  });
  document.addEventListener('click', e => {
    const b = e.target.closest('button[data-wsfilter]');
    if (b) { H.filter = b.dataset.wsfilter; renderSheet(); }
  });
}
function setProfiles(d) {
  const ok = !!(d && d.tickers && typeof d.tickers === 'object' && Object.keys(d.tickers).length);
  H.profiles = ok ? d.tickers : {}; H.profilesError = !ok; H.cache = null;
}
// For the Backup box on My list. Restored notes replace those tickers' notes; others stay.
function backup() { return {notes: H.notes, rules: H.rules}; }
function restore(o) {
  reread();
  const notes = cleanNotes(o.notes, A.okSym), before = JSON.stringify(H.rules);
  Object.assign(H.notes, notes); saveNotes();
  H.rules = cleanRules(o.rules, H.rules); saveRules();
  return {notes: Object.keys(notes).length, rules: JSON.stringify(H.rules) !== before};
}

root.Helper = {start, render, setProfiles, backup, restore,
  calc: {back, yearReturn, moves, correlation, swing, worstDrop, typicalDay, maCross, pairs, weights, lookThrough, sectorMix, weighted, sharesReturn, flags, happenings, cleanNote, cleanNotes, cleanRules, defaultRules}};
})(typeof window !== 'undefined' ? window : globalThis);
