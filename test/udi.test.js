import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import * as XLSX from 'xlsx';
import { parseUdiWorkbook } from '../src/udi-workbook.js';
import { UDI_SHEETS } from '../shared/udi.js';
import { appFixture, CHANGED_PASSWORD, USER_PASSWORD } from './helpers.js';

function workbookBytes(bookType, { missingSheet, missingField } = {}) {
  const workbook = XLSX.utils.book_new();
  for (const definition of UDI_SHEETS) {
    if (definition.id === missingSheet) continue;
    const headers = definition.fields.map(field => field.key === 'brand' ? 'Brand \nName品牌名称' : field.headers.at(-1));
    if (definition.id === missingField) headers[1] = '其他列';
    const barcode = definition.group === 'upc' ? '001234567890' : '（01）00123456789012';
    const values = definition.group === 'upc'
      ? { productName: '合成产品', description: 'Synthetic Description', language: 'English', brand: 'Testbrand',
        industry: 'General', packagingLevel: 'Each', model: '报告-X', salesPlatform: '合成平台', productNumber: '000590',
        sku: 'Model-X', platformSku: 'SKU-X', usage: '合成使用描述', upc: barcode, ean: 123, requesterDate: '合成申请人 26.11.7' }
      : { model: 'Model-X', sku: '000ZX', ean: 123, udi: barcode, basicUdi: 'TEST-BASIC' };
    const record = values => definition.fields.map(field => values[field.key]);
    const sheet = XLSX.utils.aoa_to_sheet([
      ['合成说明区不应进入查询'], ['序号', ...headers, '备注'],
      [1, ...record(values), '合成备注不应进入查询'], [2, ...record({ sku: '第二条', requesterDate: '合成申请人 4.15' })],
      [null, ...record({ industry: 'General', packagingLevel: 'Each' })],
    ]);
    const eanColumn = 1 + definition.fields.findIndex(field => field.key === 'ean');
    sheet[XLSX.utils.encode_cell({ r: 2, c: eanColumn })].z = '0000000000000';
    const mergedColumn = 1 + definition.fields.findIndex(field => field.key === (definition.group === 'upc' ? 'upc' : 'model'));
    sheet['!merges'] = [{ s: { r: 2, c: mergedColumn }, e: { r: 3, c: mergedColumn } }];
    XLSX.utils.book_append_sheet(workbook, sheet, definition.name);
  }
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([['合成无关工作表']]), '其它');
  return new Uint8Array(XLSX.write(workbook, { type: 'buffer', bookType }));
}

test('XLS and XLSX retain identifiers, source rows and narrow data fields', () => {
  for (const type of ['biff8', 'xlsx']) {
    const rows = parseUdiWorkbook(workbookBytes(type));
    assert.equal(rows.length, 8);
    assert.deepEqual(rows[0], { sheet: 1, row: 3, model: 'Model-X', sku: '000ZX', ean: '0000000000123',
      udi: '（01）00123456789012', basicUdi: 'TEST-BASIC' });
    assert.deepEqual(rows[1], { sheet: 1, row: 4, model: 'Model-X', sku: '第二条', ean: '', udi: '', basicUdi: '' });
    assert.equal(rows[6].upc, '001234567890');
    assert.equal(rows[7].upc, '001234567890');
    assert.equal(rows[6].brand, 'Testbrand');
    assert.equal(rows[6].requesterDate, '合成申请人 2026-11-07');
    assert.equal(rows[7].requesterDate, '合成申请人 4.15');
    assert.equal(rows[6].productNumber, '000590');
  }
  assert.throws(() => parseUdiWorkbook(workbookBytes('xlsx', { missingSheet: 4 })), /缺少工作表/);
  assert.throws(() => parseUdiWorkbook(workbookBytes('xlsx', { missingField: 2 })), /SKU.*缺失/);
  assert.throws(() => parseUdiWorkbook(Uint8Array.from([1, 2, 3])), /有效的/);
});

test('anonymous lookup and a single authorized editor across replacement and restart', async t => {
  const app = await appFixture(t, { udiAdminUserId: 'udi-editor-id' });
  app.db.prepare("UPDATE users SET id = ? WHERE username = 'admin'").run('udi-editor-id');
  const editor = await app.login();
  assert.equal(editor.status, 200);
  const other = await app.newUser(editor, 'regular', ['files', 'upload']);
  assert.equal((await app.request('/users', { method: 'POST', session: editor,
    body: { username: 'other-admin', displayName: '孙立柱', password: USER_PASSWORD, isAdmin: true } })).status, 201);
  const firstLogin = await app.login('other-admin', USER_PASSWORD);
  const otherAdmin = await app.request('/auth/password', { method: 'POST', session: firstLogin,
    body: { currentPassword: USER_PASSWORD, newPassword: CHANGED_PASSWORD } });
  assert.equal(otherAdmin.data.user.isAdmin, true);
  const rows = parseUdiWorkbook(workbookBytes('xlsx'));
  const extraRows = Array.from({ length: 57 }, (_, index) => ({ ...rows[0], row: 10 + index, ean: '', udi: '' }));
  const body = { baseRevision: 0, rows: [...rows, ...extraRows] };
  const replace = (session, overrides = {}) => app.request('/udi/replace', { method: 'POST', body, session, ...overrides });
  const lookup = (group, q, page = 1) => app.request(`/udi/lookup?${new URLSearchParams({ group, q, page })}`);

  assert.deepEqual((await app.request('/udi/status')).data, { revision: 0, updatedDate: null, updatedDateTime: null });
  assert.equal((await lookup('udi', '')).status, 400);
  assert.equal((await replace()).status, 401);
  assert.equal((await replace(other.session)).status, 403);
  assert.equal((await replace(otherAdmin)).status, 403);
  assert.equal((await replace(editor, { csrf: false })).status, 403);
  assert.equal((await replace(editor, { headers: { Origin: 'https://example.test' } })).status, 403);
  assert.equal((await app.request('/udi/manage', { session: otherAdmin })).status, 403);
  assert.equal((await app.request('/udi/manage', { session: editor })).status, 200);

  const first = await replace(editor);
  assert.equal(first.status, 200);
  assert.equal(first.data.revision, 1);
  assert.match(first.data.updatedDate, /^\d{4}-\d{2}-\d{2}$/);
  assert.match(first.data.updatedDateTime, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  assert.equal((await lookup('udi', 'ＭＯＤＥＬ')).data.rows.length, 50);
  assert.equal((await lookup('udi', 'model', 2)).data.rows.length, 13);
  assert.equal((await lookup('udi', '0000000000123')).data.total, 3);
  assert.equal((await lookup('udi', '000000000012')).data.total, 0);
  assert.equal((await lookup('udi', '(01)00123456789012')).data.total, 3);
  assert.equal((await lookup('upc', '001234567890')).data.total, 2);
  assert.equal((await lookup('upc', '1234567890')).data.total, 0);
  assert.equal((await lookup('upc', '报告-X')).data.total, 1);
  assert.equal((await lookup('upc', '合成产品')).data.total, 1);
  assert.equal((await lookup('upc', 'sYnThEtIc DeSc')).data.total, 1);
  assert.equal((await lookup('upc', '000590')).data.total, 1);
  assert.equal((await lookup('upc', '590')).data.total, 0);
  assert.equal((await lookup('upc', 'Testbrand')).data.total, 0);
  assert.equal((await lookup('upc', 'TEST-BASIC')).data.total, 0);
  assert.deepEqual((await lookup('upc', '合成产品')).data.rows[0], rows[6]);
  const filtered = (options) => app.request('/udi/lookup', { method: 'POST', body: { group: 'udi', q: 'model', ...options } });
  const choices = await filtered({ facet: 'sku', filters: { sourceSheet: ['1'], sku: ['第二条'] } });
  assert.deepEqual(choices.data.choices, [{ value: '000ZX', count: 58 }, { value: '第二条', count: 1 }]);
  const combined = await filtered({ page: '2', filters: { sourceSheet: ['1'], ean: [''] } });
  assert.deepEqual({ total: combined.data.total, page: combined.data.page, visible: combined.data.rows.length },
    { total: 58, page: 2, visible: 8 });
  assert.equal((await filtered({ filters: { sku: [] } })).data.total, 0);
  assert.equal((await filtered({ filters: { ean: ['0000000000123'] } })).data.total, 3);
  const sorted = await filtered({ sort: { key: 'sku', direction: 'desc' } });
  assert.equal(sorted.data.rows[0].sku, '第二条');
  assert.equal((await filtered({ filters: { requesterDate: [''] } })).status, 400);
  assert.equal((await filtered({ sort: { key: 'sku', direction: 'invalid' } })).status, 400);

  assert.equal((await replace(editor)).status, 409);
  assert.equal((await replace(editor, { body: { baseRevision: 1, rows: [...rows, rows[0]] } })).status, 422);
  assert.equal((await replace(editor, { body: { baseRevision: 1, rows: rows.slice(0, 6) } })).status, 422);
  const invalid = [{ ...rows[0], extra: 'private-synthetic-note' }, ...rows.slice(1)];
  assert.equal((await replace(editor, { body: { baseRevision: 1, rows: invalid } })).status, 422);
  assert.equal((await lookup('udi', 'model')).data.total, 63);
  assert.equal((await replace(editor, { body: { baseRevision: 1, rows } })).data.revision, 2);
  app.db.prepare('UPDATE udi_lookup_slot SET updated_at = ? WHERE id = 1').run('2026-11-30T16:02:03.444Z');
  await app.restart();
  assert.equal((await lookup('udi', 'model')).data.total, 6);
  assert.deepEqual((await app.request('/udi/status')).data, {
    revision: 2, updatedDate: '2026-12-01', updatedDateTime: '2026-12-01 00:02:03',
  });
  assert.equal((await app.request('/files')).status, 401);
  assert.equal(app.db.prepare("SELECT count(*) AS n FROM audit_logs WHERE action='更新UDI对照信息'").get().n, 2);
});

test('UDI page title and canonical URL preserve old bookmarks', async t => {
  const distDir = await mkdtemp(join(tmpdir(), 'udi-routes-'));
  t.after(() => rm(distDir, { recursive: true, force: true }));
  await writeFile(join(distDir, 'index.html'), '<title>资金台账</title>');
  const { origin } = await appFixture(t, { distDir });
  const page = await fetch(`${origin}/udiduizhaoxinxi/`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<title>UDI对照信息<\/title>/);
  for (const path of ['/udiduizhaoxinxi', '/duiduizhaoxinxi', '/duiduizhaoxinxi/']) {
    const response = await fetch(`${origin}${path}`, { redirect: 'manual' });
    assert.equal(response.status, 308, path);
    assert.equal(response.headers.get('location'), '/udiduizhaoxinxi/');
  }
});
