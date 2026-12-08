import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';
import type { Role } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { randomToken, sha256, timingSafeEqualStr } from '../lib/crypto.js';
import { config } from '../config.js';

export const SESSION_COOKIE = 'mb_sid';
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const TOUCH_INTERVAL_MS = 5 * 60_000;

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  role: Role;
}

declare module 'fastify' {
  interface FastifyRequest {
    user: AuthUser | null;
    sessionId: string | null;
    csrfToken: string | null;
  }
  interface FastifyContextConfig {
    /** Route does not require a logged-in user. */
    public?: boolean;
    /** Skip CSRF check (only for routes that authenticate by other means, e.g. Meta signature). */
    skipCsrf?: boolean;
  }
}

export async function createSession(reply: FastifyReply, req: FastifyRequest, userId: string) {
  const token = randomToken(32);
  const csrfToken = randomToken(24);
  const expiresAt = new Date(Date.now() + config.SESSION_TTL_HOURS * 3600_000);
  await prisma.session.create({
    data: {
      id: sha256(token),
      userId,
      csrfToken,
      ip: req.ip,
      userAgent: String(req.headers['user-agent'] ?? '').slice(0, 300),
      expiresAt,
    },
  });
  reply.setCookie(SESSION_COOKIE, token, {
    path: '/',
    httpOnly: true,
    secure: config.secureCookies,
    sameSite: 'lax',
    expires: expiresAt,
  });
  return { csrfToken };
}

export async function destroySession(reply: FastifyReply, req: FastifyRequest) {
  if (req.sessionId) await prisma.session.deleteMany({ where: { id: req.sessionId } });
  reply.clearCookie(SESSION_COOKIE, { path: '/' });
}

export function requireRole(...roles: Role[]) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    if (!req.user) return reply.code(401).send({ error: 'Not authenticated' });
    if (!roles.includes(req.user.role)) return reply.code(403).send({ error: 'Forbidden' });
  };
}

export const requireAdmin = requireRole('ADMIN');

function originAllowed(req: FastifyRequest): boolean {
  const origin = req.headers.origin;
  if (!origin) return true; // same-origin requests from some browsers omit Origin; CSRF token still required
  try {
    const allowed = new URL(config.APP_URL).origin;
    const self = `${req.protocol}://${req.headers.host}`;
    return origin === allowed || origin === self;
  } catch {
    return false;
  }
}

export default fp(async function authPlugin(app: FastifyInstance) {
  app.decorateRequest('user', null);
  app.decorateRequest('sessionId', null);
  app.decorateRequest('csrfToken', null);

  app.addHook('onRequest', async (req, reply) => {
    const url = req.url;
    // Only API routes are session-protected; static SPA files and the webhook are handled separately.
    if (!url.startsWith('/api/')) return;
    const routeConfig = req.routeOptions.config ?? {};

    const raw = req.cookies[SESSION_COOKIE];
    if (raw) {
      const id = sha256(raw);
      const session = await prisma.session.findUnique({ where: { id }, include: { user: true } });
      if (session && session.expiresAt > new Date() && session.user.active) {
        req.user = { id: session.user.id, email: session.user.email, name: session.user.name, role: session.user.role };
        req.sessionId = session.id;
        req.csrfToken = session.csrfToken;
        if (Date.now() - session.lastSeenAt.getTime() > TOUCH_INTERVAL_MS) {
          // Sliding expiration
          const expiresAt = new Date(Date.now() + config.SESSION_TTL_HOURS * 3600_000);
          await prisma.session.update({ where: { id }, data: { lastSeenAt: new Date(), expiresAt } });
          reply.setCookie(SESSION_COOKIE, raw, {
            path: '/',
            httpOnly: true,
            secure: config.secureCookies,
            sameSite: 'lax',
            expires: expiresAt,
          });
        }
      } else if (session) {
        await prisma.session.delete({ where: { id } }).catch(() => {});
      }
    }

    if (!SAFE_METHODS.has(req.method) && !routeConfig.skipCsrf) {
      if (!originAllowed(req)) return reply.code(403).send({ error: 'Bad origin' });
      if (req.user) {
        const header = req.headers['x-csrf-token'];
        if (typeof header !== 'string' || !req.csrfToken || !timingSafeEqualStr(header, req.csrfToken)) {
          return reply.code(403).send({ error: 'Invalid CSRF token' });
        }
      }
    }

    if (!routeConfig.public && !req.user) return reply.code(401).send({ error: 'Not authenticated' });
  });
});
