import { BUDGET_SLOT } from '../shared/constants.js';
import { createHash } from 'node:crypto';
import { isLedgerPayerExcluded } from './dashboard.js';

const norm = value => String(value ?? '').normalize('NFKC').replace(/\s+/g, '');
const flow = value => { const code = norm(value).toUpperCase(); return /^[A-Z0-9_-]{6,}$/.test(code) && /\d{5}/.test(code) ? code : ''; };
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
  const listed = new Set(), uncertain = new Set();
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
      : decision?.mode === 'separate' ? coversForecast ? '已确认作为本月预算外付款总额度；现有付款记录保留。' : '已人工确认不合并，预算单独计入；现有付款记录保留。'
      : status === 'matched' ? usePayer && !equal(selected[0].record, b, ['payer']) ? '同一笔，采用已确认的预算付款主体；金额只计一次。' : '同一笔，沿用现有付款记录及支付依据，金额只计一次。'
      : status === 'added' ? coversForecast ? '保留综合预算原额；本月预算表外付款占用额度，剩余额度计入付款汇总。' : '未找到对应记录，补入月度付款台账。'
        : duplicated ? '预算内存在相同记录，暂不新增，请核对是否重复。' : '存在同笔候选，但月份、金额、主体或摘要不一致，或不能唯一对应；暂不重复计入。';
    const resultRow = { ...b, month, status, message, coversForecast, decisionStale, canCorrectPayer: !duplicated && payerCandidates.length === 1 && !selected.length,
      matches: (status === 'matched' ? selected : related).map(describe) };
    rows.push(resultRow);
    if (status === 'review') {
      if (!coversForecast) related.forEach(entry => uncertain.add(entry.id));
      issues.push({ code: 'BUDGET_MATCH_REVIEW', severity: 'warning', slotId: BUDGET_SLOT.id, payer: b.payer, sourceSheet: b.sourceSheet, sourceRow: b.sourceRow,
        filename: b.filename, message: `${b.supplier}，${month}，${b.amountCents / 100}元：${message}`, relatedRecordKeys: [...new Set(related.map(e => e.record.key))] });
      continue;
    }
    if (status === 'matched') {
      if (!coversForecast) {
        selected.forEach(entry => listed.add(entry.id));
        // Choosing one source does not establish that another identical candidate is a new payment.
        related.filter(entry => !selected.includes(entry) && entry.plan.month === month &&
          entry.plan.amountCents === b.plans[0].amountCents && equal(entry.record, b, ['supplier', 'payer']))
          .forEach(entry => uncertain.add(entry.id));
      }
      const target = selected[0].record;
      if (usePayer && payerCandidates.some(e => e.id === selected[0].id) && missingPayer(target.payer)) { target.originalPayer = target.payer; target.payer = b.payer; }
      target.notes = [target.notes, `月度预算已合并：${location(b)}；${month}；${b.amountCents / 100}元；预算付款主体：${b.payer}；计划付款时间：${b.budgetPlannedDate || '未填写'}。`].filter(Boolean).join('\n');
    } else {
      const combinedRecord = { ...structuredClone(b), notes: [b.notes, `月度预算补充；原分类：${b.budgetCategory}；计划付款时间：${b.budgetPlannedDate || '未填写'}（不作为已付依据）。`].filter(Boolean).join('\n') };
      records.push(combinedRecord);
      issues.push(...(b.budgetIssues || []));
    }
  }
  // The immutable budget stays at its original amount; only its unallocated balance joins payment totals.
  const pools = rows.filter(row => row.coversForecast);
  for (const pool of pools) {
    const eligiblePools = pools.filter(row => row.month === pool.month && row.status !== 'review' && !isLedgerPayerExcluded(row.payer));
    const blocked = pool.status !== 'added' ? '综合预算尚未确认为单独额度，请先确认合并结果。'
      : eligiblePools.length > 1 ? '同月有多个综合预算额度，无法确定占用哪一笔，请核对。'
      : !Number.isSafeInteger(pool.amountCents) || pool.amountCents < 0 ? '综合预算总额不是有效的非负金额，请核对。' : '';
    const details = entries.filter(entry => entry.plan.month === pool.month).map(entry => {
      const item = { ...describe(entry), category: entry.record.category };
      const classified = (status, reason) => ({ ...item, status, reason });
      if (isLedgerPayerExcluded(entry.record.payer) || isLedgerPayerExcluded(pool.payer)) return classified('excluded', '瑞朗德不计入资金付款台账，不占用额度。');
      if (listed.has(entry.id)) return classified('listed', '月度预算已列明并确认对应，仅计一次，不占用综合预算。');
      if (blocked) return classified('review', blocked);
      if (uncertain.has(entry.id)) return classified('review', '与月度预算疑似同笔，请先确认是否合并；暂不占用额度。');
      if (!Number.isSafeInteger(entry.plan.amountCents) || entry.plan.amountCents < 0) return classified('review', '金额未知、无效或为负数，核对后再占用额度。');
      return classified('occupied', '本月付款未在月度预算明细中列明，按计划总金额占用额度（含已付）。');
    });
    for (const item of details) item.canDeduct = !blocked && item.status === 'review' &&
      Number.isSafeInteger(item.amountCents) && item.amountCents >= 0;
    // Manual choices bind to the exact budget and source version; replacement never silently reuses them.
    for (const decision of pool.usageDecisions || []) {
      let item = details.find(detail => detail.targetId === decision.targetId);
      const valid = decision.budgetFingerprint === budgetFingerprint(pool) && !blocked && item &&
        (item.canDeduct || item.status === 'occupied');
      if (!item) {
        item = { ...decision.target, targetId: decision.targetId, status: 'review',
          reason: '原付款来源已变化，旧手动扣除不再生效，请撤销后重新选择。' };
        details.push(item);
      }
      item.manualDeduction = decision;
      item.canDeduct = false;
      item.deductionStale = !valid;
      if (valid) {
        item.status = 'occupied';
        item.reason = `人工确认从综合预算扣除：${decision.reason}`;
      } else {
        item.reason += ' 原手动扣除已失效，未额外扣除额度。';
      }
    }
    const occupiedCents = details.filter(item => item.status === 'occupied').reduce((sum, item) => {
      if (!Number.isSafeInteger(sum + item.amountCents)) throw Object.assign(new Error('预算占用金额超过可安全计算范围。'), { status: 422 });
      return sum + item.amountCents;
    }, 0);
    const validBudget = Number.isSafeInteger(pool.amountCents) && pool.amountCents >= 0;
    const remainingCents = validBudget ? Math.max(0, pool.amountCents - occupiedCents) : null;
    const overrunCents = validBudget ? Math.max(0, occupiedCents - pool.amountCents) : null;
    const manualCents = details.filter(item => item.manualDeduction && !item.deductionStale).reduce((sum, item) => sum + item.amountCents, 0);
    const reviewCount = details.filter(item => item.status === 'review' || item.deductionStale).length + (blocked ? 1 : 0);
    pool.budgetUsage = { budgetCents: pool.amountCents, occupiedCents, manualCents, remainingCents, overrunCents, reviewCount, details };
    if (blocked || reviewCount) issues.push({ code: 'BUDGET_USAGE_REVIEW', severity: 'warning', slotId: BUDGET_SLOT.id,
      payer: pool.payer, sourceSheet: pool.sourceSheet, sourceRow: pool.sourceRow, filename: pool.filename,
      recordKey: pool.key, relatedRecordKeys: [...new Set(details.filter(item => item.status === 'review' || item.deductionStale).map(item => item.key))],
      message: blocked || `${pool.month} 有 ${reviewCount} 笔付款是否占用综合预算待核对；暂未扣除，剩余额度需确认。` });
    if (blocked || isLedgerPayerExcluded(pool.payer)) continue;
    const combined = records.find(record => record.key === pool.key);
    const explanation = `综合预算原额：${pool.amountCents / 100}元；预算外已占用：${occupiedCents / 100}元（其中手动扣除：${manualCents / 100}元）；剩余额度：${remainingCents / 100}元；超预算：${overrunCents / 100}元。付款明细保留，仅剩余额度补入汇总。${reviewCount ? '待核对金额暂未占用，剩余额度需确认。' : ''}`;
    combined.budgetUsage = pool.budgetUsage;
    combined.notes = [combined.notes, explanation].filter(Boolean).join('\n');
    combined.plans = combined.plans.map(plan => ({ ...plan, amountCents: remainingCents, paidCents: 0, unpaidCents: remainingCents, paymentBasis: explanation }));
    pool.message = [pool.message, explanation].join('\n');
  }
  return { records: records.filter(r => r.plans.length), issues, rows, suppressed: [] };
}
