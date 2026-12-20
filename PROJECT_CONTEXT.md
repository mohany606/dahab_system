# Dahab System — Project Handoff

## Project and current checkpoint
- Repository: https://github.com/mohany606/dahab_system (custom Flo Cafe POS fork).
- Stack: TypeScript/Node backend, React/TypeScript frontend, Electron desktop app, existing tenant database and test infrastructure. Windows/VS Code development environment.
- Business: juice shop; prioritize fast cashier workflows, financial integrity, kitchen routing and owner control.
- Handoff checkpoint: Task 5.1 backend reported complete; Task 5.2 cancellation UI is next unless already implemented in the local checkout. Verify git status/log and relevant files. Exact branch, commits and current grant TTL are not independently verified.
- Status below comes from developer-agent reports and user manual feedback, not an independent code audit. Do not assume production readiness.

## Roadmap
| Task | Status |
|---|---|
| 1 Owner PIN authorization | Implemented; targeted tests passed |
| 2 Cashier action buttons | Implemented; user manually verified buttons and PIN |
| 3/3.1 Invoice lookup | Implemented; daily sequence-only search |
| 4.1 Secure unpaid editing backend | Implemented, kitchen/inventory correction tested |
| 4.2 Editing UI | Implemented; targeted tests/typecheck passed |
| 4.3 Paid cash editing | Backend and UI implemented; user reported feature working after cash-session issue |
| 5.1 Cancellation backend | Implemented; targeted tests passed; commit not created by agent |
| 5.2 Cancellation UI | Next; verify checkout before implementation |
| 6 Mandatory Owner PIN for discounts | Pending |
| 7 Final integration/build | Pending |

## Existing implementation and contracts

### Owner PIN and invoice lookup
- Relevant files: main/routes/owner-pin.ts, owner-pin-authorization.ts (locate actual service path), main/routes/index.ts, OwnerPinAuthorizationModal.tsx, tests/owner-pin-authorization.test.ts.
- Active Owner PIN only; existing async verifier and rate limiter. Cashier session unchanged. Grants bound to user/session/operation and selected order, single-use. Original reported TTL 60 seconds; a 5-minute change was suggested but not confirmed. Inspect current constant.
- Cashier buttons Edit Order / تعديل أوردر and Cancel Order / إلغاء أوردر beside logged-in user in POS status bar. Relevant files: StatusBar.tsx, OwnerOrderActions.tsx, owner-order-action-flow.ts.
- POST /api/owner-pin/lookup-invoice uses existing protected lookup. Cashier enters numeric sequence only (e.g. 1 or 0001); backend constructs today's full invoice number (e.g. INV-20261221-0001) using existing business date/timezone and padding rules. Exact match against bills.bill_number, not orders.order_number. No previous-date fallback. Active tenant isolation. Lookup binds grant to selected order without consuming mutation authorization. Reject ambiguous/missing/invalid/cancelled/voided cases according to existing contract.

### Edit Order (Task 4)
- Backend: main/routes/orders.ts; tests/secure-order-edit.test.ts. Frontend: frontend/src/components/pos/OwnerOrderActions.tsx, SecureOrderEditEditor.tsx (locate actual path), frontend/src/lib/secure-order-edit.ts, tests/secure-order-edit-ui.test.ts.
- Supports quantity changes, add/remove products, notes, supported options; original order ID and invoice preserved. Existing item IDs must be submitted; new items separately identified. Active cart untouched. Server totals authoritative; frontend estimate only until preview.
- Differential updates: unchanged lines retain ID/status and no stock movement; pending removals cancel/restock once; started removals void with mirrored negative adjustments and audit, no consumed-stock restoration; started increases add only extra pending quantity; started decreases retain original line/status without restoring consumed stock. Pending quantity/options changes use existing cancellation/reinsertion. Started product/option changes rejected. New items follow existing kitchen/stock rules. Do not reintroduce replace-all behavior.
- Paid editing: fully paid completed cash orders, single bill, one successful correction per invoice. No split checks, partial payments, previously refunded orders, repeated corrections or closed-shift financial adjustments. Preserve these limits unless owner explicitly requests expansion.
- PATCH /api/orders/:orderId/edit; existing Owner grant and Idempotency-Key. Paid preview payload: { authorization, items, preview: true }. Returns authoritative original/updated totals, adjustment type/amount and previewFingerprint. Commit: { authorization, items, financial_confirmation: { confirmed: true, type: "collect" | "refund" | "none", amountMinor, previewFingerprint } }. Verify actual response shape in code.
- Preview is rollback-only; must not cause persistent or external side effects. Commit appends actual cash payment for increases, records refund for decreases, no financial record for equal totals. Bill remains paid with zero balance; original payment history retained. Refunds must count exactly once in reports. UI requires explicit cash confirmation, handles stale previews and ambiguous outcomes, renews authorization without losing edits, refreshes order and dispatches flo:order-updated.
- User saw Arabic error requiring an active cash session when adding to a paid order, then reported feature OK. This is intentional for cash adjustments; do not remove the guard. Obsolete “غير متوفر / Not available” label was observed and should be removed in Task 5.2.

### Cancellation backend (Task 5.1)
- Files reported: main/routes/order-cancellation.ts, main/routes/index.ts, main/routes/orders.ts (shared rate limiter and pending-item restoration helper exports), package.json, tests/secure-order-cancellation.test.ts.
- Owner authorization operation: order.cancel; bound to selected order by existing lookup.
- POST /api/orders/:orderId/cancel/preview payload { authorization }; returns invoice, currency, authoritative refundAmountMinor, previewFingerprint.
- POST /api/orders/:orderId/cancel; Idempotency-Key header; payload { authorization, reason?, financial_confirmation: { confirmed: true, refundAmountMinor, previewFingerprint } }. Unpaid amount = 0; paid cash requires confirmation of full refund. Response includes preserved order/invoice, updated bill, refund or null, refund amount.
- Same key replays; new request for cancelled order rejected. Atomic cancellation, inventory and cash-session attribution; preserve history; exclude cancelled sales from net revenue without double counting refunds.
- Limits: paid cash only, one unsplit fully paid bill, no prior refund or correction, no closed-shift refund. No permanent deletion. Do not expand scope.

## Next task: 5.2 — Cancellation UI
Reuse OwnerOrderActions.tsx, existing Cancel Order button, PIN modal, daily sequence lookup and actual cancellation API above. Show order details, request preview, display clear cancellation warning and exact refund amount; require explicit confirmation that cash was returned for paid orders. Unpaid confirmation uses zero. Submit with stable idempotency key and refresh affected views. Handle stale preview, expired authorization, unsupported orders and ambiguous commits; do not allow repeat cash action until original outcome is verified. Keep active cart unchanged. Arabic/English/RTL. Remove obsolete unavailable placeholders in both completed order-action modals without changing working edit logic. Targeted frontend tests, lint and typecheck only; stop after report.

## Task 6 — Mandatory Owner PIN for manual discounts
- Existing issue: explicit Deny for orders.discount.apply did not reliably stop cashier discounts. Investigate both orders.discount.apply and bills.discount.apply and existing override resolution; root cause not yet confirmed.
- Reuse existing discount workflow and Owner authorization. PIN first, then percentage input, backend-calculated amount and confirmation. Every manual apply/change/remove requires active Owner approval, including logged-in Owner. No permanent permission grant. Preserve explicit Deny for independent cashier operations; allow only narrowly scoped Owner-approved action.
- Secure all manual write paths (order/item/bill/checkout/order update and secure edit). Validate percentage, limits, rounding and free-item rules on server. Preserve automatic promotions. Do not conflate deferred payment with ordinary discount. Test bypass attempts, invalid/expired/replayed grants, calculations and existing checkout. Keep implementation small; split backend/UI if useful.

## Task 7 — Final verification
- Confirm baseline of 11 TypeScript errors reported in unchanged portions of orders.ts during Task 5.1 (not independently confirmed pre-existing across the whole project). Resolve relevant errors before release.
- Test-script coverage validator reportedly flags unreachable secure-edit and secure-edit-UI scripts; cancellation script is reachable. Integrate missing scripts into existing aggregation and rerun validator.
- Run relevant regression suites, backend/frontend typechecks, lint and production build sequentially. Manual acceptance on isolated test data: PIN, daily lookup, unpaid/paid edit, collect/refund/equal totals, second correction rejection, cancellation, discounts, normal checkout, inventory, actual kitchen printers, sales and cash-shift reports, persistence after restart.
- Backup real database before deployment. No production deployment until verification is complete.

## Reported test history
- npm run test:owner-pin-authorization — passed (PIN, grant binding, invoice lookup).
- POS home tests passed via local Node/esbuild transform; standard runner previously blocked by spawn/pagefile errors.
- order-item-edit.test.ts — 177/177 in earlier run; final correction run passed. order-item-cancel-restore.test.ts — 84/84 passed.
- npm run test:secure-order-edit — passed including paid collection/refund, reporting, stale previews, duplicate requests, second correction and rollback.
- npm run test:secure-order-edit-ui — passed; targeted oxlint and frontend tsc passed.
- npm run test:secure-order-cancellation — passed; node tests/run-electron-node-test.cjs tests/secure-order-edit.test.ts — passed; same runner for tests/cancel-override.test.ts — 30/30 passed.
- npm run lint:backend, Prettier and git diff --check — reported passed at Task 5.1. Backend npx tsc --noEmit --project tsconfig.json reported 11 errors as above.
- No full production build or full integration suite reported for this feature series. Browser E2E and actual printer/report verification remain outstanding unless user confirms otherwise.

## Wider business backlog (verify current implementation before acting)
These are owner requirements discussed previously, not confirmed completed or part of the current task:
- Vertical beverage/category navigation (some prior UI work exists; verify status).
- Owner control of cashier permissions (discount, deferred payment, edit/cancel), with immediate effect; future remote mobile access over internet, secure authentication, possible Cloudflare Tunnel/Access.
- Payment methods: InstaPay and Vodafone Cash; deferred payment recorded distinctly alongside other methods, originally requested as a 100% discount-like workflow. Confirm accounting semantics before implementation; never silently treat unpaid debt as collected revenue.
- Kitchen routing: juices/ice cream to inner printer; Om Ali/couscous to outer printer; mixed orders produce separate kitchen tickets and one complete customer receipt.
- Delivery option: add 15 EGP fee; collect customer name, phone, address and print on receipt. Verify existing support before building; clarify payment versus fulfillment semantics.
- Google Drive backup integration previously reported unconfigured; docs/google-drive-setup.md references GOOGLE_DRIVE_CLIENT_ID and GOOGLE_DRIVE_CLIENT_SECRET. Do not expose secrets; verify current status.

## Working preference
Small independent tasks, short prompts, targeted tests, review and commit checkpoints by user. Avoid repeated analysis and persistent servers. Keep owner/cashier UI simple. Do not implement backlog items without explicit request.
