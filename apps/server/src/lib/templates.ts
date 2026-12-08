/**
 * Helpers for WhatsApp message templates: find placeholders, render a preview, and
 * build the `components` array for the send API. Supports positional ({{1}}) and
 * named ({{first_name}}) parameters.
 */

export interface TemplateLike {
  name: string;
  language: string;
  parameterFormat: string;
  components: any;
}

export interface TemplateVariables {
  headerFormat: string | null; // TEXT | IMAGE | VIDEO | DOCUMENT | LOCATION | null
  header: string[];
  body: string[];
  buttons: { index: number; type: string; vars: string[] }[];
}

export interface TemplateValues {
  header?: Record<string, string>;
  body?: Record<string, string>;
  buttons?: Record<string, string>; // key: button index
  headerMediaLink?: string;
  headerMediaId?: string;
  headerFileName?: string;
}

const VAR_RE = /\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g;

export function placeholders(text: string | undefined | null): string[] {
  if (!text) return [];
  const out: string[] = [];
  for (const m of text.matchAll(VAR_RE)) if (!out.includes(m[1])) out.push(m[1]);
  return out;
}

function comps(t: TemplateLike): any[] {
  return Array.isArray(t.components) ? t.components : [];
}

export function extractVariables(t: TemplateLike): TemplateVariables {
  const header = comps(t).find((c) => c.type === 'HEADER');
  const body = comps(t).find((c) => c.type === 'BODY');
  const buttons = comps(t).find((c) => c.type === 'BUTTONS');
  return {
    headerFormat: header?.format ?? null,
    header: header?.format === 'TEXT' ? placeholders(header.text) : [],
    body: placeholders(body?.text),
    buttons: (buttons?.buttons ?? [])
      .map((b: any, index: number) => ({ index, type: b.type, vars: b.type === 'URL' ? placeholders(b.url) : [] }))
      .filter((b: any) => b.vars.length > 0),
  };
}

function fill(text: string, values: Record<string, string> = {}): string {
  return text.replace(VAR_RE, (_m, k) => values[k] ?? `{{${k}}}`);
}

/** Plain-text rendering used for previews and for storing the sent message body. */
export function renderTemplateText(t: TemplateLike, v: TemplateValues = {}): string {
  const parts: string[] = [];
  for (const c of comps(t)) {
    if (c.type === 'HEADER' && c.format === 'TEXT') parts.push(`*${fill(c.text ?? '', v.header)}*`);
    else if (c.type === 'HEADER' && c.format) parts.push(`[${String(c.format).toLowerCase()}]`);
    else if (c.type === 'BODY') parts.push(fill(c.text ?? '', v.body));
    else if (c.type === 'FOOTER') parts.push(`_${c.text ?? ''}_`);
    else if (c.type === 'BUTTONS') parts.push((c.buttons ?? []).map((b: any) => `[${b.text}]`).join(' '));
  }
  return parts.filter(Boolean).join('\n\n');
}

function textParams(names: string[], values: Record<string, string> | undefined, named: boolean) {
  return names.map((n) => {
    const text = values?.[n];
    if (text === undefined || text === '') throw new Error(`Missing value for template variable {{${n}}}`);
    return named ? { type: 'text', parameter_name: n, text } : { type: 'text', text };
  });
}

/** Builds the API `template` object. Throws on missing variables. */
export function buildTemplatePayload(t: TemplateLike, v: TemplateValues = {}) {
  const vars = extractVariables(t);
  const named = t.parameterFormat === 'NAMED';
  const components: any[] = [];

  if (vars.headerFormat === 'TEXT' && vars.header.length) {
    components.push({ type: 'header', parameters: textParams(vars.header, v.header, named) });
  } else if (vars.headerFormat && ['IMAGE', 'VIDEO', 'DOCUMENT'].includes(vars.headerFormat)) {
    const kind = vars.headerFormat.toLowerCase();
    if (!v.headerMediaLink && !v.headerMediaId) throw new Error(`Template header needs a ${kind} (link or media id)`);
    const media: any = v.headerMediaId ? { id: v.headerMediaId } : { link: v.headerMediaLink };
    if (kind === 'document' && v.headerFileName) media.filename = v.headerFileName;
    components.push({ type: 'header', parameters: [{ type: kind, [kind]: media }] });
  }
  if (vars.body.length) components.push({ type: 'body', parameters: textParams(vars.body, v.body, named) });
  for (const b of vars.buttons) {
    const text = v.buttons?.[String(b.index)];
    if (!text) throw new Error(`Missing value for URL button #${b.index + 1}`);
    components.push({ type: 'button', sub_type: 'url', index: String(b.index), parameters: [{ type: 'text', text }] });
  }

  return {
    name: t.name,
    language: { code: t.language },
    ...(components.length ? { components } : {}),
  };
}
