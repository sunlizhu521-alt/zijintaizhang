import test from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { PARSER_VERSION } from '../shared/constants.js';
import { activeData } from '../server/storage.js';
import { refreshParsedVersions } from '../server/refresh-parsed.js';
import { appFixture, syntheticSchedule } from './helpers.js';

async function inputs() {
  const schedule = new ExcelJS.Workbook(), forecast = new ExcelJS.Workbook(), budget = new ExcelJS.Workbook();
  await schedule.xlsx.load(await syntheticSchedule());
  const normal = schedule.getWorksheet('正常付款');
  normal.getCell('B3').value = '合成缦德莱'; normal.getCell('D3').value = '未提交OA';
  normal.getCell('E3').value = '十月货款'; normal.getCell('F3').value = 14892; normal.getCell('I3').value = 14892;
  const f = forecast.addWorksheet('预估明细'), b = budget.addWorksheet('预算明细');
  f.addRow(['预估付款月份', '供应商名称', '付款主体', '摘要', '申请付款金额', '账期', '备注']);
  f.addRow(['2026-12', '合成缦德莱', '合成主体', '十月货款', 14892, '30天', '预估原备注']);
  b.addRow(['预估付款月份', '分类', '跟单员', '供应商名称', '付款主体', '对公付款0A流程号', '摘要', '申请付款金额', '付款时间', '备注']);
  b.addRow(['2026-12', '正常付款', '乙', '合成缦德莱', '合成主体', '', '十月货款', 14892, '2026-12-20', '预算原备注']);
  b.addRow(['2026-12', '正常付款', '乙', '多家供应商', '合成主体', '', '综合预估', 2000000, '2026-12-31', '预算总额保留']);
  return { schedule: Buffer.from(await schedule.xlsx.writeBuffer()), forecast: Buffer.from(await forecast.xlsx.writeBuffer()), budget: Buffer.from(await budget.xlsx.writeBuffer()) };
}
const readState = async (app, admin) => {
  const r = await app.request('/monthly-budget', { session: admin }); assert.equal(r.status, 200); return r.data;
};
const pool = data => data.rows.find(row => row.supplier === '多家供应商');
const target = data => pool(data).budgetUsage.details.find(item => item.category === 'unregistered' && !item.deductionStale);
const command = (data, mode = 'deduct', targetId = target(data).targetId) => ({ key: pool(data).key, revision: data.revision, targetId, mode, ...(mode === 'deduct' ? { reason: '用户确认从综合预算扣除，付款记录保留' } : {}) });
const send = (app, admin, body, preview = false) => app.request(`/monthly-budget/usage-decision${preview ? '-preview' : ''}`, { method: 'POST', session: admin, body });
const total = app => activeData(app.db).records.flatMap(row => row.plans).filter(plan => plan.month === '2026-12').reduce((sum, plan) => sum + plan.amountCents, 0);
const auditCount = app => app.db.prepare("SELECT count(*) count FROM audit_logs WHERE action IN ('手动扣除综合预算额度','撤销综合预算手动扣除') AND outcome='success'").get().count;
async function setup(t) {
  const app = await appFixture(t), admin = await app.login(), bytes = await inputs();
  const schedule = await app.upload('schedule', bytes.schedule, admin), forecast = await app.upload('unregistered', bytes.forecast, admin);
  const draft = await app.preview('monthly_budget', bytes.budget, admin);
  assert.equal(draft.status, 200, JSON.stringify(draft.data));
  const activated = await app.activate('monthly_budget', draft, admin, { budgetSourceRevision: draft.data.budgetSourceRevision,
    budgetOptions: { forecastCoverage: [draft.data.budget.find(row => row.supplier === '多家供应商').key] } });
  assert.equal(activated.status, 200, JSON.stringify(activated.data));
  const data = await readState(app, admin), row = data.rows.find(row => row.supplier === '合成缦德莱');
  const matched = data.candidates.find(item => item.supplier === row.supplier && item.location.includes('正常付款'));
  const confirm = await app.request('/monthly-budget/decision', { method: 'POST', session: admin,
    body: { key: row.key, revision: data.revision, mode: 'merge', targetId: matched.targetId } });
  assert.equal(confirm.status, 200, JSON.stringify(confirm.data));
  return { app, admin, bytes, schedule, forecast, budgetVersionId: activated.data.version.id };
}
function values(sheet) {
  const columns = sheet.getRow(1).values;
  return (sheet.getRows(2, Math.max(0, sheet.rowCount - 1)) || []).map(row => Object.fromEntries(columns.slice(1).map((key, index) => [key, row.getCell(index + 1).value])));
}

test('manual usage previews without writes, deducts once, retains details and original budget, and cancels consistently', async t => {
  const { app, admin, bytes, schedule, forecast, budgetVersionId } = await setup(t);
  let data = await readState(app, admin);
  assert.equal(target(data).status, 'review'); assert.equal(target(data).canDeduct, true);
  assert.equal(total(app), 202978400); assert.equal(pool(data).budgetUsage.occupiedCents, 40000);
  const body = command(data), snapshot = JSON.stringify(activeData(app.db).records.filter(row => row.slotId !== 'monthly_budget'));
  const preview = await send(app, admin, body, true);
  assert.equal(preview.status, 200, JSON.stringify(preview.data));
  assert.equal(preview.data.beforeUsage.remainingCents, 199960000); assert.equal(preview.data.afterUsage.remainingCents, 198470800);
  assert.equal(preview.data.afterUsage.manualCents, 1489200);
  assert.deepEqual(preview.data.impacts, [{ month: '2026-12', beforeCents: 202978400, afterCents: 201489200 }]);
  assert.equal((await readState(app, admin)).revision, data.revision); assert.equal(total(app), 202978400); assert.equal(auditCount(app), 0);
  const saved = await send(app, admin, body); assert.equal(saved.status, 200, JSON.stringify(saved.data)); assert.equal(saved.data.saved, true);
  data = await readState(app, admin);
  const detail = target(data);
  assert.equal(detail.status, 'occupied'); assert.equal(detail.deductionStale, false); assert.equal(detail.canDeduct, false);
  assert.equal(detail.manualDeduction.actor, 'admin'); assert.equal(detail.manualDeduction.reason, body.reason);
  assert.equal(detail.manualDeduction.target.amountCents, 1489200); assert.ok(Number.isFinite(Date.parse(detail.manualDeduction.updatedAt)));
  assert.equal(pool(data).amountCents, 200000000); assert.equal(pool(data).budgetUsage.reviewCount, 0); assert.equal(total(app), 201489200);
  assert.equal(JSON.stringify(activeData(app.db).records.filter(row => row.slotId !== 'monthly_budget')), snapshot);
  assert.equal((await send(app, admin, body)).status, 409, 'stale request cannot double deduct');
  assert.equal((await send(app, admin, command(data))).status, 409, 'fresh revision cannot double deduct');
  assert.equal(auditCount(app), 1);
  const dashboard = await app.request('/dashboard?month=2026-12', { session: admin });
  assert.equal(dashboard.data.summary.planCents, 201489200);
  assert.equal(dashboard.data.paymentTable.rows.find(row => row.id === 'total').period.totalCents, 201489200);
  for (const endpoint of ['/monthly-budget/export', '/dashboard/export?month=2026-12&exportView=monthly']) {
    const exported = await app.request(endpoint, { session: admin }); assert.equal(exported.status, 200);
    const book = new ExcelJS.Workbook(); await book.xlsx.load(exported.bytes);
    book.eachSheet(sheet => sheet.eachRow(row => row.eachCell(cell => { if (typeof cell.value === 'number') assert.equal(cell.numFmt, '0.00'); })));
    if (endpoint.startsWith('/monthly-budget')) {
      assert.equal(values(book.getWorksheet('月度预算合并明细')).find(row => row['供应商'] === '多家供应商')['金额（元）'], 2000000);
      const usage = values(book.getWorksheet('综合预算使用情况'))[0];
      assert.equal(usage['已占用（元）'], 15292); assert.equal(usage['剩余额度（元）'], 1984708);
      const record = values(book.getWorksheet('预算额度核对明细')).find(row => row['供应商'] === '合成缦德莱' && row['类别'].includes('预估'));
      assert.equal(record['金额（元）'], 14892); assert.match(JSON.stringify(record), /用户确认从综合预算扣除/);
    } else {
      const rows = values(book.getWorksheet('付款金额明细'));
      assert.equal(rows.filter(row => row['供应商'] === '合成缦德莱').length, 2);
      assert.equal(rows.find(row => row['供应商'] === '合计')['总金额（元）'], 2014892);
    }
  }
  for (const [slot, versionId, original] of [['schedule', schedule.versionId, bytes.schedule], ['unregistered', forecast.versionId, bytes.forecast], ['monthly_budget', budgetVersionId, bytes.budget]]) {
    assert.deepEqual((await app.request(`/files/${slot}/versions/${versionId}/download`, { session: admin })).bytes, original);
  }
  const cancel = { ...command(data, 'auto'), reason: '  核对后撤销本次扣除  ' }, cancelPreview = await send(app, admin, cancel, true);
  assert.equal(cancelPreview.status, 200); assert.equal(cancelPreview.data.afterUsage.manualCents, 0); assert.equal(total(app), 201489200);
  assert.equal((await send(app, admin, cancel)).status, 200);
  data = await readState(app, admin); assert.equal(total(app), 202978400); assert.equal(target(data).canDeduct, true); assert.ok(!target(data).manualDeduction);
  assert.equal(auditCount(app), 2); assert.equal((await send(app, admin, command(data, 'auto'))).status, 409);
  const undoAudit = app.db.prepare("SELECT details_json FROM audit_logs WHERE action='撤销综合预算手动扣除' AND outcome='success'").get();
  assert.equal(JSON.parse(undoAudit.details_json).reason, '核对后撤销本次扣除');
});

test('usage commands enforce permissions, CSRF, input and revision validation without accepting client amounts', async t => {
  const { app, admin, bytes } = await setup(t), data = await readState(app, admin), valid = command(data);
  const { session: reader } = await app.newUser(admin, 'usage_reader', ['files']);
  const { session: uploader } = await app.newUser(admin, 'usage_uploader', ['upload']);
  for (const session of [reader, uploader]) for (const preview of [false, true]) assert.equal((await send(app, session, valid, preview)).status, 403);
  assert.equal((await app.request('/monthly-budget/usage-decision', { method: 'POST', session: admin, csrf: false, body: valid })).status, 403);
  for (const patch of [{ mode: 'overwrite' }, { key: null }, { targetId: 2 }, { revision: 3 }, { reason: '' }, { reason: '  ' }, { reason: 'x'.repeat(501) }, { amountCents: 1 }]) {
    assert.equal((await send(app, admin, { ...valid, ...patch })).status, 400, JSON.stringify(patch));
  }
  for (const targetId of ['missing', ...pool(data).budgetUsage.details.filter(item => item.status !== 'review').map(item => item.targetId)]) {
    assert.equal((await send(app, admin, { ...valid, targetId })).status, 409);
  }
  const normalBudget = data.rows.find(row => row.supplier === '合成缦德莱');
  assert.equal((await send(app, admin, { ...valid, key: normalBudget.key })).status, 409);
  assert.equal(auditCount(app), 0); assert.equal((await readState(app, admin)).revision, data.revision);
  await app.upload('unregistered', bytes.forecast, admin);
  assert.equal((await send(app, admin, valid, true)).status, 409); assert.equal((await send(app, admin, valid)).status, 409);
  assert.equal(auditCount(app), 0);
});

test('manual usage persists through restart and cache refresh, invalidates on source or budget replacement, restores and permits stale cancellation', async t => {
  const { app, admin, bytes, forecast, budgetVersionId } = await setup(t);
  let data = await readState(app, admin), body = command(data), originalKey = pool(data).key;
  assert.equal((await send(app, admin, body)).status, 200);
  await app.restart();
  data = await readState(app, admin); assert.equal(pool(data).budgetUsage.manualCents, 1489200);
  app.db.prepare("UPDATE file_versions SET parsed_json=json_set(parsed_json,'$.parserVersion',0) WHERE id=?").run(budgetVersionId);
  assert.equal(await refreshParsedVersions(app.db), 1);
  data = await readState(app, admin); assert.equal(pool(data).budgetUsage.manualCents, 1489200);
  await app.upload('unregistered', bytes.forecast, admin);
  data = await readState(app, admin);
  const stale = pool(data).budgetUsage.details.find(item => item.targetId === body.targetId);
  assert.equal(stale.deductionStale, true); assert.ok(stale.manualDeduction); assert.equal(stale.canDeduct, false);
  assert.equal(pool(data).budgetUsage.manualCents, 0); assert.equal(total(app), 202978400);
  let slot = (await app.request('/files', { session: admin })).data.slots.find(row => row.id === 'unregistered');
  assert.equal((await app.request('/files/unregistered/restore', { method: 'POST', session: admin, body: { versionId: forecast.versionId, baseRevision: slot.revision } })).status, 200);
  data = await readState(app, admin); assert.equal(pool(data).budgetUsage.manualCents, 1489200); assert.equal(total(app), 201489200);
  const draft = await app.preview('monthly_budget', bytes.budget, admin);
  const replace = await app.activate('monthly_budget', draft, admin, { budgetSourceRevision: draft.data.budgetSourceRevision,
    budgetOptions: { forecastCoverage: [draft.data.budget.find(row => row.supplier === '多家供应商').key] } });
  assert.equal(replace.status, 200);
  data = await readState(app, admin); assert.equal(pool(data).budgetUsage.manualCents, 0); assert.equal(pool(data).usageDecisions.length, 0);
  assert.equal((await send(app, admin, { ...body, key: originalKey, revision: data.revision })).status, 409);
  slot = (await app.request('/files', { session: admin })).data.slots.find(row => row.id === 'monthly_budget');
  assert.equal((await app.request('/files/monthly_budget/restore', { method: 'POST', session: admin, body: { versionId: budgetVersionId, baseRevision: slot.revision } })).status, 200);
  data = await readState(app, admin); assert.equal(pool(data).budgetUsage.manualCents, 1489200);
  const original = JSON.parse(app.db.prepare('SELECT parsed_json FROM file_versions WHERE id=?').get(budgetVersionId).parsed_json);
  const originalPool = original.records.find(row => row.supplier === '多家供应商');
  originalPool.amountCents += 100; originalPool.plans[0].amountCents += 100;
  app.db.prepare('INSERT OR REPLACE INTO file_parse_cache VALUES (?,?,?,?,?)').run(budgetVersionId, PARSER_VERSION, JSON.stringify(original), original.records.length, original.issues.length);
  data = await readState(app, admin);
  assert.equal(pool(data).budgetUsage.manualCents, 0); assert.equal(pool(data).budgetUsage.details.find(item => item.targetId === body.targetId).deductionStale, true);
  const cancelled = await send(app, admin, command(data, 'auto', body.targetId));
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.data));
  data = await readState(app, admin); assert.equal(pool(data).usageDecisions.length, 0); assert.equal(target(data).canDeduct, true);
});
