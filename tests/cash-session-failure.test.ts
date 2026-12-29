/**
 * Shift-close refusals: the cash-session route answers 403
 * `session_owner_required` when a cashier tries to close a shift another user
 * opened. That code must reach the user as its own message, not the generic
 * failure text (issue #1551).
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { assertEqualOrThrow, assertOrThrow } from './helpers/assertions';
import {
  cashSessionCloseErrorKey,
  isCashSessionRequiredError,
  isPosShiftOpen,
} from '../frontend/src/lib/cash-session-failure';

const en = JSON.parse(
  readFileSync(join(__dirname, '../frontend/src/lib/i18n/messages/en.json'), 'utf8'),
) as {
  dashboard: Record<string, string>;
  expenses: Record<string, string>;
  pos: Record<string, string>;
};
const ar = JSON.parse(
  readFileSync(join(__dirname, '../frontend/src/lib/i18n/messages/ar.json'), 'utf8'),
) as {
  expenses: Record<string, string>;
  pos: Record<string, string>;
};

const ownerKey = cashSessionCloseErrorKey({
  error: 'Cashiers can only close their own shift',
  code: 'session_owner_required',
  display_code: 'session_owner_required',
});

assertEqualOrThrow(
  ownerKey,
  'shiftCloseOwnerRequired',
  'session_owner_required maps to its own message key',
);

assertOrThrow(
  /only the cashier who opened this shift, a manager, or an owner/i.test(
    en.dashboard.shiftCloseOwnerRequired ?? '',
  ),
  'the message explains who may close the shift',
);

assertEqualOrThrow(
  cashSessionCloseErrorKey({ code: 'session_owner_required' }),
  'shiftCloseOwnerRequired',
  'the bare code also maps, for payloads without display_code',
);

assertEqualOrThrow(
  cashSessionCloseErrorKey({ display_code: 'session_unavailable' }),
  null,
  'codes without their own message keep the generic failure text',
);

assertEqualOrThrow(
  cashSessionCloseErrorKey(null),
  null,
  'a missing payload keeps the generic text',
);

// Fail-closed POS shift-open predicate
assertEqualOrThrow(
  isPosShiftOpen({ loading: true, error: null, session: { id: 1 } }),
  false,
  'loading shift state fails closed',
);
assertEqualOrThrow(
  isPosShiftOpen({ loading: false, error: 'network error', session: { id: 1 } }),
  false,
  'errored shift state fails closed',
);
assertEqualOrThrow(
  isPosShiftOpen({ loading: false, error: null, session: null }),
  false,
  'missing shift session fails closed',
);
assertEqualOrThrow(
  isPosShiftOpen({ loading: false, error: null, session: { id: 1, status: 'open' } }),
  true,
  'loaded non-errored session is open',
);

// cash_session_required detection across Axios and plain payloads
assertEqualOrThrow(
  isCashSessionRequiredError({
    response: { status: 409, data: { code: 'cash_session_required' } },
  }),
  true,
  'detects Axios 409 cash_session_required by code',
);
assertEqualOrThrow(
  isCashSessionRequiredError({
    response: { status: 409, data: { display_code: 'cash_session_required' } },
  }),
  true,
  'detects Axios 409 cash_session_required by display_code',
);
assertEqualOrThrow(
  isCashSessionRequiredError({ code: 'cash_session_required' }),
  true,
  'detects plain cash_session_required payload',
);
assertEqualOrThrow(
  isCashSessionRequiredError({ response: { status: 409, data: { code: 'other_error' } } }),
  false,
  'ignores unrelated 409 codes',
);

// Bilingual EN + AR shift-required messages cover all orders/payments (not cash-only)
assertOrThrow(
  !/non-cash/i.test(en.expenses.cashSessionClosed ?? '') &&
    /order|payment/i.test(en.expenses.cashSessionClosed ?? ''),
  'en cashSessionClosed reflects mandatory shift for any order or payment',
);
assertOrThrow(
  Boolean(
    en.pos.shiftRequiredBanner && en.pos.shiftRequiredAskStaff && en.pos.shiftRequiredCartHint,
  ),
  'en POS shift-required banner/hint keys exist',
);
assertOrThrow(
  !/غير نقدية/.test(ar.expenses.cashSessionClosed ?? '') &&
    Boolean(
      ar.pos.shiftRequiredBanner && ar.pos.shiftRequiredAskStaff && ar.pos.shiftRequiredCartHint,
    ),
  'ar shift-required messages and POS keys exist and are not cash-only',
);

console.log('cash-session-failure: all assertions passed');
