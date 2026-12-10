import test from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { dashboardExportScope, scopedDashboardExport } from '../server/dashboard-export.js';
import { detailRecords } from '../shared/payment-detail-selection.js';
import { buildPaymentTable } from '../server/payment-table.js';
import { SLOTS } from '../shared/constants.js';

const slots = SLOTS.map(slot => ({ ...slot, currentVersionId: slot.id }));
const plan = (month, amountCents, state = 'unapplied') => ({ month, amountCents, paidCents: 0, unpaidCents: amountCents,
  applicationState: state, appliedUnpaidCents: state === 'applied' ? amountCents : 0, unappliedUnpaidCents: state === 'applied' ? 0 : amountCents,
  paymentDates: [], paymentBasis: '尚未付款', applicationDates: [], applicationBasis: '批注未申请' });
const record = (key, supplier, plans) => ({ key, supplier, category: 'negotiated', sourceSheet: '谈判付款', sourceRow: Number(key) || 2,
  filename: '合成来源.xlsx', plans, selectedPlans: plans, selectedPlanCents: plans.reduce((sum, item) => sum + item.amountCents, 0),
  amountCents: 100000, paidCents: 0, remainingCents: 100000, raw: { 谈判明细: '两批，按期申请', 贾总备注: '保留贾总备注', 孙立柱备注: '保留孙备注' } });
function dataFor(records) {
  return { records, pendingRecords: [], paymentTable: buildPaymentTable(records, ['2026-11', '2026-12'], slots),
    pendingPaymentTable: buildPaymentTable([], ['pending'], slots), supplierGroups: [], pendingSupplierGroups: [], reviewSuppliers: [], issues: [],
    updatedAt: '2026-11-17T00:00:00.000Z' };
}
async function workbook(data, scope) {
  const result = await scopedDashboardExport(data, dashboardExportScope(scope));
  const book = new ExcelJS.Workbook(); await book.xlsx.load(result.buffer); return book;
}
function rows(sheet) {
  const headers = sheet.getRow(1).values.slice(1);
  return sheet.getRows(2, sheet.rowCount - 1)?.map(row => Object.fromEntries(headers.map((header, i) => [header, row.getCell(i + 1).value]))) || [];
}
const selection = { exportView: 'drilldown', table: 'monthly', rowId: 'negotiated_group', detailMonth: 'period', measure: 'unappliedUnpaidCents' };

test('月份明细供应商搜索与下载共用筛选，保留零并单列未知、不越过分类月份或本笔范围', async () => {
  const first = record('2', '测试ABC（上海）', [plan('2026-11', 10001), plan('2026-12', 30002)]);
  const zero = record('3', '测试abc（深圳）', [plan('2026-11', 0)]);
  const unknown = record('4', '测试ABC（北京）', [{ ...plan('2026-11', 500), paidCents: null, unpaidCents: null, unappliedUnpaidCents: null }]);
  const other = record('5', '另一家供应商', [plan('2026-11', 700)]);
  const wrongCategory = { ...record('6', '测试ABC（上海）', [plan('2026-11', 99999)]), category: 'normal' };
  const data = dataFor([first, zero, unknown, other, wrongCategory]);
  const scope = { ...selection, detailMonth: '2026-11', supplierSearch: '  ａｂｃ  ' };
  const filtered = detailRecords(data.records, { categories: ['negotiated'], month: scope.detailMonth, measure: scope.measure, supplierSearch: scope.supplierSearch });
  assert.deepEqual(filtered.map(item => item.key), ['2', '3']);
  assert.equal(filtered[0].selectedPlans.length, 1);
  const book = await workbook(data, scope);
  const output = rows(book.getWorksheet('付款金额明细'));
  assert.deepEqual(output.slice(0, -1).map(item => item['供应商']), filtered.map(item => item.supplier));
  assert.equal(output.at(-1)['总金额（元）'], 100.01);
  assert.equal(output.at(-1)['未付（元）'], 100.01);
  assert.equal(output[1]['总金额（元）'], 0);
  const noMatches = rows((await workbook(data, { ...scope, supplierSearch: '不存在的供应商' })).getWorksheet('付款金额明细'));
  assert.equal(noMatches.length, 1);
  assert.equal(noMatches[0]['总金额（元）'], 0);
  await assert.rejects(() => workbook(data, { ...scope, recordKey: '5' }), /不在当前下载范围/);
  assert.equal(detailRecords(data.records, { categories: ['negotiated'], month: '2026-11', measure: 'totalCents', supplierSearch: ' ' }).length, 4);
  for (const supplierSearch of [[], { value: 'abc' }, 'a'.repeat(501)]) assert.throws(() => dashboardExportScope({ ...scope, supplierSearch }), /下载范围无效/);
  assert.throws(() => dashboardExportScope({ exportView: 'monthly', supplierSearch: 'abc' }), /下载范围无效/);
  const ledgerBook = await workbook(data, { ...scope, rowId: 'normal_ledger', measure: 'totalCents' });
  assert.equal(rows(ledgerBook.getWorksheet('付款金额明细'))[0]['总金额（元）'], 999.99);
});

test('金额下钻逐计划筛选：跨月不同申请状态、零和未知值与页面一致，保留精确元及依据', async () => {
  const first = plan('2026-11', 10001), applied = plan('2026-12', 30002, 'applied');
  first.applicationEvidence = [{ sourceCell: 'AK2', amountCents: 10001, applicationState: 'unapplied', comment: '申请日期：未填写' }];
  first.paymentEvidence = [{ sourceCell: 'AK2', amountCents: 10001, comment: '无付款时间' }];
  const mixed = record('2', '跨月供应商', [first, applied]);
  mixed.comments = { AK2: '原始批注 2026-11-01T00:00:00.000Z' };
  mixed.raw['申请日期'] = '2026-11-01T00:00:00.000Z';
  const zero = record('3', '零金额', [plan('2026-11', 0)]);
  const unknownPlan = { ...plan('2026-11', 500), paidCents: null, unpaidCents: null, unappliedUnpaidCents: null, applicationState: 'review' };
  const unknown = record('4', '未知金额', [unknownPlan]);
  const data = dataFor([mixed, zero, unknown]);
  const selected = detailRecords(data.records, { categories: ['negotiated'], month: 'period', measure: selection.measure });
  assert.deepEqual(selected.map(item => [item.key, item.selectedPlans.length]), [['2', 1], ['3', 1]]);
  const book = await workbook(data, selection);
  const detailRows = rows(book.getWorksheet('付款金额明细'));
  assert.equal(detailRows.length, 3);
  assert.deepEqual(detailRows.slice(0, 2).map(row => row['月份']), ['2026-11', '2026-11']);
  assert.equal(detailRows[0]['总金额（元）'], 100.01);
  assert.equal(detailRows[0]['谈判明细'], '两批，按期申请');
  assert.equal(detailRows[0]['贾总备注'], '保留贾总备注');
  assert.equal(detailRows[1]['未提交申请单金额（元）'], 0);
  assert.equal(detailRows[2]['总金额（元）'], 100.01);
  assert.equal(detailRows[2]['未提交申请单金额（元）'], 100.01);
  assert.equal(rows(book.getWorksheet('申请依据'))[0]['依据金额（元）'], 100.01);
  assert.equal(rows(book.getWorksheet('付款依据'))[0]['判定'], first.paymentBasis);
  assert.equal(rows(book.getWorksheet('原始字段')).find(row => row['字段或单元格'] === '申请日期')['原文'], '2026-11-01');
  assert.equal(rows(book.getWorksheet('单元格批注'))[0]['原文'], '原始批注 2026-11-01');

  const periodBook = await workbook(data, { ...selection, measure: 'totalCents' });
  assert.equal(rows(periodBook.getWorksheet('付款金额明细')).filter(row => row['供应商'] === '跨月供应商').length, 2);
  const oneBook = await workbook(data, { ...selection, detailMonth: '2026-11', recordKey: '2' });
  assert.equal(rows(oneBook.getWorksheet('付款金额明细')).length, 2);
});

test('空供应商按精确空值收窄，待核对单供应商排除他人和无记录事项，总页保留全部事项', async () => {
  const blank = record('2', '', [plan('2026-11', 100)]), other = record('3', '其他供应商', [plan('2026-11', 200)]);
  const issues = [{ recordKey: '2', title: '空名核对', message: '待核对', action: '补名称' },
    { recordKey: '3', title: '其他核对', message: '待核对', action: '确认' }, { title: '缺少文件', code: 'MISSING_FILE', message: '尚未上传' }];
  const group = (item, issue) => ({ supplier: item.supplier, records: [{ ...item, reviewIssues: [issue], reviewRemainingCents: item.amountCents }],
    totalCents: item.amountCents, reviewIssues: [issue], categories: ['negotiated'], months: ['2026-11'], amountCents: item.selectedPlanCents, paidCents: 0, unpaidCents: item.selectedPlanCents });
  const data = { ...dataFor([blank, other]), issues, reviewSuppliers: [group(blank, issues[0]), group(other, issues[1])],
    supplierGroups: [group(blank, issues[0]), group(other, issues[1])] };
  const review = await workbook(data, { exportView: 'review', detailSupplier: '' });
  assert.equal(rows(review.getWorksheet('待核对明细')).length, 1);
  assert.deepEqual(rows(review.getWorksheet('待核对事项')).map(row => row['核对事项']), ['空名核对']);
  const all = await workbook(data, { exportView: 'review' });
  assert.equal(rows(all.getWorksheet('待核对事项')).length, 3);
  const suppliers = await workbook(data, { exportView: 'suppliers', detailSupplier: '' });
  assert.equal(rows(suppliers.getWorksheet('供应商付款明细')).length, 1);
});

test('普通提示独立下载，待核对导出不混入补零和明确未付款信息', async () => {
  const data = dataFor([]);
  data.issues = [{ code: 'ZERO_DEFAULTED', title: '空金额按0处理', message: '按0保存', sourceRow: 2 },
    { code: 'PAYMENT_PROGRESS_REVIEW', title: '未付款', message: '“付款进度整理”的“是否已付款”为“未付款”，计未付。', sourceRow: 3 },
    { code: 'BALANCE_MISMATCH', title: '余额不一致', message: '金额需核对', sourceRow: 4 }];
  const notices = await workbook(data, { exportView: 'notices' });
  assert.deepEqual(rows(notices.getWorksheet('普通提示')).map(row => row['原始行']), [2, 3]);
  const review = await workbook(data, { exportView: 'issues' });
  assert.deepEqual(rows(review.getWorksheet('待核对事项')).map(row => row['原始行']), [4]);
  assert.throws(() => dashboardExportScope({ exportView: 'notices', detailSupplier: '供应商' }), /下载范围无效/);
});

test('空数据仍可下载有效空表；无效范围不会扩大到全部数据', async () => {
  const data = dataFor([]);
  for (const exportView of ['monthly', 'pending', 'suppliers', 'pending-suppliers', 'payments', 'review', 'issues', 'notices']) {
    const book = await workbook(data, { exportView });
    assert.ok(book.worksheets.length > 1);
    assert.ok(book.getWorksheet('下载说明'));
  }
  for (const updatedAt of [null, undefined, '', 'invalid']) {
    const book = await workbook({ ...data, updatedAt }, { exportView: 'payments' });
    assert.equal(rows(book.getWorksheet('下载说明')).find(row => row['项目'] === '数据截至')['内容'], '—');
  }
  assert.throws(() => dashboardExportScope({ exportView: 'drilldown', ...selection, table: 'pending' }), /下载范围无效/);
  assert.throws(() => dashboardExportScope({ exportView: 'monthly', recordKey: '2' }), /下载范围无效/);
  await assert.rejects(() => workbook(data, { ...selection, detailMonth: '2027-01' }), /下载范围无效/);
  await assert.rejects(() => workbook(data, { ...selection, recordKey: 'not-in-scope' }), /不在当前下载范围/);
});

test('已确认金额与两类待核对分别导出，零和退款保留，核对下钻只含对应范围', async () => {
  const paid = { ...plan('2026-11', 10001, 'applied'), paidCents: 10001, unpaidCents: 0, appliedUnpaidCents: 0 };
  const unknown = { ...plan('2026-11', 500), paidCents: null, unpaidCents: null, unappliedUnpaidCents: null,
    paymentBasis: '部分付款金额不明', sourceCell: 'AK4' };
  const applicationUnknown = { ...plan('2026-11', 60002), paidCents: 10000, unpaidCents: 50002,
    appliedUnpaidCents: null, unappliedUnpaidCents: null, applicationState: 'review', applicationBasis: '部分提交金额不明' };
  const zeroUnknown = { ...unknown, amountCents: 0, sourceCell: 'AK6' };
  const records = [record('2', '已付供应商', [paid]), record('3', '未付供应商', [plan('2026-11', 30002)]),
    record('4', '供应商甲', [unknown, { ...unknown, month: '2026-12', amountCents: 700 }]),
    record('5', '申请待核对', [applicationUnknown]), record('6', '供应商甲分公司', [zeroUnknown]),
    record('7', '退款', [plan('2026-11', -100)])];
  const data = dataFor(records);
  const monthly = await workbook(data, { exportView: 'monthly' });
  const total = rows(monthly.getWorksheet('月度付款汇总')).find(row => row['分类'] === '总合计');
  assert.equal(total['2026-11总金额（元）'], 1004.05);
  assert.equal(total['2026-11已支付金额（元）'], 200.01);
  assert.equal(total['2026-11未支付金额（元）'], 799.04);
  assert.equal(total['2026-11未提交申请单金额（元）'], 299.02);
  assert.equal(total['2026-11付款待核对金额（元）'], 5);
  assert.equal(total['2026-11付款待核对笔数'], 2);
  assert.equal(total['2026-11申请待核对金额（元）'], 500.02);
  assert.equal(total['2026-11申请待核对笔数'], 1);
  assert.equal(total['所选期间付款待核对金额（元）'], 12);
  const reviewRows = rows(monthly.getWorksheet('金额待核对明细'));
  assert.equal(reviewRows.length, 4);
  assert.equal(reviewRows[0]['需要核对'], '部分付款金额不明');
  assert.equal(reviewRows[0]['原记录已付（元）'], '待核对');
  assert.equal(reviewRows[0]['金额单元格'], 'AK4');
  assert.equal(reviewRows[3]['计划金额（元）'], 0);
  const allDetails = rows(monthly.getWorksheet('付款金额明细'));
  assert.equal(allDetails.at(-1)['已付（元）'], 200.01);
  assert.equal(allDetails.at(-1)['付款待核对金额（元）'], 12);
  assert.equal(allDetails.at(-1)['申请待核对金额（元）'], 500.02);
  const paidScope = { ...selection, detailMonth: '2026-11', measure: 'paidCents' };
  const known = rows((await workbook(data, paidScope)).getWorksheet('付款金额明细'));
  assert.ok(known.every(row => row['供应商'] !== '供应商甲' && row['供应商'] !== '供应商甲分公司'));
  const paymentScope = { ...selection, detailMonth: '2026-11', measure: 'paymentReviewCents' };
  const paymentRows = rows((await workbook(data, paymentScope)).getWorksheet('付款金额明细'));
  assert.deepEqual(paymentRows.map(row => row['供应商']), ['供应商甲', '供应商甲分公司', '合计']);
  assert.equal(paymentRows.at(-1)['付款待核对金额（元）'], 5);
  const exact = rows((await workbook(data, { ...paymentScope, detailSupplier: '供应商甲' })).getWorksheet('付款金额明细'));
  assert.deepEqual(exact.map(row => row['供应商']), ['供应商甲', '合计']);
  await assert.rejects(() => workbook(data, { ...paymentScope, detailSupplier: '供应商甲', recordKey: '6' }), /不在当前下载范围/);
  const appRows = rows((await workbook(data, { ...paymentScope, measure: 'applicationReviewCents' })).getWorksheet('付款金额明细'));
  assert.deepEqual(appRows.map(row => row['供应商']), ['申请待核对', '合计']);
  assert.equal(appRows.at(-1)['申请待核对金额（元）'], 500.02);
  monthly.eachSheet(sheet => sheet.eachRow(row => row.eachCell(cell => {
    if (typeof cell.value === 'number') assert.equal(cell.numFmt, '0.00');
  })));
});
