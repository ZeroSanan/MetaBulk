import fs from 'node:fs/promises';
import type { Message } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { publish } from '../lib/events.js';
import { MetaApiError, sendMessage, uploadMedia } from '../lib/meta.js';
import { e164ToWaId } from '../lib/phone.js';
import { buildTemplatePayload, renderTemplateText, type TemplateValues } from '../lib/templates.js';
import { previewOf, reconcileStatuses, windowOpen } from './messages.js';
import { absoluteMediaPath, mediaKindForMime } from './media.js';

export class SendError extends Error {
  constructor(message: string, public statusCode = 400, public code?: number) {
    super(message);
  }
}

export type OutboundContent =
  | { kind: 'text'; text: string; replyToWamid?: string }
  | { kind: 'media'; mediaRowId: string; caption?: string; replyToWamid?: string }
  | { kind: 'template'; templateId: string; values: TemplateValues };

/**
 * Sends a message in an existing conversation. The sender number is ALWAYS the
 * conversation's phone number: callers can't choose it.
 */
export async function sendInConversation(conversationId: string, content: OutboundContent, userId: string | null): Promise<Message> {
  const convo = await prisma.conversation.findUnique({
    where: { id: conversationId },
    include: { contact: true, phoneNumber: true },
  });
  if (!convo) throw new SendError('Conversation not found', 404);
  if (!convo.phoneNumber.active) throw new SendError('This sender number is disabled in Settings', 409);

  const open = windowOpen(convo.lastInboundAt);
  if (content.kind !== 'template' && !open) {
    throw new SendError('The 24-hour customer service window is closed. Send an approved template instead.', 409);
  }

  const to = convo.contact.waId ?? e164ToWaId(convo.contact.phone);
  let type: string;
  let body: string | null;
  let payload: Record<string, unknown>;
  let mediaId: string | undefined;
  let stored: any = undefined;

  if (content.kind === 'text') {
    const text = content.text.trim();
    if (!text) throw new SendError('Message is empty');
    if (text.length > 4096) throw new SendError('Text messages are limited to 4096 characters');
    type = 'text';
    body = text;
    payload = { to, type: 'text', text: { body: text, preview_url: /https?:\/\//.test(text) } };
    if (content.replyToWamid) payload.context = { message_id: content.replyToWamid };
  } else if (content.kind === 'media') {
    const media = await prisma.media.findUnique({ where: { id: content.mediaRowId } });
    if (!media?.storagePath) throw new SendError('Media file not found', 404);
    const kind = mediaKindForMime(media.mimeType);
    let metaId = media.metaMediaId;
    if (!metaId) {
      const data = await fs.readFile(absoluteMediaPath(media.storagePath));
      metaId = await uploadMedia(convo.phoneNumber.phoneNumberId, data, media.mimeType, media.fileName ?? `file.${kind}`).catch((e) => {
        throw toSendError(e);
      });
      await prisma.media.update({ where: { id: media.id }, data: { metaMediaId: metaId } });
    }
    const obj: Record<string, unknown> = { id: metaId };
    const caption = content.caption?.trim();
    if (caption && kind !== 'audio') obj.caption = caption;
    if (kind === 'document' && media.fileName) obj.filename = media.fileName;
    type = kind;
    body = caption || (kind === 'document' ? media.fileName : null) || null;
    mediaId = media.id;
    payload = { to, type: kind, [kind]: obj };
    if (content.replyToWamid) payload.context = { message_id: content.replyToWamid };
  } else {
    const tpl = await prisma.template.findUnique({ where: { id: content.templateId } });
    if (!tpl) throw new SendError('Template not found', 404);
    if (tpl.status !== 'APPROVED') throw new SendError(`Template is ${tpl.status}, only APPROVED templates can be sent`, 409);
    if (tpl.category === 'MARKETING' && convo.contact.optInStatus === 'OPTED_OUT') {
      throw new SendError('This contact opted out. Marketing templates cannot be sent to them.', 409);
    }
    let template;
    try {
      template = buildTemplatePayload(tpl, content.values);
    } catch (e) {
      throw new SendError((e as Error).message);
    }
    type = 'template';
    body = renderTemplateText(tpl, content.values);
    payload = { to, type: 'template', template };
    stored = { template: { id: tpl.id, name: tpl.name, language: tpl.language, category: tpl.category }, values: content.values };
  }

  const now = new Date();
  const msg = await prisma.message.create({
    data: {
      conversationId: convo.id,
      phoneNumberId: convo.phoneNumberId,
      direction: 'OUTBOUND',
      type,
      body,
      payload: stored,
      mediaId,
      status: 'QUEUED',
      sentById: userId,
      replyToWamid: content.kind !== 'template' ? content.replyToWamid : undefined,
      timestamp: now,
    },
  });
  await prisma.conversation.update({
    where: { id: convo.id },
    data: { lastMessageAt: now, lastMessagePreview: previewOf(type, body), archived: false, ...(userId ? { unreadCount: 0 } : {}) },
  });
  await publish({ type: 'message.new', conversationId: convo.id, phoneNumberId: convo.phoneNumberId, messageId: msg.id });

  try {
    const res = await sendMessage(convo.phoneNumber.phoneNumberId, payload);
    const updated = await prisma.message.update({ where: { id: msg.id }, data: { wamid: res.wamid } });
    if (res.waId && res.waId !== convo.contact.waId) {
      await prisma.contact.update({ where: { id: convo.contactId }, data: { waId: res.waId } });
    }
    await reconcileStatuses(res.wamid); // status webhook may have raced ahead of us
    await publish({ type: 'conversation.updated', conversationId: convo.id, phoneNumberId: convo.phoneNumberId });
    return updated;
  } catch (err) {
    const se = toSendError(err);
    const failed = await prisma.message.update({
      where: { id: msg.id },
      data: { status: 'FAILED', errorCode: se.code ?? null, errorMessage: se.message, statusUpdatedAt: new Date() },
    });
    await publish({ type: 'message.status', conversationId: convo.id, messageId: msg.id, status: 'FAILED' });
    throw Object.assign(se, { messageRow: failed });
  }
}

export function toSendError(err: unknown): SendError {
  if (err instanceof SendError) return err;
  if (err instanceof MetaApiError) {
    const msg = err.details ? `${err.message}: ${err.details}` : err.message;
    return new SendError(`WhatsApp API error${err.code ? ` ${err.code}` : ''}: ${msg}`, 502, err.code);
  }
  return new SendError((err as Error)?.message ?? 'Unknown error', 500);
}
