import assert from 'node:assert/strict';
import request from 'supertest';

export function seedTestOwnerPin(db: any, userId: string, pin = '6789'): void {
  const user = db.prepare('SELECT role, is_active FROM users WHERE id = ?').get(userId);
  assert.equal(user?.role, 'owner');
  assert.equal(user?.is_active, 1);
  db.prepare('UPDATE users SET pin_hash = ? WHERE id = ?').run(
    require('bcryptjs').hashSync(pin, 10),
    userId,
  );
}

/** Obtain a real PIN grant bound to the fixture's authenticated session and operation. */
export async function authorizeTestOwnerOperation(
  headers: Record<string, string>,
  operation: string,
  orderId: string | number,
  pin = '6789',
): Promise<string> {
  const { createApp } = require('./test-setup');
  const { ownerPinRoutes } = require('../../main/routes/owner-pin');
  const response = await request(createApp({ '/api/owner-pin': ownerPinRoutes }))
    .post('/api/owner-pin/authorize')
    .set(headers)
    .send({ pin, operation, orderId: String(orderId) });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.equal(typeof response.body.authorization, 'string');
  return response.body.authorization;
}
