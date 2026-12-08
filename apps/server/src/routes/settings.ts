import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { requireAdmin } from '../plugins/auth.js';
import { encrypt, decrypt, mask, randomToken } from '../lib/crypto.js';
import { getSettingsRow, invalidateSettingsCache } from '../lib/settings.js';
import { graph, listPhoneNumbers, MetaApiError } from '../lib/meta.js';
import { parse, HttpError } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { config } from '../config.js';
import { DEFAULT_PRICING } from '../lib/pricing.js';

async function view() {
  const row = await getSettingsRow();
  return {
    wabaId: row.wabaId,
    graphApiVersion: row.graphApiVersion,
    // Secrets are never returned: only whether they are set and their last 4 chars.
    accessToken: { set: !!row.accessTokenEnc, hint: row.accessTokenEnc ? mask(decrypt(row.accessTokenEnc)) : null },
    appSecret: { set: !!row.appSecretEnc, hint: row.appSecretEnc ? mask(decrypt(row.appSecretEnc)) : null },
    verifyToken: row.verifyToken,
    webhookUrl: new URL('/webhook', config.APP_URL).toString(),
    pricing: row.pricing ?? DEFAULT_PRICING,
    pricingCurrency: row.pricingCurrency,
    updatedAt: row.updatedAt,
  };
}

export default async function settingsRoutes(app: FastifyInstance) {
  app.get('/api/settings', { preHandler: requireAdmin }, view);

  app.put('/api/settings', { preHandler: requireAdmin }, async (req) => {
    const body = parse(
      z.object({
        wabaId: z.string().regex(/^\d*$/, 'WABA ID is numeric').max(30).optional(),
        graphApiVersion: z.string().regex(/^v\d+\.\d+$/, 'Format like v23.0').optional(),
        accessToken: z.string().max(1000).optional(), // empty/omitted = keep current
        appSecret: z.string().max(200).optional(),
        verifyToken: z.string().min(8).max(200).optional(),
        pricing: z.record(z.record(z.number().min(0))).optional(),
        pricingCurrency: z.string().max(5).optional(),
      }),
      req.body,
    );
    await getSettingsRow();
    const data: any = {};
    if (body.wabaId !== undefined) data.wabaId = body.wabaId || null;
    if (body.graphApiVersion) data.graphApiVersion = body.graphApiVersion;
    if (body.accessToken?.trim()) data.accessTokenEnc = encrypt(body.accessToken.trim());
    if (body.appSecret?.trim()) data.appSecretEnc = encrypt(body.appSecret.trim());
    if (body.verifyToken) data.verifyToken = body.verifyToken;
    if (body.pricing) data.pricing = body.pricing;
    if (body.pricingCurrency) data.pricingCurrency = body.pricingCurrency;
    await prisma.appSetting.update({ where: { id: 1 }, data });
    invalidateSettingsCache();
    await audit(req, 'settings.update', { fields: Object.keys(data).map((k) => k.replace(/Enc$/, '')) });
    return view();
  });

  app.post('/api/settings/verify-token', { preHandler: requireAdmin }, async (req) => {
    const token = randomToken(24);
    await getSettingsRow();
    await prisma.appSetting.update({ where: { id: 1 }, data: { verifyToken: token } });
    invalidateSettingsCache();
    await audit(req, 'settings.verify_token_regenerated');
    return view();
  });

  /** Checks the token + WABA ID by listing the account's phone numbers. */
  app.post('/api/settings/test', { preHandler: requireAdmin }, async () => {
    const row = await getSettingsRow();
    if (!row.wabaId) throw new HttpError(400, 'Set the WABA ID first');
    try {
      const numbers = await listPhoneNumbers(row.wabaId);
      return { ok: true, numbers: numbers.map((n) => ({ id: n.id, display: n.display_phone_number, name: n.verified_name })) };
    } catch (err) {
      if (err instanceof MetaApiError) return { ok: false, error: `${err.code ?? err.httpStatus}: ${err.message}` };
      throw err;
    }
  });

  /** Subscribes this Meta app to the WABA's webhooks (required once per WABA, otherwise no messages arrive). */
  app.post('/api/settings/subscribe-app', { preHandler: requireAdmin }, async (req) => {
    const row = await getSettingsRow();
    if (!row.wabaId) throw new HttpError(400, 'Set the WABA ID first');
    try {
      await graph(`${row.wabaId}/subscribed_apps`, { method: 'POST' });
      const list = await graph<{ data: any[] }>(`${row.wabaId}/subscribed_apps`);
      await audit(req, 'settings.subscribe_app');
      return { ok: true, apps: list.data.map((a) => a.whatsapp_business_api_data?.name ?? a.name ?? a.id) };
    } catch (err) {
      if (err instanceof MetaApiError) return { ok: false, error: `${err.code ?? err.httpStatus}: ${err.message}` };
      throw err;
    }
  });
}
