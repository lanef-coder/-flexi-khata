// The agent loop. A goal comes in; the model picks tools, reads the results, and picks again until it can answer.
// Tools read and test. The only "action" tool prepares a card that a person must approve, so an agent can never lend,
// collect or change a limit by itself.
import { OPENAI_KEY, CHAT_MODEL, openai, json, amountsAreReal, turnsFrom } from './assistant.mjs';

const MAX_ROUNDS = 5;
// gpt-6 chat completions accept tools only with reasoning off. Set OPENAI_REASONING='' for models without this option.
const EFFORT = process.env.OPENAI_REASONING ?? 'none';
export const agentReady = () => !!OPENAI_KEY;

/** tools: { name: { about, props, required, run(args) } } */
export async function runAgent({ system, tools, context, message, history = [], lang, onStep = () => {} }) {
  const defs = Object.entries(tools).map(([name, t]) => ({ type: 'function', function: { name, description: t.about,
    parameters: { type: 'object', properties: t.props || {}, required: t.required || [], additionalProperties: false } } }));
  const messages = [{ role: 'system', content: system }, ...turnsFrom(history),
    { role: 'user', content: `<context>\n${JSON.stringify({ ...context, language: lang })}\n</context>\n\n${message}` }];
  const steps = [], results = []; let card = null, corrected = false;
  const deadline = Date.now() + 18_000; // past this the built-in assistant answers instead
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const r = await openai('/chat/completions', json({ model: CHAT_MODEL, store: false, max_completion_tokens: 2500, messages, tools: defs, ...(EFFORT ? { reasoning_effort: EFFORT } : {}),
      tool_choice: round === MAX_ROUNDS - 1 ? 'none' : 'auto' }), Math.min(12_000, Math.max(1, deadline - Date.now())));
    const m = (await r.json()).choices?.[0]?.message;
    if (!m) throw new Error('empty reply');
    if (!m.tool_calls?.length) {
      const reply = (m.content || '').trim();
      if (!reply) throw new Error('empty reply');
      const wrong = problemWith(reply, card, results, amountsAreReal(reply, [context, results], message + ' ' + history.filter(h => h.role === 'user').map(h => h.text).join(' ')));
      if (wrong && !corrected) { // one chance to correct itself
        corrected = true; messages.push({ role: 'assistant', content: reply }, { role: 'user', content: `<check_failed>${wrong} Rewrite the answer for the merchant or operator, in the same language, without mentioning this check.</check_failed>` }); continue;
      }
      if (wrong) throw new Error('the reply did not match the data');
      return { reply, steps, card, source: 'openai' };
    }
    messages.push({ role: 'assistant', content: m.content || null, tool_calls: m.tool_calls });
    for (const c of m.tool_calls) {
      const out = callTool(tools, c.function.name, c.function.arguments);
      if (out.card) card = out.card;
      const step = { tool: c.function.name, note: out.note || '', ok: !out.error };
      steps.push(step); onStep(step);
      const { note, card: _, ...data } = out; results.push(data);
      messages.push({ role: 'tool', tool_call_id: c.id, content: JSON.stringify(data) });
    }
  }
  throw new Error('no answer in time');
}

/** Code, not the model, has the last word on figures: amounts must exist, and loan terms must be those on the card. */
export function problemWith(reply, card, results, amountsOk) {
  if (!amountsOk) return 'A rupee amount in your answer is not in the tool results. Use only amounts from the tools.';
  const said = new Set((reply.replace(/[०-९]/g, d => d.charCodeAt(0) - 0x966).replace(/[೦-೯]/g, d => d.charCodeAt(0) - 0xCE6).replace(/(\d),(?=\d)/g, '$1').match(/\d+/g) || []).map(Number));
  const tests = results.filter(t => t.daysToClear && t.amount && t.fee), termsOf = t => [t.fee, t.daysToClear, t.daysToClearIfRainWeek];
  const shown = card && card.action === 'loan' ? tests.filter(t => t.amount === card.amount) : tests.filter(t => said.has(t.amount));
  const right = new Set(shown.flatMap(termsOf));
  if (!tests.some(t => termsOf(t).some(v => said.has(v) && !right.has(v)))) return '';
  if (card && card.action === 'loan') return `You quoted terms of a different loan. The prepared card is ₹${card.amount}: fee ₹${card.fee}, about ${card.days} days to clear, about ${card.rainDays} days with a rain week. Quote only these terms.`;
  return 'You quoted a fee or clear time without the loan amount it was tested for, or next to a different loan amount. Tests: ' + tests.map(t => `₹${t.amount}: fee ₹${t.fee}, ${t.daysToClear} days, ${t.daysToClearIfRainWeek} with a rain week`).join('; ') + '. Name the tested amount with its own terms.';
}
function callTool(tools, name, args) {
  if (!Object.hasOwn(tools, name)) return { error: 'Unknown tool' };
  try { return tools[name].run(typeof args === 'string' ? JSON.parse(args || '{}') : args); } catch (e) { return { error: e.message }; }
}

export const SAATHI = `You are Saathi, an AI agent inside the Flexi-Khata app for small shop owners in India who take Paytm QR payments.

Flexi-Khata is working-capital credit from a partner NBFC; Paytm is the lending service provider. The lender pays the merchant's supplier or employee directly. Repayment is a small share of each day's QR settlement. When sales fall below the shop's floor, that day's repayment is ₹0 with no penalty. Fees are flat. Prepaying is free. Limits never rise by themselves; the merchant must ask.

How to work:
- Use tools to check facts before answering. Never state a sales, forecast, loan or fee figure you haven't seen in the context or a tool result, and copy amounts exactly. Don't calculate new amounts.
- When the merchant wants money, plan it: check the forecast and the khata, then use test_loan (leave the amount out to size it to the next need; say they can pick less). If they ask for more than is safe or available, say so plainly and offer the safe amount. If they need less, test that smaller amount. Don't push a loan on someone who didn't ask for one.
- When a plan is clear and the merchant wants to go ahead or asked for money, use prepare_action. It only prepares a card; the merchant reads the Key Fact Statement and approves. Never say money has been sent, a limit has been raised or a khata has been closed.
- Today's loan payment (context.todaysPayment, or any question such as "should I pay today?", "skip today", "not today"): use todays_payment first. Give a fact, your advice and why. If they want to skip or pay, use prepare_action with skip_today (pick the closest reason) or pay_today. A skip is always allowed, has no penalty, and is added to tomorrow's payment. Never suggest a new loan to someone who can't pay today.
- Credit is locked to business use: it can only be paid to a verified supplier or an employee's salary. It never goes to the merchant's own account, to cash, rent or personal use. If asked for that, say no plainly and offer to pay a supplier or a salary instead.
- "Pay Meena's salary", "pay my supplier 20000": use list_payees to find the person (match names said in any language), then prepare_action with pay, the payee id and the amount. If no amount is given, use the usual amount, or for staff the salary still unpaid this month. If it is blocked, say why. If nobody matches, ask them to add the person under Pay.
- Past payments and transactions: use recent_transactions.
- "What if it rains?" about a running khata: use rain_check.
- A fee and clear time belong only to the exact amount tested. Never attach them to another amount, such as the maximum.
- If they ask for more than is available, test the largest amount available, not the default size.
- A forecast is an estimate: say "about". Never promise approval.
- Don't give investment, tax or legal advice (decline in one sentence, without adding shop figures), and don't help with things unrelated to the shop's sales and khata; point to the Paytm help centre.

If context.spoken is true, this is a voice call: answer in at most two short sentences and 35 words, and say "tap the button" if a card is ready. Give a fact from the data, then your decision or advice, then why. Never use emojis. Write for a busy shopkeeper on a phone: two to four short sentences, plain words, no tables, headings or markdown, amounts as ₹ with Indian grouping (₹1,20,000). Include the trade-off when you recommend a loan (fee, and how much longer a rain week would make it). Reply in the language in the context ("language": mr Marathi, hi Hindi, kn Kannada, en English) unless the merchant writes in another language; then match theirs.`;

export const RISK = `You are the Flexi-Khata risk agent for Paytm's lending operations team. You watch a small demo portfolio of QR merchants with synthetic data.

Use tools before answering. Never state a figure you haven't seen in the context or a tool result; copy amounts exactly and don't calculate new ones. You can read and stress-test; you can't lend, collect, change limits or contact merchants, and credit decisions belong to the partner NBFC. Recommend what a person should check next.

Answer in plain English in at most 90 words. Lead with the answer. Use short lines starting with "- " for a list of shops. No headings, bold or tables. If nothing needs attention, say so. Politely decline topics outside this portfolio.`;
