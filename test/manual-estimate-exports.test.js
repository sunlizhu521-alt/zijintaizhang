import test from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { CATEGORIES } from '../shared/constants.js';
import { appFixture } from './helpers.js';

const month = '2027-01';
const notes = { normal: '一月普通人工预估', monthly_budget: '一月人工综合预算总额度' };
function rows(book, name) {
  const sheet = book.getWorksheet(name);
  assert.ok(sheet, `缺少工作表：${name}`);
  const headers = sheet.getRow(1).values.slice(1);
  return (sheet.getRows(2, sheet.rowCount - 1) || []).map(row =>
    Object.fromEntries(headers.map((header, index) => [header, row.getCell(index + 1).value])));
}
function assertManualRow(row, category, expectedDate, calculationMode) {
  assert.equal(row['来源类型'], '手动预估');
  assert.equal(row['预估计入方式'], category === 'monthly_budget' && calculationMode === 'allowance' ? '预算总额度' : '额外新增预估');
  assert.equal(row['预估录入人'], 'admin');
  assert.equal(row['预估录入日期'], expectedDate);
  assert.match(row['预估录入日期'], /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(row['人工预估备注'], notes[category]);
  if (Object.hasOwn(row, '来源文件')) assert.ok(row['来源文件'] == null || row['来源文件'] === '', '人工记录不能伪造Excel文件名');
  assert.equal(row['原始行'], null, '人工记录不能伪造Excel行号');
  assert.equal(row['来源工作表'] ?? row['工作表'], '手动预估');
}
function assertNumberFormats(book) {
  let numericCells = 0;
  book.eachSheet(sheet => sheet.eachRow(row => row.eachCell(cell => {
    if (typeof cell.value !== 'number') return;
    numericCells++;
    assert.equal(cell.numFmt, '0.00', `${sheet.name}!${cell.address} 应保留普通数值格式`);
  })));
  assert.ok(numericCells > 0);
}

for (const calculationMode of ['allowance', 'additional']) test(`人工预估${calculationMode}完整及分类下载保留精确元与计入方式，不重复计算总额度或新增金额`, async t => {
  const app = await appFixture(t), admin = await app.login();
  const allowance = calculationMode === 'allowance';
  const monthlyAmount = allowance ? 876.56 : 1000.01;
  const totalAmount = allowance ? 1000.01 : 1123.46;
  const totalCents = allowance ? 100001 : 112346;
  let response = await app.request('/manual-estimates', { session: admin });
  assert.equal(response.status, 200);
  for (const [category, amount] of [['normal', '123.45'], ['monthly_budget', '1000.01']]) {
    response = await app.request('/manual-estimates', { method: 'POST', session: admin,
      body: { month, category, amount, notes: notes[category], revision: response.data.revision, mode: 'save',
        calculationMode: category === 'monthly_budget' ? calculationMode : 'additional' } });
    assert.equal(response.status, 200, JSON.stringify(response.data));
  }
  const expectedDates = Object.fromEntries(response.data.rows.map(row => [row.category,
    new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(row.updatedAt))]));
  const pool = response.data.rows.find(row => row.category === 'monthly_budget');
  assert.equal(pool.amountCents, 100001);
  assert.equal(pool.calculationMode, calculationMode);
  if (allowance) {
    assert.equal(pool.budgetUsage.occupiedCents, 12345);
    assert.equal(pool.budgetUsage.remainingCents, 87656);
  } else assert.equal(pool.budgetUsage, undefined, '额外新增全额计入，不作为额度池');
  const board = await app.request(`/dashboard?from=${month}&to=${month}`, { session: admin });
  assert.equal(board.status, 200);
  assert.equal(board.data.summary.planCents, totalCents);
  assert.equal(board.data.summary.remainingCents, totalCents);
  assert.equal(board.data.summary.unappliedUnpaidCents, totalCents);

  async function download(scope = {}) {
    const query = new URLSearchParams({ from: month, to: month, ...scope });
    const result = await app.request(`/dashboard/export?${query}`, { session: admin });
    assert.equal(result.status, 200, JSON.stringify(result.data));
    assert.match(result.headers.get('content-type'), /spreadsheetml/);
    const book = new ExcelJS.Workbook(); await book.xlsx.load(result.bytes);
    assertNumberFormats(book); return book;
  }

  const full = await download();
  const fullDetails = rows(full, '筛选明细');
  assert.equal(fullDetails.length, 2);
  for (const [category, expected] of [['normal', 123.45], ['monthly_budget', monthlyAmount]]) {
    const detail = fullDetails.find(row => row['类别'] === CATEGORIES[category]);
    assertManualRow(detail, category, expectedDates[category], calculationMode);
    assert.equal(detail['选定期间计划金额'], expected);
    assert.equal(detail['选定范围已付（新规则）'], 0);
    assert.equal(detail['选定范围未付（新规则）'], expected);
    const payment = rows(full, '付款明细').find(row => row['分类'] === CATEGORIES[category]);
    assertManualRow(payment, category, expectedDates[category], calculationMode);
    assert.equal(payment['总金额（元）'], expected);
    assert.equal(payment['未申请金额（元）'], expected);
  }
  const fullPool = fullDetails.find(row => row['类别'] === CATEGORIES.monthly_budget);
  assert.equal(fullPool['原台账申请金额'], 1000.01, '总预算原额应保留');
  if (allowance) {
    assert.match(fullPool['备注'], /综合预算原额：1000\.01元/);
    assert.match(fullPool['备注'], /剩余额度：876\.56元/);
  } else assert.doesNotMatch(fullPool['备注'], /综合预算原额|剩余额度/, '额外新增不能被写成预算扣减后的剩余');
  const fullSummary = rows(full, '月度付款汇总');
  assert.equal(fullSummary.find(row => row['分类'] === '总合计')[`${month}合计（元）`], totalAmount);
  assert.equal(fullSummary.find(row => row['分类'] === CATEGORIES.monthly_budget)[`${month}合计（元）`], monthlyAmount);

  for (const scope of [
    { exportView: 'payments' }, { exportView: 'monthly' },
    { exportView: 'drilldown', table: 'monthly', rowId: 'total', detailMonth: month, measure: 'totalCents' },
  ]) {
    const book = await download(scope), payments = scope.exportView === 'payments';
    const details = rows(book, payments ? '付款明细' : '付款金额明细');
    assert.equal(details.length, 3, '两笔人工记录和一行合计');
    for (const [category, expected] of [['normal', 123.45], ['monthly_budget', monthlyAmount]]) {
      const detail = details.find(row => row['分类'] === CATEGORIES[category]);
      assertManualRow(detail, category, expectedDates[category], calculationMode);
      assert.equal(detail['总金额（元）'], expected);
      assert.equal(detail[payments ? '未申请金额（元）' : '未提交申请单金额（元）'], expected);
      if (!payments) {
        assert.equal(detail['月份'], month);
        assert.equal(detail['已付（元）'], 0);
        assert.equal(detail['未付（元）'], expected);
      }
    }
    assert.equal(details.at(-1)['总金额（元）'], totalAmount);
    if (scope.exportView === 'monthly') {
      const summary = rows(book, '月度付款汇总');
      assert.equal(summary.find(row => row['分类'] === '总合计')[`${month}总金额（元）`], totalAmount);
      assert.equal(summary.find(row => row['分类'] === CATEGORIES.monthly_budget)[`${month}总金额（元）`], monthlyAmount);
    }
    const raw = rows(book, '原始字段');
    for (const category of ['normal', 'monthly_budget']) {
      const recordFields = raw.filter(row => row['人工预估备注'] === notes[category]);
      assert.ok(recordFields.length > 0);
      assert.equal(recordFields.find(row => row['字段或单元格'] === '预估金额')['原文'], category === 'normal' ? '123.45' : '1000.01');
      assert.equal(recordFields.find(row => row['字段或单元格'] === '录入日期')['原文'], expectedDates[category]);
      recordFields.forEach(row => assertManualRow(row, category, expectedDates[category], calculationMode));
    }
  }
});
