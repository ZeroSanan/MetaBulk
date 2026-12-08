import fs from 'node:fs';
import path from 'node:path';
import Fastify, { type FastifyError } from 'fastify';
import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import { Prisma } from '@prisma/client';
import { config } from './config.js';
import { redis } from './lib/redis.js';
import { sha256 } from './lib/crypto.js';
import { HttpError } from './lib/http.js';
import authPlugin, { SESSION_COOKIE } from './plugins/auth.js';
import webhookRoutes from './routes/webhook.js';
import authRoutes from './routes/auth.js';
import userRoutes from './routes/users.js';
import settingsRoutes from './routes/settings.js';
import numberRoutes from './routes/numbers.js';
import templateRoutes from './routes/templates.js';
import conversationRoutes from './routes/conversations.js';
import mediaRoutes from './routes/media.js';
import eventRoutes from './routes/events.js';
import contactRoutes from './routes/contacts.js';
import campaignRoutes from './routes/campaigns.js';

export async function buildApp() {
  const app = Fastify({
    logger: {
      level: config.isProd ? 'info' : 'debug',
      redact: ['req.headers.cookie', 'req.headers["x-csrf-token"]', 'req.headers.authorization'],
      ...(config.isProd ? {} : { transport: undefined }),
    },
    // Trust exactly one proxy hop (Nginx) so req.ip is the real client IP.
    trustProxy: config.TRUST_PROXY === '1' ? (_addr: string, hop: number) => hop === 0 : false,
    bodyLimit: 2 * 1024 * 1024,
  });

  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        imgSrc: ["'self'", 'data:', 'blob:'],
        mediaSrc: ["'self'", 'blob:'],
        styleSrc: ["'self'", "'unsafe-inline'"],
        scriptSrc: ["'self'"],
        connectSrc: ["'self'"],
        frameAncestors: ["'none'"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
      },
    },
    hsts: config.secureCookies ? { maxAge: 31536000, includeSubDomains: true } : false,
    crossOriginEmbedderPolicy: false,
  });
  await app.register(cookie);
  await app.register(rateLimit, {
    global: true,
    max: 600,
    timeWindow: '1 minute',
    redis,
    nameSpace: 'mb-rl:',
    keyGenerator: (req) => {
      const sid = req.cookies?.[SESSION_COOKIE];
      return sid ? `s:${sha256(sid)}` : `ip:${req.ip}`;
    },
    // Meta can burst webhooks; they are protected by signature validation instead.
    allowList: (req) => req.url.startsWith('/webhook'),
  });
  await app.register(multipart);
  await app.register(authPlugin);

  app.setErrorHandler((err: FastifyError, req, reply) => {
    if (err instanceof HttpError) return reply.code(err.statusCode).send({ error: err.message });
    if (err instanceof Prisma.PrismaClientKnownRequestError) {
      if (err.code === 'P2025') return reply.code(404).send({ error: 'Not found' });
      if (err.code === 'P2002') return reply.code(409).send({ error: 'Already exists' });
    }
    if (err.statusCode && err.statusCode < 500) return reply.code(err.statusCode).send({ error: err.message });
    req.log.error({ err }, 'Unhandled error');
    return reply.code(500).send({ error: config.isProd ? 'Internal server error' : err.message });
  });

  app.get('/healthz', async () => {
    await redis.ping();
    return { ok: true };
  });

  await app.register(webhookRoutes);
  await app.register(authRoutes);
  await app.register(userRoutes);
  await app.register(settingsRoutes);
  await app.register(numberRoutes);
  await app.register(templateRoutes);
  await app.register(conversationRoutes);
  await app.register(mediaRoutes);
  await app.register(eventRoutes);
  await app.register(contactRoutes);
  await app.register(campaignRoutes);

  // Serve the built React app (single container deploy). In dev, Vite serves it instead.
  const webDist = config.WEB_DIST ?? path.resolve(process.cwd(), '../web/dist');
  if (fs.existsSync(path.join(webDist, 'index.html'))) {
    await app.register(fastifyStatic, { root: webDist, wildcard: false, index: false });
    const indexHtml = fs.readFileSync(path.join(webDist, 'index.html'));
    app.get('/*', (req, reply) => {
      const p = (req.params as any)['*'] as string;
      if (p.startsWith('api/')) return reply.code(404).send({ error: 'Not found' });
      if (p && fs.existsSync(path.join(webDist, p)) && !p.includes('..')) return reply.sendFile(p);
      return reply.type('text/html').header('Cache-Control', 'no-cache').send(indexHtml);
    });
  }
  return app;
}
