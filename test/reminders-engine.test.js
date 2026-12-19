import test from 'node:test';
import assert from 'node:assert/strict';
import { paymentDigest } from '../server/payment-reminders.js';

const today = '2026-12-19';
const plan = (month, amountCents, paidCents = 0) => ({
  month, amountCents, paidCents, unpaidCents: paidCents == null ? null : amountCents - paidCents,
  paymentBasis: '“付款进度整理”的“是否已付款”为“未付款”，计未付。', paymentEvidence: [{ status: '未付款' }],
});
function payment(row, extra = {}, plans = [plan('2026-12', 123456)]) {
  return { key: 'schedule-' + row, slotId: 'schedule', category: 'normal', sourceSheet: '正常付款', sourceRow: row,
    supplier: '供应商' + row, owner: '跟单甲', payer: '付款公司', flowCode: 'MDST-DGFK202612' + String(row).padStart(5, '0'),
    dueDate: today, currentNode: '原表节点', status: '原表流程状态', notes: '内部备注勿外发', raw: {},
    amountCents: plans.reduce((total, p) => total + p.amountCents, 0), plans, ...extra };
}
const flow = (record, extra = {}) => ({ flowKey: record.flowCode, flowCode: record.flowCode, supplier: record.supplier,
  currentNode: '出纳执行', status: '审批通过', signature: '内部签字勿外发', executionDates: [], paymentDate: null, ...extra });

test('到期当天和历史未付一起提醒，部分付款只提醒余款，付清后停止', () => {
  const past = payment(1, { dueDate: '2026-11-30' }, [plan('2026-11', 90000, 60000)]);
  const records = [past, payment(2), payment(3, { dueDate: '2026-12-20' })];
  const result = paymentDigest(records, [], today);
  assert.deepEqual(result.rows.map(r => [r.dueDate, r.unpaidCents]).sort(), [['2026-11-30', 30000], [today, 123456]]);
  const paid = payment(1, { dueDate: past.dueDate }, [plan('2026-11', 90000, 90000)]);
  assert.deepEqual(paymentDigest([paid], [], today).messages, []);
});

test('两类谈判记录优先按约定日提醒，日期歧义先核对，禁止提前发群', () => {
  for (const category of ['negotiated', 'negotiated_normal']) {
    const agreed = payment(1, { category, sourceSheet: '谈判付款', dueDate: '2026-10-05', raw: { 谈判明细: '12月25日－1,234.56' } });
    assert.deepEqual(paymentDigest([agreed], [], today).messages, []);
    assert.equal(paymentDigest([agreed], [], '2026-12-25').rows[0].dueDate, '2026-12-25');
    const ambiguous = { ...agreed, raw: { 谈判明细: '12月10日－1000\n12月15日－234.56' } };
    const result = paymentDigest([ambiguous], [], today);
    assert.equal(result.review.length, 1);
    assert.deepEqual(result.messages, []);
  }
});

test('跨年谈判分期按月独立判断，前一期有出纳执行不冲销后一期', () => {
  const record = payment(1, { category: 'negotiated', sourceSheet: '谈判付款', dueDate: '2026-10-05',
    raw: { 谈判明细: '1、12月5日－500\n2、1月7日－680' } },
  [plan('2026-12', 50000, 50000), plan('2027-01', 68000)]);
  const oa = [flow(record, { executionDates: ['2026-12-05'], paymentDate: '2026-12-05' })];
  assert.deepEqual(paymentDigest([record], oa, '2027-01-06').messages, []);
  const result = paymentDigest([record], oa, '2027-01-07');
  assert.deepEqual(result.rows.map(r => [r.dueDate, r.unpaidCents]), [['2027-01-07', 68000]]);
});

test('无有效应付日期、预估、预算、手动、瑞朗德、不支付及非正未付均不发群', () => {
  const records = [
    payment(1, { dueDate: null }), payment(2, { dueDate: '2026-12' }),
    payment(3, { category: 'normal_unreconciled', raw: { 预估时间: today } }),
    payment(4, { slotId: 'shipment', category: 'shipment' }),
    payment(5, { slotId: 'monthly_budget', category: 'monthly_budget' }),
    payment(6, { manualEstimate: true }), payment(7, { payer: '瑞 朗 德' }), payment(8, { flowCode: '此笔不支付' }),
    payment(9, {}, [plan('2026-12', 0)]), payment(10, {}, [plan('2026-12', -1)]),
    payment(11, {}, [plan('2026-12', 200, null)]), payment(12, {}, [plan('2027-01', 200)]),
  ];
  const result = paymentDigest(records, [], today);
  assert.deepEqual(result.rows, []);
  assert.deepEqual(result.messages, []);
});

test('用 OA 号匹配当前节点和状态，群消息包含跟进字段，排除内部备注与签字', () => {
  const record = payment(1, { supplier: '供应商甲\n@所有人' });
  const result = paymentDigest([record], [flow(payment(2), { currentNode: '他人节点' }), flow(record)], today);
  assert.equal(result.rows[0].currentNode, '出纳执行');
  assert.equal(result.rows[0].status, '审批通过');
  const text = result.messages.map(m => m.content).join('\n');
  for (const field of ['供应商甲', today, record.flowCode, record.owner, '出纳执行', '审批通过']) {
    assert.ok(text.includes(field), field);
  }
  assert.match(text, /1,?234\.56/);
  assert.doesNotMatch(text, /他人节点|原表节点|内部备注|内部签字|@所有人|@全员|@all/i);
  const fallback = paymentDigest([record], [], today);
  assert.ok(fallback.messages[0].content.includes(record.currentNode));
  assert.equal(fallback.rows[0].nodeSource, '付款节奏');
  const missing = paymentDigest([{ ...record, currentNode: '', status: '' }], [], today);
  assert.match(missing.messages[0].content, /节点未提供.*状态未提供/);
});

test('正常付款与 OA 出纳执行凭据矛盾时，单列核对并停止推送', () => {
  const record = payment(1);
  const oa = flow(record, { executionDates: [today], paymentDate: today });
  const result = paymentDigest([record], [oa], today);
  assert.equal(result.review.length, 1);
  assert.deepEqual(result.messages, []);
});

test('批量群提醒逐笔分段，供应商和对应 OA 号同段出现且不遗漏、不重复', () => {
  const records = Array.from({ length: 90 }, (_, i) => payment(i + 1, { supplier: '合成供应商' + (i + 1) + '有限公司' }));
  const result = paymentDigest(records, [], today);
  assert.ok(result.messages.length > 1);
  assert.ok(result.messages.every(msg => Buffer.byteLength(msg.content) <= 4096));
  const text = result.messages.map(m => m.content).join('\n');
  for (const record of records) {
    assert.equal(text.split(record.flowCode).length, 2);
    assert.ok(result.messages.some(msg => msg.content.includes(record.supplier) && msg.content.includes(record.flowCode)));
  }
});

test('原应付时间仅有月份或无效、付款进度未明确时单列核对，空白和纯预估跳过', () => {
  const records = [
    payment(1, { dueDate: '2026-12' }),
    payment(2, { dueDate: null, raw: { 应付时间: '12月底' } }),
    payment(3, { dueDate: null, raw: { 应付时间: '/' } }),
    payment(4, { category: 'normal_unreconciled', raw: { 预估时间: today } }),
    payment(5, {}, [{ ...plan('2026-12', 100), paymentEvidence: [{status: '核查中'}], paymentBasis: '进度状态为核查中' }]),
  ];
  const result = paymentDigest(records, [], today);
  assert.deepEqual(result.messages, []);
  assert.deepEqual(result.review.map(r => r.sourceRow), [1, 2, 5]);
  assert.match(result.review[0].reason, /原应付时间/);
  assert.match(result.review[2].reason, /核查中/);
});

test('仅精确匹配跟单员，重复负责人只通知一次，不能通过表格内容插入收件人', () => {
  const members = [{ name: '跟单甲', userId: 'staff1' }, { name: '跟单乙', userId: 'staff2' }, { name: '跟单丙', userId: 'staff3' }];
  const records = [
    payment(1), payment(2, { owner: ' 跟单甲 ' }), payment(3, { owner: '跟单乙' }),
    payment(4, { owner: '跟单甲乙', supplier: '供应商 @all', currentNode: '@staff3' }),
    payment(5, { owner: '@staff3' }), payment(6, { owner: '' }),
    payment(7, { owner: '跟单丙', dueDate: '2026-12' }),
    payment(8, { owner: '跟单丙' }, [plan('2026-12', 1, 1)]),
  ];
  const { messages, rows, review } = paymentDigest(records, [], today, members);
  assert.equal(messages.length, 1);
  assert.deepEqual(messages[0].atUserIds, ['staff1', 'staff2']);
  assert.deepEqual(rows.map(r => r.mention), [true, true, true, false, false, false]);
  assert.equal(review.length, 1);
  assert.equal(review[0].mention, undefined);
  assert.match(messages[0].content, /供应商2 · @staff1 /);
  assert.match(messages[0].content, /供应商3 · @staff2 /);
  assert.match(messages[0].content, /跟单甲乙/);
  assert.doesNotMatch(messages[0].content, /@all|@staff3/);
  assert.ok(!JSON.stringify({ rows, review }).includes('staff1'));
  const ambiguous = paymentDigest(records, [], today, [...members, { name: '跟单甲', userId: 'another' }]);
  assert.deepEqual(ambiguous.messages[0].atUserIds, []);
});

test('分段消息不重复通知同一人，新收件人只在所属段被提醒', () => {
  const members = [{ name: '跟单甲', userId: 'A'.repeat(128) }, { name: '跟单乙', userId: 'userB' }];
  const records = Array.from({ length: 70 }, (_, i) => payment(i + 1));
  records.push(payment(71, { owner: '跟单乙' }));
  const { messages, rows } = paymentDigest(records, [], today, members);
  assert.ok(messages.length > 2);
  assert.deepEqual(messages.flatMap(m => m.atUserIds), [members[0].userId, 'userB']);
  assert.ok(messages.every(m => Buffer.byteLength(m.content) < 4096));
  assert.ok(messages.slice(1).every(m => !m.content.includes('@A')));
  assert.match(messages.at(-1).content, /供应商71 · @userB /);
  assert.equal(rows.at(-2).mentionedEarlier, true);
  assert.equal(rows.at(-1).mention, true);
});
