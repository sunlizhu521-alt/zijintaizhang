import test from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { appFixture, syntheticSchedule } from './helpers.js';

async function sources() {
  const forecast = new ExcelJS.Workbook(), budget = new ExcelJS.Workbook();
  const f = forecast.addWorksheet('合成人员'), b = budget.addWorksheet('预算明细');
  f.addRow(['预估付款月份', '供应商名称', '付款主体', '摘要', '申请付款金额', '账期', '备注']);
  b.addRow(['预估付款月份', '分类', '跟单员', '供应商名称', '付款主体', '对公付款0A流程号', '摘要', '申请付款金额', '付款时间', '备注']);
  for (const [summary, amount] of [['十一月货款', 591517.50], ['十一月售后费用', 15000]]) {
    f.addRow(['2026-12', '合成预估供应商', '合成主体', summary, amount, '30天', '原始备注']);
    b.addRow(['2026-12', '正常付款-预估付款', '合成人员', '合成预估供应商', '合成主体', '', summary, amount, '2026-12-20', '原始备注']);
  }
  f.addRow(['2026-12', '预算外供应商', '合成主体', '新增预估', 14892, '30天', '原始备注']);
  b.addRow(['2026-12', '正常付款-预估付款', '合成人员', '多家供应商', '合成主体', '', '综合预估', 2000000, '2026-12-31', '原始备注']);
  return { forecast: Buffer.from(await forecast.xlsx.writeBuffer()), budget: Buffer.from(await budget.xlsx.writeBuffer()) };
}
function values(sheet) {
  const columns = sheet.getRow(1).values;
  return sheet.getRows(2, sheet.rowCount - 1).map(row => Object.fromEntries(columns.slice(1).map((key, index) => [key, row.getCell(index + 1).value])));
}

test('outside payments consume the allowance once, listed details remain visible, and dashboard, downloads and replacement agree', async t => {
  const app = await appFixture(t), admin = await app.login(), input = await sources();
  const scheduleVersion = await app.upload('schedule', await syntheticSchedule(), admin);
  const forecastVersion = await app.upload('unregistered', input.forecast, admin);
  const preview = await app.preview('monthly_budget', input.budget, admin);
  const aggregate = preview.data.budget.find(row => row.supplier === '多家供应商');
  const activation = await app.activate('monthly_budget', preview, admin, {
    budgetSourceRevision: preview.data.budgetSourceRevision, budgetOptions: { forecastCoverage: [aggregate.key] },
  });
  assert.equal(activation.status, 200, JSON.stringify(activation.data));
  const getDashboard = async suffix => (await app.request(`/dashboard?month=2026-12${suffix || ''}`, { session: admin })).data;
  let data = await getDashboard();
  // 200 万池 + 预算已列明的 606517.50 元，实际预算外 15592 元已包含在池内。
  assert.equal(data.summary.planCents, 260651750);
  assert.equal(data.summary.remainingCents, 260651750);
  assert.equal(data.records.find(row => row.supplier === '多家供应商').selectedPlanCents, 198440800);
  assert.equal(data.summary.planCents, data.paymentTable.rows.find(row => row.id === 'total').period.totalCents);
  const detail = await getDashboard('&supplier=' + encodeURIComponent('合成预估供应商'));
  assert.equal(detail.records.length, 2); assert.equal(detail.summary.planCents, 60651750);
  const reconciliation = (await app.request('/monthly-budget', { session: admin })).data;
  assert.deepEqual(reconciliation.suppressed, []);
  const pool = reconciliation.rows.find(row => row.supplier === '多家供应商');
  assert.equal(pool.amountCents, 200000000);
  assert.equal(pool.budgetUsage.occupiedCents, 1559200);
  assert.equal(pool.budgetUsage.remainingCents, 198440800);
  assert.equal(pool.budgetUsage.overrunCents, 0); assert.equal(pool.budgetUsage.reviewCount, 0);
  assert.equal(pool.budgetUsage.details.filter(row => row.status === 'listed').length, 2);
  assert.equal(pool.budgetUsage.details.filter(row => row.status === 'occupied').length, 3);
  assert.ok(pool.budgetUsage.details.every(row => row.location && row.reason));
  assert.equal(detail.summary.planCents, detail.paymentTable.rows.find(row => row.id === 'total').period.totalCents);
  assert.equal(detail.summary.appliedUnpaidCents + detail.summary.unappliedUnpaidCents, detail.summary.remainingCents);
  for (const endpoint of ['/monthly-budget/export', '/dashboard/export?month=2026-12', '/dashboard/export?month=2026-12&exportView=monthly']) {
    const response = await app.request(endpoint, { session: admin });
    assert.equal(response.status, 200);
    const book = new ExcelJS.Workbook(); await book.xlsx.load(response.bytes);
    let numericCount = 0;
    book.eachSheet(sheet => sheet.eachRow(row => row.eachCell(cell => {
      if (typeof cell.value === 'number') { numericCount++; assert.equal(cell.numFmt, '0.00'); }
    })));
    assert.ok(numericCount > 0);
    if (endpoint.startsWith('/monthly-budget')) {
      const original = values(book.getWorksheet('月度预算合并明细')).find(row => row['供应商'] === '多家供应商');
      assert.equal(original['金额（元）'], 2000000);
      const usage = values(book.getWorksheet('综合预算使用情况'));
      assert.equal(usage.length, 1);
      assert.deepEqual([usage[0]['预算总额（元）'], usage[0]['已占用（元）'], usage[0]['剩余额度（元）'], usage[0]['超预算（元）']], [2000000, 15592, 1984408, 0]);
      const checked = values(book.getWorksheet('预算额度核对明细'));
      assert.equal(checked.length, 5);
      assert.deepEqual(checked.filter(row => row['判断结果'] === '预算已列明').map(row => row['金额（元）']), [591517.50, 15000]);
      assert.equal(checked.filter(row => row['判断结果'] === '预算外占用').reduce((sum, row) => sum + row['金额（元）'], 0), 15592);
      assert.equal(book.getWorksheet('综合预算已覆盖预估'), undefined);
    } else if (endpoint.includes('exportView=monthly')) {
      const records = values(book.getWorksheet('付款金额明细'));
      const row = records.find(row => row['供应商'] === '多家供应商');
      assert.equal(row['总金额（元）'], 1984408);
      assert.equal(records.filter(row => row['供应商'] === '合成预估供应商').length, 2);
      assert.match(row['备注'], /2000000/);
      assert.match(row['备注'], /15592/);
      assert.equal(records.find(row => row['供应商'] === '合计')['总金额（元）'], 2606517.50);
      assert.equal(records.filter(row => row['供应商'] !== '合计').reduce((sum, row) => sum + Math.round(row['总金额（元）'] * 100), 0), 260651750);
    } else {
      const records = values(book.getWorksheet('筛选明细'));
      const row = records.find(row => row['供应商'] === '多家供应商');
      assert.equal(row['原台账申请金额'], 2000000);
      assert.equal(row['选定期间计划金额'], 1984408);
      assert.equal(records.filter(row => row['供应商'] === '合成预估供应商').length, 2);
      assert.equal(records.reduce((sum, row) => sum + Math.round(row['选定期间计划金额'] * 100), 0), 260651750);
    }
  }
  const original = await app.request(`/files/monthly_budget/versions/${activation.data.version.id}/download`, { session: admin });
  assert.deepEqual(original.bytes, input.budget);
  const forecastOriginal = await app.request(`/files/unregistered/versions/${forecastVersion.versionId}/download`, { session: admin });
  assert.deepEqual(forecastOriginal.bytes, input.forecast);
  const filtered = await app.request('/monthly-budget/export?supplier=' + encodeURIComponent('合成预估供应商'), { session: admin });
  const filteredBook = new ExcelJS.Workbook(); await filteredBook.xlsx.load(filtered.bytes);
  assert.equal(filteredBook.getWorksheet('综合预算使用情况').rowCount, 1);
  assert.equal(filteredBook.getWorksheet('预算额度核对明细').rowCount, 1);
  // Replacing the slot releases only its absent outside payment, and a restore consumes it again.
  const changed = new ExcelJS.Workbook(); await changed.xlsx.load(await syntheticSchedule());
  changed.getWorksheet('正常付款').spliceRows(3, 1);
  await app.upload('schedule', Buffer.from(await changed.xlsx.writeBuffer()), admin, '最新付款节奏.xlsx');
  await app.restart();
  data = await getDashboard();
  assert.equal(data.records.some(row => row.supplier === '合成供应商丙'), false);
  assert.equal(data.summary.planCents, 260651750);
  assert.equal(data.records.find(row => row.supplier === '多家供应商').selectedPlanCents, 198470800);
  const slot = (await app.request('/files', { session: admin })).data.slots.find(s => s.id === 'schedule');
  assert.equal((await app.request('/files/schedule/restore', { method: 'POST', session: admin,
    body: { versionId: scheduleVersion.versionId, baseRevision: slot.revision } })).status, 200);
  data = await getDashboard();
  assert.equal(data.summary.planCents, 260651750);
  assert.equal(data.records.find(row => row.supplier === '多家供应商').selectedPlanCents, 198440800);
});
