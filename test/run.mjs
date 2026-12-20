// npm test: starts the server in hosted mode (offline assistant) and checks the rules the pitch depends on.
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';

const ROOT = fileURLToPath(new URL('..', import.meta.url)), PORT = 8977, B = `http://localhost:${PORT}`;
const srv = spawn(process.execPath, ['server/server.mjs'], { cwd: ROOT, env: { ...process.env, PORT, DEMO_ROOMS: '1', FLEXI_AI: 'offline', INTEGRATION_SECRET: 'test' }, stdio: ['ignore', 'ignore', 'inherit'] });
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
  await ok('AI never takes a shop below its floor; a fixed instalment does', async () => {
    const r = (await a('/api/evidence')).j.repayment;
    assert.equal(r.ai.squeezedDays, 0); assert(r.fixed.squeezedDays > 0);
  });
  await ok('no consent, no credit', async () => assert.equal((await a(S + '/accept', { offerId: 'line', amount: 10000 })).status, 400));
  await ok('rooms are separate', async () => {
    await a(S + '/consent', { on: true });
    assert.equal((await a(S)).j.consent, true); assert.equal((await b(S)).j.consent, null);
  });
  await ok('a rain dip is noticed from sales alone and triggers the cushion', async () => {
    await a(S + '/accept', { offerId: 'line', amount: 30000 }); await a(S + '/scenario', { scenario: 'rain' });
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
    assert.equal((await b(S + '/accept', { offerId: 'line', amount: 10000 })).status, 400);
    await b('/api/portfolio/ai', { on: true });
  });
  await ok('settlement API: signature, split adds up, retries are safe', async () => {
    await b(S + '/accept', { offerId: 'line', amount: 20000 });
    const ev = JSON.stringify({ eventId: 'E1', merchantId: 'dadar', settlementDate: (await b(S)).j.today, grossAmount: 15000, refundAmount: 200, txnCount: 90 });
    const send = sig => fetch(B + '/api/v1/settlements', { method: 'POST', headers: { cookie: 'fk_room=BBBBBB', 'x-signature': sig }, body: ev });
    assert.equal((await send('00')).status, 401);
    const sig = crypto.createHmac('sha256', 'test').update(ev).digest('hex'), one = await (await send(sig)).json(), two = await (await send(sig)).json();
    assert.equal(one.split.reduce((s, x) => s + x.amount, 0), 14800); assert.equal(one.decision.action, 'sweep');
    assert.equal(two.duplicate, true); assert.equal(two.balanceDue, one.balanceDue); assert.equal((await b(S)).j.day, 1);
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
    await b(T + '/accept', { offerId: 'line', amount: 10000 }); await b(T + '/accept', { offerId: 'line', amount: 8000 });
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
    const d = call('EEEEEE'); await d(S + '/consent', { on: true }); await d(S + '/accept', { offerId: 'line', amount: 20000 }); await d(S + '/advance', { days: 5 });
    const c = (await d('/api/assistant', { id: 'dadar', lang: 'en', message: 'I need money for stock' })).j.card, before = (await d(S)).j.loan.fee;
    assert.notEqual(c.offerId, 'line');
    assert.equal((await d(S + '/accept', { offerId: c.offerId, amount: c.amount })).j.loan.fee - before, c.fee);
  });
  await ok('with AI off or no consent, the agent cannot plan a loan', async () => {
    const d = call('FFFFFF'), ask = async () => (await d('/api/assistant', { id: 'dadar', lang: 'en', message: 'I need 10000' })).j;
    assert.equal((await ask()).card, null);
    await d(S + '/consent', { on: true }); await d('/api/portfolio/ai', { on: false }); assert.equal((await ask()).card, null);
  });
  await ok('negotiated loans pass the lender rule, fit the need and are not disbursed', async () => {
    for (const [room, days, shop] of [['NEGA01', 0, 'dadar'], ['NEGA02', 5, 'dadar'], ['NEGA03', 3, 'kirana']]) {
      const d = call(room), P = '/api/state/' + shop; await d(P + '/consent', { on: true });
      if (days) { await d(P + '/accept', { offerId: 'line', amount: 12000 }); await d(P + '/advance', { days }); }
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
  await ok('private files are not served', async () => {
    for (const p of ['/package.json', '/server/server.mjs', '/data/state.json', '/app/..%2fpackage.json']) assert.equal((await fetch(B + p)).status, 404);
  });
  console.log(`\n${n} checks passed`);
} catch (e) { console.error('\nFAILED:', e.message, '\n', e.stack.split('\n')[1]); process.exitCode = 1; }
finally { srv.kill(); }
