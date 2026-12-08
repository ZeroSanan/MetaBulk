import type { FastifyInstance } from 'fastify';
import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { publish } from '../lib/events.js';
import { markAsRead } from '../lib/meta.js';
import { toE164 } from '../lib/phone.js';
import { parse, HttpError, cleanQuery } from '../lib/http.js';
import { WINDOW_MS, windowOpen, getOrCreateConversation } from '../services/messages.js';
import { sendInConversation, SendError } from '../services/outbound.js';

const convoInclude = {
  contact: { select: { id: true, name: true, profileName: true, phone: true, optInStatus: true, tags: { select: { tag: true } } } },
  phoneNumber: { select: { id: true, displayNumber: true, label: true, verifiedName: true } },
  assignedTo: { select: { id: true, name: true } },
} satisfies Prisma.ConversationInclude;

type ConvoRow = Prisma.ConversationGetPayload<{ include: typeof convoInclude }>;

function serializeConversation(c: ConvoRow) {
  return {
    id: c.id,
    contact: { ...c.contact, tags: c.contact.tags.map((t) => t.tag) },
    phoneNumber: c.phoneNumber,
    assignedTo: c.assignedTo,
    unreadCount: c.unreadCount,
    lastMessageAt: c.lastMessageAt,
    lastMessagePreview: c.lastMessagePreview,
    lastInboundAt: c.lastInboundAt,
    windowOpen: windowOpen(c.lastInboundAt),
    windowExpiresAt: c.lastInboundAt ? new Date(c.lastInboundAt.getTime() + WINDOW_MS) : null,
    archived: c.archived,
  };
}

const messageInclude = {
  media: { select: { id: true, mimeType: true, fileName: true, sizeBytes: true, storagePath: true, downloadError: true } },
  sentBy: { select: { id: true, name: true } },
} satisfies Prisma.MessageInclude;

export function serializeMessage(m: Prisma.MessageGetPayload<{ include: typeof messageInclude }>) {
  const { media, ...rest } = m;
  return {
    ...rest,
    media: media
      ? {
          id: media.id,
          mimeType: media.mimeType,
          fileName: media.fileName,
          sizeBytes: media.sizeBytes,
          ready: !!media.storagePath,
          error: media.downloadError,
        }
      : null,
  };
}

function sendErrorReply(err: unknown): never {
  if (err instanceof SendError) throw new HttpError(err.statusCode, err.message);
  throw err;
}

const sendBody = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string().min(1).max(4096), replyToWamid: z.string().optional() }),
  z.object({ type: z.literal('media'), mediaId: z.string(), caption: z.string().max(1024).optional(), replyToWamid: z.string().optional() }),
  z.object({
    type: z.literal('template'),
    templateId: z.string(),
    values: z
      .object({
        header: z.record(z.string()).optional(),
        body: z.record(z.string()).optional(),
        buttons: z.record(z.string()).optional(),
        headerMediaLink: z.string().url().optional(),
        headerFileName: z.string().max(200).optional(),
      })
      .default({}),
  }),
]);

export default async function conversationRoutes(app: FastifyInstance) {
  app.get('/api/conversations', async (req) => {
    const q = parse(
      z.object({
        phoneNumberId: z.string().optional(),
        view: z.enum(['all', 'mine', 'unassigned', 'unread']).default('all'),
        search: z.string().max(100).optional(),
        archived: z.coerce.boolean().default(false),
        cursor: z.string().optional(),
        limit: z.coerce.number().int().min(1).max(100).default(40),
      }),
      cleanQuery(req.query),
    );
    const where: Prisma.ConversationWhereInput = { archived: q.archived, lastMessageAt: { not: null } };
    if (q.phoneNumberId) where.phoneNumberId = q.phoneNumberId;
    if (q.view === 'mine') where.assignedToId = req.user!.id;
    if (q.view === 'unassigned') where.assignedToId = null;
    if (q.view === 'unread') where.unreadCount = { gt: 0 };
    if (q.search?.trim()) {
      const s = q.search.trim();
      const digits = s.replace(/\D/g, '');
      where.contact = {
        OR: [
          { name: { contains: s, mode: 'insensitive' } },
          { profileName: { contains: s, mode: 'insensitive' } },
          ...(digits.length >= 3 ? [{ phone: { contains: digits } }] : []),
        ],
      };
    }
    const rows = await prisma.conversation.findMany({
      where,
      include: convoInclude,
      orderBy: [{ lastMessageAt: 'desc' }, { id: 'desc' }],
      take: q.limit + 1,
      ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}),
    });
    const hasMore = rows.length > q.limit;
    const items = rows.slice(0, q.limit).map(serializeConversation);
    return { items, nextCursor: hasMore ? items[items.length - 1].id : null };
  });

  app.get('/api/conversations/:id', async (req) => {
    const { id } = req.params as { id: string };
    const c = await prisma.conversation.findUnique({ where: { id }, include: convoInclude });
    if (!c) throw new HttpError(404, 'Conversation not found');
    return serializeConversation(c);
  });

  app.get('/api/conversations/:id/messages', async (req) => {
    const { id } = req.params as { id: string };
    const q = parse(z.object({ before: z.string().optional(), limit: z.coerce.number().int().min(1).max(200).default(50) }), cleanQuery(req.query));
    const rows = await prisma.message.findMany({
      where: { conversationId: id },
      include: messageInclude,
      orderBy: [{ timestamp: 'desc' }, { id: 'desc' }],
      take: q.limit + 1,
      ...(q.before ? { cursor: { id: q.before }, skip: 1 } : {}),
    });
    const hasMore = rows.length > q.limit;
    const items = rows.slice(0, q.limit).reverse().map(serializeMessage);
    return { items, hasMore };
  });

  app.get('/api/messages/:id', async (req) => {
    const { id } = req.params as { id: string };
    const m = await prisma.message.findUnique({ where: { id }, include: messageInclude });
    if (!m) throw new HttpError(404, 'Message not found');
    return serializeMessage(m);
  });

  app.post('/api/conversations/:id/read', async (req) => {
    const { id } = req.params as { id: string };
    const c = await prisma.conversation.update({ where: { id }, data: { unreadCount: 0 }, include: { phoneNumber: true } });
    const lastInbound = await prisma.message.findFirst({
      where: { conversationId: id, direction: 'INBOUND', wamid: { not: null } },
      orderBy: { timestamp: 'desc' },
    });
    // Blue ticks for the customer; best effort.
    if (lastInbound?.wamid && windowOpen(c.lastInboundAt)) {
      markAsRead(c.phoneNumber.phoneNumberId, lastInbound.wamid).catch((err) => req.log.warn({ err }, 'mark-as-read failed'));
    }
    await publish({ type: 'conversation.updated', conversationId: id, phoneNumberId: c.phoneNumberId });
    return { ok: true };
  });

  app.post('/api/conversations/:id/assign', async (req) => {
    const { id } = req.params as { id: string };
    const { userId } = parse(z.object({ userId: z.string().nullable() }), req.body);
    if (userId) {
      const u = await prisma.user.findUnique({ where: { id: userId } });
      if (!u?.active) throw new HttpError(400, 'User not found or inactive');
    }
    const c = await prisma.conversation.update({ where: { id }, data: { assignedToId: userId }, include: convoInclude });
    await publish({ type: 'conversation.updated', conversationId: id, phoneNumberId: c.phoneNumberId });
    return serializeConversation(c);
  });

  app.post('/api/conversations/:id/archive', async (req) => {
    const { id } = req.params as { id: string };
    const { archived } = parse(z.object({ archived: z.boolean() }), req.body);
    const c = await prisma.conversation.update({ where: { id }, data: { archived } });
    await publish({ type: 'conversation.updated', conversationId: id, phoneNumberId: c.phoneNumberId });
    return { ok: true };
  });

  app.post('/api/conversations/:id/messages', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req) => {
    const { id } = req.params as { id: string };
    const body = parse(sendBody, req.body);
    try {
      const msg =
        body.type === 'text'
          ? await sendInConversation(id, { kind: 'text', text: body.text, replyToWamid: body.replyToWamid }, req.user!.id)
          : body.type === 'media'
            ? await sendInConversation(id, { kind: 'media', mediaRowId: body.mediaId, caption: body.caption, replyToWamid: body.replyToWamid }, req.user!.id)
            : await sendInConversation(id, { kind: 'template', templateId: body.templateId, values: body.values }, req.user!.id);
      const full = await prisma.message.findUniqueOrThrow({ where: { id: msg.id }, include: messageInclude });
      return serializeMessage(full);
    } catch (err) {
      sendErrorReply(err);
    }
  });

  /** Start a new conversation (or reopen one) with a template, from a chosen sender number. */
  app.post('/api/conversations/start', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req) => {
    const body = parse(
      z.object({
        phone: z.string().min(5),
        name: z.string().max(100).optional(),
        phoneNumberId: z.string(),
        templateId: z.string(),
        values: sendBody.options[2].shape.values,
      }),
      req.body,
    );
    const e164 = toE164(body.phone);
    if (!e164) throw new HttpError(400, 'Invalid phone number. Use international format, e.g. +14155550123');
    const number = await prisma.phoneNumber.findUnique({ where: { id: body.phoneNumberId } });
    if (!number?.active) throw new HttpError(400, 'Sender number not found or disabled');
    const contact = await prisma.contact.upsert({
      where: { phone: e164 },
      update: {},
      create: { phone: e164, name: body.name, optInSource: 'manual' },
    });
    const convo = await getOrCreateConversation(contact.id, number.id);
    try {
      await sendInConversation(convo.id, { kind: 'template', templateId: body.templateId, values: body.values }, req.user!.id);
    } catch (err) {
      sendErrorReply(err);
    }
    return { conversationId: convo.id };
  });
}
