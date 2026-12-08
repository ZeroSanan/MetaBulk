import { Worker, type Job } from 'bullmq';
import { prisma } from '../lib/prisma.js';
import { createRedis } from '../lib/redis.js';
import { publish } from '../lib/events.js';
import { MetaApiError, META_CODE_USER_STOPPED_MARKETING, sendMessage } from '../lib/meta.js';
import { e164ToWaId } from '../lib/phone.js';
import { buildTemplatePayload, renderTemplateText } from '../lib/templates.js';
import { getSendQueue, sendQueueName } from '../queues.js';
import { audienceWhere, mappingSchema, audienceSchema, resolveValues, tierLimit, uniqueRecipientsLast24h } from '../services/campaigns.js';
import { getOrCreateConversation, reconcileStatuses } from '../services/messages.js';

type Log = (...a: unknown[]) => void;

interface SendJob {
  recipientId: string;
  campaignId: string;
}

/** Meta throughput errors: slow the whole number's queue down instead of burning attempts. */
const THROUGHPUT_CODES = new Set([4, 80007, 130429]);

// ───────────────────────── Scheduler ─────────────────────────

/** First start of a campaign: snapshot the audience into CampaignRecipient rows, enforcing the tier limit. */
async function materializeRecipients(campaignId: string, log: Log) {
  const c = await prisma.campaign.findUniqueOrThrow({ where: { id: campaignId }, include: { phoneNumber: true } });
  const audience = audienceSchema.parse(c.audience);
  const where = audienceWhere(audience);
  let cursor: string | undefined;
  let total = 0;
  for (;;) {
    const page = await prisma.contact.findMany({
      where,
      select: { id: true },
      orderBy: { id: 'asc' },
      take: 5000,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    if (!page.length) break;
    await prisma.campaignRecipient.createMany({ data: page.map((p) => ({ campaignId, contactId: p.id })), skipDuplicates: true });
    total += page.length;
    cursor = page[page.length - 1].id;
  }

  // Respect the number's messaging limit tier (unique business-initiated recipients per rolling 24h).
  const limit = tierLimit(c.phoneNumber.messagingTier);
  if (limit !== null && Number.isFinite(limit)) {
    const remaining = Math.max(0, limit - (await uniqueRecipientsLast24h(c.phoneNumberId)));
    if (total > remaining) {
      const over = await prisma.campaignRecipient.findMany({
        where: { campaignId, state: 'PENDING' },
        select: { id: true },
        orderBy: { id: 'asc' },
        skip: remaining,
      });
      await prisma.campaignRecipient.updateMany({
        where: { id: { in: over.map((o) => o.id) } },
        data: { state: 'SKIPPED', errorMessage: `Messaging limit (${c.phoneNumber.messagingTier}) reached for the last 24h` },
      });
      log(`campaign ${campaignId}: ${over.length} recipients skipped due to tier limit`);
    }
  }
  await prisma.campaign.update({ where: { id: campaignId }, data: { totalRecipients: total } });
  log(`campaign ${campaignId}: ${total} recipients`);
}

async function startDueCampaigns(log: Log) {
  const due = await prisma.campaign.findMany({ where: { state: 'SCHEDULED', scheduledAt: { lte: new Date() } }, select: { id: true, startedAt: true } });
  for (const c of due) {
    // Atomic claim so two worker processes never start the same campaign twice.
    const claimed = await prisma.campaign.updateMany({ where: { id: c.id, state: 'SCHEDULED' }, data: { state: 'RUNNING', startedAt: c.startedAt ?? new Date() } });
    if (!claimed.count) continue;
    if (!c.startedAt) {
      try {
        await materializeRecipients(c.id, log);
      } catch (err) {
        log(`campaign ${c.id} failed to start`, err);
        await prisma.campaign.update({ where: { id: c.id }, data: { state: 'FAILED', lastError: String((err as Error).message) } });
      }
    }
    await publish({ type: 'campaign.stats', campaignId: c.id });
  }
}

/** Moves PENDING recipients of running campaigns into their number's send queue. */
async function enqueuePending(log: Log) {
  const running = await prisma.campaign.findMany({ where: { state: 'RUNNING' }, select: { id: true, phoneNumberId: true } });
  for (const c of running) {
    for (;;) {
      const batch = await prisma.campaignRecipient.findMany({
        where: { campaignId: c.id, state: 'PENDING' },
        select: { id: true, updatedAt: true },
        take: 2000,
      });
      if (!batch.length) break;
      const q = getSendQueue(c.phoneNumberId);
      // jobId is derived from the row version, so re-adding after a crash is a no-op (no duplicate sends).
      await q.addBulk(
        batch.map((r) => ({ name: 'send', data: { recipientId: r.id, campaignId: c.id } satisfies SendJob, opts: { jobId: `r-${r.id}-${r.updatedAt.getTime()}` } })),
      );
      await prisma.campaignRecipient.updateMany({ where: { id: { in: batch.map((r) => r.id) }, state: 'PENDING' }, data: { state: 'QUEUED' } });
      log(`campaign ${c.id}: queued ${batch.length}`);
    }
  }
}

/** Running campaigns with nothing left to send are completed. */
async function completeFinished() {
  const running = await prisma.campaign.findMany({ where: { state: 'RUNNING' }, select: { id: true } });
  for (const c of running) {
    const left = await prisma.campaignRecipient.count({ where: { campaignId: c.id, state: { in: ['PENDING', 'QUEUED'] } } });
    if (left === 0) {
      await prisma.campaign.updateMany({ where: { id: c.id, state: 'RUNNING' }, data: { state: 'COMPLETED', completedAt: new Date() } });
      await publish({ type: 'campaign.stats', campaignId: c.id });
    }
  }
}

/** Paused/cancelled campaigns: pull their jobs out of the queues so other campaigns aren't blocked behind them. */
async function drainStoppedCampaigns() {
  const stopped = await prisma.campaign.findMany({
    where: { state: { in: ['PAUSED', 'CANCELLED', 'FAILED'] }, recipients: { some: { state: 'QUEUED' } } },
    select: { id: true, state: true, phoneNumberId: true },
  });
  for (const c of stopped) {
    const q = getSendQueue(c.phoneNumberId);
    const jobs = await q.getJobs(['waiting', 'prioritized', 'delayed', 'paused'], 0, 20000);
    for (const j of jobs) if (j?.data?.campaignId === c.id) await j.remove().catch(() => {});
    await prisma.campaignRecipient.updateMany({
      where: { campaignId: c.id, state: 'QUEUED' },
      data: c.state === 'PAUSED' ? { state: 'PENDING' } : { state: 'SKIPPED', errorMessage: `Campaign ${c.state.toLowerCase()}` },
    });
  }
}

// ───────────────────────── Sender ─────────────────────────

async function failRecipient(recipientId: string, messageId: string | null, campaignId: string, code: number | null, message: string) {
  await prisma.$transaction([
    prisma.campaignRecipient.update({ where: { id: recipientId }, data: { state: 'FAILED', errorCode: code, errorMessage: message.slice(0, 500) } }),
    ...(messageId
      ? [prisma.message.update({ where: { id: messageId }, data: { status: 'FAILED', errorCode: code, errorMessage: message.slice(0, 500), statusUpdatedAt: new Date() } })]
      : []),
  ]);
  await publish({ type: 'campaign.stats', campaignId });
}

function makeProcessor(getWorker: () => Worker, log: Log) {
  return async (job: Job<SendJob>) => {
    const r = await prisma.campaignRecipient.findUnique({
      where: { id: job.data.recipientId },
      include: { contact: true, campaign: { include: { template: true, phoneNumber: true } } },
    });
    if (!r || !['PENDING', 'QUEUED'].includes(r.state)) return; // already handled
    const c = r.campaign;
    if (c.state !== 'RUNNING') {
      await prisma.campaignRecipient.update({
        where: { id: r.id },
        data: c.state === 'PAUSED' || c.state === 'SCHEDULED' ? { state: 'PENDING' } : { state: 'SKIPPED', errorMessage: `Campaign ${c.state.toLowerCase()}` },
      });
      return;
    }
    if (r.contact.optInStatus !== 'OPTED_IN') {
      await prisma.campaignRecipient.update({ where: { id: r.id }, data: { state: 'SKIPPED', errorMessage: 'Contact is no longer opted in' } });
      await publish({ type: 'campaign.stats', campaignId: c.id });
      return;
    }

    const values = resolveValues(mappingSchema.parse(c.variableMapping), r.contact);
    let template;
    try {
      template = buildTemplatePayload(c.template, values);
    } catch (err) {
      await failRecipient(r.id, r.messageId, c.id, null, `Variables: ${(err as Error).message}`);
      return;
    }

    // One Message row per recipient, reused across retries.
    let messageId = r.messageId;
    if (!messageId) {
      const convo = await getOrCreateConversation(r.contactId, c.phoneNumberId);
      const msg = await prisma.message.create({
        data: {
          conversationId: convo.id,
          phoneNumberId: c.phoneNumberId,
          direction: 'OUTBOUND',
          type: 'template',
          body: renderTemplateText(c.template, values),
          payload: { template: { id: c.template.id, name: c.template.name, language: c.template.language, category: c.template.category }, values } as any,
          status: 'QUEUED',
          campaignId: c.id,
        },
      });
      messageId = msg.id;
      await prisma.campaignRecipient.update({ where: { id: r.id }, data: { messageId } });
    }

    try {
      const res = await sendMessage(c.phoneNumber.phoneNumberId, {
        to: r.contact.waId ?? e164ToWaId(r.contact.phone),
        type: 'template',
        template,
      });
      await prisma.$transaction([
        prisma.message.update({ where: { id: messageId }, data: { wamid: res.wamid, timestamp: new Date() } }),
        prisma.campaignRecipient.update({ where: { id: r.id }, data: { state: 'SENT', attempts: { increment: 1 } } }),
      ]);
      await reconcileStatuses(res.wamid);
      await publish({ type: 'campaign.stats', campaignId: c.id });
    } catch (err) {
      if (!(err instanceof MetaApiError)) throw err; // unexpected (DB etc.): let BullMQ retry
      const code = err.code ?? err.httpStatus;
      const message = err.details ? `${err.message}: ${err.details}` : err.message;

      if (THROUGHPUT_CODES.has(err.code ?? -1) || err.httpStatus === 429) {
        log(`number ${c.phoneNumber.displayNumber} throttled by Meta (${code}); backing off 60s`);
        await getWorker().rateLimit(60_000);
        throw Worker.RateLimitError();
      }
      if (err.accountLevel) {
        await prisma.campaign.update({ where: { id: c.id }, data: { state: 'PAUSED', lastError: `Auto-paused: ${code} ${message}` } });
        await prisma.campaignRecipient.update({ where: { id: r.id }, data: { state: 'PENDING' } });
        await publish({ type: 'campaign.stats', campaignId: c.id });
        log(`campaign ${c.id} auto-paused: ${message}`);
        return;
      }
      const attempts = job.opts.attempts ?? 1;
      if (err.retryable && job.attemptsMade + 1 < attempts) {
        await prisma.campaignRecipient.update({ where: { id: r.id }, data: { attempts: { increment: 1 }, errorCode: err.code ?? null, errorMessage: message.slice(0, 500) } });
        throw err; // exponential backoff retry
      }
      await failRecipient(r.id, messageId, c.id, err.code ?? null, message);
      if (err.code === META_CODE_USER_STOPPED_MARKETING) {
        await prisma.contact.update({ where: { id: r.contactId }, data: { optInStatus: 'OPTED_OUT', optedOutAt: new Date(), optInSource: 'meta:131050 user stopped marketing' } });
      }
    }
  };
}

// ───────────────────────── Lifecycle ─────────────────────────

export async function startCampaignWorkers(log: Log) {
  const senders = new Map<string, { worker: Worker; rate: number }>();

  async function syncSenders() {
    const numbers = await prisma.phoneNumber.findMany({ where: { active: true } });
    const activeIds = new Set(numbers.map((n) => n.id));
    for (const n of numbers) {
      const existing = senders.get(n.id);
      if (existing && existing.rate === n.sendRatePerSec) continue;
      if (existing) await existing.worker.close();
      let worker: Worker;
      worker = new Worker<SendJob>(sendQueueName(n.id), makeProcessor(() => worker, log), {
        connection: createRedis(),
        concurrency: Math.min(n.sendRatePerSec, 20),
        limiter: { max: n.sendRatePerSec, duration: 1000 },
      });
      worker.on('failed', (job, err) => log(`send ${n.displayNumber} job ${job?.id} attempt ${job?.attemptsMade} failed: ${err.message}`));
      senders.set(n.id, { worker, rate: n.sendRatePerSec });
      log(`sender for ${n.displayNumber} ready at ${n.sendRatePerSec} msg/s`);
    }
    for (const [id, s] of senders) {
      if (!activeIds.has(id)) {
        await s.worker.close();
        senders.delete(id);
      }
    }
  }

  let running = false;
  async function tick() {
    if (running) return;
    running = true;
    try {
      await syncSenders();
      await startDueCampaigns(log);
      await drainStoppedCampaigns();
      await enqueuePending(log);
      await completeFinished();
    } catch (err) {
      log('campaign tick failed', err);
    } finally {
      running = false;
    }
  }

  await tick();
  const timer = setInterval(() => void tick(), 10_000);

  return async () => {
    clearInterval(timer);
    await Promise.all([...senders.values()].map((s) => s.worker.close()));
  };
}
