// Two agents with opposite goals agree a loan. Saathi speaks for the shop, the lender's agent for repayment.
// Code is the referee: agents may only pick from amounts already tested on the forecast, and the final amount must pass
// the lender's rule. The merchant still approves the result.
import { OPENAI_KEY, CHAT_MODEL, openai, json } from './assistant.mjs';

const EFFORT = process.env.OPENAI_REASONING ?? 'none', MAX_TURNS = 5;
export const RAIN_LIMIT = 45; // demo lender policy: the whole khata must clear in 45 days even with a rain week
const n = v => '₹' + Math.round(v).toLocaleString('en-IN');

const SAY = {
  en: { object: (o, b) => `${n(o.amount)} takes ${o.rainDays} days if it rains. My limit is ${RAIN_LIMIT}. I can agree to ${n(b.amount)}.`, fine: o => `${n(o.amount)} clears in ${o.rainDays} days even with a rain week. I can agree to that.`,
    less: (o, c) => `The shop only needs about ${n(o.amount)} now. That cuts the fee from ${n(c.fee)} to ${n(o.fee)}.`, take: o => `${n(o.amount)} covers the need. Fee ${n(o.fee)}. We accept.`, deal: o => `Agreed: ${n(o.amount)}, clear in ${o.rainDays} days even with rain.` },
  hi: { object: (o, b) => `${n(o.amount)} बारिश में ${o.rainDays} दिन लेगा। मेरी सीमा ${RAIN_LIMIT} दिन है। मैं ${n(b.amount)} पर मान सकता हूँ।`, fine: o => `${n(o.amount)} बारिश में भी ${o.rainDays} दिन में चुक जाएगा। मुझे मंज़ूर है।`,
    less: (o, c) => `दुकान को अभी लगभग ${n(o.amount)} ही चाहिए। फ़ीस ${n(c.fee)} से घटकर ${n(o.fee)} होगी।`, take: o => `${n(o.amount)} से ज़रूरत पूरी होगी। फ़ीस ${n(o.fee)}। हमें मंज़ूर है।`, deal: o => `तय हुआ: ${n(o.amount)}, बारिश में भी ${o.rainDays} दिन।` },
  mr: { object: (o, b) => `${n(o.amount)} ला पावसात ${o.rainDays} दिवस लागतील. माझी मर्यादा ${RAIN_LIMIT} दिवस आहे. मी ${n(b.amount)} ला तयार आहे.`, fine: o => `${n(o.amount)} पावसातही ${o.rainDays} दिवसांत फिटेल. मला मान्य आहे.`,
    less: (o, c) => `दुकानाला सध्या सुमारे ${n(o.amount)} च लागतात. शुल्क ${n(c.fee)} वरून ${n(o.fee)} होईल.`, take: o => `${n(o.amount)} मध्ये गरज भागते. शुल्क ${n(o.fee)}. आम्हाला मान्य आहे.`, deal: o => `ठरले: ${n(o.amount)}, पावसातही ${o.rainDays} दिवस.` },
  kn: { object: (o, b) => `${n(o.amount)} ಗೆ ಮಳೆಯಲ್ಲಿ ${o.rainDays} ದಿನ ಬೇಕು. ನನ್ನ ಮಿತಿ ${RAIN_LIMIT} ದಿನ. ${n(b.amount)} ಗೆ ಒಪ್ಪುತ್ತೇನೆ.`, fine: o => `${n(o.amount)} ಮಳೆಯಲ್ಲೂ ${o.rainDays} ದಿನದಲ್ಲಿ ತೀರುತ್ತದೆ. ನನಗೆ ಒಪ್ಪಿಗೆ.`,
    less: (o, c) => `ಅಂಗಡಿಗೆ ಈಗ ಸುಮಾರು ${n(o.amount)} ಸಾಕು. ಶುಲ್ಕ ${n(c.fee)} ರಿಂದ ${n(o.fee)} ಗೆ ಇಳಿಯುತ್ತದೆ.`, take: o => `${n(o.amount)} ಅಗತ್ಯಕ್ಕೆ ಸಾಕು. ಶುಲ್ಕ ${n(o.fee)}. ನಮಗೆ ಒಪ್ಪಿಗೆ.`, deal: o => `ಒಪ್ಪಂದ: ${n(o.amount)}, ಮಳೆಯಲ್ಲೂ ${o.rainDays} ದಿನ.` },
};
const LANG = { mr: 'Marathi', hi: 'Hindi', kn: 'Kannada', en: 'English' };
const ROLE = {
  lender: `You are the lender's agent. You protect repayment. Your rule: the whole khata must clear within ${RAIN_LIMIT} days even if a rain week hits. You want to lend as much as your rule allows. Object to any amount marked passesMyRule=false and counter with one that passes. You may accept only an amount that passes. The shop is free to borrow less: never push it to take more than Saathi proposes; if Saathi's amount passes, accept it. When you object, say why with the asked amount's rain-week days.`,
  saathi: `You are Saathi, the shopkeeper's agent. You work for the shop, not the lender. You want enough money for the real need, the smallest fee and the shortest debt. If the shop asked for more than it needs, argue for less. If the amount on the table already fits the need, accept it.`,
};

/** plan: { ask, options: [{amount, fee, days, rainDays, passes}], need: {amount, title}|null } */
export async function negotiate(plan, lang, { useAI, onTurn = () => {} }) {
  const at = a => plan.options.find(o => o.amount === a), L = SAY[lang] || SAY.en;
  const best = plan.options.filter(o => o.passes).sort((a, b) => b.amount - a.amount)[0];
  if (!best) return { turns: [], final: null };
  const target = plan.need && at(plan.need.amount) && plan.need.amount <= best.amount ? at(plan.need.amount) : best;
  const turns = []; let table = at(plan.ask), final = null, ai = !!useAI && !!OPENAI_KEY;
  // What a careful agent would do: the fallback when the model is off, slow or breaks a rule
  const careful = who => {
    if (who === 'lender') {
      if (!table.passes) return { move: 'counter', o: best, say: L.object(table, best) };
      return turns.length ? { move: 'accept', o: table, say: L.deal(table) } : { move: 'counter', o: table, say: L.fine(table) };
    }
    return target.amount < table.amount ? { move: 'counter', o: target, say: L.less(target, table) } : { move: 'accept', o: table, say: L.take(table) };
  };
  for (let i = 0; i < MAX_TURNS && !final; i++) {
    const who = i % 2 ? 'saathi' : 'lender', safe = careful(who); let t = safe, by = 'rules';
    if (ai) try { const m = await think(who, plan, table, turns, lang); if (m) { t = m; by = 'openai'; } } catch (e) { console.warn('[negotiation] continuing with rules:', e.message); ai = false; }
    if (breaksRules(who, t, table, turns.length)) { t = safe; by = 'rules'; }
    if (t.move === 'counter' && t.o.amount === table.amount && i > 0) t = { ...t, move: 'accept' };
    table = t.o;
    const turn = { who, move: t.move, amount: t.o.amount, say: t.say, by };
    turns.push(turn); onTurn(turn);
    if (t.move === 'accept') final = t.o;
  }
  final ||= table.passes && table.amount <= best.amount ? table : best;
  return { turns, final, asked: at(plan.ask), source: turns.some(t => t.by === 'openai') ? 'openai' : 'offline' };
}

/** The referee. Above all: once Saathi has named an amount, the lender can never push the shop into a bigger loan. */
export function breaksRules(who, t, table, turnsSoFar) {
  if (t.move === 'accept' && (t.o.amount !== table.amount || !table.passes)) return true;
  if (who === 'lender') return !t.o.passes || turnsSoFar > 0 && t.o.amount > table.amount;
  return turnsSoFar > 0 && t.o.amount > table.amount;
}
async function think(who, plan, table, turns, lang) {
  const options = plan.options.map(o => ({ amount: o.amount, fee: o.fee, daysToClear: o.days, daysToClearIfRainWeek: o.rainDays, ...(who === 'lender' ? { passesMyRule: o.passes } : {}) }));
  const facts = { shopAskedFor: plan.ask, onTheTable: table.amount, testedOptions: options, ...(who === 'saathi' && plan.need ? { realNeed: { amount: plan.need.amount, why: plan.need.title } } : {}) };
  const r = await openai('/chat/completions', json({ model: CHAT_MODEL, store: false, max_completion_tokens: 600, ...(EFFORT ? { reasoning_effort: EFFORT } : {}),
    messages: [{ role: 'system', content: `${ROLE[who]}

You are negotiating one small loan with the other agent. Choose only an amount from testedOptions. "counter" puts a different amount on the table; "accept" agrees to onTheTable exactly.
"say" is one or two short spoken sentences to the other agent, at most 28 words, in ${LANG[lang] || 'English'}, in plain words a shopkeeper understands. Give one concrete reason with a number from the facts. Copy numbers exactly in digits, write amounts as ₹ with Indian grouping (₹23,500), and never calculate new ones. A fee or number of days belongs only to its own amount. No field names.` },
      { role: 'user', content: JSON.stringify({ facts, conversation: turns.map(t => ({ from: t.who, move: t.move, amount: t.amount, said: t.say })) }) }],
    response_format: { type: 'json_schema', json_schema: { name: 'move', strict: true, schema: { type: 'object', additionalProperties: false, required: ['move', 'amount', 'say'],
      properties: { move: { type: 'string', enum: ['counter', 'accept'] }, amount: { type: 'integer', enum: plan.options.map(o => o.amount) }, say: { type: 'string' } } } } } }), 7000);
  const m = JSON.parse((await r.json()).choices[0].message.content), o = plan.options.find(x => x.amount === m.amount);
  if (!o || !m.say) return null;
  return wordsMatch(m.say, [o, table, plan.options.find(x => x.amount === plan.ask)], plan) ? { move: m.move, o, say: m.say.trim() } : null;
}
/** Every number spoken must belong to an amount that is also named in the sentence, or to the pick itself. */
export function wordsMatch(say, near, plan) {
  const said = (say.replace(/[०-९]/g, d => d.charCodeAt(0) - 0x966).replace(/[೦-೯]/g, d => d.charCodeAt(0) - 0xCE6).replace(/(\d),(?=\d)/g, '$1').match(/\d+(\.\d+)?/g) || []).map(Number);
  const ok = new Set([RAIN_LIMIT, plan.ask, ...plan.options.map(o => o.amount)]);
  for (const o of plan.options) if (o === near[0] || said.includes(o.amount)) [o.fee, o.days, o.rainDays].forEach(v => ok.add(v));
  if (near[1]) ok.add(near[1].fee); // "cuts the fee from ..."
  return said.every(v => ok.has(v));
}
