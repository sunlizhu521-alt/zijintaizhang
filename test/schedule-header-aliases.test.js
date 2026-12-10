import test from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { inspectWorkbook, parseWorkbook } from '../server/parser.js';

const flows = { normal: 'MDST-DGFK20261201001', negotiated: 'MDST-DGFK20261101002',
  contractOnly: 'MDST-DGFK20261201003' };
const paymentComment = '申请日期（付款节奏跟进）：2026年11月9日\n付款时间（付款节奏跟进）：2026年11月15日';

function scheduleBook(modern = true) {
  const workbook = new ExcelJS.Workbook();
  const owner = modern ? '对接人' : '跟单员', supplier = modern ? '供应商全称' : '供应商名称';
  const summary = modern ? '付款事由' : '摘要';
  const negotiated = workbook.addWorksheet('谈判付款');
  negotiated.addRow([owner, supplier, '付款主体', '合同编号', summary,
    modern ? '本次申请付款金额' : 'OA-申请付款金额', modern ? '应付时间' : '应付款时间',
    '已付金额', '剩余付款金额', '是否结清', '流程状态', '2026年11月支付', '2026年12月支付', '孙立柱备注',
    '是否谈判分批', '分批付款安排', '', '流程编号']);
  negotiated.addRow([]);
  for (const column of [...Array.from({ length: 15 }, (_, i) => i + 1), 18]) negotiated.mergeCells(1, column, 2, column);
  negotiated.mergeCells('P1:Q1');
  negotiated.getCell('P2').value = '2026年11月15日';
  negotiated.getCell('Q2').value = '2026年12月15日';
  negotiated.addRow(['甲', '合成分批供应商', '主体甲', 'HT-20261210001', '分批货款', 1200, '2026-11-15', 500, 700,
    '否', '未归档', 500, 700, '保留原始备注', '是', 500, 700, 'MDST-DGFK20261101001']);
  negotiated.getCell('P3').note = paymentComment;
  negotiated.getCell('Q3').note = '申请日期（付款节奏跟进）：2026年12月8日';
  negotiated.addRow(['乙', '合成非分批供应商', '主体甲', '不支付', '普通货款', 100, '2026-11-15', 0, 100,
    '否', '已归档', 100, null, '', '否', 100, null, flows.negotiated]);
  negotiated.getCell('P4').note = paymentComment;
  negotiated.addRow(['丙', '合成谈判零金额', '主体甲', '', '零金额', { formula: '1-1', result: 0 }, '2026-11-15', 0, 0,
    '否', '未归档', { formula: '1-1', result: 0 }, null, '', '是']);
  negotiated.addRow(['丙', '合成谈判无缓存', '主体甲', '', '无缓存', { formula: '50+50' }, '2026-11-15', 0, 0,
    '否', '未归档', { formula: '50+50' }, null, '', '是']);

  const normal = workbook.addWorksheet('正常付款');
  normal.addRow([owner, supplier, '付款主体', '合同编号', summary, '本次申请付款金额', '应付时间',
    '已付金额', '剩余金额', '是否结清', '流程状态', '流程编号']);
  normal.addRow(['丁', '合成正常供应商', '主体乙', 'HT-20261210002', '正常货款', { formula: '120+3.45', result: 123.45 },
    '2026-12-20', 123.45, 0, '是', '未归档', flows.normal]);
  normal.addRow(['戊', '合成正常零金额', '主体乙', '', '零金额', { formula: '1-1', result: 0 }, '2026-12-20', 0, 0, '否', '未归档']);
  normal.addRow(['戊', '合成正常无缓存', '主体乙', '', '无缓存', { formula: '50+50' }, '2026-12-20', 0, 0, '否', '未归档']);
  normal.addRow(['己', '合成仅合同编号供应商', '主体乙', flows.contractOnly, '合同编号不可作OA', 88, '2026-12-20', 0, 88, '否', '已归档']);

  const progress = workbook.addWorksheet('付款进度整理');
  progress.addRow(['流程编号', '申请付款金额', supplier, '付款主体', '是否已付款']);
  progress.addRow([flows.normal, 123.45, '合成正常供应商', '主体乙', '已付款']);
  progress.addRow([flows.negotiated, 100, '合成非分批供应商', '主体甲', '未付款']);
  progress.addRow([flows.contractOnly, 88, '合成仅合同编号供应商', '主体乙', '已付款']);
  const auxiliary = workbook.addWorksheet('谈判付款付款表付款节奏');
  auxiliary.addRow([supplier, '付款主体', summary, '本次申请付款金额']);
  auxiliary.addRow(['辅助表不能计入', '主体甲', '重复辅助数据', 999999]);
  return { workbook, negotiated, normal, progress };
}

const bufferOf = async workbook => Buffer.from(await workbook.xlsx.writeBuffer());
const coreRecords = parsed => parsed.records.map(({ raw, ...record }) => record);

test('新版精确表头别名与旧表业务结果一致，双行合并表头及辅助表不计入记录', async () => {
  const old = await parseWorkbook(await bufferOf(scheduleBook(false).workbook), { slotId: 'schedule' });
  const buffer = await bufferOf(scheduleBook().workbook), original = Buffer.from(buffer);
  const inspection = await inspectWorkbook(buffer, 'schedule');
  assert.deepEqual(inspection.sheets.filter(sheet => sheet.defaultSelected).map(sheet => sheet.name), ['谈判付款', '正常付款', '付款进度整理']);
  assert.deepEqual(inspection.sheets.slice(0, 2).map(sheet => sheet.recordCount), [4, 4]);
  assert.equal(inspection.sheets[2].referenceCount, 3);
  assert.equal(inspection.sheets[3].eligible, false);
  const parsed = await parseWorkbook(buffer, { slotId: 'schedule' });
  assert.deepEqual(coreRecords(parsed), coreRecords(old));
  assert.deepEqual(parsed.paymentProgress, old.paymentProgress);
  assert.deepEqual(parsed.issues, old.issues);
  assert.equal(parsed.records.length, 8);
  assert.deepEqual(parsed.records.slice(0, 4).map(record => record.sourceRow), [3, 4, 5, 6]);
  assert.ok(!parsed.records.some(record => record.supplier === '辅助表不能计入'));
  assert.deepEqual(buffer, original, '解析不得改写原始Excel字节');
});

test('新版表头保留原始字段及批注，谈判按批注、正常按真正流程编号关联进度', async () => {
  const parsed = await parseWorkbook(await bufferOf(scheduleBook().workbook), { slotId: 'schedule' });
  const negotiated = parsed.records.find(record => record.supplier === '合成分批供应商');
  assert.equal(negotiated.owner, '甲');
  assert.equal(negotiated.summary, '分批货款');
  assert.equal(negotiated.raw['供应商全称'], '合成分批供应商');
  assert.equal(negotiated.raw['对接人'], '甲');
  assert.equal(negotiated.raw['付款事由'], '分批货款');
  assert.equal(negotiated.raw['合同编号'], 'HT-20261210001');
  assert.equal(negotiated.raw['本次申请付款金额'], 1200);
  assert.equal(negotiated.raw['孙立柱备注'], '保留原始备注');
  assert.equal(negotiated.comments.P3, paymentComment);
  assert.deepEqual(negotiated.plans.map(plan => [plan.month, plan.amountCents, plan.paidCents]), [['2026-11', 50000, 50000], ['2026-12', 70000, 0]]);
  assert.deepEqual(negotiated.plans[0].paymentDates, ['2026-11-15']);
  const normal = parsed.records.find(record => record.supplier === '合成正常供应商');
  assert.equal(normal.flowCode, flows.normal);
  assert.equal(normal.plans[0].paidCents, 12345);
  assert.equal(normal.status, '未归档');
  const ordinary = parsed.records.find(record => record.supplier === '合成非分批供应商');
  assert.equal(ordinary.category, 'negotiated_normal');
  assert.equal(ordinary.raw['合同编号'], '不支付');
  assert.equal(ordinary.flowCode, flows.negotiated);
  assert.equal(ordinary.plans[0].paidCents, 0, '谈判表正常付款不能采用已付批注覆盖进度表');
  const contractOnly = parsed.records.find(record => record.supplier === '合成仅合同编号供应商');
  assert.equal(contractOnly.flowCode, '', '不能从合同编号回退猜测OA号');
  assert.equal(contractOnly.plans[0].paidCents, 0);
});

test('新版双表的有效零值和无缓存公式均保留，缺失缓存定位到原金额格', async () => {
  const parsed = await parseWorkbook(await bufferOf(scheduleBook().workbook), { slotId: 'schedule' });
  const zeros = parsed.records.filter(record => /零金额|无缓存/.test(record.supplier));
  assert.equal(zeros.length, 4);
  for (const record of zeros) {
    assert.equal(record.amountCents, 0);
    assert.equal(record.plans[0].amountCents, 0);
    const warning = parsed.issues.find(issue => issue.code === 'ZERO_DEFAULTED' && issue.recordKey === record.key);
    if (record.supplier.includes('无缓存')) assert.match(warning?.message || '', /F[46]/);
    else assert.equal(warning, undefined);
  }
});

test('新版别名不放宽必需字段和真实业务分类校验', async () => {
  for (const [sheet, address] of [['谈判付款', 'B1'], ['谈判付款', 'E1'], ['谈判付款', 'F1'], ['谈判付款', 'G1'], ['正常付款', 'B1'], ['正常付款', 'E1'], ['付款进度整理', 'C1']]) {
    const { workbook } = scheduleBook();
    workbook.getWorksheet(sheet).getCell(address).value = '未知字段';
    await assert.rejects(parseWorkbook(await bufferOf(workbook), { slotId: 'schedule' }), error => error.status === 422 && error.message.includes(sheet), `${sheet}!${address}`);
  }
  const { workbook, negotiated } = scheduleBook();
  negotiated.getCell('O3').value = '待确认';
  await assert.rejects(parseWorkbook(await bufferOf(workbook), { slotId: 'schedule' }), error => error.status === 422 && error.issues.some(issue => /O3.*是否谈判分批/.test(issue.message)));
});
