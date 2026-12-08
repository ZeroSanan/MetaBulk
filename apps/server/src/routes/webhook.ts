import type { FastifyInstance } from 'fastify';
import { prisma } from '../lib/prisma.js';
import { getMetaSettings } from '../lib/settings.js';
import { timingSafeEqualStr, verifyMetaSignature } from '../lib/crypto.js';
import { enqueueWebhookEvent } from '../queues.js';

declare module 'fastify' {
  interface FastifyRequest {
    rawBody?: Buffer;
  }
}

/**
 * Meta webhook endpoint. Registered as an encapsulated plugin so the raw-body JSON
 * parser below only applies here (signature must be computed over the exact bytes).
 */
export default async function webhookRoutes(app: FastifyInstance) {
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'buffer', bodyLimit: 5 * 1024 * 1024 }, (req, body, done) => {
    req.rawBody = body as Buffer;
    try {
      done(null, JSON.parse((body as Buffer).toString('utf8')));
    } catch {
      const err: any = new Error('Invalid JSON');
      err.statusCode = 400;
      done(err, undefined);
    }
  });

  // Verification handshake: Meta calls this once when you save the callback URL.
  app.get('/webhook', { config: { public: true } }, async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    const { verifyToken } = await getMetaSettings(true);
    if (
      q['hub.mode'] === 'subscribe' &&
      verifyToken &&
      typeof q['hub.verify_token'] === 'string' &&
      timingSafeEqualStr(q['hub.verify_token'], verifyToken)
    ) {
      return reply.type('text/plain').send(q['hub.challenge'] ?? '');
    }
    req.log.warn('Webhook verification failed');
    return reply.code(403).send('Forbidden');
  });

  app.post('/webhook', { config: { public: true, skipCsrf: true } }, async (req, reply) => {
    const { appSecret } = await getMetaSettings();
    if (!appSecret) {
      req.log.error('Webhook received but app secret is not configured');
      return reply.code(503).send({ error: 'Not configured' });
    }
    const sig = req.headers['x-hub-signature-256'];
    if (!req.rawBody || !verifyMetaSignature(req.rawBody, typeof sig === 'string' ? sig : undefined, appSecret)) {
      req.log.warn({ ip: req.ip }, 'Webhook signature mismatch');
      return reply.code(401).send({ error: 'Invalid signature' });
    }

    // Persist first, acknowledge fast, process asynchronously (Meta retries if we are slow or non-2xx).
    const event = await prisma.webhookEvent.create({ data: { payload: req.body as any } });
    try {
      await enqueueWebhookEvent(event.id);
    } catch (err) {
      // Redis hiccup: the worker's sweeper will pick up unprocessed events.
      req.log.error({ err }, 'Failed to enqueue webhook event');
    }
    return reply.code(200).send({ ok: true });
  });
}
