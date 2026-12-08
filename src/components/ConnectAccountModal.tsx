import { useEffect, useState, type FormEvent } from 'react';
import {
  AlertTriangle,
  Check,
  Copy,
  ExternalLink,
  KeyRound,
  RefreshCw,
  ShieldCheck,
  X,
} from 'lucide-react';
import type { AccountDraftInput, PlanTier } from '../types/relay';
import { PLAN_DEFAULTS, validateNewAccountInput } from '../utils/rotation';

interface OAuthConfigStatus {
  oauthConfigured: boolean;
  callbackUrl: string;
  hasServerSecrets: boolean;
  vaultPersisted: boolean;
}

interface ConfiguredSecretAccount {
  email: string;
  label: string;
}

interface ConnectAccountModalProps {
  isOpen: boolean;
  onClose: () => void;
  onAddAccount: (draft: AccountDraftInput) => void;
  existingEmails: string[];
}

const PLAN_TIERS: PlanTier[] = ['Free', 'Pro', 'Max 5x', 'Max 20x', 'Team'];
const MODEL_OPTIONS = ['Claude Sonnet 4.5', 'Claude Opus 4.1', 'Claude Haiku 4.5'];

export function ConnectAccountModal({
  isOpen,
  onClose,
  onAddAccount,
  existingEmails,
}: ConnectAccountModalProps) {
  const [connectTab, setConnectTab] = useState<'oauth' | 'fallback'>('oauth');
  const [oauthConfig, setOauthConfig] = useState<OAuthConfigStatus | null>(null);
  const [configuredSecrets, setConfiguredSecrets] = useState<ConfiguredSecretAccount[]>([]);
  const [copiedCallback, setCopiedCallback] = useState(false);

  // OAuth form fields
  const [oauthLabel, setOauthLabel] = useState('');
  const [oauthEmailHint, setOauthEmailHint] = useState('');
  const [oauthPlanTier, setOauthPlanTier] = useState<PlanTier>('Pro');
  const [oauthModel, setOauthModel] = useState('Claude Sonnet 4.5');
  const [oauthPending, setOauthPending] = useState(false);
  const [oauthError, setOauthError] = useState<string | null>(null);

  // Local / Simulator slot form fields
  const [label, setLabel] = useState('');
  const [email, setEmail] = useState('');
  const [planTier, setPlanTier] = useState<PlanTier>('Pro');
  const [modelPreference, setModelPreference] = useState('Claude Sonnet 4.5');
  const [messageQuota, setMessageQuota] = useState<string>(
    String(PLAN_DEFAULTS.Pro.messageQuota),
  );
  const [tokenQuota, setTokenQuota] = useState<string>(
    String(PLAN_DEFAULTS.Pro.tokenQuota),
  );
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [addedNotice, setAddedNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setAddedNotice(null);
    setOauthError(null);
    setOauthPending(false);

    fetch('/api/claude/oauth/config')
      .then((res) => res.json())
      .then((data: OAuthConfigStatus) => setOauthConfig(data))
      .catch(() => setOauthConfig(null));

    fetch('/api/configured-accounts')
      .then((res) => res.json())
      .then((data: { accounts?: ConfiguredSecretAccount[] }) => {
        setConfiguredSecrets(Array.isArray(data.accounts) ? data.accounts : []);
      })
      .catch(() => setConfiguredSecrets([]));
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onClose]);

  useEffect(() => {
    if (!isOpen) return;
    const handleMessage = (event: MessageEvent) => {
      const origin = event.origin;
      if (
        origin !== window.location.origin &&
        !origin.endsWith('.run.app') &&
        !origin.includes('localhost')
      ) {
        return;
      }

      if (event.data?.type === 'OAUTH_CLAUDE_ERROR') {
        setOauthPending(false);
        setOauthError(
          typeof event.data.error === 'string'
            ? event.data.error
            : 'Claude OAuth sign-in was cancelled.',
        );
        return;
      }

      if (event.data?.type === 'OAUTH_CLAUDE_SUCCESS' && event.data.account) {
        const acc = event.data.account as {
          vaultAccountId: string;
          label: string;
          email: string;
          planTier: PlanTier;
          modelPreference: string;
          organizationName?: string;
          verifiedAt?: string;
        };
        const tierDefaults = PLAN_DEFAULTS[acc.planTier] ?? PLAN_DEFAULTS.Pro;

        onAddAccount({
          label: acc.label,
          email: acc.email,
          planTier: acc.planTier,
          modelPreference: acc.modelPreference,
          messageQuota: tierDefaults.messageQuota,
          tokenQuota: tierDefaults.tokenQuota,
          authSource: 'oauth',
          vaultAccountId: acc.vaultAccountId,
          organizationName: acc.organizationName,
          verifiedAt: acc.verifiedAt ?? new Date().toISOString(),
        });

        setOauthPending(false);
        setOauthError(null);
        setOauthLabel('');
        setOauthEmailHint('');
        setAddedNotice(
          `Signed in with "${acc.label}"${acc.organizationName ? ` (${acc.organizationName})` : ''}. Add another account or click Done.`,
        );
      }
    };

    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [isOpen, onAddAccount]);

  if (!isOpen) return null;

  const callbackUrl =
    oauthConfig?.callbackUrl || `${window.location.origin}/auth/claude/callback`;

  const handleCopyCallback = async () => {
    try {
      await navigator.clipboard.writeText(callbackUrl);
      setCopiedCallback(true);
      window.setTimeout(() => setCopiedCallback(false), 2000);
    } catch {
      // Ignore clipboard failures
    }
  };

  const handleStartClaudeOAuth = async () => {
    setOauthError(null);
    const trimmedLabel = oauthLabel.trim();
    if (!trimmedLabel) {
      setOauthError('Enter an account label before signing in with Claude.');
      return;
    }

    try {
      const res = await fetch('/api/claude/oauth/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          label: trimmedLabel,
          emailHint: oauthEmailHint.trim(),
          planTier: oauthPlanTier,
          modelPreference: oauthModel,
        }),
      });
      const data = (await res.json()) as {
        url?: string;
        error?: string;
        setupRequired?: boolean;
      };

      if (!res.ok || !data.url) {
        setOauthError(data.error || 'Unable to start Claude OAuth sign-in.');
        return;
      }

      const authWindow = window.open(
        data.url,
        'claude_oauth_popup',
        'width=600,height=740,noopener=no',
      );
      if (!authWindow) {
        setOauthError('Popup blocked by your browser. Please allow popups for this site and try again.');
        return;
      }
      setOauthPending(true);
    } catch {
      setOauthError('Network error while starting Claude OAuth flow.');
    }
  };

  const handleImportServerSecret = (item: ConfiguredSecretAccount) => {
    const defaults = PLAN_DEFAULTS.Pro;
    onAddAccount({
      label: item.label,
      email: item.email,
      planTier: 'Pro',
      modelPreference: 'Claude Sonnet 4.5',
      messageQuota: defaults.messageQuota,
      tokenQuota: defaults.tokenQuota,
      authSource: 'server_secret',
    });
    setAddedNotice(`Connected server secret account "${item.label}".`);
  };

  const handlePlanChange = (tier: PlanTier) => {
    setPlanTier(tier);
    setMessageQuota(String(PLAN_DEFAULTS[tier].messageQuota));
    setTokenQuota(String(PLAN_DEFAULTS[tier].tokenQuota));
  };

  const resetSimulatorForm = () => {
    setLabel('');
    setEmail('');
    setPlanTier('Pro');
    setModelPreference('Claude Sonnet 4.5');
    setMessageQuota(String(PLAN_DEFAULTS.Pro.messageQuota));
    setTokenQuota(String(PLAN_DEFAULTS.Pro.tokenQuota));
    setErrors({});
  };

  const submitSimulatorAccount = (keepOpen: boolean) => {
    const parsedMsg = Number(messageQuota);
    const parsedTok = Number(tokenQuota);

    const validation = validateNewAccountInput({
      label,
      email,
      planTier,
      modelPreference,
      messageQuota: parsedMsg,
      tokenQuota: parsedTok,
    });

    if (!validation.valid) {
      setErrors(validation.errors);
      return;
    }

    const trimmedLabel = label.trim();
    onAddAccount({
      label: trimmedLabel,
      email: email.trim(),
      planTier,
      modelPreference,
      messageQuota: Math.round(parsedMsg),
      tokenQuota: Math.round(parsedTok),
      authSource: 'simulator',
    });

    resetSimulatorForm();
    if (keepOpen) {
      setAddedNotice(`Added simulator slot "${trimmedLabel}". Enter another account or click Done.`);
    } else {
      setAddedNotice(null);
      onClose();
    }
  };

  const handleSimulatorSubmit = (e: FormEvent) => {
    e.preventDefault();
    submitSimulatorAccount(false);
  };

  const existingSet = new Set(existingEmails.map((e) => e.toLowerCase()));

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/45 p-4"
      role="presentation"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="connect-account-title"
        className="w-full max-w-lg bg-white border border-slate-200 rounded-xl shadow-lg overflow-hidden max-h-[92vh] flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between shrink-0">
          <div>
            <h2
              id="connect-account-title"
              className="text-base font-semibold text-slate-900"
            >
              Connect Claude Account
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Authenticate real Claude accounts via Platform OAuth or server-configured Secrets.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close connect account modal"
            className="w-9 h-9 inline-flex items-center justify-center rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        <div className="px-6 pt-4 shrink-0">
          <div className="grid grid-cols-2 gap-1 p-1 bg-slate-100 rounded-lg" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={connectTab === 'oauth'}
              onClick={() => setConnectTab('oauth')}
              className={`px-3 py-2 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                connectTab === 'oauth'
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Sign in with Claude
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={connectTab === 'fallback'}
              onClick={() => setConnectTab('fallback')}
              className={`px-3 py-2 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                connectTab === 'fallback'
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Server Secrets &amp; Simulator
            </button>
          </div>
        </div>

        <div className="p-6 space-y-4 overflow-y-auto">
          {addedNotice && (
            <div
              role="status"
              className="flex items-center gap-2 px-3 py-2 rounded-lg bg-emerald-50 border border-emerald-200 text-xs font-medium text-emerald-800"
            >
              <Check className="w-4 h-4 shrink-0" aria-hidden="true" />
              <span>{addedNotice}</span>
            </div>
          )}

          {connectTab === 'oauth' ? (
            <div className="space-y-4">
              {oauthConfig && !oauthConfig.oauthConfigured && (
                <div className="p-3.5 rounded-lg bg-amber-50 border border-amber-200 space-y-2.5 text-xs text-amber-950">
                  <div className="flex items-start gap-2 font-medium">
                    <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" aria-hidden="true" />
                    <span>Anthropic Console OAuth App required for browser popup sign-in</span>
                  </div>
                  <p className="text-amber-900 leading-relaxed">
                    Register a Claude Platform OAuth app in the Anthropic Console using the callback URL below, then add <code className="font-mono bg-amber-100 px-1 rounded">CLAUDE_OAUTH_CLIENT_ID</code> in Settings &rarr; Secrets. You can also connect immediately via <code className="font-mono bg-amber-100 px-1 rounded">ANTHROPIC_ACCOUNTS_JSON</code> in Secrets.
                  </p>
                  <div className="flex items-center gap-2 bg-white border border-amber-200 rounded-md px-2.5 py-1.5">
                    <code className="text-[11px] font-mono text-slate-800 truncate flex-1">
                      {callbackUrl}
                    </code>
                    <button
                      type="button"
                      onClick={handleCopyCallback}
                      className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded shrink-0"
                    >
                      <Copy className="w-3 h-3" aria-hidden="true" />
                      <span>{copiedCallback ? 'Copied' : 'Copy'}</span>
                    </button>
                  </div>
                </div>
              )}

              <div>
                <label htmlFor="oauth-label-input" className="block text-sm font-medium text-slate-700 mb-1">
                  Account Label
                </label>
                <input
                  id="oauth-label-input"
                  type="text"
                  value={oauthLabel}
                  onChange={(e) => {
                    setOauthLabel(e.target.value);
                    if (oauthError) setOauthError(null);
                  }}
                  placeholder="Primary Engineering Org"
                  className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
              </div>

              <div>
                <label htmlFor="oauth-email-hint" className="block text-sm font-medium text-slate-700 mb-1">
                  Account Email (optional display hint)
                </label>
                <input
                  id="oauth-email-hint"
                  type="email"
                  value={oauthEmailHint}
                  onChange={(e) => setOauthEmailHint(e.target.value)}
                  placeholder="team@company.com"
                  className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label htmlFor="oauth-plan-select" className="block text-sm font-medium text-slate-700 mb-1">
                    Budget Tier
                  </label>
                  <select
                    id="oauth-plan-select"
                    value={oauthPlanTier}
                    onChange={(e) => setOauthPlanTier(e.target.value as PlanTier)}
                    className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
                  >
                    {PLAN_TIERS.map((tier) => (
                      <option key={tier} value={tier}>
                        Claude {tier}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label htmlFor="oauth-model-select" className="block text-sm font-medium text-slate-700 mb-1">
                    Preferred Model
                  </label>
                  <select
                    id="oauth-model-select"
                    value={oauthModel}
                    onChange={(e) => setOauthModel(e.target.value)}
                    className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
                  >
                    {MODEL_OPTIONS.map((model) => (
                      <option key={model} value={model}>
                        {model}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {oauthError && (
                <div role="alert" className="p-3 rounded-lg bg-red-50 border border-red-200 text-xs text-red-700">
                  {oauthError}
                </div>
              )}

              {oauthPending && (
                <div role="status" className="flex items-center justify-between gap-3 p-3 rounded-lg bg-blue-50 border border-blue-200 text-xs text-blue-900">
                  <div className="flex items-center gap-2">
                    <RefreshCw className="w-3.5 h-3.5 animate-spin shrink-0" aria-hidden="true" />
                    <span>Complete sign-in in the Anthropic authorization popup…</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setOauthPending(false)}
                    className="text-blue-700 font-medium hover:underline shrink-0"
                  >
                    Cancel
                  </button>
                </div>
              )}

              <div className="flex items-start gap-2.5 p-3 rounded-lg bg-slate-50 border border-slate-200 text-xs text-slate-600">
                <ShieldCheck className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" aria-hidden="true" />
                <span>
                  OAuth access and refresh tokens are encrypted with AES-256-GCM on the Relay server and never exposed in browser storage.
                </span>
              </div>

              <div className="pt-2 flex flex-wrap items-center justify-end gap-2.5">
                <button
                  type="button"
                  onClick={onClose}
                  className="px-3.5 py-2 min-h-[40px] text-sm font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50"
                >
                  Done
                </button>
                <button
                  type="button"
                  onClick={handleStartClaudeOAuth}
                  disabled={oauthPending}
                  className="inline-flex items-center gap-2 px-4 py-2 min-h-[40px] text-sm font-medium text-white bg-slate-900 rounded-lg hover:bg-slate-800 disabled:opacity-50"
                >
                  <ExternalLink className="w-4 h-4" aria-hidden="true" />
                  <span>Continue to Claude Sign-In</span>
                </button>
              </div>
            </div>
          ) : (
            <div className="space-y-5">
              <div className="space-y-2">
                <div className="flex items-center gap-2 text-sm font-medium text-slate-900">
                  <KeyRound className="w-4 h-4 text-blue-600" aria-hidden="true" />
                  <span>Server-Configured Anthropic Secrets</span>
                </div>
                {configuredSecrets.length === 0 ? (
                  <p className="text-xs text-slate-500 leading-relaxed">
                    No server secrets detected yet. Set <code className="font-mono bg-slate-100 px-1 rounded">ANTHROPIC_ACCOUNTS_JSON</code> in Settings &rarr; Secrets to import real Anthropic API accounts automatically without entering keys in the browser.
                  </p>
                ) : (
                  <ul className="space-y-2">
                    {configuredSecrets.map((item) => {
                      const alreadyAdded = existingSet.has(item.email.toLowerCase());
                      return (
                        <li
                          key={item.email}
                          className="flex items-center justify-between gap-3 px-3 py-2 rounded-lg border border-slate-200 bg-slate-50"
                        >
                          <div className="min-w-0">
                            <div className="text-xs font-medium text-slate-900 truncate">{item.label}</div>
                            <div className="text-xs text-slate-500 truncate">{item.email}</div>
                          </div>
                          <button
                            type="button"
                            disabled={alreadyAdded}
                            onClick={() => handleImportServerSecret(item)}
                            className="px-3 py-1.5 text-xs font-medium bg-white border border-slate-300 text-slate-700 rounded-md hover:bg-slate-100 disabled:opacity-50 shrink-0"
                          >
                            {alreadyAdded ? 'Connected' : 'Add to Pool'}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>

              <div className="border-t border-slate-200 pt-4">
                <h3 className="text-sm font-medium text-slate-900 mb-1">
                  Add Continuity Simulator Slot
                </h3>
                <p className="text-xs text-slate-500 mb-3">
                  For offline dry-run testing of rate-limit confirmation and session continuity without calling Anthropic APIs.
                </p>

                <form onSubmit={handleSimulatorSubmit} noValidate className="space-y-3.5">
                  <div>
                    <label htmlFor="account-label-input" className="block text-sm font-medium text-slate-700 mb-1">
                      Slot Label
                    </label>
                    <input
                      id="account-label-input"
                      type="text"
                      value={label}
                      onChange={(e) => {
                        setLabel(e.target.value);
                        if (errors.label) setErrors((prev) => ({ ...prev, label: '' }));
                      }}
                      placeholder="Primary Sandbox or Backup Slot"
                      className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
                    />
                    {errors.label && (
                      <p role="alert" className="mt-1 text-xs text-red-600">
                        {errors.label}
                      </p>
                    )}
                  </div>

                  <div>
                    <label htmlFor="account-email-input" className="block text-sm font-medium text-slate-700 mb-1">
                      Account Email
                    </label>
                    <input
                      id="account-email-input"
                      type="email"
                      value={email}
                      onChange={(e) => {
                        setEmail(e.target.value);
                        if (errors.email) setErrors((prev) => ({ ...prev, email: '' }));
                      }}
                      placeholder="you@domain.com"
                      className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
                    />
                    {errors.email && (
                      <p role="alert" className="mt-1 text-xs text-red-600">
                        {errors.email}
                      </p>
                    )}
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label htmlFor="account-plan-select" className="block text-sm font-medium text-slate-700 mb-1">
                        Subscription Tier
                      </label>
                      <select
                        id="account-plan-select"
                        value={planTier}
                        onChange={(e) => handlePlanChange(e.target.value as PlanTier)}
                        className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
                      >
                        {PLAN_TIERS.map((tier) => (
                          <option key={tier} value={tier}>
                            Claude {tier}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div>
                      <label htmlFor="account-model-select" className="block text-sm font-medium text-slate-700 mb-1">
                        Preferred Model
                      </label>
                      <select
                        id="account-model-select"
                        value={modelPreference}
                        onChange={(e) => setModelPreference(e.target.value)}
                        className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
                      >
                        {MODEL_OPTIONS.map((model) => (
                          <option key={model} value={model}>
                            {model}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label htmlFor="account-msg-quota" className="block text-sm font-medium text-slate-700 mb-1">
                        5h Window Message Cap
                      </label>
                      <input
                        id="account-msg-quota"
                        type="number"
                        min={1}
                        max={10000}
                        value={messageQuota}
                        onChange={(e) => setMessageQuota(e.target.value)}
                        className="w-full px-3 py-2 text-sm font-mono tabular-nums bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
                      />
                      {errors.messageQuota && (
                        <p role="alert" className="mt-1 text-xs text-red-600">
                          {errors.messageQuota}
                        </p>
                      )}
                    </div>

                    <div>
                      <label htmlFor="account-tok-quota" className="block text-sm font-medium text-slate-700 mb-1">
                        Window Token Budget
                      </label>
                      <input
                        id="account-tok-quota"
                        type="number"
                        min={100}
                        max={10000000}
                        step={1000}
                        value={tokenQuota}
                        onChange={(e) => setTokenQuota(e.target.value)}
                        className="w-full px-3 py-2 text-sm font-mono tabular-nums bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
                      />
                      {errors.tokenQuota && (
                        <p role="alert" className="mt-1 text-xs text-red-600">
                          {errors.tokenQuota}
                        </p>
                      )}
                    </div>
                  </div>

                  <div className="pt-2 flex flex-wrap items-center justify-end gap-2.5">
                    <button
                      type="button"
                      onClick={onClose}
                      className="px-3.5 py-2 min-h-[40px] text-sm font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50"
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      onClick={() => submitSimulatorAccount(true)}
                      className="px-3.5 py-2 min-h-[40px] text-sm font-medium text-slate-900 bg-slate-100 rounded-lg hover:bg-slate-200"
                    >
                      Save &amp; Add Another
                    </button>
                    <button
                      type="submit"
                      className="px-4 py-2 min-h-[40px] text-sm font-medium text-white bg-slate-900 rounded-lg hover:bg-slate-800"
                    >
                      Add Simulator Slot
                    </button>
                  </div>
                </form>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
