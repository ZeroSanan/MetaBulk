import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { parse, HttpError, cleanQuery } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { publish } from '../lib/events.js';
import { renderTemplateText } from '../lib/templates.js';
import { toE164 } from '../lib/phone.js';
import {
  audienceSchema,
  campaignStats,
  estimateCampaign,
  mappingSchema,
  resolveValues,
  validateMapping,
} from '../services/campaigns.js';

const createBody = z.object({
  name: z.string().trim().min(1).max(120),
  phoneNumberId: z.string(),
  templateId: z.string(),
  audience: audienceSchema,
  variableMapping: mappingSchema,
  /** ISO time; omitted/null = send now */
  scheduledAt: z.string().datetime({ offset: true }).nullable().optional(),
});

export default async function campaignRoutes(app: FastifyInstance) {
  app.get('/api/campaigns', async () => {
    const rows = await prisma.campaign.findMany({
      orderBy: { createdAt: 'desc' },
      take: 200,
      include: {
        phoneNumber: { select: { displayNumber: true, label: true } },
        template: { select: { name: true, language: true, category: true } },
        createdBy: { select: { name: true } },
      },
    });
    return Promise.all(rows.map(async (c) => ({ ...c, stats: await campaignStats(c.id) })));
  });

  app.get('/api/campaigns/:id', async (req) => {
    const { id } = req.params as { id: string };
    const c = await prisma.campaign.findUnique({
      where: { id },
      include: {
        phoneNumber: { select: { id: true, displayNumber: true, label: true, sendRatePerSec: true } },
        template: true,
        createdBy: { select: { name: true } },
      },
    });
    if (!c) throw new HttpError(404, 'Campaign not found');
    const errors = await prisma.campaignRecipient.groupBy({
      by: ['errorCode', 'errorMessage'],
      where: { campaignId: id, state: 'FAILED' },
      _count: { _all: true },
      orderBy: { _count: { errorCode: 'desc' } },
      take: 10,
    });
    return {
      ...c,
      templatePreview: renderTemplateText(c.template),
      stats: await campaignStats(id),
      topErrors: errors.map((e) => ({ code: e.errorCode, message: e.errorMessage, count: e._count._all })),
    };
  });

  app.get('/api/campaigns/:id/recipients', async (req) => {
    const { id } = req.params as { id: string };
    const q = parse(
      z.object({
        state: z.enum(['PENDING', 'QUEUED', 'SENT', 'DELIVERED', 'READ', 'FAILED', 'SKIPPED']).optional(),
        page: z.coerce.number().int().min(1).default(1),
      }),
      cleanQuery(req.query),
    );
    const where = { campaignId: id, state: q.state };
    const [items, total] = await Promise.all([
      prisma.campaignRecipient.findMany({
        where,
        include: { contact: { select: { id: true, name: true, phone: true } } },
        orderBy: { updatedAt: 'desc' },
        skip: (q.page - 1) * 50,
        take: 50,
      }),
      prisma.campaignRecipient.count({ where }),
    ]);
    return { items, total };
  });

  app.post('/api/campaigns/estimate', async (req) => {
    const body = parse(z.object({ phoneNumberId: z.string(), templateId: z.string(), audience: audienceSchema }), req.body);
    try {
      return await estimateCampaign(body.phoneNumberId, body.templateId, body.audience);
    } catch (err) {
      throw new HttpError(400, (err as Error).message);
    }
  });

  /** Renders the message for a few sample contacts so users can check their variable mapping. */
  app.post('/api/campaigns/preview', async (req) => {
    const body = parse(z.object({ templateId: z.string(), audience: audienceSchema, variableMapping: mappingSchema }), req.body);
    const tpl = await prisma.template.findUnique({ where: { id: body.templateId } });
    if (!tpl) throw new HttpError(404, 'Template not found');
    const { audienceWhere } = await import('../services/campaigns.js');
    const sample = await prisma.contact.findMany({ where: audienceWhere(body.audience), take: 3, orderBy: { createdAt: 'desc' } });
    return {
      problems: validateMapping(tpl, body.variableMapping),
      samples: sample.map((c) => ({ contact: { name: c.name, phone: c.phone }, text: renderTemplateText(tpl, resolveValues(body.variableMapping, c)) })),
    };
  });

  app.post('/api/campaigns', async (req) => {
    const body = parse(createBody, req.body);
    const [number, tpl] = await Promise.all([
      prisma.phoneNumber.findUnique({ where: { id: body.phoneNumberId } }),
      prisma.template.findUnique({ where: { id: body.templateId } }),
    ]);
    if (!number?.active) throw new HttpError(400, 'Sender number not found or disabled');
    if (!tpl) throw new HttpError(400, 'Template not found');
    if (tpl.status !== 'APPROVED') throw new HttpError(400, `Template is ${tpl.status}; only APPROVED templates can be used`);
    const problems = validateMapping(tpl, body.variableMapping);
    if (problems.length) throw new HttpError(400, problems.join('; '));
    const scheduledAt = body.scheduledAt ? new Date(body.scheduledAt) : new Date();
    if (body.scheduledAt && scheduledAt.getTime() < Date.now() - 60_000) throw new HttpError(400, 'Scheduled time is in the past');

    const est = await estimateCampaign(number.id, tpl.id, body.audience);
    if (est.recipients === 0) throw new HttpError(400, 'No opted-in contacts match this audience');

    const c = await prisma.campaign.create({
      data: {
        name: body.name,
        phoneNumberId: number.id,
        templateId: tpl.id,
        audience: body.audience,
        variableMapping: body.variableMapping,
        state: 'SCHEDULED', // the worker's scheduler starts it at scheduledAt (≤ 15 s for "send now")
        scheduledAt,
        estimatedCost: est.estimatedCost,
        totalRecipients: est.recipients,
        createdById: req.user!.id,
      },
    });
    await audit(req, 'campaign.create', { id: c.id, recipients: est.recipients, scheduledAt });
    return c;
  });

  /** Sends the campaign's template to one number (e.g. your own) to check how it looks. */
  app.post('/api/campaigns/test-send', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req) => {
    const body = parse(
      z.object({ phone: z.string(), phoneNumberId: z.string(), templateId: z.string(), variableMapping: mappingSchema }),
      req.body,
    );
    const phone = toE164(body.phone);
    if (!phone) throw new HttpError(400, 'Invalid phone number');
    const contact = await prisma.contact.upsert({ where: { phone }, update: {}, create: { phone, optInSource: 'campaign test' } });
    const { getOrCreateConversation } = await import('../services/messages.js');
    const { sendInConversation, SendError } = await import('../services/outbound.js');
    const convo = await getOrCreateConversation(contact.id, body.phoneNumberId);
    try {
      await sendInConversation(convo.id, { kind: 'template', templateId: body.templateId, values: resolveValues(body.variableMapping, contact) }, req.user!.id);
    } catch (err) {
      if (err instanceof SendError) throw new HttpError(err.statusCode, err.message);
      throw err;
    }
    return { ok: true, conversationId: convo.id };
  });

  const transition = (action: 'pause' | 'resume' | 'cancel') => async (req: any) => {
    const { id } = req.params as { id: string };
    const c = await prisma.campaign.findUnique({ where: { id } });
    if (!c) throw new HttpError(404, 'Campaign not found');
    const allowed: Record<string, string[]> = {
      pause: ['RUNNING', 'SCHEDULED'],
      resume: ['PAUSED'],
      cancel: ['RUNNING', 'SCHEDULED', 'PAUSED', 'DRAFT'],
    };
    if (!allowed[action].includes(c.state)) throw new HttpError(409, `Cannot ${action} a ${c.state.toLowerCase()} campaign`);
    let state = c.state;
    if (action === 'pause') state = 'PAUSED';
    if (action === 'resume') state = c.startedAt ? 'RUNNING' : 'SCHEDULED';
    if (action === 'cancel') state = 'CANCELLED';
    const updated = await prisma.campaign.update({ where: { id }, data: { state, ...(action === 'cancel' ? { completedAt: new Date() } : {}) } });
    if (action === 'cancel') {
      await prisma.campaignRecipient.updateMany({
        where: { campaignId: id, state: { in: ['PENDING', 'QUEUED'] } },
        data: { state: 'SKIPPED', errorMessage: 'Campaign cancelled' },
      });
    }
    await audit(req, `campaign.${action}`, { id });
    await publish({ type: 'campaign.stats', campaignId: id });
    return updated;
  };
  app.post('/api/campaigns/:id/pause', transition('pause'));
  app.post('/api/campaigns/:id/resume', transition('resume'));
  app.post('/api/campaigns/:id/cancel', transition('cancel'));

  /** Re-queue failed recipients (e.g. after fixing a template or a temporary outage). */
  app.post('/api/campaigns/:id/retry-failed', async (req) => {
    const { id } = req.params as { id: string };
    const c = await prisma.campaign.findUnique({ where: { id } });
    if (!c) throw new HttpError(404, 'Campaign not found');
    if (!['COMPLETED', 'RUNNING', 'PAUSED', 'FAILED'].includes(c.state)) throw new HttpError(409, 'Campaign is not in a retryable state');
    const r = await prisma.campaignRecipient.updateMany({
      where: { campaignId: id, state: 'FAILED', NOT: { errorCode: { in: [131050, 131026] } } },
      data: { state: 'PENDING', messageId: null, attempts: 0, errorCode: null, errorMessage: null },
    });
    await prisma.campaign.update({ where: { id }, data: { state: 'RUNNING', completedAt: null } });
    await audit(req, 'campaign.retry_failed', { id, count: r.count });
    return { requeued: r.count };
  });
}
