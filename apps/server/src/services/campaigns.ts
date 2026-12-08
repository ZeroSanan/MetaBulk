import type { Contact, Prisma, Template } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { callingCode } from '../lib/phone.js';
import { DEFAULT_PRICING, rateFor, TIER_LIMITS } from '../lib/pricing.js';
import { extractVariables, type TemplateValues } from '../lib/templates.js';
import { getSettingsRow } from '../lib/settings.js';

export const audienceSchema = z.object({
  tagIds: z.array(z.string()).default([]),
  tagMode: z.enum(['any', 'all']).default('any'),
  excludeTagIds: z.array(z.string()).default([]),
});
export type Audience = z.infer<typeof audienceSchema>;

const varSource = z.object({
  source: z.enum(['field', 'static']),
  value: z.string().max(1000),
  fallback: z.string().max(1000).optional(),
});
export const mappingSchema = z.object({
  header: z.record(varSource).default({}),
  body: z.record(varSource).default({}),
  buttons: z.record(varSource).default({}),
  headerMediaLink: z.string().url().optional(),
  headerFileName: z.string().max(200).optional(),
});
export type VariableMapping = z.infer<typeof mappingSchema>;

/** Campaigns only ever target OPTED_IN contacts. */
export function audienceWhere(a: Audience): Prisma.ContactWhereInput {
  const and: Prisma.ContactWhereInput[] = [{ optInStatus: 'OPTED_IN' }];
  if (a.tagIds.length) {
    if (a.tagMode === 'all') for (const tagId of a.tagIds) and.push({ tags: { some: { tagId } } });
    else and.push({ tags: { some: { tagId: { in: a.tagIds } } } });
  }
  if (a.excludeTagIds.length) and.push({ tags: { none: { tagId: { in: a.excludeTagIds } } } });
  return { AND: and };
}

/** Resolves a contact field reference such as "name", "first_name", "phone", "fields.city". */
export function contactField(c: Pick<Contact, 'name' | 'profileName' | 'phone' | 'email' | 'fields'>, ref: string): string {
  const fields = (c.fields ?? {}) as Record<string, unknown>;
  const name = c.name || c.profileName || '';
  switch (ref) {
    case 'name':
      return name;
    case 'first_name':
      return String(fields.first_name ?? name.split(/\s+/)[0] ?? '');
    case 'last_name':
      return String(fields.last_name ?? name.split(/\s+/).slice(1).join(' ') ?? '');
    case 'phone':
      return c.phone;
    case 'email':
      return c.email ?? '';
    default: {
      const key = ref.startsWith('fields.') ? ref.slice(7) : ref;
      const v = fields[key];
      return v === undefined || v === null ? '' : String(v);
    }
  }
}

export function resolveValues(mapping: VariableMapping, contact: Parameters<typeof contactField>[0]): TemplateValues {
  const resolve = (m: Record<string, z.infer<typeof varSource>>) =>
    Object.fromEntries(
      Object.entries(m).map(([k, v]) => {
        const raw = v.source === 'static' ? v.value : contactField(contact, v.value);
        // WhatsApp rejects params with newlines/tabs or >4 consecutive spaces
        const clean = raw.replace(/[\n\t]+/g, ' ').replace(/ {4,}/g, '   ').trim();
        return [k, clean || v.fallback || ''];
      }),
    );
  return {
    header: resolve(mapping.header),
    body: resolve(mapping.body),
    buttons: resolve(mapping.buttons),
    headerMediaLink: mapping.headerMediaLink,
    headerFileName: mapping.headerFileName,
  };
}

/** Returns a list of problems if the mapping doesn't cover every template variable. */
export function validateMapping(tpl: Template, mapping: VariableMapping): string[] {
  const vars = extractVariables(tpl);
  const problems: string[] = [];
  for (const v of vars.header) if (!mapping.header[v]?.value) problems.push(`Header {{${v}}} is not mapped`);
  for (const v of vars.body) if (!mapping.body[v]?.value) problems.push(`Body {{${v}}} is not mapped`);
  for (const b of vars.buttons) if (!mapping.buttons[String(b.index)]?.value) problems.push(`URL button #${b.index + 1} is not mapped`);
  if (vars.headerFormat && ['IMAGE', 'VIDEO', 'DOCUMENT'].includes(vars.headerFormat) && !mapping.headerMediaLink) {
    problems.push(`Header ${vars.headerFormat.toLowerCase()} link is required`);
  }
  return problems;
}

/** Unique customers this number sent business-initiated (template) messages to in the last 24h. */
export async function uniqueRecipientsLast24h(phoneNumberRowId: string): Promise<number> {
  const rows = await prisma.$queryRaw<{ n: bigint }[]>`
    SELECT COUNT(DISTINCT c."contactId") AS n
    FROM "Message" m JOIN "Conversation" c ON c.id = m."conversationId"
    WHERE m."phoneNumberId" = ${phoneNumberRowId} AND m.direction = 'OUTBOUND' AND m.type = 'template'
      AND m.status <> 'FAILED' AND m."timestamp" > now() - interval '24 hours'`;
  return Number(rows[0]?.n ?? 0);
}

export function tierLimit(tier: string | null | undefined): number | null {
  if (!tier) return null;
  return TIER_LIMITS[tier] ?? null;
}

export async function estimateCampaign(phoneNumberRowId: string, templateId: string, audience: Audience) {
  const [number, tpl, settings] = await Promise.all([
    prisma.phoneNumber.findUnique({ where: { id: phoneNumberRowId } }),
    prisma.template.findUnique({ where: { id: templateId } }),
    getSettingsRow(),
  ]);
  if (!number) throw new Error('Sender number not found');
  if (!tpl) throw new Error('Template not found');

  const where = audienceWhere(audience);
  const contacts = await prisma.contact.findMany({ where, select: { phone: true } });
  const totalMatchingTagsAnyStatus = await prisma.contact.count({ where: { AND: (where.AND as Prisma.ContactWhereInput[]).slice(1) } });

  const pricing = (settings.pricing as Record<string, Record<string, number>> | null) ?? DEFAULT_PRICING;
  const byCountry = new Map<string, { count: number; rate: number }>();
  let cost = 0;
  for (const c of contacts) {
    const cc = callingCode(c.phone);
    const key = cc && pricing[cc] ? cc : 'default';
    const rate = rateFor(pricing, cc, tpl.category);
    cost += rate;
    const e = byCountry.get(key) ?? { count: 0, rate };
    e.count++;
    byCountry.set(key, e);
  }
  const limit = tierLimit(number.messagingTier);
  const used = await uniqueRecipientsLast24h(number.id);
  const remaining = limit === null ? null : Math.max(0, limit - used);
  const sendSeconds = Math.ceil(contacts.length / Math.max(1, number.sendRatePerSec));

  return {
    recipients: contacts.length,
    excludedNotOptedIn: totalMatchingTagsAnyStatus - contacts.length,
    category: tpl.category,
    currency: settings.pricingCurrency,
    estimatedCost: Math.round(cost * 10000) / 10000,
    byCountry: [...byCountry.entries()].map(([code, v]) => ({ code, count: v.count, rate: v.rate, subtotal: Math.round(v.count * v.rate * 10000) / 10000 })).sort((a, b) => b.count - a.count),
    tier: number.messagingTier,
    tierLimit: limit === Number.POSITIVE_INFINITY ? null : limit,
    usedLast24h: used,
    remainingToday: remaining === Number.POSITIVE_INFINITY ? null : remaining,
    exceedsTier: remaining !== null && Number.isFinite(remaining) && contacts.length > remaining,
    estimatedDurationSeconds: sendSeconds,
  };
}

export async function campaignStats(campaignId: string) {
  const groups = await prisma.campaignRecipient.groupBy({ by: ['state'], where: { campaignId }, _count: { _all: true } });
  const s: Record<string, number> = { PENDING: 0, QUEUED: 0, SENT: 0, DELIVERED: 0, READ: 0, FAILED: 0, SKIPPED: 0 };
  for (const g of groups) s[g.state] = g._count._all;
  const total = Object.values(s).reduce((a, b) => a + b, 0);
  return {
    total,
    pending: s.PENDING + s.QUEUED,
    // "sent" counts everything accepted by Meta (including later delivered/read)
    sent: s.SENT + s.DELIVERED + s.READ,
    delivered: s.DELIVERED + s.READ,
    read: s.READ,
    failed: s.FAILED,
    skipped: s.SKIPPED,
  };
}
