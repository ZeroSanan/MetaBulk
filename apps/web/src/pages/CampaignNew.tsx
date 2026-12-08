import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { get, post } from '../api';
import type { PhoneNumber, Tag, Template } from '../types';
import TemplatePreview from '../components/TemplatePreview';

type Source = { source: 'field' | 'static'; value: string; fallback?: string };
interface Mapping {
  header: Record<string, Source>;
  body: Record<string, Source>;
  buttons: Record<string, Source>;
  headerMediaLink?: string;
  headerFileName?: string;
}
interface Estimate {
  recipients: number; excludedNotOptedIn: number; category: string; currency: string; estimatedCost: number;
  byCountry: { code: string; count: number; rate: number; subtotal: number }[];
  tier: string | null; tierLimit: number | null; usedLast24h: number; remainingToday: number | null; exceedsTier: boolean; estimatedDurationSeconds: number;
}

const STEPS = ['Setup', 'Audience', 'Variables', 'Review'];

export default function CampaignNew() {
  const navigate = useNavigate();
  const [step, setStep] = useState(0);
  const [name, setName] = useState('');
  const [phoneNumberId, setPhoneNumberId] = useState('');
  const [templateId, setTemplateId] = useState('');
  const [tagIds, setTagIds] = useState<string[]>([]);
  const [tagMode, setTagMode] = useState<'any' | 'all'>('any');
  const [excludeTagIds, setExcludeTagIds] = useState<string[]>([]);
  const [mapping, setMapping] = useState<Mapping>({ header: {}, body: {}, buttons: {} });
  const [when, setWhen] = useState<'now' | 'later'>('now');
  const [scheduledAt, setScheduledAt] = useState('');
  const [estimate, setEstimate] = useState<Estimate | null>(null);
  const [preview, setPreview] = useState<{ problems: string[]; samples: { contact: { name: string | null; phone: string }; text: string }[] } | null>(null);
  const [testPhone, setTestPhone] = useState('');
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmed, setConfirmed] = useState(false);

  const numbers = useQuery({ queryKey: ['numbers'], queryFn: () => get<PhoneNumber[]>('/api/numbers') });
  const templates = useQuery({ queryKey: ['templates', 'APPROVED'], queryFn: () => get<Template[]>('/api/templates?status=APPROVED') });
  const tags = useQuery({ queryKey: ['tags'], queryFn: () => get<(Tag & { count: number })[]>('/api/tags') });
  const fields = useQuery({ queryKey: ['contact-fields'], queryFn: () => get<{ standard: string[]; custom: string[] }>('/api/contacts/fields') });

  const tpl = useMemo(() => templates.data?.find((t) => t.id === templateId), [templates.data, templateId]);
  const audience = { tagIds, tagMode, excludeTagIds };

  useEffect(() => {
    if (!phoneNumberId && numbers.data?.length) setPhoneNumberId(numbers.data.find((n) => n.active)?.id ?? '');
  }, [numbers.data, phoneNumberId]);

  // Default mapping when a template is chosen: first variable → first name, others empty.
  useEffect(() => {
    if (!tpl) return;
    const init = (vars: string[]) => Object.fromEntries(vars.map((v, i) => [v, { source: 'field', value: i === 0 || /name/i.test(v) ? 'first_name' : '', fallback: '' } as Source]));
    setMapping({
      header: init(tpl.variables.header),
      body: init(tpl.variables.body),
      buttons: Object.fromEntries(tpl.variables.buttons.map((b) => [String(b.index), { source: 'static', value: '' } as Source])),
    });
  }, [tpl]);

  const cleanMapping = () => ({
    ...mapping,
    headerMediaLink: mapping.headerMediaLink || undefined,
    headerFileName: mapping.headerFileName || undefined,
  });

  const goto = async (next: number) => {
    setMsg(null);
    if (next >= 2 && (!phoneNumberId || !templateId)) return setMsg({ ok: false, text: 'Choose a sender number and template first.' });
    try {
      if (next === 2 || next === 3) {
        setPreview(await post('/api/campaigns/preview', { templateId, audience, variableMapping: cleanMapping() }));
      }
      if (next === 3) {
        setEstimate(await post('/api/campaigns/estimate', { phoneNumberId, templateId, audience }));
        setConfirmed(false);
      }
      setStep(next);
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    }
  };

  const testSend = async () => {
    try {
      await post('/api/campaigns/test-send', { phone: testPhone, phoneNumberId, templateId, variableMapping: cleanMapping() });
      setMsg({ ok: true, text: `Test message sent to ${testPhone}.` });
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    }
  };

  const launch = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const c = await post<{ id: string }>('/api/campaigns', {
        name,
        phoneNumberId,
        templateId,
        audience,
        variableMapping: cleanMapping(),
        scheduledAt: when === 'later' && scheduledAt ? new Date(scheduledAt).toISOString() : null,
      });
      navigate(`/campaigns/${c.id}`);
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };

  const fieldOptions = [...(fields.data?.standard ?? []), ...(fields.data?.custom ?? []).filter((f) => !fields.data?.standard.includes(f)).map((f) => `fields.${f}`)];
  const sample = preview?.samples[0];

  const mappingRow = (section: 'header' | 'body' | 'buttons', key: string, label: string) => {
    const m = mapping[section][key] ?? { source: 'field', value: '' };
    const set = (patch: Partial<Source>) => setMapping({ ...mapping, [section]: { ...mapping[section], [key]: { ...m, ...patch } } });
    return (
      <div key={section + key} className="input-row" style={{ marginBottom: 8 }}>
        <strong style={{ width: 120 }}>{label}</strong>
        <select value={m.source} onChange={(e) => set({ source: e.target.value as Source['source'], value: '' })}>
          <option value="field">Contact field</option>
          <option value="static">Fixed text</option>
        </select>
        {m.source === 'field' ? (
          <select value={m.value} onChange={(e) => set({ value: e.target.value })}>
            <option value="">Choose field…</option>
            {fieldOptions.map((f) => <option key={f} value={f}>{f}</option>)}
          </select>
        ) : (
          <input value={m.value} onChange={(e) => set({ value: e.target.value })} placeholder="Text" />
        )}
        {m.source === 'field' && <input value={m.fallback ?? ''} onChange={(e) => set({ fallback: e.target.value })} placeholder="Fallback if empty" />}
      </div>
    );
  };

  const toggleTag = (list: string[], setList: (v: string[]) => void, id: string) => setList(list.includes(id) ? list.filter((x) => x !== id) : [...list, id]);

  return (
    <div className="page">
      <h2>New campaign</h2>
      <div className="steps">
        {STEPS.map((s, i) => <span key={s} className={i === step ? 'active' : i < step ? 'done' : ''}>{i + 1}. {s}</span>)}
      </div>
      {msg && <div className={msg.ok ? 'success' : 'error'}>{msg.text}</div>}

      {step === 0 && (
        <div className="card">
          <label>Campaign name<input value={name} onChange={(e) => setName(e.target.value)} placeholder="December promo" /></label>
          <label>
            Send from
            <select value={phoneNumberId} onChange={(e) => setPhoneNumberId(e.target.value)}>
              {numbers.data?.filter((n) => n.active).map((n) => (
                <option key={n.id} value={n.id}>{n.label || n.verifiedName} · {n.displayNumber} · {n.messagingTier ?? 'tier unknown'} · {n.sendRatePerSec}/s</option>
              ))}
            </select>
          </label>
          <label>
            Template (approved only)
            <select value={templateId} onChange={(e) => setTemplateId(e.target.value)}>
              <option value="">Choose…</option>
              {templates.data?.map((t) => <option key={t.id} value={t.id}>{t.name} ({t.language}) · {t.category.toLowerCase()}</option>)}
            </select>
          </label>
          {tpl && <TemplatePreview template={tpl} />}
          <div className="actions"><button className="primary" disabled={!name || !phoneNumberId || !templateId} onClick={() => goto(1)}>Next</button></div>
        </div>
      )}

      {step === 1 && (
        <div className="card">
          <p className="muted small">Only contacts with opt-in status <strong>Opted in</strong> are included. No tags selected = all opted-in contacts.</p>
          <h4>Include contacts tagged</h4>
          <div className="input-row">
            {tags.data?.map((t) => (
              <label key={t.id} className="check">
                <input type="checkbox" checked={tagIds.includes(t.id)} onChange={() => toggleTag(tagIds, setTagIds, t.id)} /> {t.name} <span className="muted">({t.count})</span>
              </label>
            ))}
          </div>
          {tagIds.length > 1 && (
            <label style={{ marginTop: 10 }}>
              Match
              <select value={tagMode} onChange={(e) => setTagMode(e.target.value as 'any' | 'all')}>
                <option value="any">Any of the selected tags</option>
                <option value="all">All of the selected tags</option>
              </select>
            </label>
          )}
          <h4>Exclude contacts tagged</h4>
          <div className="input-row">
            {tags.data?.map((t) => (
              <label key={t.id} className="check">
                <input type="checkbox" checked={excludeTagIds.includes(t.id)} onChange={() => toggleTag(excludeTagIds, setExcludeTagIds, t.id)} /> {t.name}
              </label>
            ))}
          </div>
          <div className="actions">
            <button onClick={() => setStep(0)}>Back</button>
            <button className="primary" onClick={() => goto(2)}>Next</button>
          </div>
        </div>
      )}

      {step === 2 && tpl && (
        <div className="split">
          <div className="card">
            <h3>Map template variables</h3>
            {tpl.variables.headerFormat && ['IMAGE', 'VIDEO', 'DOCUMENT'].includes(tpl.variables.headerFormat) && (
              <label>
                Header {tpl.variables.headerFormat.toLowerCase()} public URL
                <input value={mapping.headerMediaLink ?? ''} onChange={(e) => setMapping({ ...mapping, headerMediaLink: e.target.value })} placeholder="https://…" />
              </label>
            )}
            {tpl.variables.header.map((v) => mappingRow('header', v, `Header {{${v}}}`))}
            {tpl.variables.body.map((v) => mappingRow('body', v, `Body {{${v}}}`))}
            {tpl.variables.buttons.map((b) => mappingRow('buttons', String(b.index), `Button #${b.index + 1}`))}
            {!tpl.variables.header.length && !tpl.variables.body.length && !tpl.variables.buttons.length && !tpl.variables.headerFormat && <p className="muted">This template has no variables.</p>}
            {preview?.problems.length ? <div className="warning">{preview.problems.join('; ')}</div> : null}
            <div className="actions">
              <button onClick={() => setStep(1)}>Back</button>
              <button onClick={() => goto(2)}>Refresh preview</button>
              <button className="primary" onClick={() => goto(3)}>Next</button>
            </div>
          </div>
          <div className="card">
            <h3>Preview</h3>
            {sample ? (
              <>
                <p className="muted small">For {sample.contact.name ?? sample.contact.phone}</p>
                <div className="tpl-preview"><div className="bubble out" style={{ whiteSpace: 'pre-wrap' }}>{sample.text}</div></div>
              </>
            ) : (
              <p className="muted">No opted-in contacts in this audience to preview.</p>
            )}
          </div>
        </div>
      )}

      {step === 3 && estimate && (
        <div className="split">
          <div className="card">
            <h3>Review</h3>
            <table>
              <tbody>
                <tr><td>Recipients</td><td><strong>{estimate.recipients.toLocaleString()}</strong> opted-in contacts {estimate.excludedNotOptedIn > 0 && <span className="muted small">({estimate.excludedNotOptedIn} excluded: not opted in)</span>}</td></tr>
                <tr><td>Category</td><td>{estimate.category}</td></tr>
                <tr><td>Estimated cost</td><td><strong>{estimate.currency} {estimate.estimatedCost.toFixed(2)}</strong> <span className="muted small">(approximate, Meta bills per delivered message)</span></td></tr>
                <tr><td>Messaging tier</td><td>{estimate.tier ?? 'unknown'} {estimate.tierLimit != null && `· ${estimate.usedLast24h} used in last 24h · ${estimate.remainingToday} remaining`}</td></tr>
                <tr><td>Estimated send time</td><td>~{Math.ceil(estimate.estimatedDurationSeconds / 60)} min</td></tr>
              </tbody>
            </table>
            {estimate.byCountry.length > 0 && (
              <details style={{ margin: '10px 0' }}>
                <summary>Cost by country</summary>
                <table><tbody>{estimate.byCountry.map((c) => <tr key={c.code}><td>+{c.code}</td><td>{c.count}</td><td>× {c.rate}</td><td>{c.subtotal.toFixed(2)}</td></tr>)}</tbody></table>
              </details>
            )}
            {estimate.exceedsTier && <div className="warning">This audience exceeds what the number may send today. Contacts beyond the limit will be skipped. Consider splitting the audience or using another number.</div>}
            {estimate.recipients === 0 && <div className="error">No opted-in contacts match this audience.</div>}
            <h4>When</h4>
            <div className="input-row">
              <label className="check"><input type="radio" checked={when === 'now'} onChange={() => setWhen('now')} /> Send now</label>
              <label className="check"><input type="radio" checked={when === 'later'} onChange={() => setWhen('later')} /> Schedule</label>
              {when === 'later' && <input type="datetime-local" value={scheduledAt} onChange={(e) => setScheduledAt(e.target.value)} />}
            </div>
            <label className="check" style={{ marginTop: 12 }}>
              <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} /> I confirm these contacts opted in to receive WhatsApp messages from us.
            </label>
            <div className="actions">
              <button onClick={() => setStep(2)}>Back</button>
              <button className="primary" disabled={busy || !confirmed || estimate.recipients === 0 || (when === 'later' && !scheduledAt)} onClick={launch}>
                {busy ? 'Creating…' : when === 'now' ? `Send to ${estimate.recipients} contacts` : 'Schedule campaign'}
              </button>
            </div>
          </div>
          <div className="card">
            <h3>Send a test</h3>
            <p className="muted small">Sends this template to one number using its contact data (or fallbacks).</p>
            <div className="input-row">
              <input placeholder="+14155550123" value={testPhone} onChange={(e) => setTestPhone(e.target.value)} />
              <button onClick={testSend} disabled={!testPhone}>Send test</button>
            </div>
            {sample && <div className="tpl-preview" style={{ marginTop: 12 }}><div className="bubble out" style={{ whiteSpace: 'pre-wrap' }}>{sample.text}</div></div>}
          </div>
        </div>
      )}
    </div>
  );
}
