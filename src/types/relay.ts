export type PlanTier = 'Free' | 'Pro' | 'Max 5x' | 'Max 20x' | 'Team';
export type AccountStatus = 'active' | 'standby' | 'exhausted' | 'paused';
export type HandoffTrigger = 'mid_stream_quota' | 'turn_quota' | 'manual_switch' | 'rate_limit';
export type AuthSource = 'oauth' | 'simulator' | 'server_secret';

export interface ClaudeAccount {
  id: string;
  label: string;
  email: string;
  planTier: PlanTier;
  modelPreference: string;
  authSource?: AuthSource;
  vaultAccountId?: string;
  organizationName?: string;
  verifiedAt?: string;
  status: AccountStatus;
  priority: number;
  messageQuota: number;
  messagesUsed: number;
  tokenQuota: number;
  tokensUsed: number;
  cooldownResetAt?: number;
  createdAt: string;
  updatedAt: string;
}

export interface FailoverPolicy {
  autoSwitchOnExhaustion: boolean;
  midStreamCheckpoint: boolean;
  confirmBeforeSwitch: boolean;
  preemptiveThresholdPct: number;
  autoRecoverCooldown: boolean;
}

export interface ChatSession {
  id: string;
  title: string;
  activeAccountId: string;
  handoffCount: number;
  messageCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface ChatMessage {
  id: string;
  sessionId: string;
  role: 'user' | 'assistant' | 'handoff';
  content: string;
  accountId: string;
  accountLabel: string;
  handoffFromLabel?: string;
  tokenCount: number;
  sequence: number;
  createdAt: string;
}

export interface HandoffEvent {
  id: string;
  sessionId: string;
  sessionTitle: string;
  fromAccountLabel: string;
  toAccountLabel: string;
  trigger: HandoffTrigger;
  preservedTokens: number;
  switchLatencyMs: number;
  createdAt: string;
}

export interface AccountDraftInput {
  label: string;
  email: string;
  planTier: PlanTier;
  modelPreference: string;
  messageQuota: number;
  tokenQuota: number;
  authSource?: AuthSource;
  vaultAccountId?: string;
  organizationName?: string;
  verifiedAt?: string;
}

export interface PendingHandoffPrompt {
  sessionId: string;
  sessionTitle: string;
  fromAccountId: string;
  fromAccountLabel: string;
  reason: 'rate_limit' | 'overloaded' | 'quota';
  httpStatus: number;
  retryAfterSec: number;
  resetAtIso?: string;
  detailMessage?: string;
  suggestedAccountId: string | null;
  suggestedAccountLabel: string | null;
  partialContent: string;
  preservedTokens: number;
  historyForApi: Array<{ role: 'user' | 'assistant'; content: string }>;
  nextSequence: number;
}
