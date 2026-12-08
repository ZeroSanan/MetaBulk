import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { publish } from '../lib/events.js';
import { waIdToE164 } from '../lib/phone.js';
import { previewOf, reconcileStatuses } from './messages.js';
import { detectOptKeyword } from './optout.js';
import { enqueueMediaDownload } from '../queues.js';

const MEDIA_TYPES = new Set(['image', 'video', 'audio', 'document', 'sticker']);

interface ParsedInbound {
  type: string;
  body: string | null;
  payload: any;
  media?: { id: string; mime_type: string; filename?: string; sha256?: string };
  replyTo?: string;
}

/** Converts a Cloud API inbound message object into our storage shape. */
export function parseInboundMessage(m: any): ParsedInbound {
  const type: string = m.type ?? 'unsupported';
  const replyTo = m.context?.id;
  switch (type) {
    case 'text':
      return { type, body: m.text?.body ?? '', payload: null, replyTo };
    case 'image':
    case 'video':
    case 'audio':
    case 'document':
    case 'sticker': {
      const media = m[type] ?? {};
      return {
        type,
        body: media.caption ?? (type === 'document' ? media.filename ?? null : null),
        payload: { voice: media.voice ?? undefined, animated: media.animated ?? undefined },
        media: { id: media.id, mime_type: media.mime_type ?? 'application/octet-stream', filename: media.filename, sha256: media.sha256 },
        replyTo,
      };
    }
    case 'location': {
      const l = m.location ?? {};
      const label = [l.name, l.address].filter(Boolean).join(', ') || `${l.latitude}, ${l.longitude}`;
      return { type, body: label, payload: l, replyTo };
    }
    case 'contacts':
      return {
        type,
        body: (m.contacts ?? []).map((c: any) => c.name?.formatted_name).filter(Boolean).join(', '),
        payload: m.contacts,
        replyTo,
      };
    case 'interactive': {
      const i = m.interactive ?? {};
      const reply = i.button_reply ?? i.list_reply ?? i.nfm_reply;
      return { type, body: reply?.title ?? reply?.body ?? null, payload: i, replyTo };
    }
    case 'button':
      // Quick-reply button tapped on a template
      return { type, body: m.button?.text ?? null, payload: m.button, replyTo };
    case 'reaction':
      return { type, body: m.reaction?.emoji ?? '', payload: m.reaction, replyTo: m.reaction?.message_id };
    default:
      return { type: 'unsupported', body: null, payload: { original_type: type, errors: m.errors }, replyTo };
  }
}

async function resolvePhoneNumber(metadata: any) {
  const phoneNumberId = String(metadata?.phone_number_id ?? '');
  if (!phoneNumberId) throw new Error('Webhook change without metadata.phone_number_id');
  // Auto-register numbers we have not seen yet so no inbound message is ever dropped.
  return prisma.phoneNumber.upsert({
    where: { phoneNumberId },
    update: {},
    create: {
      phoneNumberId,
      displayNumber: metadata?.display_phone_number ?? phoneNumberId,
      label: 'Auto-added from webhook',
    },
  });
}

async function handleInboundMessage(phone: { id: string; phoneNumberId: string }, m: any, contacts: any[]) {
  const wamid: string = m.id;
  if (!wamid || !m.from) return;
  const profile = contacts.find((c) => c.wa_id === m.from)?.profile?.name ?? null;
  const e164 = waIdToE164(m.from);
  const parsed = parseInboundMessage(m);
  const ts = m.timestamp ? new Date(Number(m.timestamp) * 1000) : new Date();

  // Fast path idempotency check (unique constraint below is the real guarantee).
  if (await prisma.message.findUnique({ where: { wamid }, select: { id: true } })) return;

  let created: { messageId: string; conversationId: string; mediaRowId?: string } | null = null;
  try {
    created = await prisma.$transaction(async (tx) => {
      const contact = await tx.contact.upsert({
        where: { phone: e164 },
        update: { waId: m.from, ...(profile ? { profileName: profile } : {}) },
        create: { phone: e164, waId: m.from, profileName: profile, name: profile, optInSource: 'inbound_message' },
      });
      const convo = await tx.conversation.upsert({
        where: { contactId_phoneNumberId: { contactId: contact.id, phoneNumberId: phone.id } },
        update: {},
        create: { contactId: contact.id, phoneNumberId: phone.id },
      });
      let mediaRowId: string | undefined;
      if (parsed.media?.id) {
        const media = await tx.media.create({
          data: {
            metaMediaId: parsed.media.id,
            mimeType: parsed.media.mime_type,
            fileName: parsed.media.filename,
            sha256: parsed.media.sha256,
          },
        });
        mediaRowId = media.id;
      }
      const msg = await tx.message.create({
        data: {
          conversationId: convo.id,
          phoneNumberId: phone.id,
          direction: 'INBOUND',
          wamid,
          type: parsed.type,
          body: parsed.body,
          payload: parsed.payload ?? undefined,
          mediaId: mediaRowId,
          status: 'RECEIVED',
          replyToWamid: parsed.replyTo,
          timestamp: ts,
        },
      });
      // Reactions don't bump unread or the list order the way real messages do.
      const isReaction = parsed.type === 'reaction';
      await tx.conversation.update({
        where: { id: convo.id },
        data: {
          lastInboundAt: convo.lastInboundAt && convo.lastInboundAt > ts ? undefined : ts,
          archived: false,
          ...(isReaction
            ? {}
            : {
                unreadCount: { increment: 1 },
                lastMessageAt: convo.lastMessageAt && convo.lastMessageAt > ts ? undefined : ts,
                lastMessagePreview: previewOf(parsed.type, parsed.body),
              }),
        },
      });

      const kw = parsed.type === 'text' || parsed.type === 'button' || parsed.type === 'interactive' ? detectOptKeyword(parsed.body) : null;
      if (kw === 'out' && contact.optInStatus !== 'OPTED_OUT') {
        await tx.contact.update({
          where: { id: contact.id },
          data: { optInStatus: 'OPTED_OUT', optedOutAt: ts, optInSource: `keyword:${parsed.body?.trim()}` },
        });
      } else if (kw === 'in' && contact.optInStatus !== 'OPTED_IN') {
        await tx.contact.update({
          where: { id: contact.id },
          data: { optInStatus: 'OPTED_IN', optInAt: ts, optedOutAt: null, optInSource: `keyword:${parsed.body?.trim()}` },
        });
      }
      return { messageId: msg.id, conversationId: convo.id, mediaRowId };
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') return; // duplicate delivery
    throw err;
  }

  if (created.mediaRowId) await enqueueMediaDownload(created.mediaRowId);
  await publish({ type: 'message.new', conversationId: created.conversationId, phoneNumberId: phone.id, messageId: created.messageId });
  await publish({ type: 'conversation.updated', conversationId: created.conversationId, phoneNumberId: phone.id });
}

async function handleStatus(s: any) {
  if (!s?.id || !s?.status) return;
  await prisma.messageStatusEvent.createMany({
    data: [
      {
        wamid: s.id,
        status: s.status,
        timestamp: s.timestamp ? new Date(Number(s.timestamp) * 1000) : new Date(),
        errors: s.errors ?? undefined,
        pricing: s.pricing ?? undefined,
      },
    ],
    skipDuplicates: true,
  });
  await reconcileStatuses(s.id);
}

/** Processes one full webhook payload. Idempotent: safe to replay. */
export async function processWebhookPayload(payload: any): Promise<void> {
  if (payload?.object !== 'whatsapp_business_account') return;
  for (const entry of payload.entry ?? []) {
    for (const change of entry.changes ?? []) {
      if (change.field !== 'messages') continue;
      const value = change.value ?? {};
      const phone = await resolvePhoneNumber(value.metadata);
      for (const m of value.messages ?? []) await handleInboundMessage(phone, m, value.contacts ?? []);
      for (const s of value.statuses ?? []) await handleStatus(s);
    }
  }
}

export async function processWebhookEvent(eventId: string): Promise<void> {
  const ev = await prisma.webhookEvent.findUnique({ where: { id: eventId } });
  if (!ev || ev.processedAt) return;
  try {
    await processWebhookPayload(ev.payload);
    await prisma.webhookEvent.update({ where: { id: eventId }, data: { processedAt: new Date(), error: null } });
  } catch (err) {
    await prisma.webhookEvent.update({ where: { id: eventId }, data: { error: String((err as Error).message).slice(0, 1000) } });
    throw err;
  }
}

export { MEDIA_TYPES };
