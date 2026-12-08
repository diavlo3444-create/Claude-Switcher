import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyUsageToAccount,
  DEFAULT_FAILOVER_POLICY,
  isAccountAvailable,
  promoteActiveAccount,
  recoverExpiredAccounts,
  reorderAccountPriority,
  resolveAccountForTurn,
  selectNextAccount,
  validateNewAccountInput,
} from './rotation';
import type { ClaudeAccount } from '../types/relay';

function makeAccount(overrides: Partial<ClaudeAccount>): ClaudeAccount {
  return {
    id: 'acc-1',
    label: 'Work Pro',
    email: 'work@example.com',
    planTier: 'Pro',
    modelPreference: 'Claude Sonnet 4.5',
    status: 'active',
    priority: 1,
    messageQuota: 45,
    messagesUsed: 0,
    tokenQuota: 180000,
    tokensUsed: 0,
    createdAt: '2026-12-08T00:00:00.000Z',
    updatedAt: '2026-12-08T00:00:00.000Z',
    ...overrides,
  };
}

test('DEFAULT_FAILOVER_POLICY enforces manual confirmation and disables automatic switching', () => {
  assert.equal(DEFAULT_FAILOVER_POLICY.autoSwitchOnExhaustion, false);
  assert.equal(DEFAULT_FAILOVER_POLICY.confirmBeforeSwitch, true);
  assert.equal(DEFAULT_FAILOVER_POLICY.midStreamCheckpoint, true);
});

test('selectNextAccount finds available standby accounts for manual picker suggestions', () => {
  const accounts: ClaudeAccount[] = [
    makeAccount({ id: 'acc-1', label: 'Work Pro', priority: 1, status: 'exhausted', messagesUsed: 45 }),
    makeAccount({ id: 'acc-2', label: 'Paused Team', priority: 2, status: 'paused', messagesUsed: 0 }),
    makeAccount({ id: 'acc-3', label: 'Personal Max', priority: 3, status: 'standby', messagesUsed: 10 }),
  ];

  const next = selectNextAccount(accounts, 'acc-1', DEFAULT_FAILOVER_POLICY, 1000);
  assert.equal(next?.id, 'acc-3');
});

test('resolveAccountForTurn never automatically switches when active account reaches limit', () => {
  const accounts: ClaudeAccount[] = [
    makeAccount({ id: 'acc-1', label: 'Work Pro', priority: 1, status: 'active', messagesUsed: 45 }),
    makeAccount({ id: 'acc-2', label: 'Personal Max', priority: 2, status: 'standby', messagesUsed: 5 }),
  ];

  const resolution = resolveAccountForTurn(accounts, 'acc-1', DEFAULT_FAILOVER_POLICY, 1000);
  assert.equal(resolution.selectedAccount, null);
  assert.equal(resolution.switchedFrom?.id, 'acc-1');
  assert.equal(resolution.requiresManualSwitch, true);
});

test('resolveAccountForTurn allows turns on selected active account when within quota', () => {
  const accounts: ClaudeAccount[] = [
    makeAccount({ id: 'acc-1', priority: 1, status: 'active', messageQuota: 10, messagesUsed: 3 }),
    makeAccount({ id: 'acc-2', priority: 2, status: 'standby', messageQuota: 10, messagesUsed: 1 }),
  ];

  const resolution = resolveAccountForTurn(accounts, 'acc-1', DEFAULT_FAILOVER_POLICY, 1000);
  assert.equal(resolution.selectedAccount?.id, 'acc-1');
  assert.equal(resolution.requiresManualSwitch, false);
});

test('applyUsageToAccount marks account exhausted with cooldown on limit', () => {
  const acc = makeAccount({ messageQuota: 5, messagesUsed: 4, tokenQuota: 1000, tokensUsed: 200 });
  const now = 1_700_000_000_000;
  const updated = applyUsageToAccount(acc, 1, 300, now);

  assert.equal(updated.messagesUsed, 5);
  assert.equal(updated.tokensUsed, 500);
  assert.equal(updated.status, 'exhausted');
  assert.equal(updated.cooldownResetAt, now + 5 * 60 * 60 * 1000);
});

test('recoverExpiredAccounts restores exhausted accounts after cooldown window expires', () => {
  const now = 2_000_000_000_000;
  const accounts: ClaudeAccount[] = [
    makeAccount({
      id: 'acc-1',
      status: 'exhausted',
      messagesUsed: 45,
      tokensUsed: 180000,
      cooldownResetAt: now - 1000,
    }),
  ];

  const recovered = recoverExpiredAccounts(accounts, DEFAULT_FAILOVER_POLICY, now);
  assert.equal(recovered[0].status, 'standby');
  assert.equal(recovered[0].messagesUsed, 0);
  assert.equal(recovered[0].tokensUsed, 0);
  assert.equal(isAccountAvailable(recovered[0], DEFAULT_FAILOVER_POLICY, now), true);
});

test('promoteActiveAccount transitions active and exhausted statuses atomically on manual switch', () => {
  const accounts: ClaudeAccount[] = [
    makeAccount({ id: 'acc-1', status: 'active' }),
    makeAccount({ id: 'acc-2', status: 'standby' }),
  ];

  const next = promoteActiveAccount(accounts, 'acc-2', 'acc-1', 5000);
  assert.equal(next.find((a) => a.id === 'acc-1')?.status, 'exhausted');
  assert.equal(next.find((a) => a.id === 'acc-2')?.status, 'active');
});

test('reorderAccountPriority swaps adjacent accounts and normalizes 1..N priorities', () => {
  const accounts: ClaudeAccount[] = [
    makeAccount({ id: 'acc-1', priority: 1 }),
    makeAccount({ id: 'acc-2', priority: 2 }),
    makeAccount({ id: 'acc-3', priority: 3 }),
  ];

  const reordered = reorderAccountPriority(accounts, 'acc-3', 'up');
  assert.deepEqual(
    reordered.map((a) => ({ id: a.id, priority: a.priority })),
    [
      { id: 'acc-1', priority: 1 },
      { id: 'acc-3', priority: 2 },
      { id: 'acc-2', priority: 3 },
    ],
  );
});

test('validateNewAccountInput rejects empty or malformed inputs without silent fallbacks', () => {
  const invalid = validateNewAccountInput({
    label: '   ',
    email: 'not-an-email',
    messageQuota: 0,
    tokenQuota: 50,
  });
  assert.equal(invalid.valid, false);
  assert.ok(invalid.errors.label);
  assert.ok(invalid.errors.email);
  assert.ok(invalid.errors.messageQuota);
  assert.ok(invalid.errors.tokenQuota);

  const valid = validateNewAccountInput({
    label: 'Backup Max',
    email: 'backup@company.com',
    messageQuota: 225,
    tokenQuota: 900000,
  });
  assert.equal(valid.valid, true);
  assert.deepEqual(valid.errors, {});
});
