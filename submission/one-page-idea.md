# Flexi-Khata: credit that shows up at the right moment

**Paytm Build for India AI Hackathon, Mumbai Edition · One-page idea submission**

## 1. Team and theme
- **Team:** _[team name]_ · **Members:** _[name, role]_, _[name, role]_, _[name, role]_
- **Theme:** Credit. Problem statements: *Credit that shows up at the right moment* and *Credit for the merchant and the micro-enterprise*.

## 2. Customer and problem
- **Customer:** micro-merchants on Paytm QR and Soundbox (kirana, food, apparel, services) taking ₹3k–₹20k a day in QR. Many are new to formal credit, with no ITR and a thin bureau file.
- **How they cope today:** a Paytm Merchant Loan repaid by automatic daily deductions, or supplier credit, chit funds and moneylenders.
- **What is broken:**
  - **Timing:** an offer isn't tied to the day stock or a supplier bill must be paid.
  - **Size:** the need is often ₹20,000 for three weeks, not one large loan.
  - **Repayment:** a fixed daily deduction takes the same amount on a rainy day as on Diwali.
- **Scale:** the MSME credit gap is about ₹30 lakh crore (SIDBI, 2025).

## 3. The idea
Flexi-Khata is an AI layer on Paytm's existing merchant loans. It offers credit at the moment a need comes up: 6 days before a festival peak, when a supplier bill will be bigger than the balance, or when sales suddenly dip. The offer is announced on the Soundbox in the merchant's language. Repayment is a share of each day's QR settlement, with ₹0 and no penalty on low days.

**AI is the core.** Without it there is no offer, no loan size and no flexible repayment:
1. **The sales forecast** learns from each shop's own settlements every night and finds the need moments. In tests on synthetic data its error was 12.3%, against 15.4% for a 4-week average.
2. **The dip detector** notices a sudden fall in sales.
3. **The nightly decision** chooses what share of the day's QR to take, or pauses at ₹0.

The credit score is a transparent rule, so the lender can explain it.

**Products:** Restock Loan, Supplier Pay-Later, Cash-Gap Cushion, and a Grow Loan that unlocks after the first loan is cleared. Each cleared loan lowers the fee and lets the merchant request a higher limit.

## 4. Market and capture
| Step | Size |
|---|---|
| Paytm merchant device subscriptions (Q4 FY26) | 1.51 Cr |
| Eligible: 6+ months on QR, 20+ active days a month, ₹3k+/day (assume 30%) | ~45 lakh |
| Need working capital in a year (assume 70%) | ~31 lakh |
| **Capture:** active borrowers at 12 → 24 months | **1 lakh → 4 lakh** |
| **Capture:** annual disbursal (3 drawdowns × ₹30k average) | **₹900 Cr → ₹3,600 Cr** |

## 5. Why Paytm
- **Data:** daily settlement data for every QR merchant.
- **Distribution:** a Soundbox already on the counter, so each offer costs almost nothing to deliver.
- **Collection:** daily deduction from settlements already runs for merchant loans, so only the amount changes.
- **Partners:** existing NBFC partners and experience as an LSP.
- **Retention:** a merchant repaying through QR has a reason not to move to another acquirer.

## 6. Regulatory and partner route
- **Roles:** Paytm acts as **LSP** under the RBI Digital Lending Directions. A partner **NBFC** is lender of record and owns the credit decision.
- **Money flows:** the NBFC pays the merchant's verified supplier or listed employee directly, never the owner's own account. RBI allows this for a specific end use (para 9(i)); the lender must confirm it covers salaries. Repayment goes from the payment-aggregator settlement split to the NBFC's collection account. Paytm never holds loan funds.
- **Disclosures:** the KFS shows the APR, the fee in rupees and an illustrative variable schedule. There are no penal charges for ₹0 days. Each drawdown is a separate term loan, and limits rise only on request.
- **Data:** DPDP Act consent is purpose-limited (credit assessment and settlement-split repayment), withdrawable in one toggle, and audit-logged.
- **Open questions:**
  - Whether a variable settlement split meets RBI's rule that the LSP must not control repayment flows.
  - Moving the assistant to an India-hosted model, since loan data must stay in India.
  - Whether the variable schedule needs NBFC board approval.
  - Rules for voice-based offer consent: no auto-disbursal, an explicit press, and the KFS sent by SMS.

## 7. First pilot (30 days)
- **Cohort:** 500 QR merchants in Mumbai with 6+ months of tenure, and loans of ₹10k–₹30k.
- **Metric that proves or kills it:** more than **94%** of daily repayments automatic and on schedule by Day 30, with **zero manual collection calls**. Below 94%, we stop.
- **Plan:** Days 1–7 shadow run on past settlements, 8–12 connect and test the split, 13–17 first 50 merchants, 18–30 split test of 250 flexible against 250 fixed.
- **After Day 30:** follow the same loans to Day 60 for credit losses before growing.

## 8. What we need
- **People:** one payments engineer from Paytm and one credit-risk lead from the lender.
- **Data:** anonymised 90-day settlement totals for 500 merchants.
- **Partner and budget:** one existing lending partner, and a loan book of up to ₹1.5 Cr.

**Prototype:** a merchant phone app, a Paytm team dashboard with an AI on/off switch, a settlement interface, and a pitch console.
