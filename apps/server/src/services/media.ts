import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from '../config.js';
import { prisma } from '../lib/prisma.js';
import { downloadMediaUrl, getMediaInfo } from '../lib/meta.js';
import { publish } from '../lib/events.js';

export const MEDIA_ROOT = path.resolve(config.MEDIA_DIR);

const EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'audio/ogg': 'ogg',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/aac': 'aac',
  'audio/amr': 'amr',
  'video/mp4': 'mp4',
  'video/3gpp': '3gp',
  'application/pdf': 'pdf',
};

/** Outbound limits from WhatsApp Cloud API docs. */
export const SEND_LIMITS: Record<string, { mimes: string[]; maxBytes: number }> = {
  image: { mimes: ['image/jpeg', 'image/png'], maxBytes: 5 * 1024 * 1024 },
  audio: { mimes: ['audio/aac', 'audio/amr', 'audio/mpeg', 'audio/mp4', 'audio/ogg'], maxBytes: 16 * 1024 * 1024 },
  video: { mimes: ['video/mp4', 'video/3gpp'], maxBytes: 16 * 1024 * 1024 },
  document: { mimes: [], maxBytes: 100 * 1024 * 1024 }, // any mime
};

export function mediaKindForMime(mime: string): 'image' | 'audio' | 'video' | 'document' {
  const base = mime.split(';')[0].trim();
  if (SEND_LIMITS.image.mimes.includes(base)) return 'image';
  if (SEND_LIMITS.audio.mimes.includes(base)) return 'audio';
  if (SEND_LIMITS.video.mimes.includes(base)) return 'video';
  return 'document';
}

function safeExt(mime: string, fileName?: string | null): string {
  const fromName = fileName?.split('.').pop()?.toLowerCase();
  if (fromName && /^[a-z0-9]{1,8}$/.test(fromName)) return fromName;
  return EXT[mime.split(';')[0].trim()] ?? 'bin';
}

/** Saves bytes under MEDIA_ROOT/YYYY/MM/<uuid>.<ext> and returns the relative path. */
export async function saveMediaFile(data: Buffer, mime: string, fileName?: string | null): Promise<string> {
  const now = new Date();
  const rel = path.join(String(now.getUTCFullYear()), String(now.getUTCMonth() + 1).padStart(2, '0'), `${crypto.randomUUID()}.${safeExt(mime, fileName)}`);
  const abs = path.join(MEDIA_ROOT, rel);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, data, { mode: 0o640 });
  return rel;
}

export function absoluteMediaPath(rel: string): string {
  const abs = path.resolve(MEDIA_ROOT, rel);
  if (!abs.startsWith(MEDIA_ROOT + path.sep)) throw new Error('Invalid media path');
  return abs;
}

/** Worker job: fetch an inbound media file from Meta and store it locally. Meta URLs expire after ~5 minutes, media after 30 days. */
export async function downloadInboundMedia(mediaRowId: string): Promise<void> {
  const media = await prisma.media.findUnique({ where: { id: mediaRowId }, include: { messages: { take: 1 } } });
  if (!media || media.storagePath || !media.metaMediaId) return;
  try {
    const info = await getMediaInfo(media.metaMediaId);
    const data = await downloadMediaUrl(info.url);
    const rel = await saveMediaFile(data, info.mime_type || media.mimeType, media.fileName);
    await prisma.media.update({
      where: { id: media.id },
      data: { storagePath: rel, sizeBytes: data.length, mimeType: info.mime_type || media.mimeType, downloadError: null },
    });
    const msg = media.messages[0];
    if (msg) await publish({ type: 'message.status', conversationId: msg.conversationId, messageId: msg.id, status: msg.status });
  } catch (err) {
    await prisma.media.update({ where: { id: media.id }, data: { downloadError: String((err as Error).message).slice(0, 500) } });
    throw err;
  }
}
