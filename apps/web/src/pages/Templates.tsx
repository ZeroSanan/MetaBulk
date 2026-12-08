import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { get, post } from '../api';
import { useAuth } from '../auth';
import type { Template, TemplateValues } from '../types';
import TemplatePreview from '../components/TemplatePreview';

export default function Templates() {
  const { user } = useAuth();
  const qc = useQueryClient();
  const [status, setStatus] = useState('');
  const [category, setCategory] = useState('');
  const [selected, setSelected] = useState<Template | null>(null);
  const [values, setValues] = useState<TemplateValues>({});
  const list = useQuery({
    queryKey: ['templates', status, category],
    queryFn: () => get<Template[]>(`/api/templates?${new URLSearchParams({ status, category })}`),
  });
  const sync = useMutation({
    mutationFn: () => post<{ synced: number }>('/api/templates/sync'),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['templates'] }),
  });

  const pick = (t: Template) => {
    setSelected(t);
    const sample = (names: string[]) => Object.fromEntries(names.map((n) => [n, `[${n}]`]));
    setValues({ header: sample(t.variables.header), body: sample(t.variables.body) });
  };

  return (
    <div className="page">
      <div className="page-head">
        <h2>Templates</h2>
        <div className="input-row">
          <select value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="">All statuses</option>
            {['APPROVED', 'PENDING', 'REJECTED', 'PAUSED', 'DISABLED', 'DELETED'].map((s) => <option key={s}>{s}</option>)}
          </select>
          <select value={category} onChange={(e) => setCategory(e.target.value)}>
            <option value="">All categories</option>
            {['MARKETING', 'UTILITY', 'AUTHENTICATION'].map((s) => <option key={s}>{s}</option>)}
          </select>
          {user?.role === 'ADMIN' && (
            <button className="primary" onClick={() => sync.mutate()} disabled={sync.isPending}>
              {sync.isPending ? 'Syncing…' : 'Sync from Meta'}
            </button>
          )}
        </div>
      </div>
      {sync.error && <div className="error">{(sync.error as Error).message}</div>}
      {sync.data && <div className="success">Synced {sync.data.synced} templates.</div>}
      <div className="split">
        <div className="card no-pad">
          <table>
            <thead><tr><th>Name</th><th>Language</th><th>Category</th><th>Status</th><th>Variables</th></tr></thead>
            <tbody>
              {list.data?.map((t) => (
                <tr key={t.id} className={`clickable ${selected?.id === t.id ? 'selected' : ''}`} onClick={() => pick(t)}>
                  <td>{t.name}</td>
                  <td>{t.language}</td>
                  <td><span className="chip">{t.category.toLowerCase()}</span></td>
                  <td><span className={`chip status-${t.status.toLowerCase()}`}>{t.status.toLowerCase()}</span></td>
                  <td className="muted small">{[...t.variables.header, ...t.variables.body].map((v) => `{{${v}}}`).join(' ') || '–'}</td>
                </tr>
              ))}
              {list.data?.length === 0 && <tr><td colSpan={5} className="muted">No templates. Sync from Meta first.</td></tr>}
            </tbody>
          </table>
        </div>
        <div className="card">
          {!selected ? (
            <p className="muted">Select a template to preview it.</p>
          ) : (
            <>
              <h3>{selected.name}</h3>
              <p className="muted small">{selected.language} · {selected.category} · {selected.parameterFormat.toLowerCase()} params</p>
              {[...selected.variables.header.map((v) => ['header', v] as const), ...selected.variables.body.map((v) => ['body', v] as const)].map(([sec, v]) => (
                <label key={sec + v}>
                  {sec} {`{{${v}}}`}
                  <input value={values[sec]?.[v] ?? ''} onChange={(e) => setValues({ ...values, [sec]: { ...(values[sec] ?? {}), [v]: e.target.value } })} />
                </label>
              ))}
              <TemplatePreview template={selected} values={values} />
            </>
          )}
        </div>
      </div>
    </div>
  );
}
