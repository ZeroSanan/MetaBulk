import { useEffect, useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { get, patch, post, put } from '../api';
import type { PhoneNumber, User } from '../types';

interface SettingsView {
  wabaId: string | null;
  graphApiVersion: string;
  accessToken: { set: boolean; hint: string | null };
  appSecret: { set: boolean; hint: string | null };
  verifyToken: string | null;
  webhookUrl: string;
  pricing: Record<string, Record<string, number>>;
  pricingCurrency: string;
}

export default function Settings() {
  return (
    <div className="page">
      <h2>Settings</h2>
      <MetaSettings />
      <Numbers />
      <Users />
      <Pricing />
    </div>
  );
}

function MetaSettings() {
  const qc = useQueryClient();
  const s = useQuery({ queryKey: ['settings'], queryFn: () => get<SettingsView>('/api/settings') });
  const [form, setForm] = useState({ wabaId: '', graphApiVersion: '', accessToken: '', appSecret: '', verifyToken: '' });
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  useEffect(() => {
    if (s.data) setForm({ wabaId: s.data.wabaId ?? '', graphApiVersion: s.data.graphApiVersion, accessToken: '', appSecret: '', verifyToken: s.data.verifyToken ?? '' });
  }, [s.data]);

  const save = useMutation({
    mutationFn: () => put<SettingsView>('/api/settings', { ...form, verifyToken: form.verifyToken || undefined }),
    onSuccess: (d) => {
      qc.setQueryData(['settings'], d);
      setMsg({ ok: true, text: 'Saved.' });
    },
    onError: (e) => setMsg({ ok: false, text: (e as Error).message }),
  });
  const regen = useMutation({ mutationFn: () => post<SettingsView>('/api/settings/verify-token'), onSuccess: (d) => qc.setQueryData(['settings'], d) });
  const test = useMutation({
    mutationFn: () => post<{ ok: boolean; error?: string; numbers?: { id: string; display: string; name: string }[] }>('/api/settings/test'),
    onSuccess: (r) =>
      setMsg(r.ok ? { ok: true, text: `Connection OK. Numbers on WABA: ${r.numbers!.map((n) => `${n.display} (${n.id})`).join(', ') || 'none'}` } : { ok: false, text: r.error! }),
    onError: (e) => setMsg({ ok: false, text: (e as Error).message }),
  });

  const subscribe = useMutation({
    mutationFn: () => post<{ ok: boolean; error?: string; apps?: string[] }>('/api/settings/subscribe-app'),
    onSuccess: (r) => setMsg(r.ok ? { ok: true, text: `App subscribed to WABA webhooks. Subscribed apps: ${r.apps!.join(', ')}` } : { ok: false, text: r.error! }),
    onError: (e) => setMsg({ ok: false, text: (e as Error).message }),
  });

  if (!s.data) return <div className="card">Loading…</div>;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    save.mutate();
  };
  return (
    <form className="card" onSubmit={submit}>
      <h3>WhatsApp Business API</h3>
      <div className="grid2">
        <label>WhatsApp Business Account ID (WABA ID)<input value={form.wabaId} onChange={(e) => setForm({ ...form, wabaId: e.target.value.trim() })} /></label>
        <label>Graph API version<input value={form.graphApiVersion} onChange={(e) => setForm({ ...form, graphApiVersion: e.target.value.trim() })} /></label>
        <label>
          Permanent system user access token {s.data.accessToken.set && <span className="muted small">(saved {s.data.accessToken.hint})</span>}
          <input type="password" autoComplete="off" placeholder={s.data.accessToken.set ? 'Leave blank to keep current' : 'EAAG…'} value={form.accessToken} onChange={(e) => setForm({ ...form, accessToken: e.target.value })} />
        </label>
        <label>
          App secret {s.data.appSecret.set && <span className="muted small">(saved {s.data.appSecret.hint})</span>}
          <input type="password" autoComplete="off" placeholder={s.data.appSecret.set ? 'Leave blank to keep current' : 'From App settings → Basic'} value={form.appSecret} onChange={(e) => setForm({ ...form, appSecret: e.target.value })} />
        </label>
      </div>
      <h4>Webhook</h4>
      <p className="muted small">In Meta App Dashboard → WhatsApp → Configuration, set the callback URL and verify token below, then subscribe to the <code>messages</code> field.</p>
      <div className="grid2">
        <label>Callback URL<input readOnly value={s.data.webhookUrl} onFocus={(e) => e.target.select()} /></label>
        <label>
          Verify token
          <div className="input-row">
            <input value={form.verifyToken} onChange={(e) => setForm({ ...form, verifyToken: e.target.value })} />
            <button type="button" onClick={() => regen.mutate()}>Generate</button>
          </div>
        </label>
      </div>
      {msg && <div className={msg.ok ? 'success' : 'error'}>{msg.text}</div>}
      <div className="actions">
        <button className="primary" disabled={save.isPending}>Save</button>
        <button type="button" onClick={() => test.mutate()} disabled={test.isPending}>Test connection</button>
        <button type="button" onClick={() => subscribe.mutate()} disabled={subscribe.isPending} title="POST /{waba-id}/subscribed_apps">Subscribe app to WABA</button>
      </div>
      <p className="muted small">Secrets are encrypted at rest (AES-256-GCM) and never sent back to the browser.</p>
    </form>
  );
}

function Numbers() {
  const qc = useQueryClient();
  const numbers = useQuery({ queryKey: ['numbers'], queryFn: () => get<PhoneNumber[]>('/api/numbers') });
  const [adding, setAdding] = useState({ phoneNumberId: '', displayNumber: '', label: '' });
  const [err, setErr] = useState<string | null>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: ['numbers'] });
  const sync = useMutation({ mutationFn: () => post('/api/numbers/sync'), onSuccess: refresh, onError: (e) => setErr((e as Error).message) });
  const add = useMutation({
    mutationFn: () => post('/api/numbers', { ...adding, label: adding.label || null }),
    onSuccess: () => {
      setAdding({ phoneNumberId: '', displayNumber: '', label: '' });
      refresh();
    },
    onError: (e) => setErr((e as Error).message),
  });
  const update = useMutation({ mutationFn: ({ id, data }: { id: string; data: Partial<PhoneNumber> }) => patch(`/api/numbers/${id}`, data), onSuccess: refresh, onError: (e) => setErr((e as Error).message) });

  return (
    <div className="card">
      <div className="card-head">
        <h3>Phone numbers</h3>
        <button onClick={() => sync.mutate()} disabled={sync.isPending}>{sync.isPending ? 'Syncing…' : 'Sync from Meta'}</button>
      </div>
      {err && <div className="error">{err}</div>}
      <table>
        <thead>
          <tr><th>Label</th><th>Number</th><th>phone_number_id</th><th>Quality</th><th>Tier</th><th>Send rate (msg/s)</th><th>Active</th></tr>
        </thead>
        <tbody>
          {numbers.data?.map((n) => (
            <tr key={n.id}>
              <td><input defaultValue={n.label ?? ''} onBlur={(e) => e.target.value !== (n.label ?? '') && update.mutate({ id: n.id, data: { label: e.target.value || null } })} placeholder={n.verifiedName ?? ''} /></td>
              <td>{n.displayNumber}<div className="muted small">{n.verifiedName}</div></td>
              <td><code>{n.phoneNumberId}</code></td>
              <td>{n.qualityRating ?? '–'}</td>
              <td>
                <select value={n.messagingTier ?? ''} onChange={(e) => update.mutate({ id: n.id, data: { messagingTier: e.target.value || null } })}>
                  <option value="">unknown</option>
                  {['TIER_250', 'TIER_1K', 'TIER_2K', 'TIER_10K', 'TIER_100K', 'TIER_UNLIMITED'].map((t) => <option key={t}>{t}</option>)}
                </select>
              </td>
              <td><input type="number" min={1} max={1000} defaultValue={n.sendRatePerSec} style={{ width: 80 }} onBlur={(e) => Number(e.target.value) !== n.sendRatePerSec && update.mutate({ id: n.id, data: { sendRatePerSec: Number(e.target.value) } })} /></td>
              <td><input type="checkbox" checked={n.active} onChange={(e) => update.mutate({ id: n.id, data: { active: e.target.checked } })} /></td>
            </tr>
          ))}
        </tbody>
      </table>
      <h4>Add number manually</h4>
      <div className="input-row">
        <input placeholder="phone_number_id" value={adding.phoneNumberId} onChange={(e) => setAdding({ ...adding, phoneNumberId: e.target.value.trim() })} />
        <input placeholder="Display number (+1 555…)" value={adding.displayNumber} onChange={(e) => setAdding({ ...adding, displayNumber: e.target.value })} />
        <input placeholder="Label (e.g. Sales)" value={adding.label} onChange={(e) => setAdding({ ...adding, label: e.target.value })} />
        <button onClick={() => add.mutate()} disabled={!adding.phoneNumberId || !adding.displayNumber}>Add</button>
      </div>
      <p className="muted small">Send rate caps throughput per number (Cloud API default is 80 msg/s). The tier caps how many unique customers a campaign may reach per 24 h.</p>
    </div>
  );
}

function Users() {
  const qc = useQueryClient();
  const users = useQuery({ queryKey: ['users'], queryFn: () => get<(User & { active: boolean; lastLoginAt: string | null })[]>('/api/users') });
  const [form, setForm] = useState({ email: '', name: '', role: 'AGENT', password: '' });
  const [err, setErr] = useState<string | null>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: ['users'] });
  const create = useMutation({
    mutationFn: () => post('/api/users', form),
    onSuccess: () => {
      setForm({ email: '', name: '', role: 'AGENT', password: '' });
      setErr(null);
      refresh();
    },
    onError: (e) => setErr((e as Error).message),
  });
  const update = useMutation({ mutationFn: ({ id, data }: { id: string; data: any }) => patch(`/api/users/${id}`, data), onSuccess: refresh, onError: (e) => setErr((e as Error).message) });

  return (
    <div className="card">
      <h3>Team</h3>
      {err && <div className="error">{err}</div>}
      <table>
        <thead><tr><th>Name</th><th>Email</th><th>Role</th><th>Last login</th><th>Active</th><th /></tr></thead>
        <tbody>
          {users.data?.map((u) => (
            <tr key={u.id}>
              <td>{u.name}</td>
              <td>{u.email}</td>
              <td>
                <select value={u.role} onChange={(e) => update.mutate({ id: u.id, data: { role: e.target.value } })}>
                  <option value="AGENT">Agent</option>
                  <option value="ADMIN">Admin</option>
                </select>
              </td>
              <td className="muted small">{u.lastLoginAt ? new Date(u.lastLoginAt).toLocaleString() : 'never'}</td>
              <td><input type="checkbox" checked={u.active} onChange={(e) => update.mutate({ id: u.id, data: { active: e.target.checked } })} /></td>
              <td>
                <button className="link" onClick={() => {
                  const pw = prompt(`New password for ${u.email} (min 10 chars, letters + numbers)`);
                  if (pw) update.mutate({ id: u.id, data: { password: pw } });
                }}>Reset password</button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <h4>Add user</h4>
      <div className="input-row">
        <input placeholder="Name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
        <input placeholder="Email" type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
        <select value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })}>
          <option value="AGENT">Agent</option>
          <option value="ADMIN">Admin</option>
        </select>
        <input placeholder="Initial password" type="password" autoComplete="new-password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} />
        <button onClick={() => create.mutate()} disabled={!form.email || !form.name || !form.password}>Add</button>
      </div>
    </div>
  );
}

function Pricing() {
  const qc = useQueryClient();
  const s = useQuery({ queryKey: ['settings'], queryFn: () => get<SettingsView>('/api/settings') });
  const [text, setText] = useState('');
  const [currency, setCurrency] = useState('USD');
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  useEffect(() => {
    if (s.data) {
      setText(JSON.stringify(s.data.pricing, null, 2));
      setCurrency(s.data.pricingCurrency);
    }
  }, [s.data]);
  const save = async () => {
    try {
      const pricing = JSON.parse(text);
      const d = await put<SettingsView>('/api/settings', { pricing, pricingCurrency: currency });
      qc.setQueryData(['settings'], d);
      setMsg({ ok: true, text: 'Pricing saved.' });
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    }
  };
  return (
    <div className="card">
      <h3>Pricing for cost estimates</h3>
      <p className="muted small">
        Per-message rates by recipient country calling code (<code>"1"</code>, <code>"91"</code>, …) and template category; <code>"default"</code> applies to all other countries.
        The defaults are approximate: copy current rates from Meta's pricing page. Estimates only, Meta bills you directly.
      </p>
      <label>Currency<input value={currency} onChange={(e) => setCurrency(e.target.value)} style={{ width: 100 }} /></label>
      <textarea className="code" rows={12} value={text} onChange={(e) => setText(e.target.value)} />
      {msg && <div className={msg.ok ? 'success' : 'error'}>{msg.text}</div>}
      <button className="primary" onClick={save}>Save pricing</button>
    </div>
  );
}
