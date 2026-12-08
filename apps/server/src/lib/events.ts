import { redis, createRedis } from './redis.js';

/** Realtime events published by API/worker and fanned out to browsers via SSE. */
export type RealtimeEvent =
  | { type: 'message.new'; conversationId: string; phoneNumberId: string; messageId: string }
  | { type: 'message.status'; conversationId: string; messageId: string; status: string }
  | { type: 'conversation.updated'; conversationId: string; phoneNumberId: string }
  | { type: 'campaign.stats'; campaignId: string };

const CHANNEL = 'metabulk:events';

export async function publish(event: RealtimeEvent): Promise<void> {
  await redis.publish(CHANNEL, JSON.stringify(event));
}

export function subscribe(handler: (e: RealtimeEvent) => void): () => Promise<void> {
  const sub = createRedis();
  sub.subscribe(CHANNEL).catch((err) => console.error('Redis subscribe failed', err));
  sub.on('message', (_ch, msg) => {
    try {
      handler(JSON.parse(msg));
    } catch {
      /* ignore malformed */
    }
  });
  return async () => {
    await sub.quit();
  };
}
