import type {
  AccountDraftInput,
  ClaudeAccount,
  FailoverPolicy,
  HandoffTrigger,
} from '../types/relay';

export const DEFAULT_FAILOVER_POLICY: FailoverPolicy = {
  autoSwitchOnExhaustion: false,
  midStreamCheckpoint: true,
  confirmBeforeSwitch: true,
  preemptiveThresholdPct: 100,
  autoRecoverCooldown: true,
};

export const PLAN_DEFAULTS: Record<
  ClaudeAccount['planTier'],
  { messageQuota: number; tokenQuota: number }
> = {
  Free: { messageQuota: 10, tokenQuota: 35000 },
  Pro: { messageQuota: 45, tokenQuota: 180000 },
  'Max 5x': { messageQuota: 225, tokenQuota: 900000 },
  'Max 20x': { messageQuota: 900, tokenQuota: 3600000 },
  Team: { messageQuota: 100, tokenQuota: 400000 },
};

export function recoverExpiredAccounts(
  accounts: ClaudeAccount[],
  policy: FailoverPolicy,
  now: number = Date.now(),
): ClaudeAccount[] {
  if (!policy.autoRecoverCooldown) return accounts;
  return accounts.map((acc) => {
    if (
      acc.status === 'exhausted' &&
      typeof acc.cooldownResetAt === 'number' &&
      acc.cooldownResetAt > 0 &&
      now >= acc.cooldownResetAt
    ) {
      return {
        ...acc,
        status: 'standby',
        messagesUsed: 0,
        tokensUsed: 0,
        cooldownResetAt: undefined,
        updatedAt: new Date(now).toISOString(),
      };
    }
    return acc;
  });
}

export function isAccountAvailable(
  account: ClaudeAccount,
  policy: FailoverPolicy,
  now: number = Date.now(),
): boolean {
  if (account.status === 'paused') return false;
  if (account.status === 'exhausted') {
    if (
      policy.autoRecoverCooldown &&
      typeof account.cooldownResetAt === 'number' &&
      account.cooldownResetAt > 0 &&
      now >= account.cooldownResetAt
    ) {
      return true;
    }
    return false;
  }

  if (account.messagesUsed >= account.messageQuota) return false;
  if (account.tokensUsed >= account.tokenQuota) return false;

  if (policy.preemptiveThresholdPct < 100) {
    const msgPct = (account.messagesUsed / Math.max(1, account.messageQuota)) * 100;
    const tokPct = (account.tokensUsed / Math.max(1, account.tokenQuota)) * 100;
    if (msgPct >= policy.preemptiveThresholdPct || tokPct >= policy.preemptiveThresholdPct) {
      return false;
    }
  }

  return true;
}

export function selectNextAccount(
  accounts: ClaudeAccount[],
  excludeAccountId: string | null,
  policy: FailoverPolicy,
  now: number = Date.now(),
): ClaudeAccount | null {
  const recovered = recoverExpiredAccounts(accounts, policy, now);
  const sorted = [...recovered].sort((a, b) => a.priority - b.priority);

  if (excludeAccountId) {
    const currentIndex = sorted.findIndex((a) => a.id === excludeAccountId);
    if (currentIndex !== -1) {
      for (let offset = 1; offset < sorted.length; offset++) {
        const candidate = sorted[(currentIndex + offset) % sorted.length];
        if (isAccountAvailable(candidate, policy, now)) {
          return candidate;
        }
      }
      return null;
    }
  }

  return sorted.find((a) => isAccountAvailable(a, policy, now)) ?? null;
}

export interface TurnResolution {
  selectedAccount: ClaudeAccount | null;
  switchedFrom: ClaudeAccount | null;
  trigger: HandoffTrigger | null;
  requiresManualSwitch: boolean;
}

export function resolveAccountForTurn(
  accounts: ClaudeAccount[],
  preferredAccountId: string | null,
  policy: FailoverPolicy,
  now: number = Date.now(),
): TurnResolution {
  const recovered = recoverExpiredAccounts(accounts, policy, now);
  const current =
    recovered.find((a) => a.id === preferredAccountId) ??
    recovered.find((a) => a.status === 'active') ??
    null;

  if (current && isAccountAvailable(current, policy, now)) {
    return {
      selectedAccount: current,
      switchedFrom: null,
      trigger: null,
      requiresManualSwitch: false,
    };
  }

  // Never auto-rotate across accounts; require explicit manual selection when active account hits a limit
  return {
    selectedAccount: null,
    switchedFrom: current,
    trigger: null,
    requiresManualSwitch: true,
  };
}

export function applyUsageToAccount(
  account: ClaudeAccount,
  messagesDelta: number,
  tokensDelta: number,
  now: number = Date.now(),
): ClaudeAccount {
  const messagesUsed = Math.min(account.messageQuota, account.messagesUsed + messagesDelta);
  const tokensUsed = Math.min(account.tokenQuota, account.tokensUsed + tokensDelta);
  const hitLimit = messagesUsed >= account.messageQuota || tokensUsed >= account.tokenQuota;

  return {
    ...account,
    messagesUsed,
    tokensUsed,
    status: hitLimit ? 'exhausted' : account.status,
    cooldownResetAt: hitLimit
      ? account.cooldownResetAt ?? now + 5 * 60 * 60 * 1000
      : account.cooldownResetAt,
    updatedAt: new Date(now).toISOString(),
  };
}

export function promoteActiveAccount(
  accounts: ClaudeAccount[],
  activeAccountId: string,
  exhaustedAccountId?: string,
  now: number = Date.now(),
): ClaudeAccount[] {
  return accounts.map((acc) => {
    if (exhaustedAccountId && acc.id === exhaustedAccountId) {
      return {
        ...acc,
        status: 'exhausted',
        messagesUsed: acc.messageQuota,
        cooldownResetAt: acc.cooldownResetAt ?? now + 5 * 60 * 60 * 1000,
        updatedAt: new Date(now).toISOString(),
      };
    }
    if (acc.id === activeAccountId) {
      return {
        ...acc,
        status: 'active',
        updatedAt: new Date(now).toISOString(),
      };
    }
    if (acc.status === 'active') {
      return {
        ...acc,
        status: 'standby',
        updatedAt: new Date(now).toISOString(),
      };
    }
    return acc;
  });
}

export function reorderAccountPriority(
  accounts: ClaudeAccount[],
  accountId: string,
  direction: 'up' | 'down',
): ClaudeAccount[] {
  const sorted = [...accounts].sort((a, b) => a.priority - b.priority);
  const index = sorted.findIndex((a) => a.id === accountId);
  if (index === -1) return accounts;

  const swapIndex = direction === 'up' ? index - 1 : index + 1;
  if (swapIndex < 0 || swapIndex >= sorted.length) return accounts;

  const copy = [...sorted];
  const temp = copy[index];
  copy[index] = copy[swapIndex];
  copy[swapIndex] = temp;

  return copy.map((acc, idx) => ({
    ...acc,
    priority: idx + 1,
  }));
}

export function formatQuotaSummary(account: ClaudeAccount) {
  const msgsRemaining = Math.max(0, account.messageQuota - account.messagesUsed);
  const tokensRemaining = Math.max(0, account.tokenQuota - account.tokensUsed);
  const msgPct = Math.min(100, Math.round((account.messagesUsed / Math.max(1, account.messageQuota)) * 100));
  const tokenPct = Math.min(100, Math.round((account.tokensUsed / Math.max(1, account.tokenQuota)) * 100));
  return {
    msgsRemaining,
    tokensRemaining,
    msgPct,
    tokenPct,
  };
}

export function formatTimeRemaining(resetAtMs?: number, now: number = Date.now()): string {
  if (!resetAtMs || resetAtMs <= now) return 'Ready now';
  const diffSec = Math.ceil((resetAtMs - now) / 1000);
  if (diffSec < 60) return `${diffSec}s`;
  const diffMin = Math.ceil(diffSec / 60);
  const hours = Math.floor(diffMin / 60);
  const mins = diffMin % 60;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

export function validateNewAccountInput(input: Partial<AccountDraftInput>): {
  valid: boolean;
  errors: Record<string, string>;
} {
  const errors: Record<string, string> = {};
  const label = (input.label ?? '').trim();
  const email = (input.email ?? '').trim();

  if (!label) {
    errors.label = 'Account label is required.';
  } else if (label.length > 80) {
    errors.label = 'Label must be 80 characters or fewer.';
  }

  if (!email) {
    errors.email = 'Claude account email is required.';
  } else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    errors.email = 'Enter a valid email address.';
  }

  if (typeof input.messageQuota !== 'number' || !Number.isFinite(input.messageQuota) || input.messageQuota < 1 || input.messageQuota > 10000) {
    errors.messageQuota = 'Message quota must be between 1 and 10,000.';
  }

  if (typeof input.tokenQuota !== 'number' || !Number.isFinite(input.tokenQuota) || input.tokenQuota < 100 || input.tokenQuota > 10000000) {
    errors.tokenQuota = 'Token quota must be between 100 and 10,000,000.';
  }

  return {
    valid: Object.keys(errors).length === 0,
    errors,
  };
}

export function sanitizeId(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128) || 'id';
}
