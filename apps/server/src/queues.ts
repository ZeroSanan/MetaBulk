import { Queue } from 'bullmq';
import { createRedis } from './lib/redis.js';

export const connection = createRedis();

export const QUEUE_WEBHOOK = 'webhook';
export const QUEUE_MEDIA = 'media-download';
export const QUEUE_CAMPAIGN = 'campaign-control';
/** One send queue per sender number so each gets its own rate limiter. */
export const sendQueueName = (phoneNumberRowId: string) => `send-${phoneNumberRowId}`;

export const webhookQueue = new Queue(QUEUE_WEBHOOK, {
  connection,
  defaultJobOptions: { attempts: 8, backoff: { type: 'exponential', delay: 2000 }, removeOnComplete: 1000, removeOnFail: 5000 },
});

export const mediaQueue = new Queue(QUEUE_MEDIA, {
  connection,
  defaultJobOptions: { attempts: 5, backoff: { type: 'exponential', delay: 3000 }, removeOnComplete: 1000, removeOnFail: 5000 },
});

export const campaignQueue = new Queue(QUEUE_CAMPAIGN, {
  connection,
  defaultJobOptions: { attempts: 3, backoff: { type: 'exponential', delay: 5000 }, removeOnComplete: 500, removeOnFail: 1000 },
});

const sendQueues = new Map<string, Queue>();
export function getSendQueue(phoneNumberRowId: string): Queue {
  let q = sendQueues.get(phoneNumberRowId);
  if (!q) {
    q = new Queue(sendQueueName(phoneNumberRowId), {
      connection,
      defaultJobOptions: {
        attempts: 6,
        backoff: { type: 'exponential', delay: 5000 },
        removeOnComplete: 5000,
        removeOnFail: 10000,
      },
    });
    sendQueues.set(phoneNumberRowId, q);
  }
  return q;
}

export async function enqueueWebhookEvent(eventId: string) {
  await webhookQueue.add('process', { eventId }, { jobId: `wh-${eventId}` });
}

export async function enqueueMediaDownload(mediaRowId: string) {
  await mediaQueue.add('download', { mediaRowId }, { jobId: `media-${mediaRowId}` });
}
