import test from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { parseWorkbook } from '../server/parser.js';
import { classifyPlanApplications } from '../server/payment-application.js';

const applied = '申请日期（付款节奏跟进）：2026年11月26日';
const paid = `${applied}\n付款时间（付款节奏跟进）：2026年12月3日`;
const label = month => `${Number(month.slice(0, 4))}年${Number(month.slice(5))}月`;

function fixture({ months = ['2026-11', '2026-12', '2027-01'], grouped = true,
  columns = [{ date: '2026年11月23日', group: '2026年12月付款' },
    { date: '2026年11月30日', group: '2026年12月付款' }] } = {}) {
  const book = new ExcelJS.Workbook(), sheet = book.addWorksheet('谈判付款');
  const base = ['供应商全称', '付款主体', '付款事由', '本次申请付款金额', '应付时间',
    '已付金额', '剩余付款金额', '是否谈判分批', '流程编号'];
  const start = base.length + months.length + 1;
  const header = [...base, ...months.map(month => `${label(month)}支付`),
    ...columns.map(column => grouped ? column.group : column.date), '孙立柱备注'];
  sheet.addRow(header);
  if (grouped) {
    sheet.addRow([]);
    for (let col = 1; col < start; col++) sheet.mergeCells(1, col, 2, col);
    sheet.mergeCells(1, header.length, 2, header.length);
    for (let i = 0; i < columns.length; i++) {
      sheet.getCell(2, start + i).value = columns[i].date;
      if (i && columns[i].group === columns[i - 1].group) continue;
      let last = i;
      while (last + 1 < columns.length && columns[last + 1].group === columns[i].group) last++;
      if (last > i) sheet.mergeCells(1, start + i, 1, start + last);
    }
  }
  const normal = book.addWorksheet('正常付款');
  normal.addRow(['供应商名称', '付款主体', '摘要', '本次申请付款金额', '应付时间', '已付金额', '剩余金额']);
  const progress = book.addWorksheet('付款进度整理');
  progress.addRow(['流程编号', '申请付款金额', '供应商名称', '付款主体', '是否已付款']);
  function add({ supplier = '合成供应商', plans, installments, comments = [], total, paidAmount = 0 }) {
    const amount = total ?? Object.values(plans).reduce((sum, value) => sum + (typeof value === 'number' ? value : 0), 0);
    const row = sheet.addRow([supplier, '主体甲', '保留付款事由', amount, '2026-12-05', paidAmount,
      amount - paidAmount, '是', '', ...months.map(month => plans[month] ?? null), ...installments, '保留原始备注']);
    for (let i = 0; i < comments.length; i++) if (comments[i]) row.getCell(start + i).note = comments[i];
    return { row: row.number, cells: columns.map((_, i) => row.getCell(start + i).address) };
  }
  return { book, add };
}

async function parse(book) {
  const buffer = Buffer.from(await book.xlsx.writeBuffer()), original = Buffer.from(buffer);
  const parsed = await parseWorkbook(buffer, { slotId: 'schedule' });
  assert.deepEqual(buffer, original, '解析不得改写原始Excel字节');
  return parsed;
}

test('双层月份分组补足原日期无法匹配的月份，付款与申请沿用同一归属并保留依据', async () => {
  const { book, add } = fixture();
  const { row, cells } = add({ plans: { '2026-12': 160 }, installments: [100, 60], comments: [paid, applied], paidAmount: 100 });
  const parsed = await parse(book), record = parsed.records[0];
  assert.equal(record.sourceRow, row);
  assert.deepEqual(record.applicationInstallments.map(item => item.month), ['2026-12', '2026-12']);
  assert.deepEqual(record.plans.map(plan => [plan.month, plan.amountCents, plan.paidCents, plan.unpaidCents]), [['2026-12', 16000, 10000, 6000]]);
  const [application] = classifyPlanApplications(record, record.plans);
  assert.equal(application.appliedUnpaidCents, 6000);
  assert.equal(application.unappliedUnpaidCents, 0);
  assert.deepEqual(record.plans[0].paymentDates, ['2026-12-03']);
  assert.deepEqual(application.applicationDates, ['2026-11-26']);
  assert.equal(record.raw['2026年11月23日'], 100, '原二级日期字段不改写成分组月份');
  assert.equal(record.raw['付款事由'], '保留付款事由');
  assert.equal(record.raw['孙立柱备注'], '保留原始备注');
  assert.equal(record.comments[cells[0]], paid);
  assert.equal(record.plans[0].paymentEvidence[0].sourceCell, cells[0]);
  assert.ok(!parsed.issues.some(issue => issue.code === 'PAYMENT_STATUS_UNCERTAIN'));
});

test('跨年分组的多批金额归计划月，实际付款日期不迁移计划', async () => {
  const { book, add } = fixture({ months: ['2027-01', '2027-02'], columns: [
    { date: '2026年12月21日', group: '2027年1月付款' },
    { date: '2026年12月28日', group: '2027年1月付款' },
    { date: '2027年2月15日', group: '2027年2月付款' },
  ] });
  add({ plans: { '2027-01': 100, '2027-02': 50 }, installments: [40, 60, 50],
    comments: [paid, applied, '申请日期（付款节奏跟进）：2027年1月20日'], paidAmount: 40 });
  const { records: [record] } = await parse(book);
  assert.deepEqual(record.applicationInstallments.map(item => item.month), ['2027-01', '2027-01', '2027-02']);
  assert.deepEqual(record.plans.map(plan => [plan.month, plan.paidCents, plan.unpaidCents]), [['2027-01', 4000, 6000], ['2027-02', 0, 5000]]);
  assert.deepEqual(classifyPlanApplications(record, record.plans).map(plan => [plan.appliedUnpaidCents, plan.unappliedUnpaidCents]), [[6000, 0], [5000, 0]]);
});

test('已能匹配月支付计划的旧日期保持归属，包含提前支付和同时存在两个月计划', async () => {
  const { book, add } = fixture();
  add({ supplier: '提前至11月付款', plans: { '2026-11': 227685 }, installments: [227685, null], comments: [paid], paidAmount: 227685 });
  add({ supplier: '另笔提前至11月付款', plans: { '2026-11': 672322 }, installments: [672322, null], comments: [paid], paidAmount: 672322 });
  add({ supplier: '双月计划', plans: { '2026-11': 100, '2026-12': 200 }, installments: [100, null], comments: [paid], paidAmount: 100 });
  const { records } = await parse(book);
  for (const record of records) {
    assert.equal(record.applicationInstallments[0].month, '2026-11');
    assert.equal(record.plans[0].paidCents, record.plans[0].amountCents);
    assert.equal(record.plans[0].unpaidCents, 0);
  }
  assert.equal(records[2].plans[1].paidCents, 0);
  assert.equal(records[2].plans[1].unpaidCents, 20000);
});

test('单行旧表没有月份分组仍按原日期，未知月份及超额分期继续待核对', async () => {
  const old = fixture({ grouped: false });
  old.add({ plans: { '2026-11': 100 }, installments: [100, null], comments: [paid], paidAmount: 100 });
  const { records: [oldRecord] } = await parse(old.book);
  assert.equal(oldRecord.sourceRow, 2);
  assert.equal(oldRecord.plans[0].month, '2026-11');
  assert.equal(oldRecord.plans[0].paidCents, 10000);

  const unknown = fixture();
  unknown.add({ supplier: '两层月份均无对应计划', plans: { '2027-01': 100 }, installments: [100, null], comments: [paid] });
  unknown.add({ supplier: '分期超出月金额', plans: { '2026-12': 100 }, installments: [80, 40], comments: [paid, paid] });
  const { records, issues } = await parse(unknown.book);
  for (const record of records) {
    assert.equal(record.plans[0].paidCents, null);
    assert.equal(record.plans[0].unpaidCents, null);
    assert.ok(issues.some(issue => issue.recordKey === record.key && issue.code === 'PAYMENT_STATUS_UNCERTAIN'));
  }
});

test('有效零值和缺缓存仍保留原格，不以分组补猜无年份日期', async () => {
  const zero = fixture();
  zero.add({ supplier: '零金额', plans: { '2026-12': 0 }, installments: [0, null], comments: [paid] });
  zero.add({ supplier: '无缓存', plans: { '2026-12': { formula: '1+1' } }, installments: [{ formula: '1+1' }, null], comments: [paid], total: 0 });
  const { records, issues } = await parse(zero.book);
  for (const record of records) {
    assert.equal(record.plans[0].amountCents, 0);
    assert.equal(record.plans[0].paidCents, 0);
    assert.equal(record.plans[0].unpaidCents, 0);
  }
  assert.ok(issues.some(issue => issue.recordKey === records[1].key && issue.code === 'ZERO_DEFAULTED'));
  assert.ok(!issues.some(issue => issue.recordKey === records[0].key && issue.code === 'ZERO_DEFAULTED'));
  const noYear = fixture({ columns: [{ date: '11月23日', group: '2026年12月付款' }] });
  noYear.add({ plans: { '2026-12': 100 }, installments: [100], comments: [paid] });
  const { records: [record] } = await parse(noYear.book);
  assert.equal(record.applicationInstallments[0].month, null);
  assert.equal(record.plans[0].paidCents, null);
});
