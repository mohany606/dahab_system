# Dahab System — Project Handoff

## Project and current checkpoint

- Repository: <https://github.com/mohany606/dahab_system> (custom Flo Cafe POS fork).
- Stack: TypeScript/Node backend, React/TypeScript frontend, Electron desktop app, existing tenant database and test infrastructure. Windows/VS Code development environment.
- Business: juice shop; prioritize fast cashier workflows, financial integrity, kitchen routing and owner control.
- Checkout and cancellation work is uncommitted. Native Electron verification uses an isolated profile and SQLite database, not the store database. This is not a production deployment.
- The working tree contains an untracked `AGENTS(1).md`; it was not modified. No production database was used.

## Roadmap

| Task | Status |
|---|---|
| 1 Owner PIN authorization | Implemented; targeted tests passed |
| 2 Cashier action buttons | Implemented; user manually verified buttons and PIN |
| 3/3.1 Invoice lookup | Implemented; daily sequence-only search |
| 4.1 Secure unpaid editing backend | Implemented, kitchen/inventory correction tested |
| 4.2 Editing UI | Implemented; targeted tests/typecheck passed |
| 4.3 Paid cash editing | Backend and UI implemented; user reported feature working after cash-session issue |
| 5.1 Cancellation backend | Implemented and verified |
| 5.2 Cancellation UI | Implemented and verified in `fc06a01` |
| 5.3 Verify and stabilize completed features | Verified; type errors and test aggregation fixed |
| 6 Mandatory Owner PIN for discounts | Implemented for manual order/item/bill discounts; cashier deferred-payment path not present |
| 7 Final integration/build | Production builds passed; repository-wide checks not fully green |

## Existing implementation and contracts

### Owner PIN and invoice lookup

- Relevant files: main/routes/owner-pin.ts, owner-pin-authorization.ts (locate actual service path), main/routes/index.ts, OwnerPinAuthorizationModal.tsx, tests/owner-pin-authorization.test.ts.
- Active Owner PIN only; existing async verifier and rate limiter. Cashier session unchanged. Grants bound to user/session/operation and selected order, single-use. Current grant TTL is 5 minutes (`OWNER_PIN_AUTHORIZATION_TTL_MS`).
- Cashier buttons Edit Order / تعديل أوردر and Cancel Order / إلغاء أوردر beside logged-in user in POS status bar. Relevant files: StatusBar.tsx, OwnerOrderActions.tsx, owner-order-action-flow.ts.
- POST /api/owner-pin/lookup-invoice uses existing protected lookup. Cashier enters numeric sequence only (e.g. 1 or 0001); backend constructs today's full invoice number (e.g. INV-20261221-0001) using existing business date/timezone and padding rules. Exact match against bills.bill_number, not orders.order_number. No previous-date fallback. Active tenant isolation. Lookup binds grant to selected order without consuming mutation authorization. Reject ambiguous/missing/invalid/cancelled/voided cases according to existing contract.

### Edit Order (Task 4)

- Backend: main/routes/orders.ts; tests/secure-order-edit.test.ts. Frontend: frontend/src/components/pos/OwnerOrderActions.tsx, SecureOrderEditEditor.tsx (locate actual path), frontend/src/lib/secure-order-edit.ts, tests/secure-order-edit-ui.test.ts.
- Supports quantity changes, add/remove products, notes, supported options; original order ID and invoice preserved. Existing item IDs must be submitted; new items separately identified. Active cart untouched. Server totals authoritative; frontend estimate only until preview.
- Differential updates: unchanged lines retain ID/status and no stock movement; pending removals cancel/restock once; started removals void with mirrored negative adjustments and audit, no consumed-stock restoration; started increases add only extra pending quantity; started decreases retain original line/status without restoring consumed stock. Pending quantity/options changes use existing cancellation/reinsertion. Started product/option changes rejected. New items follow existing kitchen/stock rules. Do not reintroduce replace-all behavior.
- Paid editing: fully paid completed cash orders, single bill, one successful correction per invoice. No split checks, partial payments, previously refunded orders, repeated corrections or closed-shift financial adjustments. Preserve these limits unless owner explicitly requests expansion.
- PATCH /api/orders/:orderId/edit; existing Owner grant and Idempotency-Key. Paid preview payload: { authorization, items, preview: true }. Returns authoritative original/updated totals, adjustment type/amount and previewFingerprint. Commit: { authorization, items, financial_confirmation: { confirmed: true, type: "collect" | "refund" | "none", amountMinor, previewFingerprint } }. Verify actual response shape in code.
- Preview is rollback-only; must not cause persistent or external side effects. Commit appends actual cash payment for increases, records refund for decreases, no financial record for equal totals. Bill remains paid with zero balance; original payment history retained. Refunds must count exactly once in reports. UI requires explicit cash confirmation, handles stale previews and ambiguous outcomes, renews authorization without losing edits, refreshes order and dispatches flo:order-updated.
- Paid cash adjustment requires an active cash session; this guard is intentional and verified.

### Cancellation backend (Task 5.1)

- Store database replay: the Arabic cashier UI reproduced PIN 200, lookup 200, then preview 403 `permission_denied` on invoice `INV-20261221-0010`. The cashier role explicitly denied `orders.status.update`; the isolated native fixture did not have that override. Both databases were schema version 149 and matched on the cancellation-related table columns. The response came from permission middleware before any cancellation SQL, not from an exception or a stale frontend.
- Preview and confirmation use the separate configurable `orders.cancel.owner-approved` permission. The Owner PIN, database/session/order binding and idempotency requirements still apply. The general status and item permission overrides are unchanged. No database migration is needed.
- On a SQLite online backup copy, the Arabic cashier UI cancelled invoice 0010 with one PIN and a single remaining 120 EGP cash reversal (170 EGP paid, 50 EGP previously returned). Invoice 0001 reversed 160 EGP, and a newly created and paid POS invoice reversed 100 EGP. Each new reversal posted to the existing open cash session. Ordinary status writes still returned 403, and identical confirmation retries added no refund rows. The native regression also runs with the cashier status-denial override. The normal Electron app was rebuilt and restarted; its API and database health checks passed. Test cancellations were performed only on copies.
- Files reported: main/routes/order-cancellation.ts, main/routes/index.ts, main/routes/orders.ts (shared rate limiter and pending-item restoration helper exports), package.json, tests/secure-order-cancellation.test.ts.
- Owner authorization operation: order.cancel; bound to selected order by existing lookup.
- Preview and commit share a server-computed fingerprint and reversal breakdown. Lookup binds the grant to one order in the active database; validation also checks session, cashier and operation. Preview never consumes it. A reservation blocks concurrent writes; success consumes it and rollback releases it. Renewal resumes the pending request once.
- One unsplit unpaid or fully paid invoice is supported. Payment lines must reconcile in minor units. A documented paid edit can include additional cash or an already-returned cash adjustment; reverse only the outstanding amount. Reject unrelated prior refunds, partial payments and unreconciled corrections.
- Cash obeys require_open_shift. With optional shifts and no open drawer, the existing session sentinel 0 keeps the reversal out of future shifts. Never reopen a closed shift. Card and configured methods record accounting entries, not external provider refunds. Wallet reversals credit the existing customer ledger. No schema migration.
- Confirmation records the reason, cashier, owner, refund IDs and time in the existing transaction with stock, item, table, order and invoice changes. Original payment details and invoice numbers remain available. Idempotent retries cannot post a second reversal.
- Reproduction: in native Electron, a completed cash sale without an open shift returned 409 cash_session_required even with optional shifts. The previous single-line cash check also excluded multiple tenders. Both lookup and preview returned string IDs; the earlier ID-mismatch diagnosis did not explain this run. The exact historical generic Arabic message was not observed in the baseline replay.

## Next task: 7 - Final integration and acceptance

Task 6 implementation and focused verification are complete for manual discounts. Paid editing retains its own financial limits. Deferred cashier payments still require an explicit accounting/product decision before implementation.

## Task 6 — Mandatory Owner PIN for manual discounts

- Manual order, item, Free/Comp, and bill discounts now require the existing Owner PIN modal to issue an operation-specific, session-bound, order-bound, single-use grant. The five-minute grant is consumed inside the backend transaction before discount writes; missing, invalid, expired, mismatched, or reused grants fail closed without changing the order.
- Checkout and payment flows pass the grant to the existing discount APIs. Backend checks remain authoritative, so direct API requests cannot bypass the modal. Existing discount limits, rounding, totals, receipts, reports, tenant binding, and cashier sessions remain unchanged.
- Targeted coverage includes successful authorization, unauthorized direct requests with no mutation, operation/session/order binding, expired grants, grant reuse, discount calculations, and secure edit/cancel regressions.
- The repository has no cashier deferred-payment mutation. Current `pay_later` references are external channel-order payment state, whose automatic acceptance/lifecycle semantics were left unchanged. Adding Owner PIN to that state requires an explicit accounting/product decision and remains a limitation for this task.

## Task 7 — Final verification

- Task 5.3 completed the requested targeted verification, fixed the 11 backend TypeScript errors in `main/routes/orders.ts`, and wired secure-edit/cancellation UI scripts into the reachable test graph.
- Backend/frontend TypeScript checks, lint, backend build, and frontend production build passed.
- Native cashier test: two prepaid sales, PIN, daily lookup, preview, payment reversal, duplicate rejection and restart verified. Net collected returned from 100 to 0 per sale. The second sale used Arabic UI and an actual five-minute grant expiry: initial commit 403, one renewal 200, automatic commit 200. Reproduce from frontend with FLOCAFE_BACKGROUND_LAUNCH=1 and FLO_TEST_CANCEL_EXPIRY=1: `npm run test:e2e:electron -- cancellation.electron.spec.ts`. Physical printers and the full browser suite were not exercised.
- Backup the real database before deployment. No production deployment until Task 6 and final acceptance are complete.

## Reported test history

- npm run test:owner-pin-authorization — passed (PIN, grant binding, invoice lookup).
- POS home tests passed via local Node/esbuild transform; standard runner previously blocked by spawn/pagefile errors.
- order-item-edit.test.ts — 177/177 in earlier run; final correction run passed. order-item-cancel-restore.test.ts — 84/84 passed.
- npm run test:secure-order-edit — passed including paid collection/refund, reporting, stale previews, duplicate requests, second correction and rollback.
- npm run test:secure-order-edit-ui — passed; targeted oxlint and frontend tsc passed.
- npm run test:secure-order-cancellation — passed; node tests/run-electron-node-test.cjs tests/secure-order-edit.test.ts — passed; same runner for tests/cancel-override.test.ts — 30/30 passed.
- Task 5.3 verification: `npm run test:script-coverage` passed (363 scripts, 455 test files); `npx tsc --noEmit --project tsconfig.json` and frontend TypeScript passed after the scoped `orders.ts` fixes; `npm run lint`, `npm run build`, and `npm run build:frontend` passed.
- Focused fresh-database results: owner PIN passed; secure edit backend/UI passed; secure cancellation backend/UI passed; item cancel/restore passed 84/84; refunds passed 83/83 plus async refund 40/40; cash sessions passed 375/375; checkout guards and POS home passed.
- Browser E2E and physical-printer acceptance were not run. Checkout characterization still emits existing React missing-key warnings; lint exits 0 with existing warnings.
- Task 6 focused checks: `npm run test:secure-discount-authorization`, `npm run test:discount-system` (44/44), `npm run test:integration-discount` (18/18), `npm run test:issue-payload-and-discount-bounds` (18/18), `npm run test:secure-order-edit`, `npm run test:secure-order-cancellation`, `npm run build`, `npm run build:frontend`, and `git diff --check` passed. `npm run lint` passed with pre-existing warnings.
- Cancellation authorization regression fix: isolated rollback coverage now verifies that a failed transaction retains the grant for one retry, while a committed cancellation consumes it; repeated previews remain non-consuming. The Owner PIN modal now ignores duplicate in-flight submissions, preventing rapid Enter events from creating failed-attempt bursts. Owner PIN, secure edit/backend/UI, secure cancellation/backend/UI, backend build, frontend production build, and lint all passed after this fix.
- Checkout guard tests now exercise Owner approval before discount submission and retry. Checkout, discount, order-total, rate-limit, edit and cancellation tests pass.
- Cancellation loop regression: the isolated end-to-end test now covers PIN authorization, daily invoice lookup, order binding, non-consuming preview, simulated expiry, authorization-specific 403, renewal, resumed preview, and final paid cash cancellation. Owner PIN, secure edit backend/UI, secure discount authorization, secure cancellation backend/UI, backend build, frontend build, and lint passed after the fix.
- Full-suite pretest passed. Four-shard execution stopped on release-config, KDS window and outdated discount fixtures. The two discount suites passed after fixture updates; standalone release-config and KDS window runs still failed. Source ratchets flag five existing oversized files. Documentation lint fails on AGENTS.md and AGENTS(1).md.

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
