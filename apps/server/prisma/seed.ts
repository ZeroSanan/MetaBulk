import { PrismaClient } from '@prisma/client';
import { hashPassword, passwordProblem } from '../src/lib/password.js';
import { encrypt } from '../src/lib/crypto.js';

const prisma = new PrismaClient();

async function main() {
  const email = (process.env.SEED_ADMIN_EMAIL ?? '').toLowerCase().trim();
  const password = process.env.SEED_ADMIN_PASSWORD ?? '';
  const name = process.env.SEED_ADMIN_NAME || 'Admin';
  if (!email || !password) throw new Error('Set SEED_ADMIN_EMAIL and SEED_ADMIN_PASSWORD in .env');
  const problem = passwordProblem(password);
  if (problem) throw new Error(`SEED_ADMIN_PASSWORD: ${problem}`);

  const existing = await prisma.user.findUnique({ where: { email } });
  if (existing) {
    console.log(`Admin ${email} already exists, leaving it unchanged.`);
  } else {
    await prisma.user.create({ data: { email, name, role: 'ADMIN', passwordHash: await hashPassword(password) } });
    console.log(`Created admin ${email}`);
  }

  // Optional bootstrap of Meta settings from env (only fills empty fields).
  const row = await prisma.appSetting.upsert({ where: { id: 1 }, update: {}, create: { id: 1 } });
  const data: Record<string, string> = {};
  if (!row.wabaId && process.env.META_WABA_ID) data.wabaId = process.env.META_WABA_ID;
  if (!row.accessTokenEnc && process.env.META_ACCESS_TOKEN) data.accessTokenEnc = encrypt(process.env.META_ACCESS_TOKEN);
  if (!row.appSecretEnc && process.env.META_APP_SECRET) data.appSecretEnc = encrypt(process.env.META_APP_SECRET);
  if (!row.verifyToken && process.env.META_VERIFY_TOKEN) data.verifyToken = process.env.META_VERIFY_TOKEN;
  if (process.env.META_GRAPH_VERSION) data.graphApiVersion = process.env.META_GRAPH_VERSION;
  if (Object.keys(data).length) {
    await prisma.appSetting.update({ where: { id: 1 }, data });
    console.log(`Bootstrapped settings: ${Object.keys(data).join(', ')}`);
  }
}

main()
  .catch((e) => {
    console.error(e.message ?? e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
