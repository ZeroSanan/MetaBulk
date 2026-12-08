import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { get } from '../api';
import type { Template, TemplateValues } from '../types';
import TemplatePreview from './TemplatePreview';

/** Pick an approved template and fill its variables with literal values (used in the inbox). */
export default function TemplateSendForm({
  onSubmit,
  busy,
  submitLabel = 'Send template',
  defaults,
}: {
  onSubmit: (templateId: string, values: TemplateValues) => void;
  busy?: boolean;
  submitLabel?: string;
  defaults?: Record<string, string>;
}) {
  const templates = useQuery({ queryKey: ['templates', 'APPROVED'], queryFn: () => get<Template[]>('/api/templates?status=APPROVED') });
  const [templateId, setTemplateId] = useState('');
  const [values, setValues] = useState<TemplateValues>({});
  const tpl = useMemo(() => templates.data?.find((t) => t.id === templateId), [templates.data, templateId]);

  const set = (section: 'header' | 'body' | 'buttons', key: string, v: string) =>
    setValues((prev) => ({ ...prev, [section]: { ...(prev[section] ?? {}), [key]: v } }));

  const pick = (id: string) => {
    setTemplateId(id);
    const t = templates.data?.find((x) => x.id === id);
    // Prefill obvious variables (e.g. {{name}} / {{1}} → contact name)
    const body: Record<string, string> = {};
    if (t && defaults) for (const v of t.variables.body) if (defaults[v]) body[v] = defaults[v];
    setValues({ body });
  };

  if (templates.isLoading) return <p className="muted">Loading templates…</p>;
  if (!templates.data?.length) return <p className="muted">No approved templates. An admin can sync templates from Meta on the Templates page.</p>;

  return (
    <div className="tpl-form">
      <div className="tpl-form-fields">
        <label>
          Template
          <select value={templateId} onChange={(e) => pick(e.target.value)}>
            <option value="">Choose…</option>
            {templates.data.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name} ({t.language}) · {t.category.toLowerCase()}
              </option>
            ))}
          </select>
        </label>
        {tpl && (
          <>
            {tpl.variables.headerFormat && ['IMAGE', 'VIDEO', 'DOCUMENT'].includes(tpl.variables.headerFormat) && (
              <label>
                Header {tpl.variables.headerFormat.toLowerCase()} URL (public https link)
                <input value={values.headerMediaLink ?? ''} onChange={(e) => setValues({ ...values, headerMediaLink: e.target.value })} placeholder="https://…" />
              </label>
            )}
            {tpl.variables.header.map((v) => (
              <label key={`h${v}`}>
                Header {`{{${v}}}`}
                <input value={values.header?.[v] ?? ''} onChange={(e) => set('header', v, e.target.value)} />
              </label>
            ))}
            {tpl.variables.body.map((v) => (
              <label key={`b${v}`}>
                Body {`{{${v}}}`}
                <input value={values.body?.[v] ?? ''} onChange={(e) => set('body', v, e.target.value)} />
              </label>
            ))}
            {tpl.variables.buttons.map((b) => (
              <label key={`btn${b.index}`}>
                URL button #{b.index + 1} suffix
                <input value={values.buttons?.[String(b.index)] ?? ''} onChange={(e) => set('buttons', String(b.index), e.target.value)} />
              </label>
            ))}
            <button className="primary" disabled={busy} onClick={() => onSubmit(tpl.id, values)}>
              {busy ? 'Sending…' : submitLabel}
            </button>
          </>
        )}
      </div>
      {tpl && <TemplatePreview template={tpl} values={values} />}
    </div>
  );
}
