# Flexi-Khata: credit that shows up at the right moment

Paytm Build for India AI Hackathon (Mumbai Edition) prototype. Theme: **Credit**.

**Live demo:** [merchant app](https://flexi-khata.onrender.com/app/) · [lending team dashboard](https://flexi-khata.onrender.com/dashboard/). The first load can take about a minute if the free server was asleep.

An AI layer for merchant loans repaid from QR settlements. It forecasts each shop's sales, offers a small loan when a need is coming, and decides each night how much to collect, down to ₹0 on a bad day.

| Part | Where |
|---|---|
| Merchant phone app, with the Saathi agent (text and voice) | `/app/` |
| Paytm team dashboard, with the AI on/off switch and test results | `/dashboard/` |
| Pitch console, with stress tests | `/console` |
| Case study | `/docs/case-study.html` |
| Settlement interface | [docs/integration.md](docs/integration.md) |

All data is synthetic, and nothing here is a real lending offer.

## Run it

Needs Node.js 20 or later.

```bash
npm install
npm start
```

The terminal prints a link for this computer and one for a phone on the same Wi-Fi. If the phone link doesn't load, allow Node.js through the Windows firewall for private networks.

Saathi uses OpenAI when `OPENAI_API_KEY` is set. Without a key, a built-in assistant answers from the same data.

```bash
npm test      # 35 checks, including the payment blocks, the alert rules, that the AI never reads future sales and that agents never lend by themselves
```

## How the AI works

- **Forecast** ([shared/forecast.js](shared/forecast.js)): a regression per shop on weekday, trend, festivals and rain, re-fitted after every settlement. Shops with little history borrow from similar shops.
- **Dip detector**: compares the latest days with what the model expected.
- **Offers and loan size** ([shared/engine.js](shared/engine.js)): built from the forecast; the amount must be repayable at the low end of the range.
- **Nightly repayment**: plans against the forecast and never takes a shop below its safe level.
- **Purpose-locked credit** ([server/pay.mjs](server/pay.mjs)): the lender pays a verified supplier or a listed employee, never the owner. Blocked: own and personal accounts, purchases that don't fit the shop, more than the salary, over ₹10,000 to a new payee on the first day, credit sent back to a shop that just paid you, and anything above the limit. Large bills need a bill number.
- **Transaction history**: QR sales, supplier payments, salaries, money from other shops and loan payments in one list. Past data is in [shared/demo-data.json](shared/demo-data.json), made by `node tools/demo-data.mjs`. Live payments are added to it at `GET /api/transactions/<shop>` (`?download` saves a JSON file).
- **Payment alert** ([server/today.mjs](server/today.mjs)): nothing is taken before the merchant is asked. A full-screen alert rings and shows a fact, a decision and why.
  - They have 4 hours (`ALERT_HOURS`, 3 to 4). No answer: it is paid automatically, even if the server restarted in between. The alert rings again at half time and 30 minutes before the end.
  - Skip with a tapped, typed or spoken reason: ₹0 today, and the amount is added to the next day. If that would take the shop below its safe level, the rest moves on again. A skip can be undone until the window ends.
  - Saathi checks the reason against the sales data and says what it found. The skip counts either way. After 3 skips in a row, new loans stop and the lending team sees a flag.
- **Voice agent**: tap **Talk to Saathi** and speak. It listens until you stop, checks with its tools, answers aloud and listens again. Saying "pay" never takes money; that needs a tap.
- **No AI, no product**: with the AI switched off there is no limit, no offer, no alert and no collection. The merchant can still see and pay the balance.
- **Agents** ([server/agent.mjs](server/agent.mjs)): the model picks tools, reads the results and picks again until it can answer.
  - **Saathi**, for the merchant: checks sales, the forecast and the khata, tests a loan with and without a rain week, then prepares a card. The merchant approves it.
  - **Negotiation** ([server/negotiate.mjs](server/negotiate.mjs)): Saathi and a lender's agent, with opposite goals, agree an amount live. Both choose only from amounts already tested on the forecast. Code referees: the deal must clear in 45 days even with a rain week (our demo policy, not a real lender's), and the lender's agent can never push the amount above what Saathi asks for.
  - **Risk agent**, for the lending team: flags shops, opens one, stress-tests running loans. Read-only.
  - Limits in code, not only in the prompt: no tool can lend, collect or change a limit, and a reply is blocked if an amount isn't in the data or a fee belongs to a different loan amount. If the model fails or takes over 18 seconds, the built-in assistant ([server/assistant.mjs](server/assistant.mjs)) runs the same tools.

The credit score is a fixed five-factor rule, not machine learning.

## Put it online (Render)

1. Push this folder to GitHub.
2. On Render, choose **New > Blueprint** and pick the repository. It reads `render.yaml`.
3. Enter `OPENAI_API_KEY` when asked. Never put it in the code.

Each visitor gets a separate demo. To join one demo from a phone, scan the QR code on the dashboard. Free hosting sleeps when idle, so open the link a few minutes before presenting.

## Demo script (3 minutes)

1. **Dashboard:** press **Seed demo shops**. Show the forecast error and the comparison with a fixed instalment.
2. **Phone:** scan the QR code, choose **Dadar Kirana**. Tap **Pay supplier** and pay Sai Krupa Vada Pav; it arrives in that shop's app. Try adding `rohit.k@demo` (personal) or `gold.palace@demo` (jewellery) and watch it get blocked. **Pay salary** has one employee still unpaid. Press **Close today**: the payment alert rings. Skip it with a reason, then press **Close today** again and show both days added together.
3. **Me > Demo controls > Rain week**, then press **Close today** twice. The AI notices the dip by itself, collects ₹0 or the minimum, and offers a cushion.
4. **Two agents negotiate (the moment to remember):** on the phone, tap "Let Saathi negotiate my loan", leave the slider at the maximum and press Start. Saathi argues the shop down to what it needs.
   **Saathi the agent:** on the phone, tap "Plan money for my next stock". Watch it work through its checks, then open the card it prepared. Then ask for ₹5 lakh. The microphone needs a secure link: the online one, `localhost`, or on local Wi-Fi the `https://` link the server prints (accept the certificate warning once).
   **Risk agent:** on the dashboard, tap "Which shops need attention today?"
5. **Dashboard:** press **Send Dadar Kirana's settlement event** to show the event and the split.
6. **Switch the AI off.** The app stops: no offers, no limit and nothing is collected.

## Settings

| Variable | Purpose |
|---|---|
| `OPENAI_API_KEY` | Turns on OpenAI chat and voice |
| `OPENAI_MODEL` | Chat model, `gpt-6-luna` by default |
| `OPENAI_REASONING` | Reasoning setting sent with agent calls (default `none`, which gpt-6 needs for tools). Set it empty for older models |
| `ALERT_HOURS` | Hours to answer the payment alert, 3 to 4 (default 4) |
| `FLEXI_AI=offline` | Forces the built-in assistant |
| `DEMO_ROOMS=1` | Gives each visitor separate data, for public hosting |
| `AI_DAILY_LIMIT` | Most OpenAI calls per day, 1500 by default |
| `INTEGRATION_SECRET` | Requires signed settlement events |

The Paytm name and logo belong to Paytm and are used here only to show who this hackathon prototype is built for. It is not an official Paytm product.
