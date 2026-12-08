import { Menu, Plus } from 'lucide-react';

export type WorkspaceTab = 'chat' | 'accounts' | 'handoffs';

interface TopBarProps {
  activeTab: WorkspaceTab;
  onSelectTab: (tab: WorkspaceTab) => void;
  onOpenConnectModal: () => void;
  onToggleSidebar: () => void;
  accountCount: number;
  handoffCount: number;
}

export function TopBar({
  activeTab,
  onSelectTab,
  onOpenConnectModal,
  onToggleSidebar,
  accountCount,
  handoffCount,
}: TopBarProps) {
  const navItems: Array<{ id: WorkspaceTab; label: string; shortLabel: string }> = [
    { id: 'chat', label: 'Chat Workspace', shortLabel: 'Chat' },
    { id: 'accounts', label: `Account Pool (${accountCount})`, shortLabel: `Pool (${accountCount})` },
    { id: 'handoffs', label: `Handoff Log (${handoffCount})`, shortLabel: `Logs (${handoffCount})` },
  ];

  return (
    <header className="h-14 shrink-0 bg-white border-b border-slate-200 px-3 sm:px-4 lg:px-6 flex items-center justify-between gap-2 sm:gap-4 lg:gap-8">
      <div className="flex items-center gap-2 sm:gap-3 shrink-0">
        <button
          type="button"
          onClick={onToggleSidebar}
          aria-label="Toggle workspace sidebar"
          className="lg:hidden inline-flex items-center justify-center w-10 h-10 rounded-lg text-slate-600 hover:text-slate-900 hover:bg-slate-100 transition-colors focus-visible:outline-2 focus-visible:outline-blue-600"
        >
          <Menu className="w-5 h-5" aria-hidden="true" />
        </button>
        <a
          href="#workspace"
          onClick={(e) => {
            e.preventDefault();
            onSelectTab('chat');
          }}
          className="text-lg font-semibold tracking-tight text-slate-900 whitespace-nowrap shrink-0"
          style={{ fontFamily: 'var(--font-display)' }}
        >
          Relay
        </a>
      </div>

      <nav
        aria-label="Workspace sections"
        className="flex items-center gap-3 sm:gap-6"
      >
        {navItems.map((item) => {
          const isActive = activeTab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => onSelectTab(item.id)}
              aria-current={isActive ? 'page' : undefined}
              className={`relative py-4 text-xs sm:text-sm font-medium whitespace-nowrap shrink-0 transition-colors focus-visible:outline-2 focus-visible:outline-blue-600 ${
                isActive
                  ? 'text-slate-900'
                  : 'text-slate-500 hover:text-slate-900'
              }`}
            >
              <span className="hidden md:inline">{item.label}</span>
              <span className="md:hidden">{item.shortLabel}</span>
              {isActive && (
                <span
                  aria-hidden="true"
                  className="absolute inset-x-0 bottom-0 h-0.5 bg-blue-600"
                />
              )}
            </button>
          );
        })}
      </nav>

      <div className="shrink-0">
        <button
          type="button"
          onClick={onOpenConnectModal}
          className="inline-flex items-center gap-2 px-3.5 py-2 min-h-[40px] text-sm font-medium bg-slate-900 text-white rounded-lg hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600"
        >
          <Plus className="w-4 h-4" aria-hidden="true" />
          <span className="hidden sm:inline">Connect Account</span>
          <span className="sm:hidden">Add</span>
        </button>
      </div>
    </header>
  );
}
