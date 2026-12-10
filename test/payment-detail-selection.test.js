import test from 'node:test';
import assert from 'node:assert/strict';
import { detailRecords, paymentReviewAmount, applicationReviewAmount } from '../shared/payment-detail-selection.js';

const plan = (month, amountCents, paidCents, appliedUnpaidCents = 0, unappliedUnpaidCents = amountCents - (paidCents ?? 0)) => ({
  month, amountCents, paidCents, unpaidCents: paidCents === null ? null : amountCents - paidCents,
  appliedUnpaidCents, unappliedUnpaidCents, applicationState: 'unapplied',
});
const row = (key, plans, supplier = '供应商甲', category = 'normal') => ({ key, supplier, category, selectedPlans: plans });
const selection = measure => ({ categories: ['normal'], month: '2026-12', measure });
const keys = rows => rows.map(record => record.key);

test('确认金额下钻排除未知字段，待核对入口分别返回具体计划且保留零和冲减', () => {
  const records = [
    row('known', [plan('2026-12', 100, 40)]),
    row('payment', [plan('2026-12', 200, null, null, null)]),
    row('application', [plan('2026-12', 300, 100, null, null)]),
    row('zero', [plan('2026-12', 0, 0)]),
    row('unknown-zero', [plan('2026-12', 0, null, null, null)]),
    row('unknown-refund', [plan('2026-12', -20, null, null, null)]),
  ];
  assert.deepEqual(keys(detailRecords(records, selection('paidCents'))), ['known', 'application', 'zero']);
  assert.deepEqual(keys(detailRecords(records, selection('unpaidCents'))), ['known', 'application', 'zero']);
  assert.deepEqual(keys(detailRecords(records, selection('unappliedUnpaidCents'))), ['known', 'zero']);
  assert.deepEqual(keys(detailRecords(records, selection('paymentReviewCents'))), ['payment', 'unknown-zero', 'unknown-refund']);
  assert.deepEqual(keys(detailRecords(records, selection('applicationReviewCents'))), ['application']);
  assert.deepEqual(keys(detailRecords(records, selection('totalCents'))), records.map(record => record.key));
  assert.equal(paymentReviewAmount(records[1].selectedPlans[0]), 200);
  assert.equal(paymentReviewAmount(records[5].selectedPlans[0]), -20);
  assert.equal(applicationReviewAmount(records[1].selectedPlans[0]), 0, '付款未知不重复计入申请待核对');
  assert.equal(applicationReviewAmount(records[2].selectedPlans[0]), 200);
  assert.equal(applicationReviewAmount(records[0].selectedPlans[0]), 0);
  assert.equal(records[1].selectedPlans[0].paidCents, null);
});

test('待核对明细遵循月份、类别、供应商搜索及时间待定范围', () => {
  const records = [
    row('months', [plan('2026-12', 100, null, null, null), plan('2027-01', 200, null, null, null), plan(null, 50, null, null, null)]),
    row('other-supplier', [plan('2026-12', 300, null, null, null)], '供应商乙'),
    row('other-category', [plan('2026-12', 400, null, null, null)], '供应商甲', 'negotiated'),
  ];
  const december = detailRecords(records, { ...selection('paymentReviewCents'), supplierSearch: '甲' });
  assert.deepEqual(keys(december), ['months']);
  assert.equal(december[0].selectedPlans.length, 1);
  assert.equal(december[0].selectedPlanCents, 100);
  const period = detailRecords(records, { ...selection('paymentReviewCents'), month: 'period', supplierSearch: '甲' });
  assert.deepEqual(period[0].selectedPlans.map(plan => plan.month), ['2026-12', '2027-01']);
  assert.equal(period[0].selectedPlanCents, 300);
  const pending = detailRecords(records, { ...selection('paymentReviewCents'), month: 'pending' });
  assert.deepEqual(keys(pending), ['months']);
  assert.equal(pending[0].selectedPlanCents, 50);
  assert.deepEqual(detailRecords(records, null), []);
});
