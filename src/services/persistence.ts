import {
  collection,
  deleteDoc,
  doc,
  getDocs,
  limit,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../firebase';
import type {
  ChatMessage,
  ChatSession,
  ClaudeAccount,
  FailoverPolicy,
  HandoffEvent,
} from '../types/relay';
import { DEFAULT_FAILOVER_POLICY } from '../utils/rotation';

const STORAGE_KEY = 'relay_workspace_v2';

export interface WorkspaceState {
  accounts: ClaudeAccount[];
  sessions: ChatSession[];
  messagesBySession: Record<string, ChatMessage[]>;
  handoffs: HandoffEvent[];
  policy: FailoverPolicy;
  activeSessionId: string;
}

export function loadLocalWorkspace(): WorkspaceState {
  try {
    // Clean up legacy v1 seed key if present
    localStorage.removeItem('relay_workspace_v1');
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<WorkspaceState>;
      if (Array.isArray(parsed.accounts) && Array.isArray(parsed.sessions)) {
        const sanitizedAccounts = parsed.accounts.filter(
          (acc) => acc && acc.authSource !== 'server_secret',
        );
        return {
          accounts: sanitizedAccounts,
          sessions: parsed.sessions,
          messagesBySession: parsed.messagesBySession ?? {},
          handoffs: Array.isArray(parsed.handoffs) ? parsed.handoffs : [],
          policy: {
            ...DEFAULT_FAILOVER_POLICY,
            ...(parsed.policy ?? {}),
            autoSwitchOnExhaustion: false,
            confirmBeforeSwitch: true,
          },
          activeSessionId: parsed.activeSessionId || parsed.sessions[0]?.id || '',
        };
      }
    }
  } catch {
    // Fallback to clean empty workspace
  }

  return {
    accounts: [],
    sessions: [],
    messagesBySession: {},
    handoffs: [],
    policy: DEFAULT_FAILOVER_POLICY,
    activeSessionId: '',
  };
}

export function saveLocalWorkspace(state: WorkspaceState): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage quota issues
  }
}

export async function fetchCloudWorkspace(uid: string): Promise<Partial<WorkspaceState> | null> {
  const accountsPath = `users/${uid}/claudeAccounts`;
  const sessionsPath = `users/${uid}/chatSessions`;
  const handoffsPath = `users/${uid}/handoffEvents`;

  try {
    const [accSnap, sessSnap, evtSnap] = await Promise.all([
      getDocs(query(collection(db, accountsPath), orderBy('priority', 'asc'), limit(50))),
      getDocs(query(collection(db, sessionsPath), orderBy('updatedAt', 'desc'), limit(50))),
      getDocs(query(collection(db, handoffsPath), orderBy('createdAt', 'desc'), limit(100))),
    ]);

    if (accSnap.empty && sessSnap.empty && evtSnap.empty) {
      return null;
    }

    const accounts: ClaudeAccount[] = accSnap.docs.map((d) => {
      const data = d.data();
      return {
        id: String(data.id),
        label: String(data.label),
        email: String(data.email),
        planTier: data.planTier,
        modelPreference: String(data.modelPreference),
        authSource:
          data.authSource === 'oauth' || data.authSource === 'server_secret' || data.authSource === 'simulator'
            ? data.authSource
            : undefined,
        vaultAccountId: typeof data.vaultAccountId === 'string' ? data.vaultAccountId : undefined,
        organizationName: typeof data.organizationName === 'string' ? data.organizationName : undefined,
        verifiedAt: typeof data.verifiedAt === 'string' ? data.verifiedAt : undefined,
        status: data.status,
        priority: Number(data.priority),
        messageQuota: Number(data.messageQuota),
        messagesUsed: Number(data.messagesUsed),
        tokenQuota: Number(data.tokenQuota),
        tokensUsed: Number(data.tokensUsed),
        cooldownResetAt: typeof data.cooldownResetAt === 'number' ? data.cooldownResetAt : undefined,
        createdAt: data.createdAt?.toDate?.()?.toISOString?.() ?? new Date().toISOString(),
        updatedAt: data.updatedAt?.toDate?.()?.toISOString?.() ?? new Date().toISOString(),
      };
    });

    const sessions: ChatSession[] = sessSnap.docs.map((d) => {
      const data = d.data();
      return {
        id: String(data.id),
        title: String(data.title),
        activeAccountId: String(data.activeAccountId),
        handoffCount: Number(data.handoffCount),
        messageCount: Number(data.messageCount),
        createdAt: data.createdAt?.toDate?.()?.toISOString?.() ?? new Date().toISOString(),
        updatedAt: data.updatedAt?.toDate?.()?.toISOString?.() ?? new Date().toISOString(),
      };
    });

    const messagesBySession: Record<string, ChatMessage[]> = {};
    for (const session of sessions) {
      const msgPath = `users/${uid}/chatSessions/${session.id}/messages`;
      try {
        const msgSnap = await getDocs(
          query(collection(db, msgPath), orderBy('sequence', 'asc'), limit(100)),
        );
        messagesBySession[session.id] = msgSnap.docs.map((m) => {
          const data = m.data();
          return {
            id: String(data.id),
            sessionId: String(data.sessionId),
            role: data.role,
            content: String(data.content),
            accountId: String(data.accountId),
            accountLabel: String(data.accountLabel),
            handoffFromLabel:
              typeof data.handoffFromLabel === 'string' ? data.handoffFromLabel : undefined,
            tokenCount: Number(data.tokenCount),
            sequence: Number(data.sequence),
            createdAt: data.createdAt?.toDate?.()?.toISOString?.() ?? new Date().toISOString(),
          };
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.LIST, msgPath);
      }
    }

    const handoffs: HandoffEvent[] = evtSnap.docs.map((d) => {
      const data = d.data();
      return {
        id: String(data.id),
        sessionId: String(data.sessionId),
        sessionTitle: String(data.sessionTitle),
        fromAccountLabel: String(data.fromAccountLabel),
        toAccountLabel: String(data.toAccountLabel),
        trigger: data.trigger,
        preservedTokens: Number(data.preservedTokens),
        switchLatencyMs: Number(data.switchLatencyMs),
        createdAt: data.createdAt?.toDate?.()?.toISOString?.() ?? new Date().toISOString(),
      };
    });

    return {
      accounts,
      sessions,
      messagesBySession,
      handoffs,
      activeSessionId: sessions[0]?.id ?? '',
    };
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, accountsPath);
  }
}

export async function upsertCloudAccount(
  uid: string,
  account: ClaudeAccount,
  isNew: boolean,
): Promise<void> {
  const path = `users/${uid}/claudeAccounts/${account.id}`;
  try {
    if (isNew) {
      const payload: Record<string, unknown> = {
        id: account.id,
        ownerId: uid,
        label: account.label.slice(0, 80),
        email: account.email.slice(0, 160),
        planTier: account.planTier,
        modelPreference: account.modelPreference.slice(0, 80),
        status: account.status,
        priority: Math.max(1, Math.min(100, Math.round(account.priority))),
        messageQuota: Math.max(1, Math.min(10000, Math.round(account.messageQuota))),
        messagesUsed: Math.max(0, Math.min(10000, Math.round(account.messagesUsed))),
        tokenQuota: Math.max(100, Math.min(10000000, Math.round(account.tokenQuota))),
        tokensUsed: Math.max(0, Math.min(10000000, Math.round(account.tokensUsed))),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      if (account.authSource) {
        payload.authSource = account.authSource;
      }
      if (account.vaultAccountId) {
        payload.vaultAccountId = account.vaultAccountId.slice(0, 128);
      }
      if (account.organizationName) {
        payload.organizationName = account.organizationName.slice(0, 120);
      }
      if (account.verifiedAt) {
        payload.verifiedAt = account.verifiedAt.slice(0, 64);
      }
      if (typeof account.cooldownResetAt === 'number') {
        payload.cooldownResetAt = Math.round(account.cooldownResetAt);
      }
      await setDoc(doc(db, path), payload);
    } else {
      const updatePayload: Record<string, unknown> = {
        status: account.status,
        messagesUsed: Math.max(0, Math.min(10000, Math.round(account.messagesUsed))),
        tokensUsed: Math.max(0, Math.min(10000000, Math.round(account.tokensUsed))),
        cooldownResetAt: typeof account.cooldownResetAt === 'number' ? Math.round(account.cooldownResetAt) : 0,
        updatedAt: serverTimestamp(),
      };
      if (account.verifiedAt) {
        updatePayload.verifiedAt = account.verifiedAt.slice(0, 64);
      }
      await updateDoc(doc(db, path), updatePayload);
    }
  } catch (err) {
    handleFirestoreError(err, isNew ? OperationType.CREATE : OperationType.UPDATE, path);
  }
}

export async function updateCloudAccountPriority(
  uid: string,
  account: ClaudeAccount,
): Promise<void> {
  const path = `users/${uid}/claudeAccounts/${account.id}`;
  try {
    await updateDoc(doc(db, path), {
      status: account.status,
      priority: Math.max(1, Math.min(100, Math.round(account.priority))),
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function deleteCloudAccount(uid: string, accountId: string): Promise<void> {
  const path = `users/${uid}/claudeAccounts/${accountId}`;
  try {
    await deleteDoc(doc(db, path));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

export async function upsertCloudSession(
  uid: string,
  session: ChatSession,
  isNew: boolean,
): Promise<void> {
  const path = `users/${uid}/chatSessions/${session.id}`;
  try {
    if (isNew) {
      await setDoc(doc(db, path), {
        id: session.id,
        ownerId: uid,
        title: session.title.slice(0, 160),
        activeAccountId: session.activeAccountId.slice(0, 128),
        handoffCount: Math.max(0, Math.round(session.handoffCount)),
        messageCount: Math.max(0, Math.round(session.messageCount)),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(doc(db, path), {
        title: session.title.slice(0, 160),
        activeAccountId: session.activeAccountId.slice(0, 128),
        handoffCount: Math.max(0, Math.round(session.handoffCount)),
        messageCount: Math.max(0, Math.round(session.messageCount)),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, isNew ? OperationType.CREATE : OperationType.UPDATE, path);
  }
}

export async function deleteCloudSession(uid: string, sessionId: string): Promise<void> {
  const path = `users/${uid}/chatSessions/${sessionId}`;
  try {
    await deleteDoc(doc(db, path));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

export async function createCloudMessage(uid: string, msg: ChatMessage): Promise<void> {
  const path = `users/${uid}/chatSessions/${msg.sessionId}/messages/${msg.id}`;
  try {
    const payload: Record<string, unknown> = {
      id: msg.id,
      ownerId: uid,
      sessionId: msg.sessionId,
      role: msg.role,
      content: msg.content.slice(0, 32000) || ' ',
      accountId: msg.accountId.slice(0, 128),
      accountLabel: msg.accountLabel.slice(0, 80),
      tokenCount: Math.max(0, Math.round(msg.tokenCount)),
      sequence: Math.max(0, Math.round(msg.sequence)),
      createdAt: serverTimestamp(),
    };
    if (msg.handoffFromLabel) {
      payload.handoffFromLabel = msg.handoffFromLabel.slice(0, 80);
    }
    await setDoc(doc(db, path), payload);
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, path);
  }
}

export async function createCloudHandoff(uid: string, evt: HandoffEvent): Promise<void> {
  const path = `users/${uid}/handoffEvents/${evt.id}`;
  try {
    await setDoc(doc(db, path), {
      id: evt.id,
      ownerId: uid,
      sessionId: evt.sessionId.slice(0, 128),
      sessionTitle: evt.sessionTitle.slice(0, 160),
      fromAccountLabel: evt.fromAccountLabel.slice(0, 80),
      toAccountLabel: evt.toAccountLabel.slice(0, 80),
      trigger: evt.trigger,
      preservedTokens: Math.max(0, Math.round(evt.preservedTokens)),
      switchLatencyMs: Math.max(0, Math.min(60000, Math.round(evt.switchLatencyMs))),
      createdAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, path);
  }
}
