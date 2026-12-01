const normalize = value => String(value ?? '').normalize('NFKC').replace(/\s+/g, '').trim();
const flowKey = value => {
  const key = normalize(value).toUpperCase();
  return /^[A-Z0-9_-]{6,}$/.test(key) && /\d{5}/.test(key) ? key : '';
};

// Older parse caches retain comment-based warnings for this category; current progress now owns payment status.
export function filterProgressOverriddenIssues(issues, records) {
  const overridden = new Set(records.filter(record => record.category === 'negotiated_normal').map(record => record.key));
  return issues.filter(issue => !(overridden.has(issue.recordKey) &&
    (issue.code === 'PAYMENT_STATUS_UNCERTAIN' || (issue.code === 'RULE_PAID_MISMATCH' && /按批注识别/.test(issue.message || '')))));
}

export function resolveProgressPayments(records, progress, sourceVersion = null) {
  const byFlow = new Map();
  for (const row of progress?.rows ?? []) {
    const key = flowKey(row.flowCode);
    if (!key) continue;
    if (!byFlow.has(key)) byFlow.set(key, []);
    byFlow.get(key).push(row);
  }
  const issues = [];
  const resolved = records.map(record => {
    if (record.manualEstimate) return { ...record, plans: record.plans.map(plan => ({ ...plan, paidCents: 0,
      unpaidCents: plan.amountCents, paymentBasis: record.budgetUsage ? '人工综合预算剩余额度，尚未落实为实际付款，计未付。' : '手动预估，尚未落实为实际付款，计未付。',
      paymentEvidence: [], paymentDates: [], paymentProgressVersion: null })) };
    if (record.category === 'negotiated') return record;
    if (record.category === 'monthly_budget' && record.budgetUsage) {
      return { ...record, plans: record.plans.map(plan => ({ ...plan, paidCents: 0, unpaidCents: plan.amountCents,
        paymentBasis: '综合预算剩余额度，不是实际付款记录，计未付；付款状态保留在对应付款明细中。',
        paymentEvidence: [], paymentDates: [], paymentProgressVersion: null })) };
    }
    const warn = (code, message) => issues.push({ code, message, severity: 'warning', recordKey: record.key,
      slotId: record.slotId, sourceSheet: record.sourceSheet, sourceRow: record.sourceRow });
    const key = flowKey(record.flowCode);
    const candidates = byFlow.get(key) ?? [];
    let matches = candidates;
    let reason;
    if (!progress?.available) reason = '当前付款依据缺少可用的“付款进度整理”，计未付，请核对。';
    else if (!key) reason = '没有有效流程号，无法关联“付款进度整理”，计未付，请核对。';
    else if (!candidates.length) reason = `“付款进度整理”未匹配流程号 ${record.flowCode}，计未付，请核对。`;
    else if (candidates.length > 1) {
      const identityMatches = candidates.filter(row => ['supplier', 'payer'].every(field =>
        normalize(record[field]) === normalize(row[field])));
      const exactMatches = identityMatches.filter(row => row.amountCents === record.amountCents);
      // Amounts disambiguate repeated OA rows; they do not override an unambiguous OA payment status.
      matches = exactMatches.length ? exactMatches : identityMatches.length ? identityMatches : candidates;
      if (new Set(matches.map(row => normalize(row.status))).size > 1) {
        reason = '同流程号仍存在相互冲突的付款状态，无法确定付款依据，计未付，请核对。';
      }
    }
    const match = !reason && matches.length ? matches[0] : null;
    const paid = match && normalize(match.status) === '已付款';
    const status = match ? String(match.status ?? '').trim() : '';
    const basis = reason ?? (paid ? matches.length > 1 ? '“付款进度整理”同流程号对应记录均为“已付款”，计已付。' : '“付款进度整理”的“是否已付款”为“已付款”，计已付。'
      : `“付款进度整理”的“是否已付款”${status ? `为“${status}”` : '为空'}，计未付。`);
    if (reason || !paid) warn('PAYMENT_PROGRESS_REVIEW', basis);
    const evidence = (match ? matches : candidates).map(row => ({ ...row }));
    const plans = record.plans.map(plan => ({ ...plan, paidCents: paid ? plan.amountCents : 0,
      unpaidCents: paid ? 0 : plan.amountCents, paymentBasis: basis, paymentDates: [],
      paymentEvidence: evidence, paymentProgressVersion: sourceVersion ? { ...sourceVersion } : null }));
    if (['normal', 'normal_unreconciled', 'negotiated_normal'].includes(record.category) && Number.isSafeInteger(record.paidCents) && plans.every(plan => Number.isSafeInteger(plan.paidCents)) &&
      plans.reduce((sum, plan) => sum + BigInt(plan.paidCents), 0n) !== BigInt(record.paidCents)) {
      warn('RULE_PAID_MISMATCH', '按付款进度整理识别的已付合计与原台账已付不同；原台账金额保留供核对，未用于推算各月付款。');
    }
    return { ...record, plans };
  });
  return { records: resolved, issues };
}
