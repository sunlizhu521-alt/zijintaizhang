import { CATEGORIES, LEDGER_CATEGORIES, FUNDS_FILE_SLOTS } from '../shared/constants.js';

const forecasts = ['shipment', 'after_sales', 'unregistered'];
const normal = ['negotiated_normal', 'normal', 'normal_unreconciled', ...forecasts, 'monthly_budget'];
const leaf = (id, parentId, depth) => ({ id, label: CATEGORIES[id], parentId, depth, categories: [id] });
const rows = [
  { id: 'negotiated_group', label: '谈判付款', parentId: null, depth: 0, categories: ['negotiated'] },
  leaf('negotiated', 'negotiated_group', 1),
  { id: 'normal_group', label: '正常付款', parentId: null, depth: 0, categories: normal },
  leaf('negotiated_normal', 'normal_group', 1),
  { id: 'normal_ledger', label: '正常付款-资金台账表', parentId: 'normal_group', depth: 1, categories: ['normal', 'normal_unreconciled'] },
  { ...leaf('unregistered', 'normal_group', 1), label: '正常付款-已付货未对账预估' },
  { ...leaf('after_sales', 'normal_group', 1), label: '正常付款-配件发货预估' },
  { ...leaf('shipment', 'normal_group', 1), label: '正常付款-发货计划预估' },
  leaf('monthly_budget', 'normal_group', 1),
  { id: 'total', label: '总合计', parentId: null, depth: 0, categories: Object.keys(CATEGORIES) },
];
const emptyCell = () => ({ paidCents: 0, unpaidCents: 0, totalCents: 0, paymentReviewCents: 0, uncertainCount: 0 });

function add(a, b) {
  if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || !Number.isSafeInteger(a + b)) {
    throw Object.assign(new Error('月度付款金额超过可安全计算范围或不是整数分。'), { status: 422 });
  }
  return a + b;
}

export function paymentPlanTotals(plans) {
  const result = emptyCell();
  for (const plan of plans) {
    result.totalCents = add(result.totalCents, plan.amountCents);
    if (plan.paidCents == null || plan.unpaidCents == null) {
      result.paymentReviewCents = add(result.paymentReviewCents, plan.amountCents);
      result.uncertainCount++;
    } else {
      if (add(plan.paidCents, plan.unpaidCents) !== plan.amountCents) {
        throw Object.assign(new Error('月度已付加未付与计划金额不一致，请重新解析文件。'), { status: 422 });
      }
      result.paidCents = add(result.paidCents, plan.paidCents);
      result.unpaidCents = add(result.unpaidCents, plan.unpaidCents);
    }
  }
  return result;
}

export function paymentTableTotals(plans) {
  let appliedUnpaidCents = 0, unappliedUnpaidCents = 0, applicationReviewCents = 0, applicationReviewCount = 0;
  for (const plan of plans) {
    if (plan.appliedUnpaidCents != null) appliedUnpaidCents = add(appliedUnpaidCents, plan.appliedUnpaidCents);
    if (plan.unappliedUnpaidCents != null) unappliedUnpaidCents = add(unappliedUnpaidCents, plan.unappliedUnpaidCents);
    if (plan.paidCents != null && plan.unpaidCents != null &&
      (plan.appliedUnpaidCents == null || plan.unappliedUnpaidCents == null)) {
      applicationReviewCents = add(applicationReviewCents, plan.unpaidCents);
      applicationReviewCount++;
    }
  }
  return { ...paymentPlanTotals(plans), appliedUnpaidCents, unappliedUnpaidCents, applicationReviewCents, applicationReviewCount };
}

export function buildPaymentTable(records, months, slots) {
  const uploaded = new Set(slots.filter(slot => slot.currentVersionId).map(slot => slot.id));
  const manualCategories = new Set(records.filter(record => record.manualEstimate).map(record => record.category));
  const hasBudget = uploaded.has('monthly_budget') || manualCategories.has('monthly_budget');
  const slotNames = Object.fromEntries(FUNDS_FILE_SLOTS.map(slot => [slot.id, slot.label]));
  // 父级始终从原始分类求和，不累加已包含子级的中间合计。
  return { months, hasRecords: records.some(record => record.selectedPlans.some(plan => months.includes(plan.month || 'pending'))), rows: rows.filter(row => row.id !== 'monthly_budget' || hasBudget).map(row => {
    const sourceSlots = [...new Set(row.categories.map(category => LEDGER_CATEGORIES.includes(category) ? 'schedule' : category))].filter(slot => slot !== 'monthly_budget' || hasBudget);
    const plans = records.filter(record => row.categories.includes(record.category)).flatMap(record => record.selectedPlans);
    const monthly = Object.fromEntries(months.map(month => [month, []]));
    const dated = [];
    for (const plan of plans) {
      if (!Object.hasOwn(monthly, plan.month || 'pending')) continue;
      monthly[plan.month || 'pending'].push(plan);
      if (plan.month) dated.push(plan);
    }
    return { ...row, categories: row.categories.filter(category => category !== 'monthly_budget' || hasBudget), available: sourceSlots.some(slot => uploaded.has(slot)) || row.categories.some(category => manualCategories.has(category)),
      missingSources: sourceSlots.filter(slot => !uploaded.has(slot)).map(slot => slotNames[slot]),
      cells: Object.fromEntries(months.map(month => [month, paymentTableTotals(monthly[month])])),
      period: paymentTableTotals(dated) };
  }) };
}
