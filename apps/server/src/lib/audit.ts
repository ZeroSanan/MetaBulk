import type { FastifyRequest } from 'fastify';
import { prisma } from './prisma.js';

export async function audit(req: FastifyRequest, action: string, details?: Record<string, unknown>) {
  await prisma.auditLog
    .create({ data: { userId: req.user?.id ?? null, action, details: (details ?? undefined) as any, ip: req.ip } })
    .catch((err) => req.log.error({ err }, 'audit log failed'));
}
