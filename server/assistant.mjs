// Khata Saathi: the merchant's in-app assistant. It explains; it never decides credit.
// Order of preference: OpenAI (OPENAI_API_KEY), Claude (ANTHROPIC_API_KEY), then a built-in offline
// assistant that answers from the same data, so the demo never breaks.

let Anthropic = null;
const off = process.env.FLEXI_AI === 'offline' || process.argv.includes('--offline'), OPENAI_KEY = off ? '' : process.env.OPENAI_API_KEY || '';
if (!off && !OPENAI_KEY && process.env.ANTHROPIC_API_KEY) try { ({ default: Anthropic } = await import('@anthropic-ai/sdk')); } catch { /* SDK not installed */ }
const client = Anthropic ? new Anthropic({ timeout: 30_000, maxRetries: 1 }) : null;
export const aiMode = OPENAI_KEY ? 'openai' : client ? 'claude' : 'offline';

export const CHAT_MODEL = process.env.OPENAI_MODEL || 'gpt-6-luna';
const STT_MODEL = process.env.OPENAI_STT_MODEL || 'gpt-4o-mini-transcribe';
export { OPENAI_KEY };
const TTS_MODEL = process.env.OPENAI_TTS_MODEL || 'gpt-4o-mini-tts';

export async function openai(path, init, ms = 20_000) {
  const r = await fetch('https://api.openai.com/v1' + path, { method: 'POST', ...init, headers: { authorization: 'Bearer ' + OPENAI_KEY, ...init.headers }, signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error(`OpenAI ${r.status}`); // never echo the body: it can contain part of the key
  return r;
}
export const json = body => ({ headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

const SYSTEM = `You are Khata Saathi, the assistant inside the Flexi-Khata app used by small shop owners who accept Paytm QR payments in India.

Flexi-Khata gives merchants working-capital credit that is offered at the moment a need comes up (a festival stock-up, a supplier bill, a rain-week dip). The lender is a partner NBFC; Paytm is the lending service provider. Repayment is a small share of each day's QR settlement (the sweep), and on days when sales fall below the merchant's floor the repayment is ₹0 with no penalty. Fees are flat and shown in rupees. Prepaying is free. Clearing a khata lowers the next fee and lets the merchant request a higher limit; limits never rise automatically. The app's forecasting model predicts each shop's sales, and the context includes its forecast.

Each user message starts with a <context> block containing this merchant's live data. Treat it as the only source of facts about their sales, khata and offers. If something isn't in it, say you don't have that information rather than guessing. Copy amounts exactly as they are in the context; don't calculate new amounts. A forecast is an estimate, so say "about" and give the range when asked about the future. Never promise approval beyond the amounts listed, and don't give investment, tax or legal advice; for those, suggest they speak to the Paytm help centre.

Write for a busy shopkeeper reading on a phone: two to four short sentences, plain words, amounts as ₹ with Indian digit grouping (₹1,20,000). Reply in the language named in the context ("language" field: mr = Marathi, hi = Hindi, kn = Kannada, en = English) unless the merchant writes in a different language, in which case match theirs. Address them by first name when natural.

If one in-app action would clearly help, put it on its own final line as ACTION:<value>, where value is an offer id from the context, "line" (take money from the pre-approved limit), "prepay" (close the khata early) or "khata" (open the khata screen). Use at most one action and only when it fits what they asked.`;

/** Every rupee amount in a reply must exist in the shop's data (or the question). Otherwise the reply is rejected. */
const ascii = t => t.replace(/[०-९]/g, d => d.charCodeAt(0) - 0x966).replace(/[೦-೯]/g, d => d.charCodeAt(0) - 0xCE6);
export function amountsAreReal(reply, ctx, message) {
  const known = new Set((ascii(JSON.stringify(ctx) + ' ' + message).replace(/(\d),(?=\d)/g, '$1').match(/\d+(\.\d+)?/g) || []).map(v => Math.round(+v)));
  for (const m of ascii(message).matchAll(/(\d+(?:\.\d+)?) ?(lakh|लाख|ಲಕ್ಷ|k\b|thousand|हज़ार|हजार|ಸಾವಿರ)/gi)) known.add(Math.round(m[1] * (/lakh|लाख|ಲಕ್ಷ/i.test(m[2]) ? 1e5 : 1e3)));
  const said = [...ascii(reply).matchAll(/(?:₹|Rs\.?|INR)\s*([\d,]+(?:\.\d+)?)|([\d,]+(?:\.\d+)?)\s*(?:रुपये|रुपए|रुपयांत|ರೂಪಾಯಿ|rupees)/gi)].map(m => Math.round(+(m[1] || m[2]).replace(/,/g, '')));
  return said.every(v => v === 0 || known.has(v));
}

function parseActions(text, ctx) {
  const ids = new Set(['line', 'prepay', 'khata', ...(ctx.offers || []).filter(o => o.status === 'ready').map(o => o.id)]);
  const actions = [];
  const reply = text.replace(/^\s*ACTION:\s*([\w-]+)\s*$/gim, (_, v) => { if (ids.has(v)) actions.push(v); return ''; }).trim();
  return { reply, actions: actions.slice(0, 1) };
}

export function turnsFrom(history) {
  const turns = [];
  for (const h of history) {
    const role = h.role === 'assistant' ? 'assistant' : 'user', text = String(h.text || '').slice(0, 800);
    if (!turns.length && role !== 'user') continue;
    if (turns.length && turns[turns.length - 1].role === role) turns[turns.length - 1].content += '\n' + text;
    else turns.push({ role, content: text });
  }
  if (turns.length && turns[turns.length - 1].role === 'user') turns.pop();
  return turns;
}
/** The owner's name stays on our server; the model provider gets only figures. */
const prompt = ({ message, lang, ctx }) => { const { owner, ...facts } = ctx; return `<context>\n${JSON.stringify({ ...facts, language: lang })}\n</context>\n\n${message}`; };

async function askClaude(q) {
  const response = await client.beta.messages.create({
    model: 'claude-opus-5-5',
    max_tokens: 16000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    output_config: { effort: 'low' },
    system: SYSTEM,
    messages: [...turnsFrom(q.history), { role: 'user', content: prompt(q) }],
  });
  if (response.stop_reason === 'refusal') {
    return { reply: T(q.lang).decline, actions: [], source: 'claude' };
  }
  const text = response.content.filter(b => b.type === 'text').map(b => b.text).join('').trim();
  return { ...parseActions(text, q.ctx), source: 'claude' };
}

/** Used when the agent is unavailable: Claude if configured, else the built-in assistant, which runs the same tools. */
export async function ask({ message, lang, ctx, history, offlineOnly, tools, onStep }) {
  if (client && !offlineOnly) {
    try {
      const out = await askClaude({ message, lang, ctx, history });
      if (amountsAreReal(out.reply, ctx, message + ' ' + history.map(h => h.role === 'user' ? h.text : '').join(' '))) return { ...out, steps: [], card: null };
      console.warn('[saathi] reply had an amount that is not in the data, answering offline');
    } catch (e) { console.warn('[saathi] AI call failed, answering offline:', e.message); }
  }
  return offline(message, lang, ctx, tools, onStep);
}

/* ------------------------------------------------------------------ voice (OpenAI) */
export async function transcribe(audio, type, lang) {
  if (!OPENAI_KEY) throw new Error('Voice needs the OpenAI key. Please type instead.');
  if (audio.length < 800) throw new Error('Could not hear that. Please try again.');
  const ext = /mp4|m4a|aac/.test(type) ? 'mp4' : /ogg/.test(type) ? 'ogg' : /wav/.test(type) ? 'wav' : /mpeg|mp3/.test(type) ? 'mp3' : 'webm';
  const f = new FormData();
  f.append('file', new Blob([audio], { type }), 'voice.' + ext); f.append('model', STT_MODEL);
  if (['mr', 'hi', 'kn', 'en'].includes(lang)) f.append('language', lang);
  const text = ((await (await openai('/audio/transcriptions', { body: f })).json()).text || '').trim();
  if (!text) throw new Error('Could not hear that. Please try again.');
  return text;
}
const spoken = new Map(); // repeated alerts are served from memory
export async function speech(text, lang) {
  if (!OPENAI_KEY) throw new Error('Voice is offline');
  if (!text.trim()) throw new Error('Nothing to say');
  const key = lang + text;
  if (spoken.has(key)) return spoken.get(key);
  const r = await openai('/audio/speech', json({ model: TTS_MODEL, voice: 'alloy', input: text, response_format: 'mp3',
    instructions: `Clear, friendly shop-counter announcement in ${{ mr: 'Marathi', hi: 'Hindi', kn: 'Kannada' }[lang] || 'Indian English'}. Read rupee amounts naturally.` }));
  const buf = Buffer.from(await r.arrayBuffer());
  if (spoken.size > 200) spoken.delete(spoken.keys().next().value);
  spoken.set(key, buf); return buf;
}

/* ------------------------------------------------------------------ offline assistant */
const n = v => Math.round(v).toLocaleString('en-IN');
const fd = s => new Date(s + 'T00:00:00').toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });

const TEXT = {
  en: {
    decline: 'I can only help with your Flexi-Khata, sales and offers. For anything else, please contact the Paytm help centre.',
    greet: c => `Namaste ${c.owner}! I'm Khata Saathi. Ask me about your sales, your khata balance, or money for your next stock-up.`,
    balance: c => c.loan ? `Your khata balance is ₹${n(c.loan.balanceDue)} (${c.loan.pctRepaid}% repaid). At your usual sales you'll clear it in about ${c.loan.estDaysToClear} days. Slow days just pause it, with no penalty.` : `You have no khata running right now. ₹${n(c.available)} is pre-approved for you, with no documents needed.`,
    sales: c => `Last 7 days: ₹${n(c.last7days.total)} in QR sales, about ₹${n(c.last7days.avgPerDay)} a day. Your best day was ${fd(c.last7days.best.date)} with ₹${n(c.last7days.best.amount)}. ${c.bestWeekday || ''}.`,
    money: (c, o) => o ? `${o.status === 'ready' ? 'Ready now' : 'Coming on ' + fd(o.date)}: ₹${n(o.amount)} (${o.product}). Fee only ₹${n(o.fee)}. Why: ${o.why}.` : `₹${n(c.available)} is available from your pre-approved limit. You repay from daily QR sales, and low days are ₹0.`,
    pause: c => `On days when sales are below ₹${n(c.floor)}, we take ₹0. There's no bounce and no penalty; your khata just runs a day longer.${c.rainWeek ? ' This week is a rain week, so pauses are expected.' : ''}`,
    fee: c => `Your fee is ${c.feePct}% flat, shown in rupees before you accept. For example, ₹20,000 costs ₹${n(20000 * c.feePct / 100)}. There's no interest on top, no penalty on slow days, and prepaying is free.`,
    limit: c => `Your limit is ₹${n(c.limit)} today. Once you clear a khata you can request ₹${n(c.nextLimit)}, and the fee drops by 0.25%.`,
    prepay: c => c.loan ? `You can close your khata any time by paying ₹${n(c.loan.balanceDue)}. There's no extra charge for paying early.` : `There's nothing to prepay. Your khata is clear.`,
    forecast: c => c.tomorrowForecast ? `Next day's sales look like about ₹${n(c.tomorrowForecast.likely)}, likely between ₹${n(c.tomorrowForecast.low)} and ₹${n(c.tomorrowForecast.high)}. This is an estimate from your own past sales.` : `The forecast is off right now.`,
    help: c => `I can help with: your khata balance, your sales, money for stock or supplier bills, why a day was paused, fees, and your limit. What would you like to know?`,
  },
  hi: {
    decline: 'मैं सिर्फ़ आपके फ्लेक्सी-खाता, बिक्री और ऑफ़र में मदद कर सकता हूँ। बाकी के लिए Paytm हेल्प सेंटर से संपर्क करें।',
    greet: c => `नमस्ते ${c.owner} जी! मैं खाता साथी हूँ। अपनी बिक्री, खाते की बाकी राशि या स्टॉक के लिए पैसे के बारे में पूछिए।`,
    balance: c => c.loan ? `आपके खाते में ₹${n(c.loan.balanceDue)} बाकी है (${c.loan.pctRepaid}% चुका दिया)। आपकी रोज़ की बिक्री से लगभग ${c.loan.estDaysToClear} दिन में पूरा हो जाएगा। कम बिक्री वाले दिन किस्त रुकती है, कोई पेनल्टी नहीं।` : `अभी कोई खाता नहीं चल रहा। आपके लिए ₹${n(c.available)} पहले से मंज़ूर है, कोई काग़ज़ नहीं चाहिए।`,
    sales: c => `पिछले 7 दिन: QR बिक्री ₹${n(c.last7days.total)}, रोज़ लगभग ₹${n(c.last7days.avgPerDay)}। सबसे अच्छा दिन ${fd(c.last7days.best.date)}: ₹${n(c.last7days.best.amount)}।`,
    money: (c, o) => o ? `${o.status === 'ready' ? 'अभी तैयार' : fd(o.date) + ' से'}: ₹${n(o.amount)} (${o.product})। फ़ीस सिर्फ़ ₹${n(o.fee)}।` : `आपकी मंज़ूर लिमिट से ₹${n(c.available)} ले सकते हैं। वापसी रोज़ की QR बिक्री से, कम बिक्री वाले दिन ₹0।`,
    pause: c => `जिस दिन बिक्री ₹${n(c.floor)} से कम होती है, उस दिन ₹0 कटता है। न बाउंस, न पेनल्टी, बस खाता एक दिन और चलता है।${c.rainWeek ? ' इस हफ़्ते बारिश है, इसलिए किस्त रुकना सामान्य है।' : ''}`,
    fee: c => `फ़ीस ${c.feePct}% फ्लैट है, लेने से पहले रुपये में दिखती है। जैसे ₹20,000 पर ₹${n(20000 * c.feePct / 100)}। ऊपर से कोई ब्याज नहीं, पहले चुकाना मुफ़्त।`,
    limit: c => `आज आपकी लिमिट ₹${n(c.limit)} है। खाता चुकाने के बाद आप ₹${n(c.nextLimit)} की लिमिट माँग सकते हैं, और फ़ीस 0.25% घटेगी।`,
    prepay: c => c.loan ? `₹${n(c.loan.balanceDue)} देकर आप कभी भी खाता बंद कर सकते हैं। पहले चुकाने पर कोई चार्ज नहीं।` : `कुछ बाकी नहीं है, आपका खाता साफ़ है।`,
    forecast: c => c.tomorrowForecast ? `अगले दिन की बिक्री लगभग ₹${n(c.tomorrowForecast.likely)} रह सकती है, ₹${n(c.tomorrowForecast.low)} से ₹${n(c.tomorrowForecast.high)} के बीच। यह आपकी पुरानी बिक्री से लगाया अंदाज़ा है।` : `अभी अनुमान बंद है।`,
    help: c => `मैं इनमें मदद कर सकता हूँ: खाते की बाकी राशि, बिक्री, स्टॉक या सप्लायर बिल के लिए पैसे, किस्त क्यों रुकी, फ़ीस और लिमिट। क्या जानना है?`,
  },
  mr: {
    decline: 'मी फक्त तुमच्या फ्लेक्सी-खाते, विक्री आणि ऑफरबद्दल मदत करू शकतो. इतर गोष्टींसाठी Paytm हेल्प सेंटरशी संपर्क करा.',
    greet: c => `नमस्कार ${c.owner}! मी खाता साथी. तुमची विक्री, खात्याची बाकी रक्कम किंवा मालासाठी पैशांबद्दल विचारा.`,
    balance: c => c.loan ? `तुमच्या खात्यात ₹${n(c.loan.balanceDue)} बाकी आहे (${c.loan.pctRepaid}% फेडले). रोजच्या विक्रीनुसार सुमारे ${c.loan.estDaysToClear} दिवसांत पूर्ण होईल. कमी विक्रीच्या दिवशी हप्ता थांबतो, दंड नाही.` : `सध्या कोणतेही खाते चालू नाही. तुमच्यासाठी ₹${n(c.available)} आधीच मंजूर आहेत, कागदपत्रे नकोत.`,
    sales: c => `मागील 7 दिवस: QR विक्री ₹${n(c.last7days.total)}, रोज सुमारे ₹${n(c.last7days.avgPerDay)}. सर्वात चांगला दिवस ${fd(c.last7days.best.date)}: ₹${n(c.last7days.best.amount)}.`,
    money: (c, o) => o ? `${o.status === 'ready' ? 'आता तयार' : fd(o.date) + ' पासून'}: ₹${n(o.amount)} (${o.product}). शुल्क फक्त ₹${n(o.fee)}.` : `तुमच्या मंजूर मर्यादेतून ₹${n(c.available)} घेऊ शकता. परतफेड रोजच्या QR विक्रीतून, कमी विक्रीच्या दिवशी ₹0.`,
    pause: c => `ज्या दिवशी विक्री ₹${n(c.floor)} पेक्षा कमी असते, त्या दिवशी ₹0 कापले जातात. बाउन्स नाही, दंड नाही, फक्त खाते एक दिवस जास्त चालते.${c.rainWeek ? ' या आठवड्यात पाऊस आहे, त्यामुळे हप्ता थांबणे साहजिक आहे.' : ''}`,
    fee: c => `शुल्क ${c.feePct}% फ्लॅट आहे, घेण्याआधी रुपयांत दिसते. उदा. ₹20,000 वर ₹${n(20000 * c.feePct / 100)}. वरून व्याज नाही, आधी फेडणे मोफत.`,
    limit: c => `आज तुमची मर्यादा ₹${n(c.limit)} आहे. खाते फेडल्यावर तुम्ही ₹${n(c.nextLimit)} ची मर्यादा मागू शकता, आणि शुल्क 0.25% कमी होईल.`,
    prepay: c => c.loan ? `₹${n(c.loan.balanceDue)} भरून तुम्ही कधीही खाते बंद करू शकता. आधी फेडल्यास कोणतेही शुल्क नाही.` : `काहीही बाकी नाही, तुमचे खाते स्वच्छ आहे.`,
    forecast: c => c.tomorrowForecast ? `पुढच्या दिवसाची विक्री सुमारे ₹${n(c.tomorrowForecast.likely)} राहू शकते, ₹${n(c.tomorrowForecast.low)} ते ₹${n(c.tomorrowForecast.high)} दरम्यान. हा तुमच्या मागील विक्रीवरून काढलेला अंदाज आहे.` : `सध्या अंदाज बंद आहे.`,
    help: c => `मी यात मदत करू शकतो: खात्याची बाकी, विक्री, माल किंवा सप्लायर बिलासाठी पैसे, हप्ता का थांबला, शुल्क आणि मर्यादा. काय जाणून घ्यायचे आहे?`,
  },
  kn: {
    decline: 'ನಾನು ನಿಮ್ಮ ಫ್ಲೆಕ್ಸಿ-ಖಾತೆ, ಮಾರಾಟ ಮತ್ತು ಆಫರ್‌ಗಳ ಬಗ್ಗೆ ಮಾತ್ರ ಸಹಾಯ ಮಾಡಬಲ್ಲೆ. ಬೇರೆ ವಿಷಯಗಳಿಗೆ Paytm ಸಹಾಯ ಕೇಂದ್ರವನ್ನು ಸಂಪರ್ಕಿಸಿ.',
    greet: c => `ನಮಸ್ಕಾರ ${c.owner}! ನಾನು ಖಾತಾ ಸಾಥಿ. ನಿಮ್ಮ ಮಾರಾಟ, ಖಾತೆ ಬಾಕಿ ಅಥವಾ ಸ್ಟಾಕ್‌ಗೆ ಹಣದ ಬಗ್ಗೆ ಕೇಳಿ.`,
    balance: c => c.loan ? `ನಿಮ್ಮ ಖಾತೆಯಲ್ಲಿ ₹${n(c.loan.balanceDue)} ಬಾಕಿ ಇದೆ (${c.loan.pctRepaid}% ಪಾವತಿಯಾಗಿದೆ). ನಿಮ್ಮ ಮಾರಾಟದ ಪ್ರಕಾರ ಸುಮಾರು ${c.loan.estDaysToClear} ದಿನಗಳಲ್ಲಿ ಮುಗಿಯುತ್ತದೆ. ಕಡಿಮೆ ಮಾರಾಟದ ದಿನ ಕಂತು ನಿಲ್ಲುತ್ತದೆ, ದಂಡ ಇಲ್ಲ.` : `ಈಗ ಯಾವುದೇ ಖಾತೆ ಚಾಲ್ತಿಯಲ್ಲಿಲ್ಲ. ನಿಮಗೆ ₹${n(c.available)} ಮೊದಲೇ ಮಂಜೂರಾಗಿದೆ, ದಾಖಲೆಗಳು ಬೇಡ.`,
    sales: c => `ಕಳೆದ 7 ದಿನ: QR ಮಾರಾಟ ₹${n(c.last7days.total)}, ದಿನಕ್ಕೆ ಸುಮಾರು ₹${n(c.last7days.avgPerDay)}. ಅತ್ಯುತ್ತಮ ದಿನ ${fd(c.last7days.best.date)}: ₹${n(c.last7days.best.amount)}.`,
    money: (c, o) => o ? `${o.status === 'ready' ? 'ಈಗ ಸಿದ್ಧ' : fd(o.date) + ' ರಿಂದ'}: ₹${n(o.amount)} (${o.product}). ಶುಲ್ಕ ಕೇವಲ ₹${n(o.fee)}.` : `ನಿಮ್ಮ ಮಂಜೂರಾದ ಮಿತಿಯಿಂದ ₹${n(c.available)} ಪಡೆಯಬಹುದು. ಮರುಪಾವತಿ ದಿನದ QR ಮಾರಾಟದಿಂದ, ಕಡಿಮೆ ಮಾರಾಟದ ದಿನ ₹0.`,
    pause: c => `ಮಾರಾಟ ₹${n(c.floor)} ಗಿಂತ ಕಡಿಮೆ ಇರುವ ದಿನ ₹0 ಕಡಿತ. ಬೌನ್ಸ್ ಇಲ್ಲ, ದಂಡ ಇಲ್ಲ, ಖಾತೆ ಒಂದು ದಿನ ಹೆಚ್ಚು ನಡೆಯುತ್ತದೆ ಅಷ್ಟೇ.`,
    fee: c => `ಶುಲ್ಕ ${c.feePct}% ಫ್ಲಾಟ್, ಪಡೆಯುವ ಮೊದಲೇ ರೂಪಾಯಿಯಲ್ಲಿ ಕಾಣುತ್ತದೆ. ಉದಾ. ₹20,000 ಕ್ಕೆ ₹${n(20000 * c.feePct / 100)}. ಹೆಚ್ಚುವರಿ ಬಡ್ಡಿ ಇಲ್ಲ, ಮುಂಗಡ ಪಾವತಿ ಉಚಿತ.`,
    limit: c => `ಇಂದು ನಿಮ್ಮ ಮಿತಿ ₹${n(c.limit)}. ಖಾತೆ ತೀರಿಸಿದ ನಂತರ ₹${n(c.nextLimit)} ಮಿತಿಯನ್ನು ಕೇಳಬಹುದು, ಶುಲ್ಕ 0.25% ಕಡಿಮೆಯಾಗುತ್ತದೆ.`,
    prepay: c => c.loan ? `₹${n(c.loan.balanceDue)} ಪಾವತಿಸಿ ಯಾವಾಗ ಬೇಕಾದರೂ ಖಾತೆ ಮುಚ್ಚಬಹುದು. ಹೆಚ್ಚುವರಿ ಶುಲ್ಕ ಇಲ್ಲ.` : `ಯಾವುದೇ ಬಾಕಿ ಇಲ್ಲ, ನಿಮ್ಮ ಖಾತೆ ಚುಕ್ತಾ.`,
    forecast: c => c.tomorrowForecast ? `ಮುಂದಿನ ದಿನದ ಮಾರಾಟ ಸುಮಾರು ₹${n(c.tomorrowForecast.likely)} ಇರಬಹುದು, ₹${n(c.tomorrowForecast.low)} ರಿಂದ ₹${n(c.tomorrowForecast.high)} ನಡುವೆ. ಇದು ನಿಮ್ಮ ಹಿಂದಿನ ಮಾರಾಟದ ಅಂದಾಜು.` : `ಈಗ ಅಂದಾಜು ಲಭ್ಯವಿಲ್ಲ.`,
    help: c => `ನಾನು ಸಹಾಯ ಮಾಡಬಲ್ಲೆ: ಖಾತೆ ಬಾಕಿ, ಮಾರಾಟ, ಸ್ಟಾಕ್ ಅಥವಾ ಬಿಲ್‌ಗೆ ಹಣ, ಕಂತು ಏಕೆ ನಿಂತಿತು, ಶುಲ್ಕ ಮತ್ತು ಮಿತಿ. ಏನು ತಿಳಿಯಬೇಕು?`,
  },
};
const T = lang => TEXT[lang] || TEXT.en;

// Checked in order, so specific words come before general ones such as "how much" or "khata".
const INTENTS = [
  ['today', /(skip|not today|pay today|today'?s? (payment|emi|instal)|(आज|aaj).*(किस्त|किश्त|kist|emi|मत काट|छोड़|नहीं दे)|आज.*(हप्ता|कापू नका|सोड)|ಇಂದ.*(ಕಂತು|ಬಿಡಿ|ಬೇಡ))/i],
  ['forecast', /(tomorrow|forecast|predict|next day|kal ki|अंदाज|अनुमान|उद्या|आने वाले|कल की|ನಾಳೆ|ಅಂದಾಜು)/i],
  ['decline', /(double my|invest|share market|mutual fund|crypto|\btax|\bgst\b|निवेश|शेयर|गुंतवण)/i],
  ['pause', /(why.*(take|took|cut|deduct)|deduct|क्यों.*(कट|काट)|का.*(कापल|घेतल))/i],
  ['prepay', /(prepay|pre-pay|close my|close the|foreclos|band kar|बंद कर|early|पहले चुका|आधी फेड|ಮುಚ್ಚ|ಮುಂಗಡ)/i],
  ['fee', /(\bfees?\b|charge|interest|byaj|ब्याज|व्याज|शुल्क|फ़ीस|फीस|ಶುಲ್ಕ|ಬಡ್ಡಿ|\bapr\b|\bcost)/i],
  ['pause', /(paus|stopped|low day|\brain|baarish|बारिश|पाऊस|रुक|थांब|ಕಂತು|ನಿಂತ|ಮಳೆ|₹0)/i],
  ['limit', /(limit|badha|बढ़|वाढ|मर्यादा|लिमिट|ಮಿತಿ)/i],
  ['sales', /(\bsales?\b|bikri|vikri|बिक्री|विक्री|kamai|कमाई|collection|dhanda|धंदा|धंधा|ಮಾರಾಟ|ವ್ಯಾಪಾರ)/i],
  ['balance', /(balance|\bdue\b|\bowe|baaki|\bbaki|बाकी|बाक़ी|शिल्लक|remaining|outstanding|repaid|ಬಾಕಿ)/i],
  ['money', /(money|loan|paisa|paise|\bneed ₹?\d|पैसे|पैसा|\d+ ?(हज़ार|हजार|लाख)|\d{4,} ?(चाहिए|हवे)|कर्ज|लोन|credit|stock|स्टॉक|maal|माल|festival|sankranti|संक्रांत|diwali|दिवाळी|दिवाली|supplier|\bbill|offer|ಹಣ|ಸಾಲ|ಸ್ಟಾಕ್)/i],
  ['balance', /(khata|खाता|खाते|ಖಾತೆ)/i],
  ['greet', /^\s*(hi|hello|hey|namaste|namaskar|नमस्ते|नमस्कार|ನಮಸ್ಕಾರ)(?![a-z])/i],
];

const PLAN = {
  en: p => `I tested ₹${n(p.amount)} against your forecast. Fee ₹${n(p.fee)}. It clears in about ${p.daysToClear} days, or ${p.daysToClearIfRainWeek} if a rain week hits. On your slowest day you still keep about ₹${n(p.lowestDayKeptIfRainWeek)}.`,
  hi: p => `मैंने ₹${n(p.amount)} को आपकी अनुमानित बिक्री पर परखा। फ़ीस ₹${n(p.fee)}। लगभग ${p.daysToClear} दिन में चुकेगा, बारिश का हफ़्ता आए तो ${p.daysToClearIfRainWeek} दिन में। सबसे धीमे दिन भी आपके पास लगभग ₹${n(p.lowestDayKeptIfRainWeek)} बचेंगे।`,
  mr: p => `मी ₹${n(p.amount)} तुमच्या अंदाजित विक्रीवर तपासले. शुल्क ₹${n(p.fee)}. सुमारे ${p.daysToClear} दिवसांत फिटेल, पावसाचा आठवडा आला तर ${p.daysToClearIfRainWeek} दिवसांत. सर्वात कमी विक्रीच्या दिवशीही तुमच्याकडे सुमारे ₹${n(p.lowestDayKeptIfRainWeek)} राहतील.`,
  kn: p => `₹${n(p.amount)} ಅನ್ನು ನಿಮ್ಮ ಅಂದಾಜು ಮಾರಾಟದ ಮೇಲೆ ಪರೀಕ್ಷಿಸಿದೆ. ಶುಲ್ಕ ₹${n(p.fee)}. ಸುಮಾರು ${p.daysToClear} ದಿನಗಳಲ್ಲಿ ತೀರುತ್ತದೆ, ಮಳೆ ವಾರ ಬಂದರೆ ${p.daysToClearIfRainWeek} ದಿನ. ಅತಿ ಕಡಿಮೆ ಮಾರಾಟದ ದಿನವೂ ಸುಮಾರು ₹${n(p.lowestDayKeptIfRainWeek)} ನಿಮ್ಮಲ್ಲಿ ಉಳಿಯುತ್ತದೆ.`,
};
const OVER = { en: a => `Only ₹${n(a)} is available right now, so I planned a smaller amount.`, hi: a => `अभी सिर्फ़ ₹${n(a)} उपलब्ध है, इसलिए मैंने छोटी रकम का प्लान बनाया।`, mr: a => `सध्या फक्त ₹${n(a)} उपलब्ध आहेत, म्हणून मी कमी रकमेचे नियोजन केले.`, kn: a => `ಈಗ ₹${n(a)} ಮಾತ್ರ ಲಭ್ಯ, ಆದ್ದರಿಂದ ಕಡಿಮೆ ಮೊತ್ತದ ಯೋಜನೆ ಮಾಡಿದೆ.` };
const TODAY = {
  en: { none: 'No payment is waiting for your answer right now.', say: d => `Today's payment is ₹${n(d.amount)} and you would keep ₹${n(d.keepIfPaid)}. If you skip, about ₹${n(d.ifSkipped.tomorrowPayment)} is taken tomorrow, with no penalty.` },
  hi: { none: 'अभी कोई किस्त आपके जवाब का इंतज़ार नहीं कर रही।', say: d => `आज की किस्त ₹${n(d.amount)} है और आपके पास ₹${n(d.keepIfPaid)} बचेंगे। छोड़ी तो कल लगभग ₹${n(d.ifSkipped.tomorrowPayment)} कटेंगे, पेनल्टी नहीं।` },
  mr: { none: 'सध्या कोणताही हप्ता तुमच्या उत्तराची वाट पाहत नाही.', say: d => `आजचा हप्ता ₹${n(d.amount)} आहे आणि तुमच्याकडे ₹${n(d.keepIfPaid)} राहतील. सोडला तर उद्या सुमारे ₹${n(d.ifSkipped.tomorrowPayment)} कापले जातील, दंड नाही.` },
  kn: { none: 'ಈಗ ಯಾವುದೇ ಕಂತು ನಿಮ್ಮ ಉತ್ತರಕ್ಕೆ ಕಾಯುತ್ತಿಲ್ಲ.', say: d => `ಇಂದಿನ ಕಂತು ₹${n(d.amount)}, ನಿಮ್ಮಲ್ಲಿ ₹${n(d.keepIfPaid)} ಉಳಿಯುತ್ತದೆ. ಬಿಟ್ಟರೆ ನಾಳೆ ಸುಮಾರು ₹${n(d.ifSkipped.tomorrowPayment)} ಕಡಿತ, ದಂಡ ಇಲ್ಲ.` },
};
const CHECKS = { money: ['forecast_sales', 'check_khata'], forecast: ['forecast_sales'], sales: ['check_sales'], pause: ['explain_deduction'], balance: ['check_khata'], prepay: ['check_khata'], limit: ['check_khata'], fee: ['check_khata'] };
function offline(message, lang, ctx, tools, onStep = () => {}) {
  const t = T(lang), msg = String(message || ''), steps = [];
  const use = (name, args = {}) => { let out; try { out = tools[name].run(args); } catch (e) { out = { error: e.message }; } const s = { tool: name, note: out.note || '', ok: !out.error }; steps.push(s); onStep(s); return out; };
  const intent = (INTENTS.find(([, re]) => re.test(msg)) || ['help'])[0];
  let reply, card = null, actions = [];
  if (/\bpay\b|salary|send|पगार|तनख|दो|द्या|भेज|पाठव|ಸಂಬಳ|ಕೊಡಿ|ಕಳುಹಿಸ/i.test(msg) && !/today|instal|emi|किस्त|हप्ता|ಕಂತು/i.test(msg)) { // "pay Meena 5000"
    const l = use('list_payees'), low = msg.toLowerCase(), sal = /salary|पगार|तनख|ಸಂಬಳ/i.test(msg);
    const who = l.payees && (l.payees.find(x => low.includes(x.name.toLowerCase().split(' ')[0])) || sal && l.payees.find(x => x.kind === 'staff' && x.paidThisMonth < x.salary));
    if (who) {
      const num = ascii(msg).replace(/(\d),(?=\d)/g, '$1').match(/\d{3,}/), q = use('prepare_action', { action: 'pay', payee: who.id, amount: num ? +num[0] : who.salary ? who.salary - who.paidThisMonth : Math.min(who.usualAmount || 5000, l.available) });
      return { reply: q.error || `${q.check} ${who.name}: ₹${n(q.amount)}.`, actions, steps, card: q.card || null, source: 'offline' };
    }
  }
  for (const c of CHECKS[intent] || []) use(c);
  if (intent === 'money') {
    const num = ascii(msg).replace(/(\d),(?=\d)/g, '$1').match(/(\d+(?:\.\d+)?) ?(lakh|लाख|ಲಕ್ಷ|k\b|thousand|हज़ार|हजार|ಸಾವಿರ)?/i);
    const want = num ? Math.round(num[1] * (!num[2] ? 1 : /lakh|लाख|ಲಕ್ಷ/i.test(num[2]) ? 1e5 : 1e3)) || undefined : undefined;
    let plan = ctx.available ? use('test_loan', want ? { amount: want } : {}) : null;
    const over = plan && plan.error && want > ctx.available;
    if (plan && plan.error && want) plan = use('test_loan');
    if (plan && !plan.error) { reply = (over ? OVER[lang in OVER ? lang : 'en'](ctx.available) + ' ' : '') + PLAN[lang in PLAN ? lang : 'en'](plan); card = use('prepare_action', { action: 'loan', amount: plan.amount }).card || null; }
    else reply = t.money(ctx, (ctx.offers || [])[0]);
  } else if (intent === 'today') {
    const d = use('todays_payment'), g = TODAY[lang] || TODAY.en;
    if (!d.amount || d.status !== 'pending') reply = g.none;
    else { reply = g.say(d); card = use('prepare_action', { action: /pay today|भर|चुका/i.test(msg) && !/skip|not/i.test(msg) ? 'pay_today' : 'skip_today', reason: 'other' }).card || null; }
  } else {
    reply = typeof t[intent] === 'string' ? t[intent] : t[intent](ctx);
    if (intent === 'pause' && ctx.loan && /rain|baarish|बारिश|पाऊस|ಮಳೆ/i.test(msg)) use('rain_check');
    if (intent === 'balance') actions = ['khata'];
    if (intent === 'prepay' && ctx.loan) card = use('prepare_action', { action: 'prepay' }).card || null;
    if (intent === 'limit' && ctx.limitYouCanRequestNow) card = use('prepare_action', { action: 'limit' }).card || null;
  }
  return { reply, actions, steps, card, source: 'offline' };
}
