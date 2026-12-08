import type { Template, TemplateValues } from './types';

const VAR_RE = /\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g;
const fill = (text: string, values: Record<string, string> = {}) => text.replace(VAR_RE, (_m, k) => values[k] || `{{${k}}}`);

/** Client-side mirror of the server's template renderer, for live previews. */
export function renderTemplate(t: Template, v: TemplateValues = {}) {
  const header = t.components.find((c) => c.type === 'HEADER');
  const body = t.components.find((c) => c.type === 'BODY');
  const footer = t.components.find((c) => c.type === 'FOOTER');
  const buttons = t.components.find((c) => c.type === 'BUTTONS');
  return {
    header: header ? (header.format === 'TEXT' ? fill(header.text ?? '', v.header) : `[${String(header.format).toLowerCase()}]`) : null,
    headerMedia: header && header.format !== 'TEXT' ? String(header.format).toLowerCase() : null,
    body: body ? fill(body.text ?? '', v.body) : '',
    footer: footer?.text ?? null,
    buttons: ((buttons?.buttons ?? []) as any[]).map((b) => String(b.text)) as string[],
  };
}

export function contactName(c: { name: string | null; profileName: string | null; phone: string }) {
  return c.name || c.profileName || c.phone;
}

export function initials(name: string) {
  const parts = name.replace(/[^\p{L}\p{N} ]/gu, '').trim().split(/\s+/);
  return ((parts[0]?.[0] ?? '#') + (parts[1]?.[0] ?? '')).toUpperCase();
}

export function formatTime(iso: string | null) {
  if (!iso) return '';
  const d = new Date(iso);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const diff = (now.getTime() - d.getTime()) / 86400000;
  if (diff < 6) return d.toLocaleDateString([], { weekday: 'short' });
  return d.toLocaleDateString();
}

export function formatBytes(n: number | null | undefined) {
  if (!n) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** WhatsApp-style formatting: *bold*, _italic_, ~strike~, ```mono```. Returns safe React-ready segments. */
export function waFormat(text: string): { t: string; b?: boolean; i?: boolean; s?: boolean; m?: boolean }[] {
  const out: { t: string; b?: boolean; i?: boolean; s?: boolean; m?: boolean }[] = [];
  const re = /```([\s\S]+?)```|\*([^*\n]+)\*|_([^_\n]+)_|~([^~\n]+)~/g;
  let last = 0;
  for (const m of text.matchAll(re)) {
    if (m.index! > last) out.push({ t: text.slice(last, m.index) });
    if (m[1]) out.push({ t: m[1], m: true });
    else if (m[2]) out.push({ t: m[2], b: true });
    else if (m[3]) out.push({ t: m[3], i: true });
    else if (m[4]) out.push({ t: m[4], s: true });
    last = m.index! + m[0].length;
  }
  if (last < text.length) out.push({ t: text.slice(last) });
  return out;
}
