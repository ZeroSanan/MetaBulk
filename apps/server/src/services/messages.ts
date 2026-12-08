import type { MessageStatus, Prisma, RecipientState } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { publish } from '../lib/events.js';
import { META_CODE_USER_STOPPED_MARKETING } from '../lib/meta.js';

const RANK: Record<MessageStatus, number> = { QUEUED: 0, SENT: 1, DELIVERED: 2, READ: 3, FAILED: 1, RECEIVED: 0 };

const META_STATUS: Record<string, MessageStatus> = {
  sent: 'SENT',
  delivered: 'DELIVERED',
  read: 'READ',
  failed: 'FAILED',
};

const RECIPIENT_STATE: Partial<Record<MessageStatus, RecipientState>> = {
  SENT: 'SENT',
  DELIVERED: 'DELIVERED',
  READ: 'READ',
  FAILED: 'FAILED',
};

/** Statuses only move forward. FAILED overrides QUEUED/SENT, never DELIVERED/READ. */
export function nextStatus(current: MessageStatus, incoming: MessageStatus): MessageStatus {
  if (incoming === 'FAILED') return current === 'DELIVERED' || current === 'READ' ? current : 'FAILED';
  if (current === 'FAILED') return RANK[incoming] >= 2 ? incoming : current;
  return RANK[incoming] > RANK[current] ? incoming : current;
}

export function previewOf(type: string, body: string | null | undefined): string {
  const labels: Record<string, string> = {
    image: '📷 Photo',
    video: '🎥 Video',
    audio: '🎵 Audio',
    document: '📄 Document',
    sticker: 'Sticker',
    location: '📍 Location',
    contacts: '👤 Contact',
    template: '📋 Template',
    reaction: 'Reaction',
  };
  const text = body?.trim();
  if (type === 'text' || type === 'interactive' || type === 'button') return (text ?? '').slice(0, 120);
  return text ? `${labels[type] ?? type}: ${text}`.slice(0, 120) : labels[type] ?? type;
}

/**
 * Applies all stored status events for a wamid to its Message row.
 * Safe to call repeatedly (idempotent) and handles the race where the status webhook
 * arrives before we stored the wamid returned by the send API.
 */
export async function reconcileStatuses(wamid: string): Promise<void> {
  const msg = await prisma.message.findUnique({
    where: { wamid },
    select: { id: true, status: true, conversationId: true, campaignId: true, conversation: { select: { contactId: true } } },
  });
  if (!msg) return;
  const events = await prisma.messageStatusEvent.findMany({ where: { wamid }, orderBy: { timestamp: 'asc' } });
  if (!events.length) return;

  let status = msg.status;
  let errorCode: number | null = null;
  let errorMessage: string | null = null;
  let lastAt: Date | null = null;
  for (const ev of events) {
    const mapped = META_STATUS[ev.status];
    if (!mapped) continue;
    const before = status;
    status = nextStatus(status, mapped);
    if (status !== before) lastAt = ev.timestamp;
    if (mapped === 'FAILED') {
      const err = (ev.errors as any[] | null)?.[0];
      errorCode = err?.code ?? null;
      errorMessage = err?.error_data?.details || err?.message || err?.title || 'Failed';
    }
  }
  if (status === msg.status && !errorCode) return;

  const data: Prisma.MessageUpdateInput = { status, statusUpdatedAt: lastAt ?? new Date() };
  if (status === 'FAILED') Object.assign(data, { errorCode, errorMessage });
  await prisma.message.update({ where: { id: msg.id }, data });

  if (msg.campaignId) {
    const state = RECIPIENT_STATE[status];
    if (state) {
      await prisma.campaignRecipient.updateMany({
        where: { messageId: msg.id },
        data: { state, ...(status === 'FAILED' ? { errorCode, errorMessage } : {}) },
      });
      await publish({ type: 'campaign.stats', campaignId: msg.campaignId });
    }
  }

  if (status === 'FAILED' && errorCode === META_CODE_USER_STOPPED_MARKETING) {
    await prisma.contact.update({
      where: { id: msg.conversation.contactId },
      data: { optInStatus: 'OPTED_OUT', optedOutAt: new Date(), optInSource: 'meta:131050 user stopped marketing' },
    });
  }

  await publish({ type: 'message.status', conversationId: msg.conversationId, messageId: msg.id, status });
}

export async function getOrCreateConversation(contactId: string, phoneNumberRowId: string) {
  return prisma.conversation.upsert({
    where: { contactId_phoneNumberId: { contactId, phoneNumberId: phoneNumberRowId } },
    update: {},
    create: { contactId, phoneNumberId: phoneNumberRowId },
  });
}

export const WINDOW_MS = 24 * 3600_000;

export function windowOpen(lastInboundAt: Date | null | undefined): boolean {
  return !!lastInboundAt && Date.now() - lastInboundAt.getTime() < WINDOW_MS;
}
