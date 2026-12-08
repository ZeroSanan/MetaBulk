import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { requireAdmin } from '../plugins/auth.js';
import { hashPassword, passwordProblem } from '../lib/password.js';
import { parse, HttpError } from '../lib/http.js';
import { audit } from '../lib/audit.js';

const publicUser = { id: true, email: true, name: true, role: true, active: true, lastLoginAt: true, createdAt: true } as const;

export default async function userRoutes(app: FastifyInstance) {
  // Minimal list for assignment dropdowns (any logged-in user)
  app.get('/api/users/agents', async () => {
    return prisma.user.findMany({ where: { active: true }, select: { id: true, name: true, role: true }, orderBy: { name: 'asc' } });
  });

  app.get('/api/users', { preHandler: requireAdmin }, async () => {
    return prisma.user.findMany({ select: publicUser, orderBy: { createdAt: 'asc' } });
  });

  app.post('/api/users', { preHandler: requireAdmin }, async (req) => {
    const body = parse(
      z.object({ email: z.string().email(), name: z.string().min(1).max(100), role: z.enum(['ADMIN', 'AGENT']), password: z.string() }),
      req.body,
    );
    const problem = passwordProblem(body.password);
    if (problem) throw new HttpError(400, problem);
    const email = body.email.toLowerCase();
    if (await prisma.user.findUnique({ where: { email } })) throw new HttpError(409, 'A user with this email already exists');
    const user = await prisma.user.create({
      data: { email, name: body.name, role: body.role, passwordHash: await hashPassword(body.password) },
      select: publicUser,
    });
    await audit(req, 'user.create', { userId: user.id, role: user.role });
    return user;
  });

  app.patch('/api/users/:id', { preHandler: requireAdmin }, async (req) => {
    const { id } = req.params as { id: string };
    const body = parse(
      z.object({
        name: z.string().min(1).max(100).optional(),
        role: z.enum(['ADMIN', 'AGENT']).optional(),
        active: z.boolean().optional(),
        password: z.string().optional(),
      }),
      req.body,
    );
    if (id === req.user!.id && (body.role === 'AGENT' || body.active === false)) {
      throw new HttpError(400, 'You cannot demote or deactivate yourself');
    }
    const data: any = { name: body.name, role: body.role, active: body.active };
    if (body.password) {
      const problem = passwordProblem(body.password);
      if (problem) throw new HttpError(400, problem);
      data.passwordHash = await hashPassword(body.password);
      data.failedLoginCount = 0;
      data.lockedUntil = null;
    }
    const user = await prisma.user.update({ where: { id }, data, select: publicUser });
    if (body.active === false || body.password) await prisma.session.deleteMany({ where: { userId: id } });
    await audit(req, 'user.update', { userId: id, fields: Object.keys(body).filter((k) => k !== 'password'), passwordReset: !!body.password });
    return user;
  });
}
