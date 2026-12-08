import { useEffect, useRef, useState } from 'react';
import { onAuthStateChanged, signInWithPopup, signOut, type User } from 'firebase/auth';
import { auth, googleProvider } from './firebase';
import { TopBar, type WorkspaceTab } from './components/TopBar';
import { Sidebar } from './components/Sidebar';
import { ChatWorkspace } from './components/ChatWorkspace';
import { AccountPoolView } from './components/AccountPoolView';
import { HandoffLogView } from './components/HandoffLogView';
import { ConnectAccountModal } from './components/ConnectAccountModal';
import { ErrorBoundary } from './components/ErrorBoundary';
import type {
  AccountDraftInput,
  ChatMessage,
  ChatSession,
  ClaudeAccount,
  FailoverPolicy,
  HandoffEvent,
  HandoffTrigger,
  PendingHandoffPrompt,
  PlanTier,
} from './types/relay';
import {
  applyUsageToAccount,
  promoteActiveAccount,
  recoverExpiredAccounts,
  reorderAccountPriority,
  resolveAccountForTurn,
  sanitizeId,
  selectNextAccount,
} from './utils/rotation';
import {
  createCloudHandoff,
  createCloudMessage,
  deleteCloudAccount,
  deleteCloudSession,
  fetchCloudWorkspace,
  loadLocalWorkspace,
  saveLocalWorkspace,
  updateCloudAccountPriority,
  upsertCloudAccount,
  upsertCloudSession,
  type WorkspaceState,
} from './services/persistence';

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

function makeId(prefix: string): string {
  return sanitizeId(`${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`);
}

function RelayAppContent() {
  const [workspace, setWorkspace] = useState<WorkspaceState>(() => loadLocalWorkspace());
  const [activeTab, setActiveTab] = useState<WorkspaceTab>('chat');
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [connectModalOpen, setConnectModalOpen] = useState(false);
  const [simulateMidStream, setSimulateMidStream] = useState(false);
  const [engineMode, setEngineMode] = useState<'claude' | 'simulator'>('claude');

  const [cloudUser, setCloudUser] = useState<User | null>(null);
  const [cloudSyncing, setCloudSyncing] = useState(false);

  const [isStreaming, setIsStreaming] = useState(false);
  const [streamingText, setStreamingText] = useState('');
  const [streamingAccountLabel, setStreamingAccountLabel] = useState('');
  const [streamingHandoffBanner, setStreamingHandoffBanner] = useState<string | null>(null);
  const [pendingHandoff, setPendingHandoff] = useState<PendingHandoffPrompt | null>(null);
  const [chatError, setChatError] = useState<string | null>(null);
  const [chatErrorNeedsAuth, setChatErrorNeedsAuth] = useState(false);

  const abortRef = useRef<AbortController | null>(null);

  // Persist workspace metadata locally (never stores tokens or secrets)
  useEffect(() => {
    saveLocalWorkspace(workspace);
  }, [workspace]);

  // Hydrate server-vault OAuth accounts & server-configured secret accounts on boot
  useEffect(() => {
    Promise.all([
      fetch('/api/claude/accounts')
        .then((res) => res.json())
        .catch(() => ({ accounts: [] })),
      fetch('/api/configured-accounts')
        .then((res) => res.json())
        .catch(() => ({ accounts: [] })),
    ]).then(([vaultRes, secretRes]) => {
      const vaultAccounts = Array.isArray(vaultRes?.accounts)
        ? (vaultRes.accounts as Array<{
            vaultAccountId: string;
            label: string;
            email: string;
            planTier: PlanTier;
            modelPreference: string;
            organizationName?: string;
            verifiedAt?: string;
          }>)
        : [];
      const secretAccounts = Array.isArray(secretRes?.accounts)
        ? (secretRes.accounts as Array<{ email: string; label: string }>)
        : [];

      if (vaultAccounts.length === 0 && secretAccounts.length === 0) return;

      const nowIso = new Date().toISOString();
      setWorkspace((prev) => {
        const existingVaultIds = new Set(
          prev.accounts.map((a) => a.vaultAccountId).filter(Boolean),
        );
        const existingEmails = new Set(prev.accounts.map((a) => a.email.toLowerCase()));
        const additions: ClaudeAccount[] = [];

        vaultAccounts.forEach((item) => {
          if (!existingVaultIds.has(item.vaultAccountId)) {
            additions.push({
              id: makeId('acc_oauth'),
              label: item.label,
              email: item.email,
              planTier: item.planTier || 'Pro',
              modelPreference: item.modelPreference || 'Claude Sonnet 4.5',
              authSource: 'oauth',
              vaultAccountId: item.vaultAccountId,
              organizationName: item.organizationName,
              verifiedAt: item.verifiedAt,
              status: prev.accounts.length === 0 && additions.length === 0 ? 'active' : 'standby',
              priority: prev.accounts.length + additions.length + 1,
              messageQuota: 45,
              messagesUsed: 0,
              tokenQuota: 180000,
              tokensUsed: 0,
              createdAt: nowIso,
              updatedAt: nowIso,
            });
          }
        });

        secretAccounts.forEach((item) => {
          if (!existingEmails.has(item.email.toLowerCase())) {
            additions.push({
              id: makeId('acc_srv'),
              label: item.label,
              email: item.email,
              planTier: 'Pro',
              modelPreference: 'Claude Sonnet 4.5',
              authSource: 'server_secret',
              status: prev.accounts.length === 0 && additions.length === 0 ? 'active' : 'standby',
              priority: prev.accounts.length + additions.length + 1,
              messageQuota: 45,
              messagesUsed: 0,
              tokenQuota: 180000,
              tokensUsed: 0,
              createdAt: nowIso,
              updatedAt: nowIso,
            });
          }
        });

        if (additions.length === 0) return prev;
        return {
          ...prev,
          accounts: [...prev.accounts, ...additions],
        };
      });
    });
  }, []);

  // Periodic cooldown recovery check every 30s
  useEffect(() => {
    const timer = window.setInterval(() => {
      setWorkspace((prev) => {
        const recovered = recoverExpiredAccounts(prev.accounts, prev.policy, Date.now());
        return { ...prev, accounts: recovered };
      });
    }, 30000);
    return () => window.clearInterval(timer);
  }, []);

  // Firebase Auth listener + initial cloud pull when user signs in
  useEffect(() => {
    const unsub = onAuthStateChanged(auth, async (user) => {
      setCloudUser(user);
      if (!user) return;
      setCloudSyncing(true);
      try {
        const cloudData = await fetchCloudWorkspace(user.uid);
        if (cloudData && cloudData.accounts && cloudData.accounts.length > 0) {
          setWorkspace((prev) => ({
            ...prev,
            accounts: cloudData.accounts ?? prev.accounts,
            sessions: cloudData.sessions ?? prev.sessions,
            messagesBySession: cloudData.messagesBySession ?? prev.messagesBySession,
            handoffs: cloudData.handoffs ?? prev.handoffs,
            activeSessionId: cloudData.activeSessionId || prev.activeSessionId,
          }));
        } else {
          const current = loadLocalWorkspace();
          for (const acc of current.accounts) {
            await upsertCloudAccount(user.uid, acc, true);
          }
          for (const sess of current.sessions) {
            await upsertCloudSession(user.uid, sess, true);
            const msgs = current.messagesBySession[sess.id] ?? [];
            for (const m of msgs) {
              await createCloudMessage(user.uid, m);
            }
          }
          for (const evt of current.handoffs) {
            await createCloudHandoff(user.uid, evt);
          }
        }
      } finally {
        setCloudSyncing(false);
      }
    });
    return unsub;
  }, []);

  const activeSession = workspace.sessions.find((s) => s.id === workspace.activeSessionId);
  const currentMessages = activeSession
    ? workspace.messagesBySession[activeSession.id] ?? []
    : [];

  const explicitActiveAccount =
    workspace.accounts.find((a) => a.status === 'active') ?? null;

  const activeAccount = pendingHandoff
    ? explicitActiveAccount
    : explicitActiveAccount ?? selectNextAccount(workspace.accounts, null, workspace.policy);

  const standbyAccounts = [...workspace.accounts]
    .filter((a) => {
      if (pendingHandoff && a.id === pendingHandoff.fromAccountId) return false;
      if (!pendingHandoff && a.id === activeAccount?.id) return false;
      return (
        (a.status === 'standby' || a.status === 'active') &&
        a.messagesUsed < a.messageQuota
      );
    })
    .sort((a, b) => a.priority - b.priority);

  const handleSignInGoogle = async () => {
    try {
      await signInWithPopup(auth, googleProvider);
    } catch (err) {
      setChatError(
        err instanceof Error ? err.message : 'Unable to complete Google sign-in.',
      );
      setChatErrorNeedsAuth(false);
    }
  };

  const handleSignOutGoogle = async () => {
    await signOut(auth);
    setCloudUser(null);
  };

  const handleAddAccount = (draft: AccountDraftInput) => {
    const nowIso = new Date().toISOString();
    const hasActive = workspace.accounts.some((a) => a.status === 'active');
    const newAccount: ClaudeAccount = {
      id: makeId('acc'),
      label: draft.label,
      email: draft.email,
      planTier: draft.planTier,
      modelPreference: draft.modelPreference,
      authSource: draft.authSource ?? 'simulator',
      vaultAccountId: draft.vaultAccountId,
      organizationName: draft.organizationName,
      verifiedAt: draft.verifiedAt,
      status: hasActive ? 'standby' : 'active',
      priority: workspace.accounts.length + 1,
      messageQuota: draft.messageQuota,
      messagesUsed: 0,
      tokenQuota: draft.tokenQuota,
      tokensUsed: 0,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    if (newAccount.authSource === 'oauth' || newAccount.authSource === 'server_secret') {
      setEngineMode('claude');
    }

    setWorkspace((prev) => ({
      ...prev,
      accounts: [...prev.accounts, newAccount],
    }));

    if (cloudUser) {
      void upsertCloudAccount(cloudUser.uid, newAccount, true);
    }
  };

  const handleVerifyAccount = async (
    account: ClaudeAccount,
  ): Promise<{ ok: boolean; message: string }> => {
    const targetId = account.vaultAccountId || account.id;
    try {
      const res = await fetch(`/api/claude/accounts/${encodeURIComponent(targetId)}/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: account.email,
          vaultAccountId: account.vaultAccountId,
          authSource: account.authSource,
        }),
      });
      const data = (await res.json()) as {
        ok?: boolean;
        message?: string;
        verifiedAt?: string;
        modelsCount?: number;
      };
      if (!res.ok || !data.ok) {
        return {
          ok: false,
          message: data.message || `Verification failed (HTTP ${res.status}).`,
        };
      }

      const verifiedAt = data.verifiedAt || new Date().toISOString();
      setWorkspace((prev) => ({
        ...prev,
        accounts: prev.accounts.map((a) =>
          a.id === account.id ? { ...a, verifiedAt, updatedAt: verifiedAt } : a,
        ),
      }));
      if (cloudUser) {
        void upsertCloudAccount(cloudUser.uid, { ...account, verifiedAt }, false);
      }
      return {
        ok: true,
        message:
          typeof data.modelsCount === 'number' && data.modelsCount > 0
            ? `Verified (${data.modelsCount} Claude models accessible)`
            : data.message || 'Verified against Anthropic API.',
      };
    } catch {
      return {
        ok: false,
        message: 'Network error while verifying account.',
      };
    }
  };

  const handleCreateSession = () => {
    const nowIso = new Date().toISOString();
    const acc = activeAccount ?? workspace.accounts[0];
    const newSession: ChatSession = {
      id: makeId('sess'),
      title: `Session ${workspace.sessions.length + 1}`,
      activeAccountId: acc?.id ?? 'unassigned',
      handoffCount: 0,
      messageCount: 0,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    setWorkspace((prev) => ({
      ...prev,
      sessions: [newSession, ...prev.sessions],
      messagesBySession: {
        ...prev.messagesBySession,
        [newSession.id]: [],
      },
      activeSessionId: newSession.id,
    }));
    setActiveTab('chat');
    setChatError(null);
    setChatErrorNeedsAuth(false);
    setPendingHandoff(null);

    if (cloudUser) {
      void upsertCloudSession(cloudUser.uid, newSession, true);
    }
  };

  const handleDeleteSession = (sessionId: string) => {
    setWorkspace((prev) => {
      const remaining = prev.sessions.filter((s) => s.id !== sessionId);
      const nextMsgs = { ...prev.messagesBySession };
      delete nextMsgs[sessionId];
      const nextActive =
        prev.activeSessionId === sessionId
          ? remaining[0]?.id ?? ''
          : prev.activeSessionId;
      return {
        ...prev,
        sessions: remaining,
        messagesBySession: nextMsgs,
        activeSessionId: nextActive,
      };
    });

    if (cloudUser) {
      void deleteCloudSession(cloudUser.uid, sessionId);
    }
  };

  const recordHandoff = (
    sessionId: string,
    sessionTitle: string,
    fromAcc: ClaudeAccount,
    toAcc: ClaudeAccount,
    trigger: HandoffTrigger,
    preservedTokens: number,
    switchLatencyMs: number,
    sequenceNum: number,
  ) => {
    const nowIso = new Date().toISOString();
    const evt: HandoffEvent = {
      id: makeId('evt'),
      sessionId,
      sessionTitle,
      fromAccountLabel: fromAcc.label,
      toAccountLabel: toAcc.label,
      trigger,
      preservedTokens,
      switchLatencyMs,
      createdAt: nowIso,
    };

    const dividerMsg: ChatMessage = {
      id: makeId('msg'),
      sessionId,
      role: 'handoff',
      content: `Context preserved (${preservedTokens.toLocaleString()} tokens) in ${switchLatencyMs} ms`,
      accountId: toAcc.id,
      accountLabel: toAcc.label,
      handoffFromLabel: fromAcc.label,
      tokenCount: preservedTokens,
      sequence: sequenceNum,
      createdAt: nowIso,
    };

    if (cloudUser) {
      void createCloudHandoff(cloudUser.uid, evt);
      void createCloudMessage(cloudUser.uid, dividerMsg);
    }

    return { evt, dividerMsg };
  };

  const handleSwitchAccountNow = (targetId: string) => {
    const target = workspace.accounts.find((a) => a.id === targetId);
    if (!target || target.status === 'exhausted' || target.status === 'paused') return;
    const previous = activeAccount;
    const now = Date.now();

    setWorkspace((prev) => {
      const nextAccounts = promoteActiveAccount(prev.accounts, targetId, undefined, now);
      let nextHandoffs = prev.handoffs;
      const nextMessagesBySession = { ...prev.messagesBySession };
      let nextSessions = prev.sessions;

      if (previous && previous.id !== targetId && activeSession) {
        const msgs = nextMessagesBySession[activeSession.id] ?? [];
        const tokens = msgs.reduce((s, m) => s + m.tokenCount, 0);
        const { evt, dividerMsg } = recordHandoff(
          activeSession.id,
          activeSession.title,
          previous,
          target,
          'manual_switch',
          tokens,
          65,
          msgs.length + 1,
        );
        nextHandoffs = [evt, ...nextHandoffs];
        nextMessagesBySession[activeSession.id] = [...msgs, dividerMsg];
        nextSessions = prev.sessions.map((s) =>
          s.id === activeSession.id
            ? {
                ...s,
                activeAccountId: target.id,
                handoffCount: s.handoffCount + 1,
                messageCount: s.messageCount + 1,
                updatedAt: new Date(now).toISOString(),
              }
            : s,
        );
      }

      if (cloudUser) {
        for (const a of nextAccounts) {
          void updateCloudAccountPriority(cloudUser.uid, a);
        }
      }

      return {
        ...prev,
        accounts: nextAccounts,
        handoffs: nextHandoffs,
        messagesBySession: nextMessagesBySession,
        sessions: nextSessions,
      };
    });
  };

  const handleExhaustAccountNow = (accountId: string) => {
    const target = workspace.accounts.find((a) => a.id === accountId);
    if (!target) return;
    const now = Date.now();
    const nextCandidate = selectNextAccount(
      workspace.accounts,
      accountId,
      workspace.policy,
      now,
    );

    setWorkspace((prev) => {
      const nextAccounts = nextCandidate
        ? promoteActiveAccount(prev.accounts, nextCandidate.id, accountId, now)
        : prev.accounts.map((a) =>
            a.id === accountId
              ? {
                  ...a,
                  status: 'exhausted' as const,
                  messagesUsed: a.messageQuota,
                  cooldownResetAt: now + 5 * 60 * 60 * 1000,
                  updatedAt: new Date(now).toISOString(),
                }
              : a,
          );

      let nextHandoffs = prev.handoffs;
      const nextMessagesBySession = { ...prev.messagesBySession };
      let nextSessions = prev.sessions;

      if (nextCandidate && activeSession) {
        const msgs = nextMessagesBySession[activeSession.id] ?? [];
        const tokens = msgs.reduce((s, m) => s + m.tokenCount, 0);
        const { evt, dividerMsg } = recordHandoff(
          activeSession.id,
          activeSession.title,
          target,
          nextCandidate,
          'turn_quota',
          tokens,
          98,
          msgs.length + 1,
        );
        nextHandoffs = [evt, ...nextHandoffs];
        nextMessagesBySession[activeSession.id] = [...msgs, dividerMsg];
        nextSessions = prev.sessions.map((s) =>
          s.id === activeSession.id
            ? {
                ...s,
                activeAccountId: nextCandidate.id,
                handoffCount: s.handoffCount + 1,
                messageCount: s.messageCount + 1,
                updatedAt: new Date(now).toISOString(),
              }
            : s,
        );
      }

      if (cloudUser) {
        for (const a of nextAccounts) {
          void upsertCloudAccount(cloudUser.uid, a, false);
        }
      }

      return {
        ...prev,
        accounts: nextAccounts,
        handoffs: nextHandoffs,
        messagesBySession: nextMessagesBySession,
        sessions: nextSessions,
      };
    });
  };

  const handleTogglePause = (accountId: string) => {
    const now = Date.now();
    setWorkspace((prev) => {
      const target = prev.accounts.find((a) => a.id === accountId);
      if (!target) return prev;
      const nextStatus: ClaudeAccount['status'] =
        target.status === 'paused' ? 'standby' : 'paused';
      let nextAccounts = prev.accounts.map((a) =>
        a.id === accountId
          ? { ...a, status: nextStatus, updatedAt: new Date(now).toISOString() }
          : a,
      );

      if (target.status === 'active' && nextStatus === 'paused') {
        const fallback = selectNextAccount(nextAccounts, accountId, prev.policy, now);
        if (fallback) {
          nextAccounts = promoteActiveAccount(nextAccounts, fallback.id, undefined, now);
        }
      }

      if (cloudUser) {
        for (const a of nextAccounts) {
          void updateCloudAccountPriority(cloudUser.uid, a);
        }
      }
      return { ...prev, accounts: nextAccounts };
    });
  };

  const handleResetQuota = (accountId: string) => {
    const nowIso = new Date().toISOString();
    setWorkspace((prev) => {
      const hasActive = prev.accounts.some((a) => a.status === 'active');
      const nextAccounts = prev.accounts.map((a) =>
        a.id === accountId
          ? {
              ...a,
              status: hasActive ? ('standby' as const) : ('active' as const),
              messagesUsed: 0,
              tokensUsed: 0,
              cooldownResetAt: undefined,
              updatedAt: nowIso,
            }
          : a,
      );
      if (cloudUser) {
        const updated = nextAccounts.find((a) => a.id === accountId);
        if (updated) void upsertCloudAccount(cloudUser.uid, updated, false);
      }
      return { ...prev, accounts: nextAccounts };
    });
  };

  const handleRefillAllAccounts = () => {
    const nowIso = new Date().toISOString();
    setWorkspace((prev) => {
      const nextAccounts = prev.accounts.map((a, idx) => ({
        ...a,
        status: idx === 0 ? ('active' as const) : ('standby' as const),
        messagesUsed: 0,
        tokensUsed: 0,
        cooldownResetAt: undefined,
        updatedAt: nowIso,
      }));
      return { ...prev, accounts: nextAccounts };
    });
    setChatError(null);
    setChatErrorNeedsAuth(false);
    setPendingHandoff(null);
  };

  const handleMovePriority = (accountId: string, direction: 'up' | 'down') => {
    setWorkspace((prev) => {
      const reordered = reorderAccountPriority(prev.accounts, accountId, direction);
      if (cloudUser) {
        for (const a of reordered) {
          void updateCloudAccountPriority(cloudUser.uid, a);
        }
      }
      return { ...prev, accounts: reordered };
    });
  };

  const handleRemoveAccount = (accountId: string) => {
    const target = workspace.accounts.find((a) => a.id === accountId);
    if (target?.vaultAccountId) {
      void fetch(`/api/claude/accounts/${encodeURIComponent(target.vaultAccountId)}`, {
        method: 'DELETE',
      }).catch(() => {});
    }

    const now = Date.now();
    setWorkspace((prev) => {
      const filtered = prev.accounts
        .filter((a) => a.id !== accountId)
        .map((a, idx) => ({ ...a, priority: idx + 1 }));
      if (filtered.length > 0 && !filtered.some((a) => a.status === 'active')) {
        const next = selectNextAccount(filtered, null, prev.policy, now);
        if (next) {
          return {
            ...prev,
            accounts: promoteActiveAccount(filtered, next.id, undefined, now),
          };
        }
      }
      return { ...prev, accounts: filtered };
    });

    if (cloudUser) {
      void deleteCloudAccount(cloudUser.uid, accountId);
    }
  };

  const handleUpdatePolicy = (next: FailoverPolicy) => {
    setWorkspace((prev) => ({ ...prev, policy: next }));
  };

  const handleClearHandoffs = () => {
    setWorkspace((prev) => ({ ...prev, handoffs: [] }));
  };

  const handleStopStreaming = () => {
    abortRef.current?.abort();
  };

  const executeStreamTurn = async ({
    sessionId,
    sessionTitle,
    chosenAccount,
    standbysForTurn,
    historyForApi,
    nextSequence,
    continuationPrefix,
    priorHandoffFromLabel,
    shouldTriggerMidStream,
  }: {
    sessionId: string;
    sessionTitle: string;
    chosenAccount: ClaudeAccount;
    standbysForTurn: ClaudeAccount[];
    historyForApi: Array<{ role: 'user' | 'assistant'; content: string }>;
    nextSequence: number;
    continuationPrefix?: string;
    priorHandoffFromLabel?: string;
    shouldTriggerMidStream: boolean;
  }) => {
    const controller = new AbortController();
    abortRef.current = controller;

    setIsStreaming(true);
    setStreamingText(continuationPrefix ?? '');
    setStreamingAccountLabel(chosenAccount.label);
    setStreamingHandoffBanner(null);

    let fullReply = continuationPrefix ?? '';
    let finalAccountId = chosenAccount.id;
    let finalAccountLabel = chosenAccount.label;
    let midStreamFromLabel: string | undefined = priorHandoffFromLabel;
    let midStreamEvent: HandoffEvent | null = null;
    let pausedForConfirmation = false;

    try {
      const response = await fetch('/api/chat/stream', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          messages: historyForApi,
          activeAccount: {
            id: chosenAccount.id,
            label: chosenAccount.label,
            email: chosenAccount.email,
            planTier: chosenAccount.planTier,
            modelPreference: chosenAccount.modelPreference,
            authSource: chosenAccount.authSource,
            vaultAccountId: chosenAccount.vaultAccountId,
            messagesRemaining: Math.max(0, chosenAccount.messageQuota - chosenAccount.messagesUsed),
          },
          fallbackAccounts: standbysForTurn.map((acc) => ({
            id: acc.id,
            label: acc.label,
            email: acc.email,
            planTier: acc.planTier,
            modelPreference: acc.modelPreference,
            authSource: acc.authSource,
            vaultAccountId: acc.vaultAccountId,
            messagesRemaining: Math.max(0, acc.messageQuota - acc.messagesUsed),
          })),
          simulateMidStreamFailover: shouldTriggerMidStream,
          confirmBeforeSwitch: workspace.policy.confirmBeforeSwitch,
          continuationPrefix,
          engineMode,
        }),
      });

      if (!response.ok || !response.body) {
        throw new Error(`Server returned HTTP ${response.status}`);
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        const frames = buffer.split('\n\n');
        buffer = frames.pop() ?? '';

        for (const frame of frames) {
          const lines = frame.split('\n');
          let eventType = 'message';
          let dataLine = '';
          for (const line of lines) {
            if (line.startsWith('event: ')) eventType = line.slice(7).trim();
            if (line.startsWith('data: ')) dataLine = line.slice(6).trim();
          }
          if (!dataLine) continue;

          const payload = JSON.parse(dataLine) as {
            text?: string;
            accountId?: string;
            accountLabel?: string;
            fromAccountId?: string;
            fromAccountLabel?: string;
            toAccountId?: string;
            toAccountLabel?: string;
            trigger?: HandoffTrigger;
            preservedTokens?: number;
            switchLatencyMs?: number;
            reason?: 'rate_limit' | 'overloaded' | 'quota';
            httpStatus?: number;
            retryAfterSec?: number;
            suggestedAccountId?: string | null;
            suggestedAccountLabel?: string | null;
            partialContent?: string;
            requiresRealAuth?: boolean;
            message?: string;
          };

          if (eventType === 'delta' && payload.text) {
            fullReply += payload.text;
            setStreamingText(fullReply);
            if (payload.accountLabel) {
              setStreamingAccountLabel(payload.accountLabel);
            }
          } else if (eventType === 'rate_limit_pause') {
            pausedForConfirmation = true;
            const retrySec = payload.retryAfterSec ?? 60;
            const cooldownUntil = Date.now() + retrySec * 1000;
            const partialText =
              typeof payload.partialContent === 'string' && payload.partialContent.length > 0
                ? payload.partialContent
                : fullReply;

            setWorkspace((prev) => ({
              ...prev,
              accounts: prev.accounts.map((acc) =>
                acc.id === chosenAccount.id
                  ? {
                      ...acc,
                      status: 'exhausted',
                      cooldownResetAt: cooldownUntil,
                      updatedAt: new Date().toISOString(),
                    }
                  : acc,
              ),
            }));

            setPendingHandoff({
              sessionId,
              sessionTitle,
              fromAccountId: chosenAccount.id,
              fromAccountLabel: payload.fromAccountLabel ?? chosenAccount.label,
              reason: payload.reason ?? 'rate_limit',
              httpStatus: payload.httpStatus ?? 429,
              retryAfterSec: retrySec,
              suggestedAccountId: payload.suggestedAccountId ?? null,
              suggestedAccountLabel: payload.suggestedAccountLabel ?? null,
              partialContent: partialText,
              preservedTokens:
                payload.preservedTokens ??
                historyForApi.reduce((s, m) => s + estimateTokens(m.content), 0) +
                  estimateTokens(partialText),
              historyForApi,
              nextSequence,
            });
          } else if (eventType === 'handoff' && payload.toAccountId && payload.toAccountLabel) {
            const fromLabel = payload.fromAccountLabel ?? chosenAccount.label;
            const toLabel = payload.toAccountLabel;
            midStreamFromLabel = fromLabel;
            finalAccountId = payload.toAccountId;
            finalAccountLabel = toLabel;

            setStreamingAccountLabel(toLabel);
            setStreamingHandoffBanner(
              `${fromLabel} reached limit mid-response — continuing seamlessly on ${toLabel}…`,
            );

            midStreamEvent = {
              id: makeId('evt'),
              sessionId,
              sessionTitle,
              fromAccountLabel: fromLabel,
              toAccountLabel: toLabel,
              trigger: payload.trigger ?? 'rate_limit',
              preservedTokens: payload.preservedTokens ?? estimateTokens(fullReply),
              switchLatencyMs: payload.switchLatencyMs ?? 120,
              createdAt: new Date().toISOString(),
            };

            const switchNow = Date.now();
            setWorkspace((prev) => ({
              ...prev,
              accounts: promoteActiveAccount(
                prev.accounts,
                payload.toAccountId!,
                chosenAccount.id,
                switchNow,
              ),
            }));
          } else if (eventType === 'error') {
            setChatErrorNeedsAuth(Boolean(payload.requiresRealAuth));
            throw new Error(payload.message ?? 'Streaming error occurred.');
          }
        }
      }
    } catch (err) {
      if ((err as Error).name !== 'AbortError') {
        setChatError(err instanceof Error ? err.message : 'Unable to complete response.');
      }
    } finally {
      abortRef.current = null;
      setIsStreaming(false);
      setStreamingHandoffBanner(null);
    }

    if (!pausedForConfirmation && fullReply.trim().length > 0) {
      const doneTime = Date.now();
      const doneIso = new Date(doneTime).toISOString();
      const replyTokens = estimateTokens(fullReply);

      const assistantMsg: ChatMessage = {
        id: makeId('msg'),
        sessionId,
        role: 'assistant',
        content: fullReply,
        accountId: finalAccountId,
        accountLabel: finalAccountLabel,
        handoffFromLabel: midStreamFromLabel,
        tokenCount: replyTokens,
        sequence: nextSequence,
        createdAt: doneIso,
      };

      if (simulateMidStream && (midStreamEvent || priorHandoffFromLabel)) {
        setSimulateMidStream(false);
      }

      if (cloudUser) {
        void createCloudMessage(cloudUser.uid, assistantMsg);
        if (midStreamEvent) {
          void createCloudHandoff(cloudUser.uid, midStreamEvent);
        }
      }

      setWorkspace((prev) => {
        const updatedAccounts = prev.accounts.map((acc) => {
          if (acc.id === finalAccountId) {
            return applyUsageToAccount(acc, 1, replyTokens, doneTime);
          }
          return acc;
        });

        let finalAccounts = updatedAccounts;
        const usedAcc = updatedAccounts.find((a) => a.id === finalAccountId);
        if (usedAcc && usedAcc.status === 'exhausted' && prev.policy.autoSwitchOnExhaustion) {
          const nextReady = selectNextAccount(updatedAccounts, usedAcc.id, prev.policy, doneTime);
          if (nextReady) {
            finalAccounts = promoteActiveAccount(updatedAccounts, nextReady.id, usedAcc.id, doneTime);
          }
        }

        const updatedSessionObj = prev.sessions.find((s) => s.id === sessionId);
        if (cloudUser && updatedSessionObj) {
          void upsertCloudSession(
            cloudUser.uid,
            {
              ...updatedSessionObj,
              activeAccountId: finalAccountId,
              handoffCount: updatedSessionObj.handoffCount + (midStreamEvent ? 1 : 0),
              messageCount: updatedSessionObj.messageCount + 1,
              updatedAt: doneIso,
            },
            false,
          );
          for (const a of finalAccounts) {
            void upsertCloudAccount(cloudUser.uid, a, false);
          }
        }

        return {
          ...prev,
          accounts: finalAccounts,
          handoffs: midStreamEvent ? [midStreamEvent, ...prev.handoffs] : prev.handoffs,
          messagesBySession: {
            ...prev.messagesBySession,
            [sessionId]: [...(prev.messagesBySession[sessionId] ?? []), assistantMsg],
          },
          sessions: prev.sessions.map((s) =>
            s.id === sessionId
              ? {
                  ...s,
                  activeAccountId: finalAccountId,
                  handoffCount: s.handoffCount + (midStreamEvent ? 1 : 0),
                  messageCount: s.messageCount + 1,
                  updatedAt: doneIso,
                }
              : s,
          ),
        };
      });
    }

    setStreamingText('');
  };

  const handleSendMessage = async (prompt: string) => {
    setChatError(null);
    setChatErrorNeedsAuth(false);
    setPendingHandoff(null);

    const now = Date.now();
    const nowIso = new Date(now).toISOString();

    let targetSession = activeSession;
    if (!targetSession) {
      const firstAcc = activeAccount ?? workspace.accounts[0];
      targetSession = {
        id: makeId('sess'),
        title: prompt.slice(0, 48) || 'New Session',
        activeAccountId: firstAcc?.id ?? 'unassigned',
        handoffCount: 0,
        messageCount: 0,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      setWorkspace((prev) => ({
        ...prev,
        sessions: [targetSession!, ...prev.sessions],
        messagesBySession: { ...prev.messagesBySession, [targetSession!.id]: [] },
        activeSessionId: targetSession!.id,
      }));
      if (cloudUser) {
        void upsertCloudSession(cloudUser.uid, targetSession, true);
      }
    }

    const sessionId = targetSession.id;
    const existingMsgs = workspace.messagesBySession[sessionId] ?? [];
    const isDefaultTitle =
      targetSession.title.startsWith('Session ') && existingMsgs.length === 0;
    const updatedSessionTitle = isDefaultTitle ? prompt.slice(0, 54) : targetSession.title;

    const resolution = resolveAccountForTurn(
      workspace.accounts,
      activeAccount?.id ?? null,
      workspace.policy,
      now,
    );

    const chosenAccount = resolution.selectedAccount;
    if (!chosenAccount) {
      setChatError(
        'All connected accounts are rate-limited or paused. Reset cooldowns or connect another Claude account.',
      );
      setChatErrorNeedsAuth(false);
      return;
    }

    let nextSeq = existingMsgs.length + 1;
    const preSwitchMessages: ChatMessage[] = [];
    let preSwitchHandoff: HandoffEvent | null = null;
    let workingAccounts = workspace.accounts;

    if (resolution.switchedFrom && resolution.switchedFrom.id !== chosenAccount.id) {
      workingAccounts = promoteActiveAccount(
        workingAccounts,
        chosenAccount.id,
        resolution.switchedFrom.id,
        now,
      );
      const preserved = existingMsgs.reduce((s, m) => s + m.tokenCount, 0);
      const { evt, dividerMsg } = recordHandoff(
        sessionId,
        updatedSessionTitle,
        resolution.switchedFrom,
        chosenAccount,
        resolution.trigger ?? 'turn_quota',
        preserved,
        88,
        nextSeq,
      );
      preSwitchMessages.push(dividerMsg);
      preSwitchHandoff = evt;
      nextSeq += 1;
    }

    const userMsg: ChatMessage = {
      id: makeId('msg'),
      sessionId,
      role: 'user',
      content: prompt,
      accountId: chosenAccount.id,
      accountLabel: chosenAccount.label,
      tokenCount: estimateTokens(prompt),
      sequence: nextSeq,
      createdAt: nowIso,
    };

    if (cloudUser) {
      void createCloudMessage(cloudUser.uid, userMsg);
    }

    setWorkspace((prev) => ({
      ...prev,
      accounts: workingAccounts,
      handoffs: preSwitchHandoff ? [preSwitchHandoff, ...prev.handoffs] : prev.handoffs,
      messagesBySession: {
        ...prev.messagesBySession,
        [sessionId]: [...(prev.messagesBySession[sessionId] ?? []), ...preSwitchMessages, userMsg],
      },
      sessions: prev.sessions.map((s) =>
        s.id === sessionId
          ? {
              ...s,
              title: updatedSessionTitle,
              activeAccountId: chosenAccount.id,
              handoffCount: s.handoffCount + (preSwitchHandoff ? 1 : 0),
              messageCount: s.messageCount + preSwitchMessages.length + 1,
              updatedAt: nowIso,
            }
          : s,
      ),
    }));

    const sortedStandbys = [...workingAccounts]
      .filter((a) => a.id !== chosenAccount.id && a.status === 'standby' && a.messagesUsed < a.messageQuota)
      .sort((a, b) => a.priority - b.priority);

    const remainingMsgsOnChosen = Math.max(0, chosenAccount.messageQuota - chosenAccount.messagesUsed);
    const shouldTriggerMidStream =
      workspace.policy.midStreamCheckpoint &&
      sortedStandbys.length > 0 &&
      (simulateMidStream || remainingMsgsOnChosen <= 1);

    const historyForApi = [...existingMsgs, userMsg]
      .filter((m) => m.role === 'user' || m.role === 'assistant')
      .map((m) => ({ role: m.role as 'user' | 'assistant', content: m.content }));

    await executeStreamTurn({
      sessionId,
      sessionTitle: updatedSessionTitle,
      chosenAccount,
      standbysForTurn: sortedStandbys,
      historyForApi,
      nextSequence: nextSeq + 1,
      shouldTriggerMidStream,
    });
  };

  const handleConfirmSwitchAndContinue = async (targetAccountId: string) => {
    if (!pendingHandoff) return;
    const targetAcc = workspace.accounts.find((a) => a.id === targetAccountId);
    const fromAcc = workspace.accounts.find((a) => a.id === pendingHandoff.fromAccountId);
    if (!targetAcc || !fromAcc) return;

    const snapshot = pendingHandoff;
    setPendingHandoff(null);
    setChatError(null);
    setChatErrorNeedsAuth(false);

    const switchNow = Date.now();
    const { evt, dividerMsg } = recordHandoff(
      snapshot.sessionId,
      snapshot.sessionTitle,
      fromAcc,
      targetAcc,
      'rate_limit',
      snapshot.preservedTokens,
      115,
      snapshot.nextSequence,
    );

    setWorkspace((prev) => ({
      ...prev,
      accounts: promoteActiveAccount(prev.accounts, targetAcc.id, fromAcc.id, switchNow),
      handoffs: [evt, ...prev.handoffs],
      messagesBySession: {
        ...prev.messagesBySession,
        [snapshot.sessionId]: [...(prev.messagesBySession[snapshot.sessionId] ?? []), dividerMsg],
      },
      sessions: prev.sessions.map((s) =>
        s.id === snapshot.sessionId
          ? {
              ...s,
              activeAccountId: targetAcc.id,
              handoffCount: s.handoffCount + 1,
              messageCount: s.messageCount + 1,
              updatedAt: new Date(switchNow).toISOString(),
            }
          : s,
      ),
    }));

    const remainingStandbys = workspace.accounts
      .filter(
        (a) =>
          a.id !== targetAcc.id &&
          a.id !== fromAcc.id &&
          (a.status === 'standby' || a.status === 'active') &&
          a.messagesUsed < a.messageQuota,
      )
      .sort((a, b) => a.priority - b.priority);

    await executeStreamTurn({
      sessionId: snapshot.sessionId,
      sessionTitle: snapshot.sessionTitle,
      chosenAccount: { ...targetAcc, status: 'active' },
      standbysForTurn: remainingStandbys,
      historyForApi: snapshot.historyForApi,
      nextSequence: snapshot.nextSequence + 1,
      continuationPrefix: snapshot.partialContent,
      priorHandoffFromLabel: fromAcc.label,
      shouldTriggerMidStream: false,
    });
  };

  const handleDismissPendingHandoff = () => {
    if (!pendingHandoff) return;
    const snapshot = pendingHandoff;
    setPendingHandoff(null);

    if (snapshot.partialContent.trim().length > 0) {
      const doneIso = new Date().toISOString();
      const partialTokens = estimateTokens(snapshot.partialContent);
      const partialMsg: ChatMessage = {
        id: makeId('msg'),
        sessionId: snapshot.sessionId,
        role: 'assistant',
        content: snapshot.partialContent,
        accountId: snapshot.fromAccountId,
        accountLabel: snapshot.fromAccountLabel,
        tokenCount: partialTokens,
        sequence: snapshot.nextSequence,
        createdAt: doneIso,
      };

      if (cloudUser) {
        void createCloudMessage(cloudUser.uid, partialMsg);
      }

      setWorkspace((prev) => ({
        ...prev,
        messagesBySession: {
          ...prev.messagesBySession,
          [snapshot.sessionId]: [
            ...(prev.messagesBySession[snapshot.sessionId] ?? []),
            partialMsg,
          ],
        },
        sessions: prev.sessions.map((s) =>
          s.id === snapshot.sessionId
            ? {
                ...s,
                messageCount: s.messageCount + 1,
                updatedAt: doneIso,
              }
            : s,
        ),
      }));
    }
  };

  return (
    <div className="h-screen flex flex-col bg-slate-50 text-slate-900 overflow-hidden">
      <TopBar
        activeTab={activeTab}
        onSelectTab={setActiveTab}
        onOpenConnectModal={() => setConnectModalOpen(true)}
        onToggleSidebar={() => setSidebarOpen((prev) => !prev)}
        accountCount={workspace.accounts.length}
        handoffCount={workspace.handoffs.length}
      />

      <div className="flex-1 flex min-h-0 overflow-hidden">
        <Sidebar
          isOpen={sidebarOpen}
          onClose={() => setSidebarOpen(false)}
          accounts={workspace.accounts}
          sessions={workspace.sessions}
          activeSessionId={workspace.activeSessionId}
          onSelectSession={(id) => {
            setWorkspace((prev) => ({ ...prev, activeSessionId: id }));
            setActiveTab('chat');
            setChatError(null);
            setChatErrorNeedsAuth(false);
            setPendingHandoff(null);
          }}
          onCreateSession={handleCreateSession}
          onDeleteSession={handleDeleteSession}
          onSwitchAccountNow={handleSwitchAccountNow}
          onOpenManageAccounts={() => setActiveTab('accounts')}
          cloudUser={cloudUser}
          cloudSyncing={cloudSyncing}
          onSignInGoogle={handleSignInGoogle}
          onSignOutGoogle={handleSignOutGoogle}
        />

        <main className="flex-1 flex flex-col min-w-0 overflow-hidden">
          {activeTab === 'chat' && (
            <ChatWorkspace
              session={activeSession}
              messages={currentMessages}
              accountCount={workspace.accounts.length}
              activeAccount={activeAccount}
              standbyAccounts={standbyAccounts}
              isStreaming={isStreaming}
              streamingText={streamingText}
              streamingAccountLabel={streamingAccountLabel}
              streamingHandoffBanner={streamingHandoffBanner}
              pendingHandoff={pendingHandoff}
              chatError={chatError}
              chatErrorNeedsAuth={chatErrorNeedsAuth}
              simulateMidStream={simulateMidStream}
              onToggleSimulateMidStream={() => setSimulateMidStream((prev) => !prev)}
              engineMode={engineMode}
              onToggleEngineMode={() => {
                setEngineMode((prev) => (prev === 'claude' ? 'simulator' : 'claude'));
                setChatError(null);
                setChatErrorNeedsAuth(false);
              }}
              onRetryWithSimulator={() => {
                setEngineMode('simulator');
                setChatError(null);
                setChatErrorNeedsAuth(false);
              }}
              onSendMessage={handleSendMessage}
              onStopStreaming={handleStopStreaming}
              onConfirmSwitchAndContinue={handleConfirmSwitchAndContinue}
              onDismissPendingHandoff={handleDismissPendingHandoff}
              onOpenConnectModal={() => setConnectModalOpen(true)}
              onRefillAllAccounts={handleRefillAllAccounts}
              isSignedIn={Boolean(cloudUser)}
              onSignInGoogle={handleSignInGoogle}
            />
          )}

          {activeTab === 'accounts' && (
            <AccountPoolView
              accounts={workspace.accounts}
              policy={workspace.policy}
              onUpdatePolicy={handleUpdatePolicy}
              onOpenConnectModal={() => setConnectModalOpen(true)}
              onSetActive={handleSwitchAccountNow}
              onTogglePause={handleTogglePause}
              onResetQuota={handleResetQuota}
              onExhaustNow={handleExhaustAccountNow}
              onMovePriority={handleMovePriority}
              onRemoveAccount={handleRemoveAccount}
              onVerifyAccount={handleVerifyAccount}
            />
          )}

          {activeTab === 'handoffs' && (
            <HandoffLogView
              handoffs={workspace.handoffs}
              onClearLog={handleClearHandoffs}
            />
          )}
        </main>
      </div>

      <ConnectAccountModal
        isOpen={connectModalOpen}
        onClose={() => setConnectModalOpen(false)}
        onAddAccount={handleAddAccount}
        existingEmails={workspace.accounts.map((a) => a.email)}
      />
    </div>
  );
}

export default function App() {
  return (
    <ErrorBoundary>
      <RelayAppContent />
    </ErrorBoundary>
  );
}
