# PhonePe production payments and admin refunds

Updated 23 November 2026. No production credential belongs in this document.

Setup evidence reported by the owner on 23 November: production OAuth credentials were accepted, the backend restarted and passed `/health`, migration 0043 was committed in pgAdmin, and the backend/admin backup was verified at `/root/shreeram-before-refunds-20261123-092002.tar.gz`. The agent did not execute the migration. A successful OAuth check proves credential validity, not a completed customer payment or refund. The deployment and live acceptance checks below are still required.

Live check on 23 November: backend and admin deployment workflows succeeded and public `/health` and `/health/db` returned `ok`. The owner's screenshot shows the existing SHA webhook enabled with all four payment/refund events. A separate, read-only provider check with a fresh production token returned HTTP 200 and `COMPLETED` for the real Rs 1 payment/order SRM-1346, while the refund-status API returned HTTP 401 `AUTHORIZATION_FAILED`. The existing merchant refund ID is `SRMRed91b6d6d71b48a686002b6d87512792`; acceptance/completion of this refund has not been established. Its uncertainty and reservation must not be cleared by SQL, a new refund or a database cleanup. PhonePe must help reconcile the attempt and investigate refund-specific authorization/configuration. The owner plans a separate Rs 1 payment and an admin refund test after that payment is visibly settled in PhonePe; settlement alone is not a verified fix for the 401.

Error diagnostics distinguish **refund submission** (POST) from **refund status check** (GET), retaining the HTTP status and provider error code. A persistent 401 gets one token-refresh retry; it must not be reported as refund completion. An unknown attempt continues status-only reconciliation and cannot be automatically resubmitted after a restart. Tests cover payment lookups succeeding while refund authorization fails.

Customer payments are already integrated in the Expo customer app. The public Next.js website is a catalogue/download site and has no web checkout. The backend calculates prices, creates the PhonePe SDK order, verifies status directly with PhonePe, and settles each payment once. Browser/app success messages are never accepted as proof of payment. Pending payments are checked by the existing recurring job. A webhook whose status is still pending remains eligible for another check when delivered again.

## What staff do

1. Open **Money → Owed to customers → Review refund**. Wallet requests, when enabled, use the same refund flow.
2. Review the customer, exact amount and original PhonePe payments. This step sends no money.
3. Select **Continue to verification**, enter the signed-in admin's password, and acknowledge the customer and amount.
4. Select **Confirm and refund ₹…**. The backend verifies the password and a review valid for five minutes, bound to the same admin and session. It rechecks and reserves payment capacity in a database transaction before contacting PhonePe.
5. Read the processing/completed/failed result, or use **Check status**. This check never creates a new unapproved refund. A retry after a confirmed failure requires a fresh review and password verification and covers only the remaining amount.

The refund always goes to the original payment method. No staff-supplied bank account or UPI address is accepted. Refunds must be linked to an actual successful PhonePe payment belonging to that customer. An old manually added refund obligation with no payment link is blocked; it must be reconciled with its original payment before using this flow. Old wallet refunds with missing payment allocations also block new wallet refunds until reconciled.

## Deployment order

1. The owner runs [0043_admin_phonepe_refunds.sql](migrations/0043_admin_phonepe_refunds.sql) in pgAdmin as `shreeram_migrate`, after previous migrations. This file creates durable batches/attempts and adds an optional link to the existing append-only refund ledger. It does not alter historical refund records. **The agent has not executed this migration. Do not run the automatic migration runner against the manually maintained production database.**
2. Confirm the backend's production settings below and preserve all other service settings. The owner already reported a successful production OAuth check and backend restart.
3. Deploy **Backend and admin together**. The old mark-sent endpoint and the generic apply endpoint cannot mark a new refund as completed. Check `/health` and `/health/db`, admin sign-in, and logs.
4. In PhonePe's existing enabled SHA webhook at `https://api.shreerammilk.com/webhooks/phonepe`, retain `checkout.order.completed` and `checkout.order.failed`, and add **`pg.refund.completed` and `pg.refund.failed`** after this backend version is deployed. Keep SHA authentication and identical webhook credentials on both sides.
5. Verify one small, approved live app payment. Cancel/return that eligible order to create a linked refund obligation. Opening its review must not send money. Verify wrong-password rejection and then approve the exact amount intentionally. Check the original payment, admin status, refund reference, customer notification and CloudWatch audit/error logs. Also test closing/reopening a pending refund and duplicate status checks. These production checks have not been performed by the agent.

## Backend environment settings

| Name | Value |
| --- | --- |
| `PHONEPE_ENV` | `production` |
| `PHONEPE_CLIENT_ID` | Production Client ID |
| `PHONEPE_CLIENT_SECRET` | Production Client Secret |
| `PHONEPE_CLIENT_VERSION` | `1`, as currently shown in the merchant portal |
| `PHONEPE_MERCHANT_ID` | The production Merchant ID |
| `PHONEPE_WEBHOOK_USERNAME` | The exact SHA webhook username |
| `PHONEPE_WEBHOOK_PASSWORD` | The exact SHA webhook password |
| `ALLOW_SANDBOX_PAYMENTS` | `false`, or remove it |

Keep credentials in the backend's connected AWS secret configuration. Merely updating Secrets Manager is insufficient: the hosting service must inject the updated values and restart/redeploy. Never put secrets in `NEXT_PUBLIC_*` or `EXPO_PUBLIC_*`. The admin uses the existing admin password and `AUTH_SECRET`; no additional refund secret or staff PIN is required. The customer app receives its PhonePe environment and Merchant ID from the backend, so it does not receive the Client Secret.

## Failure handling and audit

- Each approved refund gets durable, unique merchant refund IDs before any outbound call. Concurrent clicks and retried requests reuse the same batch.
- Submitted, pending and unknown attempts reserve capacity along with previously completed refunds. A confirmed failed attempt releases its reservation for a separately verified retry.
- The backend marks an attempt unknown **before** calling PhonePe. After a timeout or a crash during submission, it only queries that refund ID. It never guesses that no money moved and never automatically resubmits an unknown attempt.
- A crash after marking unknown but before PhonePe receives the request can leave an unresolved attempt. If status queries do not resolve it, the developer must reconcile that exact merchant refund ID with PhonePe support. Staff must not send a separate refund or edit the database to bypass the reservation.
- The background job checks approved work every minute while the backend runs. Webhooks speed up confirmation, but their body is only a hint; completion/failure and amounts are checked through the PhonePe refund status API.
- A refund enters the permanent refund ledger, changes payment/order status, and completes its source obligation only after verified completion. Wallet requests remain held until every part completes. A customer notification is deduplicated by refund batch.
- Approved batches cannot be cancelled through the old obligation/wallet cancellation controls. Terminal results cannot regress on duplicate/out-of-order callbacks. Audit records store the approving admin, source, original payments, amounts and provider references; passwords and tokens are not stored.
- This work includes simulated provider tests and browser tests. It has not exercised these SQL transactions against a real Postgres instance or sent a real PhonePe payment/refund.

Official references: [PhonePe refund and status API](https://developer.phonepe.com/payment-gateway/mobile-app-integration/standard-checkout-mobile/api-reference/refund), [webhook configuration](https://developer.phonepe.com/payment-gateway/mobile-app-integration/standard-checkout-mobile/webhook-handling), [production migration](https://developer.phonepe.com/payment-gateway/uat-testing-go-live/go-live).
