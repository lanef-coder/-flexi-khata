// Flexi-Khata backend: Node server for the merchant app (/app), the Paytm-team dashboard (/dashboard),
// the pitch console (/console), a JSON + SSE API and the settlement integration endpoint (/api/v1/settlements).
// Every demo "room" has its own shops, so visitors to a public link don't disturb each other.
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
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
import { DEMO, seedPayees, guard, checkNewPayee } from './pay.mjs';
import { TAGS, advise, checkReason, explainSkip, explainSkipAI, readAnswer } from './today.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..');
const FK = globalThis.FK;

const PORT = Number(process.env.PORT) || 8080;
const DATA_FILE = process.env.DATA_FILE || path.join(ROOT, 'data', 'state.json');
const MAX_DAY = 110;
// How long the merchant has to answer tonight's alert before the payment goes through: 3 to 4 hours.
const ALERT_MS = FK.clamp(Number(process.env.ALERT_HOURS) || 4, 3, 4) * 3600e3, REMIND = [ALERT_MS / 2, 30 * 60e3];
const MAX_SKIPS = 3; // skips in a row before new lending stops and the lending team is told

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
  return { id, day: 0, scenario: 'normal', scenarioFrom: 0, ai: true, consent: null, lang: M[id].m.lang, loan: null, due: null, loans: [],
    cycles: 0, limitCycles: 0, history: [], notifications: [], audit: [], seen: [], taken: [], disbursed: 0, collected: 0, chats: 0, squeeze: 0, payees: seedPayees(id), txns: [], blocked: 0 };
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
/** Sends an event to open screens, and keeps the last ones for screens whose live connection is blocked (they ask /api/events/since). `to`: shop ids, null = dashboard. */
const recent = new WeakMap(), polled = new WeakMap();
const recentOf = () => { const k = als.getStore(); if (!recent.has(k)) recent.set(k, { n: 0, list: [] }); return recent.get(k); };
function push(to, data) {
  const q = recentOf(); q.list.push({ n: ++q.n, to, data }); if (q.list.length > 200) q.list.shift();
  for (const c of clients) if (c.room === store.code && to.includes(c.mid || null)) c.res.write(`data: ${JSON.stringify(data)}\n\n`);
}
let securePort = null; // set once the local https server is up
function emit(st, type, data = {}) {
  const { m } = M[st.id];
  const ev = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), ts: Date.now(), mid: st.id, shop: m.short,
    owner: m.owner, city: m.city, day: st.day, date: iso(dateOf(st.day)), type, ...data };
  st.notifications.unshift(ev); st.notifications.length = Math.min(st.notifications.length, 40);
  store.events.unshift(ev); store.events.length = Math.min(store.events.length, 300);
  push([st.id, null], ev);
  return ev;
}

/** Short-lived progress message: not stored. mid = one shop's app; null = dashboards. */
function live(mid, data) { push([mid], { mid, ...data }); }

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
const skipHold = st => !!outstanding(st) && (st.loan.inRow || 0) >= MAX_SKIPS;
function available(st) { return frozen(st) || skipHold(st) ? 0 : Math.max(0, ladderLimit(st) - outstanding(st)); }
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
  if (!uw.eligible || st.consent !== true || !st.ai || frozen(st) || skipHold(st)) return [];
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
  if (!st.ai) return [{ icon: 'off', title: 'AI is off', text: 'Flexi-Khata cannot run without it: no forecast, no offers and no repayment decision.' }];
  const names = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const best = uw.dowIdx.indexOf(Math.max(...uw.dowIdx)), worst = uw.dowIdx.indexOf(Math.min(...uw.dowIdx));
  const out = [];
  const L = st.loan && st.loan.status === 'active' ? st.loan : null;
  if (L) out.push({ icon: 'cal', title: `Clear in about ${Math.max(1, Math.round(L.remaining / avgSweep(st)))} days`, text: 'At your usual sales pace. Slow days only make it a little longer, with no penalty.' });
  const next = offers(st).find(o => o.status === 'ready' || o.status === 'upcoming');
  if (next) out.push({ icon: 'spark', title: next.status === 'ready' ? `${next.product} ready now` : `${next.product} from ${fmtShort(next.date)}`, text: next.title });
  if (b.shock) out.push({ icon: 'down', title: `Sales dip detected: ${Math.round(b.shock.drop * 100)}% below forecast`, text: 'Repayment drops to the minimum share, or ₹0 below your floor.' });
  out.push({ icon: 'forecast', title: `Next day’s sales: about ₹${b.fc[0].net.toLocaleString('en-IN')}`, text: `Likely between ₹${b.fc[0].lo.toLocaleString('en-IN')} and ₹${b.fc[0].hi.toLocaleString('en-IN')}, learned from your last ${b.model.n} days.` });
  out.push({ icon: 'up', title: `${names[best]} is your best day`, text: `${uw.dowIdx[best].toFixed(2)}× an average day. ${names[worst]} is the slowest (${uw.dowIdx[worst].toFixed(2)}×), so we take less on ${names[worst]}s.` });
  if (uw.refundRate < 0.01) out.push({ icon: 'shield', title: 'Very few refunds', text: `Only ${(uw.refundRate * 100).toFixed(1)}% of sales were refunded. That helps your score.` });
  out.push({ icon: 'trophy', title: `Clear a khata, then ask for ₹${ladderLimit(st, st.cycles + 1).toLocaleString('en-IN')}`, text: `Each cleared khata lets you request a higher limit and lowers the fee by 0.25%.` });
  return out;
}
const fmtShort = s => new Date(s + 'T00:00:00').toLocaleDateString('en-IN', { day: '2-digit', month: 'short' });

function view(st) {
  const { m, uw } = M[st.id], b = brain(st);
  const L = st.loan;
  return {
    frozen: frozen(st), skipHold: skipHold(st), due: dueView(st), securePort, ai: st.ai, squeeze: st.squeeze, nextLimit: st.ai && st.cycles > st.limitCycles && ladderLimit(st, st.cycles) > ladderLimit(st) ? ladderLimit(st, st.cycles) : null,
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
    payees: payeeView(st), blocked: st.blocked, tonight: tonight(st), offers: offers(st), insights: insights(st), notifications: st.notifications.slice(0, 20),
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
  bill_due: 'Supplier bill due next day: smaller share', on_plan: 'On plan for the target payoff day', strong_day: 'Strong day: full share',
};
/* ------------------------------------------------------------------ today's payment: alert, 4 hours to answer, then paid or carried over */
/** What the AI would take on a day: its own share for that day plus anything carried over, never going below the floor. */
function plan(st, inflow, balance, carry, next, loanDay, shock, billDue) {
  const { uw } = M[st.id], dec = FK.decideSweep({ inflow, floor: uw.floor, avg: uw.avg, capPct: uw.capPct, remaining: Math.max(0, balance - carry), next, loanDay, shock, billDue });
  const base = dec.sweep, amount = dec.action === 'pause' ? 0 : Math.min(base + carry, inflow - uw.floor, balance);
  return { base, carry, amount, left: base + carry - amount, keep: inflow - amount, reason: dec.reason };
}
/** The forecast for the next day's payment, given the balance and what is carried over. */
function nextPlan(st, balance, carry) {
  const { m } = M[st.id], b = brain(st);
  return { sales: b.fc[0].net, ...plan(st, b.fc[0].net, balance, carry, b.fc.slice(1), st.loan ? st.loan.days : 0, b.shock, b.fc[1].date.getDay() === m.restockDow) };
}
/** Facts behind the alert, and the AI's advice: pay today, or is skipping fine? */
function dueFacts(st, p, inflow) {
  const { m, uw } = M[st.id], L = st.loan, billTomorrow = dateOf(st.day).getDay() === m.restockDow, usual = Math.round(uw.avg * uw.dowIdx[dateOf(st.day - 1).getDay()]);
  const skip = nextPlan(st, L.remaining, p.amount + p.left), gap = Math.round((inflow / usual - 1) * 100), spills = skip.left > 0;
  const [advice, because] = spills ? ['pay', 'tomorrow_weak'] : billTomorrow ? ['pay', 'bill'] : gap <= -20 && skip.sales > inflow ? ['skip', 'low_today'] : ['pay', 'on_track'];
  return { sales: inflow, usual, gap, amount: p.amount, base: p.base, carry: p.carry, keep: p.keep, floor: uw.floor, billTomorrow, nextSales: skip.sales, nextIfSkip: skip.amount, nextKeep: skip.keep, spills, advice, because };
}
const todayRec = st => st.due && st.history.find(h => h.day === st.due.day);
/** Ends today's payment. how: approved (tapped Pay), auto (no answer in time) or skip. */
function resolveDue(st, how, tag, said) {
  const D = st.due, L = st.loan, rec = todayRec(st), { uw } = M[st.id];
  if (!D || D.status !== 'pending') throw new Error('There is no payment waiting for an answer.');
  rec.how = how; D.answeredAt = Date.now();
  if (how === 'skip') {
    L.carry = D.amount + D.left; L.skipped = (L.skipped || 0) + 1; L.inRow = (L.inRow || 0) + 1;
    D.status = 'skipped'; D.tag = tag; D.facts.skipsInRow = L.inRow;
    Object.assign(rec, { action: 'skip', sweep: 0, rate: 0, remaining: L.remaining, tag, said: said || undefined, supported: checkReason(tag, D.facts), reasonText: 'Skipped by the merchant: added to the next day' });
    st.audit.push({ ts: Date.now(), type: 'skip', day: D.day, amount: D.amount, tag, channel: said ? 'voice or text' : 'app' });
    return emit(st, 'skip', { amount: D.amount, carry: L.carry, tag, supported: rec.supported, inRow: L.inRow, next: D.facts.nextIfSkip });
  }
  D.status = 'paid'; L.carry = D.left; L.inRow = 0;
  allocate(L, D.amount); L.remaining -= D.amount; L.paid += D.amount; st.collected += D.amount;
  Object.assign(rec, { action: 'sweep', sweep: D.amount, rate: D.amount / D.inflow, remaining: L.remaining, reasonText: D.carry ? 'Includes an amount carried over' : REASON[D.reason] });
  emit(st, 'sweep', { inflow: D.inflow, sweep: D.amount, rate: rec.rate, floor: uw.floor, remaining: L.remaining, reason: rec.reasonText, how, carried: D.carry });
  if (L.remaining <= 0) {
    L.status = 'closed'; L.closedDay = D.day; st.cycles++;
    emit(st, 'closed', { amount: L.repayable, days: L.days, paused: L.paused, newLimit: ladderLimit(st, st.cycles) });
  }
}
/** The merchant changed their mind while the window is still open. */
function undoSkip(st) {
  const D = st.due, L = st.loan;
  if (!D || D.status !== 'skipped' || Date.now() > D.deadline || !outstanding(st)) throw new Error('This can no longer be changed. The amount is added to the next day.');
  L.carry = D.carry; L.skipped--; L.inRow--; D.status = 'pending'; delete D.tag; delete D.note; delete D.facts.skipsInRow;
  const rec = todayRec(st); Object.assign(rec, { action: 'pending', remaining: null, reasonText: null }); delete rec.tag; delete rec.said; delete rec.supported; delete rec.how;
}
function dueView(st) {
  const D = st.due; if (!D || !st.loan) return null;
  return { day: D.day, date: D.date, status: D.status, amount: D.amount, base: D.base, carry: D.carry, inflow: D.inflow, keep: D.inflow - D.amount, tag: D.tag || null, advice: D.facts.advice,
    leftMs: Math.max(0, D.deadline - Date.now()), windowMs: ALERT_MS, saathi: D.status === 'skipped' ? (D.note && D.note.lang === st.lang ? D.note : explainSkip(st.lang, D.facts, D.tag)) : advise(st.lang, D.facts) };
}
/** Runs all the time: payments with no answer go through at the deadline, and the alert rings again before it. */
setInterval(() => {
  for (const room of rooms.values()) als.run(room, () => {
    for (const st of Object.values(room.merchants)) {
      const D = st.due; if (!D || D.status !== 'pending') continue;
      const left = D.deadline - Date.now();
      try {
        if (left <= 0) { resolveDue(st, 'auto'); save(); }
        else if (D.reminded < REMIND.length && left <= REMIND[D.reminded]) { while (D.reminded < REMIND.length && left <= REMIND[D.reminded]) D.reminded++; live(st.id, { type: 'due_reminder', amount: D.amount, minutes: Math.round(left / 60e3) }); save(); }
      } catch (e) { console.warn('[today]', e.message); }
    }
  });
}, 2000).unref();

/** The one path every settlement takes, whether from the demo buttons or the integration API.
    ask = true: the merchant gets the alert and the payment waits. ask = false: days are skipped over, as if nobody answered. */
function processSettlement(st, ev, ask = false) {
  if (st.due && st.due.status === 'pending') resolveDue(st, 'auto'); // a new day means the old window is over
  const { m, uw } = M[st.id], d = st.day, inflow = ev.netAmount, L = st.loan, before = brain(st);
  const readyBefore = new Set(offers(st).filter(o => o.status === 'ready').map(o => o.id));
  const rec = { day: d, date: ev.date, inflow, expected: before.fc[0].net, txns: ev.txnCount, tags: ev.tags || [], action: 'none', sweep: 0, rate: 0, remaining: null };
  st.history.push(rec); st.day++; st.due = null; // today's sales are now known, so the model re-learns from them
  const b = brain(st);
  if (L && L.status === 'active') {
    if (st.fixed) { // only for the comparison in evidence(): an ordinary fixed daily instalment
      const sweep = Math.min(inflow, Math.ceil(L.repayable / 45), L.remaining);
      Object.assign(rec, { action: 'sweep', sweep, rate: sweep / inflow, reasonText: 'Fixed instalment' });
      allocate(L, sweep); L.remaining -= sweep; L.paid += sweep; L.days++; rec.remaining = L.remaining; if (L.remaining <= 0) { L.status = 'closed'; st.cycles++; }
    } else if (!st.ai) { // no AI, no decision: nothing may be collected
      Object.assign(rec, { action: 'hold', remaining: L.remaining, reasonText: 'AI is off: nothing can be decided, so nothing is collected' });
      emit(st, 'hold', { remaining: L.remaining });
    } else {
      const p = plan(st, inflow, L.remaining, L.carry || 0, b.fc, L.days, b.shock, dateOf(st.day).getDay() === m.restockDow);
      L.days++;
      if (p.amount <= 0) {
        Object.assign(rec, { action: 'pause', remaining: L.remaining, reasonText: REASON.below_floor }); L.paused++;
        emit(st, 'pause', { inflow, sweep: 0, floor: uw.floor, remaining: L.remaining, reason: rec.reasonText });
      } else {
        rec.action = 'pending';
        const at = Date.now(); st.due = { day: d, date: ev.date, ...p, inflow, status: 'pending', at, deadline: at + ALERT_MS, reminded: 0, facts: dueFacts(st, p, inflow) };
        if (ask) emit(st, 'due', { amount: p.amount, carry: p.carry, inflow, advice: st.due.facts.advice, hours: ALERT_MS / 3600e3 }); else resolveDue(st, 'auto');
      }
    }
  }
  if (b.shock && !before.shock && st.ai && st.consent === true) emit(st, 'dip', { drop: Math.round(b.shock.drop * 100) });
  if (!b.shock) st.taken = st.taken.filter(x => x !== 'cushion');
  for (const o of offers(st)) if (o.status === 'ready' && !readyBefore.has(o.id))
    emit(st, 'offer_ready', { offerId: o.id, product: o.product, amount: o.amount, fee: o.fee, title: o.title });
  return rec;
}
function advance(st, ask) { if (st.day < MAX_DAY) processSettlement(st, nextSettlement(st), ask); }
const phoneOpen = st => [...clients].some(c => c.room === store.code && c.mid === st.id) || Date.now() - ((polled.get(als.getStore()) || {})[st.id] || 0) < 6000;

/* ------------------------------------------------------------------ integration: settlement event in, split instruction out */
function integrate(body) {
  const st = Object.hasOwn(store.merchants, body.merchantId) ? store.merchants[body.merchantId] : null;
  if (!st) throw new Error('Unknown merchantId');
  if (!body.eventId || typeof body.eventId !== 'string') throw new Error('eventId is required');
  const dup = st.seen.find(x => x.id === body.eventId);
  if (dup) return { ...splitFor(st, dup), duplicate: true }; // same event again: the latest state of that payment, never a second one
  const today = iso(dateOf(st.day)), gross = Number(body.grossAmount), refunds = Number(body.refundAmount || 0);
  if (body.settlementDate !== today) throw new Error(`Expected settlementDate ${today} for this merchant`);
  if (!(gross > 0) || !(refunds >= 0) || refunds >= gross || gross > 1e7) throw new Error('grossAmount and refundAmount are not valid');
  if (st.day >= MAX_DAY) throw new Error('End of the demo calendar');
  const net = Math.max(1, Math.round(gross - refunds)), loanId = st.loan && st.loan.status === 'active' ? st.loan.id : null;
  const day = st.day; processSettlement(st, { date: today, netAmount: net, txnCount: Math.max(1, Math.round(Number(body.txnCount) || 1)) }, true);
  const ev = { id: body.eventId, day, date: today, net, loanId }, out = splitFor(st, ev);
  st.seen.push(ev); st.seen = st.seen.slice(-200);
  store.lastIO = { in: body, mid: st.id, ev };
  return out;
}
/** The split for one settlement event. While the merchant can still answer, the loan share is held, not collected. */
function splitFor(st, ev) {
  const rec = st.history.find(h => h.day === ev.day) || { action: 'none', sweep: 0, remaining: null }, waiting = rec.action === 'pending', D = waiting ? st.due : null;
  return { eventId: ev.id, merchantId: st.id, settlementDate: ev.date, loanId: ev.loanId, status: waiting ? 'AWAITING_MERCHANT' : 'FINAL',
    decision: { action: rec.action, answeredBy: rec.how === 'auto' ? 'no answer in time' : rec.how ? 'merchant' : null, reason: waiting ? 'Alert sent. Paid automatically if there is no answer' : rec.reasonText || 'No active loan', skipReason: rec.tag || null, forecastForToday: st.ai ? rec.expected : null },
    ...(waiting ? { respondBy: new Date(D.deadline).toISOString(), held: D.amount } : {}),
    split: [{ to: 'MERCHANT_BANK_ACCOUNT', amount: ev.net - rec.sweep - (waiting ? D.amount : 0) }, ...(waiting ? [{ to: 'HELD_UNTIL_ANSWER', amount: D.amount, loanId: ev.loanId }] : rec.sweep ? [{ to: 'NBFC_COLLECTION_ACCOUNT', amount: rec.sweep, loanId: ev.loanId }] : [])],
    balanceDue: waiting ? st.loan.remaining : rec.remaining, modelVersion: 'fk-forecast-1' };
}
function signed(req, buf) {
  const secret = process.env.INTEGRATION_SECRET;
  if (!secret) return true; // demo mode
  const want = crypto.createHmac('sha256', secret).update(buf).digest(), got = Buffer.from(String(req.headers['x-signature'] || ''), 'hex');
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

/* ------------------------------------------------------------------ evidence: accuracy, and AI vs a fixed instalment */
// These tests take seconds and would block a small server, so the result is kept in a file and reused only while the code is unchanged.
const EVIDENCE_FILE = path.join(ROOT, 'shared', 'evidence.json');
const codeKey = () => { const h = crypto.createHash('sha256'); for (const f of ['shared/engine.js', 'shared/forecast.js', 'server/pay.mjs', 'server/server.mjs']) h.update(fs.readFileSync(path.join(ROOT, f), 'utf8').replace(/\r\n/g, '\n')); return h.digest('hex'); };
let evidenceMemo;
function evidence() {
  if (evidenceMemo) return evidenceMemo;
  if (process.env.EVIDENCE_FRESH !== '1') try { const saved = JSON.parse(fs.readFileSync(EVIDENCE_FILE, 'utf8')); if (saved.key === codeKey()) return evidenceMemo = saved.result; } catch { /* no saved result: run the tests */ }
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
    accept(st, 'line', Math.floor(ladderLimit(st) / 500) * 500); st.scenario = 'rain'; st.scenarioFrom = 7; st.fixed = !ai;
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

/* ------------------------------------------------------------------ purpose-locked credit: the money goes to a supplier or an employee */
const payeeOf = (st, id) => { const x = st.payees.find(q => q.id === id); if (!x) throw new Error('Choose who to pay. Credit can only go to a verified supplier or an employee.'); return x; };
const today = st => iso(dateOf(st.day));
const refNo = () => 'FKP' + crypto.randomBytes(5).toString('hex').toUpperCase();
const addDaysIso = (s, k) => iso(FK.addDays(new Date(s + 'T00:00:00'), k));
const guardFor = (st, payee, amount, bill) => guard({ lang: st.lang, shopId: st.id, payee, amount, bill, live: st.txns, past: DEMO.shops[st.id].transactions, today: today(st), addDays: addDaysIso });
/** The cheapest credit that may be used for this payee: stock offers are for suppliers, not salaries. */
function cheapest(st, payee, amount) {
  return offers(st).filter(o => o.status === 'ready' && o.amount >= amount && o.feePct < feeFor(st, 'line') && (payee.kind === 'supplier' || o.kind === 'cushion')).sort((a, b) => a.feePct - b.feePct)[0] || null;
}
/** Everything the merchant sees before paying: the check, the cost and the time to clear. Moves nothing. */
function quote(st, payeeId, amountIn, bill) {
  if (st.consent !== true) throw new Error('Turn on data consent first.'); if (!st.ai) throw new Error('AI is off, so credit is not available.');
  const payee = payeeOf(st, payeeId), amount = Math.round(Number(amountIn) || 0), avail = available(st);
  if (amount < 500) throw new Error('The smallest payment is ₹500.'); if (amount > avail) throw new Error(`Your credit limit has ₹${avail.toLocaleString('en-IN')} left.`);
  const g = guardFor(st, payee, amount, bill), o = cheapest(st, payee, amount), feePct = o ? o.feePct : feeFor(st, 'line'), fee = Math.round(amount * feePct);
  const days = playForward(st, amount + fee + outstanding(st), false, st.loan && st.loan.status === 'active' ? st.loan.days : 0).days;
  return { payee: payeeId, amount, guard: g, offerId: o ? o.id : 'line', product: o ? o.product : PRODUCT.line.name, fee, feePct, total: amount + fee, days, apr: +(fee / amount * 365 / Math.max(5, days) * 100).toFixed(1) };
}
function pay(st, b) {
  const payee = payeeOf(st, b.payeeId), amount = Math.round(Number(b.amount) || 0), bill = String(b.bill || '').trim().slice(0, 30), q = quote(st, b.payeeId, amount, bill);
  if (!q.guard.ok) { block(st, payee.name, amount, q.guard.code); throw new Error(`${q.guard.fact} ${q.guard.decision}`); }
  const asked = b.offerId && b.offerId !== 'line' && offers(st).find(o => o.id === b.offerId && o.status === 'ready' && o.amount >= amount && (payee.kind === 'supplier' || o.kind === 'cushion'));
  const ref = refNo(), d = accept(st, asked ? b.offerId : q.offerId, amount, payee);
  const t = { id: ref, ts: Date.now(), date: today(st), time: new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' }), type: payee.kind === 'staff' ? 'salary' : 'supplier', payeeId: payee.id, name: payee.name, note: payee.role, upi: payee.upi, amount, fee: d.fee, dir: 'out', via: 'credit', ...(bill ? { bill } : {}) };
  st.txns.push(t); if (!payee.usual) payee.usual = 0;
  const other = payee.mid && store.merchants[payee.mid];
  if (other) { other.txns.push({ ...t, type: 'received', dir: 'in', via: 'paytm', payeeId: undefined, upi: undefined, fee: undefined, from: st.id, name: M[st.id].m.name, note: 'Payment from a Paytm merchant' }); emit(other, 'received', { amount, from: M[st.id].m.name, ref }); }
  return { ref, payee: payee.name, amount };
}
function block(st, name, amount, code) { st.blocked++; emit(st, 'blocked', { name, amount: amount || null, code }); }
async function addPayee(st, b, useAI) {
  const { m } = M[st.id];
  try { const x = await checkNewPayee({ shopId: st.id, owner: m.owner, category: m.category, payees: st.payees, body: b, useAI }); if (st.payees.some(q => q.upi === x.upi)) throw new Error('This person or shop is already in your list.'); st.payees.push(x); emit(st, 'payee', { name: x.name, kind: x.kind }); return x.id; }
  catch (e) { if (e.blocked) { block(st, e.name2, 0, 'payee'); save(); } throw e; }
}
function payeeView(st) {
  const past = DEMO.shops[st.id].transactions, month = today(st).slice(0, 7);
  return st.payees.map(x => { const t = past.concat(st.txns).filter(q => q.payeeId === x.id && q.dir === 'out' && q.date <= today(st)), last = t[t.length - 1]; return { ...x, paidThisMonth: t.filter(q => q.date.slice(0, 7) === month).reduce((s, q) => s + q.amount, 0), last: last ? { date: last.date, amount: last.amount } : null }; });
}
/** One list of every movement of money: QR settlements, supplier and salary payments, money from other shops, loan payments. Newest first. */
function transactions(st) {
  const qr = (date, net, count) => ({ id: 'QR' + date.replace(/-/g, ''), date, time: '21:30', type: 'qr', name: 'QR sales', note: `${count} customer payments`, amount: net, dir: 'in', via: 'paytm' });
  const list = DEMO.shops[st.id].transactions.map(t => ({ ...t, o: 0 }));
  for (const h of M[st.id].hist) list.push({ ...qr(h.iso, h.net, h.txns), o: 1 });
  for (const h of st.history) { list.push({ ...qr(h.date, h.inflow, h.txns), o: 2 }); if (h.sweep > 0) list.push({ id: 'LP' + h.date.replace(/-/g, ''), date: h.date, time: '21:45', type: 'repay', name: 'Loan payment', note: h.how === 'approved' ? 'You approved it' : 'Paid automatically', amount: h.sweep, dir: 'out', via: 'settlement', o: 3 }); }
  for (const t of st.txns) list.push({ ...t, o: 1 });
  return list.sort((a, b) => b.date.localeCompare(a.date) || b.o - a.o || (b.ts || 0) - (a.ts || 0) || b.time.localeCompare(a.time)).map(({ o, ts, ...t }) => t);
}

function accept(st, offerId, amountIn, payee) {
  if (st.consent !== true) throw new Error('Consent is needed before any credit.');
  if (!st.ai) throw new Error('AI is off, so there is no pre-approved limit.');
  const kind = offerId === 'line' ? 'line' : (offers(st).find(o => o.id === offerId && o.status === 'ready') || {}).kind;
  if (!kind) throw new Error('This offer is not available right now.');
  const avail = available(st), amount = Math.round(Number(amountIn) || 0);
  if (amount < 500 || amount > avail) throw new Error(`Choose an amount between ₹500 and ₹${avail.toLocaleString('en-IN')}.`);
  const feePct = feeFor(st, kind), fee = Math.round(amount * feePct);
  if (st.loan && st.loan.status === 'active') {
    const L = st.loan; L.principal += amount; L.fee += fee; L.repayable += amount + fee; L.remaining += amount + fee; L.topups++;
  } else {
    st.loan = { id: 'FK' + Date.now().toString(36).toUpperCase(), product: PRODUCT[kind].name, kind, lender: 'Partner NBFC Ltd. (RE)',
      principal: amount, fee, repayable: amount + fee, remaining: amount + fee, paid: 0, startDay: st.day, days: 0, paused: 0, topups: 0,
      status: 'active', cycle: st.cycles + 1 };
    st.loans.push(st.loan.id);
  }
  (st.loan.drawdowns ||= []).push({ id: st.loan.id + '-' + (st.loan.topups + 1), product: PRODUCT[kind].name, principal: amount, fee, remaining: amount + fee, startDay: st.day, paidTo: payee ? payee.name : null });
  if (offerId !== 'line') st.taken.push(offerId);
  st.disbursed += amount;
  return emit(st, 'disbursed', { payee: payee ? payee.name : '', kind: payee ? payee.kind : '', offerId, product: PRODUCT[kind].name, amount, fee, remaining: st.loan.remaining });
}

function prepay(st) {
  const L = st.loan;
  if (!L || L.status !== 'active') throw new Error('There is nothing to prepay.');
  if (st.due && st.due.status === 'pending') { Object.assign(todayRec(st), { action: 'none' }); st.due = null; }
  const amount = L.remaining; L.carry = 0; allocate(L, amount); L.paid += amount; st.collected += amount; L.remaining = 0; L.status = 'closed'; L.closedDay = st.day; st.cycles++;
  st.txns.push({ id: refNo(), ts: Date.now(), date: today(st), time: new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' }), type: 'repay', name: 'Loan closed early', note: 'Paid by UPI', amount, dir: 'out', via: 'upi' });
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
    todaysPayment: st.due && st.due.status === 'pending' ? { amount: st.due.amount, waitingForAnswer: true, tomorrowIfSkipped: st.due.facts.nextIfSkip } : null,
    newLoansPaused: v.skipHold ? 'Three payments were skipped in a row, so new loans wait until the next payment' : v.frozen ? 'Sales have been low for over a week, so new loans are paused until they recover' : null,
    limitYouCanRequestNow: v.nextLimit,
    bestWeekday: insights(st).find(i => i.icon === 'up')?.title,
  };
}

/* ------------------------------------------------------------------ agent tools: read, test, prepare. Never execute. */
const money = v => '₹' + Math.round(v).toLocaleString('en-IN');
/** Plays a balance forward on the FORECAST (never the simulator's future), with an optional rain week of -40% from day 3. */
function playForward(st, balance, rain, loanDay = 0) { let carry = st.loan && st.loan.status === 'active' ? st.loan.carry || 0 : 0;
  const { m, uw } = M[st.id], b = brain(st), fc = FK.predict(b.model, 150, { shock: b.shock });
  let left = balance, paused = 0, low = Infinity, d = 0;
  for (; left > 0 && d < 120; d++) {
    const inflow = Math.round(fc[d].net * (rain && d >= 2 && d < 9 ? SCEN.rain : 1));
    const r = FK.decideSweep({ inflow, floor: uw.floor, avg: uw.avg, capPct: uw.capPct, remaining: Math.max(0, left - carry), next: fc.slice(d + 1), loanDay: loanDay + d, shock: rain && d >= 3 && d < 9 ? { drop: 0.4 } : null, billDue: fc[d + 1].date.getDay() === m.restockDow });
    const take = r.action === 'pause' ? 0 : Math.min(r.sweep + carry, inflow - uw.floor, left); carry = r.action === 'pause' ? carry : r.sweep + carry - take;
    if (r.action === 'pause') paused++;
    left -= take; low = Math.min(low, inflow - take);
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
  const L = st.loan && st.loan.status === 'active' ? st.loan : null, b = brain(st);
  if (!L) return { sales: b.fc[0].net, khata: 0, keep: b.fc[0].net, carry: 0, reason: null };
  const p = nextPlan(st, L.remaining, L.carry || 0); return { sales: p.sales, khata: p.amount, keep: p.keep, carry: p.carry, reason: REASON[p.reason] };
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
    todays_payment: { about: "Today's loan payment that is waiting for the merchant's answer: the amount, what they keep, Saathi's advice, and what happens tomorrow if they skip.", run: () => {
      need(); const D = st.due; if (!D) return { result: 'No payment is waiting for an answer', note: 'Nothing waiting' }; const f = D.facts;
      return { status: D.status, amount: D.amount, ofWhichCarriedOver: D.carry, salesToday: f.sales, usualForThisDay: f.usual, percentVsUsual: f.gap, keepIfPaid: f.keep, advice: f.advice, supplierBillUsuallyTomorrow: f.billTomorrow,
        ifSkipped: { movedToTomorrow: D.amount, tomorrowPayment: f.nextIfSkip, tomorrowKeep: f.nextKeep, mayNotCoverEverything: f.spills, penalty: 0 }, minutesLeftToAnswer: Math.max(0, Math.round((D.deadline - Date.now()) / 60e3)), note: `${money(D.amount)} today, ${money(f.nextIfSkip)} tomorrow if skipped` };
    } },
    list_payees: { about: 'People and shops the merchant can pay with credit: suppliers and employees, with usual amount, salary and what was paid this month.', run: () => {
      need(); return { rule: 'Credit can only go to a verified supplier or an employee, never to the owner', payees: payeeView(st).map(x => ({ id: x.id, kind: x.kind, name: x.name, role: x.role, usualAmount: x.usual || null, salary: x.salary || null, paidThisMonth: x.paidThisMonth, lastPaid: x.last })), available: available(st), note: `${st.payees.length} people and shops` };
    } },
    recent_transactions: { about: 'Money in and out: QR settlements, supplier payments, salaries, money from other shops and loan payments.', props: { type: { type: 'string', enum: ['all', 'supplier', 'salary', 'received', 'repay'] }, days: { type: 'integer' } }, run: ({ type = 'all', days = 30 }) => {
      if (st.consent !== true) throw new Error('Data consent is off'); const k = Math.min(90, Math.max(1, days | 0)), from = addDaysIso(today(st), -k), t = transactions(st).filter(x => x.date >= from && (type === 'all' ? x.type !== 'qr' : x.type === type)), sum = d => t.filter(x => x.dir === d).reduce((s, x) => s + x.amount, 0);
      return { days: k, count: t.length, totalOut: sum('out'), totalIn: sum('in'), latest: t.slice(0, 8).map(x => ({ date: x.date, name: x.name, type: x.type, amount: x.amount, paidWith: x.via })), note: `${t.length} transactions, ${k} days` };
    } },
    explain_deduction: { about: 'Why a day\'s repayment was that size, for the latest settled days.', run: () => {
      const h = st.history.filter(x => !['none', 'pending'].includes(x.action)).slice(-5).reverse(); if (!h.length) return { days: [], result: 'No repayment has ever been taken from this shop', note: 'No repayments yet' };
      return { floor: uw.floor, days: h.map(x => ({ date: x.date, sales: x.inflow, forecast: x.expected, taken: x.sweep, kept: x.inflow - x.sweep, reason: x.reasonText })), note: `${money(h[0].sweep)} on ${fmtShort(h[0].date)}` };
    } },
    prepare_action: { about: 'Prepare a card for the merchant to approve. Does not execute anything. "loan" needs an amount you have tested.', props: { action: { type: 'string', enum: ['loan', 'pay', 'prepay', 'limit', 'pay_today', 'skip_today'] }, amount: { type: 'integer', description: 'For loan and pay' }, payee: { type: 'string', description: 'Only for pay: the payee id from list_payees' }, reason: { type: 'string', enum: TAGS, description: 'Only for skip_today' } }, required: ['action'], run: ({ action, amount, reason, payee }) => {
      need();
      if (action === 'pay') { const q = quote(st, payee, amount), x = payeeOf(st, payee); if (q.guard.level === 'block') throw new Error(`${q.guard.fact} ${q.guard.decision}`); return { prepared: true, waitingForApproval: true, to: x.name, amount: q.amount, fee: q.fee, check: q.guard.fact + ' ' + q.guard.decision, note: 'Waiting for your approval', card: { action, payeeId: x.id, name: x.name, kind: x.kind, amount: q.amount, fee: q.fee, days: q.days } }; }
      if (/_today$/.test(action)) { const D = st.due; if (!D || D.status !== 'pending') throw new Error('No payment is waiting for an answer'); return { prepared: true, waitingForApproval: true, amount: D.amount, note: 'Waiting for your approval', card: { action, amount: D.amount, day: D.day, reason: TAGS.includes(reason) ? reason : 'other', next: D.facts.nextIfSkip } }; }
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
    if (!st.ai && outstanding(st)) why.push('AI is off: nothing is being collected');
    if (st.blocked >= 2) why.push(`${st.blocked} payments or payees blocked: check for misuse`);
    const inRow = outstanding(st) ? st.loan.inRow || 0 : 0, doubt = st.history.slice(-14).filter(h => h.supported === false).length;
    if (inRow >= MAX_SKIPS) why.push(`Skipped ${inRow} payments in a row: new loans stopped, call the merchant`); else if (inRow === 2) why.push('Skipped 2 payments in a row');
    if (doubt >= 2) why.push(`${doubt} recent skip reasons did not match the sales data`);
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
  const all = Object.values(store.merchants), hist = all.flatMap(s => s.history.filter(h => !['none', 'pending', 'hold'].includes(h.action)));
  const credited = type => all.reduce((n, s) => n + s.txns.filter(t => t.type === type && t.via === 'credit').reduce((a, t) => a + t.amount, 0), 0);
  const byDate = {};
  for (const s of all) for (const h of s.history) { byDate[h.date] ||= { date: h.date, sweep: 0, paused: 0, sales: 0 }; byDate[h.date].sweep += h.sweep; byDate[h.date].sales += h.inflow; if (h.action === 'pause') byDate[h.date].paused++; }
  return {
    aiMode, room: HOSTED ? store.code : null, ai: all.every(s => s.ai), evidence: evidence(), attention: attention(), lastIO: store.lastIO && store.lastIO.ev ? { in: store.lastIO.in, out: splitFor(store.merchants[store.lastIO.mid], store.lastIO.ev) } : null,
    kpi: {
      toSuppliers: credited('supplier'), toStaff: credited('salary'), blocked: all.reduce((n, s) => n + (s.blocked || 0), 0),
      skips: hist.filter(h => h.action === 'skip').length, waiting: all.filter(s => s.due && s.due.status === 'pending').length,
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
    if (!st.loan && M[st.id].uw.eligible && st.ai) { try { pay(st, { payeeId: 'p1', amount: r500(ladderLimit(st) * 0.6), bill: 'DEMO-1' }); } catch (e) { console.warn('[seed]', st.id, e.message); } }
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

const listener = (req, res) => {
  let url; try { url = new URL(req.url, 'http://x'); decodeURIComponent(url.pathname); } catch { res.writeHead(400); return res.end(); }
  if (url.pathname === '/healthz') { res.writeHead(200); return res.end('ok'); }
  if (!url.pathname.startsWith('/api/') && /\.\w+$/.test(url.pathname)) return serveFile(res, url.pathname);
  als.run(roomFor(req, res, url), () => handle(req, res, url));
};
const server = http.createServer(listener);
async function handle(req, res, url) {
  const p = url.pathname;
  try {
    if (!p.startsWith('/api/')) {
      if (p === '/') { res.writeHead(302, { location: '/app/' }); return res.end(); }
      if (p === '/console/') { res.writeHead(302, { location: '/console' }); return res.end(); }
      if (p === '/console') return serveFile(res, 'index.html');
      return serveFile(res, p.endsWith('/') ? p + 'index.html' : p);
    }
    if (p === '/api/events/since') {
      const q = recentOf(), mid = url.searchParams.get('mid') || null, n = Number(url.searchParams.get('n'));
      if (n >= 0 && mid && M[mid]) polled.set(als.getStore(), { ...polled.get(als.getStore()), [mid]: Date.now() });
      return send(res, 200, { n: q.n, events: n >= 0 ? q.list.filter(e => e.n > n && e.to.includes(mid)).map(e => e.data) : [] });
    }
    if (p === '/api/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
      res.write('event: hello\ndata: 1\n\n'); // the screen trusts this connection only once this arrives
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
    if (p === '/api/portfolio/ai' && req.method === 'POST') { const b = await body(req); for (const st of Object.values(store.merchants)) { st.ai = !!b.on; if (!st.ai && st.due && st.due.status === 'pending') { Object.assign(todayRec(st), { action: 'hold', remaining: st.loan.remaining, reasonText: 'AI is off: nothing can be decided, so nothing is collected' }); st.due = null; } emit(st, 'ai', { on: st.ai }); } save(); return send(res, 200, portfolio()); }
    if (p === '/api/portfolio/settle' && req.method === 'POST') {
      const st = store.merchants.dadar, x = nextSettlement(st);
      integrate({ eventId: 'SETL-' + crypto.randomBytes(4).toString('hex'), merchantId: 'dadar', settlementDate: x.date, grossAmount: x.netAmount, refundAmount: 0, txnCount: x.txnCount });
      save(); return send(res, 200, portfolio());
    }
    if (p === '/api/portfolio' && req.method === 'GET') return send(res, 200, portfolio());
    if (p === '/api/portfolio/advance' && req.method === 'POST') { const b = await body(req); const k = Math.min(30, b.days || 1); for (let i = 0; i < k; i++) for (const st of Object.values(store.merchants)) advance(st, k === 1 && phoneOpen(st)); save(); return send(res, 200, portfolio()); }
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
        out = await runAgent({ ...q, system: SAATHI, tools, context: { category: facts.category, city: facts.city, today: facts.today, spoken: !!b.spoken, consent: st.consent === true, aiOn: st.ai, loanBalanceDue: outstanding(st), available: facts.available, todaysPayment: facts.todaysPayment }, onStep });
      } catch (e) { console.warn('[saathi agent] answering offline:', e.message); }
      out ||= await ask({ ...q, ctx: assistantContext(st), offlineOnly: !paid, tools, onStep });
      st.chats++; save();
      push([null], { id: 'c' + Date.now(), ts: Date.now(), mid: st.id, shop: M[st.id].m.short, type: 'chat', steps: (out.steps || []).length, question: String(b.message || '').slice(0, 120), source: out.source });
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
    if (p.startsWith('/api/transactions/') && req.method === 'GET') {
      const id = p.slice(18); if (!Object.hasOwn(store.merchants, id)) return send(res, 404, { error: 'Unknown merchant' }); const st = store.merchants[id];
      if (url.searchParams.has('download')) res.setHeader('content-disposition', `attachment; filename="flexi-khata-${id}-transactions.json"`);
      return send(res, 200, { note: 'Synthetic demo data', shop: M[id].m.name, upTo: today(st), transactions: transactions(st) });
    }
    const mm = p.match(/^\/api\/state\/([a-z0-9-]+)(?:\/([a-z]+))?$/);
    if (mm) {
      const st = store.merchants[mm[1]]; if (!st) return send(res, 404, { error: 'Unknown merchant' });
      const action = mm[2];
      if (!action && req.method === 'GET') return send(res, 200, view(st));
      if (req.method !== 'POST') return send(res, 405, { error: 'Use POST' });
      const b = await body(req);
      if (action === 'advance') { const k = Math.min(30, b.days || 1); for (let i = 0; i < k; i++) advance(st, k === 1); } // one day = the alert; several = nobody answered
      else if (action === 'due') return send(res, 200, await answerDue(st, b, () => allowAI(req)));
      else if (action === 'accept' || action === 'pay') { const paid = pay(st, b); save(); return send(res, 200, { ...view(st), paid }); } // both names need a payee: credit never goes to the owner
      else if (action === 'quote') return send(res, 200, quote(st, b.payeeId, b.amount, String(b.bill || '').trim()));
      else if (action === 'payee') { const id = await addPayee(st, b, allowAI(req)); save(); return send(res, 200, { ...view(st), added: id }); }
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

/** The merchant's answer to today's alert, tapped, typed or spoken. A skip is recorded before the AI explains it. */
async function answerDue(st, b, mayUseAI) {
  const D = st.due; let tag = TAGS.includes(b.tag) ? b.tag : 'other', act = b.do; const said = String(b.text || '').trim().slice(0, 300);
  if (b.day != null && (!D || D.day !== b.day)) throw new Error('That payment is already settled.');
  if (act === 'say') {
    if (!D || D.status !== 'pending') throw new Error('There is no payment waiting for an answer.');
    const a = said ? await readAnswer(said, mayUseAI()) : { wants: 'unclear' };
    if (st.due !== D || D.status !== 'pending') throw new Error('That payment is already settled.');
    if (a.wants !== 'skip') return { ...view(st), heard: a.wants, said }; // paying always needs a tap
    act = 'skip'; tag = a.tag || 'other';
  }
  if (act === 'pay') resolveDue(st, 'approved');
  else if (act === 'expire') resolveDue(st, 'auto'); // demo only: the 4 hours are over
  else if (act === 'undo') undoSkip(st);
  else if (act === 'skip') {
    resolveDue(st, 'skip', tag, said); save();
    const note = await (mayUseAI() ? explainSkipAI(st.lang, D.facts, tag, said) : explainSkip(st.lang, D.facts, tag));
    if (D.status === 'skipped') D.note = { ...note, lang: st.lang };
  } else throw new Error('Unknown answer');
  save(); return view(st);
}

if (process.argv.includes('--evidence')) {
  process.env.EVIDENCE_FRESH = '1';
  fs.writeFileSync(EVIDENCE_FILE, JSON.stringify({ key: codeKey(), result: evidence() }, null, 1) + '\n');
  console.log('Model tests run and saved to shared/evidence.json'); process.exit(0);
}

const lanIps = () => Object.values(os.networkInterfaces()).flat().filter(i => i && i.family === 'IPv4' && !i.internal).map(i => i.address);
const lanIp = () => { const a = lanIps(); return a.find(i => i.startsWith('192.168.')) || a.find(i => i.startsWith('10.')) || a[0] || 'localhost'; };
/** Phones allow the microphone only on https, so on a local network we also serve https with a self-made certificate. */
function localCert() {
  const dir = path.join(ROOT, 'data'), key = path.join(dir, 'key.pem'), cert = path.join(dir, 'cert.pem');
  if (!fs.existsSync(cert)) {
    fs.mkdirSync(dir, { recursive: true });
    for (const bin of ['openssl', 'C:/Program Files/Git/mingw64/bin/openssl.exe', 'C:/Program Files/Git/usr/bin/openssl.exe'])
      if (spawnSync(bin, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '60', '-keyout', key, '-out', cert, '-subj', '/CN=flexi-khata-demo'], { env: { ...process.env, MSYS_NO_PATHCONV: '1' }, timeout: 20000 }).status === 0) break;
  }
  return { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
}
if (!HOSTED) try {
  const port = Number(process.env.HTTPS_PORT) || PORT + 363, tls = https.createServer(localCert(), listener);
  tls.on('error', e => { securePort = null; console.warn('  No https for phones:', e.message); });
  tls.listen(port, '0.0.0.0', () => { securePort = port; for (const ip of lanIps()) console.log(`  With voice:        https://${ip}:${port}/app/      (accept the certificate warning once)`); });
} catch (e) { console.warn('  No https for phones:', e.message); }
server.listen(PORT, '0.0.0.0', () => {
  const ips = lanIps();
  console.log(`\n  Flexi-Khata is running  (assistant: ${{ openai: 'OpenAI', claude: 'Claude', offline: 'offline mode' }[aiMode]})\n`);
  console.log(`  On this computer:  http://localhost:${PORT}/app/      dashboard: http://localhost:${PORT}/dashboard/`);
  for (const ip of ips) console.log(`  On your phone:     http://${ip}:${PORT}/app/      (same Wi-Fi)`);
  console.log('');
});
