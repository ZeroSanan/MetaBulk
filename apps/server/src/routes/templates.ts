import type { FastifyInstance } from 'fastify';
import { prisma } from '../lib/prisma.js';
import { requireAdmin } from '../plugins/auth.js';
import { getSettingsRow } from '../lib/settings.js';
import { listTemplates } from '../lib/meta.js';
import { extractVariables, renderTemplateText } from '../lib/templates.js';
import { HttpError } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { toSendError } from '../services/outbound.js';

export default async function templateRoutes(app: FastifyInstance) {
  app.get('/api/templates', async (req) => {
    const q = req.query as { status?: string; category?: string };
    const rows = await prisma.template.findMany({
      where: { status: q.status || undefined, category: q.category || undefined },
      orderBy: [{ name: 'asc' }, { language: 'asc' }],
    });
    return rows.map((t) => ({ ...t, variables: extractVariables(t), preview: renderTemplateText(t) }));
  });

  app.post('/api/templates/sync', { preHandler: requireAdmin }, async (req) => {
    const row = await getSettingsRow();
    if (!row.wabaId) throw new HttpError(400, 'Set the WABA ID in Settings first');
    let remote;
    try {
      remote = await listTemplates(row.wabaId);
    } catch (err) {
      const e = toSendError(err);
      throw new HttpError(e.statusCode, e.message);
    }
    const seen: string[] = [];
    for (const t of remote) {
      seen.push(t.id);
      const data = {
        name: t.name,
        language: t.language,
        category: t.category,
        status: t.status,
        parameterFormat: t.parameter_format ?? 'POSITIONAL',
        components: t.components ?? [],
        syncedAt: new Date(),
      };
      // (name, language) is unique on Meta's side; a deleted+recreated template gets a new id,
      // so match on either key and update in place (campaigns keep their reference).
      const existing = await prisma.template.findFirst({
        where: { OR: [{ metaId: t.id }, { name: t.name, language: t.language }] },
      });
      if (existing) await prisma.template.update({ where: { id: existing.id }, data: { metaId: t.id, ...data } });
      else await prisma.template.create({ data: { metaId: t.id, ...data } });
    }
    // Templates deleted on Meta: mark instead of deleting (campaigns may reference them)
    await prisma.template.updateMany({ where: { metaId: { notIn: seen } }, data: { status: 'DELETED' } });
    await audit(req, 'templates.sync', { count: remote.length });
    return { synced: remote.length };
  });
}
