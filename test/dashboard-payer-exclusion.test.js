import test from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { buildDashboard, findDuplicateIssues } from '../server/dashboard.js';
import { dashboardExport } from '../server/exports.js';
import { scopedDashboardExport } from '../server/dashboard-export.js';
import { SLOTS } from '../shared/constants.js';

const slots = SLOTS.map(slot => ({ ...slot, currentVersionId: slot.id }));
const plan = (month, amountCents, paidCents = 0) => ({ month, amountCents, paidCents,
  unpaidCents: paidCents === null ? null : amountCents - paidCents });
function record(key, payer, plans, extra = {}) {
  return { key, supplier: `供应商${key}`, payer, category: 'normal', slotId: 'schedule', versionId: 'v1',
    sourceSheet: '正常付款', sourceRow: Number(key) || 2, filename: '原始文件.xlsx', owner: '跟单员',
    amountCents: plans.reduce((sum, p) => sum + p.amountCents, 0), paidCents: 0, remainingCents: 0,
    flowCode: '', applicationStatus: '未提交', plans, ...extra };
}
function fixture() {
  return [
    record('1', '瑞朗德', [plan('2026-12', 990000, null), plan(null, 55000)]),
    record('2', ' 瑞　朗\n德 ', [plan('2027-01', 0)], { category: 'monthly_budget', slotId: 'monthly_budget' }),
    record('3', '迈德斯特', [plan('2026-12', 12345, 2345), plan(null, 500)]),
    record('4', '', [plan('2026-12', 0)], { supplier: '零值供应商' }),
    record('5', null, [plan('2027-01', 100)]),
    record('6', '瑞朗德其他主体', [plan('2026-12', 200)]),
  ];
}
function rows(sheet) {
  const headers = sheet.getRow(1).values.slice(1);
  return (sheet.getRows(2, sheet.rowCount - 1) || []).map(row => Object.fromEntries(headers.map((header, i) => [header, row.getCell(i + 1).value])));
}
async function readBook(buffer) { const book = new ExcelJS.Workbook(); await book.xlsx.load(buffer); return book; }

test('瑞朗德仅从资金付款台账所有数据范围剔除，保留其他主体、空主体及零值，原记录不变', () => {
  const records = fixture(), before = structuredClone(records);
  const data = buildDashboard(records, [], slots, { from: '2026-12', to: '2027-01' });
  assert.deepEqual(data.records.map(r => r.key), ['3', '4', '5', '6']);
  assert.equal(data.summary.planCents, 12645);
  assert.equal(data.summary.paidCents, 2345);
  assert.equal(data.summary.remainingCents, 10300);
  assert.equal(data.summary.uncertainCount, 0);
  assert.equal(data.paymentTable.rows.find(r => r.id === 'total').period.totalCents, 12645);
  assert.deepEqual(data.monthlyTrend.map(r => [r.month, r.totalCents]), [['2026-12', 12545], ['2027-01', 100]]);
  assert.deepEqual(data.topSuppliers.map(r => r.supplier), ['供应商3', '供应商6', '供应商5']);
  assert.deepEqual(data.pendingRecords.map(r => r.key), ['3']);
  assert.equal(data.pendingPaymentTable.rows.find(r => r.id === 'total').cells.pending.totalCents, 500);
  assert.deepEqual(data.options.payers, ['迈德斯特', '瑞朗德其他主体']);
  assert.ok(!data.options.suppliers.includes('供应商1'));
  assert.ok(data.supplierGroups.some(r => r.supplier === '零值供应商'));
  const pending = buildDashboard(records, [], slots, { month: 'pending' });
  assert.equal(pending.summary.planCents, 500);
  assert.deepEqual(pending.records.map(r => r.key), ['3']);
  const excluded = buildDashboard(records, [], slots, { payer: '瑞朗德' });
  assert.deepEqual(excluded.records, []);
  assert.equal(excluded.summary.planCents, 0);
  assert.deepEqual(buildDashboard(records.slice(0, 2)).options.months, []);
  assert.deepEqual(records, before);
});

test('待核对不保留瑞朗德事项或关联位置，其他主体及文件级提示照常保留', () => {
  const records = fixture();
  records[0].flowCode = records[2].flowCode = 'MDST-DGFK20261201001';
  const issues = [
    { code: 'PAYMENT_STATUS_UNCERTAIN', recordKey: '1', message: '被排除付款状态' },
    { code: 'BUDGET_MATCH_REVIEW', relatedRecordKeys: ['1'], message: '仅关联瑞朗德' },
    { code: 'BUDGET_MATCH_REVIEW', payer: '瑞朗德', relatedRecordKeys: [], message: '未计入的瑞朗德预算' },
    { code: 'INVALID_ROW', slotId: 'schedule', versionId: 'v1', sourceSheet: '正常付款', sourceRow: 1, message: '原表行事项' },
    { code: 'BALANCE_MISMATCH', recordKey: '3', relatedRecordKeys: ['1', '6'], message: '其他主体需核对' },
    { code: 'FILE_WARNING', message: '文件级提示' },
    ...findDuplicateIssues(records),
  ];
  const original = structuredClone(issues), data = buildDashboard(records, issues, slots);
  assert.deepEqual(data.issues.map(r => r.code), ['BALANCE_MISMATCH', 'FILE_WARNING']);
  assert.deepEqual(data.issues[0].relatedRecordKeys, ['6']);
  assert.deepEqual(data.issues[0].relatedLocations.map(r => r.supplier), ['供应商6']);
  assert.deepEqual(data.reviewSuppliers.map(r => r.supplier), ['供应商3']);
  assert.deepEqual(issues, original);
});

test('月度、时间待定、下钻与完整下载均使用剔除后的明细和精确金额', async () => {
  const data = buildDashboard(fixture(), [], slots);
  const all = await readBook(await dashboardExport(data));
  assert.deepEqual(rows(all.getWorksheet('筛选明细')).map(r => r['付款主体']), ['迈德斯特', '', null, '瑞朗德其他主体']);
  for (const exportView of ['monthly', 'pending', 'payments', 'suppliers']) {
    const result = await scopedDashboardExport(data, { exportView });
    const book = await readBook(result.buffer);
    const detail = book.getWorksheet(exportView === 'payments' ? '付款明细' : exportView === 'suppliers' ? '供应商付款明细' : '付款金额明细');
    assert.ok(rows(detail).every(r => !['供应商1', '供应商2'].includes(r['供应商'])));
    if (exportView === 'monthly') assert.equal(rows(detail).at(-1)['总金额（元）'], 126.45);
    if (exportView === 'pending') assert.equal(rows(detail).at(-1)['总金额（元）'], 5);
  }
  const drilldown = await readBook((await scopedDashboardExport(data, {
    exportView: 'drilldown', table: 'monthly', rowId: 'total', detailMonth: '2026-12', measure: 'totalCents',
  })).buffer);
  const details = rows(drilldown.getWorksheet('付款金额明细'));
  assert.deepEqual(details.slice(0, -1).map(r => r['供应商']), ['供应商3', '零值供应商', '供应商6']);
  assert.equal(details.at(-1)['总金额（元）'], 125.45);
});
