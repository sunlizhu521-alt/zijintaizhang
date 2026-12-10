const paymentReview = plan => plan.paidCents == null || plan.unpaidCents == null;
const applicationReview = plan => !paymentReview(plan) &&
  (plan.appliedUnpaidCents == null || plan.unappliedUnpaidCents == null);

export const paymentReviewAmount = plan => paymentReview(plan) ? plan.amountCents : 0;
export const applicationReviewAmount = plan => applicationReview(plan) ? plan.unpaidCents : 0;

function matchesMeasure(plan, measure) {
  if (measure === 'totalCents') return true;
  if (measure === 'paymentReviewCents') return paymentReview(plan);
  if (measure === 'applicationReviewCents') return applicationReview(plan);
  if (plan[measure] == null) return false;
  if (measure === 'unappliedUnpaidCents' && plan.applicationState === 'applied') return false;
  return plan.amountCents === 0 || plan[measure] !== 0;
}

export function detailRecords(records, selection) {
  if (!selection) return [];
  const supplierSearch = (selection.supplierSearch || '').normalize('NFKC').trim().toLowerCase();
  return records.filter(record => selection.categories.includes(record.category) &&
    (record.supplier || '').normalize('NFKC').toLowerCase().includes(supplierSearch)).flatMap(record => {
    const plans = (record.selectedPlans || record.plans || []).filter(plan =>
      (selection.month === 'period' ? Boolean(plan.month) : (plan.month || 'pending') === selection.month) &&
      matchesMeasure(plan, selection.measure));
    return plans.length ? [{ ...record, selectedPlans: plans, selectedPlanCents: plans.reduce((sum, plan) => sum + plan.amountCents, 0) }] : [];
  });
}
