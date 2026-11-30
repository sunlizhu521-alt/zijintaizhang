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
  b.addRow(['2026-12', '正常付款-预估付款', '合成人员', '多家供应商', '合成主体', '', '综合预估', 2000000, '2026-12-31', '原始备注']);
  return { forecast: Buffer.from(await forecast.xlsx.writeBuffer()), budget: Buffer.from(await budget.xlsx.writeBuffer()) };
}

test('allocation reaches current dashboard, supplier drilldown and exact exports, and latest source removal takes effect', async t => {
  const app = await appFixture(t), admin = await app.login(), input = await sources();
  await app.upload('schedule', await syntheticSchedule(), admin);
  await app.upload('unregistered', input.forecast, admin);
  const preview = await app.preview('monthly_budget', input.budget, admin);
  const aggregate = preview.data.budget.find(row => row.supplier === '多家供应商');
  const activation = await app.activate('monthly_budget', preview, admin, {
    budgetSourceRevision: preview.data.budgetSourceRevision, budgetOptions: { forecastCoverage: [aggregate.key] },
  });
  assert.equal(activation.status, 200, JSON.stringify(activation.data));
  const getDashboard = async suffix => (await app.request(`/dashboard?month=2026-12${suffix || ''}`, { session: admin })).data;
  let data = await getDashboard();
  assert.equal(data.summary.planCents, 200070000);
  assert.equal(data.summary.remainingCents, 200070000);
  assert.equal(data.records.find(row => row.supplier === '多家供应商').selectedPlanCents, 139348250);
  const detail = await getDashboard('&supplier=' + encodeURIComponent('合成预估供应商'));
  assert.equal(detail.records.length, 2);
  assert.equal(detail.summary.planCents, 60651750);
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
      const sheet = book.getWorksheet('月度预算合并明细'), columns = sheet.getRow(1).values;
      const row = sheet.getRows(2, sheet.rowCount - 1).find(row => row.getCell(2).value === '多家供应商');
      assert.equal(row.getCell(columns.indexOf('金额（元）')).value, 2000000);
      assert.equal(row.getCell(columns.indexOf('综合预算拆出金额（元）')).value, 606517.50);
      assert.equal(row.getCell(columns.indexOf('综合预算剩余金额（元）')).value, 1393482.50);
    } else if (endpoint.includes('exportView=monthly')) {
      const sheet = book.getWorksheet('付款金额明细'), columns = sheet.getRow(1).values;
      const row = sheet.getRows(2, sheet.rowCount - 1).find(row => row.getCell(1).value === '多家供应商');
      assert.equal(row.getCell(columns.indexOf('总金额（元）')).value, 1393482.50);
      assert.match(row.getCell(columns.indexOf('备注')).value, /拆出/);
    } else {
      const sheet = book.getWorksheet('筛选明细'), columns = sheet.getRow(1).values;
      const row = sheet.getRows(2, sheet.rowCount - 1).find(row => row.getCell(2).value === '多家供应商');
      assert.equal(row.getCell(columns.indexOf('原台账申请金额')).value, 2000000);
      assert.equal(row.getCell(columns.indexOf('选定期间计划金额')).value, 1393482.50);
      assert.match(row.getCell(columns.indexOf('备注')).value, /拆出/);
    }
  }
  const original = await app.request(`/files/monthly_budget/versions/${activation.data.version.id}/download`, { session: admin });
  assert.deepEqual(original.bytes, input.budget);
  // Replacing the slot must remove rows absent from the latest file, without stale amounts.
  const changed = new ExcelJS.Workbook(); await changed.xlsx.load(await syntheticSchedule());
  changed.getWorksheet('正常付款').spliceRows(3, 1);
  await app.upload('schedule', Buffer.from(await changed.xlsx.writeBuffer()), admin, '最新付款节奏.xlsx');
  await app.restart();
  data = await getDashboard();
  assert.equal(data.records.some(row => row.supplier === '合成供应商丙'), false);
  assert.equal(data.summary.planCents, 200040000);
  assert.equal(data.records.find(row => row.supplier === '多家供应商').selectedPlanCents, 139348250);
});
