import { Link, useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { get } from '../api';

export interface CampaignStats { total: number; pending: number; sent: number; delivered: number; read: number; failed: number; skipped: number }
export interface CampaignRow {
  id: string; name: string; state: string; scheduledAt: string | null; startedAt: string | null; completedAt: string | null;
  estimatedCost: number | null; totalRecipients: number; createdAt: string; lastError: string | null;
  phoneNumber: { displayNumber: string; label: string | null };
  template: { name: string; language: string; category: string };
  createdBy: { name: string } | null;
  stats: CampaignStats;
}

export const pct = (n: number, d: number) => (d ? `${Math.round((n / d) * 100)}%` : '–');

export default function Campaigns() {
  const navigate = useNavigate();
  const list = useQuery({ queryKey: ['campaigns'], queryFn: () => get<CampaignRow[]>('/api/campaigns'), refetchInterval: 15_000 });
  return (
    <div className="page">
      <div className="page-head">
        <h2>Campaigns</h2>
        <Link to="/campaigns/new"><button className="primary">+ New campaign</button></Link>
      </div>
      <div className="card no-pad">
        <table>
          <thead>
            <tr><th>Name</th><th>State</th><th>From</th><th>Template</th><th>Recipients</th><th>Sent</th><th>Delivered</th><th>Read</th><th>Failed</th><th>When</th></tr>
          </thead>
          <tbody>
            {list.data?.map((c) => (
              <tr key={c.id} className="clickable" onClick={() => navigate(`/campaigns/${c.id}`)}>
                <td><strong>{c.name}</strong></td>
                <td><span className={`chip status-${c.state.toLowerCase()}`}>{c.state.toLowerCase()}</span></td>
                <td>{c.phoneNumber.label || c.phoneNumber.displayNumber}</td>
                <td>{c.template.name}</td>
                <td>{c.stats.total || c.totalRecipients}</td>
                <td>{c.stats.sent}</td>
                <td>{c.stats.delivered} <span className="muted small">{pct(c.stats.delivered, c.stats.sent)}</span></td>
                <td>{c.stats.read} <span className="muted small">{pct(c.stats.read, c.stats.delivered)}</span></td>
                <td>{c.stats.failed}</td>
                <td className="muted small">{new Date(c.startedAt ?? c.scheduledAt ?? c.createdAt).toLocaleString()}</td>
              </tr>
            ))}
            {list.data?.length === 0 && <tr><td colSpan={10} className="muted">No campaigns yet.</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
}
