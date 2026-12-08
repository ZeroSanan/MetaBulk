import fs from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { prisma } from '../lib/prisma.js';
import { HttpError } from '../lib/http.js';
import { absoluteMediaPath, mediaKindForMime, saveMediaFile, SEND_LIMITS } from '../services/media.js';
import { config } from '../config.js';

const INLINE_SAFE = /^(image\/(jpeg|png|webp|gif)|audio\/|video\/(mp4|3gpp))/;

export default async function mediaRoutes(app: FastifyInstance) {
  /** Upload a file for sending. Returns a media id to use in POST /conversations/:id/messages. */
  app.post('/api/media', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req) => {
    const file = await req.file({ limits: { fileSize: config.MAX_UPLOAD_MB * 1024 * 1024, files: 1 } });
    if (!file) throw new HttpError(400, 'No file uploaded');
    const data = await file.toBuffer();
    if (file.file.truncated) throw new HttpError(413, `File exceeds ${config.MAX_UPLOAD_MB} MB`);
    const mime = (file.mimetype || 'application/octet-stream').split(';')[0].trim().toLowerCase();
    const kind = mediaKindForMime(mime);
    const limit = SEND_LIMITS[kind];
    if (data.length > limit.maxBytes) {
      throw new HttpError(413, `${kind} files can be at most ${Math.round(limit.maxBytes / 1024 / 1024)} MB on WhatsApp`);
    }
    const fileName = file.filename?.replace(/[^\w.\- ()]/g, '_').slice(0, 200) || null;
    const rel = await saveMediaFile(data, mime, fileName);
    const media = await prisma.media.create({ data: { storagePath: rel, mimeType: mime, fileName, sizeBytes: data.length } });
    return { id: media.id, mimeType: mime, fileName, sizeBytes: data.length, kind };
  });

  app.get('/api/media/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const media = await prisma.media.findUnique({ where: { id } });
    if (!media?.storagePath) throw new HttpError(404, 'Media not available');
    const abs = absoluteMediaPath(media.storagePath);
    if (!fs.existsSync(abs)) throw new HttpError(404, 'Media file missing on disk');
    const inline = INLINE_SAFE.test(media.mimeType) && (req.query as any).download !== '1';
    const name = (media.fileName ?? `${media.id}`).replace(/"/g, '');
    reply
      .header('Content-Type', inline ? media.mimeType : 'application/octet-stream')
      .header('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${name}"`)
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', "default-src 'none'; sandbox")
      .header('Cache-Control', 'private, max-age=86400');
    return reply.send(fs.createReadStream(abs));
  });
}
