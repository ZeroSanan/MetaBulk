import { useState } from 'react';
import { useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { get, post } from '../api';
import { pct, type CampaignRow } from './Campaigns';

interface Detail extends CampaignRow {
  templatePreview: string;
  topErrors: { code: number | null; message: string | null; count: number }[];
  phoneNumber: CampaignRow['phoneNumber'] & { sendRatePerSec: number };
}

export default function CampaignDetail() {
  const { id } = useParams();
  const qc = useQueryClient();
  const [filter, setFilter] = useState('');
  const c = useQuery({
    queryKey: ['campaign', id],
    queryFn: () => get<Detail>(`/api/campaigns/${id}`),
    refetchInterval: (q) => (['RUNNING', 'SCHEDULED'].includes(q.state.data?.state ?? '') ? 10_000 : false),
  });
  const recipients = useQuery({
    queryKey: ['campaign', id, 'recipients', filter],
    queryFn: () => get<{ items: any[]; total: number }>(`/api/campaigns/${id}/recipients?${filter ? `state=${filter}` : ''}`),
  });
  const action = useMutation({
    mutationFn: (a: string) => post(`/api/campaigns/${id}/${a}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['campaign', id] }),
  });

  const d = c.data;
  if (!d) return <div className="page muted">Loading…</div>;
  const s = d.stats;
  const total = Math.max(s.total, 1);
  const segments = [
    { n: s.read, color: '#53bdeb' },
    { n: s.delivered - s.read, color: '#00a884' },
    { n: s.sent - s.delivered, color: '#8fd9c4' },
    { n: s.failed, color: '#d93025' },
    { n: s.skipped, color: '#c5c9cc' },
  ];

  return (
    <div className="page">
      <div className="page-head">
        <h2>{d.name} <span className={`chip status-${d.state.toLowerCase()}`}>{d.state.toLowerCase()}</span></h2>
        <div className="input-row">
          {['RUNNING', 'SCHEDULED'].includes(d.state) && <button onClick={() => action.mutate('pause')}>Pause</button>}
          {d.state === 'PAUSED' && <button className="primary" onClick={() => action.mutate('resume')}>Resume</button>}
          {['RUNNING', 'SCHEDULED', 'PAUSED'].includes(d.state) && (
            <button className="danger" onClick={() => confirm('Cancel this campaign? Unsent messages will be skipped.') && action.mutate('cancel')}>Cancel</button>
          )}
          {s.failed > 0 && ['COMPLETED', 'PAUSED', 'RUNNING'].includes(d.state) && <button onClick={() => action.mutate('retry-failed')}>Retry failed</button>}
        </div>
      </div>
      {action.error && <div className="error">{(action.error as Error).message}</div>}
      {d.lastError && <div className="warning">{d.lastError}</div>}
      <p className="muted">
        From {d.phoneNumber.label || ''} {d.phoneNumber.displayNumber} · template <strong>{d.template.name}</strong> ({d.template.category.toLowerCase()}) ·{' '}
        {d.scheduledAt && `scheduled ${new Date(d.scheduledAt).toLocaleString()}`} {d.completedAt && `· finished ${new Date(d.completedAt).toLocaleString()}`}
        {d.estimatedCost != null && ` · est. cost ${d.estimatedCost.toFixed(2)}`}
      </p>
      <div className="grid4" style={{ marginBottom: 16 }}>
        <Stat label="Recipients" value={s.total} sub={s.pending ? `${s.pending} pending` : undefined} />
        <Stat label="Sent" value={s.sent} sub={pct(s.sent, s.total)} />
        <Stat label="Delivered" value={s.delivered} sub={pct(s.delivered, s.sent)} />
        <Stat label="Read" value={s.read} sub={pct(s.read, s.delivered)} />
      </div>
      <div className="grid4" style={{ marginBottom: 16 }}>
        <Stat label="Failed" value={s.failed} />
        <Stat label="Skipped" value={s.skipped} />
      </div>
      <div className="progress" style={{ marginBottom: 20 }}>
        {segments.map((seg, i) => <div key={i} style={{ width: `${(seg.n / total) * 100}%`, background: seg.color }} />)}
      </div>
      {d.topErrors.length > 0 && (
        <div className="card">
          <h3>Top errors</h3>
          <table><tbody>{d.topErrors.map((e, i) => <tr key={i}><td>{e.code ?? '–'}</td><td>{e.message}</td><td>{e.count}</td></tr>)}</tbody></table>
        </div>
      )}
      <div className="card no-pad">
        <div className="input-row pad">
          <h3 style={{ margin: 0, flex: 1 }}>Recipients</h3>
          <select value={filter} onChange={(e) => setFilter(e.target.value)}>
            <option value="">All</option>
            {['PENDING', 'QUEUED', 'SENT', 'DELIVERED', 'READ', 'FAILED', 'SKIPPED'].map((x) => <option key={x}>{x}</option>)}
          </select>
        </div>
        <table>
          <thead><tr><th>Contact</th><th>Phone</th><th>State</th><th>Attempts</th><th>Error</th><th>Updated</th></tr></thead>
          <tbody>
            {recipients.data?.items.map((r) => (
              <tr key={r.id}>
                <td>{r.contact.name ?? '–'}</td>
                <td>{r.contact.phone}</td>
                <td><span className={`chip status-${r.state.toLowerCase()}`}>{r.state.toLowerCase()}</span></td>
                <td>{r.attempts}</td>
                <td className="small">{r.errorCode ? `${r.errorCode}: ` : ''}{r.errorMessage}</td>
                <td className="muted small">{new Date(r.updatedAt).toLocaleString()}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {recipients.data && recipients.data.total > 50 && <p className="muted small pad">Showing 50 of {recipients.data.total}</p>}
      </div>
    </div>
  );
}

function Stat({ label, value, sub }: { label: string; value: number; sub?: string }) {
  return (
    <div className="stat">
      <div className="label">{label}</div>
      <div className="value">{value.toLocaleString()}</div>
      {sub && <div className="muted small">{sub}</div>}
    </div>
  );
}
