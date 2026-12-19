import test from 'node:test';
import assert from 'node:assert/strict';
import { buildDashboard } from '../server/dashboard.js';
import { beijingDate } from '../server/payment-dates.js';
import { appFixture, syntheticSchedule } from './helpers.js';

const plan = (month, amountCents, paidCents = 0) => ({
  month, amountCents, paidCents, unpaidCents: paidCents == null ? null : amountCents - paidCents,
});
function record(key, extra = {}, plans = [plan('2026-12', 100)]) {
  return { key, slotId: 'schedule', category: 'normal', dueDate: '2026-12-14', supplier: key, payer: '甲方',
    amountCents: plans.reduce((sum, item) => sum + item.amountCents, 0), plans, ...extra };
}
const overdue = (records, filters = {}, issues = []) =>
  buildDashboard(records, issues, [], { overdue: '1', ...filters }, undefined, '2026-12-19');

test('北京日期严格过原应付日才列出，排除无有效日期、已付、非正未付、付款金额待核及不支付', () => {
  assert.equal(beijingDate(new Date('2026-12-18T15:59:59Z')), '2026-12-18');
  assert.equal(beijingDate(new Date('2026-12-18T16:00:00Z')), '2026-12-19');
  const records = [
    record('昨天', { dueDate: '2026-12-18' }), record('当天', { dueDate: '2026-12-19' }),
    record('明天', { dueDate: '2026-12-20' }), record('仅月份', { dueDate: '2026-12' }),
    record('空', { dueDate: null }), record('非法', { dueDate: '2026-11-31' }),
    record('全付', {}, [plan('2026-12', 100, 100)]), record('零', {}, [plan('2026-12', 0)]),
    record('冲减', {}, [plan('2026-12', -100)]), record('付款待核', {}, [plan('2026-12', 100, null)]),
    record('取消', { flowCode: '此笔不支付' }), record('主体剔除', { payer: '瑞朗德' }),
  ];
  const data = overdue(records);
  assert.deepEqual(data.records.map(r => [r.key, r.overdueDays]), [['昨天', 1]]);
  assert.equal(data.summary.remainingCents, 100);
  assert.equal(data.summary.uncertainCount, 0);
  assert.equal(buildDashboard(records).summary.uncertainCount, 1);
});

test('预估时间不代替应付日，未完成对账取原应付列并支持 Excel 两种日期系统', () => {
  const estimate = { category: 'normal_unreconciled', dueDate: '2026-12-01' };
  const records = [
    record('仅预估', estimate), record('未来到期', { ...estimate, raw: { 应付时间: '2026年12月25日' } }),
    record('双日期', { ...estimate, raw: { '应付 时间': 46370 } }),
    record('旧日期系统', { ...estimate, raw: { 应付时间: 44908 }, date1904: true }),
    record('发货预估', { slotId: 'shipment', category: 'shipment' }),
    record('月度预算', { slotId: 'monthly_budget', category: 'monthly_budget' }),
    record('手填预估', { manualEstimate: true }),
  ];
  assert.deepEqual(overdue(records).records.map(r => [r.key, r.originalDueDate, r.overdueDays]),
    [['双日期', '2026-12-14', 5], ['旧日期系统', '2026-12-14', 5]]);
});

test('分期按计划筛选，仅汇总当期有未付余额的分期，核对供应商与事项同步收窄', () => {
  const records = [
    record('分期', { category: 'negotiated', supplier: '甲' }, [
      plan('2026-10', 500), plan('2026-11', 100, 100), plan('2026-12', 400, 125), plan('2027-01', 200),
    ]),
    record('其他供应商', { category: 'negotiated_normal', supplier: '乙' }),
    record('待定', { category: 'negotiated', supplier: '甲' }, [plan(null, 50)]),
  ];
  const issues = records.map(r => ({ code: 'BALANCE_MISMATCH', recordKey: r.key, message: '核对余额' }));
  const data = overdue(records, { from: '2026-11', to: '2027-01', supplier: '甲' }, issues);
  assert.deepEqual(data.records.map(r => r.key), ['分期']);
  assert.deepEqual(data.records[0].selectedPlans.map(p => p.month), ['2026-12']);
  assert.deepEqual([data.summary.planCents, data.summary.paidCents, data.summary.remainingCents], [400, 125, 275]);
  assert.deepEqual(data.monthlyTrend.map(m => [m.month, m.unpaidCents]), [['2026-12', 275]]);
  assert.equal(data.paymentTable.rows.find(r => r.id === 'total').period.unpaidCents, 275);
  assert.equal(data.topSuppliers[0].unpaidCents, 275);
  assert.deepEqual(data.reviewSuppliers[0].records.map(r => r.key), ['分期']);
  assert.deepEqual(data.reviewIssues.map(i => i.recordKey), ['分期']);
  assert.equal(data.summary.pendingPlanCents, 50);
  assert.deepEqual(overdue(records, { month: '2027-01' }).records, []);
  assert.deepEqual(overdue(records, { category: 'negotiated_normal' }).records.map(r => r.key), ['其他供应商']);
  assert.equal(records[0].plans.length, 4);
});

test('申请金额待核仍属未付，不重复计入余额', () => {
  const data = overdue([record('部分申请', { applicationStatus: '部分提交' })]);
  assert.equal(data.summary.applicationReviewCents, 100);
  assert.equal(data.summary.remainingCents, 100);
  assert.equal(data.reviewIssues[0].code, 'APPLICATION_PARTIAL_REVIEW');
});

test('看板接口接受到期筛选，按付款进度排除已付，并拒绝重复及不合法参数', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-05T16:00:00Z') });
  const app = await appFixture(t), session = await app.login();
  await app.upload('schedule', await syntheticSchedule(), session);
  const query = suffix => app.request('/dashboard?category=normal' + suffix, { session });
  const full = await query('');
  assert.equal(full.data.records.length, 2);
  const { status, data } = await query('&overdue=1');
  assert.equal(status, 200);
  assert.equal(data.summary.asOfDate, '2026-12-06');
  assert.equal(data.summary.overdueOnly, true);
  assert.deepEqual(data.records.map(r => [r.supplier, r.originalDueDate, r.overdueDays]), [['合成供应商丙', '2026-12-05', 1]]);
  assert.equal(data.summary.remainingCents, 30000);
  assert.equal((await query('&overdue=1&month=2026-11')).data.records.length, 0);
  for (const suffix of ['&overdue=bad', '&overdue=1&overdue=1']) assert.equal((await query(suffix)).status, 400);
});
