# Dahab System — Agent Instructions

## Working approach

- Read PROJECT_CONTEXT.md at the start of a task. Treat it as a handoff, not proof of the current checkout. Verify relevant code and git status/diff first.
- Work on the current branch. Preserve existing changes and user work. Never reset, discard, switch branches, commit, push, or merge without explicit approval.
- Implement only the requested phase. Reuse existing components, services, routes, localization, and tests. Avoid full-repository analysis, unnecessary dependencies, schema changes, abstractions, and unrelated refactors.
- Prefer small, targeted searches and file reads. Do not repeat completed investigations. If context conflicts with code, report the discrepancy and resolve only what is necessary.
- Keep the cashier workflow simple. Support Arabic, English and RTL through existing localization. Do not overwrite the active POS cart.
- Stop at the requested milestone. Report changed files, actual tests, limitations and next step concisely. Update the relevant status in PROJECT_CONTEXT.md after a verified milestone; do not mark untested work as passed.

## Security and data integrity

- Enforce authorization on the backend, not only in UI. Owner-only approval means an active Owner PIN, not Manager or Cashier PIN. Reuse secure verification and rate limiting. Never log or expose PINs or secrets.
- Preserve cashier login identity. Grants must be short-lived, single-use, and bound to user, session, operation and selected order. Reuse existing grant lifetime; do not change it without approval. Renew expired grants safely without losing unsaved edits.
- Respect tenant isolation and current business date/timezone. Use existing invoice numbering; never change original order IDs or invoice numbers.
- Validate prices, quantities, discounts and financial amounts server-side. Preserve existing permission checks; an Owner grant authorizes only its specific action, not permanent privileges.
- Use atomic database transactions and existing idempotency mechanisms for mutations. Preserve audit history and historical payment records. Never hard-delete financial records or fabricate payments/refunds.
- Preserve unchanged order-item IDs and kitchen states. Apply differential item updates, reuse existing cancellation/void and stock rules, and avoid duplicate kitchen work or stock movements.
- For cash adjustments, obtain an authoritative preview, reject stale previews, require explicit confirmation of actual cash movement, and attribute to the correct active cash session. If commit outcome is uncertain, resolve it before another cash action; retry identical requests with the same idempotency key. If cash moved but commit failed, report reconciliation required.
- Never test against production data. Do not expose remote services or change authentication architecture without approval.

## Tests and resource limits

- Use existing scripts in package.json and isolated test databases. Run only tests relevant to the current phase, in non-watch mode, sequentially.
- Default command timeout: 120 seconds; final integration checks may use 180 seconds and production builds 300 seconds. Use actual timeout controls where available. Terminate hanging processes; report blockers rather than retrying indefinitely.
- Do not run npm run dev or persistent servers unless explicitly requested. Full builds and broad suites belong to final integration unless specifically requested.
- Do not fix unrelated lint/type errors during feature tasks. Distinguish baseline failures from new regressions. Never claim a check passed unless it actually ran successfully.
- Host memory/pagefile and process-spawn failures have occurred before. Avoid parallel heavy commands and repeated retries. Report blocked checks.

## Completion report

State: implemented behavior; changed files; exact test commands/results; remaining limitations/blockers; short manual test steps if relevant. Stop and wait for approval. Keep responses concise and avoid repeating this file.
