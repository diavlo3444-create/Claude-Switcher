import { useState } from 'react';
import {
  AlertCircle,
  ArrowDown,
  ArrowRightLeft,
  ArrowUp,
  CheckCircle2,
  PauseCircle,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import type { ClaudeAccount, FailoverPolicy } from '../types/relay';
import { formatQuotaSummary, formatTimeRemaining } from '../utils/rotation';

interface AccountPoolViewProps {
  accounts: ClaudeAccount[];
  policy: FailoverPolicy;
  onUpdatePolicy: (next: FailoverPolicy) => void;
  onOpenConnectModal: () => void;
  onSetActive: (accountId: string) => void;
  onTogglePause: (accountId: string) => void;
  onResetQuota: (accountId: string) => void;
  onExhaustNow: (accountId: string) => void;
  onMovePriority: (accountId: string, direction: 'up' | 'down') => void;
  onRemoveAccount: (accountId: string) => void;
  onVerifyAccount: (account: ClaudeAccount) => Promise<{ ok: boolean; message: string }>;
}

export function AccountPoolView({
  accounts,
  policy,
  onUpdatePolicy,
  onOpenConnectModal,
  onSetActive,
  onTogglePause,
  onResetQuota,
  onExhaustNow,
  onMovePriority,
  onRemoveAccount,
  onVerifyAccount,
}: AccountPoolViewProps) {
  const [verifyingId, setVerifyingId] = useState<string | null>(null);
  const [verifyFeedback, setVerifyFeedback] = useState<Record<string, { ok: boolean; message: string }>>({});

  const sorted = [...accounts].sort((a, b) => a.priority - b.priority);
  const totalMessagesRemaining = sorted.reduce((acc, item) => {
    if (item.status === 'paused' || item.status === 'exhausted') return acc;
    return acc + Math.max(0, item.messageQuota - item.messagesUsed);
  }, 0);
  const readyCount = sorted.filter(
    (a) => a.status === 'active' || a.status === 'standby',
  ).length;

  const statusMeta = (acc: ClaudeAccount) => {
    if (acc.status === 'active') {
      return {
        icon: <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" aria-hidden="true" />,
        label: 'Active',
        tone: 'text-emerald-700',
      };
    }
    if (acc.status === 'exhausted') {
      return {
        icon: <AlertCircle className="w-4 h-4 text-red-600 shrink-0" aria-hidden="true" />,
        label: `Rate-Limited · ${formatTimeRemaining(acc.cooldownResetAt)}`,
        tone: 'text-red-700',
      };
    }
    if (acc.status === 'paused') {
      return {
        icon: <PauseCircle className="w-4 h-4 text-slate-400 shrink-0" aria-hidden="true" />,
        label: 'Paused',
        tone: 'text-slate-600',
      };
    }
    return {
      icon: <ArrowRightLeft className="w-4 h-4 text-blue-600 shrink-0" aria-hidden="true" />,
      label: 'Standby',
      tone: 'text-blue-700',
    };
  };

  const authLabel = (acc: ClaudeAccount) => {
    if (acc.authSource === 'oauth') return 'Claude OAuth';
    if (acc.authSource === 'server_secret') return 'Server Secret';
    return 'Simulator Slot';
  };

  const handleVerifyClick = async (acc: ClaudeAccount) => {
    setVerifyingId(acc.id);
    try {
      const result = await onVerifyAccount(acc);
      setVerifyFeedback((prev) => ({ ...prev, [acc.id]: result }));
    } finally {
      setVerifyingId(null);
    }
  };

  return (
    <div className="flex-1 overflow-y-auto p-4 sm:p-6 lg:p-8 max-w-6xl w-full mx-auto space-y-8">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
            Account Pool &amp; Failover Order
          </h1>
          <p className="text-sm text-slate-600 mt-1">
            Relay routes active chats through your connected Claude accounts in priority order and pauses for confirmation when a 429 limit occurs.
          </p>
        </div>
        <div className="flex items-center gap-6 text-sm shrink-0">
          <div>
            <div className="text-xs text-slate-500">Ready Accounts</div>
            <div className="text-lg font-semibold font-mono tabular-nums text-slate-900">
              {readyCount} / {sorted.length}
            </div>
          </div>
          <div className="h-8 w-px bg-slate-200" aria-hidden="true" />
          <div>
            <div className="text-xs text-slate-500">Total Window Left</div>
            <div className="text-lg font-semibold font-mono tabular-nums text-slate-900">
              {totalMessagesRemaining} msgs
            </div>
          </div>
        </div>
      </div>

      {sorted.length === 0 ? (
        <div className="bg-white border border-slate-200 rounded-xl p-10 text-center space-y-3">
          <h2 className="text-base font-semibold text-slate-900">
            No Claude accounts connected
          </h2>
          <p className="text-sm text-slate-600 max-w-md mx-auto">
            Sign in with Claude Platform OAuth or connect server-configured Anthropic Secrets to start rotating across real accounts.
          </p>
          <button
            type="button"
            onClick={onOpenConnectModal}
            className="inline-flex items-center gap-2 px-4 py-2 min-h-[40px] text-sm font-medium bg-slate-900 text-white rounded-lg hover:bg-slate-800"
          >
            <Plus className="w-4 h-4" aria-hidden="true" />
            <span>Connect First Account</span>
          </button>
        </div>
      ) : (
        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse" data-testid="account-pool-table">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                  <th className="py-3 px-4">Order</th>
                  <th className="py-3 px-4">Account</th>
                  <th className="py-3 px-4">Auth &amp; Model</th>
                  <th className="py-3 px-4">Quota Remaining</th>
                  <th className="py-3 px-4">Status</th>
                  <th className="py-3 px-4 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 text-sm">
                {sorted.map((acc, index) => {
                  const { msgsRemaining, tokensRemaining, msgPct } = formatQuotaSummary(acc);
                  const meta = statusMeta(acc);
                  const isActive = acc.status === 'active';
                  const canVerify = acc.authSource === 'oauth' || acc.authSource === 'server_secret';
                  const feedback = verifyFeedback[acc.id];

                  return (
                    <tr
                      key={acc.id}
                      className="hover:bg-slate-50/70 transition-colors"
                    >
                      <td className="py-3.5 px-4 whitespace-nowrap">
                        <div className="flex items-center gap-1.5">
                          <span className="font-mono tabular-nums text-xs text-slate-500 w-5">
                            {acc.priority}.
                          </span>
                          <button
                            type="button"
                            disabled={index === 0}
                            onClick={() => onMovePriority(acc.id, 'up')}
                            aria-label={`Move ${acc.label} up in priority`}
                            className="p-1.5 rounded text-slate-500 hover:text-slate-900 hover:bg-slate-100 disabled:opacity-30 disabled:pointer-events-none"
                          >
                            <ArrowUp className="w-3.5 h-3.5" aria-hidden="true" />
                          </button>
                          <button
                            type="button"
                            disabled={index === sorted.length - 1}
                            onClick={() => onMovePriority(acc.id, 'down')}
                            aria-label={`Move ${acc.label} down in priority`}
                            className="p-1.5 rounded text-slate-500 hover:text-slate-900 hover:bg-slate-100 disabled:opacity-30 disabled:pointer-events-none"
                          >
                            <ArrowDown className="w-3.5 h-3.5" aria-hidden="true" />
                          </button>
                        </div>
                      </td>

                      <td className="py-3.5 px-4">
                        <div className="font-medium text-slate-900">{acc.label}</div>
                        <div className="text-xs text-slate-500">
                          {acc.email}
                          {acc.organizationName ? ` · ${acc.organizationName}` : ''}
                        </div>
                        {feedback && (
                          <div
                            className={`text-xs mt-1 ${
                              feedback.ok ? 'text-emerald-700' : 'text-red-600'
                            }`}
                          >
                            {feedback.message}
                          </div>
                        )}
                      </td>

                      <td className="py-3.5 px-4 whitespace-nowrap">
                        <div className="text-slate-900">
                          {authLabel(acc)} · Claude {acc.planTier}
                        </div>
                        <div className="text-xs text-slate-500">{acc.modelPreference}</div>
                      </td>

                      <td className="py-3.5 px-4 min-w-[180px]">
                        <div className="flex items-center justify-between text-xs font-mono tabular-nums text-slate-700 mb-1.5">
                          <span>
                            {msgsRemaining}/{acc.messageQuota} msgs
                          </span>
                          <span className="text-slate-500">
                            {Math.round(tokensRemaining / 1000)}k tok
                          </span>
                        </div>
                        <div className="h-1.5 w-full bg-slate-100 rounded-full overflow-hidden">
                          <div
                            className={`h-full transition-all ${
                              msgPct >= 95
                                ? 'bg-red-600'
                                : msgPct >= 80
                                  ? 'bg-amber-500'
                                  : 'bg-blue-600'
                            }`}
                            style={{ width: `${msgPct}%` }}
                          />
                        </div>
                      </td>

                      <td className="py-3.5 px-4 whitespace-nowrap">
                        <div className={`inline-flex items-center gap-1.5 text-xs font-medium ${meta.tone}`}>
                          {meta.icon}
                          <span>{meta.label}</span>
                        </div>
                      </td>

                      <td className="py-3.5 px-4 text-right whitespace-nowrap">
                        <div className="inline-flex items-center justify-end gap-1.5">
                          {canVerify && (
                            <button
                              type="button"
                              onClick={() => handleVerifyClick(acc)}
                              disabled={verifyingId === acc.id}
                              aria-label={`Verify connection for ${acc.label}`}
                              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-md transition-colors disabled:opacity-50"
                            >
                              {verifyingId === acc.id ? (
                                <RefreshCw className="w-3 h-3 animate-spin" aria-hidden="true" />
                              ) : (
                                <ShieldCheck className="w-3 h-3 text-emerald-600" aria-hidden="true" />
                              )}
                              <span>Verify</span>
                            </button>
                          )}
                          {!isActive && acc.status !== 'exhausted' && acc.status !== 'paused' && (
                            <button
                              type="button"
                              onClick={() => onSetActive(acc.id)}
                              aria-label={`Set ${acc.label} as active account`}
                              className="px-2.5 py-1.5 text-xs font-medium text-blue-700 bg-blue-50 hover:bg-blue-100 rounded-md transition-colors"
                            >
                              Set Active
                            </button>
                          )}
                          {acc.status === 'exhausted' ? (
                            <button
                              type="button"
                              onClick={() => onResetQuota(acc.id)}
                              aria-label={`Refill quota window for ${acc.label}`}
                              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-md transition-colors"
                            >
                              <RotateCcw className="w-3 h-3" aria-hidden="true" />
                              <span>Refill</span>
                            </button>
                          ) : (
                            <>
                              {isActive && (
                                <button
                                  type="button"
                                  onClick={() => onExhaustNow(acc.id)}
                                  aria-label={`Finish quota for ${acc.label} and switch`}
                                  className="px-2.5 py-1.5 text-xs font-medium text-amber-800 bg-amber-50 hover:bg-amber-100 rounded-md transition-colors"
                                >
                                  Finish Quota
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => onTogglePause(acc.id)}
                                aria-label={
                                  acc.status === 'paused'
                                    ? `Resume ${acc.label}`
                                    : `Pause ${acc.label}`
                                }
                                className="p-1.5 text-slate-500 hover:text-slate-900 hover:bg-slate-100 rounded-md"
                              >
                                {acc.status === 'paused' ? (
                                  <Play className="w-3.5 h-3.5" aria-hidden="true" />
                                ) : (
                                  <PauseCircle className="w-3.5 h-3.5" aria-hidden="true" />
                                )}
                              </button>
                            </>
                          )}
                          <button
                            type="button"
                            onClick={() => onRemoveAccount(acc.id)}
                            aria-label={`Disconnect ${acc.label}`}
                            className="p-1.5 text-slate-400 hover:text-red-600 hover:bg-red-50 rounded-md"
                          >
                            <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-5">
        <div>
          <h2 className="text-base font-semibold text-slate-900">Failover Policy</h2>
          <p className="text-xs text-slate-500 mt-0.5">
            Configure confirmation and rotation behavior when a Claude account reaches a 429 rate limit or window cap.
          </p>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <label className="flex items-start justify-between gap-4 p-3.5 rounded-lg border border-slate-200 cursor-pointer hover:bg-slate-50/70">
            <div>
              <div className="text-sm font-medium text-slate-900">
                Confirm before switching on 429 / cap
              </div>
              <div className="text-xs text-slate-500 mt-0.5">
                Pause in-flight replies and ask for your confirmation before routing to a standby account.
              </div>
            </div>
            <input
              type="checkbox"
              checked={policy.confirmBeforeSwitch}
              onChange={(e) =>
                onUpdatePolicy({ ...policy, confirmBeforeSwitch: e.target.checked })
              }
              className="mt-1 h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-600"
            />
          </label>

          <label className="flex items-start justify-between gap-4 p-3.5 rounded-lg border border-slate-200 cursor-pointer hover:bg-slate-50/70">
            <div>
              <div className="text-sm font-medium text-slate-900">
                Auto-switch on quota completion
              </div>
              <div className="text-xs text-slate-500 mt-0.5">
                Promote the next standby account between turns once the active window hits 0 remaining.
              </div>
            </div>
            <input
              type="checkbox"
              checked={policy.autoSwitchOnExhaustion}
              onChange={(e) =>
                onUpdatePolicy({ ...policy, autoSwitchOnExhaustion: e.target.checked })
              }
              className="mt-1 h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-600"
            />
          </label>

          <label className="flex items-start justify-between gap-4 p-3.5 rounded-lg border border-slate-200 cursor-pointer hover:bg-slate-50/70">
            <div>
              <div className="text-sm font-medium text-slate-900">
                Mid-stream checkpoint continuation
              </div>
              <div className="text-xs text-slate-500 mt-0.5">
                Preserve partial responses so switching accounts continues seamlessly without repeating text.
              </div>
            </div>
            <input
              type="checkbox"
              checked={policy.midStreamCheckpoint}
              onChange={(e) =>
                onUpdatePolicy({ ...policy, midStreamCheckpoint: e.target.checked })
              }
              className="mt-1 h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-600"
            />
          </label>

          <div className="flex items-center justify-between gap-4 p-3.5 rounded-lg border border-slate-200">
            <div>
              <label
                htmlFor="preemptive-threshold-select"
                className="block text-sm font-medium text-slate-900"
              >
                Rotation threshold
              </label>
              <div className="text-xs text-slate-500 mt-0.5">
                Switch at 100% exhaustion or rotate pre-emptively before hitting the ceiling.
              </div>
            </div>
            <select
              id="preemptive-threshold-select"
              value={policy.preemptiveThresholdPct}
              onChange={(e) =>
                onUpdatePolicy({
                  ...policy,
                  preemptiveThresholdPct: Number(e.target.value),
                })
              }
              className="px-3 py-1.5 text-sm font-mono tabular-nums bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
            >
              <option value={100}>100% (On finish)</option>
              <option value={95}>95% (Pre-emptive)</option>
              <option value={90}>90% (Early buffer)</option>
            </select>
          </div>
        </div>
      </section>
    </div>
  );
}
