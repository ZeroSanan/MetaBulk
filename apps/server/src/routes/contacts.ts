import type { FastifyInstance } from 'fastify';
import { Prisma, type OptInStatus } from '@prisma/client';
import { parse as parseCsv } from 'csv-parse/sync';
import type { CountryCode } from 'libphonenumber-js';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { toE164 } from '../lib/phone.js';
import { parse, HttpError, cleanQuery } from '../lib/http.js';
import { requireAdmin } from '../plugins/auth.js';
import { audit } from '../lib/audit.js';

const optIn = z.enum(['UNKNOWN', 'OPTED_IN', 'OPTED_OUT']);

const PHONE_HEADERS = ['phone', 'phone_number', 'phonenumber', 'mobile', 'mobile_number', 'number', 'whatsapp', 'whatsapp_number', 'msisdn', 'tel', 'telephone'];
const NAME_HEADERS = ['name', 'full_name', 'fullname', 'contact_name'];
const FIRST_HEADERS = ['first_name', 'firstname', 'given_name'];
const LAST_HEADERS = ['last_name', 'lastname', 'surname', 'family_name'];
const EMAIL_HEADERS = ['email', 'e-mail', 'email_address'];
const TAG_HEADERS = ['tags', 'tag', 'labels'];
const OPTIN_HEADERS = ['opt_in', 'optin', 'opt_in_status', 'consent'];

const normHeader = (h: string) => h.trim().toLowerCase().replace(/[\s-]+/g, '_');

async function ensureTags(names: string[]): Promise<string[]> {
  const clean = [...new Set(names.map((n) => n.trim()).filter(Boolean))].slice(0, 50);
  const ids: string[] = [];
  for (const name of clean) {
    const t = await prisma.tag.upsert({ where: { name }, update: {}, create: { name } });
    ids.push(t.id);
  }
  return ids;
}

function parseOptIn(v: string | undefined): OptInStatus | null {
  if (!v) return null;
  const s = v.trim().toLowerCase();
  if (['yes', 'y', 'true', '1', 'opted_in', 'opt_in', 'optin', 'subscribed'].includes(s)) return 'OPTED_IN';
  if (['no', 'n', 'false', '0', 'opted_out', 'opt_out', 'optout', 'unsubscribed'].includes(s)) return 'OPTED_OUT';
  return null;
}

export function contactWhere(q: { search?: string; tagId?: string; optIn?: string }): Prisma.ContactWhereInput {
  const where: Prisma.ContactWhereInput = {};
  if (q.optIn) where.optInStatus = q.optIn as OptInStatus;
  if (q.tagId) where.tags = { some: { tagId: q.tagId } };
  if (q.search?.trim()) {
    const s = q.search.trim();
    const digits = s.replace(/\D/g, '');
    where.OR = [
      { name: { contains: s, mode: 'insensitive' } },
      { profileName: { contains: s, mode: 'insensitive' } },
      { email: { contains: s, mode: 'insensitive' } },
      ...(digits.length >= 3 ? [{ phone: { contains: digits } }] : []),
    ];
  }
  return where;
}

export default async function contactRoutes(app: FastifyInstance) {
  // ───────── Tags ─────────
  app.get('/api/tags', async () => {
    const tags = await prisma.tag.findMany({ orderBy: { name: 'asc' }, include: { _count: { select: { contacts: true } } } });
    return tags.map((t) => ({ id: t.id, name: t.name, color: t.color, count: t._count.contacts }));
  });
  app.post('/api/tags', async (req) => {
    const { name, color } = parse(z.object({ name: z.string().trim().min(1).max(50), color: z.string().max(20).optional() }), req.body);
    return prisma.tag.upsert({ where: { name }, update: { color }, create: { name, color } });
  });
  app.delete('/api/tags/:id', { preHandler: requireAdmin }, async (req) => {
    await prisma.tag.delete({ where: { id: (req.params as any).id } });
    return { ok: true };
  });

  // ───────── Contacts ─────────
  app.get('/api/contacts', async (req) => {
    const q = parse(
      z.object({
        search: z.string().max(100).optional(),
        tagId: z.string().optional(),
        optIn: optIn.optional(),
        page: z.coerce.number().int().min(1).default(1),
        pageSize: z.coerce.number().int().min(1).max(200).default(50),
      }),
      cleanQuery(req.query),
    );
    const where = contactWhere(q);
    const [items, total] = await Promise.all([
      prisma.contact.findMany({
        where,
        include: { tags: { include: { tag: true } } },
        orderBy: { createdAt: 'desc' },
        skip: (q.page - 1) * q.pageSize,
        take: q.pageSize,
      }),
      prisma.contact.count({ where }),
    ]);
    return { items: items.map((c) => ({ ...c, tags: c.tags.map((t) => t.tag) })), total, page: q.page, pageSize: q.pageSize };
  });

  /** Custom field keys present on contacts (for campaign variable mapping). */
  app.get('/api/contacts/fields', async () => {
    const rows = await prisma.$queryRaw<{ key: string }[]>`SELECT DISTINCT jsonb_object_keys("fields") AS key FROM "Contact" WHERE jsonb_typeof("fields") = 'object' LIMIT 200`;
    return { standard: ['name', 'first_name', 'last_name', 'phone', 'email'], custom: rows.map((r) => r.key).sort() };
  });

  const contactBody = z.object({
    phone: z.string().min(5),
    name: z.string().max(200).optional().nullable(),
    email: z.string().email().optional().nullable().or(z.literal('')),
    optInStatus: optIn.optional(),
    optInSource: z.string().max(200).optional().nullable(),
    fields: z.record(z.string()).optional(),
    tags: z.array(z.string()).optional(),
  });

  app.post('/api/contacts', async (req) => {
    const body = parse(contactBody, req.body);
    const phone = toE164(body.phone);
    if (!phone) throw new HttpError(400, 'Invalid phone number, use international format (+countrycode…)');
    if (await prisma.contact.findUnique({ where: { phone } })) throw new HttpError(409, 'A contact with this number already exists');
    const tagIds = await ensureTags(body.tags ?? []);
    const c = await prisma.contact.create({
      data: {
        phone,
        name: body.name || null,
        email: body.email || null,
        optInStatus: body.optInStatus ?? 'UNKNOWN',
        optInSource: body.optInSource ?? 'manual',
        optInAt: body.optInStatus === 'OPTED_IN' ? new Date() : null,
        fields: body.fields ?? {},
        tags: { create: tagIds.map((tagId) => ({ tagId })) },
      },
    });
    return c;
  });

  app.patch('/api/contacts/:id', async (req) => {
    const { id } = req.params as { id: string };
    const body = parse(contactBody.partial().omit({ phone: true }), req.body);
    const current = await prisma.contact.findUnique({ where: { id } });
    if (!current) throw new HttpError(404, 'Contact not found');
    const data: Prisma.ContactUpdateInput = {
      name: body.name === undefined ? undefined : body.name || null,
      email: body.email === undefined ? undefined : body.email || null,
      fields: body.fields,
      optInSource: body.optInSource ?? undefined,
    };
    if (body.optInStatus && body.optInStatus !== current.optInStatus) {
      data.optInStatus = body.optInStatus;
      if (body.optInStatus === 'OPTED_IN') Object.assign(data, { optInAt: new Date(), optedOutAt: null, optInSource: body.optInSource ?? `manual by ${req.user!.email}` });
      if (body.optInStatus === 'OPTED_OUT') Object.assign(data, { optedOutAt: new Date(), optInSource: body.optInSource ?? `manual by ${req.user!.email}` });
    }
    if (body.tags) {
      const tagIds = await ensureTags(body.tags);
      data.tags = { deleteMany: {}, create: tagIds.map((tagId) => ({ tagId })) };
    }
    const c = await prisma.contact.update({ where: { id }, data, include: { tags: { include: { tag: true } } } });
    return { ...c, tags: c.tags.map((t) => t.tag) };
  });

  app.delete('/api/contacts/:id', { preHandler: requireAdmin }, async (req) => {
    const { id } = req.params as { id: string };
    await prisma.contact.delete({ where: { id } });
    await audit(req, 'contact.delete', { id });
    return { ok: true };
  });

  /** Bulk tag / opt-in changes on selected contacts or on everything matching a filter. */
  app.post('/api/contacts/bulk', async (req) => {
    const body = parse(
      z.object({
        ids: z.array(z.string()).max(5000).optional(),
        filter: z.object({ search: z.string().optional(), tagId: z.string().optional(), optIn: optIn.optional() }).optional(),
        addTags: z.array(z.string()).optional(),
        removeTagIds: z.array(z.string()).optional(),
        optInStatus: optIn.optional(),
        delete: z.boolean().optional(),
      }),
      req.body,
    );
    const where: Prisma.ContactWhereInput = body.ids ? { id: { in: body.ids } } : body.filter ? contactWhere(body.filter) : { id: { in: [] } };
    const ids = (await prisma.contact.findMany({ where, select: { id: true } })).map((c) => c.id);
    if (body.delete) {
      if (req.user!.role !== 'ADMIN') throw new HttpError(403, 'Only admins can delete contacts');
      await prisma.contact.deleteMany({ where: { id: { in: ids } } });
      await audit(req, 'contact.bulk_delete', { count: ids.length });
      return { affected: ids.length };
    }
    if (body.addTags?.length) {
      const tagIds = await ensureTags(body.addTags);
      for (const tagId of tagIds) {
        await prisma.contactTag.createMany({ data: ids.map((contactId) => ({ contactId, tagId })), skipDuplicates: true });
      }
    }
    if (body.removeTagIds?.length) await prisma.contactTag.deleteMany({ where: { contactId: { in: ids }, tagId: { in: body.removeTagIds } } });
    if (body.optInStatus) {
      const now = new Date();
      await prisma.contact.updateMany({
        where: { id: { in: ids } },
        data: {
          optInStatus: body.optInStatus,
          optInSource: `bulk by ${req.user!.email}`,
          ...(body.optInStatus === 'OPTED_IN' ? { optInAt: now, optedOutAt: null } : body.optInStatus === 'OPTED_OUT' ? { optedOutAt: now } : {}),
        },
      });
      await audit(req, 'contact.bulk_opt_in', { count: ids.length, status: body.optInStatus });
    }
    return { affected: ids.length };
  });

  /**
   * CSV import. Columns are auto-detected (phone/name/email/tags/opt_in); every other column is stored
   * as a custom field usable in campaign variables. Contacts are deduplicated by E.164 number.
   * An import never overrides an existing OPTED_OUT status.
   */
  app.post('/api/contacts/import', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req) => {
    const parts = req.parts({ limits: { fileSize: 20 * 1024 * 1024, files: 1 } });
    const opts: Record<string, string> = {};
    let csv: Buffer | null = null;
    for await (const part of parts) {
      if (part.type === 'file') csv = await part.toBuffer();
      else opts[part.fieldname] = String(part.value);
    }
    if (!csv) throw new HttpError(400, 'Upload a CSV file');
    const o = parse(
      z.object({
        tags: z.string().optional(),
        optInStatus: optIn.default('UNKNOWN'),
        optInSource: z.string().max(200).optional(),
        defaultCountry: z.string().length(2).toUpperCase().optional().or(z.literal('')),
        updateExisting: z.enum(['true', 'false']).default('true'),
      }),
      opts,
    );

    let rows: Record<string, string>[];
    try {
      rows = parseCsv(csv, { columns: (h: string[]) => h.map(normHeader), skip_empty_lines: true, trim: true, bom: true, relax_column_count: true });
    } catch (err) {
      throw new HttpError(400, `Could not parse CSV: ${(err as Error).message}`);
    }
    if (!rows.length) throw new HttpError(400, 'CSV is empty');
    if (rows.length > 200_000) throw new HttpError(400, 'Max 200,000 rows per import');
    const headers = Object.keys(rows[0]);
    const find = (cands: string[]) => headers.find((h) => cands.includes(h));
    const phoneCol = find(PHONE_HEADERS);
    if (!phoneCol) throw new HttpError(400, `No phone column found. Name one of the columns: ${PHONE_HEADERS.slice(0, 4).join(', ')}`);
    const nameCol = find(NAME_HEADERS);
    const firstCol = find(FIRST_HEADERS);
    const lastCol = find(LAST_HEADERS);
    const emailCol = find(EMAIL_HEADERS);
    const tagCol = find(TAG_HEADERS);
    const optCol = find(OPTIN_HEADERS);
    const known = new Set([phoneCol, nameCol, emailCol, tagCol, optCol].filter(Boolean) as string[]);

    const globalTagIds = await ensureTags((o.tags ?? '').split(','));
    const source = o.optInSource || `csv import ${new Date().toISOString().slice(0, 10)}`;
    const country = (o.defaultCountry || undefined) as CountryCode | undefined;

    const invalid: { row: number; value: string }[] = [];
    const byPhone = new Map<string, { name?: string; email?: string; fields: Record<string, string>; tags: string[]; optIn: OptInStatus | null }>();
    let duplicatesInFile = 0;
    rows.forEach((r, i) => {
      const phone = toE164(r[phoneCol] ?? '', country);
      if (!phone) {
        invalid.push({ row: i + 2, value: r[phoneCol] ?? '' });
        return;
      }
      const fields: Record<string, string> = {};
      for (const h of headers) if (!known.has(h) && r[h]) fields[h] = r[h];
      const name = r[nameCol ?? ''] || [r[firstCol ?? ''], r[lastCol ?? '']].filter(Boolean).join(' ') || undefined;
      const entry = {
        name,
        email: r[emailCol ?? ''] || undefined,
        fields,
        tags: (r[tagCol ?? ''] ?? '').split(/[,;|]/).map((t) => t.trim()).filter(Boolean),
        optIn: parseOptIn(r[optCol ?? '']),
      };
      if (byPhone.has(phone)) {
        duplicatesInFile++;
        const prev = byPhone.get(phone)!;
        byPhone.set(phone, { ...prev, ...Object.fromEntries(Object.entries(entry).filter(([, v]) => v)), fields: { ...prev.fields, ...fields }, tags: [...prev.tags, ...entry.tags] });
      } else byPhone.set(phone, entry);
    });

    // Per-row tag names → ids
    const rowTagNames = new Set<string>();
    byPhone.forEach((v) => v.tags.forEach((t) => rowTagNames.add(t)));
    const rowTagIds = new Map<string, string>();
    for (const name of rowTagNames) rowTagIds.set(name, (await ensureTags([name]))[0]);

    let created = 0;
    let updated = 0;
    let keptOptOut = 0;
    const entries = [...byPhone.entries()];
    const now = new Date();
    for (let i = 0; i < entries.length; i += 1000) {
      const batch = entries.slice(i, i + 1000);
      const existing = await prisma.contact.findMany({ where: { phone: { in: batch.map(([p]) => p) } } });
      const exMap = new Map(existing.map((c) => [c.phone, c]));
      const toCreate: Prisma.ContactCreateManyInput[] = [];
      const ops: Prisma.PrismaPromise<unknown>[] = [];
      for (const [phone, e] of batch) {
        const status = e.optIn ?? o.optInStatus;
        const ex = exMap.get(phone);
        if (!ex) {
          toCreate.push({
            phone,
            name: e.name,
            email: e.email,
            fields: e.fields,
            optInStatus: status,
            optInSource: source,
            optInAt: status === 'OPTED_IN' ? now : null,
            optedOutAt: status === 'OPTED_OUT' ? now : null,
          });
        } else if (o.updateExisting === 'true') {
          const data: Prisma.ContactUpdateInput = {
            name: e.name ?? undefined,
            email: e.email ?? undefined,
            fields: { ...((ex.fields as object) ?? {}), ...e.fields },
          };
          if (ex.optInStatus === 'OPTED_OUT' && status !== 'OPTED_OUT') keptOptOut++;
          else if (status !== 'UNKNOWN' && status !== ex.optInStatus) {
            Object.assign(data, { optInStatus: status, optInSource: source, ...(status === 'OPTED_IN' ? { optInAt: now } : { optedOutAt: now }) });
          }
          ops.push(prisma.contact.update({ where: { id: ex.id }, data }));
          updated++;
        }
      }
      if (toCreate.length) {
        const r = await prisma.contact.createMany({ data: toCreate, skipDuplicates: true });
        created += r.count;
      }
      if (ops.length) await prisma.$transaction(ops);
      // Tags
      const ids = await prisma.contact.findMany({ where: { phone: { in: batch.map(([p]) => p) } }, select: { id: true, phone: true } });
      const idMap = new Map(ids.map((c) => [c.phone, c.id]));
      const links: { contactId: string; tagId: string }[] = [];
      for (const [phone, e] of batch) {
        const contactId = idMap.get(phone);
        if (!contactId) continue;
        for (const tagId of globalTagIds) links.push({ contactId, tagId });
        for (const t of e.tags) links.push({ contactId, tagId: rowTagIds.get(t)! });
      }
      if (links.length) await prisma.contactTag.createMany({ data: links, skipDuplicates: true });
    }

    await audit(req, 'contact.import', { rows: rows.length, created, updated, invalid: invalid.length });
    return {
      rows: rows.length,
      created,
      updated,
      duplicatesInFile,
      invalid: invalid.length,
      invalidSamples: invalid.slice(0, 20),
      keptOptOut,
      detectedColumns: { phone: phoneCol, name: nameCol ?? (firstCol ? `${firstCol}+${lastCol ?? ''}` : null), email: emailCol, tags: tagCol, optIn: optCol, custom: headers.filter((h) => !known.has(h) && h !== firstCol && h !== lastCol) },
    };
  });
}
