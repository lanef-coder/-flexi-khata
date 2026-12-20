# Flexi-Khata: credit that shows up at the right moment

Paytm Build for India AI Hackathon (Mumbai Edition) prototype. Theme: **Credit**.

An AI layer for merchant loans repaid from QR settlements. It forecasts each shop's sales, offers a small loan when a need is coming, and decides each night how much to collect, down to ₹0 on a bad day.

| Part | Where |
|---|---|
| Merchant phone app, with the Saathi voice assistant | `/app/` |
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
npm test      # 13 checks, including that the AI never reads future sales
```

## How the AI works

- **Forecast** ([shared/forecast.js](shared/forecast.js)): a regression per shop on weekday, trend, festivals and rain, re-fitted after every settlement. Shops with little history borrow from similar shops.
- **Dip detector**: compares the latest days with what the model expected.
- **Offers and loan size** ([shared/engine.js](shared/engine.js)): built from the forecast; the amount must be repayable at the low end of the range.
- **Nightly repayment**: plans against the forecast and never takes a shop below its safe level.
- **Saathi** ([server/assistant.mjs](server/assistant.mjs)): explains, never decides. Replies with a rupee amount that isn't in the shop's data are rejected.

The credit score is a fixed five-factor rule, not machine learning.

## Put it online (Render)

1. Push this folder to GitHub.
2. On Render, choose **New > Blueprint** and pick the repository. It reads `render.yaml`.
3. Enter `OPENAI_API_KEY` when asked. Never put it in the code.

Each visitor gets a separate demo. To join one demo from a phone, scan the QR code on the dashboard. Free hosting sleeps when idle, so open the link a few minutes before presenting.

## Demo script (3 minutes)

1. **Dashboard:** press **Seed demo shops**. Show the forecast error and the comparison with a fixed instalment.
2. **Phone:** scan the QR code, choose **Dadar Kirana**. Show the forecast and an offer.
3. **Me > Demo controls > Rain week**, then press **Close today** twice. The AI notices the dip by itself, collects ₹0 or the minimum, and offers a cushion.
4. **Saathi:** tap the microphone and ask "माझे किती बाकी आहे?" The microphone needs the online (HTTPS) link, or `localhost`.
5. **Dashboard:** press **Send Dadar Kirana's settlement event** to show the event and the split.
6. **Switch the AI off.** Offers and limits disappear, and repayment becomes a fixed instalment.

## Settings

| Variable | Purpose |
|---|---|
| `OPENAI_API_KEY` | Turns on OpenAI chat and voice |
| `OPENAI_MODEL` | Chat model, `gpt-6-luna` by default |
| `FLEXI_AI=offline` | Forces the built-in assistant |
| `DEMO_ROOMS=1` | Gives each visitor separate data, for public hosting |
| `AI_DAILY_LIMIT` | Most OpenAI calls per day, 1500 by default |
| `INTEGRATION_SECRET` | Requires signed settlement events |
