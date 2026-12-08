import { getMetaSettings } from './settings.js';

/** Overridable for tests / local mock servers. */
const GRAPH = process.env.META_GRAPH_BASE ?? 'https://graph.facebook.com';

export class MetaApiError extends Error {
  constructor(
    message: string,
    public httpStatus: number,
    public code?: number,
    public subcode?: number,
    public details?: string,
    public fbtraceId?: string,
  ) {
    super(message);
    this.name = 'MetaApiError';
  }

  /** Transient errors worth retrying with backoff. */
  get retryable(): boolean {
    if (this.httpStatus === 429 || this.httpStatus >= 500) return true;
    return RETRYABLE_CODES.has(this.code ?? -1);
  }

  /** Errors that mean the whole account/number is unusable: pause campaigns instead of failing each recipient. */
  get accountLevel(): boolean {
    return ACCOUNT_LEVEL_CODES.has(this.code ?? -1);
  }
}

// https://developers.facebook.com/docs/whatsapp/cloud-api/support/error-codes
const RETRYABLE_CODES = new Set([
  1, 2, // API unknown / service temporarily unavailable
  4, // app-level rate limit
  80007, // WABA rate limit
  130429, // throughput rate limit hit
  131000, // something went wrong
  131016, // service unavailable
  131056, // pair rate limit (too many messages to same user)
  133004, // server temporarily unavailable
]);
const ACCOUNT_LEVEL_CODES = new Set([
  190, // access token expired/invalid
  10, 200, // permission errors
  131031, // business account locked
  131042, // payment issue
  368, // temporarily blocked for policy violations
]);
/** Meta says the user has stopped marketing messages: treat as opt-out. */
export const META_CODE_USER_STOPPED_MARKETING = 131050;
/** Outside 24h window / re-engagement required. */
export const META_CODE_REENGAGEMENT = 131047;

async function token(): Promise<{ token: string; version: string }> {
  const s = await getMetaSettings();
  if (!s.accessToken) throw new MetaApiError('Meta access token is not configured (Settings)', 400);
  return { token: s.accessToken, version: s.graphApiVersion };
}

async function parseError(res: Response): Promise<MetaApiError> {
  let body: any = null;
  try {
    body = await res.json();
  } catch {
    /* non-JSON */
  }
  const e = body?.error ?? {};
  return new MetaApiError(
    e.error_user_msg || e.message || `Graph API HTTP ${res.status}`,
    res.status,
    e.code,
    e.error_subcode,
    e.error_data?.details,
    e.fbtrace_id,
  );
}

export async function graph<T = any>(
  path: string,
  opts: { method?: string; body?: unknown; form?: FormData; query?: Record<string, string> } = {},
): Promise<T> {
  const { token: t, version } = await token();
  const url = new URL(`${GRAPH}/${version}/${path.replace(/^\//, '')}`);
  for (const [k, v] of Object.entries(opts.query ?? {})) url.searchParams.set(k, v);
  const headers: Record<string, string> = { Authorization: `Bearer ${t}` };
  let body: BodyInit | undefined;
  if (opts.form) body = opts.form;
  else if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(opts.body);
  }
  let res: Response;
  try {
    res = await fetch(url, { method: opts.method ?? (body ? 'POST' : 'GET'), headers, body, signal: AbortSignal.timeout(30_000) });
  } catch (err) {
    throw new MetaApiError(`Network error calling Graph API: ${(err as Error).message}`, 503);
  }
  if (!res.ok) throw await parseError(res);
  return (await res.json()) as T;
}

// ───────────── Messages ─────────────

export interface SendResult {
  wamid: string;
  waId?: string;
}

export async function sendMessage(phoneNumberId: string, payload: Record<string, unknown>): Promise<SendResult> {
  const res = await graph<{ messages: { id: string }[]; contacts?: { wa_id: string }[] }>(`${phoneNumberId}/messages`, {
    body: { messaging_product: 'whatsapp', recipient_type: 'individual', ...payload },
  });
  return { wamid: res.messages[0].id, waId: res.contacts?.[0]?.wa_id };
}

export async function markAsRead(phoneNumberId: string, wamid: string): Promise<void> {
  await graph(`${phoneNumberId}/messages`, {
    body: { messaging_product: 'whatsapp', status: 'read', message_id: wamid },
  });
}

// ───────────── Media ─────────────

export async function uploadMedia(phoneNumberId: string, data: Buffer, mimeType: string, fileName: string): Promise<string> {
  const form = new FormData();
  form.append('messaging_product', 'whatsapp');
  form.append('type', mimeType);
  form.append('file', new Blob([new Uint8Array(data)], { type: mimeType }), fileName);
  const res = await graph<{ id: string }>(`${phoneNumberId}/media`, { form });
  return res.id;
}

export async function getMediaInfo(mediaId: string) {
  return graph<{ url: string; mime_type: string; sha256: string; file_size: number; id: string }>(mediaId);
}

export async function downloadMediaUrl(url: string): Promise<Buffer> {
  const { token: t } = await token();
  const res = await fetch(url, { headers: { Authorization: `Bearer ${t}` }, signal: AbortSignal.timeout(120_000) });
  if (!res.ok) throw await parseError(res);
  return Buffer.from(await res.arrayBuffer());
}

// ───────────── Account ─────────────

export interface MetaPhoneNumber {
  id: string;
  display_phone_number: string;
  verified_name?: string;
  quality_rating?: string;
  messaging_limit_tier?: string;
}

export async function listPhoneNumbers(wabaId: string): Promise<MetaPhoneNumber[]> {
  try {
    const r = await graph<{ data: MetaPhoneNumber[] }>(`${wabaId}/phone_numbers`, {
      query: { fields: 'id,display_phone_number,verified_name,quality_rating,messaging_limit_tier', limit: '100' },
    });
    return r.data;
  } catch (err) {
    // Older API versions may not expose messaging_limit_tier
    if (err instanceof MetaApiError && err.code === 100) {
      const r = await graph<{ data: MetaPhoneNumber[] }>(`${wabaId}/phone_numbers`, {
        query: { fields: 'id,display_phone_number,verified_name,quality_rating', limit: '100' },
      });
      return r.data;
    }
    throw err;
  }
}

export interface MetaTemplate {
  id: string;
  name: string;
  language: string;
  category: string;
  status: string;
  parameter_format?: string;
  components: any[];
}

export async function listTemplates(wabaId: string): Promise<MetaTemplate[]> {
  const out: MetaTemplate[] = [];
  let after: string | undefined;
  for (let page = 0; page < 50; page++) {
    const query: Record<string, string> = {
      fields: 'id,name,language,category,status,components,parameter_format',
      limit: '100',
    };
    if (after) query.after = after;
    const r = await graph<{ data: MetaTemplate[]; paging?: { cursors?: { after?: string }; next?: string } }>(
      `${wabaId}/message_templates`,
      { query },
    );
    out.push(...r.data);
    if (!r.paging?.next || !r.paging.cursors?.after) break;
    after = r.paging.cursors.after;
  }
  return out;
}
