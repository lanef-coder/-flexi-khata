// npm test: starts the server in hosted mode (offline assistant) and checks the rules the pitch depends on.
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';

const ROOT = fileURLToPath(new URL('..', import.meta.url)), PORT = 8977, B = `http://localhost:${PORT}`;
const srv = spawn(process.execPath, ['server/server.mjs'], { cwd: ROOT, env: { ...process.env, PORT, DEMO_ROOMS: '1', FLEXI_AI: 'offline', EVIDENCE_FRESH: '1', INTEGRATION_SECRET: 'test' }, stdio: ['ignore', 'ignore', 'inherit'] });
const call = room => async (p, b) => {
  const r = await fetch(B + p, { headers: { cookie: 'fk_room=' + room }, ...(b === undefined ? {} : { method: 'POST', body: JSON.stringify(b) }) });
  return { status: r.status, j: await r.json().catch(() => null) };
};
let n = 0; const ok = async (name, f) => { await f(); n++; console.log('  ok  ' + name); };
try {
  for (let i = 0; i < 50; i++) { try { if ((await fetch(B + '/healthz')).ok) break; } catch { await new Promise(r => setTimeout(r, 150)); } }
  const a = call('AAAAAA'), b = call('BBBBBB'), S = '/api/state/dadar';

  await ok('the AI code never reads the simulator future', () => {
    const src = fs.readFileSync(ROOT + 'shared/forecast.js', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    assert(!/projection|world/.test(src));
    const sv = fs.readFileSync(ROOT + 'server/server.mjs', 'utf8');
    assert.equal((sv.match(/\.world/g) || []).length, 2); // nextSettlement() and evidence() scoring only
  });
  await ok('forecast beats both simple baselines and its range is honest', async () => {
    const f = (await a('/api/evidence')).j.forecast;
    assert(f.error < f.error4wk && f.error < f.errorLastWeek); assert(f.inBand > 0.72 && f.inBand < 0.9);
  });
  await ok('the saved model results match a fresh run (npm run evidence updates them)', async () => {
    assert.deepEqual(JSON.parse(fs.readFileSync(ROOT + 'shared/evidence.json', 'utf8')).result, (await a('/api/evidence')).j);
  });
  await ok('AI never takes a shop below its floor; a fixed instalment does', async () => {
    const r = (await a('/api/evidence')).j.repayment;
    assert.equal(r.ai.squeezedDays, 0); assert(r.fixed.squeezedDays > 0);
  });
  await ok('no consent, no credit', async () => assert.equal((await a(S + '/accept', { payeeId: 'p1', offerId: 'line', amount: 10000 })).status, 400));
  await ok('rooms are separate', async () => {
    await a(S + '/consent', { on: true });
    assert.equal((await a(S)).j.consent, true); assert.equal((await b(S)).j.consent, null);
  });
  await ok('a rain dip is noticed from sales alone and triggers the cushion', async () => {
    await a(S + '/accept', { payeeId: 'p1', offerId: 'line', amount: 30000 }); await a(S + '/scenario', { scenario: 'rain' });
    assert.equal((await a(S)).j.forecast.shock, null);
    const v = (await a(S + '/advance', { days: 2 })).j;
    assert(v.forecast.shock); assert(v.offers.some(o => o.kind === 'cushion' && o.status === 'ready'));
  });
  await ok('the limit only rises on request', async () => {
    let v = (await a(S + '/prepay', {})).j; const before = v.limit;
    assert.equal(v.cycles, 1); assert(v.nextLimit > before);
    v = (await a(S + '/limit', {})).j; assert(v.limit > before); assert.equal(v.nextLimit, null);
    assert.equal((await a(S + '/limit', {})).status, 400);
  });
  await ok('AI off: no offers, no limit', async () => {
    await b(S + '/consent', { on: true }); await b('/api/portfolio/ai', { on: false });
    const v = (await b(S)).j; assert.equal(v.offers.length, 0); assert.equal(v.available, 0);
    assert.equal((await b(S + '/accept', { payeeId: 'p1', offerId: 'line', amount: 10000 })).status, 400);
    await b('/api/portfolio/ai', { on: true });
  });
  await ok('settlement API: signature, split adds up, retries are safe', async () => {
    await b(S + '/accept', { payeeId: 'p1', offerId: 'line', amount: 20000 });
    const ev = JSON.stringify({ eventId: 'E1', merchantId: 'dadar', settlementDate: (await b(S)).j.today, grossAmount: 15000, refundAmount: 200, txnCount: 90 });
    const send = sig => fetch(B + '/api/v1/settlements', { method: 'POST', headers: { cookie: 'fk_room=BBBBBB', 'x-signature': sig }, body: ev });
    assert.equal((await send('00')).status, 401);
    const sig = crypto.createHmac('sha256', 'test').update(ev).digest('hex'), one = await (await send(sig)).json(), two = await (await send(sig)).json();
    assert.equal(one.split.reduce((s, x) => s + x.amount, 0), 14800); assert.equal(one.status, 'AWAITING_MERCHANT'); assert(one.held > 0);
    assert.equal(two.duplicate, true); assert.equal(two.balanceDue, one.balanceDue); assert.equal((await b(S)).j.day, 1);
    await b(S + '/due', { do: 'pay' }); const three = await (await send(sig)).json();
    assert.equal(three.status, 'FINAL'); assert.equal(three.split[1].amount, one.held); assert.equal(three.split.reduce((s, x) => s + x.amount, 0), 14800); assert.equal(three.balanceDue, one.balanceDue - one.held);
  });
  const start = async (room, amount = 30000) => { const d = call(room); await d(S + '/consent', { on: true }); await d(S + '/accept', { payeeId: 'p1', offerId: 'line', amount }); return d; };
  await ok('no money moves before the merchant answers, and the window is 3 to 4 hours', async () => {
    const d = await start('DUE001'), v0 = (await d(S)).j, v = (await d(S + '/advance', { days: 1 })).j;
    assert.equal(v.due.status, 'pending'); assert(v.due.amount > 0); assert.equal(v.loan.remaining, v0.loan.remaining);
    assert(v.due.leftMs > 3 * 3600e3 - 5000 && v.due.leftMs <= 4 * 3600e3); for (const k of ['fact', 'decision', 'why']) assert(v.due.saathi[k]);
    const p = (await d(S + '/due', { do: 'pay', day: v.due.day })).j; assert.equal(p.loan.remaining, v0.loan.remaining - v.due.amount);
    assert.equal((await d(S + '/due', { do: 'pay', day: v.due.day })).status, 400); assert.equal((await d(S)).j.loan.remaining, p.loan.remaining); // a double tap never pays twice
  });
  await ok('no answer: paid automatically. A skip: ₹0 today, added to tomorrow', async () => {
    const d = await start('DUE002'); let v = (await d(S + '/advance', { days: 1 })).j; const bal = v.loan.remaining, a1 = v.due.amount;
    v = (await d(S + '/due', { do: 'skip', tag: 'supplier', day: v.due.day })).j;
    assert.equal(v.loan.remaining, bal); assert.equal(v.loan.carry, a1); assert.equal(v.history[0].action, 'skip'); assert.equal(v.history[0].tag, 'supplier'); assert.equal(v.history[0].sweep, 0);
    v = (await d(S + '/advance', { days: 1 })).j; assert.equal(v.due.carry, a1); assert.equal(v.due.amount, v.due.base + a1);
    const a2 = v.due.amount; v = (await d(S + '/due', { do: 'expire' })).j; assert.equal(v.loan.remaining, bal - a2); assert.equal(v.loan.carry, 0); assert.equal(v.history[0].how, 'auto');
  });
  await ok('a skip can be undone while the window is open', async () => {
    const d = await start('DUE003'); const a = (await d(S + '/advance', { days: 1 })).j; await d(S + '/due', { do: 'skip', tag: 'cash' });
    const v = (await d(S + '/due', { do: 'undo' })).j; assert.equal(v.due.status, 'pending'); assert.equal(v.due.amount, a.due.amount); assert.equal(v.loan.carry, 0); assert.equal(v.loan.skipped, 0);
  });
  await ok('carried amounts never push the shop below its floor, and nothing is lost', async () => {
    const d = await start('DUE004', 50000); let v, owed = null;
    for (let i = 0; i < 24; i++) {
      v = (await d(S + '/advance', { days: 1 })).j; if (!v.due || v.due.status !== 'pending') continue;
      assert(v.due.keep >= v.score.floor); assert(v.due.amount <= v.loan.remaining);
      const bal = v.loan.remaining, amt = v.due.amount, all = v.due.base + v.due.carry;
      v = (await d(S + '/due', { do: i % 6 < 4 ? 'skip' : 'pay', tag: 'other' })).j;
      if (i % 6 < 4) { assert.equal(v.loan.carry, all); assert.equal(v.loan.remaining, bal); } else { assert.equal(v.loan.carry, all - amt); assert.equal(v.loan.remaining, bal - amt); }
    }
  });
  await ok('three skips in a row stop new loans, and one payment restores them', async () => {
    const d = await start('DUE005', 15000); let v;
    for (let i = 0; i < 3; i++) { await d(S + '/advance', { days: 1 }); v = (await d(S + '/due', { do: 'skip', tag: 'other' })).j; }
    assert.equal(v.skipHold, true); assert.equal(v.available, 0); assert(((await d('/api/portfolio')).j.attention[0].reasons.join()).includes('3 payments in a row'));
    await d(S + '/advance', { days: 1 }); v = (await d(S + '/due', { do: 'pay' })).j; assert.equal(v.skipHold, false); assert(v.available > 0);
  });
  await ok('a spoken reason is understood in four languages; a spoken "pay" never takes money', async () => {
    const { readOffline } = await import('../server/today.mjs');
    for (const [t, w, tag] of [['Not today, I have to pay the supplier', 'skip', 'supplier'], ['आज धंधा कम हुआ', 'skip', 'low_sales'], ['आज नको, दवाखान्यात जायचे आहे', 'skip', 'emergency'], ['ಇಂದು ಬೇಡ, ನಾಳೆ', 'skip', 'other'], ['yes pay now', 'pay', null], ['what is this', 'unclear', null]]) assert.deepEqual(readOffline(t), { wants: w, tag }, t);
    const d = await start('DUE006'); const a = (await d(S + '/advance', { days: 1 })).j, v = (await d(S + '/due', { do: 'say', text: 'ok pay it' })).j;
    assert.equal(v.heard, 'pay'); assert.equal(v.due.status, 'pending'); assert.equal(v.loan.remaining, a.loan.remaining);
    assert.equal((await d(S + '/due', { do: 'say', text: 'customers paid cash today, skip' })).j.due.tag, 'cash');
  });
  await ok('Saathi can prepare a skip, but the merchant has to tap it', async () => {
    const d = await start('DUE008'); await d(S + '/advance', { days: 1 }); const r = (await d('/api/assistant', { id: 'dadar', lang: 'en', message: "Skip today's payment" })).j;
    assert.equal(r.card.action, 'skip_today'); assert.equal((await d(S)).j.due.status, 'pending');
  });
  await ok('AI off: the product stops and nothing is collected', async () => {
    const d = await start('DUE007'); await d('/api/portfolio/ai', { on: false }); const before = (await d(S)).j.loan.remaining, v = (await d(S + '/advance', { days: 3 })).j;
    assert.equal(v.loan.remaining, before); assert.equal(v.due, null); assert.equal(v.history[0].action, 'hold');
  });
  await ok('the 4-hour deadline works on the real clock and survives a restart', async () => {
    const file = ROOT + 'data/test-state.json', P = 8978, env = { ...process.env, PORT: P, HTTPS_PORT: 8979, FLEXI_AI: 'offline', DATA_FILE: file, DEMO_ROOMS: '' }, u = `http://localhost:${P}${S}`;
    const up = async () => { const c = spawn(process.execPath, ['server/server.mjs'], { cwd: ROOT, env, stdio: 'ignore' }); for (let i = 0; i < 60; i++) try { if ((await fetch(`http://localhost:${P}/healthz`)).ok) return c; } catch { await new Promise(r => setTimeout(r, 150)); } throw new Error('second server did not start'); };
    const post = async (x, b) => (await fetch(u + x, { method: 'POST', body: JSON.stringify(b) })).json(), gone = c => new Promise(r => { c.on('exit', r); c.kill(); });
    fs.rmSync(file, { force: true }); let c = await up();
    try {
      await post('/consent', { on: true }); await post('/accept', { payeeId: 'p1', offerId: 'line', amount: 20000 }); const v = await post('/advance', { days: 1 }); await new Promise(r => setTimeout(r, 500)); await gone(c);
      const s = JSON.parse(fs.readFileSync(file, 'utf8')); s.merchants.dadar.due.deadline = Date.now() - 1000; fs.writeFileSync(file, JSON.stringify(s)); // four hours pass while the server is down
      c = await up(); await new Promise(r => setTimeout(r, 3000)); const w = await (await fetch(u)).json();
      assert.equal(w.due.status, 'paid'); assert.equal(w.history[0].how, 'auto'); assert.equal(w.loan.remaining, v.loan.remaining - v.due.amount);
    } finally { await gone(c); fs.rmSync(file, { force: true }); }
  });
  await ok('Saathi offline answers the right question in the right language', async () => {
    const say = async (lang, message) => (await b('/api/assistant', { id: 'dadar', lang, message })).j.reply;
    assert.match(await say('mr', 'माझी विक्री किती?'), /QR विक्री/); assert.match(await say('mr', 'माझे किती बाकी आहे?'), /बाकी आहे/);
    assert.match(await say('kn', 'ನನ್ನ ಬಾಕಿ ಎಷ್ಟು?'), /ಬಾಕಿ ಇದೆ/); assert.match(await say('kn', 'ಈ ವಾರ ಮಾರಾಟ ಹೇಗಿತ್ತು?'), /QR ಮಾರಾಟ/);
    assert.match(await say('kn', 'ಕಂತು ಯಾಕೆ ನಿಂತಿತು?'), /ದಂಡ ಇಲ್ಲ/); assert.match(await say('hi', 'स्टॉक के लिए पैसे चाहिए'), /फ़ीस|लिमिट/);
    assert.match(await say('en', 'What will tomorrow look like?'), /estimate/);
  });
  await ok('each drawdown is its own loan, oldest repaid first', async () => {
    const T = '/api/state/kirana'; await b(T + '/consent', { on: true });
    await b(T + '/accept', { payeeId: 'p1', offerId: 'line', amount: 10000 }); await b(T + '/accept', { payeeId: 'p1', offerId: 'line', amount: 8000 });
    const L = (await b(T + '/advance', { days: 4 })).j.loan;
    assert.equal(L.drawdowns.length, 2); assert.equal(L.drawdowns[0].remaining + L.drawdowns[1].remaining, L.remaining);
    assert(L.drawdowns[0].remaining < 10000); assert.equal(L.drawdowns[1].remaining, L.drawdowns[1].principal + L.drawdowns[1].fee);
  });
  await ok('lending stops when sales move away for over a week', async () => {
    const c = call('CCCCCC'); await c(S + '/consent', { on: true }); let v = (await c(S)).j;
    for (let i = 0; i < 8; i++) {
      assert.equal(v.frozen, false);
      const ev = JSON.stringify({ eventId: 'L' + i, merchantId: 'dadar', settlementDate: v.today, grossAmount: 1500, refundAmount: 0, txnCount: 9 });
      await fetch(B + '/api/v1/settlements', { method: 'POST', headers: { cookie: 'fk_room=CCCCCC', 'x-signature': crypto.createHmac('sha256', 'test').update(ev).digest('hex') }, body: ev });
      v = (await c(S)).j;
    }
    assert.equal(v.frozen, true); assert.equal(v.available, 0); assert.equal(v.offers.length, 0);
  });
  await ok('Saathi the agent plans and prepares, but never lends by itself', async () => {
    const d = call('DDDDDD'); await d(S + '/consent', { on: true });
    const r = (await d('/api/assistant', { id: 'dadar', lang: 'en', message: 'I need money for stock' })).j;
    assert(r.steps.some(s => s.tool === 'test_loan')); assert.equal(r.card.action, 'loan'); assert.equal(r.card.safe, true);
    assert.equal((await d(S)).j.loan, null);
    const big = (await d('/api/assistant', { id: 'dadar', lang: 'hi', message: 'मुझे 5 लाख चाहिए' })).j; assert(big.card.amount <= 50000);
    const small = (await d('/api/assistant', { id: 'dadar', lang: 'mr', message: 'मला 15000 हवे आहेत' })).j; assert.equal(small.card.amount, 15000);
    const none = (await d('/api/assistant', { id: 'dadar', lang: 'en', message: 'Which stock should I buy to double my money?' })).j; assert.equal(none.card, null);
  });
  await ok('loan terms from a different amount are caught before the merchant sees them', async () => {
    const { problemWith } = await import('../server/agent.mjs');
    const card = { action: 'loan', amount: 50000, fee: 1250, days: 47, rainDays: 49 }, results = [{ amount: 23500, fee: 588, daysToClear: 33, daysToClearIfRainWeek: 39 }, { amount: 50000, fee: 1250, daysToClear: 47, daysToClearIfRainWeek: 49 }];
    assert.match(problemWith('₹50,000, about 33 days', card, results, true), /different loan/); assert.match(problemWith('₹५०,०००, ३३ दिवस', card, results, true), /different loan/);
    assert.match(problemWith('₹50,000 with a ₹588 fee', null, results.slice(0, 1), true), /without the loan amount/);
    assert.equal(problemWith('₹50,000, fee ₹1,250, about 47 days, 49 with rain', card, results, true), '');
  });
  await ok('the agent uses the cheapest offer, and its figures match what is charged', async () => {
    const d = call('EEEEEE'); await d(S + '/consent', { on: true }); await d(S + '/accept', { payeeId: 'p1', offerId: 'line', amount: 20000 }); await d(S + '/advance', { days: 5 });
    const c = (await d('/api/assistant', { id: 'dadar', lang: 'en', message: 'I need money for stock' })).j.card, before = (await d(S)).j.loan.fee;
    assert.notEqual(c.offerId, 'line');
    assert.equal((await d(S + '/accept', { payeeId: 'p1', offerId: c.offerId, amount: c.amount })).j.loan.fee - before, c.fee);
  });
  await ok('with AI off or no consent, the agent cannot plan a loan', async () => {
    const d = call('FFFFFF'), ask = async () => (await d('/api/assistant', { id: 'dadar', lang: 'en', message: 'I need 10000' })).j;
    assert.equal((await ask()).card, null);
    await d(S + '/consent', { on: true }); await d('/api/portfolio/ai', { on: false }); assert.equal((await ask()).card, null);
  });
  await ok('negotiated loans pass the lender rule, fit the need and are not disbursed', async () => {
    for (const [room, days, shop] of [['NEGA01', 0, 'dadar'], ['NEGA02', 5, 'dadar'], ['NEGA03', 3, 'kirana']]) {
      const d = call(room), P = '/api/state/' + shop; await d(P + '/consent', { on: true });
      if (days) { await d(P + '/accept', { payeeId: 'p1', offerId: 'line', amount: 12000 }); await d(P + '/advance', { days }); }
      const before = (await d(P)).j, r = (await d('/api/negotiate', { id: shop, amount: before.available })).j;
      assert(r.card.amount <= before.available && r.card.rainDays <= 45 && r.card.safe); assert(r.turns.length >= 2 && r.turns.length <= 5);
      assert.deepEqual((await d(P)).j.loan, before.loan);
    }
    assert.equal((await call('NEGA04')('/api/negotiate', { id: 'dadar', amount: 20000 })).status, 400); // no consent
    const { wordsMatch, breaksRules } = await import('../server/negotiate.mjs'), o = [{ amount: 50000, fee: 1250, days: 47, rainDays: 49 }, { amount: 23500, fee: 588, days: 33, rainDays: 39 }];
    const big = { amount: 36000, passes: true }, small = { amount: 23500, passes: true }, risky = { amount: 50000, passes: false };
    assert.equal(breaksRules('lender', { move: 'counter', o: big }, small, 2), true); assert.equal(breaksRules('lender', { move: 'accept', o: small }, small, 2), false); assert.equal(breaksRules('lender', { move: 'accept', o: risky }, risky, 0), true);
    assert.equal(wordsMatch('₹23,500 with a fee of ₹588', [o[1], o[0]], { ask: 50000, options: o }), true); assert.equal(wordsMatch('₹50,000 clears in 33 days', [o[0], o[0]], { ask: 50000, options: o }), false);
  });
  await ok('the risk agent flags a dip and changes nothing', async () => {
    const d = call('ABABAB'); await d('/api/portfolio/seed', {}); await d('/api/portfolio/rain', {}); await d('/api/portfolio/advance', { days: 2 });
    const before = (await d('/api/portfolio')).j.kpi, r = (await d('/api/portfolio/ask', { message: 'Which shops need attention?' })).j;
    assert.match(r.reply, /below forecast/); assert.deepEqual((await d('/api/portfolio')).j.kpi, before);
  });
  await ok('credit only reaches a verified supplier or an employee', async () => {
    const d = call('PAY001'); await d(S + '/consent', { on: true }); await d(S + '/lang', { lang: 'en' }); const bad = async b => { const r = await d(S + '/pay', b); assert.equal(r.status, 400, JSON.stringify(b)); return r.j.error; }, add = b => d(S + '/payee', b);
    await bad({ offerId: 'line', amount: 10000 }); await bad({ payeeId: 'nobody', amount: 10000 }); assert.equal((await d(S)).j.loan, null); // no payee, no credit
    for (const upi of ['santosh.dadar@demo', 'dadar@demo', 'rohit.k@demo', 'gold.palace@demo', 'unknown.shop@demo', 'no-upi']) assert.equal((await add({ kind: 'supplier', upi })).status, 400, upi);
    assert.equal((await add({ kind: 'staff', upi: 'santosh.dadar@demo', name: 'Cousin', salary: 9000 })).status, 400); assert.equal((await add({ kind: 'staff', upi: 'x.y@demo', name: 'Suresh', salary: 90000 })).status, 400);
    const before = (await d(S)).j.available; await bad({ payeeId: 'p1', amount: before + 1 }); // never above the credit limit
    const id = (await add({ kind: 'supplier', upi: 'mahesh.traders@demo' })).j.added; assert.match(await bad({ payeeId: id, amount: 10001 }), /first day/);
    assert.equal((await d(S + '/pay', { payeeId: id, amount: 6000 })).status, 200); assert.match(await bad({ payeeId: id, amount: 6000 }), /first day/); // splitting does not help
  });
  await ok('salary credit stops at the salary; large bills need a bill number', async () => {
    const d = call('PAY002'); await d(S + '/consent', { on: true }); await d(S + '/advance', { days: 17 }); // a new month: nobody is paid yet
    let v = (await d(S)).j; const s1 = v.payees.find(x => x.id === 's1'); const left = s1.salary - s1.paidThisMonth;
    if (left) await d(S + '/pay', { payeeId: 's1', amount: left }); assert.equal((await d(S + '/pay', { payeeId: 's1', amount: 500 })).status, 400);
    const usual = v.payees.find(x => x.id === 'm1').usual, big = Math.max(6000, usual * 3); assert.equal((await d(S + '/pay', { payeeId: 'm1', amount: big })).status, 400); assert.equal((await d(S + '/pay', { payeeId: 'm1', amount: big, bill: 'INV-7' })).status, 200);
  });
  await ok('shop to shop: the other shop gets it, and credit can not come straight back', async () => {
    const d = call('PAY003'), V = '/api/state/vadapav'; for (const x of [S, V]) await d(x + '/consent', { on: true });
    await d(S + '/pay', { payeeId: 'm1', amount: 3000 }); const tx = (await d('/api/transactions/vadapav')).j.transactions; assert.equal(tx[0].type, 'received'); assert.equal(tx[0].amount, 3000);
    const back = await d(V + '/pay', { payeeId: 'm1', amount: 3000 }); assert.equal(back.status, 400); assert.match(back.j.error, /दिले|circle|paid you/); assert.equal((await d(V)).j.loan, null); assert.equal((await d(V)).j.blocked, 1);
  });
  await ok('a phone with a blocked live connection still gets the payment', async () => {
    const d = call('POLL01'), E = '/api/events/since?mid=vadapav&n='; await d(S + '/consent', { on: true }); const { n } = (await d(E + -1)).j;
    await d(S + '/pay', { payeeId: 'm1', amount: 3000 }); const r = (await d(E + n)).j; assert.deepEqual(r.events.map(e => e.type), ['received']); assert.equal((await d(E + r.n)).j.events.length, 0);
    assert.equal((await call('POLL02')(E + 0)).j.events.length, 0); // another room sees nothing
  });
  await ok('transaction history adds up with the loan and the sales', async () => {
    const d = call('PAY004'); await d(S + '/consent', { on: true }); await d(S + '/pay', { payeeId: 'p1', amount: 20000 }); await d(S + '/advance', { days: 5 });
    const v = (await d(S)).j, t = (await d('/api/transactions/dadar')).j.transactions, sum = f => t.filter(f).reduce((s, x) => s + x.amount, 0);
    assert.equal(sum(x => x.type === 'repay'), v.loan.paid); assert.equal(sum(x => x.via === 'credit'), v.loan.principal); assert.equal(sum(x => x.type === 'qr'), v.series.reduce((s, x) => s + x.inflow, 0) + t.filter(x => x.type === 'qr').slice(90).reduce((s, x) => s + x.amount, 0));
    assert.equal(new Set(t.map(x => x.id)).size, t.length); assert(t.every((x, i) => !i || t[i - 1].date >= x.date));
  });
  await ok('Saathi can prepare a salary payment, but the merchant pays it', async () => {
    const d = call('PAY005'); await d(S + '/consent', { on: true }); await d(S + '/advance', { days: 18 });
    const r = (await d('/api/assistant', { id: 'dadar', lang: 'en', message: 'Pay Meena 5000' })).j; assert.equal(r.card.action, 'pay'); assert.equal(r.card.amount, 5000); assert.equal((await d(S)).j.loan, null);
  });
  await ok('private files are not served', async () => {
    for (const p of ['/package.json', '/server/server.mjs', '/data/state.json', '/app/..%2fpackage.json']) assert.equal((await fetch(B + p)).status, 404);
  });
  console.log(`\n${n} checks passed`);
} catch (e) { console.error('\nFAILED:', e.message, '\n', e.stack.split('\n')[1]); process.exitCode = 1; }
finally { srv.kill(); }
