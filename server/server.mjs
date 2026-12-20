// Flexi-Khata backend: Node server for the merchant app (/app), the Paytm-team dashboard (/dashboard),
// the pitch console (/console), a JSON + SSE API and the settlement integration endpoint (/api/v1/settlements).
// Every demo "room" has its own shops, so visitors to a public link don't disturb each other.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import qrcode from 'qrcode-generator';
import '../shared/engine.js';
import '../shared/forecast.js';
import { ask, aiMode, transcribe, speech } from './assistant.mjs';
import { runAgent, agentReady, SAATHI, RISK } from './agent.mjs';
import { negotiate, RAIN_LIMIT } from './negotiate.mjs';
import { explain } from './explain.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..');
const FK = globalThis.FK;

const PORT = Number(process.env.PORT) || 8080;
const DATA_FILE = path.join(ROOT, 'data', 'state.json');
const MAX_DAY = 110;

/* ------------------------------------------------------------------ engine data */
// `world` is the simulator's hidden future. Only nextSettlement() and the scoring in evidence() read it; the AI never does.
const M = {};
for (const m of FK.MERCHANTS) {
  const hist = FK.history(m);
  M[m.id] = { m, hist, world: FK.projection(m, 120), uw: FK.underwrite(m, hist) };
}
for (const id of Object.keys(M)) M[id].prior = FK.poolPrior(Object.keys(M).filter(k => k !== id).map(k => M[k].hist));
const PRODUCT = {
  line:     { name: 'Flexi-Khata Loan',   fee: uw => uw.feePct },
  restock:  { name: 'Restock Loan',       fee: uw => uw.feePct },
  supplier: { name: 'Supplier Pay-Later', fee: () => 0.01 },
  cushion:  { name: 'Cash-Gap Cushion',   fee: uw => uw.feePct },
  grow:     { name: 'Grow Loan',          fee: uw => uw.feePct + 0.01 },
};
const SCEN = { normal: 1, rain: 0.6, festival: 1.35 };
const iso = d => FK.iso(d);
const dateOf = d => FK.addDays(FK.TODAY, d);
const r500 = v => Math.round(v / 500) * 500;

/* ------------------------------------------------------------------ state */
const HOSTED = process.env.DEMO_ROOMS === '1';
const rooms = new Map(), als = new AsyncLocalStorage();
const store = new Proxy({}, { get: (_, k) => als.getStore()[k], set: (_, k, v) => { als.getStore()[k] = v; return true; } });
function freshState(id) {
  return { id, day: 0, scenario: 'normal', scenarioFrom: 0, ai: true, consent: null, lang: M[id].m.lang, loan: null, loans: [],
    cycles: 0, limitCycles: 0, history: [], notifications: [], audit: [], seen: [], taken: [], disbursed: 0, collected: 0, chats: 0, squeeze: 0 };
}
function newRoom(code, saved) {
  const r = { merchants: {}, events: [], lastIO: null, ...(saved || {}), code, used: Date.now() };
  for (const id of Object.keys(M)) r.merchants[id] = { ...freshState(id), ...(r.merchants[id] || {}) };
  if (rooms.size >= 300) rooms.delete([...rooms.values()].sort((a, b) => a.used - b.used)[0].code);
  rooms.set(code, r); return r;
}
if (!HOSTED) { let saved; try { saved = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch { /* first run */ } newRoom('LOCAL', saved); }
let saveT;
function save() {
  if (HOSTED) return;
  clearTimeout(saveT);
  saveT = setTimeout(() => { fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true }); fs.writeFileSync(DATA_FILE, JSON.stringify(rooms.get('LOCAL'))); }, 200);
}
/** Local: one shared room. Hosted: the room in ?room= or the cookie, else a new one. */
function roomFor(req, res, url) {
  if (!HOSTED) return rooms.get('LOCAL');
  const asked = (url.searchParams.get('room') || (req.headers.cookie || '').match(/fk_room=([A-Z0-9]{6})/)?.[1] || '').toUpperCase();
  const code = /^[A-Z0-9]{6}$/.test(asked) ? asked : crypto.randomBytes(3).toString('hex').toUpperCase();
  const r = rooms.get(code) || newRoom(code);
  r.used = Date.now(); res.setHeader('set-cookie', `fk_room=${code}; Path=/; Max-Age=86400; SameSite=Lax; HttpOnly`);
  return r;
}

/* ------------------------------------------------------------------ events (SSE) */
const clients = new Set();
function emit(st, type, data = {}) {
  const { m } = M[st.id];
  const ev = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), ts: Date.now(), mid: st.id, shop: m.short,
    owner: m.owner, city: m.city, day: st.day, date: iso(dateOf(st.day)), type, ...data };
  st.notifications.unshift(ev); st.notifications.length = Math.min(st.notifications.length, 40);
  store.events.unshift(ev); store.events.length = Math.min(store.events.length, 300);
  const line = `data: ${JSON.stringify(ev)}\n\n`;
  for (const c of clients) if (c.room === store.code && (!c.mid || c.mid === st.id)) c.res.write(line);
  return ev;
}

/** Short-lived progress message: not stored. mid = one shop's app; null = dashboards. */
function live(mid, data) { for (const c of clients) if (c.room === store.code && (c.mid || null) === mid) c.res.write(`data: ${JSON.stringify({ mid, ...data })}\n\n`); }

/* ------------------------------------------------------------------ credit logic */
function feeFor(st, kind) { const base = PRODUCT[kind].fee(M[st.id].uw); return Math.max(base - 0.0025 * st.cycles, base - 0.01); }
// RBI Digital Lending Directions para 7(ii): no automatic limit increase. The limit follows limitCycles,
// which only an explicit, recorded request from the merchant moves (see requestLimit).
function ladderLimit(st, cycles = st.limitCycles) {
  const { uw } = M[st.id];
  if (!uw.eligible || !st.ai) return 0;
  return Math.min(uw.limit, 100000, FK.roundTo(uw.drawdown * Math.pow(1.25, cycles), 1000));
}
function outstanding(st) { return st.loan && st.loan.status === 'active' ? st.loan.remaining : 0; }
/** A slump longer than a rain week looks like sales moving to another QR, so new lending stops until sales recover. */
function frozen(st) {
  const { uw } = M[st.id], last = st.history.slice(-8);
  return last.length === 8 && last.every(h => h.inflow < 0.75 * uw.avg * uw.dowIdx[new Date(h.date + 'T00:00:00').getDay()]);
}
function available(st) { return frozen(st) ? 0 : Math.max(0, ladderLimit(st) - outstanding(st)); }
/** Each drawdown is its own term loan; repayments clear the oldest first. */
function allocate(L, amount) { for (const x of L.drawdowns || []) { const a = Math.min(x.remaining, amount); x.remaining -= a; amount -= a; } }
function avgSweep(st) { const { uw } = M[st.id]; return uw.avg * ((5 + uw.capPct) / 2) / 100 * 0.9; }

/* ------------------------------------------------------------------ the AI's view of a shop: past settlements only */
const pastOf = st => M[st.id].hist.map(h => ({ iso: h.iso, net: h.net })).concat(st.history.map(h => ({ iso: h.date, net: h.inflow })));
const brains = new WeakMap();
function brain(st) {
  const memo = brains.get(st);
  if (memo && memo.day === st.day) return memo;
  const past = pastOf(st), { prior } = M[st.id], model = FK.fit(past, prior), shock = FK.detectShock(past, prior);
  const b = { day: st.day, model, shock, fc: FK.predict(model, 75, { shock }) };
  brains.set(st, b); return b;
}

function offers(st) {
  const { m, uw } = M[st.id];
  if (!uw.eligible || st.consent !== true || !st.ai || frozen(st)) return [];
  const b = brain(st), avail = available(st);
  const ms = FK.moments(m, uw, b.fc, { day: st.day, festLift: b.model.festLift, shock: b.shock });
  return ms.map(o => {
    const ready = o.kind === 'grow' ? st.cycles >= 1 : st.day >= o.lead - 2;
    const status = st.taken.includes(o.id) ? 'taken' : ready ? 'ready' : o.kind === 'grow' ? 'locked' : 'upcoming';
    const amount = Math.max(0, r500(Math.min(o.amount, ready ? avail : avail || o.amount))), feePct = feeFor(st, o.kind), fee = Math.round(amount * feePct);
    const estDays = Math.max(5, Math.round((amount + fee + outstanding(st)) / avgSweep(st))); // the older balance clears first
    return { id: o.id, kind: o.kind, product: PRODUCT[o.kind].name, title: o.title, why: o.why, channel: o.channel, say: explain(st.lang, o, amount, fee),
      amount, suggested: o.amount, fee, feePct, estDays, apr: +(fee / Math.max(amount, 1) * 365 / estDays * 100).toFixed(1),
      date: iso(o.date), lead: o.lead, inDays: o.lead - st.day, status };
  }).filter(o => o.status !== 'ready' || o.amount >= 2000).sort((a, b) => a.lead - b.lead);
}

function lastSettlement(st) {
  if (st.history.length) return st.history[st.history.length - 1];
  const h = M[st.id].hist[M[st.id].hist.length - 1];
  return { day: -1, date: h.iso, inflow: h.net, txns: h.txns, tags: h.tags, action: 'none', sweep: 0 };
}
function series(st, n = 14) {
  const past = M[st.id].hist.map(h => ({ date: h.iso, inflow: h.net, action: 'none', sweep: 0, tags: h.tags || [] }));
  return past.concat(st.history.map(h => ({ date: h.date, inflow: h.inflow, action: h.action, sweep: h.sweep, tags: h.tags || [] }))).slice(-n);
}

function insights(st) {
  const { uw } = M[st.id], b = brain(st);
  if (!st.ai) return [{ icon: '🔌', title: 'AI is off', text: 'No forecast, no right-moment offers and no flexible repayment. A running loan takes the same fixed instalment every day.' }];
  const names = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const best = uw.dowIdx.indexOf(Math.max(...uw.dowIdx)), worst = uw.dowIdx.indexOf(Math.min(...uw.dowIdx));
  const out = [];
  const L = st.loan && st.loan.status === 'active' ? st.loan : null;
  if (L) out.push({ icon: '📅', title: `Clear in about ${Math.max(1, Math.round(L.remaining / avgSweep(st)))} days`, text: 'At your usual sales pace. Slow days only make it a little longer, with no penalty.' });
  const next = offers(st).find(o => o.status === 'ready' || o.status === 'upcoming');
  if (next) out.push({ icon: '✨', title: next.status === 'ready' ? `${next.product} ready now` : `${next.product} from ${fmtShort(next.date)}`, text: next.title });
  if (b.shock) out.push({ icon: '📉', title: `Sales dip detected: ${Math.round(b.shock.drop * 100)}% below forecast`, text: 'Repayment drops to the minimum share, or ₹0 below your floor.' });
  out.push({ icon: '🔮', title: `Next day’s sales: about ₹${b.fc[0].net.toLocaleString('en-IN')}`, text: `Likely between ₹${b.fc[0].lo.toLocaleString('en-IN')} and ₹${b.fc[0].hi.toLocaleString('en-IN')}, learned from your last ${b.model.n} days.` });
  out.push({ icon: '📈', title: `${names[best]} is your best day`, text: `${uw.dowIdx[best].toFixed(2)}× an average day. ${names[worst]} is the slowest (${uw.dowIdx[worst].toFixed(2)}×), so we take less on ${names[worst]}s.` });
  if (uw.refundRate < 0.01) out.push({ icon: '🛡️', title: 'Very few refunds', text: `Only ${(uw.refundRate * 100).toFixed(1)}% of sales were refunded. That helps your score.` });
  out.push({ icon: '🏆', title: `Clear a khata, then ask for ₹${ladderLimit(st, st.cycles + 1).toLocaleString('en-IN')}`, text: `Each cleared khata lets you request a higher limit and lowers the fee by 0.25%.` });
  return out;
}
const fmtShort = s => new Date(s + 'T00:00:00').toLocaleDateString('en-IN', { day: '2-digit', month: 'short' });

function view(st) {
  const { m, uw } = M[st.id], b = brain(st);
  const L = st.loan;
  return {
    frozen: frozen(st), ai: st.ai, squeeze: st.squeeze, nextLimit: st.ai && st.cycles > st.limitCycles && ladderLimit(st, st.cycles) > ladderLimit(st) ? ladderLimit(st, st.cycles) : null,
    forecast: st.ai && st.consent === true ? { days: b.fc.slice(0, 14).map(d => ({ date: d.iso, net: d.net, lo: d.lo, hi: d.hi, tags: d.tags })), shock: b.shock, festLift: b.model.festLift, rainHit: b.model.rainHit, learnedFrom: b.model.n } : null,
    merchant: { id: m.id, short: m.short, name: m.name, owner: m.owner, icon: m.icon, city: m.city, area: m.area, category: m.category, tenureMonths: m.tenureMonths, lang: m.lang },
    day: st.day, today: iso(dateOf(st.day)), scenario: st.scenario, scenarioActive: st.scenario !== 'normal' && st.day < st.scenarioFrom + 7,
    consent: st.consent, lang: st.lang, cycles: st.cycles, aiMode,
    score: { score: uw.score, band: uw.band, eligible: uw.eligible, floor: uw.floor, capPct: uw.capPct, avg: Math.round(uw.avg),
      factors: uw.factors.map(f => ({ label: f.label, v: +f.v.toFixed(2), raw: f.raw })) },
    limit: ladderLimit(st), available: available(st), feePct: feeFor(st, 'line'), avgSweep: Math.round(avgSweep(st)),
    ladder: [0, 1, 2, 3, 4].map(k => ({ cycle: k + 1, limit: ladderLimit(st, k), fee: Math.max(uw.feePct - 0.0025 * k, uw.feePct - 0.01) })),
    last: lastSettlement(st), series: series(st, 90),
    loan: L ? { ...L, pct: L.repayable ? (L.repayable - L.remaining) / L.repayable : 0, estDays: L.status === 'active' ? Math.max(1, Math.round(L.remaining / avgSweep(st))) : 0 } : null,
    history: st.history.slice(-30).reverse(),
    tonight: tonight(st), offers: offers(st), insights: insights(st), notifications: st.notifications.slice(0, 20),
  };
}

/* ------------------------------------------------------------------ actions */
/** Simulator only: what the QR terminal takes today. In production this is Paytm's settlement event. */
function nextSettlement(st) {
  const x = M[st.id].world[st.day], on = st.scenario !== 'normal' && st.day < st.scenarioFrom + 7;
  const net = Math.round(x.net * (on ? SCEN[st.scenario] : 1));
  return { date: x.iso, netAmount: net, txnCount: Math.max(3, Math.round(x.txns * net / x.net)), tags: x.tags };
}
const REASON = {
  below_floor: 'Sales below the protection floor', dip_detected: 'Sales dip detected: minimum share only', weak_tomorrow: 'Tomorrow may be weak: minimum share only',
  bill_due: 'Supplier bill due next day: smaller share', on_plan: 'On plan for the target payoff day', strong_day: 'Strong day: full share', fixed_emi: 'AI off: fixed instalment',
};
/** The one path every settlement takes, whether from the demo buttons or the integration API. */
function processSettlement(st, ev) {
  const { m, uw } = M[st.id], d = st.day, inflow = ev.netAmount, L = st.loan, before = brain(st);
  const readyBefore = new Set(offers(st).filter(o => o.status === 'ready').map(o => o.id));
  const rec = { day: d, date: ev.date, inflow, expected: before.fc[0].net, txns: ev.txnCount, tags: ev.tags || [], action: 'none', sweep: 0, rate: 0, remaining: null };
  st.history.push(rec); st.day++; // today's sales are now known, so the model re-learns from them
  const b = brain(st);
  if (L && L.status === 'active') {
    let dec;
    if (st.ai) {
      const billDue = dateOf(st.day).getDay() === m.restockDow;
      dec = FK.decideSweep({ inflow, floor: uw.floor, avg: uw.avg, capPct: uw.capPct, remaining: L.remaining, next: b.fc, loanDay: L.days, shock: b.shock, billDue });
    } else {
      const sweep = Math.min(inflow, Math.ceil(L.repayable / 45), L.remaining);
      dec = { action: 'sweep', sweep, rate: sweep / inflow, reason: 'fixed_emi' };
      if (inflow - sweep < uw.floor) st.squeeze++;
    }
    Object.assign(rec, dec, { reasonText: REASON[dec.reason] });
    if (dec.action === 'pause') L.paused++;
    allocate(L, dec.sweep); L.remaining -= dec.sweep; L.paid += dec.sweep; st.collected += dec.sweep; L.days++; rec.remaining = L.remaining;
    emit(st, dec.action, { inflow, sweep: dec.sweep, rate: dec.rate, floor: uw.floor, remaining: L.remaining, reason: rec.reasonText });
    if (L.remaining <= 0) {
      L.status = 'closed'; L.closedDay = d; st.cycles++;
      emit(st, 'closed', { amount: L.repayable, days: L.days, paused: L.paused, newLimit: ladderLimit(st, st.cycles) });
    }
  }
  if (b.shock && !before.shock && st.ai && st.consent === true) emit(st, 'dip', { drop: Math.round(b.shock.drop * 100) });
  if (!b.shock) st.taken = st.taken.filter(x => x !== 'cushion');
  for (const o of offers(st)) if (o.status === 'ready' && !readyBefore.has(o.id))
    emit(st, 'offer_ready', { offerId: o.id, product: o.product, amount: o.amount, fee: o.fee, title: o.title });
  return rec;
}
function advance(st) { if (st.day < MAX_DAY) processSettlement(st, nextSettlement(st)); }

/* ------------------------------------------------------------------ integration: settlement event in, split instruction out */
function integrate(body) {
  const st = Object.hasOwn(store.merchants, body.merchantId) ? store.merchants[body.merchantId] : null;
  if (!st) throw new Error('Unknown merchantId');
  if (!body.eventId || typeof body.eventId !== 'string') throw new Error('eventId is required');
  const dup = st.seen.find(x => x.id === body.eventId);
  if (dup) return { ...dup.out, duplicate: true };
  const today = iso(dateOf(st.day)), gross = Number(body.grossAmount), refunds = Number(body.refundAmount || 0);
  if (body.settlementDate !== today) throw new Error(`Expected settlementDate ${today} for this merchant`);
  if (!(gross > 0) || !(refunds >= 0) || refunds >= gross || gross > 1e7) throw new Error('grossAmount and refundAmount are not valid');
  if (st.day >= MAX_DAY) throw new Error('End of the demo calendar');
  const net = Math.max(1, Math.round(gross - refunds)), loanId = st.loan && st.loan.status === 'active' ? st.loan.id : null;
  const rec = processSettlement(st, { date: today, netAmount: net, txnCount: Math.max(1, Math.round(Number(body.txnCount) || 1)) });
  const out = { eventId: body.eventId, merchantId: st.id, settlementDate: today, loanId,
    decision: { action: rec.action, reason: rec.reasonText || 'No active loan', forecastForToday: st.ai ? rec.expected : null },
    split: [{ to: 'MERCHANT_BANK_ACCOUNT', amount: net - rec.sweep }, ...(rec.sweep ? [{ to: 'NBFC_COLLECTION_ACCOUNT', amount: rec.sweep, loanId }] : [])],
    balanceDue: rec.remaining, modelVersion: 'fk-forecast-1' };
  st.seen.push({ id: body.eventId, out }); st.seen = st.seen.slice(-200);
  store.lastIO = { in: body, out };
  return out;
}
function signed(req, buf) {
  const secret = process.env.INTEGRATION_SECRET;
  if (!secret) return true; // demo mode
  const want = crypto.createHmac('sha256', secret).update(buf).digest(), got = Buffer.from(String(req.headers['x-signature'] || ''), 'hex');
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

/* ------------------------------------------------------------------ evidence: accuracy, and AI vs a fixed instalment */
let evidenceMemo;
function evidence() {
  if (evidenceMemo) return evidenceMemo;
  const ids = Object.keys(M), all = Object.fromEntries(ids.map(id => [id, M[id].hist.concat(M[id].world.slice(0, 45))]));
  const T = { model: 0, week: 0, avg4: 0, act: 0, inBand: 0, n: 0 }, shops = [], found = [];
  let falseAlarms = 0;
  for (const id of ids) {
    const memo = {}, pr = c => memo[c] ??= FK.poolPrior(ids.filter(k => k !== id).map(k => all[k].slice(0, c)));
    const e = FK.backtest(all[id], 90, 7, pr);
    for (const k in T) T[k] += e[k];
    shops.push({ id, shop: M[id].m.short, model: e.model / e.act, week: e.week / e.act, avg4: e.avg4 / e.act, band: e.inBand / e.n });
    for (let c = 91; c <= 135; c++) if (FK.detectShock(all[id].slice(0, c), pr(90))) falseAlarms++;
    const rain = all[id].map((d, i) => i >= 90 && i < 97 ? { ...d, net: d.net * 0.6 } : d);
    for (let k = 1; k <= 7; k++) if (FK.detectShock(rain.slice(0, 90 + k), pr(90))) { found.push(k); break; }
  }
  // Same shops, same loan, same 45 days with one rain week: AI repayment against a fixed daily instalment
  const run = ai => ids.map(id => {
    const st = { ...freshState(id), consent: true };
    accept(st, 'line', Math.floor(ladderLimit(st) / 500) * 500); st.scenario = 'rain'; st.scenarioFrom = 7; st.ai = ai;
    const due = st.loan.repayable, floor = M[id].uw.floor; let squeezed = 0, short = 0;
    for (let d = 0; d < 45; d++) { advance(st); const h = st.history[d], keep = h.inflow - h.sweep; if (h.sweep > 0 && keep < floor) { squeezed++; short += Math.min(h.sweep, floor - keep); } }
    const repaid = st.loan.paid / due, paidAt = st.loan.status === 'closed', paused = st.loan.paused;
    while (st.loan.status === 'active' && st.day < MAX_DAY) advance(st);
    return { squeezed, short, repaid, paidAt, paused, days: st.loan.days };
  });
  const sum = (a, k) => a.reduce((s, x) => s + x[k], 0);
  const [ai, fixed] = als.run({ code: '_', merchants: {}, events: [] }, () => [run(true), run(false)]);
  const pack = a => ({ squeezedDays: sum(a, 'squeezed'), shortfall: Math.round(sum(a, 'short')), repaid: sum(a, 'repaid') / a.length, pausedDays: sum(a, 'paused'), cleared: a.filter(x => x.paidAt).length, avgDaysToClear: Math.round(sum(a, 'days') / a.length), slowest: Math.max(...a.map(x => x.days)) });
  return evidenceMemo = {
    forecast: { error: T.model / T.act, errorLastWeek: T.week / T.act, error4wk: T.avg4 / T.act, inBand: T.inBand / T.n, tests: T.n, horizon: 7, shops },
    dips: { shops: ids.length, detected: found.length, avgDays: found.length ? FK.mean(found) : null, falseAlarms, shopDays: 45 * ids.length },
    repayment: { ai: pack(ai), fixed: pack(fixed), shops: ids.length, days: 45 },
    note: 'Synthetic data. The model is trained on past days only and scored on later days it has not seen.',
  };
}

function accept(st, offerId, amountIn) {
  if (st.consent !== true) throw new Error('Consent is needed before any credit.');
  if (!st.ai) throw new Error('AI is off, so there is no pre-approved limit.');
  const kind = offerId === 'line' ? 'line' : (offers(st).find(o => o.id === offerId && o.status === 'ready') || {}).kind;
  if (!kind) throw new Error('This offer is not available right now.');
  const avail = available(st), amount = r500(Number(amountIn) || 0);
  if (amount < 2000 || amount > avail) throw new Error(`Choose an amount between ₹2,000 and ₹${avail.toLocaleString('en-IN')}.`);
  const feePct = feeFor(st, kind), fee = Math.round(amount * feePct);
  if (st.loan && st.loan.status === 'active') {
    const L = st.loan; L.principal += amount; L.fee += fee; L.repayable += amount + fee; L.remaining += amount + fee; L.topups++;
  } else {
    st.loan = { id: 'FK' + Date.now().toString(36).toUpperCase(), product: PRODUCT[kind].name, kind, lender: 'Partner NBFC Ltd. (RE)',
      principal: amount, fee, repayable: amount + fee, remaining: amount + fee, paid: 0, startDay: st.day, days: 0, paused: 0, topups: 0,
      status: 'active', cycle: st.cycles + 1 };
    st.loans.push(st.loan.id);
  }
  (st.loan.drawdowns ||= []).push({ id: st.loan.id + '-' + (st.loan.topups + 1), product: PRODUCT[kind].name, principal: amount, fee, remaining: amount + fee, startDay: st.day });
  if (offerId !== 'line') st.taken.push(offerId);
  st.disbursed += amount;
  return emit(st, 'disbursed', { offerId, product: PRODUCT[kind].name, amount, fee, remaining: st.loan.remaining });
}

function prepay(st) {
  const L = st.loan;
  if (!L || L.status !== 'active') throw new Error('There is nothing to prepay.');
  const amount = L.remaining; allocate(L, amount); L.paid += amount; st.collected += amount; L.remaining = 0; L.status = 'closed'; L.closedDay = st.day; st.cycles++;
  return emit(st, 'prepaid', { amount, newLimit: ladderLimit(st, st.cycles) });
}
/** The merchant explicitly asks for the next limit, and the request is kept on record. */
function requestLimit(st) {
  if (st.consent !== true || !st.ai || ladderLimit(st, st.cycles) <= ladderLimit(st)) throw new Error('No higher limit is available yet.');
  const from = ladderLimit(st); st.limitCycles = st.cycles;
  st.audit.push({ ts: Date.now(), type: 'limit_request', from, to: ladderLimit(st), channel: 'app' });
  return emit(st, 'limit_raised', { from, newLimit: ladderLimit(st) });
}

function assistantContext(st) {
  const v = view(st), { uw } = M[st.id];
  const last7 = pastOf(st).slice(-7).map(h => ({ date: h.iso, inflow: h.net }));
  const best = last7.reduce((a, b) => (b.inflow > a.inflow ? b : a), last7[0]);
  return {
    owner: v.merchant.owner, category: v.merchant.category, city: v.merchant.city, today: v.today,
    language: st.lang, score: v.score.score, band: v.score.band, limit: v.limit, available: v.available,
    floor: uw.floor, sweepPct: `5-${uw.capPct}%`, feePct: +(v.feePct * 100).toFixed(2), cyclesCleared: st.cycles,
    nextLimit: ladderLimit(st, st.cycles + 1),
    last7days: { total: last7.reduce((s, h) => s + h.inflow, 0), avgPerDay: Math.round(last7.reduce((s, h) => s + h.inflow, 0) / last7.length), best: { date: best.date, amount: best.inflow } },
    loan: v.loan && v.loan.status === 'active' ? { balanceDue: v.loan.remaining, repaid: v.loan.paid, total: v.loan.repayable, pctRepaid: Math.round(v.loan.pct * 100), estDaysToClear: v.loan.estDays, pausedDays: v.loan.paused, lastAction: st.history.length ? st.history[st.history.length - 1].action : 'none' } : null,
    offers: v.offers.filter(o => o.status === 'ready' || o.status === 'upcoming').slice(0, 4).map(o => ({ id: o.id, product: o.product, status: o.status, amount: o.amount, fee: o.fee, date: o.date, why: o.title })),
    tomorrowForecast: v.forecast && { likely: v.forecast.days[0].net, low: v.forecast.days[0].lo, high: v.forecast.days[0].hi },
    next7daysForecast: v.forecast && v.forecast.days.slice(0, 7).reduce((s, d) => s + d.net, 0),
    salesDip: v.forecast && v.forecast.shock ? { percentBelowForecast: Math.round(v.forecast.shock.drop * 100) } : null,
    lastDecision: st.history.length ? { sales: st.history.at(-1).inflow, taken: st.history.at(-1).sweep, reason: st.history.at(-1).reasonText || null } : null,
    newLoansPaused: v.frozen ? 'Sales have been low for over a week, so new loans are paused until they recover' : null,
    limitYouCanRequestNow: v.nextLimit,
    bestWeekday: insights(st).find(i => i.icon === '📈')?.title,
  };
}

/* ------------------------------------------------------------------ agent tools: read, test, prepare. Never execute. */
const money = v => '₹' + Math.round(v).toLocaleString('en-IN');
/** Plays a balance forward on the FORECAST (never the simulator's future), with an optional rain week of -40% from day 3. */
function playForward(st, balance, rain, loanDay = 0) {
  const { m, uw } = M[st.id], b = brain(st), fc = FK.predict(b.model, 150, { shock: b.shock });
  let left = balance, paused = 0, low = Infinity, d = 0;
  for (; left > 0 && d < 120; d++) {
    const inflow = Math.round(fc[d].net * (rain && d >= 2 && d < 9 ? SCEN.rain : 1));
    const r = FK.decideSweep({ inflow, floor: uw.floor, avg: uw.avg, capPct: uw.capPct, remaining: left, next: fc.slice(d + 1), loanDay: loanDay + d, shock: rain && d >= 3 && d < 9 ? { drop: 0.4 } : null, billDue: fc[d + 1].date.getDay() === m.restockDow });
    if (r.action === 'pause') paused++;
    left -= r.sweep; low = Math.min(low, inflow - r.sweep);
  }
  return { days: d, cleared: left <= 0, paused, low: Math.round(low) };
}
function safeLoan(st) { // keeps the whole balance clearable in 60 days even if sales stay at the low end
  return Math.max(0, Math.floor(Math.min(available(st), FK.safeAmount(M[st.id].uw, brain(st).fc) - outstanding(st)) / 500) * 500);
}
function testLoan(st, want) {
  if (st.consent !== true) throw new Error('Data consent is off, so nothing can be checked');
  if (!st.ai) throw new Error('AI is off, so no loan can be planned');
  const avail = available(st), safe = safeLoan(st), need = offers(st).find(o => o.status === 'ready') || offers(st).find(o => o.kind === 'restock' || o.kind === 'supplier');
  if (avail < 2000) throw new Error('No limit is available right now');
  if (want && want > avail) throw new Error(`Only ${money(avail)} is available`);
  if (want && want < 2000) throw new Error('The smallest loan is ₹2,000');
  if (!want && safe < 2000) throw new Error('No extra loan looks safe right now');
  // With no amount given, size it to the next need (or 60% of what is safe), never simply to the maximum
  const amount = want ? r500(want) : Math.max(2000, Math.min(safe, need ? r500(need.suggested) : Math.floor(safe * 0.6 / 500) * 500)), via = offers(st).filter(o => o.status === 'ready' && o.amount >= amount && o.feePct < feeFor(st, 'line')).sort((a, b) => a.feePct - b.feePct)[0]; // cheapest way to borrow this amount
  const fee = Math.round(amount * (via ? via.feePct : feeFor(st, 'line')));
  const L = st.loan && st.loan.status === 'active' ? st.loan : null, total = amount + fee + outstanding(st), day = L ? L.days : 0;
  const ok = playForward(st, total, false, day), wet = playForward(st, total, true, day);
  return { amount, product: via ? via.product : PRODUCT.line.name, offerId: via ? via.id : 'line', fee, totalToRepayIncludingCurrentKhata: total, daysToClear: ok.days, daysToClearIfRainWeek: wet.days, pausedDaysIfRainWeek: wet.paused,
    lowestDayKeptIfRainWeek: wet.low, available: avail, mostThatLooksSafeButNotTestedHere: safe, withinSafeAmount: amount <= safe, sizedFor: want ? 'amount asked' : need ? need.title : 'part of the safe amount', note: `${money(amount)}: ${ok.days} days, ${wet.days} with a rain week` };
}
/** What the AI expects to happen at tonight's settlement. Shown on the home screen. */
function tonight(st) {
  if (!st.ai || st.consent !== true) return null;
  const { m, uw } = M[st.id], b = brain(st), L = st.loan && st.loan.status === 'active' ? st.loan : null, inflow = b.fc[0].net;
  const r = L ? FK.decideSweep({ inflow, floor: uw.floor, avg: uw.avg, capPct: uw.capPct, remaining: L.remaining, next: b.fc.slice(1), loanDay: L.days, shock: b.shock, billDue: b.fc[1].date.getDay() === m.restockDow }) : { sweep: 0 };
  return { sales: inflow, khata: r.sweep, keep: inflow - r.sweep, reason: L ? REASON[r.reason] : null };
}
/** Amounts both agents may discuss, each already tested on the forecast. */
function negotiationPlan(st, askIn) {
  const ask = Math.min(r500(Number(askIn) || 0), Math.floor(available(st) / 500) * 500), safe = safeLoan(st);
  testLoan(st, ask); // throws with a clear reason if consent or AI is off, or the amount is not allowed
  const option = a => { const t = testLoan(st, a); return { amount: a, fee: t.fee, days: t.daysToClear, rainDays: t.daysToClearIfRainWeek, passes: a <= safe && t.daysToClearIfRainWeek <= RAIN_LIMIT, t }; };
  const next = offers(st).filter(o => ['ready', 'upcoming'].includes(o.status) && o.inDays <= 14 && o.kind !== 'grow').sort((a, b) => a.lead - b.lead)[0];
  const need = next && r500(next.suggested) >= 2000 && r500(next.suggested) <= ask ? { amount: r500(next.suggested), title: next.title } : null;
  let pass = ask; while (pass >= 2000 && !option(pass).passes) pass -= 500;
  const amounts = new Set([ask, pass, need && need.amount, r500((ask + Math.max(pass, 2000)) / 2), r500(Math.max(pass, 4000) * 0.6)].filter(a => a >= 2000 && a <= ask));
  return { ask, need, options: [...amounts].sort((a, b) => b - a).map(option) };
}
function saathiTools(st) {
  const { uw } = M[st.id], need = () => { if (st.consent !== true) throw new Error('Data consent is off, so nothing can be checked'); if (!st.ai) throw new Error('AI is switched off'); };
  return {
    check_sales: { about: 'Past QR sales, for the last N days (1-90).', props: { days: { type: 'integer' } }, run: ({ days = 7 }) => {
      if (st.consent !== true) throw new Error('Data consent is off');
      const k = Math.min(90, Math.max(1, days | 0)), p = pastOf(st), a = p.slice(-k), prev = p.slice(-2 * k, -k), sum = x => x.reduce((s, d) => s + d.net, 0), by = [...a].sort((x, y) => y.net - x.net);
      return { days: k, total: sum(a), averagePerDay: Math.round(sum(a) / k), best: { date: by[0].iso, sales: by[0].net }, slowest: { date: by.at(-1).iso, sales: by.at(-1).net },
        changeVsPeriodBeforePercent: prev.length === k ? Math.round((sum(a) / sum(prev) - 1) * 100) : null, note: `${k} days, ${money(sum(a))}` };
    } },
    forecast_sales: { about: 'AI forecast for the next N days (1-30), with a likely range, festival days and any sales dip.', props: { days: { type: 'integer' } }, run: ({ days = 7 }) => {
      need(); const b = brain(st), k = Math.min(30, Math.max(1, days | 0)), f = b.fc.slice(0, k), t = f.reduce((s, d) => s + d.net, 0);
      return { days: k, likelyTotal: t, nextDay: { date: f[0].iso, likely: f[0].net, low: f[0].lo, high: f[0].hi }, strongest: f.reduce((a, d) => d.net > a.net ? d : a).iso, weakest: f.reduce((a, d) => d.net < a.net ? d : a).iso,
        festivalDays: f.filter(d => d.tags.length).map(d => ({ date: d.iso, festival: d.tags[0], likely: d.net })), salesDipPercent: b.shock ? Math.round(b.shock.drop * 100) : 0, note: `${k} days, about ${money(t)}` };
    } },
    check_khata: { about: 'Current loan balance, limit, available amount, fee, floor, offers and whether a higher limit can be requested.', run: () => {
      const c = assistantContext(st); return { loan: c.loan, limit: c.limit, available: c.available, feePercent: c.feePct, floor: uw.floor, maxShareOfDaySalesPercent: uw.capPct, offers: c.offers, limitYouCanRequestNow: c.limitYouCanRequestNow, newLoansPaused: c.newLoansPaused, note: c.loan ? `${money(c.loan.balanceDue)} due` : `${money(c.available)} available` };
    } },
    test_loan: { about: 'Test a loan on this shop\'s forecast, in normal weeks and with a rain week. Leave amount out to find the safe amount.', props: { amount: { type: 'integer', description: 'Rupees' } }, run: ({ amount }) => testLoan(st, amount) },
    rain_check: { about: 'What a rain week (sales down 40% for 7 days) would do to the CURRENT khata.', run: () => {
      need(); if (!outstanding(st)) return { result: 'No khata is running, so nothing is due', note: 'No khata running' };
      const a = playForward(st, outstanding(st), false, st.loan.days), w = playForward(st, outstanding(st), true, st.loan.days);
      return { balanceDue: outstanding(st), daysToClear: a.days, daysToClearIfRainWeek: w.days, pausedDaysIfRainWeek: w.paused, lowestDayKeptIfRainWeek: w.low, penalty: 0, note: `${a.days} days, ${w.days} with a rain week` };
    } },
    explain_deduction: { about: 'Why a day\'s repayment was that size, for the latest settled days.', run: () => {
      const h = st.history.filter(x => x.action !== 'none').slice(-5).reverse(); if (!h.length) return { days: [], result: 'No repayment has ever been taken from this shop', note: 'No repayments yet' };
      return { floor: uw.floor, days: h.map(x => ({ date: x.date, sales: x.inflow, forecast: x.expected, taken: x.sweep, kept: x.inflow - x.sweep, reason: x.reasonText })), note: `${money(h[0].sweep)} on ${fmtShort(h[0].date)}` };
    } },
    prepare_action: { about: 'Prepare a card for the merchant to approve. Does not execute anything. "loan" needs an amount you have tested.', props: { action: { type: 'string', enum: ['loan', 'prepay', 'limit'] }, amount: { type: 'integer', description: 'Only for loan' } }, required: ['action'], run: ({ action, amount }) => {
      need();
      if (action === 'loan') { const t = testLoan(st, amount); return { prepared: true, waitingForApproval: true, amount: t.amount, fee: t.fee, daysToClear: t.daysToClear, daysToClearIfRainWeek: t.daysToClearIfRainWeek, note: 'Waiting for your approval', card: { action, offerId: t.offerId, product: t.product, amount: t.amount, fee: t.fee, days: t.daysToClear, rainDays: t.daysToClearIfRainWeek, keep: t.lowestDayKeptIfRainWeek, safe: t.withinSafeAmount } }; }
      if (action === 'prepay') { if (!outstanding(st)) throw new Error('There is nothing to prepay'); return { prepared: true, waitingForApproval: true, amount: outstanding(st), note: 'Waiting for your approval', card: { action, amount: outstanding(st) } }; }
      const to = st.cycles > st.limitCycles ? ladderLimit(st, st.cycles) : 0; if (to <= ladderLimit(st)) throw new Error('No higher limit can be requested yet');
      return { prepared: true, waitingForApproval: true, from: ladderLimit(st), to, note: 'Waiting for your approval', card: { action, from: ladderLimit(st), amount: to } };
    } },
  };
}
/** Shops worth a person's attention, by plain rules. */
function attention() {
  return Object.values(store.merchants).map(st => {
    const { m, uw } = M[st.id], why = [], b = st.consent === true && st.ai ? brain(st) : null, last3 = st.history.slice(-3).filter(h => h.action === 'pause').length;
    if (frozen(st)) why.push('Sales under 75% of normal for 8 days: new loans stopped, check if payments moved to another QR');
    if (b && b.shock) why.push(`Sales ${Math.round(b.shock.drop * 100)}% below forecast`);
    if (last3 >= 2) why.push(`Repayment paused on ${last3} of the last 3 days`);
    if (!st.ai && outstanding(st)) why.push('AI is off: a fixed instalment is being taken');
    if (st.consent === false) why.push('Data consent withdrawn');
    return { id: st.id, shop: m.short, band: uw.band, balanceDue: outstanding(st), reasons: why };
  }).filter(x => x.reasons.length).sort((a, b) => b.reasons.length - a.reasons.length || b.balanceDue - a.balanceDue);
}
function riskTools() {
  return {
    portfolio_summary: { about: 'Totals and one line per shop.', run: () => { const p = portfolio(); return { totals: p.kpi, shops: p.rows.map(r => ({ id: r.id, shop: r.shop, band: r.band, limit: r.limit, balanceDue: r.loan && r.loan.status === 'active' ? r.loan.remaining : 0, repaidPercent: r.loan ? Math.round(r.loan.pct * 100) : null, pausedDays: r.loan ? r.loan.paused : 0, consent: r.consent })), note: `${p.kpi.merchants} shops, ${money(p.kpi.outstanding)} outstanding` }; } },
    find_attention: { about: 'Shops that need a person\'s attention now, with reasons.', run: () => { const a = attention(); return { shops: a, note: a.length ? `${a.length} flagged` : 'None flagged' }; } },
    shop_detail: { about: 'One shop: recent settlements, decisions and forecast.', props: { id: { type: 'string', enum: Object.keys(M) } }, required: ['id'], run: ({ id }) => {
      if (!Object.hasOwn(store.merchants, id)) throw new Error('Unknown shop'); const st = store.merchants[id], { m, uw } = M[id], v = view(st);
      return { shop: m.short, category: m.category, score: uw.score, band: uw.band, floor: uw.floor, limit: v.limit, balanceDue: outstanding(st), lastDays: st.history.slice(-7).map(h => ({ date: h.date, sales: h.inflow, forecast: h.expected, taken: h.sweep, reason: h.reasonText || null })), nextDayForecast: v.forecast && v.forecast.days[0].net, newLoansStopped: v.frozen, note: m.short };
    } },
    stress_test: { about: 'Play every running loan forward with a rain week (sales down 40% for 7 days).', run: () => {
      const r = Object.values(store.merchants).filter(st => outstanding(st) && st.ai && st.consent === true).map(st => { const a = playForward(st, outstanding(st), false, st.loan.days), w = playForward(st, outstanding(st), true, st.loan.days); return { shop: M[st.id].m.short, balanceDue: outstanding(st), daysLeft: a.days, daysLeftWithRainWeek: w.days, pausedDays: w.paused, lowestDayKept: w.low, floor: M[st.id].uw.floor }; });
      return { loans: r, note: r.length ? `${r.length} loans replayed` : 'No running loans' };
    } },
    model_evidence: { about: 'Forecast accuracy and the AI-versus-fixed-instalment test, on synthetic data.', run: () => { const { forecast: f, dips, repayment, note } = evidence(); return { forecastErrorPercent: +(f.error * 100).toFixed(1), fourWeekAverageErrorPercent: +(f.error4wk * 100).toFixed(1), dips, repayment, caveat: note, note: `${(f.error * 100).toFixed(1)}% error` }; } },
  };
}
async function askRisk(message, history, onStep, offlineOnly) {
  const tools = riskTools();
  if (agentReady() && !offlineOnly) try { return await runAgent({ system: RISK, tools, context: { role: 'Paytm lending operations', data: 'synthetic' }, message, history, lang: 'en', onStep }); } catch (e) { console.warn('[risk agent] answering offline:', e.message); }
  const steps = [], use = name => { const { note, ...d } = tools[name].run({}); const s = { tool: name, note, ok: true }; steps.push(s); onStep(s); return d; };
  let reply;
  if (/rain|stress|what if|worst/i.test(message)) { const { loans } = use('stress_test'); reply = loans.length ? 'With a rain week, running loans take a little longer:\n' + loans.map(l => `- ${l.shop}: ${l.daysLeft} → ${l.daysLeftWithRainWeek} days left, ${l.pausedDays} paused, lowest day kept ${money(l.lowestDayKept)}`).join('\n') : 'There are no running loans to test yet.'; }
  else if (/accura|model|evidence|proof|forecast/i.test(message)) { const e = use('model_evidence'); reply = `The forecast is off by ${e.forecastErrorPercent}% on days it had not seen, against ${e.fourWeekAverageErrorPercent}% for a 4-week average. This is synthetic data; the pilot must repeat it.`; }
  else { const { shops } = use('find_attention'); use('portfolio_summary'); reply = shops.length ? 'These shops need a look:\n' + shops.map(s => `- ${s.shop}: ${s.reasons.join('; ')}. Balance ${money(s.balanceDue)}`).join('\n') : 'No shop needs attention right now.'; }
  return { reply, steps, card: null, source: 'offline' };
}

/* ------------------------------------------------------------------ portfolio (dashboard) */
function portfolio() {
  const rows = Object.values(store.merchants).map(st => {
    const v = view(st), L = st.loan;
    return { id: st.id, shop: v.merchant.short, owner: v.merchant.owner, icon: v.merchant.icon, city: v.merchant.city, category: v.merchant.category,
      score: v.score.score, band: v.score.band, limit: v.limit, consent: st.consent, day: st.day, scenario: v.scenarioActive ? st.scenario : 'normal',
      loan: L ? { status: L.status, product: L.product, principal: L.principal, remaining: L.remaining, pct: v.loan.pct, paused: L.paused, days: L.days } : null,
      forecast: v.forecast ? { next: v.forecast.days[0], shock: v.forecast.shock } : null,
      last: st.history.length ? st.history[st.history.length - 1] : null, ready: v.offers.filter(o => o.status === 'ready').length,
      disbursed: st.disbursed, collected: st.collected, chats: st.chats };
  });
  const all = Object.values(store.merchants), hist = all.flatMap(s => s.history.filter(h => h.action !== 'none'));
  const byDate = {};
  for (const s of all) for (const h of s.history) { byDate[h.date] ||= { date: h.date, sweep: 0, paused: 0, sales: 0 }; byDate[h.date].sweep += h.sweep; byDate[h.date].sales += h.inflow; if (h.action === 'pause') byDate[h.date].paused++; }
  return {
    aiMode, room: HOSTED ? store.code : null, ai: all.every(s => s.ai), evidence: evidence(), attention: attention(), lastIO: store.lastIO,
    kpi: {
      squeeze: all.reduce((n, s) => n + s.squeeze, 0),
      merchants: all.length, consented: all.filter(s => s.consent === true).length,
      active: all.filter(s => s.loan && s.loan.status === 'active').length, cleared: all.reduce((n, s) => n + s.cycles, 0),
      disbursed: all.reduce((n, s) => n + s.disbursed, 0), outstanding: all.reduce((n, s) => n + outstanding(s), 0),
      collected: all.reduce((n, s) => n + s.collected, 0),
      decisions: hist.length, pausedShare: hist.length ? hist.filter(h => h.action === 'pause').length / hist.length : 0,
      offersReady: rows.reduce((n, r) => n + r.ready, 0), chats: all.reduce((n, s) => n + s.chats, 0),
    },
    rows, daily: Object.values(byDate).sort((a, b) => a.date.localeCompare(b.date)).slice(-30), events: store.events.slice(0, 60),
  };
}
function seedDemo() {
  for (const st of Object.values(store.merchants)) {
    if (st.consent === null) { st.consent = true; emit(st, 'consent', { on: true, note: 'simulated onboarding' }); }
    if (!st.loan && M[st.id].uw.eligible && st.ai) accept(st, 'line', r500(ladderLimit(st) * 0.6));
    for (let i = 0; i < 5; i++) advance(st);
  }
}

/* ------------------------------------------------------------------ HTTP */
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.ico': 'image/x-icon', '.jpg': 'image/jpeg', '.woff2': 'font/woff2', '.pdf': 'application/pdf' };
function send(res, code, obj) { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); }
function raw(req, max = 1e5) {
  return new Promise((ok, bad) => {
    const parts = []; let n = 0;
    req.on('data', c => { n += c.length; if (n > max) { bad(new Error('Request too large')); req.pause(); } else parts.push(c); });
    req.on('end', () => ok(Buffer.concat(parts))); req.on('error', bad);
  });
}
const parse = buf => { try { return (buf.length && JSON.parse(buf)) || {}; } catch { throw new Error('Bad JSON'); } };
const body = async req => parse(await raw(req));
/** Paid AI calls are limited per visitor and per day, so a public link can't run up the bill. */
const hits = new Map(); let dayKey = '', dayCount = 0;
const DAILY = Number(process.env.AI_DAILY_LIMIT) || 1500;
function allowAI(req) {
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress, now = Date.now(), today = new Date().toDateString();
  if (today !== dayKey) { dayKey = today; dayCount = 0; hits.clear(); }
  const list = (hits.get(ip) || []).filter(t => now - t < 60000);
  if (list.length >= 25 || dayCount >= DAILY) return false;
  list.push(now); hits.set(ip, list); dayCount++; return true;
}
const PUBLIC = ['app', 'dashboard', 'shared', 'docs'];
function serveFile(res, rel) {
  const file = path.normalize(path.join(ROOT, decodeURIComponent(rel)));
  if (file !== path.join(ROOT, 'index.html') && !PUBLIC.some(d => file.startsWith(path.join(ROOT, d) + path.sep))) { res.writeHead(404); return res.end('Not found'); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('Not found'); }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' });
    res.end(buf);
  });
}

const server = http.createServer((req, res) => {
  let url; try { url = new URL(req.url, 'http://x'); decodeURIComponent(url.pathname); } catch { res.writeHead(400); return res.end(); }
  if (url.pathname === '/healthz') { res.writeHead(200); return res.end('ok'); }
  if (!url.pathname.startsWith('/api/') && /\.\w+$/.test(url.pathname)) return serveFile(res, url.pathname);
  als.run(roomFor(req, res, url), () => handle(req, res, url));
});
async function handle(req, res, url) {
  const p = url.pathname;
  try {
    if (!p.startsWith('/api/')) {
      if (p === '/') { res.writeHead(302, { location: '/app/' }); return res.end(); }
      if (p === '/console/') { res.writeHead(302, { location: '/console' }); return res.end(); }
      if (p === '/console') return serveFile(res, 'index.html');
      return serveFile(res, p.endsWith('/') ? p + 'index.html' : p);
    }
    if (p === '/api/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
      res.write(': hello\n\n');
      const c = { res, room: store.code, mid: url.searchParams.get('mid') };
      clients.add(c); const hb = setInterval(() => res.write(': ping\n\n'), 20000);
      req.on('close', () => { clients.delete(c); clearInterval(hb); });
      return;
    }
    if (p === '/api/merchants' && req.method === 'GET')
      return send(res, 200, FK.MERCHANTS.map(m => ({ id: m.id, short: m.short, name: m.name, owner: m.owner, icon: m.icon, city: m.city, category: m.category, area: m.area })));
    if (p === '/api/evidence') return send(res, 200, evidence());
    if (p === '/api/v1/settlements' && req.method === 'POST') {
      const buf = await raw(req);
      if (!signed(req, buf)) return send(res, 401, { error: 'Invalid x-signature' });
      const out = integrate(parse(buf)); save(); return send(res, 200, out);
    }
    if (p === '/api/qr') {
      const host = req.headers.host || '', proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0];
      const lan = /^(localhost|127\.)/.test(host) ? lanIp() + ':' + PORT : host;
      const link = `${proto}://${lan}/app/${HOSTED ? '?room=' + store.code : ''}`, q = qrcode(0, 'M'); q.addData(link); q.make();
      return send(res, 200, { link, svg: q.createSvgTag({ cellSize: 4, margin: 8, scalable: true }) });
    }
    if (p === '/api/voice' && req.method === 'POST') {
      if (!allowAI(req)) return send(res, 429, { error: 'Too many requests. Please wait a minute.' });
      return send(res, 200, { text: await transcribe(await raw(req, 5e6), String(req.headers['content-type'] || ''), url.searchParams.get('lang')) });
    }
    if (p === '/api/speech' && req.method === 'POST') {
      const b = await body(req);
      if (!allowAI(req)) return send(res, 429, { error: 'Too many requests' });
      const audio = await speech(String(b.text || '').slice(0, 500), b.lang);
      res.writeHead(200, { 'content-type': 'audio/mpeg', 'cache-control': 'no-store' }); return res.end(audio);
    }
    if (p === '/api/portfolio/ai' && req.method === 'POST') { const b = await body(req); for (const st of Object.values(store.merchants)) { st.ai = !!b.on; emit(st, 'ai', { on: st.ai }); } save(); return send(res, 200, portfolio()); }
    if (p === '/api/portfolio/settle' && req.method === 'POST') {
      const st = store.merchants.dadar, x = nextSettlement(st);
      integrate({ eventId: 'SETL-' + crypto.randomBytes(4).toString('hex'), merchantId: 'dadar', settlementDate: x.date, grossAmount: x.netAmount, refundAmount: 0, txnCount: x.txnCount });
      save(); return send(res, 200, portfolio());
    }
    if (p === '/api/portfolio' && req.method === 'GET') return send(res, 200, portfolio());
    if (p === '/api/portfolio/advance' && req.method === 'POST') { const b = await body(req); for (let i = 0; i < Math.min(30, b.days || 1); i++) for (const st of Object.values(store.merchants)) advance(st); save(); return send(res, 200, portfolio()); }
    if (p === '/api/portfolio/rain' && req.method === 'POST') { for (const st of Object.values(store.merchants)) { st.scenario = 'rain'; st.scenarioFrom = st.day; emit(st, 'scenario', { scenario: 'rain' }); } save(); return send(res, 200, portfolio()); }
    if (p === '/api/portfolio/seed' && req.method === 'POST') { seedDemo(); save(); return send(res, 200, portfolio()); }
    if (p === '/api/portfolio/reset' && req.method === 'POST') { for (const id of Object.keys(M)) store.merchants[id] = freshState(id); store.events = []; store.lastIO = null; save(); return send(res, 200, portfolio()); }
    if (p === '/api/assistant' && req.method === 'POST') {
      const b = await body(req); const st = store.merchants[b.id]; if (!st) return send(res, 404, { error: 'Unknown merchant' });
      const lang = b.lang || st.lang;
      const q = { message: String(b.message || '').slice(0, 500), lang, history: Array.isArray(b.history) ? b.history.slice(-8).map(h => ({ role: h.role, text: String(h.text || '') })) : [] };
      const paid = allowAI(req), tools = saathiTools(st), onStep = step => live(st.id, { type: 'agent_step', ask: String(b.ask || ''), ...step });
      let out;
      if (agentReady() && paid) try {
        const { owner, ...facts } = assistantContext(st); // the owner's name stays on our server
        out = await runAgent({ ...q, system: SAATHI, tools, context: { category: facts.category, city: facts.city, today: facts.today, consent: st.consent === true, aiOn: st.ai, loanBalanceDue: outstanding(st), available: facts.available }, onStep });
      } catch (e) { console.warn('[saathi agent] answering offline:', e.message); }
      out ||= await ask({ ...q, ctx: assistantContext(st), offlineOnly: !paid, tools, onStep });
      st.chats++; save();
      for (const c of clients) if (c.room === store.code && !c.mid) c.res.write(`data: ${JSON.stringify({ id: 'c' + Date.now(), ts: Date.now(), mid: st.id, shop: M[st.id].m.short, type: 'chat', steps: (out.steps || []).length, question: String(b.message || '').slice(0, 120), source: out.source })}\n\n`);
      return send(res, 200, out);
    }
    if (p === '/api/negotiate' && req.method === 'POST') {
      const b = await body(req), st = Object.hasOwn(store.merchants, b.id) ? store.merchants[b.id] : null; if (!st) return send(res, 404, { error: 'Unknown merchant' });
      const plan = negotiationPlan(st, b.amount), out = await negotiate(plan, st.lang, { useAI: allowAI(req), onTurn: t => live(st.id, { type: 'deal_turn', ask: String(b.ask || ''), ...t }) });
      if (!out.final) return send(res, 200, { turns: out.turns, card: null, source: 'offline' });
      const t = out.final.t, a = out.asked;
      emit(st, 'negotiated', { asked: a.amount, agreed: t.amount, turns: out.turns.length }); save();
      return send(res, 200, { turns: out.turns, source: out.source, need: plan.need, asked: { amount: a.amount, fee: a.fee, rainDays: a.rainDays },
        card: { action: 'loan', offerId: t.offerId, product: t.product, amount: t.amount, fee: t.fee, days: t.daysToClear, rainDays: t.daysToClearIfRainWeek, keep: t.lowestDayKeptIfRainWeek, safe: t.withinSafeAmount } });
    }
    if (p === '/api/portfolio/ask' && req.method === 'POST') {
      const b = await body(req), history = Array.isArray(b.history) ? b.history.slice(-6).map(h => ({ role: h.role, text: String(h.text || '') })) : [];
      return send(res, 200, await askRisk(String(b.message || '').slice(0, 500), history, step => live(null, { type: 'risk_step', ask: String(b.ask || ''), ...step }), !allowAI(req)));
    }
    const mm = p.match(/^\/api\/state\/([a-z0-9-]+)(?:\/([a-z]+))?$/);
    if (mm) {
      const st = store.merchants[mm[1]]; if (!st) return send(res, 404, { error: 'Unknown merchant' });
      const action = mm[2];
      if (!action && req.method === 'GET') return send(res, 200, view(st));
      if (req.method !== 'POST') return send(res, 405, { error: 'Use POST' });
      const b = await body(req);
      if (action === 'advance') for (let i = 0; i < Math.min(30, b.days || 1); i++) advance(st);
      else if (action === 'accept') accept(st, b.offerId, b.amount);
      else if (action === 'prepay') prepay(st);
      else if (action === 'limit') requestLimit(st);
      else if (action === 'consent') { st.consent = !!b.on; emit(st, 'consent', { on: st.consent }); }
      else if (action === 'lang') { if (['mr', 'hi', 'kn', 'en'].includes(b.lang)) st.lang = b.lang; }
      else if (action === 'scenario') { if (SCEN[b.scenario]) { st.scenario = b.scenario; st.scenarioFrom = st.day; emit(st, 'scenario', { scenario: b.scenario }); } }
      else if (action === 'reset') { store.merchants[st.id] = freshState(st.id); save(); return send(res, 200, view(store.merchants[st.id])); }
      else return send(res, 404, { error: 'Unknown action' });
      save(); return send(res, 200, view(st));
    }
    send(res, 404, { error: 'Not found' });
  } catch (e) {
    if (!res.headersSent) send(res, 400, { error: e.message });
  }
}

const lanIps = () => Object.values(os.networkInterfaces()).flat().filter(i => i && i.family === 'IPv4' && !i.internal).map(i => i.address);
const lanIp = () => { const a = lanIps(); return a.find(i => i.startsWith('192.168.')) || a.find(i => i.startsWith('10.')) || a[0] || 'localhost'; };
server.listen(PORT, '0.0.0.0', () => {
  const ips = lanIps();
  console.log(`\n  Flexi-Khata is running  (assistant: ${{ openai: 'OpenAI', claude: 'Claude', offline: 'offline mode' }[aiMode]})\n`);
  console.log(`  On this computer:  http://localhost:${PORT}/app/      dashboard: http://localhost:${PORT}/dashboard/`);
  for (const ip of ips) console.log(`  On your phone:     http://${ip}:${PORT}/app/      (same Wi-Fi)`);
  console.log('');
});
