import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

// Minimal env so modules that read config can load without a real .env
process.env.DATABASE_URL ??= 'postgresql://x:y@localhost:5432/x';
process.env.ENCRYPTION_KEY ??= crypto.randomBytes(32).toString('base64');

const { encrypt, decrypt, verifyMetaSignature, mask } = await import('../src/lib/crypto.js');
const { toE164, waIdToE164 } = await import('../src/lib/phone.js');
const { detectOptKeyword } = await import('../src/services/optout.js');
const { extractVariables, buildTemplatePayload, renderTemplateText } = await import('../src/lib/templates.js');
const { nextStatus } = await import('../src/services/messages.js');
const { parseInboundMessage } = await import('../src/services/inbound.js');
const { contactField, resolveValues, audienceWhere } = await import('../src/services/campaigns.js');

test('AES-GCM round trip and tamper detection', () => {
  const c = encrypt('EAAG-secret');
  assert.notEqual(c, 'EAAG-secret');
  assert.equal(decrypt(c), 'EAAG-secret');
  const parts = c.split(':');
  parts[3] = Buffer.from('tampered').toString('base64');
  assert.throws(() => decrypt(parts.join(':')));
  assert.equal(mask('abcdefgh'), '••••efgh');
});

test('Meta webhook signature validation', () => {
  const body = Buffer.from('{"object":"whatsapp_business_account"}');
  const sig = 'sha256=' + crypto.createHmac('sha256', 's3cret').update(body).digest('hex');
  assert.equal(verifyMetaSignature(body, sig, 's3cret'), true);
  assert.equal(verifyMetaSignature(body, sig, 'other'), false);
  assert.equal(verifyMetaSignature(Buffer.from(body.toString() + ' '), sig, 's3cret'), false);
  assert.equal(verifyMetaSignature(body, undefined, 's3cret'), false);
  assert.equal(verifyMetaSignature(body, 'sha1=abc', 's3cret'), false);
});

test('E.164 normalization', () => {
  assert.equal(toE164('+1 (415) 555-0123'), '+14155550123');
  assert.equal(toE164('0014155550123'), '+14155550123');
  assert.equal(toE164('14155550123'), '+14155550123');
  assert.equal(toE164('(415) 555-0123', 'US'), '+14155550123');
  assert.equal(toE164('+44 7911 123456'), '+447911123456');
  assert.equal(toE164('12'), null);
  assert.equal(toE164(''), null);
  assert.equal(waIdToE164('919876543210'), '+919876543210');
});

test('opt-out / opt-in keywords', () => {
  for (const k of ['STOP', 'stop', ' Stop. ', 'unsubscribe', 'Stop promotions', 'opt out']) assert.equal(detectOptKeyword(k), 'out', k);
  for (const k of ['START', 'subscribe']) assert.equal(detectOptKeyword(k), 'in', k);
  for (const k of ['please stop calling me later', 'hi', '', null]) assert.equal(detectOptKeyword(k as any), null);
});

test('status transitions only move forward', () => {
  assert.equal(nextStatus('QUEUED', 'SENT'), 'SENT');
  assert.equal(nextStatus('READ', 'DELIVERED'), 'READ'); // out-of-order webhook
  assert.equal(nextStatus('DELIVERED', 'SENT'), 'DELIVERED');
  assert.equal(nextStatus('SENT', 'FAILED'), 'FAILED');
  assert.equal(nextStatus('DELIVERED', 'FAILED'), 'DELIVERED');
  assert.equal(nextStatus('FAILED', 'SENT'), 'FAILED');
});

const positional = {
  name: 'promo',
  language: 'en_US',
  parameterFormat: 'POSITIONAL',
  components: [
    { type: 'HEADER', format: 'TEXT', text: 'Hi {{1}}' },
    { type: 'BODY', text: 'Hello {{1}}, {{2}} off. Again {{1}}' },
    { type: 'BUTTONS', buttons: [{ type: 'URL', text: 'Shop', url: 'https://x.com/{{1}}' }, { type: 'QUICK_REPLY', text: 'Stop' }] },
  ],
};

test('template variable extraction and payload', () => {
  const v = extractVariables(positional);
  assert.deepEqual(v.header, ['1']);
  assert.deepEqual(v.body, ['1', '2']);
  assert.deepEqual(v.buttons, [{ index: 0, type: 'URL', vars: ['1'] }]);
  const p = buildTemplatePayload(positional, { header: { '1': 'Ann' }, body: { '1': 'Ann', '2': '20%' }, buttons: { '0': 'abc' } });
  assert.deepEqual(p, {
    name: 'promo',
    language: { code: 'en_US' },
    components: [
      { type: 'header', parameters: [{ type: 'text', text: 'Ann' }] },
      { type: 'body', parameters: [{ type: 'text', text: 'Ann' }, { type: 'text', text: '20%' }] },
      { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: 'abc' }] },
    ],
  });
  assert.throws(() => buildTemplatePayload(positional, { body: { '1': 'x' } }), /Missing value/);
  assert.match(renderTemplateText(positional, { body: { '1': 'Ann', '2': '5%' } }), /Hello Ann, 5% off/);
});

test('named template parameters and media header', () => {
  const t = {
    name: 'order',
    language: 'en',
    parameterFormat: 'NAMED',
    components: [{ type: 'HEADER', format: 'IMAGE' }, { type: 'BODY', text: 'Order {{order_id}} shipped' }],
  };
  assert.throws(() => buildTemplatePayload(t, { body: { order_id: '7' } }), /needs a image/);
  const p = buildTemplatePayload(t, { body: { order_id: '7' }, headerMediaLink: 'https://x/y.jpg' });
  assert.deepEqual(p.components, [
    { type: 'header', parameters: [{ type: 'image', image: { link: 'https://x/y.jpg' } }] },
    { type: 'body', parameters: [{ type: 'text', parameter_name: 'order_id', text: '7' }] },
  ]);
});

test('inbound message parsing', () => {
  assert.deepEqual(parseInboundMessage({ type: 'text', text: { body: 'hi' } }).body, 'hi');
  const img = parseInboundMessage({ type: 'image', image: { id: 'M1', mime_type: 'image/jpeg', caption: 'cap' } });
  assert.equal(img.media?.id, 'M1');
  assert.equal(img.body, 'cap');
  assert.equal(parseInboundMessage({ type: 'document', document: { id: 'D', mime_type: 'application/pdf', filename: 'a.pdf' } }).body, 'a.pdf');
  assert.equal(parseInboundMessage({ type: 'button', button: { text: 'Stop promotions' } }).body, 'Stop promotions');
  assert.equal(parseInboundMessage({ type: 'interactive', interactive: { button_reply: { title: 'Yes' } } }).body, 'Yes');
  assert.equal(parseInboundMessage({ type: 'weird' }).type, 'unsupported');
});

test('campaign variable resolution', () => {
  const c = { name: 'Jane Doe', profileName: null, phone: '+1415', email: null, fields: { city: 'SF\nCA' } };
  assert.equal(contactField(c, 'first_name'), 'Jane');
  assert.equal(contactField(c, 'last_name'), 'Doe');
  assert.equal(contactField(c, 'fields.city'), 'SF\nCA');
  const v = resolveValues(
    { header: {}, buttons: {}, body: { '1': { source: 'field', value: 'fields.city' }, '2': { source: 'field', value: 'email', fallback: 'n/a' }, '3': { source: 'static', value: 'X' } } },
    c,
  );
  assert.deepEqual(v.body, { '1': 'SF CA', '2': 'n/a', '3': 'X' }); // newlines stripped, fallback used
});

test('campaign audience always requires opt-in', () => {
  const w = audienceWhere({ tagIds: ['a', 'b'], tagMode: 'all', excludeTagIds: ['c'] }) as any;
  assert.deepEqual(w.AND[0], { optInStatus: 'OPTED_IN' });
  assert.equal(w.AND.length, 4);
});

test('contact import reads CSV (comma or semicolon) and Excel .xlsx', async () => {
  const ExcelJS = (await import('exceljs')).default;
  const { readContactRows, detectKind } = await import('../src/lib/spreadsheet.js');

  const csv = await readContactRows(Buffer.from('Phone,Full Name\n+905321234567,Ada\n'), 'a.csv');
  assert.deepEqual(csv, [{ phone: '+905321234567', full_name: 'Ada' }]);
  const semi = await readContactRows(Buffer.from('Phone;Name\n905321234567;Ada, Jr\n'), 'a.csv');
  assert.deepEqual(semi, [{ phone: '905321234567', name: 'Ada, Jr' }]);

  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Contacts');
  ws.addRow(['Phone Number', 'Name', 'Name', 'Joined']);
  ws.addRow([905321234567, { richText: [{ text: 'Ada ' }, { text: 'L' }] }, 'dup', new Date('2026-01-02')]);
  ws.addRow([]);
  ws.addRow(['+44 7700 900123', 'Bob']);
  const xlsx = Buffer.from(await wb.xlsx.writeBuffer());
  assert.equal(detectKind(xlsx, 'contacts.xlsx'), 'xlsx');
  assert.deepEqual(await readContactRows(xlsx, 'contacts.xlsx'), [
    { phone_number: '905321234567', name: 'Ada L', name_2: 'dup', joined: '2026-01-02' },
    { phone_number: '+44 7700 900123', name: 'Bob', name_2: '', joined: '' },
  ]);

  const xls = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0]);
  await assert.rejects(readContactRows(xls, 'old.xls'), /\.xls\) files are not supported/);
  await assert.rejects(readContactRows(Buffer.from([1, 0, 2, 3]), 'x.pdf'), /Unsupported file type/);
});
