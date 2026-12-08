import {
  ArrowRightLeft,
  CheckCircle2,
  Cloud,
  CloudOff,
  MessageSquarePlus,
  PauseCircle,
  Trash2,
  X,
  AlertCircle,
} from 'lucide-react';
import type { User } from 'firebase/auth';
import type { ChatSession, ClaudeAccount } from '../types/relay';
import { formatQuotaSummary } from '../utils/rotation';

interface SidebarProps {
  isOpen: boolean;
  onClose: () => void;
  accounts: ClaudeAccount[];
  sessions: ChatSession[];
  activeSessionId: string;
  onSelectSession: (sessionId: string) => void;
  onCreateSession: () => void;
  onDeleteSession: (sessionId: string) => void;
  onSwitchAccountNow: (accountId: string) => void;
  onOpenManageAccounts: () => void;
  cloudUser: User | null;
  cloudSyncing: boolean;
  onSignInGoogle: () => void;
  onSignOutGoogle: () => void;
}

export function Sidebar({
  isOpen,
  onClose,
  accounts,
  sessions,
  activeSessionId,
  onSelectSession,
  onCreateSession,
  onDeleteSession,
  onSwitchAccountNow,
  onOpenManageAccounts,
  cloudUser,
  cloudSyncing,
  onSignInGoogle,
  onSignOutGoogle,
}: SidebarProps) {
  const sortedAccounts = [...accounts].sort((a, b) => a.priority - b.priority);

  const renderStatusIcon = (status: ClaudeAccount['status']) => {
    switch (status) {
      case 'active':
        return <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" aria-hidden="true" />;
      case 'exhausted':
        return <AlertCircle className="w-3.5 h-3.5 text-red-600 shrink-0" aria-hidden="true" />;
      case 'paused':
        return <PauseCircle className="w-3.5 h-3.5 text-slate-400 shrink-0" aria-hidden="true" />;
      default:
        return <ArrowRightLeft className="w-3.5 h-3.5 text-blue-600 shrink-0" aria-hidden="true" />;
    }
  };

  const sidebarContent = (
    <div className="h-full flex flex-col bg-white border-r border-slate-200 w-[272px]">
      <div className="p-4 border-b border-slate-200 flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => {
            onCreateSession();
            onClose();
          }}
          className="flex-1 inline-flex items-center justify-center gap-2 px-3 py-2 min-h-[40px] text-sm font-medium bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition-colors whitespace-nowrap focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600"
        >
          <MessageSquarePlus className="w-4 h-4 shrink-0" aria-hidden="true" />
          <span>New Session</span>
        </button>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close sidebar"
          className="lg:hidden inline-flex items-center justify-center w-10 h-10 rounded-lg text-slate-500 hover:text-slate-900 hover:bg-slate-100"
        >
          <X className="w-4 h-4" aria-hidden="true" />
        </button>
      </div>

      <div className="flex-1 overflow-y-auto">
        <section className="p-4 border-b border-slate-200" aria-label="Account rotation order">
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-xs font-semibold text-slate-500 tracking-wide">
              Rotation Pool
            </h2>
            <button
              type="button"
              onClick={() => {
                onOpenManageAccounts();
                onClose();
              }}
              className="text-xs font-medium text-blue-600 hover:text-blue-700 hover:underline"
            >
              Manage
            </button>
          </div>

          {sortedAccounts.length === 0 ? (
            <p className="text-xs text-slate-500 py-1">
              No Claude accounts connected yet.
            </p>
          ) : (
            <ul className="space-y-1.5" data-testid="sidebar-account-list">
              {sortedAccounts.map((acc) => {
              const { msgsRemaining } = formatQuotaSummary(acc);
              const isActive = acc.status === 'active';
              const canSwitch = !isActive && acc.status !== 'exhausted' && acc.status !== 'paused';

              return (
                <li
                  key={acc.id}
                  className={`px-2.5 py-2 rounded-lg border transition-colors ${
                    isActive
                      ? 'bg-slate-50 border-slate-300'
                      : 'bg-white border-transparent hover:border-slate-200'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      {renderStatusIcon(acc.status)}
                      <span className="text-sm font-medium text-slate-900 truncate">
                        {acc.label}
                      </span>
                    </div>
                    {canSwitch ? (
                      <button
                        type="button"
                        onClick={() => onSwitchAccountNow(acc.id)}
                        aria-label={`Switch active account to ${acc.label}`}
                        className="text-xs font-medium text-blue-600 hover:text-blue-700 whitespace-nowrap shrink-0 px-1.5 py-0.5 rounded hover:bg-blue-50"
                      >
                        Use
                      </button>
                    ) : (
                      <span className="text-xs text-slate-500 whitespace-nowrap shrink-0 capitalize">
                        {acc.status}
                      </span>
                    )}
                  </div>
                  <div className="mt-1 flex items-center justify-between text-xs text-slate-500 pl-5">
                    <span className="truncate">
                      {acc.authSource === 'oauth'
                        ? 'OAuth'
                        : acc.authSource === 'server_secret'
                          ? 'Secret'
                          : 'Simulator'}{' '}
                      · {acc.planTier}
                    </span>
                    <span className="font-mono tabular-nums shrink-0">
                      {msgsRemaining}/{acc.messageQuota} left
                    </span>
                  </div>
                </li>
              );
            })}
            </ul>
          )}
        </section>

        <section className="p-4" aria-label="Chat sessions">
          <h2 className="text-xs font-semibold text-slate-500 tracking-wide mb-3">
            Sessions
          </h2>
          {sessions.length === 0 ? (
            <p className="text-xs text-slate-500 py-2">
              No saved sessions yet. Start a new session above.
            </p>
          ) : (
            <ul className="space-y-1" data-testid="sidebar-session-list">
              {sessions.map((sess) => {
                const isSelected = sess.id === activeSessionId;
                return (
                  <li key={sess.id} className="group flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => {
                        onSelectSession(sess.id);
                        onClose();
                      }}
                      aria-current={isSelected ? 'true' : undefined}
                      className={`flex-1 min-w-0 text-left px-2.5 py-2 rounded-lg transition-colors ${
                        isSelected
                          ? 'bg-slate-100 text-slate-900'
                          : 'text-slate-600 hover:bg-slate-50 hover:text-slate-900'
                      }`}
                    >
                      <div className="text-sm font-medium truncate">{sess.title}</div>
                      <div className="text-xs text-slate-500 font-mono tabular-nums mt-0.5">
                        {sess.messageCount} {sess.messageCount === 1 ? 'msg' : 'msgs'} ·{' '}
                        {sess.handoffCount} {sess.handoffCount === 1 ? 'switch' : 'switches'}
                      </div>
                    </button>
                    <button
                      type="button"
                      onClick={() => onDeleteSession(sess.id)}
                      aria-label={`Delete session "${sess.title}"`}
                      className="opacity-70 lg:opacity-0 lg:group-hover:opacity-100 focus:opacity-100 p-2 rounded-lg text-slate-400 hover:text-red-600 hover:bg-red-50 transition-colors shrink-0"
                    >
                      <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>

      <div className="p-4 border-t border-slate-200 bg-slate-50">
        {cloudUser ? (
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <Cloud className="w-4 h-4 text-emerald-600 shrink-0" aria-hidden="true" />
              <div className="min-w-0">
                <div className="text-xs font-medium text-slate-900 truncate">
                  {cloudUser.email}
                </div>
                <div className="text-xs text-slate-500">
                  {cloudSyncing ? 'Syncing…' : 'Cloud synced'}
                </div>
              </div>
            </div>
            <button
              type="button"
              onClick={onSignOutGoogle}
              className="text-xs font-medium text-slate-600 hover:text-slate-900 px-2 py-1 rounded hover:bg-slate-200 transition-colors whitespace-nowrap shrink-0"
            >
              Sign out
            </button>
          </div>
        ) : (
          <div className="space-y-2">
            <div className="flex items-center gap-2 text-xs text-slate-600">
              <CloudOff className="w-3.5 h-3.5 text-slate-400 shrink-0" aria-hidden="true" />
              <span>Saved locally on this device</span>
            </div>
            <button
              type="button"
              onClick={onSignInGoogle}
              className="w-full inline-flex items-center justify-center gap-2 px-3 py-2 min-h-[40px] text-xs font-medium bg-white border border-slate-300 text-slate-700 rounded-lg hover:bg-slate-100 transition-colors"
            >
              <Cloud className="w-3.5 h-3.5 text-blue-600" aria-hidden="true" />
              <span>Sync Pool with Google</span>
            </button>
          </div>
        )}
      </div>
    </div>
  );

  return (
    <>
      <aside className="hidden lg:block shrink-0 h-full">{sidebarContent}</aside>

      {isOpen && (
        <div className="lg:hidden fixed inset-0 z-40 flex">
          <div
            className="fixed inset-0 bg-slate-900/40"
            onClick={onClose}
            aria-hidden="true"
          />
          <aside className="relative z-50 h-full">{sidebarContent}</aside>
        </div>
      )}
    </>
  );
}
