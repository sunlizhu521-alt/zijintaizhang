import test from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { buildDashboard } from '../server/dashboard.js';
import { dashboardExport } from '../server/exports.js';
import { scopedDashboardExport } from '../server/dashboard-export.js';
import { SLOTS } from '../shared/constants.js';

const slots = SLOTS.map(slot => ({ ...slot, currentVersionId: slot.id }));
const record = {
  key: 'schedule:谈判付款:5', slotId: 'schedule', category: 'negotiated', sourceSheet: '谈判付款', sourceRow: 5,
  supplier: '合成供应商', dueDate: '2026-12-14', raw: { 应付款时间: '2026-12-14', 谈判明细: '12月25日另行支付' },
  amountCents: 60000, paidCents: 0, remainingCents: 60000,
  plans: [
    { month: '2026-12', amountCents: 40000, paidCents: 19999, unpaidCents: 20001 },
    { month: '2027-01', amountCents: 20000, paidCents: 0, unpaidCents: 20000 },
  ],
};
const issues = [{ code: 'RULE_PAID_MISMATCH', recordKey: record.key, message: '实际与原台账已付不同' }];
const filters = { from: '2026-12', to: '2027-01', overdue: '1' };
async function workbook(data, scope) {
  const result = scope ? (await scopedDashboardExport(data, scope, filters)).buffer : await dashboardExport(data);
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(result);
  return book;
}
function cell(sheet, title, row = 2) {
  const col = sheet.getRow(1).values.indexOf(title);
  assert.ok(col > 0, `${sheet.name} 缺少 ${title}`);
  return sheet.getRow(row).getCell(col);
}

test('按原应付日筛选的各项下载保留原日期、未付差额及另行约定，排除未来分期', async () => {
  const data = buildDashboard([record], issues, slots, filters, undefined, '2026-12-19');
  for (const [scope, title] of [
    [null, '付款明细'], [{ exportView: 'payments' }, '付款明细'], [{ exportView: 'suppliers' }, '供应商付款明细'],
    [{ exportView: 'review' }, '待核对明细'], [{ exportView: 'monthly' }, '付款金额明细'],
    [{ exportView: 'drilldown', table: 'monthly', rowId: 'total', measure: 'unpaidCents', detailMonth: '2026-12' }, '付款金额明细'],
  ]) {
    const book = await workbook(data, scope);
    const details = book.getWorksheet(title);
    const due = cell(details, '原应付时间');
    assert.deepEqual(due.value, new Date('2026-12-14'));
    assert.equal(due.numFmt, 'yyyy-mm-dd');
    assert.equal(cell(details, '超出天数').value, 5);
    assert.equal(cell(details, '未付（元）').value, 200.01);
    assert.equal(cell(details, '谈判明细').value, record.raw.谈判明细);
    if (details.rowCount === 3) assert.equal(cell(details, '未付（元）', 3).value, 200.01);
    const notes = book.getWorksheet(scope ? '下载说明' : '统计口径');
    assert.match(JSON.stringify(notes.getSheetValues()), /北京时间 2026-12-19.*未来月份分期/);
    assert.ok(!scope || notes.getRow(4).height >= 64, '多行筛选条件需显示完整');
    if (!scope) assert.equal(cell(book.getWorksheet('筛选明细'), '选定范围未付（新规则）').value, 200.01);
    book.eachSheet(sheet => {
      assert.ok(sheet.autoFilter);
      assert.equal(Object.keys(sheet.tables).length, 0);
      sheet.eachRow(row => {
        assert.ok(!row.hidden);
        for (let i = 1; i <= sheet.columnCount; i++) {
          const item = row.getCell(i);
          assert.equal(item.alignment.horizontal, 'center');
          for (const edge of ['left', 'right', 'top', 'bottom']) assert.equal(item.border[edge].style, 'thin');
          if (typeof item.value === 'number') assert.equal(item.numFmt, '0.00');
        }
      });
    });
  }
});

test('空结果仍注明应付日口径，关闭筛选保留原列和全部选定计划', async () => {
  const empty = await workbook(buildDashboard([], [], slots, filters), { exportView: 'payments' });
  assert.equal(cell(empty.getWorksheet('付款明细'), '未付（元）').value, 0);
  assert.equal(cell(empty.getWorksheet('付款明细'), '原应付时间').value, null);
  const full = await workbook(buildDashboard([record], issues, slots));
  const payments = full.getWorksheet('付款明细');
  assert.ok(!payments.getRow(1).values.includes('超出天数'));
  assert.equal(cell(payments, '总金额（元）').value, 600);
});
