import { useEffect, useMemo, useState } from 'react';
import { Loading } from '../../components/Loading';
import { PageSearch } from '../../components/PageSearch';
import { listAuditLogs } from '../../lib/manager.api';
import type { AuditLogRow } from '../../lib/manager.api';
import './ManagerAudit.css';

const ACTION_LABELS: Record<string, string> = {
  'order.cancel': 'Order cancelled',
  'bill_group.merge': 'Orders merged',
  'bill_group.unmerge': 'Orders unmerged',
  'product.create': 'Product created',
  'product.update': 'Product changed',
  'product.deactivate': 'Product deactivated',
  'user.create': 'User created',
  'user.update': 'User changed',
  'user.password_reset': 'Password reset',
  'user.pin_set': 'PIN changed',
  'user.activate': 'User activated',
  'user.deactivate': 'User deactivated',
  'user.sessions_revoked': 'Sessions revoked',
  'auth.password_changed': 'Own password changed',
};

function money(value: unknown): string {
  if (value === null || value === undefined || value === '') return '—';
  const n = Number(value);
  return Number.isFinite(n) ? n.toLocaleString() : String(value);
}

function describe(r: AuditLogRow): string {
  const before = (r.before ?? {}) as Record<string, any>;
  const after = (r.after ?? {}) as Record<string, any>;
  switch (r.action) {
    case 'order.cancel':
      return `Order ${before.orderNumber ?? r.entityId?.slice(0, 8) ?? ''} — ${after.reason ?? 'no reason'}`;
    case 'bill_group.merge':
      return `${(after.orderIds ?? []).length} orders merged`;
    case 'bill_group.unmerge':
      return `${(before.orderIds ?? []).length} orders split apart`;
    case 'product.create':
      return `${after.name ?? ''} at ${money(after.sellingPrice)}`;
    case 'product.update': {
      const parts: string[] = [];
      if (before.name !== after.name) parts.push(`renamed ${before.name ?? '?'} → ${after.name ?? '?'}`);
      if (before.sellingPrice !== after.sellingPrice) {
        parts.push(`price ${money(before.sellingPrice)} → ${money(after.sellingPrice)}`);
      }
      if (before.costPrice !== after.costPrice) {
        parts.push(`cost ${money(before.costPrice)} → ${money(after.costPrice)}`);
      }
      return parts.length > 0 ? `${after.name ?? ''}: ${parts.join(', ')}` : `${after.name ?? ''} updated`;
    }
    case 'product.deactivate':
      return before.name ? `${before.name} withdrawn` : 'Product withdrawn';
    case 'user.create':
      return `${after.username ?? ''} (${after.role ?? ''})`;
    case 'user.update': {
      const fields: string[] = Array.isArray(after.changedFields) ? after.changedFields : [];
      return `${after.username ?? before.fullName ?? ''} — ${fields.join(', ') || 'profile'}`;
    }
    default:
      return after.username ? String(after.username) : r.entityId?.slice(0, 8) ?? '';
  }
}

function fmtTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString();
}

export function ManagerAudit() {
  const [logs, setLogs] = useState<AuditLogRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [action, setAction] = useState('');
  const [query, setQuery] = useState('');
  const [refreshing, setRefreshing] = useState(false);

  async function load(selectedAction: string) {
    setRefreshing(true);
    const res = await listAuditLogs({ action: selectedAction || undefined, limit: 300 });
    setRefreshing(false);
    if (!res.ok || !res.data) {
      setError(res.errorMessage ?? 'Failed to load the audit log');
      return;
    }
    setError(null);
    setLogs(res.data.logs);
  }

  useEffect(() => { load(''); }, []);

  const actions = useMemo(() => {
    const known = Object.keys(ACTION_LABELS);
    const extra = (logs ?? []).map((l) => l.action).filter((a) => !(a in ACTION_LABELS));
    return Array.from(new Set([...known, ...extra])).sort();
  }, [logs]);

  const filtered = useMemo(() => {
    if (!logs) return [];
    const q = query.trim().toLowerCase();
    if (!q) return logs;
    return logs.filter((r) =>
      r.action.toLowerCase().includes(q) ||
      (ACTION_LABELS[r.action] ?? '').toLowerCase().includes(q) ||
      (r.actorUsername ?? '').toLowerCase().includes(q) ||
      (r.actorFullName ?? '').toLowerCase().includes(q) ||
      describe(r).toLowerCase().includes(q),
    );
  }, [logs, query]);

  return (
    <div className="page manager-page">
      <div className="manager-page-header">
        <h2>Audit log</h2>
        <button
          className="manager-refresh"
          onClick={() => load(action)}
          disabled={refreshing}
        >
          {refreshing ? 'Refreshing…' : 'Refresh'}
        </button>
      </div>

      <div className="manager-audit-filters">
        <label>
          Action
          <select
            value={action}
            onChange={(e) => { setAction(e.target.value); load(e.target.value); }}
          >
            <option value="">All actions</option>
            {actions.map((a) => (
              <option key={a} value={a}>{ACTION_LABELS[a] ?? a}</option>
            ))}
          </select>
        </label>
      </div>

      {logs && logs.length > 0 && (
        <PageSearch
          value={query}
          onChange={setQuery}
          placeholder="Search by person, action or details…"
          count={`${filtered.length} of ${logs.length}`}
        />
      )}

      {error && <div className="error">{error}</div>}
      {!logs && !error && <Loading label="Loading audit entries…" variant="rows" />}

      {logs && logs.length === 0 && (
        <p className="muted">
          No entries yet. Cancelled orders, merged bills, price and user changes appear here.
        </p>
      )}

      {logs && logs.length > 0 && (
        <div className="manager-table-scroll">
          <section className="manager-section">
            <table className="manager-table manager-audit-table">
              <thead>
                <tr>
                  <th>When</th>
                  <th>Who</th>
                  <th>Action</th>
                  <th>Details</th>
                </tr>
              </thead>
              <tbody>
                {filtered.length === 0 && (
                  <tr>
                    <td colSpan={4} className="muted" style={{ textAlign: 'center' }}>
                      No entries match your search.
                    </td>
                  </tr>
                )}
                {filtered.map((r) => (
                  <tr key={r.id}>
                    <td className="manager-audit-when">{fmtTime(r.createdAt)}</td>
                    <td>{r.actorFullName ?? r.actorUsername ?? 'System'}</td>
                    <td>
                      <span className="manager-audit-action">
                        {ACTION_LABELS[r.action] ?? r.action}
                      </span>
                    </td>
                    <td className="manager-audit-detail">{describe(r)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        </div>
      )}
    </div>
  );
}
