import type { FastifyReply } from 'fastify';
import { z, type ZodTypeAny } from 'zod';

export class HttpError extends Error {
  constructor(public statusCode: number, message: string) {
    super(message);
  }
}

export function parse<T extends ZodTypeAny>(schema: T, data: unknown): z.infer<T> {
  const r = schema.safeParse(data);
  if (!r.success) {
    const msg = r.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ');
    throw new HttpError(400, msg);
  }
  return r.data;
}

export function notFound(reply: FastifyReply, what = 'Not found') {
  return reply.code(404).send({ error: what });
}

/** Query strings: treat `?foo=` as absent so optional enums/filters validate. */
export function cleanQuery(q: unknown): Record<string, unknown> {
  return Object.fromEntries(Object.entries((q ?? {}) as Record<string, unknown>).filter(([, v]) => v !== '' && v !== undefined));
}
