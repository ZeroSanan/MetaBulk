import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { requireAdmin } from '../plugins/auth.js';
import { getSettingsRow } from '../lib/settings.js';
import { listPhoneNumbers } from '../lib/meta.js';
import { parse, HttpError } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { toSendError } from '../services/outbound.js';

const numberBody = z.object({
  phoneNumberId: z.string().regex(/^\d+$/, 'phone_number_id is numeric'),
  displayNumber: z.string().min(3).max(30),
  label: z.string().max(60).optional().nullable(),
  messagingTier: z.string().max(30).optional().nullable(),
  sendRatePerSec: z.number().int().min(1).max(1000).optional(),
  active: z.boolean().optional(),
});

export default async function numberRoutes(app: FastifyInstance) {
  app.get('/api/numbers', async () => {
    const numbers = await prisma.phoneNumber.findMany({ orderBy: { createdAt: 'asc' } });
    const unread = await prisma.conversation.groupBy({ by: ['phoneNumberId'], _sum: { unreadCount: true } });
    const map = new Map(unread.map((u) => [u.phoneNumberId, u._sum.unreadCount ?? 0]));
    return numbers.map((n) => ({ ...n, unread: map.get(n.id) ?? 0 }));
  });

  app.post('/api/numbers', { preHandler: requireAdmin }, async (req) => {
    const body = parse(numberBody, req.body);
    if (await prisma.phoneNumber.findUnique({ where: { phoneNumberId: body.phoneNumberId } })) {
      throw new HttpError(409, 'This phone_number_id already exists');
    }
    const n = await prisma.phoneNumber.create({ data: body });
    await audit(req, 'number.create', { phoneNumberId: n.phoneNumberId });
    return n;
  });

  app.patch('/api/numbers/:id', { preHandler: requireAdmin }, async (req) => {
    const { id } = req.params as { id: string };
    const body = parse(numberBody.partial().omit({ phoneNumberId: true }), req.body);
    const n = await prisma.phoneNumber.update({ where: { id }, data: body });
    await audit(req, 'number.update', { id, ...body });
    return n;
  });

  /** Imports/refreshes all numbers on the WABA from Meta. */
  app.post('/api/numbers/sync', { preHandler: requireAdmin }, async (req) => {
    const row = await getSettingsRow();
    if (!row.wabaId) throw new HttpError(400, 'Set the WABA ID in Settings first');
    let remote;
    try {
      remote = await listPhoneNumbers(row.wabaId);
    } catch (err) {
      const e = toSendError(err);
      throw new HttpError(e.statusCode, e.message);
    }
    for (const r of remote) {
      await prisma.phoneNumber.upsert({
        where: { phoneNumberId: r.id },
        update: {
          displayNumber: r.display_phone_number,
          verifiedName: r.verified_name ?? null,
          qualityRating: r.quality_rating ?? null,
          messagingTier: r.messaging_limit_tier ?? undefined,
        },
        create: {
          phoneNumberId: r.id,
          displayNumber: r.display_phone_number,
          verifiedName: r.verified_name ?? null,
          qualityRating: r.quality_rating ?? null,
          messagingTier: r.messaging_limit_tier ?? null,
        },
      });
    }
    await audit(req, 'number.sync', { count: remote.length });
    return { synced: remote.length };
  });
}
