import { createHash, randomBytes } from 'node:crypto';

export const OWNER_PIN_AUTHORIZATION_TTL_MS = 5 * 60 * 1000;

export interface OwnerPinAuthorizationContext {
  userId: string;
  sessionId: string;
  tenant?: object;
  operation: string;
  orderId?: string;
}

interface StoredAuthorization extends OwnerPinAuthorizationContext {
  ownerId: string;
  expiresAt: number;
  reservationId?: string;
}

const authorizations = new Map<string, StoredAuthorization>();

function authorizationKey(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function createOwnerPinAuthorization(
  context: OwnerPinAuthorizationContext,
  ownerId: string,
): { token: string; expiresAt: number } {
  const now = Date.now();
  for (const [key, authorization] of authorizations) {
    if (authorization.expiresAt <= now) authorizations.delete(key);
  }

  const token = randomBytes(32).toString('base64url');
  const expiresAt = now + OWNER_PIN_AUTHORIZATION_TTL_MS;
  authorizations.set(authorizationKey(token), {
    ...context,
    ownerId,
    expiresAt,
  });
  return { token, expiresAt };
}

export function validateOwnerPinAuthorization(
  token: string,
  context: OwnerPinAuthorizationContext,
): { ownerId: string; orderId?: string } | null {
  if (typeof token !== 'string' || token.length < 40) return null;

  const authorization = authorizations.get(authorizationKey(token));
  if (!authorization) return null;
  if (authorization.expiresAt <= Date.now()) {
    authorizations.delete(authorizationKey(token));
    return null;
  }
  if (
    authorization.userId !== context.userId ||
    authorization.sessionId !== context.sessionId ||
    authorization.tenant !== context.tenant ||
    authorization.operation !== context.operation
  ) {
    return null;
  }
  if (authorization.orderId && context.orderId && authorization.orderId !== context.orderId) {
    return null;
  }
  if (!authorization.orderId && context.orderId) return null;
  return {
    ownerId: authorization.ownerId,
    ...(authorization.orderId ? { orderId: authorization.orderId } : {}),
  };
}

export function bindOwnerPinAuthorization(
  token: string,
  context: OwnerPinAuthorizationContext,
  orderId: string,
): { ownerId: string; orderId: string } | null {
  if (!orderId) return null;
  const key = authorizationKey(token);
  const authorization = authorizations.get(key);
  if (!authorization) return null;
  if (authorization.expiresAt <= Date.now()) {
    authorizations.delete(key);
    return null;
  }
  if (
    authorization.userId !== context.userId ||
    authorization.sessionId !== context.sessionId ||
    authorization.tenant !== context.tenant ||
    authorization.operation !== context.operation
  ) {
    return null;
  }
  if (authorization.orderId && authorization.orderId !== orderId) return null;
  authorization.orderId = orderId;
  return { ownerId: authorization.ownerId, orderId };
}

export function consumeOwnerPinAuthorization(
  token: string,
  context: OwnerPinAuthorizationContext,
): { ownerId: string; orderId?: string } | null {
  if (typeof token !== 'string' || token.length < 40) return null;

  const key = authorizationKey(token);
  const authorization = authorizations.get(key);
  if (!authorization) return null;
  if (authorization.expiresAt <= Date.now()) {
    authorizations.delete(key);
    return null;
  }
  if (
    authorization.userId !== context.userId ||
    authorization.sessionId !== context.sessionId ||
    authorization.tenant !== context.tenant ||
    authorization.operation !== context.operation
  ) {
    return null;
  }
  if (authorization.orderId && authorization.orderId !== context.orderId) return null;

  const orderId = authorization.orderId ?? context.orderId;
  authorizations.delete(key);
  return {
    ownerId: authorization.ownerId,
    ...(orderId ? { orderId } : {}),
  };
}

/**
 * Reserve a grant while a cancellation transaction is in flight. Reservation
 * prevents concurrent mutations without consuming a grant before the DB commit.
 */
export function reserveOwnerPinAuthorization(
  token: string,
  context: OwnerPinAuthorizationContext,
  reservationId: string,
): { ownerId: string; orderId?: string } | null {
  if (typeof token !== 'string' || token.length < 40 || !reservationId) return null;

  const key = authorizationKey(token);
  const authorization = authorizations.get(key);
  if (!authorization) return null;
  if (authorization.expiresAt <= Date.now()) {
    authorizations.delete(key);
    return null;
  }
  if (
    authorization.userId !== context.userId ||
    authorization.sessionId !== context.sessionId ||
    authorization.tenant !== context.tenant ||
    authorization.operation !== context.operation
  ) {
    return null;
  }
  if (authorization.orderId && authorization.orderId !== context.orderId) return null;
  if (!authorization.orderId && context.orderId) return null;
  if (authorization.reservationId) return null;

  authorization.reservationId = reservationId;
  return {
    ownerId: authorization.ownerId,
    ...(authorization.orderId ? { orderId: authorization.orderId } : {}),
  };
}

export function finalizeOwnerPinAuthorization(
  token: string,
  context: OwnerPinAuthorizationContext,
  reservationId: string,
): { ownerId: string; orderId?: string } | null {
  if (!reservationId) return null;

  const key = authorizationKey(token);
  const authorization = authorizations.get(key);
  if (!authorization || authorization.reservationId !== reservationId) return null;
  if (authorization.expiresAt <= Date.now()) {
    authorizations.delete(key);
    return null;
  }
  if (
    authorization.userId !== context.userId ||
    authorization.sessionId !== context.sessionId ||
    authorization.tenant !== context.tenant ||
    authorization.operation !== context.operation
  ) {
    return null;
  }
  if (authorization.orderId && authorization.orderId !== context.orderId) return null;

  authorizations.delete(key);
  const orderId = authorization.orderId ?? context.orderId;
  return {
    ownerId: authorization.ownerId,
    ...(orderId ? { orderId } : {}),
  };
}

export function releaseOwnerPinAuthorization(
  token: string,
  context: OwnerPinAuthorizationContext,
  reservationId: string,
): boolean {
  if (!reservationId) return false;

  const key = authorizationKey(token);
  const authorization = authorizations.get(key);
  if (!authorization || authorization.reservationId !== reservationId) return false;
  if (authorization.expiresAt <= Date.now()) {
    authorizations.delete(key);
    return false;
  }
  if (
    authorization.userId !== context.userId ||
    authorization.sessionId !== context.sessionId ||
    authorization.tenant !== context.tenant ||
    authorization.operation !== context.operation
  ) {
    return false;
  }
  if (authorization.orderId && authorization.orderId !== context.orderId) return false;

  delete authorization.reservationId;
  return true;
}
