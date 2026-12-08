import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { createSession, destroySession } from '../plugins/auth.js';
import { dummyVerify, hashPassword, passwordProblem, verifyPassword } from '../lib/password.js';
import { parse, HttpError } from '../lib/http.js';
import { audit } from '../lib/audit.js';

const MAX_FAILED = 5;
const LOCK_MINUTES = 15;

export default async function authRoutes(app: FastifyInstance) {
  app.post(
    '/api/auth/login',
    {
      config: {
        public: true,
        rateLimit: { max: 10, timeWindow: '15 minutes', keyGenerator: (req) => `login:${req.ip}` },
      },
    },
    async (req, reply) => {
      const { email, password } = parse(z.object({ email: z.string().email().max(200), password: z.string().min(1).max(200) }), req.body);
      const user = await prisma.user.findUnique({ where: { email: email.toLowerCase() } });
      if (!user || !user.active) {
        await dummyVerify(password);
        throw new HttpError(401, 'Invalid email or password');
      }
      if (user.lockedUntil && user.lockedUntil > new Date()) {
        throw new HttpError(429, 'Account temporarily locked after failed attempts. Try again later.');
      }
      if (!(await verifyPassword(user.passwordHash, password))) {
        const failed = user.failedLoginCount + 1;
        await prisma.user.update({
          where: { id: user.id },
          data: {
            failedLoginCount: failed >= MAX_FAILED ? 0 : failed,
            lockedUntil: failed >= MAX_FAILED ? new Date(Date.now() + LOCK_MINUTES * 60_000) : null,
          },
        });
        throw new HttpError(401, 'Invalid email or password');
      }
      await prisma.user.update({ where: { id: user.id }, data: { failedLoginCount: 0, lockedUntil: null, lastLoginAt: new Date() } });
      // Drop any pre-existing session cookie (session fixation)
      if (req.sessionId) await destroySession(reply, req);
      const { csrfToken } = await createSession(reply, req, user.id);
      req.user = { id: user.id, email: user.email, name: user.name, role: user.role };
      await audit(req, 'auth.login');
      return { user: req.user, csrfToken };
    },
  );

  app.post('/api/auth/logout', async (req, reply) => {
    await destroySession(reply, req);
    return { ok: true };
  });

  app.get('/api/auth/me', { config: { public: true } }, async (req) => {
    if (!req.user) return { user: null, csrfToken: null };
    return { user: req.user, csrfToken: req.csrfToken };
  });

  app.post('/api/auth/change-password', async (req) => {
    const body = parse(z.object({ currentPassword: z.string(), newPassword: z.string() }), req.body);
    const user = await prisma.user.findUniqueOrThrow({ where: { id: req.user!.id } });
    if (!(await verifyPassword(user.passwordHash, body.currentPassword))) throw new HttpError(400, 'Current password is incorrect');
    const problem = passwordProblem(body.newPassword);
    if (problem) throw new HttpError(400, problem);
    await prisma.user.update({ where: { id: user.id }, data: { passwordHash: await hashPassword(body.newPassword) } });
    // Invalidate other sessions
    await prisma.session.deleteMany({ where: { userId: user.id, NOT: { id: req.sessionId! } } });
    await audit(req, 'auth.change_password');
    return { ok: true };
  });
}
