import { useMemo, useState } from 'react';
import { ArrowRight, Search, Trash2 } from 'lucide-react';
import type { HandoffEvent, HandoffTrigger } from '../types/relay';

interface HandoffLogViewProps {
  handoffs: HandoffEvent[];
  onClearLog: () => void;
}

const TRIGGER_LABELS: Record<HandoffTrigger, string> = {
  mid_stream_quota: 'Mid-Stream Quota',
  turn_quota: 'Turn Quota',
  manual_switch: 'Manual Switch',
  rate_limit: 'Rate Limit',
};

export function HandoffLogView({ handoffs, onClearLog }: HandoffLogViewProps) {
  const [filter, setFilter] = useState<'all' | HandoffTrigger>('all');
  const [query, setQuery] = useState('');

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return handoffs.filter((item) => {
      if (filter !== 'all' && item.trigger !== filter) return false;
      if (!q) return true;
      return (
        item.sessionTitle.toLowerCase().includes(q) ||
        item.fromAccountLabel.toLowerCase().includes(q) ||
        item.toAccountLabel.toLowerCase().includes(q)
      );
    });
  }, [handoffs, filter, query]);

  return (
    <div className="flex-1 overflow-y-auto p-4 sm:p-6 lg:p-8 max-w-6xl w-full mx-auto space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
            Session Handoff Log
          </h1>
          <p className="text-sm text-slate-600 mt-1">
            Audit trail of every automatic and manual account switch across your active conversations.
          </p>
        </div>

        {handoffs.length > 0 && (
          <button
            type="button"
            onClick={onClearLog}
            className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[40px] text-xs font-medium text-slate-600 bg-white border border-slate-200 rounded-lg hover:text-red-600 hover:border-red-200 transition-colors self-start sm:self-auto"
          >
            <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Clear History</span>
          </button>
        )}
      </div>

      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div
          className="inline-flex items-center gap-1 p-1 bg-slate-100 rounded-lg self-start overflow-x-auto max-w-full"
          role="group"
          aria-label="Filter handoff triggers"
        >
          {(
            [
              { id: 'all', label: 'All' },
              { id: 'mid_stream_quota', label: 'Mid-Stream' },
              { id: 'turn_quota', label: 'Turn Quota' },
              { id: 'manual_switch', label: 'Manual' },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setFilter(tab.id)}
              className={`px-3 py-1.5 text-xs font-medium rounded-md whitespace-nowrap transition-colors ${
                filter === tab.id
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div className="relative w-full sm:w-64">
          <Search
            className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
            aria-hidden="true"
          />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label="Search handoff events"
            placeholder="Search session or account..."
            className="w-full pl-9 pr-3 py-2 text-sm bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
          />
        </div>
      </div>

      {filtered.length === 0 ? (
        <div className="bg-white border border-slate-200 rounded-xl p-10 text-center space-y-2">
          <h2 className="text-base font-semibold text-slate-900">
            No handoff events match
          </h2>
          <p className="text-sm text-slate-500 max-w-md mx-auto">
            {handoffs.length === 0
              ? 'Account switch events will appear here automatically whenever a session transitions between your connected Claude accounts.'
              : 'Try clearing the search query or switching the trigger filter.'}
          </p>
        </div>
      ) : (
        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse" data-testid="handoff-log-table">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                  <th className="py-3 px-4">Time</th>
                  <th className="py-3 px-4">Session</th>
                  <th className="py-3 px-4">Account Transition</th>
                  <th className="py-3 px-4">Trigger</th>
                  <th className="py-3 px-4 text-right">Preserved</th>
                  <th className="py-3 px-4 text-right">Latency</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 text-sm">
                {filtered.map((evt) => (
                  <tr key={evt.id} className="hover:bg-slate-50/70 transition-colors">
                    <td className="py-3 px-4 whitespace-nowrap font-mono tabular-nums text-xs text-slate-500">
                      {new Date(evt.createdAt).toLocaleTimeString([], {
                        hour: '2-digit',
                        minute: '2-digit',
                        second: '2-digit',
                      })}
                    </td>
                    <td className="py-3 px-4 font-medium text-slate-900 max-w-[220px] truncate">
                      {evt.sessionTitle}
                    </td>
                    <td className="py-3 px-4 whitespace-nowrap">
                      <div className="inline-flex items-center gap-2 text-slate-800">
                        <span>{evt.fromAccountLabel}</span>
                        <ArrowRight className="w-3.5 h-3.5 text-slate-400" aria-hidden="true" />
                        <span className="font-medium text-blue-700">{evt.toAccountLabel}</span>
                      </div>
                    </td>
                    <td className="py-3 px-4 whitespace-nowrap text-xs text-slate-600">
                      {TRIGGER_LABELS[evt.trigger]}
                    </td>
                    <td className="py-3 px-4 whitespace-nowrap text-right font-mono tabular-nums text-xs text-slate-700">
                      {evt.preservedTokens.toLocaleString()} tok
                    </td>
                    <td className="py-3 px-4 whitespace-nowrap text-right font-mono tabular-nums text-xs text-emerald-700">
                      {evt.switchLatencyMs} ms
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
