import { useEffect, useMemo, useState } from 'react';
import { PageSearch } from '../../components/PageSearch';
import { Loading } from '../../components/Loading';
import { listPrintJobs } from '../../lib/waiter.api';
import type { PrintJobFull } from '../../lib/waiter.api';

type Filter = 'ALL' | 'KITCHEN' | 'BAR' | 'RECEIPT';

interface ParsedLine {
  productName: string;
  quantity: number;
  unitPrice?: number;
  lineTotal?: number;
  notes?: string | null;
}

interface ParsedTicket {
  format: string;
  kind: 'PREPARATION' | 'RECEIPT';
  station?: string;
  consolidated?: boolean;
  header: {
    restaurantName: string;
    station?: string;
    orderNumber?: string;
    table?: string | null;
    orderType?: string;
    orderCount?: number;
    createdAt?: string;
  };
  context?: {
    waiter?: string;
    table?: string | null;
    orderType?: string;
    notes?: string | null;
  };
  // Single-order receipts and prep tickets use `lines`
  lines?: ParsedLine[];
  // Consolidated receipts use `sections`
  sections?: Array<{
    orderNumber: string;
    waiter: string;
    createdAt: string;
    lines: ParsedLine[];
    subtotal: number;
  }>;
  totals?: {
    subtotal?: number;
    discountAmount?: number;
    totalAmount?: number;
    grandTotal?: number;
    currency: string;
  };
  footer?: { generatedAt: string; message?: string };
}

function parsePayload(raw: string): ParsedTicket | null {
  try { return JSON.parse(raw) as ParsedTicket; } catch { return null; }
}

function fmtCurrency(n: number, currency: string) {
  return `${currency} ${Math.round(n).toLocaleString()}`;
}

function TicketLineRow({ line, currency }: { line: ParsedLine; currency: string }) {
  return (
    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
      <span>
        {line.quantity}× {line.productName}
        {line.notes && (
          <span style={{ display: 'block', fontSize: 11, color: '#555' }}>
            » {line.notes}
          </span>
        )}
      </span>
      {line.lineTotal !== undefined && (
        <span style={{ whiteSpace: 'nowrap' }}>
          {fmtCurrency(line.lineTotal, currency)}
        </span>
      )}
    </div>
  );
}

function ThermalTicket({ job }: { job: PrintJobFull }) {
  const paper = job.printer_paper_width === 58 ? 58 : 80;
  const paperClass = `thermal-paper thermal-paper--${paper}`;
  const t = parsePayload(job.payload);
  if (!t) {
    return (
      <pre className={paperClass}>
        Could not parse payload: {job.payload.slice(0, 200)}
      </pre>
    );
  }

  // -------- Consolidated receipt (multiple orders in one bill) --------
  if (t.consolidated && t.sections) {
    const currency = t.totals?.currency ?? 'TZS';
    return (
      <div className={paperClass}>
        <div style={{ textAlign: 'center', fontWeight: 700 }}>
          {t.header.restaurantName}
        </div>
        <div style={{ textAlign: 'center', letterSpacing: 2, marginBottom: 6, fontWeight: 600 }}>
          BILL · CONSOLIDATED
        </div>
        {t.header.table && (
          <div style={{ textAlign: 'center', marginBottom: 6 }}>Table: {t.header.table}</div>
        )}
        <div style={{ borderTop: '1px dashed #999', margin: '8px 0' }} />

        {t.sections.map((sec, idx) => (
          <div key={idx} style={{ marginBottom: 10 }}>
            <div style={{ fontWeight: 700, fontSize: 13 }}>
              {sec.orderNumber}
            </div>
            <div style={{ fontSize: 11, color: '#555', marginBottom: 4 }}>
              Waiter: {sec.waiter}
            </div>
            {sec.lines.map((l, i) => (
              <TicketLineRow key={i} line={l} currency={currency} />
            ))}
            <div style={{
              borderTop: '1px dotted #bbb',
              margin: '4px 0',
              paddingTop: 4,
              display: 'flex',
              justifyContent: 'space-between',
              fontWeight: 600,
              fontSize: 12,
            }}>
              <span>Subtotal</span>
              <span>{fmtCurrency(sec.subtotal, currency)}</span>
            </div>
          </div>
        ))}

        <div style={{ borderTop: '1px dashed #999', margin: '8px 0' }} />
        <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 700, fontSize: 15 }}>
          <span>GRAND TOTAL</span>
          <span>{fmtCurrency(t.totals?.grandTotal ?? 0, currency)}</span>
        </div>
        <div style={{ borderTop: '1px dashed #999', margin: '8px 0' }} />
        {t.footer?.message && (
          <div style={{ textAlign: 'center', fontSize: 11, marginTop: 4 }}>
            {t.footer.message}
          </div>
        )}
      </div>
    );
  }

  // -------- Single-order receipt or prep ticket --------
  const lines = t.lines ?? [];
  const currency = t.totals?.currency ?? 'TZS';

  return (
    <div className={paperClass}>
      <div style={{ textAlign: 'center', fontWeight: 700 }}>
        {t.header.restaurantName}
      </div>
      <div style={{ textAlign: 'center', letterSpacing: 2, marginBottom: 6, fontWeight: 600 }}>
        {t.kind === 'RECEIPT' ? 'BILL' : (t.station || '').toUpperCase()}
      </div>
      <div style={{ borderTop: '1px dashed #999', margin: '8px 0' }} />
      {t.header.orderNumber && <div>Order: <strong>{t.header.orderNumber}</strong></div>}
      {t.context?.waiter && <div>Waiter: {t.context.waiter}</div>}
      {t.context?.table && <div>Table: {t.context.table}</div>}
      {t.context?.orderType === 'TAKEAWAY' && <div>Type: TAKEAWAY</div>}
      <div style={{ borderTop: '1px dashed #999', margin: '8px 0' }} />

      {lines.map((l, i) => (
        <TicketLineRow key={i} line={l} currency={currency} />
      ))}

      {t.totals && (
        <>
          <div style={{ borderTop: '1px dashed #999', margin: '8px 0' }} />
          {t.totals.subtotal !== undefined && (
            <div style={{ display: 'flex', justifyContent: 'space-between' }}>
              <span>Subtotal</span>
              <span>{fmtCurrency(t.totals.subtotal, currency)}</span>
            </div>
          )}
          {(t.totals.discountAmount ?? 0) > 0 && (
            <div style={{ display: 'flex', justifyContent: 'space-between' }}>
              <span>Discount</span>
              <span>-{fmtCurrency(t.totals.discountAmount!, currency)}</span>
            </div>
          )}
          {t.totals.totalAmount !== undefined && (
            <div style={{
              display: 'flex', justifyContent: 'space-between',
              fontWeight: 700, fontSize: 15, marginTop: 4,
            }}>
              <span>TOTAL</span>
              <span>{fmtCurrency(t.totals.totalAmount, currency)}</span>
            </div>
          )}
        </>
      )}

      <div style={{ borderTop: '1px dashed #999', margin: '8px 0' }} />
      {t.header.createdAt && (
        <div style={{ textAlign: 'center', fontSize: 11 }}>
          {new Date(t.header.createdAt).toLocaleString()}
        </div>
      )}
      {t.footer?.message && (
        <div style={{ textAlign: 'center', fontSize: 11, marginTop: 4 }}>
          {t.footer.message}
        </div>
      )}
    </div>
  );
}

const TZ = 'Africa/Dar_es_Salaam';

function todayISO(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

export function PrintJobsPage() {
  const [jobs, setJobs] = useState<PrintJobFull[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>('ALL');
  const [query, setQuery] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const today = todayISO();

  const load = async (rangeFrom = from, rangeTo = to) => {
    setError(null);
    const r = await listPrintJobs({
      station: filter === 'ALL' ? undefined : filter,
      from: rangeFrom || undefined,
      to: rangeTo || undefined,
      limit: 200,
    });
    if (r.ok && r.data) setJobs(r.data.printJobs);
    else setError(r.errorMessage ?? 'Failed to load print jobs');
  };

  useEffect(() => { load(); }, [filter]);

  const applyRange = (nextFrom: string, nextTo: string) => {
    if (nextFrom && nextTo && nextFrom > nextTo) {
      setError('Start date must be on or before end date.');
      return;
    }
    setFrom(nextFrom);
    setTo(nextTo);
    void load(nextFrom, nextTo);
  };

  const visibleJobs = useMemo(() => {
    if (!jobs) return [];
    const q = query.trim().toLowerCase();
    if (!q) return jobs;
    return jobs.filter((j) =>
      j.ticket_type.toLowerCase().includes(q) ||
      j.status.toLowerCase().includes(q) ||
      j.order_number.toLowerCase().includes(q) ||
      (j.table_name ?? '').toLowerCase().includes(q) ||
      j.waiter_full_name.toLowerCase().includes(q) ||
      (j.printer_name ?? '').toLowerCase().includes(q),
    );
  }, [jobs, query]);

  return (
    <div className="page">
      <h1>Print Jobs</h1>
      <p className="subtitle">
        Every ticket the kitchen, bar, and receipt printers will receive.
      </p>

      <div className="category-tabs">
        {(['ALL', 'KITCHEN', 'BAR', 'RECEIPT'] as Filter[]).map((f) => (
          <button
            key={f}
            className={`category-tab${filter === f ? ' active' : ''}`}
            onClick={() => setFilter(f)}
          >
            {f === 'ALL' ? 'All' : f.charAt(0) + f.slice(1).toLowerCase()}
          </button>
        ))}
        <button className="category-tab" onClick={() => load()}>↻ Refresh</button>
      </div>

      <div className="date-range-bar">
        <label>
          From
          <input
            type="date"
            value={from}
            max={today}
            onChange={(e) => applyRange(e.target.value, to)}
          />
        </label>
        <label>
          To
          <input
            type="date"
            value={to}
            max={today}
            onChange={(e) => applyRange(from, e.target.value)}
          />
        </label>
        <button
          type="button"
          className={from === today && to === today ? 'active' : ''}
          onClick={() => applyRange(today, today)}
        >
          Today
        </button>
        <button
          type="button"
          className={!from && !to ? 'active' : ''}
          onClick={() => applyRange('', '')}
        >
          All dates
        </button>
      </div>

      {jobs && jobs.length > 0 && (
        <PageSearch
          value={query}
          onChange={setQuery}
          placeholder="Search by order, table, waiter, printer or status…"
          count={`${visibleJobs.length} of ${jobs.length}`}
        />
      )}

      {error && <div className="error">{error}</div>}
      {!jobs && !error && <Loading label="Loading print jobs…" />}
      {jobs && jobs.length === 0 && (
        <p className="muted" style={{ marginTop: 24 }}>No print jobs found.</p>
      )}

      {jobs && jobs.length > 0 && visibleJobs.length === 0 && (
        <p className="muted" style={{ marginTop: 24 }}>No print jobs match your search.</p>
      )}

      {visibleJobs.length > 0 && (
        <div className="print-jobs-grid">
          {visibleJobs.map((j) => (
            <div key={j.id} className="print-job-wrapper">
              <div className="print-job-header">
                <span>
                  <strong>{j.ticket_type}</strong>
                  {' · '}
                  {j.status}
                  {j.idempotency_key && j.idempotency_key.startsWith('bill-reprint') && (
                    <span className="reprint-badge">REPRINT</span>
                  )}
                  {j.idempotency_key && j.idempotency_key.startsWith('billgroup-') && (
                    <span className="reprint-badge" style={{ background: '#dbeafe', color: '#1e40af' }}>
                      CONSOLIDATED
                    </span>
                  )}
                  <span className="paper-badge">{j.printer_paper_width === 58 ? '58mm' : '80mm'}</span>
                  {' · '}
                  {j.order_number}
                  {j.table_name && ` · ${j.table_name}`}
                </span>
                <span>{new Date(j.created_at).toLocaleString()}</span>
              </div>
              {j.last_error && (
                <div style={{ fontSize: 12, color: '#991b1b', padding: '0 12px 8px' }}>
                  Printer error: {j.last_error}
                </div>
              )}
              <ThermalTicket job={j} />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
