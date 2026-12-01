import test from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { PARSER_VERSION } from '../shared/constants.js';
import { activeData } from '../server/storage.js';
import { refreshParsedVersions } from '../server/refresh-parsed.js';
import { appFixture, syntheticSchedule, syntheticForecast } from './helpers.js';

const headers = ['预估付款月份', '分类', '跟单员', '供应商名称', '付款主体', '对公付款0A流程号', '摘要', '申请付款金额', '付款时间', '备注'];
const budgetRow = (supplier = '合成供应商丙', amount = 301, month = '2026-12-01') =>
  [month, '正常付款', '乙', supplier, '合成主体', supplier === '合成供应商丙' ? 'MDST-DGFK20261101003' : '', '正常款', amount, month, '预算原备注'];
async function budgetBytes(rows) {
  const workbook = new ExcelJS.Workbook(), sheet = workbook.addWorksheet('预算明细');
  sheet.addRow(headers); rows.forEach(row => sheet.addRow(row));
  return Buffer.from(await workbook.xlsx.writeBuffer());
}
async function uploadBudget(app, admin, rows, options = {}) {
  const bytes = await budgetBytes(rows), draft = await app.preview('monthly_budget', bytes, admin);
  assert.equal(draft.status, 200, JSON.stringify(draft.data));
  const result = await app.activate('monthly_budget', draft, admin, {
    budgetSourceRevision: draft.data.budgetSourceRevision, budgetOptions: options,
  });
  assert.equal(result.status, 200, JSON.stringify(result.data));
  return { bytes, versionId: result.data.version.id };
}
async function state(app, session) {
  const result = await app.request('/monthly-budget', { session });
  assert.equal(result.status, 200, JSON.stringify(result.data));
  assert.equal(typeof result.data.revision, 'string');
  assert.ok(Array.isArray(result.data.candidates));
  return result.data;
}
const send = (app, session, body, preview = false) => app.request(`/monthly-budget/decision${preview ? '-preview' : ''}`, { method: 'POST', session, body });
const command = (data, row, mode, targetId) => ({ key: row.key, revision: data.revision, mode, ...(targetId ? { targetId } : {}) });
const sourceTarget = data => data.candidates.find(candidate => candidate.supplier === '合成供应商丙' && candidate.month === '2026-12');
const total = (app, month) => activeData(app.db).records.flatMap(row => row.plans).filter(plan => plan.month === month).reduce((sum, plan) => sum + plan.amountCents, 0);
const successfulOperations = app => app.db.prepare("SELECT count(*) count FROM audit_logs WHERE kind='operation' AND outcome='success'").get().count;
async function readExport(app, session, query = '') {
  const result = await app.request(`/monthly-budget/export${query}`, { session });
  assert.equal(result.status, 200, JSON.stringify(result.data));
  const workbook = new ExcelJS.Workbook(); await workbook.xlsx.load(result.bytes);
  const sheet = workbook.getWorksheet('月度预算合并明细'), names = sheet.getRow(1).values;
  return sheet.getRows(2, Math.max(0, sheet.rowCount - 1))?.map(row => Object.fromEntries(names.flatMap((name, col) => name ? [[name, row.getCell(col).value]] : []))) || [];
}

test('budget decisions preview without writes and merge/separate/auto preserve cents, originals and filtered exports', async t => {
  const app = await appFixture(t), admin = await app.login();
  const sourceBytes = await syntheticSchedule(), source = await app.upload('schedule', sourceBytes, admin);
  const budget = await uploadBudget(app, admin, [budgetRow(), budgetRow('新增供应商', 12.34), budgetRow('零金额供应商', 0)]);
  let data = await state(app, admin), row = data.rows.find(r => r.supplier === '合成供应商丙');
  const target = sourceTarget(data), initialTotal = total(app, '2026-12');
  assert.equal(row.status, 'review'); assert.equal(initialTotal, 71234);
  for (const field of ['targetId', 'key', 'supplier', 'payer', 'summary', 'flowCode', 'month', 'location']) assert.equal(typeof target[field], 'string', field);
  assert.equal(target.amountCents, 30000); assert.ok(row.matches.some(match => match.targetId === target.targetId));
  const beforeOperations = successfulOperations(app), separate = command(data, row, 'separate');
  const preview = await send(app, admin, separate, true);
  assert.equal(preview.status, 200, JSON.stringify(preview.data)); assert.equal(preview.data.row.status, 'added');
  assert.deepEqual(preview.data.impacts.find(item => item.month === '2026-12'), { month: '2026-12', beforeCents: 71234, afterCents: 101334 });
  assert.equal((await state(app, admin)).revision, data.revision); assert.equal(total(app, '2026-12'), initialTotal);
  assert.equal(successfulOperations(app), beforeOperations);
  assert.equal((await send(app, admin, separate)).data.saved, true);
  data = await state(app, admin); row = data.rows.find(r => r.key === row.key);
  assert.equal(row.status, 'added'); assert.equal(row.manualDecision.mode, 'separate'); assert.equal(row.manualDecision.actor, 'admin');
  assert.ok(row.manualDecision.budgetFingerprint); assert.ok(Number.isFinite(Date.parse(row.manualDecision.updatedAt)));
  assert.equal(total(app, '2026-12'), 101334);
  const addedExport = await readExport(app, admin, '?status=added&supplier=' + encodeURIComponent('合成供应商丙'));
  assert.equal(addedExport.length, 1); assert.equal(addedExport[0]['金额（元）'], 301); assert.equal(addedExport[0]['合并结果'], '预算补充');
  assert.equal(addedExport[0]['确认人'], 'admin'); assert.ok(addedExport[0]['人工处理']);
  assert.match(String(addedExport[0]['确认日期']), /^\d{4}-\d{2}-\d{2}$/);

  const merge = command(data, row, 'merge', sourceTarget(data).targetId), mergePreview = await send(app, admin, merge, true);
  assert.equal(mergePreview.status, 200, JSON.stringify(mergePreview.data));
  assert.deepEqual(mergePreview.data.impacts.find(item => item.month === '2026-12'), { month: '2026-12', beforeCents: 101334, afterCents: 71234 });
  assert.equal((await send(app, admin, merge)).status, 200);
  data = await state(app, admin); row = data.rows.find(r => r.key === row.key);
  assert.equal(row.status, 'matched'); assert.equal(row.manualDecision.mode, 'merge'); assert.equal(row.manualDecision.targetId, target.targetId);
  assert.equal(total(app, '2026-12'), initialTotal);
  assert.equal((await readExport(app, admin, '?status=matched')).length, 1);
  assert.equal((await readExport(app, admin, '?status=review')).length, 0);
  assert.equal((await readExport(app, admin, '?status=all')).length, 3);
  const dashboard = await app.request('/dashboard?from=2026-12&to=2026-12', { session: admin });
  assert.equal(dashboard.data.summary.planCents, initialTotal);
  assert.equal(dashboard.data.paymentTable.rows.find(r => r.id === 'total').period.totalCents, initialTotal);
  assert.equal((await send(app, admin, command(data, row, 'auto'))).status, 200);
  data = await state(app, admin); row = data.rows.find(r => r.key === row.key);
  assert.equal(row.status, 'review'); assert.ok(!row.manualDecision); assert.equal(total(app, '2026-12'), initialTotal);
  assert.ok(activeData(app.db).records.some(r => r.supplier === '零金额供应商' && r.plans[0].amountCents === 0));
  assert.deepEqual((await app.request(`/files/schedule/versions/${source.versionId}/download`, { session: admin })).bytes, sourceBytes);
  assert.deepEqual((await app.request(`/files/monthly_budget/versions/${budget.versionId}/download`, { session: admin })).bytes, budget.bytes);
  assert.equal(successfulOperations(app) > beforeOperations, true);
});

test('manual merge wins automatic claims, duplicate manual claims are rejected and separate releases the claim', async t => {
  const app = await appFixture(t), admin = await app.login();
  await app.upload('schedule', await syntheticSchedule(), admin);
  await uploadBudget(app, admin, [budgetRow('合成供应商丙', 300), budgetRow('合成供应商丙', 300)]);
  let data = await state(app, admin); assert.deepEqual(data.rows.map(r => r.status), ['review', 'review']);
  const firstKey = data.rows[0].key, secondKey = data.rows[1].key, target = sourceTarget(data);
  const oldCommand = command(data, data.rows[1], 'separate');
  assert.equal((await send(app, admin, command(data, data.rows[0], 'merge', target.targetId))).status, 200);
  data = await state(app, admin);
  assert.equal(data.rows.find(r => r.key === firstKey).status, 'matched'); assert.equal(data.rows.find(r => r.key === secondKey).status, 'review');
  const beforeOperations = successfulOperations(app);
  assert.equal((await send(app, admin, command(data, data.rows.find(r => r.key === secondKey), 'merge', target.targetId))).status, 409);
  assert.equal((await send(app, admin, oldCommand)).status, 409);
  assert.equal(successfulOperations(app), beforeOperations); assert.equal((await state(app, admin)).revision, data.revision);
  assert.equal((await send(app, admin, command(data, data.rows.find(r => r.key === secondKey), 'separate'))).status, 200);
  data = await state(app, admin);
  assert.equal(data.rows.find(r => r.key === firstKey).status, 'matched'); assert.equal(data.rows.find(r => r.key === secondKey).status, 'added');
  assert.equal(total(app, '2026-12'), 100000);
  assert.equal((await send(app, admin, command(data, data.rows.find(r => r.key === firstKey), 'separate'))).status, 200);
  data = await state(app, admin);
  assert.equal((await send(app, admin, command(data, data.rows.find(r => r.key === secondKey), 'merge', target.targetId))).status, 200);
  assert.equal(total(app, '2026-12'), 100000);
});

test('decision endpoints enforce file/upload permissions, input validation, CSRF and source revision conflicts', async t => {
  const app = await appFixture(t), admin = await app.login();
  await app.upload('schedule', await syntheticSchedule(), admin);
  await uploadBudget(app, admin, [budgetRow()]);
  const data = await state(app, admin), valid = command(data, data.rows[0], 'merge', sourceTarget(data).targetId);
  const { session: reader } = await app.newUser(admin, 'budget_reader', ['files']);
  const { session: uploaderWithoutFiles } = await app.newUser(admin, 'budget_uploader', ['upload']);
  assert.equal((await app.request('/monthly-budget', { session: reader })).status, 200);
  for (const session of [reader, uploaderWithoutFiles]) for (const preview of [true, false]) assert.equal((await send(app, session, valid, preview)).status, 403);
  assert.equal((await app.request('/monthly-budget/export', { session: reader })).status, 403);
  assert.equal((await app.request('/monthly-budget/decision', { method: 'POST', session: admin, csrf: false, body: valid })).status, 403);
  const beforeOperations = successfulOperations(app);
  for (const body of [{ ...valid, mode: 'overwrite' }, { ...valid, key: null }, { ...valid, revision: 42 }, { ...valid, targetId: 42 }]) {
    assert.equal((await send(app, admin, body)).status, 400);
  }
  assert.equal((await send(app, admin, { ...valid, targetId: 'missing-target' })).status, 409);
  assert.equal(successfulOperations(app), beforeOperations); assert.equal((await state(app, admin)).revision, data.revision);
  await app.upload('shipment', await syntheticForecast(), admin);
  assert.equal((await send(app, admin, valid, true)).status, 409);
  assert.equal((await send(app, admin, valid)).status, 409);
  assert.ok(!(await state(app, admin)).rows[0].manualDecision);
});

test('decisions belong to effective month versions and survive restart/cache refresh/restore while source changes invalidate merges', async t => {
  const app = await appFixture(t), admin = await app.login();
  const bytes = await syntheticSchedule(), source = await app.upload('schedule', bytes, admin);
  const december = await uploadBudget(app, admin, [budgetRow()]);
  let data = await state(app, admin), decemberKey = data.rows[0].key;
  assert.equal((await send(app, admin, command(data, data.rows[0], 'merge', sourceTarget(data).targetId))).status, 200);
  await uploadBudget(app, admin, [budgetRow('一月供应商', 0, '2027-01-01')]);
  data = await state(app, admin);
  const oldMonth = data.rows.find(r => r.key === decemberKey);
  assert.equal(oldMonth.status, 'matched');
  assert.equal((await send(app, admin, command(data, oldMonth, 'separate'))).status, 200, 'older version is still effective for December');
  await app.restart();
  data = await state(app, admin); assert.equal(data.rows.find(r => r.key === decemberKey).manualDecision.mode, 'separate');
  app.db.prepare("UPDATE file_versions SET parsed_json=json_set(parsed_json,'$.parserVersion',0) WHERE id=?").run(december.versionId);
  assert.equal(await refreshParsedVersions(app.db), 1);
  data = await state(app, admin); assert.equal(data.rows.find(r => r.key === decemberKey).status, 'added');
  await uploadBudget(app, admin, [budgetRow()]);
  data = await state(app, admin);
  assert.ok(!data.rows.find(r => r.month === '2026-12').manualDecision);
  assert.equal((await send(app, admin, { key: decemberKey, revision: data.revision, mode: 'auto' })).status, 409);
  let slot = (await app.request('/files', { session: admin })).data.slots.find(s => s.id === 'monthly_budget');
  assert.equal((await app.request('/files/monthly_budget/restore', { method: 'POST', session: admin, body: { versionId: december.versionId, baseRevision: slot.revision } })).status, 200);
  data = await state(app, admin); assert.equal(data.rows.find(r => r.key === decemberKey).manualDecision.mode, 'separate');
  const targetId = sourceTarget(data).targetId;
  assert.equal((await send(app, admin, command(data, data.rows.find(r => r.key === decemberKey), 'merge', targetId))).status, 200);
  await app.upload('schedule', bytes, admin);
  data = await state(app, admin);
  assert.notEqual(sourceTarget(data).targetId, targetId, 'new file version cannot reuse the previous source fingerprint');
  assert.equal(data.rows.find(r => r.key === decemberKey).status, 'review');
  assert.equal((await send(app, admin, command(data, data.rows.find(r => r.key === decemberKey), 'merge', targetId))).status, 409);
  slot = (await app.request('/files', { session: admin })).data.slots.find(s => s.id === 'schedule');
  assert.equal((await app.request('/files/schedule/restore', { method: 'POST', session: admin, body: { versionId: source.versionId, baseRevision: slot.revision } })).status, 200);
  data = await state(app, admin); assert.equal(data.rows.find(r => r.key === decemberKey).status, 'matched');
  assert.ok(data.rows.some(r => r.month === '2027-01' && r.amountCents === 0));
});

test('changed budget parse results require confirmation again rather than reusing a same-row decision', async t => {
  const app = await appFixture(t), admin = await app.login();
  await app.upload('schedule', await syntheticSchedule(), admin);
  const budget = await uploadBudget(app, admin, [budgetRow()]);
  let data = await state(app, admin);
  assert.equal((await send(app, admin, command(data, data.rows[0], 'merge', sourceTarget(data).targetId))).status, 200);
  const stored = JSON.parse(app.db.prepare('SELECT parsed_json FROM file_versions WHERE id=?').get(budget.versionId).parsed_json);
  stored.records[0].amountCents = 30200; stored.records[0].plans[0].amountCents = 30200;
  app.db.prepare('INSERT OR REPLACE INTO file_parse_cache VALUES (?,?,?,?,?)').run(budget.versionId, PARSER_VERSION, JSON.stringify(stored), stored.records.length, stored.issues.length);
  data = await state(app, admin);
  assert.equal(data.rows[0].status, 'review'); assert.equal(data.rows[0].amountCents, 30200);
  assert.equal(total(app, '2026-12'), 70000);
});

test('manual decisions recalculate outside allowance usage without altering original paid evidence', async t => {
  const app = await appFixture(t), admin = await app.login();
  await app.upload('schedule', await syntheticSchedule(), admin);
  await app.upload('shipment', await syntheticForecast(), admin);
  const bytes = await budgetBytes([budgetRow('多家供应商', 2000, '2026-11-01'), budgetRow('合成供应商乙', 201, '2026-11-01')]);
  const draft = await app.preview('monthly_budget', bytes, admin);
  assert.equal((await app.activate('monthly_budget', draft, admin, {
    budgetSourceRevision: draft.data.budgetSourceRevision,
    budgetOptions: { forecastCoverage: [draft.data.budget[0].key], payerCorrections: [] },
  })).status, 200);
  let data = await state(app, admin), row = data.rows.find(r => r.supplier === '合成供应商乙');
  assert.equal(row.status, 'review'); assert.equal(total(app, '2026-11'), 220000); assert.deepEqual(data.suppressed, []);
  assert.equal(data.rows.find(r => r.supplier === '多家供应商').budgetUsage.occupiedCents, 65000);
  const preview = await send(app, admin, command(data, row, 'separate'), true);
  assert.equal(preview.status, 200, JSON.stringify(preview.data));
  assert.deepEqual(preview.data.impacts.find(item => item.month === '2026-11'), { month: '2026-11', beforeCents: 220000, afterCents: 220100 });
  assert.equal((await send(app, admin, command(data, row, 'separate'))).status, 200);
  data = await state(app, admin); row = data.rows.find(r => r.key === row.key);
  const target = data.candidates.find(c => c.supplier === row.supplier && c.month === row.month);
  assert.equal((await send(app, admin, command(data, row, 'merge', target.targetId))).status, 200);
  assert.equal(total(app, '2026-11'), 220000); assert.deepEqual((await state(app, admin)).suppressed, []);
  assert.equal((await state(app, admin)).rows.find(r => r.supplier === '多家供应商').budgetUsage.occupiedCents, 65000);
  const original = activeData(app.db).records.find(r => r.supplier === '合成供应商乙' && r.slotId === 'schedule');
  assert.equal(original.plans[0].amountCents, 20000); assert.equal(original.plans[0].paidCents, 20000);
});
