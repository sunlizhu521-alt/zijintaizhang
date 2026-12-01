import { createHash } from 'node:crypto';
import { CATEGORIES } from '../shared/constants.js';
import { mergeMonthlyBudgets } from './monthly-budget.js';
import { isLedgerPayerExcluded } from './dashboard.js';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fail = message => Object.assign(new Error(message), { status: 400 });
const normalized = value => String(value || '').normalize('NFKC').replace(/\s+/g, '');

export function initializeManualEstimates(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS manual_estimates (
    month TEXT NOT NULL, category TEXT NOT NULL, amount_cents INTEGER NOT NULL,
    notes TEXT NOT NULL, active INTEGER NOT NULL, source_fingerprint TEXT NOT NULL,
    revision INTEGER NOT NULL, updated_at TEXT NOT NULL, updated_by TEXT NOT NULL,
    calculation_mode TEXT NOT NULL DEFAULT 'allowance' CHECK(calculation_mode IN ('additional','allowance')),
    PRIMARY KEY(month,category)
  )`);
  if (!db.prepare('PRAGMA table_info(manual_estimates)').all().some(column => column.name === 'calculation_mode')) {
    db.exec("ALTER TABLE manual_estimates ADD COLUMN calculation_mode TEXT NOT NULL DEFAULT 'allowance' CHECK(calculation_mode IN ('additional','allowance'))");
  }
  db.exec("UPDATE manual_estimates SET calculation_mode='additional' WHERE category<>'monthly_budget' AND calculation_mode<>'additional'");
}

export const manualRevision = db => db.prepare('SELECT month,category,revision FROM manual_estimates ORDER BY month,category').all();
export const readManualEstimates = db => db.prepare('SELECT * FROM manual_estimates ORDER BY month DESC,category').all();

export function validateManualInput(input) {
  if (!input || Object.keys(input).some(key => !['month', 'category', 'amount', 'notes', 'revision', 'mode', 'calculationMode'].includes(key)) ||
    typeof input.month !== 'string' || !/^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(input.month) ||
    typeof input.category !== 'string' || !Object.hasOwn(CATEGORIES, input.category) || typeof input.revision !== 'string' ||
    !['save', 'reconfirm', 'revoke'].includes(input.mode) ||
    (input.calculationMode !== undefined && !['additional', 'allowance'].includes(input.calculationMode)) ||
    (input.notes !== undefined && (typeof input.notes !== 'string' || input.notes.length > 500))) {
    throw fail('请选择有效月份和分类，备注最多500字。');
  }
  let amountCents;
  if (input.mode === 'save' || input.amount !== undefined) {
    if (typeof input.amount !== 'string' || !/^\d{1,14}(?:\.\d{1,2})?$/.test(input.amount)) throw fail('金额须为非负数字，最多两位小数，单位为元。');
    const [whole, fraction = ''] = input.amount.split('.');
    const cents = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'));
    if (cents > BigInt(Number.MAX_SAFE_INTEGER)) throw fail('金额超过可安全计算范围。');
    amountCents = Number(cents);
  }
  return { ...input, amountCents, calculationMode: input.category === 'monthly_budget' ? input.calculationMode || 'allowance' : 'additional',
    ...(input.notes === undefined ? {} : { notes: input.notes.trim() }) };
}

function categoryOfBudget(row) {
  if (row.coversForecast) return 'monthly_budget';
  const label = normalized(row.budgetCategory);
  const exact = Object.entries(CATEGORIES).find(([, name]) => normalized(name) === label);
  if (exact) return exact[0];
  if (/未登记|已付货未对账|已发货未对账/.test(label)) return 'unregistered';
  if (/配件/.test(label)) return 'after_sales';
  if (/发货计划/.test(label)) return 'shipment';
  if (/正常付款.*谈判|谈判表.*正常/.test(label)) return 'negotiated_normal';
  if (/谈判付款/.test(label)) return 'negotiated';
  if (/未完成对账|预估付款/.test(label)) return 'normal_unreconciled';
  if (/正常付款|资金台账|正常对账/.test(label)) return 'normal';
  return 'monthly_budget';
}

export function manualSourceContext(source, budgets) {
  const reconciled = mergeMonthlyBudgets(source, budgets).rows;
  const byKey = new Map(source.map(record => [record.key, record]));
  const pools = reconciled.filter(row => row.coversForecast && !isLedgerPayerExcluded(row.payer));
  return {
    hasPool: month => pools.some(row => row.month === month),
    fingerprint(month, category) {
      const sources = source.filter(record => record.category === category && record.plans.some(plan => plan.month === month))
        .map(record => [record.versionId, record.key, record.category, record.supplier, record.payer, record.summary,
          record.plans.filter(plan => plan.month === month)]);
      const budgetRows = reconciled.filter(row => row.month === month && (categoryOfBudget(row) === category ||
        row.matches.some(match => byKey.get(match.key)?.category === category)))
        .map(row => [row.versionId, row.key, row.amountCents, row.budgetCategory, row.budgetOptions]);
      return hash([sources, budgetRows]);
    },
  };
}

export function materializeManualEstimates(stored, context) {
  const records = [], budgets = [], issues = [];
  const rows = stored.map(item => {
    const calculationMode = item.category === 'monthly_budget' ? item.calculation_mode || 'allowance' : 'additional';
    const conflict = calculationMode === 'allowance' && context.hasPool(item.month);
    const stale = Boolean(item.active && (conflict || item.source_fingerprint !== context.fingerprint(item.month, item.category)));
    const status = !item.active ? 'revoked' : stale ? 'stale' : 'active';
    const reason = !item.active ? '已撤销，未计入汇总。' : conflict ? '该月已有文件综合预算额度，人工额度暂停计入，不能重复设置。' :
      stale ? '同月同类底表或预算已更新，人工预估暂停计入，请核对后重新确认。' : '';
    const row = { month: item.month, category: item.category, amountCents: item.amount_cents, notes: item.notes, calculationMode,
      active: Boolean(item.active), status, updatedAt: item.updated_at, updatedBy: item.updated_by, reason };
    const key = `manual:${item.month}:${item.category}`;
    if (stale) issues.push({ code: 'MANUAL_ESTIMATE_STALE', severity: 'warning', slotId: 'manual_estimate',
      sourceSheet: '手动预估', sourceRow: null, month: item.month,
      message: `${item.month} ${CATEGORIES[item.category]} ${item.amount_cents / 100}元：${reason}` });
    if (status !== 'active') return row;
    const record = { key, slotId: 'manual_estimate', filename: '', sourceSheet: '手动预估', sourceRow: null,
      category: item.category, supplier: '', payer: '', owner: '', summary: item.notes || '手动预估', flowCode: '',
      amountCents: item.amount_cents, paidCents: 0, remainingCents: item.amount_cents,
      applicationStatus: '未提交', currentNode: '', notes: item.notes, raw: { 来源: '手动预估', 预估月份: item.month,
        分类: CATEGORIES[item.category], 预估金额: item.amount_cents / 100, 录入人: item.updated_by,
        录入日期: new Date(item.updated_at).toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' }), 人工备注: item.notes,
        计算方式: calculationMode === 'allowance' ? '预算总额度' : '额外新增' },
      comments: {}, manualEstimate: true, manualUpdatedAt: item.updated_at, manualUpdatedBy: item.updated_by, manualNotes: item.notes,
      manualCalculationMode: calculationMode,
      plans: [{ month: item.month, amountCents: item.amount_cents, paidCents: 0, unpaidCents: item.amount_cents,
        paymentDates: [], paymentEvidence: [], paymentBasis: '手动预估，尚未落实为实际付款，计未付。' }] };
    if (calculationMode === 'allowance') budgets.push({ ...record, budgetCategory: CATEGORIES.monthly_budget,
      budgetPlannedDate: null, budgetOptions: { forecastCoverage: [key] }, budgetIssues: [] });
    else records.push(record);
    return row;
  });
  return { rows, records, budgets, issues };
}
