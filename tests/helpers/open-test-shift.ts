import assert from 'node:assert/strict';
import request from 'supertest';

/** Open a real, authorized zero-float shift in the current isolated fixture database. */
export async function openTestShift(headers: Record<string, string>): Promise<void> {
  const { cashSessionRoutes } = require('../../main/routes/cash-sessions');
  const { createApp } = require('./test-setup');
  const app = createApp({ '/api/cash-sessions': cashSessionRoutes });
  const response = await request(app)
    .post('/api/cash-sessions/open')
    .set(headers)
    .send({ opening_float_cents: 0 });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.equal(response.body.status, 'open');
}
