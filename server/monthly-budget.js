import { BUDGET_SLOT } from '../shared/constants.js';
import { createHash } from 'node:crypto';

const norm = value => String(value ?? '').normalize('NFKC').replace(/\s+/g, '');
const flow = value => { const code = norm(value).toUpperCase(); return /^[A-Z0-9_-]{6,}$/.test(code) && /\d{5}/.test(code) ? code : ''; };
const forecasts = new Set(['shipment', 'after_sales', 'unregistered']);
const missingPayer = value => ['', '待核对', '待确认'].includes(norm(value));
const equal = (a, b, fields) => fields.every(key => norm(a[key]) === norm(b[key]));
const location = r => `${r.filename || ''} ${r.sourceSheet} 第${r.sourceRow}行`.trim();
const fingerprint = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const budgetFingerprint = r => fingerprint([r.versionId, r.key, r.supplier, r.payer, r.flowCode, r.summary, r.plans, r.budgetOptions]);
function planEntries(records) {
  return records.flatMap(record => record.plans.map((plan, index) => ({ record, plan,
    id: fingerprint([record.versionId, record.key, index, record.supplier, record.payer, record.flowCode, record.summary, plan.month, plan.amountCents]) })));
}
const describe = e => ({ targetId: e.id, key: e.record.key, supplier: e.record.supplier, payer: e.record.payer, summary: e.record.summary,
  flowCode: e.record.flowCode, month: e.plan.month, amountCents: e.plan.amountCents, location: location(e.record) });
export const budgetTargets = records => planEntries(records).map(describe);

export function validateBudgetOptions(options = {}, records) {
  if (!options || typeof options !== 'object' || Array.isArray(options) || Object.keys(options).some(k => !['payerCorrections', 'forecastCoverage'].includes(k))) throw Object.assign(new Error('预算合并选项无效'), { status: 400 });
  const keys = new Set(records.map(r => r.key));
  return Object.fromEntries(['payerCorrections', 'forecastCoverage'].map(field => {
    const values = options[field] ?? [];
    if (!Array.isArray(values) || values.length > records.length || values.some(key => typeof key !== 'string' || !keys.has(key))) throw Object.assign(new Error('预算合并选择与文件记录不符，请重新预览。'), { status: 400 });
    return [field, [...new Set(values)]];
  }));
}

// Only the combined view changes. Stored source rows and original files remain intact.
export function mergeMonthlyBudgets(sourceRecords, budgets) {
  const records = structuredClone(sourceRecords), issues = [], rows = [];
  const entries = planEntries(records);
  const bySupplier = new Map(), byFlow = new Map();
  for (const entry of entries) {
    for (const [map, key] of [[bySupplier, norm(entry.record.supplier)], [byFlow, flow(entry.record.flowCode)]]) {
      if (!key) continue;
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(entry);
    }
  }
  const candidates = budgets.map(budget => {
    const month = budget.plans[0].month, amount = budget.plans[0].amountCents, code = flow(budget.flowCode);
    const pool = (code ? byFlow.get(code) : bySupplier.get(norm(budget.supplier))) || [];
    const samePlan = entry => entry.plan.month === month && entry.plan.amountCents === amount;
    const sameIdentity = entry => equal(entry.record, budget, code ? ['supplier', 'payer'] : ['supplier', 'payer', 'summary']);
    const exact = pool.filter(entry => samePlan(entry) && sameIdentity(entry));
    const payerCandidates = pool.filter(entry => samePlan(entry) && missingPayer(entry.record.payer) && !missingPayer(budget.payer) && equal(entry.record, budget, ['supplier']));
    const usePayer = budget.budgetOptions?.payerCorrections?.includes(budget.budgetRowKey || budget.key);
    const decision = budget.manualDecision;
    const staleBudget = decision && decision.budgetFingerprint !== budgetFingerprint(budget);
    const manualTarget = decision?.mode === 'merge' ? entries.find(e => e.id === decision.targetId) : null;
    const decisionStale = Boolean(staleBudget || (decision?.mode === 'merge' && !manualTarget));
    const selected = decision ? decision.mode === 'merge' && !decisionStale ? [manualTarget] : [] : exact.length ? exact : usePayer ? payerCandidates : [];
    const supplierPool = bySupplier.get(norm(budget.supplier)) || [];
    const related = [...new Set([...pool.filter(entry => code || (equal(entry.record, budget, ['supplier', 'summary']) && norm(budget.summary)) || samePlan(entry)),
      ...supplierPool.filter(entry => samePlan(entry) && equal(entry.record, budget, ['payer']))])];
    return { budget, month, selected, payerCandidates, related, usePayer, decision, decisionStale };
  });
  const claims = new Map(), manualClaims = new Map();
  for (const c of candidates) for (const entry of c.selected) {
    claims.set(entry.id, (claims.get(entry.id) || 0) + 1);
    if (c.decision?.mode === 'merge') manualClaims.set(entry.id, (manualClaims.get(entry.id) || 0) + 1);
  }
  const coveredMonths = new Set();
  const newIdentities = new Map();
  for (const c of candidates) {
    const b = c.budget;
    const key = JSON.stringify([flow(b.flowCode), norm(b.supplier), norm(b.payer), c.month, b.amountCents, norm(b.summary)]);
    if (c.decision?.mode !== 'separate' || c.decisionStale) newIdentities.set(key, (newIdentities.get(key) || 0) + 1);
    c.identity = key;
  }
  for (const c of candidates) {
    const { budget: b, month, selected, related, payerCandidates, usePayer, decision, decisionStale } = c;
    const matched = selected.length === 1 && (decision?.mode === 'merge' ? manualClaims.get(selected[0].id) === 1 : claims.get(selected[0].id) === 1 && !manualClaims.has(selected[0].id));
    const duplicated = newIdentities.get(c.identity) > 1;
    const status = decisionStale ? 'review' : decision?.mode === 'separate' ? 'added' : decision?.mode === 'merge' ? matched ? 'matched' : 'review'
      : matched && !duplicated ? 'matched' : !selected.length && !related.length && !duplicated ? 'added' : 'review';
    const coversForecast = b.budgetOptions?.forecastCoverage?.includes(b.budgetRowKey || b.key) ?? false;
    const message = decisionStale ? '原确认对应的预算或付款来源已更新，请重新确认；此笔预算暂不额外计入。'
      : decision?.mode === 'merge' && !matched ? '该来源已被另一笔预算人工确认合并，请重新选择；暂不额外计入。'
      : decision?.mode === 'merge' ? '已人工确认同一笔，沿用所选来源的月份、金额和付款依据，预算不再单独计入。'
      : decision?.mode === 'separate' ? '已人工确认不合并，预算单独计入；现有付款记录保留。'
      : status === 'matched' ? usePayer && !equal(selected[0].record, b, ['payer']) ? '同一笔，采用已确认的预算付款主体；金额只计一次。' : '同一笔，沿用现有付款记录及支付依据，金额只计一次。'
      : status === 'added' ? coversForecast ? '补入综合预算，覆盖本月三类预估，不重复相加。' : '未找到对应记录，补入月度付款台账。'
        : duplicated ? '预算内存在相同记录，暂不新增，请核对是否重复。' : '存在同笔候选，但月份、金额、主体或摘要不一致，或不能唯一对应；暂不重复计入。';
    const resultRow = { ...b, month, status, message, coversForecast, decisionStale, canCorrectPayer: !duplicated && payerCandidates.length === 1 && !selected.length,
      matches: (status === 'matched' ? selected : related).map(describe) };
    rows.push(resultRow);
    if (status === 'review') {
      issues.push({ code: 'BUDGET_MATCH_REVIEW', severity: 'warning', slotId: BUDGET_SLOT.id, payer: b.payer, sourceSheet: b.sourceSheet, sourceRow: b.sourceRow,
        filename: b.filename, message: `${b.supplier}，${month}，${b.amountCents / 100}元：${message}`, relatedRecordKeys: [...new Set(related.map(e => e.record.key))] });
      continue;
    }
    if (coversForecast) coveredMonths.add(month);
    if (status === 'matched') {
      const target = selected[0].record;
      if (usePayer && payerCandidates.some(e => e.id === selected[0].id) && missingPayer(target.payer)) { target.originalPayer = target.payer; target.payer = b.payer; }
      target.notes = [target.notes, `月度预算已合并：${location(b)}；${month}；${b.amountCents / 100}元；预算付款主体：${b.payer}；计划付款时间：${b.budgetPlannedDate || '未填写'}。`].filter(Boolean).join('\n');
    } else {
      const combinedRecord = { ...structuredClone(b), notes: [b.notes, `月度预算补充；原分类：${b.budgetCategory}；计划付款时间：${b.budgetPlannedDate || '未填写'}（不作为已付依据）。`, coversForecast ? '本月三类预估已包含在此综合预算中。' : ''].filter(Boolean).join('\n') };
      records.push(combinedRecord);
      issues.push(...(b.budgetIssues || []));
    }
  }
  // Coverage retains the original budget amount; included forecasts are traceable but not counted again.
  const suppressed = [];
  for (const record of records) if (forecasts.has(record.category)) {
    record.plans = record.plans.filter(plan => {
      if (!coveredMonths.has(plan.month)) return true;
      suppressed.push({ supplier: record.supplier, month: plan.month, amountCents: plan.amountCents, location: location(record), message: '已包含在本月综合预算中，不重复相加。' });
      return false;
    });
  }
  return { records: records.filter(r => r.plans.length), issues, rows, suppressed };
}
