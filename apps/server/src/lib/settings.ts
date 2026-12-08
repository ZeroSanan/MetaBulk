import { prisma } from './prisma.js';
import { decrypt } from './crypto.js';

export interface MetaSettings {
  wabaId: string | null;
  graphApiVersion: string;
  accessToken: string | null;
  appSecret: string | null;
  verifyToken: string | null;
}

let cache: { value: MetaSettings; at: number } | null = null;
const TTL_MS = 30_000;

export async function getSettingsRow() {
  return prisma.appSetting.upsert({ where: { id: 1 }, update: {}, create: { id: 1 } });
}

/** Decrypted settings: server-side only, never send to the browser. */
export async function getMetaSettings(force = false): Promise<MetaSettings> {
  if (!force && cache && Date.now() - cache.at < TTL_MS) return cache.value;
  const row = await getSettingsRow();
  const value: MetaSettings = {
    wabaId: row.wabaId,
    graphApiVersion: row.graphApiVersion,
    accessToken: row.accessTokenEnc ? decrypt(row.accessTokenEnc) : null,
    appSecret: row.appSecretEnc ? decrypt(row.appSecretEnc) : null,
    verifyToken: row.verifyToken,
  };
  cache = { value, at: Date.now() };
  return value;
}

export function invalidateSettingsCache() {
  cache = null;
}
