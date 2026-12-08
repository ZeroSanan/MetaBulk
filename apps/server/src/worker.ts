import { Worker, type Job } from 'bullmq';
import { prisma } from './lib/prisma.js';
import { createRedis } from './lib/redis.js';
import { processWebhookEvent } from './services/inbound.js';
import { downloadInboundMedia } from './services/media.js';
import { enqueueWebhookEvent, QUEUE_MEDIA, QUEUE_WEBHOOK, webhookQueue } from './queues.js';
import { startCampaignWorkers } from './workers/campaigns.js';

const log = (...args: unknown[]) => console.log(new Date().toISOString(), '[worker]', ...args);

const workers: Worker[] = [];

workers.push(
  new Worker(QUEUE_WEBHOOK, async (job: Job<{ eventId: string }>) => processWebhookEvent(job.data.eventId), {
    connection: createRedis(),
    concurrency: 1, // keep ordering for statuses / messages in the same conversation
  }),
);

workers.push(
  new Worker(QUEUE_MEDIA, async (job: Job<{ mediaRowId: string }>) => downloadInboundMedia(job.data.mediaRowId), {
    connection: createRedis(),
    concurrency: 4,
  }),
);

for (const w of workers) {
  w.on('failed', (job, err) => log(`job ${w.name}/${job?.id} failed (attempt ${job?.attemptsMade}):`, err.message));
}

/** Picks up webhook events that were stored but never enqueued/processed (e.g. Redis was down). */
async function sweepWebhookEvents() {
  const stale = await prisma.webhookEvent.findMany({
    where: { processedAt: null, createdAt: { lt: new Date(Date.now() - 60_000) } },
    select: { id: true },
    take: 500,
    orderBy: { createdAt: 'asc' },
  });
  for (const ev of stale) {
    const job = await webhookQueue.getJob(`wh-${ev.id}`);
    if (job && (await job.isFailed())) await job.retry();
    else if (!job) await enqueueWebhookEvent(ev.id);
  }
}

/** Housekeeping: expired sessions, old processed webhook payloads. */
async function housekeeping() {
  await prisma.session.deleteMany({ where: { expiresAt: { lt: new Date() } } });
  await prisma.webhookEvent.deleteMany({ where: { processedAt: { lt: new Date(Date.now() - 30 * 86400_000) } } });
}

const timers = [
  setInterval(() => sweepWebhookEvents().catch((e) => log('sweep failed', e)), 60_000),
  setInterval(() => housekeeping().catch((e) => log('housekeeping failed', e)), 3600_000),
];

const stopCampaigns = await startCampaignWorkers(log);
await sweepWebhookEvents().catch((e) => log('initial sweep failed', e));
log('started');

async function shutdown() {
  log('shutting down');
  timers.forEach(clearInterval);
  await stopCampaigns();
  await Promise.all(workers.map((w) => w.close()));
  await prisma.$disconnect();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
