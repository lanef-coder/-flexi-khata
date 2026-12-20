# Flexi-Khata: 5-minute pitch

## Before you go on
1. Open the dashboard on the laptop. Scan its QR code with **both phones**, so all three screens show the same demo.
2. **Phone 1, the shop:** choose **Shree Ganesh Provision Stores** (Santosh). **Phone 2, the supplier:** choose **Sai Krupa Vada Pav Centre** (Sunita).
3. On both: turn on consent, set the language to English, turn the volume up. Follow [two-phone-demo.md](two-phone-demo.md) for every tap.
4. Open the deck PDF in a second window. You only need slides 2, 4, 9 and 13.

## 0:00 – 0:40 · Problem (slide 2)
> This is Santosh. He runs a kirana shop in Dadar. He takes a business loan.
> Two things go wrong. First, the cash lands in his account, and the lender can't see where it goes. Second, the same amount is cut every day, even when rain kills his sales.
> Flexi-Khata fixes both. **The loan pays his supplier or his staff directly, never him. And AI decides each day's repayment from that day's sales.**

## 0:40 – 2:50 · Live demo (phone, then dashboard)

**1. Pay a supplier (35 sec).** Tap *Pay supplier* > *Sai Krupa Vada Pav Centre* > tick the box > *Pay*. Hold up phone 2 as it shows "₹3,600 received".
> He picks who to pay, not how much cash to take. The AI shows it's safe, the fee is in rupees, and the money goes straight to the supplier.

**2. Try to misuse it (30 sec).** *Pay supplier* > *Add a supplier* > type `gold.palace@demo` > *Verify and add*.
> Now he tries to buy jewellery with a shop loan. Blocked. His own account is blocked. Sending money in a circle between two shops is blocked.

**3. The daily alert (45 sec).** Close the sheet, tap *Close today*. Let it ring.
> Before any deduction, we ask. The AI gives a fact, a decision and the reason. He has four hours. No answer, and it's paid. If he skips with a reason, it's added to tomorrow.

Tap *Skip today* and pick a reason.

**4. Switch off the AI (20 sec).** Laptop: click *AI: ON*.
> Is AI really the core? I switch it off. No credit, no collection. The product stops.

Switch it on again.

## 2:50 – 3:30 · Proof (dashboard)
> We tested the forecast on days it had never seen. It's off by 12.3%. A four-week average is off by 15.4%.
> With one rain week, a fixed instalment pushed shops below their safe cash level on 66 shop-days. Ours: zero. The cost is four extra days to repay.
> This is made-up data. The pilot repeats it on real settlements.

## 3:30 – 4:10 · Why Paytm (slide 9)
> Paytm has 1.51 crore merchant device subscriptions, the daily sales data, and the settlement that repays the loan. We need one event in and one split instruction out.
> RBI's digital lending rules allow a loan for a specific use to go straight to the person being paid. The NBFC lends. Paytm never holds the loan money.
> Our target is ₹3,600 crore lent a year by month 24.

## 4:10 – 4:45 · 30-day plan (slide 13)
> Week one: test on past settlements, no money moves. By day 13: the first 50 merchants. By day 18: 500 merchants, half on ours, half on a fixed instalment.
> One number decides it: 94% of repayments automatic and on time. Below that, we stop.

## 4:45 – 5:00 · Close
> Other loans give cash and hope. **Flexi-Khata pays for business only, and asks before it takes.** We need one lending partner and 500 merchants. Thank you.

---

## Likely questions
- **Does this stop black money?** No. It makes every rupee of this credit traceable and blocks cash-out. A supplier and a shop could still cheat together, so the pilot samples bills and reviews repeated blocks.
- **Is the money movement real?** No. Payments, merchant checks and sales data are simulated. The forecast, the rules and the AI agent run live.
- **How is this different from Paytm's merchant loan?** The money can only go to a supplier or staff, and the daily amount follows sales.
- **What if he keeps skipping?** After 3 skips in a row, new credit stops and the lending team is told.
- **What if the AI makes a mistake?** Code checks every figure and limit. The AI can prepare a payment, but only the merchant can approve it.
- **Biggest risk?** Credit losses. The lender breaks even at 1.24% per loan. Paytm's expected loss today is 4.5–5.0%, so the pilot has to prove ours is much lower.

## If something breaks
- **Link is down:** use `http://localhost:8080/dashboard/` on the laptop and `http://localhost:8080/app/` beside it.
- **AI is slow:** keep talking and move on. The alert and the payment blocks for own and personal accounts don't wait for the model.
