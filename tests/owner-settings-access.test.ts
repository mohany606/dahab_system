import { strict as assert } from 'node:assert';
import {
  NORMAL_STAFF_SETTINGS_TABS,
  NORMAL_STAFF_VISIBLE_SECTIONS,
  OWNER_SETTINGS_TABS,
  OWNER_STAFF_SETTINGS_TABS,
  getDefaultSettingsTab,
  isDeveloperOptionsVisible,
  isNormalStaffRole,
  isSettingsSectionVisible,
  isSettingsTabVisible,
} from '../frontend/src/lib/owner-settings-access';

const HIDDEN_OWNER_TABS = [
  'tax',
  'sounds',
  'demo',
  'whatsapp',
  'online-ordering',
  'customers',
  'integrations',
  'ai',
  'privacy',
  'updates',
  'about',
] as const;

const HIDDEN_STAFF_TABS = [
  'store',
  'tax',
  'sounds',
  'demo',
  'kitchen-stations',
  'whatsapp',
  'qr-menu',
  'online-ordering',
  'counters',
  'customers',
  'loyalty',
  'discounts',
  'mobile-access',
  'data',
  'integrations',
  'ai',
  'privacy',
  'updates',
  'about',
  'developer-options',
] as const;

const HIDDEN_STAFF_SECTIONS = [
  'store-details',
  'account-contact-email',
  'pos-workflow',
  'pos-auto-lock',
  'pos-scheduled-orders',
  'charges-surcharges',
  'kds-enable',
  'kds-require-delivered',
  'secure-network',
  'server-app-enable',
  'server-app-printing',
  'printers-hardware',
  'cash-drawer',
  'receipt-languages',
  'bill-content',
  'whatsapp-sharing',
  'bill-template',
  'payment-methods',
  'require-open-shift',
  'one-shift-per-staff',
] as const;

// Owner checks
assert.equal(isNormalStaffRole('owner'), false);
assert.equal(isDeveloperOptionsVisible('owner'), true);
assert.equal(getDefaultSettingsTab('owner'), 'store');

for (const tab of [...OWNER_SETTINGS_TABS, ...OWNER_STAFF_SETTINGS_TABS, 'developer-options']) {
  assert.equal(
    isSettingsTabVisible('owner', tab, false),
    true,
    `owner should see whitelisted tab "${tab}"`,
  );
}

for (const tab of HIDDEN_OWNER_TABS) {
  assert.equal(
    isSettingsTabVisible('owner', tab, false),
    false,
    `owner should not see hidden tab "${tab}"`,
  );
  assert.equal(
    isSettingsTabVisible('owner', tab, true),
    true,
    `owner should see "${tab}" when Developer Options is unlocked`,
  );
}

for (const section of [...NORMAL_STAFF_VISIBLE_SECTIONS, ...HIDDEN_STAFF_SECTIONS]) {
  assert.equal(
    isSettingsSectionVisible('owner', section, false),
    true,
    `owner should see section "${section}"`,
  );
}

// Normal Staff checks (all non-owner roles)
for (const role of ['manager', 'cashier', 'server', 'chef'] as const) {
  assert.equal(isNormalStaffRole(role), true, `${role} should be treated as Normal Staff`);
  assert.equal(
    isDeveloperOptionsVisible(role),
    false,
    `${role} should not see Owner Settings or Developer Options`,
  );
  assert.equal(getDefaultSettingsTab(role), 'account', `${role} should default to account tab`);

  for (const tab of NORMAL_STAFF_SETTINGS_TABS) {
    assert.equal(
      isSettingsTabVisible(role, tab, false),
      true,
      `${role} should see staff tab "${tab}"`,
    );
  }

  for (const tab of HIDDEN_STAFF_TABS) {
    assert.equal(
      isSettingsTabVisible(role, tab, false),
      false,
      `${role} should not see restricted tab "${tab}"`,
    );
    assert.equal(
      isSettingsTabVisible(role, tab, true),
      false,
      `${role} cannot unlock restricted tab "${tab}" via developerAccess`,
    );
  }

  for (const section of NORMAL_STAFF_VISIBLE_SECTIONS) {
    assert.equal(
      isSettingsSectionVisible(role, section, false),
      true,
      `${role} should see staff section "${section}"`,
    );
  }

  for (const section of HIDDEN_STAFF_SECTIONS) {
    assert.equal(
      isSettingsSectionVisible(role, section, false),
      false,
      `${role} should not see admin section "${section}"`,
    );
  }
}

console.log('owner-settings-access.test.ts passed');
