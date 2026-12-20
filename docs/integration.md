# Connecting Flexi-Khata to Paytm's settlement system

Flexi-Khata is one decision service. Each night it receives a settlement event for a shop and returns how to split that settlement between the shop and the lender.

```
Paytm QR settlement  ──event──▶  Flexi-Khata  ──split instruction──▶  Payment aggregator
                                     │                                   ├─▶ merchant's bank account
                                     ├─▶ NBFC: score, reasons, amount     └─▶ NBFC collection account
                                     └─▶ app and Soundbox messages
```

This interface is our own design, built to be small. Field names need mapping to Paytm's internal systems.

## Request

`POST /api/v1/settlements`

```json
{
  "eventId": "SETL-1001",
  "merchantId": "dadar",
  "settlementDate": "2026-12-15",
  "grossAmount": 14200,
  "refundAmount": 60,
  "txnCount": 94
}
```

| Field | Meaning |
|---|---|
| `eventId` | Unique ID. Sending the same one again returns the latest status of that payment and never deducts twice |
| `settlementDate` | Must be the shop's next unsettled day, otherwise the call returns 400 |
| `grossAmount`, `refundAmount` | Rupees for the day. No customer details are sent |

**Signature.** Set `INTEGRATION_SECRET` on the server, then send the HMAC-SHA256 of the raw body, in hex, as `x-signature`. A wrong signature returns 401. With no secret set, the endpoint is open, which is for demos only.

## Response

```json
{
  "eventId": "SETL-1001",
  "merchantId": "dadar",
  "settlementDate": "2026-12-15",
  "loanId": "FK...",
  "status": "FINAL",
  "decision": { "action": "sweep", "answeredBy": "merchant", "reason": "On plan for the target payoff day", "forecastForToday": 12639 },
  "split": [
    { "to": "MERCHANT_BANK_ACCOUNT", "amount": 13150 },
    { "to": "NBFC_COLLECTION_ACCOUNT", "amount": 990, "loanId": "FK..." }
  ],
  "balanceDue": 29760,
  "modelVersion": "fk-forecast-1"
}
```

The amounts above are illustrative, and show the final answer. If the shop has a payment due, the first response is different: the merchant is alerted and has 4 hours to pay or skip.

- `status` is `AWAITING_MERCHANT`, with `respondBy` and `held` (the loan share, shown in the split as `HELD_UNTIL_ANSWER`). Everything else can go to the merchant at once. The payment aggregator would hold that share, never Flexi-Khata or Paytm's lending arm.
- Send the same `eventId` again after the answer or after `respondBy`. `status` is then `FINAL` and the split is the one to carry out.
- A skip returns `action: "skip"` with `skipReason`, and the full amount goes to the merchant.

`action` is `pending`, `sweep`, `skip`, `pause` (₹0 tonight), `hold` (AI off, nothing collected) or `none` (no active loan). The split always adds up to gross minus refunds.

## Try it

Start the server with `npm start`, then press **Send Dadar Kirana's settlement event** on the dashboard.

## Before real money moves

| Needed | Why |
|---|---|
| Database with a ledger | The demo keeps state in memory or a local file |
| Daily reconciliation with the lender | To confirm each split actually reached the NBFC |
| Safe default when the service is down | Collect ₹0 that night and settle in full to the merchant |
| Merchant login through Paytm for Business | The demo lets anyone pick a shop |
| India-hosted language model | RBI requires loan data to be stored in India |
| Legal confirmation of the split | RBI para 9: the LSP must not hold or control repayment flows |
