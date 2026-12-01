import test from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { CATEGORIES } from '../shared/constants.js';
import { activeData, budgetSourceRevision } from '../server/storage.js';
import { appFixture } from './helpers.js';

const state = async (app, admin) => {
  const result = await app.request('/manual-estimates', { session: admin });
  assert.equal(result.status, 200, JSON.stringify(result.data)); return result.data;
};
const write = async (app, admin, data, command) => app.request('/manual-estimates', {
  method: 'POST', session: admin, body: { month: '2027-01', category: 'normal', amount: '123.45', notes: '人工预估说明',
    mode: 'save', revision: data.revision, ...command },
});
const board = async (app, admin, query = 'from=2027-01&to=2027-01') => {
  const result = await app.request(`/dashboard?${query}`, { session: admin });
  assert.equal(result.status, 200, JSON.stringify(result.data)); return result.data;
};
async function forecast(month = '2027-01', amount = 50) {
  const book = new ExcelJS.Workbook(), sheet = book.addWorksheet('预估明细');
  sheet.addRow(['预估付款月份', '供应商名称', '付款主体', '摘要', '申请付款金额', '账期', '备注']);
  sheet.addRow([month, '原供应商', '原主体', '原预估', amount, '30天', '原备注']);
  return Buffer.from(await book.xlsx.writeBuffer());
}
async function budget(month, category = '正常付款', amount = 50, pool = false) {
  const book = new ExcelJS.Workbook(), sheet = book.addWorksheet('预算');
  sheet.addRow(['预估付款月份', '分类', '跟单员', '供应商名称', '付款主体', '对公付款0A流程号', '摘要', '申请付款金额', '付款时间', '备注']);
  sheet.addRow([month, category, '甲', pool ? '多家供应商' : month === '2027-02' ? '异月供应商' : '原供应商', '原主体', '', pool ? '综合预估' : '原预估', amount, `${month}-20`, '原预算']);
  return Buffer.from(await book.xlsx.writeBuffer());
}
async function uploadBudget(app, admin, bytes, pool = false) {
  const preview = await app.preview('monthly_budget', bytes, admin);
  assert.equal(preview.status, 200, JSON.stringify(preview.data));
  const response = await app.activate('monthly_budget', preview, admin, { budgetSourceRevision: preview.data.budgetSourceRevision,
    budgetOptions: { forecastCoverage: pool ? [preview.data.budget[0].key] : [] } });
  assert.equal(response.status, 200, JSON.stringify(response.data)); return response.data;
}
async function restore(app, admin, slot, versionId) {
  const slots = await app.request('/files', { session: admin });
  const result = await app.request(`/files/${slot}/restore`, { method: 'POST', session: admin,
    body: { versionId, baseRevision: slots.data.slots.find(s => s.id === slot).revision } });
  assert.equal(result.status, 200, JSON.stringify(result.data));
}

test('人工预估按月分类保存覆盖，所有分类可见，额度只加剩余，撤销及重启保留审计', async t => {
  const app = await appFixture(t), admin = await app.login();
  let data = await state(app, admin);
  const originalSourceRevision = budgetSourceRevision(app.db);
  for (const category of Object.keys(CATEGORIES).filter(c => c !== 'monthly_budget')) {
    const result = await write(app, admin, data, { category, amount: category === 'normal' ? '0' : '10.01' });
    assert.equal(result.status, 200, JSON.stringify(result.data)); data = result.data;
  }
  assert.notEqual(budgetSourceRevision(app.db), originalSourceRevision);
  const pool = await write(app, admin, data, { category: 'monthly_budget', amount: '1000.01' });
  assert.equal(pool.status, 200, JSON.stringify(pool.data)); data = pool.data;
  const usage = data.rows.find(r => r.category === 'monthly_budget').budgetUsage;
  assert.equal(usage.budgetCents, 100001); assert.equal(usage.occupiedCents, 6006); assert.equal(usage.remainingCents, 93995);
  const result = await board(app, admin);
  assert.equal(result.summary.planCents, 100001); assert.equal(result.summary.paidCents, 0);
  assert.equal(result.summary.unappliedUnpaidCents, 100001); assert.equal(result.records.length, 8);
  assert.equal(result.topSuppliers.length, 0); assert.ok(result.records.every(r => r.manualEstimate && !r.supplier && r.sourceRow === null && r.filename === ''));
  assert.ok(result.paymentTable.rows.every(r => r.available));
  assert.ok(result.reviewIssues.every(issue => !/PAYMENT_PROGRESS|APPLICATION_PARTIAL/.test(issue.code)));
  assert.equal(result.updatedAt, data.rows.map(r => r.updatedAt).sort().at(-1));
  assert.equal((await app.request('/monthly-budget', { session: admin })).data.rows.length, 0, '人工额度不进入原件合并接口');
  const changed = await write(app, admin, data, { amount: '5.25' }); assert.equal(changed.status, 200);
  assert.equal(changed.data.rows.filter(r => r.category === 'normal').length, 1); assert.equal(changed.data.rows.find(r => r.category === 'normal').amountCents, 525);
  assert.equal((await write(app, admin, data, { amount: '10' })).status, 409);
  data = changed.data;
  const revoked = await write(app, admin, data, { mode: 'revoke', category: 'monthly_budget', amount: undefined, notes: undefined });
  assert.equal(revoked.status, 200); assert.equal(revoked.data.rows.find(r => r.category === 'monthly_budget').status, 'revoked');
  assert.equal((await board(app, admin)).summary.planCents, 6531);
  await app.restart(); const again = await state(app, admin);
  assert.deepEqual(again, revoked.data);
  const audits = app.db.prepare("SELECT details_json FROM audit_logs WHERE action IN ('保存人工预估','撤销人工预估')").all();
  assert.equal(audits.length, 10); assert.match(audits.at(-1).details_json, /beforeCents/);
});

test('人工预估验证权限CSRF及精确元值，零值有效，金额溢出和陈旧请求不写入', async t => {
  const app = await appFixture(t), admin = await app.login(), initial = await state(app, admin);
  const { session: reader } = await app.newUser(admin, 'manual_reader', ['dashboard']);
  const { session: uploader } = await app.newUser(admin, 'manual_uploader', ['upload']);
  assert.equal((await app.request('/manual-estimates', { session: reader })).status, 200);
  assert.equal((await app.request('/manual-estimates', { session: uploader })).status, 403);
  assert.equal((await write(app, reader, initial, {})).status, 403); assert.equal((await write(app, uploader, initial, {})).status, 403);
  assert.equal((await app.request('/manual-estimates', { method: 'POST', session: admin, csrf: false,
    body: { month: '2027-01', category: 'normal', amount: '1', revision: initial.revision, mode: 'save' } })).status, 403);
  for (const patch of [{ month: '2027-13' }, { month: '0000-01' }, { category: 'fake' }, { category: ['normal'] },
    { amount: '-1' }, { amount: '' }, { amount: '1.001' }, { amount: 1 }, { amount: '1e3' }, { amount: 'Infinity' },
    { amount: '90071992547409.92' }, { amountCents: 100 }, { notes: 'x'.repeat(501) }, { mode: 'delete' }]) {
    const invalid = await write(app, admin, initial, patch); assert.equal(invalid.status, 400, JSON.stringify(patch));
  }
  assert.deepEqual(await state(app, admin), initial);
  const max = await write(app, admin, initial, { amount: '90071992547409.91' }); assert.equal(max.status, 200);
  assert.equal(max.data.rows[0].amountCents, Number.MAX_SAFE_INTEGER);
  const overflow = await write(app, admin, max.data, { category: 'shipment', amount: '0.01' }); assert.equal(overflow.status, 422);
  assert.deepEqual(await state(app, admin), max.data, '汇总溢出事务回滚');
});

test('同月同类底表替换暂停，其他月份分类不暂停，确认/恢复/撤销及原文件可追溯', async t => {
  const app = await appFixture(t), admin = await app.login(), bytes = await forecast();
  const original = await app.upload('shipment', bytes, admin);
  let data = await state(app, admin), saved = await write(app, admin, data, { category: 'shipment', amount: '20' });
  assert.equal(saved.status, 200); data = saved.data;
  await app.upload('after_sales', await forecast('2027-01'), admin);
  await app.upload('unregistered', await forecast('2027-02'), admin);
  assert.equal((await state(app, admin)).rows[0].status, 'active');
  const updated = await app.upload('shipment', await forecast('2027-01', 60), admin);
  data = await state(app, admin); assert.equal(data.rows[0].status, 'stale');
  assert.equal((await board(app, admin)).records.filter(r => r.manualEstimate).length, 0);
  const staleIssue = (await board(app, admin)).reviewIssues.find(i => i.code === 'MANUAL_ESTIMATE_STALE');
  assert.equal(staleIssue.title, '人工预估需重新确认'); assert.match(staleIssue.action, /手动预估.*重新确认.*撤销/);
  await restore(app, admin, 'shipment', original.versionId);
  assert.equal((await state(app, admin)).rows[0].status, 'active');
  await restore(app, admin, 'shipment', updated.versionId);
  data = await state(app, admin);
  saved = await write(app, admin, data, { category: 'shipment', mode: 'reconfirm', amount: undefined, notes: undefined });
  assert.equal(saved.status, 200); assert.equal(saved.data.rows[0].status, 'active'); assert.equal(saved.data.rows[0].amountCents, 2000);
  assert.deepEqual((await app.request(`/files/shipment/versions/${original.versionId}/download`, { session: admin })).bytes, bytes);
  await app.upload('shipment', await forecast('2027-02'), admin);
  data = await state(app, admin); assert.equal(data.rows[0].status, 'stale', '原月份来源被移除同样暂停');
  const revoked = await write(app, admin, data, { category: 'shipment', mode: 'revoke', amount: undefined });
  assert.equal(revoked.status, 200); assert.equal(revoked.data.rows[0].status, 'revoked');
});

test('预算按关联类别暂停人工值，人工综合额度计原额占用剩余并拒绝与文件额度重复', async t => {
  const app = await appFixture(t), admin = await app.login();
  await app.upload('shipment', await forecast('2027-01'), admin);
  let data = await state(app, admin);
  let saved = await write(app, admin, data, { category: 'monthly_budget', amount: '100' }); assert.equal(saved.status, 200); data = saved.data;
  assert.equal(data.rows[0].budgetUsage.occupiedCents, 5000); assert.equal(data.rows[0].budgetUsage.remainingCents, 5000);
  assert.equal((await board(app, admin)).summary.planCents, 10000);
  saved = await write(app, admin, data, { category: 'normal', amount: '20' }); assert.equal(saved.status, 200);
  await uploadBudget(app, admin, await budget('2027-02'));
  data = await state(app, admin); assert.ok(data.rows.every(r => r.status === 'active'));
  await uploadBudget(app, admin, await budget('2027-01'));
  data = await state(app, admin); assert.equal(data.rows.find(r => r.category === 'normal').status, 'stale');
  assert.equal(data.rows.find(r => r.category === 'monthly_budget').status, 'active');
  await uploadBudget(app, admin, await budget('2027-01', '正常付款', 200, true), true);
  data = await state(app, admin); assert.equal(data.rows.find(r => r.category === 'monthly_budget').status, 'stale');
  assert.match(data.rows.find(r => r.category === 'monthly_budget').reason, /已有文件综合预算/);
  assert.equal((await write(app, admin, data, { category: 'monthly_budget', amount: '100' })).status, 409);
  assert.equal((await write(app, admin, data, { category: 'monthly_budget', mode: 'reconfirm', amount: undefined })).status, 409);
  const current = activeData(app.db); assert.equal(current.budgetReconciliation.length, 2, '保留其他月份的有效预算');
  assert.ok(current.budgetReconciliation.every(r => !r.manualEstimate));
  assert.equal((await board(app, admin)).summary.planCents, 20000);
});

test('人工额度待核对保留在事项列表，不加入供应商核对且遵循月份范围', async t => {
  const app = await appFixture(t), admin = await app.login();
  await app.upload('shipment', await forecast('2027-01', -5), admin);
  const saved = await write(app, admin, await state(app, admin), { category: 'monthly_budget', amount: '100' });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.equal(saved.data.rows[0].budgetUsage.reviewCount, 1);
  const data = await board(app, admin);
  const issue = data.reviewIssues.find(item => item.code === 'BUDGET_USAGE_REVIEW');
  assert.ok(issue, '人工额度占用核对事项不可被记录过滤丢弃');
  assert.equal(issue.title, '人工预算额度占用需确认'); assert.match(issue.action, /本页手动预估/);
  assert.equal(issue.sourceSheet, '手动预估'); assert.equal(issue.sourceRow, null);
  assert.ok(data.reviewSuppliers.every(group => group.supplier && group.records.every(record => !record.manualEstimate)));
  assert.ok(!(await board(app, admin, 'from=2027-02&to=2027-02')).reviewIssues.some(item => item.code === 'BUDGET_USAGE_REVIEW'));
});
