import { Router, Request, Response } from 'express';
import { getDatabase, verifyPinAsync } from '../db';
import {
  authRateLimit,
  checkPinRateLimit,
  clearPinRateLimit,
  isPinRateLimited,
  normalizeIpForPinRateLimit,
  withPinVerificationLock,
} from '../middleware/security';
import { asyncHandler } from '../middleware/async-handler';
import { createOwnerPinAuthorization } from '../services/owner-pin-authorization';

const router = Router();
const OPERATION_PATTERN = /^[a-z][a-z0-9]*(?:[._:-][a-z0-9]+)*$/;
const PIN_PATTERN = /^\d{4}$/;

interface AuthenticatedUser {
  userId?: string;
  jti?: string;
}

interface OwnerPinCandidate {
  id: string;
  pin_hash: string;
}

router.post(
  '/authorize',
  authRateLimit(),
  asyncHandler(async (req: Request, res: Response) => {
    const user = (req as Request & { user?: AuthenticatedUser }).user;
    if (
      typeof user?.userId !== 'string' ||
      !user.userId ||
      typeof user.jti !== 'string' ||
      !user.jti
    ) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const { pin, operation, orderId } = req.body ?? {};
    if (
      typeof operation !== 'string' ||
      operation.length > 128 ||
      !OPERATION_PATTERN.test(operation) ||
      (orderId !== undefined && typeof orderId !== 'string' && typeof orderId !== 'number') ||
      (typeof orderId === 'number' && (!Number.isSafeInteger(orderId) || orderId < 1)) ||
      (orderId !== undefined && String(orderId).trim().length === 0) ||
      (orderId !== undefined && String(orderId).length > 128)
    ) {
      res.status(400).json({ error: 'Invalid authorization request' });
      return;
    }

    const clientIp = normalizeIpForPinRateLimit(req.ip || req.socket.remoteAddress || 'unknown');
    const rateLimitKey = `pin:${clientIp}:owner-authorization`;
    const result = await withPinVerificationLock(rateLimitKey, async () => {
      if (isPinRateLimited(rateLimitKey)) {
        return { status: 429, error: 'Too many PIN attempts. Try again later.' } as const;
      }

      let verifiedOwnerId: string | null = null;
      if (typeof pin === 'string' && PIN_PATTERN.test(pin)) {
        const owners = getDatabase()
          .prepare(
            "SELECT id, pin_hash FROM users WHERE role = 'owner' AND is_active = 1 AND pin_hash IS NOT NULL",
          )
          .all() as OwnerPinCandidate[];
        for (const owner of owners) {
          if (await verifyPinAsync(owner.pin_hash, pin)) {
            verifiedOwnerId = owner.id;
            break;
          }
        }
      }

      if (!verifiedOwnerId) {
        checkPinRateLimit(rateLimitKey);
        const locked = isPinRateLimited(rateLimitKey);
        return {
          status: locked ? 429 : 403,
          error: locked ? 'Too many PIN attempts. Try again later.' : 'Invalid Owner PIN',
        } as const;
      }

      clearPinRateLimit(rateLimitKey);
      const grant = createOwnerPinAuthorization(
        {
          userId: user.userId,
          sessionId: user.jti,
          operation,
          ...(orderId !== undefined ? { orderId: String(orderId) } : {}),
        },
        verifiedOwnerId,
      );
      return { status: 200, grant } as const;
    });

    if (!('grant' in result)) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    res.json({
      authorization: result.grant.token,
      expiresAt: result.grant.expiresAt,
    });
  }),
);

export { router as ownerPinRoutes };
