import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  ArrowUp,
  Cloud,
  KeyRound,
  Plus,
  Square,
  Zap,
} from 'lucide-react';
import type {
  ChatMessage,
  ChatSession,
  ClaudeAccount,
  PendingHandoffPrompt,
} from '../types/relay';
import { formatQuotaSummary, formatTimeRemaining } from '../utils/rotation';

interface ChatWorkspaceProps {
  session: ChatSession | undefined;
  messages: ChatMessage[];
  accountCount: number;
  activeAccount: ClaudeAccount | null;
  standbyAccounts: ClaudeAccount[];
  isStreaming: boolean;
  streamingText: string;
  streamingAccountLabel: string;
  pendingHandoff: PendingHandoffPrompt | null;
  chatError: string | null;
  chatErrorNeedsAuth: boolean;
  simulateMidStream: boolean;
  onToggleSimulateMidStream: () => void;
  engineMode: 'claude' | 'simulator';
  onToggleEngineMode: () => void;
  onRetryWithSimulator: () => void;
  onSendMessage: (prompt: string) => void;
  onStopStreaming: () => void;
  onConfirmSwitchAndContinue: (targetAccountId: string) => void;
  onManualSwitchAccount: (targetAccountId: string) => void;
  onDismissPendingHandoff: () => void;
  onOpenConnectModal: () => void;
  onRefillAllAccounts: () => void;
  isSignedIn: boolean;
  onSignInGoogle: () => void;
}

function renderInlineText(line: string) {
  const parts = line.split(/(`[^`]+`|\*\*[^*]+\*\*)/g);
  return parts.map((part, idx) => {
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
      return (
        <code
          key={idx}
          className="px-1.5 py-0.5 text-[13px] font-mono bg-slate-100 text-slate-800 rounded"
        >
          {part.slice(1, -1)}
        </code>
      );
    }
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
      return (
        <strong key={idx} className="font-semibold text-slate-900">
          {part.slice(2, -2)}
        </strong>
      );
    }
    return <span key={idx}>{part}</span>;
  });
}

function FormattedMessageBody({ content }: { content: string }) {
  const blocks = content.split(/(```[\s\S]*?```)/g);

  return (
    <div className="space-y-3 text-[15px] leading-[1.65] text-slate-800">
      {blocks.map((block, bIdx) => {
        if (block.startsWith('```') && block.endsWith('```')) {
          const inner = block.slice(3, -3);
          const firstNewline = inner.indexOf('\n');
          const code = firstNewline !== -1 ? inner.slice(firstNewline + 1) : inner;
          return (
            <pre
              key={bIdx}
              className="p-4 rounded-lg bg-slate-900 text-slate-100 text-[13px] font-mono overflow-x-auto leading-relaxed"
            >
              <code>{code.trimEnd()}</code>
            </pre>
          );
        }

        const lines = block.split('\n');
        return (
          <div key={bIdx} className="space-y-2">
            {lines.map((line, lIdx) => {
              const trimmed = line.trim();
              if (!trimmed) return null;
              if (trimmed.startsWith('### ')) {
                return (
                  <h3 key={lIdx} className="text-base font-semibold text-slate-900 pt-1">
                    {trimmed.slice(4)}
                  </h3>
                );
              }
              if (trimmed.startsWith('- ')) {
                return (
                  <div key={lIdx} className="flex items-start gap-2.5 pl-1">
                    <span className="text-slate-400 select-none mt-0.5" aria-hidden="true">
                      •
                    </span>
                    <div className="flex-1">{renderInlineText(trimmed.slice(2))}</div>
                  </div>
                );
              }
              return <p key={lIdx}>{renderInlineText(line)}</p>;
            })}
          </div>
        );
      })}
    </div>
  );
}

export function ChatWorkspace({
  session,
  messages,
  accountCount,
  activeAccount,
  standbyAccounts,
  isStreaming,
  streamingText,
  streamingAccountLabel,
  pendingHandoff,
  chatError,
  chatErrorNeedsAuth,
  simulateMidStream,
  onToggleSimulateMidStream,
  engineMode,
  onToggleEngineMode,
  onRetryWithSimulator,
  onSendMessage,
  onStopStreaming,
  onConfirmSwitchAndContinue,
  onManualSwitchAccount,
  onDismissPendingHandoff,
  onOpenConnectModal,
  onRefillAllAccounts,
  isSignedIn,
  onSignInGoogle,
}: ChatWorkspaceProps) {
  const [draft, setDraft] = useState('');
  const [selectedStandbyId, setSelectedStandbyId] = useState<string>('');
  const [footerStandbyId, setFooterStandbyId] = useState<string>('');
  const scrollEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    scrollEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages.length, streamingText, pendingHandoff]);

  useEffect(() => {
    if (pendingHandoff) {
      setSelectedStandbyId(
        pendingHandoff.suggestedAccountId || standbyAccounts[0]?.id || '',
      );
    }
  }, [pendingHandoff, standbyAccounts]);

  useEffect(() => {
    if (!activeAccount && standbyAccounts.length > 0) {
      setFooterStandbyId((prev) =>
        standbyAccounts.some((a) => a.id === prev) ? prev : standbyAccounts[0].id,
      );
    }
  }, [activeAccount, standbyAccounts]);

  const submitPrompt = () => {
    const trimmed = draft.trim();
    if (!trimmed || isStreaming || !activeAccount || pendingHandoff) return;
    setDraft('');
    onSendMessage(trimmed);
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    submitPrompt();
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      submitPrompt();
    }
  };

  if (accountCount === 0) {
    return (
      <div className="flex-1 flex items-center justify-center p-6 bg-slate-50">
        <div className="max-w-lg w-full bg-white border border-slate-200 rounded-xl p-8 text-center space-y-5">
          <div className="space-y-2">
            <h1 className="text-xl font-semibold text-slate-900">
              Sign in with your Claude accounts
            </h1>
            <p className="text-sm text-slate-600 leading-relaxed">
              Connect your Claude accounts via OAuth. Relay preserves your conversation history and detects Claude usage limits clearly so you can manually switch accounts whenever needed.
            </p>
          </div>
          <div className="flex flex-col sm:flex-row items-center justify-center gap-3 pt-1">
            <button
              type="button"
              onClick={onOpenConnectModal}
              className="w-full sm:w-auto inline-flex items-center justify-center gap-2 px-5 py-2.5 min-h-[44px] text-sm font-medium bg-slate-900 text-white rounded-lg hover:bg-slate-800 transition-colors"
            >
              <Plus className="w-4 h-4" aria-hidden="true" />
              <span>Sign In with Claude</span>
            </button>
            {!isSignedIn && (
              <button
                type="button"
                onClick={onSignInGoogle}
                className="w-full sm:w-auto inline-flex items-center justify-center gap-2 px-4 py-2.5 min-h-[44px] text-sm font-medium bg-white border border-slate-300 text-slate-700 rounded-lg hover:bg-slate-50 transition-colors"
              >
                <Cloud className="w-4 h-4 text-blue-600" aria-hidden="true" />
                <span>Sync Existing Pool</span>
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  const quotaInfo = activeAccount ? formatQuotaSummary(activeAccount) : null;
  const authText =
    activeAccount?.authSource === 'oauth' ? 'Claude OAuth' : 'Simulator Slot';
  const isActiveExhaustedOrPaused =
    Boolean(activeAccount) &&
    (activeAccount?.status === 'exhausted' || activeAccount?.status === 'paused');

  return (
    <div className="flex-1 flex flex-col min-w-0 h-full bg-slate-50">
      <div className="shrink-0 bg-white border-b border-slate-200 px-4 sm:px-6 py-2.5 sm:py-3 flex flex-wrap items-center justify-between gap-2.5 sm:gap-3">
        <div className="min-w-0">
          <h1 className="text-base font-semibold text-slate-900 truncate">
            {session?.title ?? 'New Chat Session'}
          </h1>
          <div className="text-xs text-slate-500 flex flex-wrap items-center gap-x-2 gap-y-0.5 mt-0.5">
            {pendingHandoff ? (
              <>
                <span className="text-amber-700 font-medium">
                  Usage limit on {pendingHandoff.fromAccountLabel} (HTTP {pendingHandoff.httpStatus})
                </span>
                <span aria-hidden="true">·</span>
                <span className="font-mono tabular-nums">
                  {standbyAccounts.length} other account{standbyAccounts.length === 1 ? '' : 's'} ready
                </span>
              </>
            ) : activeAccount && quotaInfo && !isActiveExhaustedOrPaused ? (
              <>
                <span className="text-slate-700 font-medium">
                  Active: {activeAccount.label}
                </span>
                <span aria-hidden="true">·</span>
                <span>{authText}</span>
                <span aria-hidden="true">·</span>
                <span>{activeAccount.modelPreference}</span>
                <span aria-hidden="true">·</span>
                <span className="font-mono tabular-nums">
                  {quotaInfo.msgsRemaining}/{activeAccount.messageQuota} msgs left
                </span>
                <span aria-hidden="true">·</span>
                <span className="font-mono tabular-nums">
                  {standbyAccounts.length} standby
                </span>
              </>
            ) : (
              <span className="text-amber-700 font-medium">
                {activeAccount
                  ? `${activeAccount.label} is ${activeAccount.status === 'paused' ? 'paused' : `at usage limit (${formatTimeRemaining(activeAccount.cooldownResetAt)})`}`
                  : 'Select an authenticated Claude account to continue'}
              </span>
            )}
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={onToggleEngineMode}
            className={`px-3 py-1.5 min-h-[36px] text-xs font-medium rounded-lg transition-colors whitespace-nowrap ${
              engineMode === 'claude'
                ? 'text-blue-800 bg-blue-50 border border-blue-200 hover:bg-blue-100'
                : 'text-slate-700 bg-slate-100 hover:bg-slate-200'
            }`}
          >
            {engineMode === 'claude' ? 'Live Claude' : 'Simulator'}
          </button>
          {engineMode === 'simulator' && (
            <button
              type="button"
              onClick={onToggleSimulateMidStream}
              aria-pressed={simulateMidStream}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 min-h-[36px] text-xs font-medium rounded-lg border transition-colors whitespace-nowrap ${
                simulateMidStream
                  ? 'bg-blue-50 border-blue-300 text-blue-800'
                  : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
              }`}
            >
              <Zap className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Simulate Limit: {simulateMidStream ? 'On' : 'Off'}</span>
            </button>
          )}
        </div>
      </div>

      <div className="flex-1 overflow-y-auto px-4 sm:px-6 py-6" data-testid="chat-transcript">
        <div className="max-w-3xl mx-auto space-y-6">
          {messages.length === 0 && !isStreaming && !pendingHandoff ? (
            <div className="py-16 text-center space-y-2 max-w-md mx-auto">
              <h2 className="text-lg font-semibold text-slate-900">
                Ready on {activeAccount?.label ?? 'your account'}
              </h2>
              <p className="text-sm text-slate-600 leading-relaxed">
                {engineMode === 'claude'
                  ? `Prompts route directly through ${activeAccount?.label ?? 'your active account'}. If Claude returns a usage limit, Relay pauses cleanly so you can manually select another account with context preserved.`
                  : `Simulator mode is active on ${activeAccount?.label ?? 'your slot'}. Toggle "Simulate Limit" to preview usage-limit detection and manual account switching.`}
              </p>
            </div>
          ) : (
            messages.map((msg) => {
              if (msg.role === 'handoff') {
                return (
                  <div
                    key={msg.id}
                    data-testid="handoff-divider"
                    className="flex items-center gap-3 py-1"
                  >
                    <div className="h-px flex-1 bg-slate-200" aria-hidden="true" />
                    <div className="inline-flex items-center gap-2 text-xs text-slate-600 font-medium px-3 py-1 bg-white border border-slate-200 rounded-lg">
                      <span>{msg.handoffFromLabel ?? 'Previous Account'}</span>
                      <ArrowRight className="w-3 h-3 text-blue-600" aria-hidden="true" />
                      <span className="text-blue-700">{msg.accountLabel}</span>
                      <span aria-hidden="true">·</span>
                      <span className="text-slate-500 font-normal">{msg.content}</span>
                    </div>
                    <div className="h-px flex-1 bg-slate-200" aria-hidden="true" />
                  </div>
                );
              }

              if (msg.role === 'user') {
                return (
                  <div key={msg.id} className="flex justify-end">
                    <div className="max-w-[85%] bg-slate-900 text-white rounded-xl px-4 py-3 text-[15px] leading-relaxed">
                      <div className="whitespace-pre-wrap">{msg.content}</div>
                    </div>
                  </div>
                );
              }

              return (
                <article
                  key={msg.id}
                  className="bg-white border border-slate-200 rounded-xl p-5 space-y-3"
                >
                  <FormattedMessageBody content={msg.content} />
                  <div className="pt-2 border-t border-slate-100 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500">
                    <span>
                      {msg.handoffFromLabel ? (
                        <>
                          Continued from{' '}
                          <strong className="font-medium text-slate-700">
                            {msg.handoffFromLabel}
                          </strong>{' '}
                          →{' '}
                          <strong className="font-medium text-blue-700">
                            {msg.accountLabel}
                          </strong>
                        </>
                      ) : (
                        <>
                          Answered by{' '}
                          <strong className="font-medium text-slate-700">
                            {msg.accountLabel}
                          </strong>
                        </>
                      )}
                    </span>
                    <span className="font-mono tabular-nums">
                      {msg.tokenCount.toLocaleString()} tok
                    </span>
                  </div>
                </article>
              );
            })
          )}

          {isStreaming && (
            <article
              aria-live="polite"
              className="bg-white border border-slate-200 rounded-xl p-5 space-y-3"
            >
              {streamingText ? (
                <FormattedMessageBody content={streamingText} />
              ) : (
                <div className="text-sm text-slate-500">
                  Generating response on {streamingAccountLabel}…
                </div>
              )}

              <div className="pt-2 border-t border-slate-100 flex items-center justify-between text-xs text-slate-500">
                <span>Streaming via {streamingAccountLabel}</span>
                <span className="font-mono tabular-nums">In progress</span>
              </div>
            </article>
          )}

          {pendingHandoff && !isStreaming && (
            <div className="space-y-4">
              {pendingHandoff.partialContent.trim().length > 0 && (
                <article className="bg-white border border-slate-200 rounded-xl p-5 space-y-3">
                  <FormattedMessageBody content={pendingHandoff.partialContent} />
                  <div className="pt-2 border-t border-slate-100 flex items-center justify-between text-xs text-amber-700">
                    <span>
                      Paused mid-reply on {pendingHandoff.fromAccountLabel} (HTTP {pendingHandoff.httpStatus})
                    </span>
                    <span className="font-mono tabular-nums">
                      {pendingHandoff.preservedTokens.toLocaleString()} ctx tok
                    </span>
                  </div>
                </article>
              )}

              <div
                role="region"
                aria-label="Usage limit reached — choose account manually"
                data-testid="confirm-switch-card"
                className="p-4 sm:p-5 rounded-xl bg-amber-50 border border-amber-200 space-y-3"
              >
                <div className="flex items-start gap-3">
                  <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" aria-hidden="true" />
                  <div className="space-y-1 flex-1">
                    <div className="text-sm font-semibold text-amber-950">
                      {pendingHandoff.fromAccountLabel} reached a Claude usage limit (HTTP {pendingHandoff.httpStatus})
                    </div>
                    <p className="text-xs text-amber-900 leading-relaxed">
                      {pendingHandoff.detailMessage
                        ? `${pendingHandoff.detailMessage} `
                        : ''}
                      Retry window: ~{formatTimeRemaining(Date.now() + pendingHandoff.retryAfterSec * 1000)}.{' '}
                      {standbyAccounts.length > 0
                        ? `Your conversation context (${pendingHandoff.preservedTokens.toLocaleString()} tokens) is preserved. Select another account below if you want to continue.`
                        : 'No other ready accounts are in your pool. Connect another Claude account or wait for this account’s limit to reset.'}
                    </p>
                  </div>
                </div>

                {standbyAccounts.length > 0 ? (
                  <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                    <div className="flex items-center gap-2">
                      <label htmlFor="confirm-target-select" className="text-xs font-medium text-amber-950">
                        Switch to:
                      </label>
                      <select
                        id="confirm-target-select"
                        value={selectedStandbyId}
                        onChange={(e) => setSelectedStandbyId(e.target.value)}
                        className="px-2.5 py-1.5 text-xs font-medium bg-white border border-amber-300 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600"
                      >
                        {standbyAccounts.map((acc) => (
                          <option key={acc.id} value={acc.id}>
                            {acc.label} ({acc.authSource === 'oauth' ? 'OAuth' : 'Simulator'})
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={onDismissPendingHandoff}
                        className="px-3 py-1.5 min-h-[36px] text-xs font-medium bg-white border border-amber-300 text-amber-950 rounded-lg hover:bg-amber-100"
                      >
                        Keep Partial &amp; Stay
                      </button>
                      <button
                        type="button"
                        onClick={() => onConfirmSwitchAndContinue(selectedStandbyId)}
                        disabled={!selectedStandbyId}
                        className="px-3.5 py-1.5 min-h-[36px] text-xs font-medium bg-slate-900 text-white rounded-lg hover:bg-slate-800 disabled:opacity-40"
                      >
                        Switch &amp; Continue
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="flex items-center justify-end gap-2 pt-1">
                    <button
                      type="button"
                      onClick={onDismissPendingHandoff}
                      className="px-3 py-1.5 min-h-[36px] text-xs font-medium bg-white border border-amber-300 text-amber-950 rounded-lg hover:bg-amber-100"
                    >
                      Keep Partial Reply
                    </button>
                    <button
                      type="button"
                      onClick={onOpenConnectModal}
                      className="px-3.5 py-1.5 min-h-[36px] text-xs font-medium bg-slate-900 text-white rounded-lg hover:bg-slate-800"
                    >
                      Connect Another Account
                    </button>
                  </div>
                )}
              </div>
            </div>
          )}

          {chatError && (
            <div
              role="alert"
              className="p-4 rounded-xl bg-red-50 border border-red-200 text-sm text-red-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
            >
              <div className="flex items-start gap-3">
                <AlertTriangle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" aria-hidden="true" />
                <div>{chatError}</div>
              </div>
              <div className="flex items-center gap-2 shrink-0 self-start sm:self-auto">
                {chatErrorNeedsAuth && (
                  <button
                    type="button"
                    onClick={onOpenConnectModal}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 min-h-[36px] text-xs font-medium bg-slate-900 text-white rounded-lg hover:bg-slate-800 whitespace-nowrap"
                  >
                    <KeyRound className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Sign In with Claude</span>
                  </button>
                )}
                {engineMode === 'claude' && (
                  <button
                    type="button"
                    onClick={onRetryWithSimulator}
                    className="px-3 py-1.5 min-h-[36px] text-xs font-medium bg-white border border-red-300 text-red-900 rounded-lg hover:bg-red-100 whitespace-nowrap"
                  >
                    Switch to Simulator
                  </button>
                )}
              </div>
            </div>
          )}

          <div ref={scrollEndRef} />
        </div>
      </div>

      <div className="shrink-0 bg-white border-t border-slate-200 p-4 sm:px-6">
        <div className="max-w-3xl mx-auto">
          {(!activeAccount || isActiveExhaustedOrPaused) && !pendingHandoff ? (
            <div
              data-testid="manual-switch-footer"
              className="p-3.5 rounded-xl bg-amber-50 border border-amber-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
            >
              <div className="text-sm text-amber-900">
                {activeAccount
                  ? `${activeAccount.label} reached its usage limit or is paused.`
                  : 'All connected Claude accounts are paused or at usage limit.'}
              </div>
              <div className="flex flex-wrap items-center gap-2 shrink-0">
                {standbyAccounts.length > 0 && (
                  <div className="flex items-center gap-2">
                    <select
                      aria-label="Select authenticated account to switch to"
                      value={footerStandbyId}
                      onChange={(e) => setFooterStandbyId(e.target.value)}
                      className="px-2.5 py-2 min-h-[40px] text-xs font-medium bg-white border border-amber-300 rounded-lg text-slate-900"
                    >
                      {standbyAccounts.map((acc) => (
                        <option key={acc.id} value={acc.id}>
                          {acc.label} ({acc.authSource === 'oauth' ? 'OAuth' : 'Simulator'})
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      onClick={() => footerStandbyId && onManualSwitchAccount(footerStandbyId)}
                      disabled={!footerStandbyId}
                      className="px-3 py-2 min-h-[40px] text-xs font-medium bg-slate-900 text-white rounded-lg hover:bg-slate-800 disabled:opacity-40"
                    >
                      Switch Account
                    </button>
                  </div>
                )}
                <button
                  type="button"
                  onClick={onRefillAllAccounts}
                  className="px-3 py-2 min-h-[40px] text-xs font-medium bg-white border border-amber-300 text-amber-900 rounded-lg hover:bg-amber-100"
                >
                  Reset Cooldowns
                </button>
                <button
                  type="button"
                  onClick={onOpenConnectModal}
                  className="px-3 py-2 min-h-[40px] text-xs font-medium bg-white border border-slate-300 text-slate-800 rounded-lg hover:bg-slate-50"
                >
                  Connect Account
                </button>
              </div>
            </div>
          ) : (
            <form onSubmit={handleSubmit} className="flex items-end gap-3">
              <div className="flex-1">
                <label htmlFor="chat-prompt-input" className="sr-only">
                  Message Claude
                </label>
                <textarea
                  id="chat-prompt-input"
                  rows={2}
                  value={draft}
                  disabled={Boolean(pendingHandoff)}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={handleKeyDown}
                  placeholder={
                    pendingHandoff
                      ? 'Select another account or dismiss the usage-limit notice above before sending a new message…'
                      : `Message via ${activeAccount?.label ?? 'your account'} (Enter to send, Shift+Enter for new line)…`
                  }
                  className="w-full resize-none px-3.5 py-2.5 text-sm bg-slate-50 border border-slate-300 rounded-xl focus:outline-none focus:bg-white focus:ring-2 focus:ring-blue-600 focus:border-blue-600 disabled:opacity-60"
                />
              </div>
              {isStreaming ? (
                <button
                  type="button"
                  onClick={onStopStreaming}
                  aria-label="Stop response generation"
                  className="inline-flex items-center justify-center gap-1.5 px-4 py-2.5 min-h-[44px] text-sm font-medium bg-red-600 text-white rounded-xl hover:bg-red-700 transition-colors shrink-0"
                >
                  <Square className="w-4 h-4" aria-hidden="true" />
                  <span>Stop</span>
                </button>
              ) : (
                <button
                  type="submit"
                  disabled={!draft.trim() || Boolean(pendingHandoff)}
                  aria-label="Send message"
                  className="inline-flex items-center justify-center gap-1.5 px-4 py-2.5 min-h-[44px] text-sm font-medium bg-slate-900 text-white rounded-xl hover:bg-slate-800 disabled:opacity-40 disabled:pointer-events-none transition-colors shrink-0"
                >
                  <ArrowUp className="w-4 h-4" aria-hidden="true" />
                  <span>Send</span>
                </button>
              )}
            </form>
          )}
        </div>
      </div>
    </div>
  );
}
