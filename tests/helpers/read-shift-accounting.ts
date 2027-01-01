import assert from 'node:assert/strict';

/** Verify blind-close privacy over HTTP, then inspect accounting only inside the test backend. */
export async function readShiftAccounting(baseUrl: string, headers: Record<string, string>) {
  const { api } = require('./test-setup');
  const { getDatabase, now } = require('../../main/db');
  const { sessionExpectedCash } = require('../../main/routes/cash-closures');
  const response = await api(baseUrl, '/api/cash-sessions/current', { headers });
  assert.equal(response.status, 200);
  assert.ok(response.data, 'Fixture requires an open shift');
  assert.ok(
    !Object.hasOwn(response.data, 'expected_cash_cents'),
    'Open-shift API must remain blind',
  );
  return {
    ...response,
    expectedCashForTest: sessionExpectedCash(getDatabase(), response.data, now()),
  };
}
