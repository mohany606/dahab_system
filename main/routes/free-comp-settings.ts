import { Router, type Request, type RequestHandler } from 'express';
import { getSettingValue, upsertSettings } from '../db';
import { requireAnyPermission, requirePermission } from '../services/authorization';
import { auditedSettings } from '../services/settings-audit';

const SETTING_KEY = 'free_comp_enabled';
const DEFAULT_VALUE = 'true';
const router = Router();

router.get(
  '/',
  requireAnyPermission('settings.view', 'orders.discount.apply', 'payment-methods.view'),
  (_req, res) => {
    res.json({
      setting: {
        key: SETTING_KEY,
        value: getSettingValue(SETTING_KEY) ?? DEFAULT_VALUE,
      },
    });
  },
);

router.put('/', requirePermission('payment-methods.manage'), (req: Request, res) => {
  const caller = (req as Request & { user?: { role?: string } }).user;
  if (caller?.role !== 'owner') {
    return res
      .status(403)
      .json({ error: 'Only the store owner can modify Free/Comp availability' });
  }

  const { value } = req.body ?? {};
  if (value !== true && value !== false && value !== 'true' && value !== 'false') {
    return res.status(400).json({ error: 'value must be a boolean' });
  }

  const storedValue = value === true || value === 'true' ? 'true' : 'false';
  auditedSettings(SETTING_KEY, () => upsertSettings({ [SETTING_KEY]: storedValue }));
  return res.json({ setting: { key: SETTING_KEY, value: storedValue } });
});

export const requireFreeCompEnabled: RequestHandler = (req, res, next) => {
  if (req.body?.free_comp === true && getSettingValue(SETTING_KEY) === 'false') {
    return res.status(403).json({
      error: 'Free/Comp is disabled by the store owner',
      code: 'FREE_COMP_DISABLED',
    });
  }
  return next();
};

export { router as freeCompSettingsRoutes };
