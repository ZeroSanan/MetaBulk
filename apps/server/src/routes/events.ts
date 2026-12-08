import type { FastifyInstance } from 'fastify';
import type { ServerResponse } from 'node:http';
import { subscribe, type RealtimeEvent } from '../lib/events.js';

/** Server-Sent Events stream for live inbox/campaign updates. One Redis subscription per API process. */
export default async function eventRoutes(app: FastifyInstance) {
  const clients = new Set<ServerResponse>();
  const unsubscribe = subscribe((event: RealtimeEvent) => {
    const data = `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
    for (const res of clients) res.write(data);
  });
  const heartbeat = setInterval(() => {
    for (const res of clients) res.write(': ping\n\n');
  }, 25_000);

  app.addHook('onClose', async () => {
    clearInterval(heartbeat);
    for (const res of clients) res.end();
    await unsubscribe();
  });

  app.get('/api/events', async (req, reply) => {
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no', // disable Nginx buffering
    });
    res.write(`retry: 3000\nevent: ready\ndata: {}\n\n`);
    clients.add(res);
    req.raw.on('close', () => clients.delete(res));
  });
}
