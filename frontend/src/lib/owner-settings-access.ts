export const OWNER_SETTINGS_TABS = [
  'store',
  'payments',
  'receipts-printers',
  'pos',
  'loyalty',
  'discounts',
  'kitchen-stations',
  'kds',
  'counters',
  'data',
  'mobile-access',
  'qr-menu',
] as const;

export const OWNER_STAFF_SETTINGS_TABS = [
  'account',
  'appearance',
  'pos',
  'kds',
  'server-app',
  'receipts-printers',
  'payments',
] as const;

export const NORMAL_STAFF_SETTINGS_TABS = OWNER_STAFF_SETTINGS_TABS;

export const NORMAL_STAFF_VISIBLE_SECTIONS = [
  'account-details',
  'appearance-theme',
  'orders-layout',
  'pos-sorting',
  'pos-display',
  'pos-pairing',
  'kds-pairing',
  'kds-default-view',
  'customer-display',
  'server-app-pairing',
  'printing-options',
  'kot-printing',
  'split-checks',
  'card-transaction-id',
] as const;

// `tax` is intentionally excluded from Owner settings access unless Developer Options is unlocked.
const OWNER_ACCESSIBLE = new Set<string>([
  ...OWNER_SETTINGS_TABS,
  ...OWNER_STAFF_SETTINGS_TABS,
  'developer-options',
]);

const NORMAL_STAFF_ACCESSIBLE = new Set<string>(NORMAL_STAFF_SETTINGS_TABS);
const NORMAL_STAFF_SECTION_SET = new Set<string>(NORMAL_STAFF_VISIBLE_SECTIONS);

/** True for any signed-in non-owner role (manager, cashier, server, chef). */
export function isNormalStaffRole(role: string | null | undefined): boolean {
  return Boolean(role && role !== 'owner');
}

/** Only Owner sees the Owner Settings area and Developer Options entry. */
export function isDeveloperOptionsVisible(role: string | null | undefined): boolean {
  return role === 'owner';
}

/** Default tab when opening `/settings` or falling back from a hidden tab. */
export function getDefaultSettingsTab(role: string | null | undefined): 'store' | 'account' {
  return isNormalStaffRole(role) ? 'account' : 'store';
}

/** Client-side visibility only; backend authorization is unchanged. */
export function isSettingsTabVisible(
  role: string | null | undefined,
  tab: string,
  developerAccess: boolean,
): boolean {
  if (role === 'owner') {
    if (developerAccess) return true;
    return OWNER_ACCESSIBLE.has(tab);
  }
  if (isNormalStaffRole(role)) {
    return NORMAL_STAFF_ACCESSIBLE.has(tab);
  }
  return true;
}

/** Client-side section visibility inside Settings tabs; backend authorization is unchanged. */
export function isSettingsSectionVisible(
  role: string | null | undefined,
  sectionId: string,
  developerAccess: boolean,
): boolean {
  if (role === 'owner') {
    return developerAccess || true;
  }
  if (isNormalStaffRole(role)) {
    return NORMAL_STAFF_SECTION_SET.has(sectionId);
  }
  return true;
}
