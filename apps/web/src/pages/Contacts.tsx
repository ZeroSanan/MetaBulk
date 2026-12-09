import { useEffect, useState } from 'react';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, get, patch, post } from '../api';
import { useAuth } from '../auth';
import type { Tag } from '../types';
import Modal from '../components/Modal';

interface Contact {
  id: string; phone: string; name: string | null; profileName: string | null; email: string | null;
  optInStatus: 'UNKNOWN' | 'OPTED_IN' | 'OPTED_OUT'; optInSource: string | null; optInAt: string | null; optedOutAt: string | null;
  fields: Record<string, string>; tags: Tag[]; createdAt: string;
}

export default function Contacts() {
  const { user } = useAuth();
  const qc = useQueryClient();
  const [search, setSearch] = useState('');
  const [debounced, setDebounced] = useState('');
  const [tagId, setTagId] = useState('');
  const [optIn, setOptIn] = useState('');
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [editing, setEditing] = useState<Contact | 'new' | null>(null);
  const [importing, setImporting] = useState(false);

  useEffect(() => {
    const t = setTimeout(() => { setDebounced(search); setPage(1); }, 300);
    return () => clearTimeout(t);
  }, [search]);

  const tags = useQuery({ queryKey: ['tags'], queryFn: () => get<(Tag & { count: number })[]>('/api/tags') });
  const contacts = useQuery({
    queryKey: ['contacts', debounced, tagId, optIn, page],
    queryFn: () => get<{ items: Contact[]; total: number; pageSize: number }>(`/api/contacts?${new URLSearchParams({ search: debounced, tagId, optIn, page: String(page), pageSize: '50' })}`),
    placeholderData: keepPreviousData,
  });
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['contacts'] });
    qc.invalidateQueries({ queryKey: ['tags'] });
    setSelected(new Set());
  };
  const bulk = useMutation({ mutationFn: (body: any) => post('/api/contacts/bulk', { ids: [...selected], ...body }), onSuccess: refresh });

  const items = contacts.data?.items ?? [];
  const pages = Math.max(1, Math.ceil((contacts.data?.total ?? 0) / 50));
  const toggle = (id: string) => setSelected((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });

  return (
    <div className="page">
      <div className="page-head">
        <h2>Contacts <span className="muted small">{contacts.data?.total ?? 0}</span></h2>
        <div className="input-row">
          <button onClick={() => setImporting(true)}>Import contacts</button>
          <button className="primary" onClick={() => setEditing('new')}>+ Contact</button>
        </div>
      </div>
      <div className="input-row" style={{ marginBottom: 12 }}>
        <input placeholder="Search name, phone, email" value={search} onChange={(e) => setSearch(e.target.value)} />
        <select value={tagId} onChange={(e) => { setTagId(e.target.value); setPage(1); }}>
          <option value="">All tags</option>
          {tags.data?.map((t) => <option key={t.id} value={t.id}>{t.name} ({t.count})</option>)}
        </select>
        <select value={optIn} onChange={(e) => { setOptIn(e.target.value); setPage(1); }}>
          <option value="">Any opt-in status</option>
          <option value="OPTED_IN">Opted in</option>
          <option value="UNKNOWN">Unknown</option>
          <option value="OPTED_OUT">Opted out</option>
        </select>
      </div>
      {selected.size > 0 && (
        <div className="card input-row" style={{ padding: 12 }}>
          <strong>{selected.size} selected</strong>
          <button onClick={() => { const t = prompt('Tag(s) to add, comma separated'); if (t) bulk.mutate({ addTags: t.split(',') }); }}>Add tag</button>
          {tagId && <button onClick={() => bulk.mutate({ removeTagIds: [tagId] })}>Remove current tag</button>}
          <button onClick={() => confirm(`Mark ${selected.size} contacts as OPTED IN? Only do this if you have their consent.`) && bulk.mutate({ optInStatus: 'OPTED_IN' })}>Mark opted in</button>
          <button onClick={() => bulk.mutate({ optInStatus: 'OPTED_OUT' })}>Mark opted out</button>
          {user?.role === 'ADMIN' && <button className="danger" onClick={() => confirm(`Delete ${selected.size} contacts and their conversations?`) && bulk.mutate({ delete: true })}>Delete</button>}
          <button className="link" onClick={() => setSelected(new Set())}>Clear</button>
        </div>
      )}
      <div className="card no-pad">
        <table>
          <thead>
            <tr>
              <th><input type="checkbox" checked={items.length > 0 && items.every((c) => selected.has(c.id))} onChange={(e) => setSelected(e.target.checked ? new Set(items.map((c) => c.id)) : new Set())} /></th>
              <th>Name</th><th>Phone</th><th>Tags</th><th>Opt-in</th><th>Source</th><th>Added</th>
            </tr>
          </thead>
          <tbody>
            {items.map((c) => (
              <tr key={c.id} className="clickable" onClick={() => setEditing(c)}>
                <td onClick={(e) => e.stopPropagation()}><input type="checkbox" checked={selected.has(c.id)} onChange={() => toggle(c.id)} /></td>
                <td>{c.name || c.profileName || <span className="muted">–</span>}</td>
                <td>{c.phone}</td>
                <td>{c.tags.map((t) => <span key={t.id} className="chip">{t.name}</span>)}</td>
                <td><span className={`chip status-${c.optInStatus.toLowerCase()}`}>{c.optInStatus.replace('_', ' ').toLowerCase()}</span></td>
                <td className="muted small">{c.optInSource}</td>
                <td className="muted small">{new Date(c.createdAt).toLocaleDateString()}</td>
              </tr>
            ))}
            {items.length === 0 && <tr><td colSpan={7} className="muted">No contacts.</td></tr>}
          </tbody>
        </table>
      </div>
      <div className="input-row">
        <button disabled={page <= 1} onClick={() => setPage(page - 1)}>‹ Prev</button>
        <span className="muted">Page {page} of {pages}</span>
        <button disabled={page >= pages} onClick={() => setPage(page + 1)}>Next ›</button>
      </div>
      {editing && <ContactModal contact={editing === 'new' ? null : editing} onClose={() => setEditing(null)} onSaved={refresh} />}
      {importing && <ImportModal onClose={() => setImporting(false)} onDone={refresh} />}
    </div>
  );
}

function ContactModal({ contact, onClose, onSaved }: { contact: Contact | null; onClose: () => void; onSaved: () => void }) {
  const [form, setForm] = useState({
    phone: contact?.phone ?? '',
    name: contact?.name ?? '',
    email: contact?.email ?? '',
    optInStatus: contact?.optInStatus ?? 'UNKNOWN',
    optInSource: '',
    tags: contact?.tags.map((t) => t.name).join(', ') ?? '',
    fields: JSON.stringify(contact?.fields ?? {}, null, 2),
  });
  const [err, setErr] = useState<string | null>(null);
  const save = async () => {
    try {
      const body: any = {
        name: form.name || null,
        email: form.email || null,
        optInStatus: form.optInStatus,
        optInSource: form.optInSource || undefined,
        tags: form.tags.split(',').map((t) => t.trim()).filter(Boolean),
        fields: JSON.parse(form.fields || '{}'),
      };
      if (contact) await patch(`/api/contacts/${contact.id}`, body);
      else await post('/api/contacts', { ...body, phone: form.phone });
      onSaved();
      onClose();
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  return (
    <Modal title={contact ? 'Edit contact' : 'New contact'} onClose={onClose}>
      <label>Phone (international format)<input value={form.phone} disabled={!!contact} onChange={(e) => setForm({ ...form, phone: e.target.value })} placeholder="+14155550123" /></label>
      <label>Name<input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></label>
      <label>Email<input value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} /></label>
      <label>
        Opt-in status
        <select value={form.optInStatus} onChange={(e) => setForm({ ...form, optInStatus: e.target.value as Contact['optInStatus'] })}>
          <option value="UNKNOWN">Unknown</option>
          <option value="OPTED_IN">Opted in</option>
          <option value="OPTED_OUT">Opted out</option>
        </select>
      </label>
      {form.optInStatus !== (contact?.optInStatus ?? 'UNKNOWN') && (
        <label>Opt-in source / proof<input value={form.optInSource} onChange={(e) => setForm({ ...form, optInSource: e.target.value })} placeholder="e.g. signup form 2026-01-04" /></label>
      )}
      {contact && <p className="muted small">Current source: {contact.optInSource ?? '–'} {contact.optedOutAt && `· opted out ${new Date(contact.optedOutAt).toLocaleString()}`}</p>}
      <label>Tags (comma separated)<input value={form.tags} onChange={(e) => setForm({ ...form, tags: e.target.value })} /></label>
      <label>Custom fields (JSON)<textarea className="code" rows={4} value={form.fields} onChange={(e) => setForm({ ...form, fields: e.target.value })} /></label>
      {err && <div className="error">{err}</div>}
      <button className="primary" onClick={save}>Save</button>
    </Modal>
  );
}

function ImportModal({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [file, setFile] = useState<File | null>(null);
  const [tags, setTags] = useState('');
  const [optInStatus, setOptInStatus] = useState('UNKNOWN');
  const [optInSource, setOptInSource] = useState('');
  const [country, setCountry] = useState('');
  const [result, setResult] = useState<any>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async () => {
    if (!file) return;
    setBusy(true);
    setErr(null);
    const form = new FormData();
    form.append('tags', tags);
    form.append('optInStatus', optInStatus);
    form.append('optInSource', optInSource);
    form.append('defaultCountry', country);
    form.append('file', file);
    try {
      setResult(await api('/api/contacts/import', { method: 'POST', form }));
      onDone();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title="Import contacts from CSV or Excel" onClose={onClose}>
      <p className="muted small">
        The first row (first sheet for Excel) must be a header row with a phone column (<code>phone</code>, <code>mobile</code>, <code>number</code>…). Optional: <code>name</code>/<code>first_name</code>/<code>last_name</code>, <code>email</code>, <code>tags</code>, <code>opt_in</code> (yes/no).
        Any other column becomes a custom field you can use in campaign variables. Duplicates are merged by number; opted-out contacts stay opted out.
      </p>
      <label>CSV or Excel (.xlsx) file<input type="file" accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" onChange={(e) => setFile(e.target.files?.[0] ?? null)} /></label>
      <label>Add tags to all rows (comma separated)<input value={tags} onChange={(e) => setTags(e.target.value)} /></label>
      <label>
        Default opt-in status (when the row has no opt_in column)
        <select value={optInStatus} onChange={(e) => setOptInStatus(e.target.value)}>
          <option value="UNKNOWN">Unknown (cannot receive campaigns)</option>
          <option value="OPTED_IN">Opted in (I have their consent)</option>
        </select>
      </label>
      <label>Opt-in source<input value={optInSource} onChange={(e) => setOptInSource(e.target.value)} placeholder="e.g. checkout checkbox, event signup" /></label>
      <label>Default country for numbers without + prefix (ISO code, optional)<input value={country} maxLength={2} onChange={(e) => setCountry(e.target.value.toUpperCase())} placeholder="US" /></label>
      {err && <div className="error">{err}</div>}
      {result && (
        <div className="success">
          {result.rows} rows · {result.created} created · {result.updated} updated · {result.duplicatesInFile} duplicates merged · {result.invalid} invalid
          {result.keptOptOut > 0 && ` · ${result.keptOptOut} kept opted-out`}
          {result.invalidSamples?.length > 0 && <div className="small">Invalid rows: {result.invalidSamples.map((s: any) => `#${s.row} "${s.value}"`).join(', ')}</div>}
        </div>
      )}
      <button className="primary" disabled={!file || busy} onClick={run}>{busy ? 'Importing…' : 'Import'}</button>
    </Modal>
  );
}
