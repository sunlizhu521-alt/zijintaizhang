import test from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { parseWorkbook } from '../server/parser.js';
import { mergeMonthlyBudgets, validateBudgetOptions, budgetFingerprint, budgetTargets } from '../server/monthly-budget.js';
import { activeData, budgetMonthVersions } from '../server/storage.js';
import { buildDashboard } from '../server/dashboard.js';
import { refreshParsedVersions } from '../server/refresh-parsed.js';
import { resolveProgressPayments } from '../server/payment-progress.js';
import { appFixture, syntheticSchedule, syntheticForecast } from './helpers.js';

const headers = ['预估付款月份', '分类', '跟单员', '供应商名称', '付款主体', '对公付款0A流程号', '摘要', '申请付款金额', '付款时间', '备注'];
async function workbook(rows, second = []) {
  const book = new ExcelJS.Workbook();
  for (const [name, values] of [['预算明细', rows], ['第二付款主体', second]]) if (values.length) {
    const sheet = book.addWorksheet(name); sheet.addRow(headers); values.forEach(r => sheet.addRow(r));
  }
  return Buffer.from(await book.xlsx.writeBuffer());
}
const budgetRow = (supplier, amount, month = '2026-12-01', flow = '', summary = '预算') => [month, '正常付款-预估付款', '合成跟单员', supplier, '合成主体', flow, summary, amount, '2026-12-20', '原备注'];
function row(key, changes = {}) {
  const r = { key, supplier: '供应商甲', payer: '主体甲', summary: '货款', flowCode: '', amountCents: 12345, category: 'normal', sourceSheet: '正常付款', sourceRow: 2, slotId: 'schedule',
    plans: [{ month: '2026-12', amountCents: 12345, paidCents: 2345, unpaidCents: 10000, paymentBasis: '原始付款依据' }], ...changes };
  return r;
}
function budget(key, changes = {}) { return row(key, { category: 'monthly_budget', slotId: 'monthly_budget', sourceSheet: '预算', sourceRow: 2, budgetCategory: '正常付款', ...changes }); }

test('monthly budget parses both sheets, preserves zero and date-only planned dates, rejects missing/ambiguous months', async () => {
  const data = await parseWorkbook(await workbook([budgetRow('甲', 0)], [budgetRow('乙', null, '2027-01-01')]), { slotId: 'monthly_budget' });
  assert.equal(data.records.length, 2); assert.deepEqual(data.months, ['2026-12', '2027-01']);
  assert.deepEqual(data.records.map(r => r.amountCents), [0, 0]);
  assert.equal(data.records[0].budgetPlannedDate, '2026-12-20');
  assert.equal(data.records[0].plans[0].paidCents, 0);
  for (const month of ['', '12月', '2026-13-01']) await assert.rejects(parseWorkbook(await workbook([budgetRow('甲', 10, month)]), { slotId: 'monthly_budget' }), /数据错误/);
  await assert.rejects(parseWorkbook(await workbook([budgetRow('甲', '不是金额')]), { slotId: 'monthly_budget' }), /数据错误/);
});

test('exact unique OA or no-OA matches keep source amounts, payment evidence and raw input unchanged', () => {
  const sources = [row('a'), row('b', { flowCode: 'MDST-DGFK20261201001', supplier: '乙' })];
  const budgets = [budget('x'), budget('y', { flowCode: sources[1].flowCode, supplier: '乙', summary: '不同摘要不影响有效OA匹配' })];
  const before = structuredClone(sources), result = mergeMonthlyBudgets(sources, budgets);
  assert.deepEqual(result.rows.map(r => r.status), ['matched', 'matched']);
  assert.equal(result.records.length, 2); assert.deepEqual(result.records[0].plans, sources[0].plans);
  assert.match(result.records[0].notes, /月度预算已合并/); assert.deepEqual(sources, before);
  assert.equal(mergeMonthlyBudgets(sources, budgets).records.length, 2);
});

test('differences, repeated claims and duplicate rows never silently merge or increase totals', () => {
  const source = row('a', { flowCode: 'MDST-DGFK20261201001' });
  for (const changes of [{ supplier: '异名甲' }, { payer: '不同主体' }, { plans: [{ month: '2027-01', amountCents: 12345 }] }, { plans: [{ month: '2026-12', amountCents: 12346 }], amountCents: 12346 }]) {
    const result = mergeMonthlyBudgets([source], [budget('b', { flowCode: source.flowCode, ...changes })]);
    assert.equal(result.rows[0].status, 'review'); assert.equal(result.records.length, 1);
  }
  assert.equal(mergeMonthlyBudgets([row('a'), row('b')], [budget('x')]).rows[0].status, 'review');
  assert.deepEqual(mergeMonthlyBudgets([row('a')], [budget('x'), budget('y')]).rows.map(r => r.status), ['review', 'review']);
  assert.deepEqual(mergeMonthlyBudgets([], [budget('x'), budget('y')]).rows.map(r => r.status), ['review', 'review']);
  assert.equal(mergeMonthlyBudgets([row('a')], [budget('x', { summary: '摘要变化' })]).rows[0].status, 'review');
  assert.equal(mergeMonthlyBudgets([row('a')], [budget('x', { supplier: '不同供应商' })]).rows[0].status, 'added');
  assert.equal(mergeMonthlyBudgets([row('a')], [budget('x', { flowCode: 'MDST-DGFK20261201001' })]).rows[0].status, 'review');
});

test('explicit separate releases automatic duplicate claims, and manual merge retains a previously approved payer correction', () => {
  const first = budget('x'), second = budget('y');
  second.manualDecision = { mode: 'separate', budgetFingerprint: budgetFingerprint(second) };
  assert.deepEqual(mergeMonthlyBudgets([row('a')], [first, second]).rows.map(r => r.status), ['matched', 'added']);
  const source = row('a', { payer: '待核对' }), corrected = budget('b', { budgetOptions: { payerCorrections: ['b'] } });
  corrected.manualDecision = { mode: 'merge', targetId: budgetTargets([source])[0].targetId, budgetFingerprint: budgetFingerprint(corrected) };
  const result = mergeMonthlyBudgets([source], [corrected]);
  assert.equal(result.rows[0].status, 'matched');
  assert.equal(result.records[0].payer, corrected.payer);
  assert.equal(source.payer, '待核对');
});

test('saved budget pool and payer choices survive cache refresh, replacement and restoration', async t => {
  const app = await appFixture(t), admin = await app.login();
  const schedule = new ExcelJS.Workbook(); await schedule.xlsx.load(await syntheticSchedule());
  schedule.getWorksheet('谈判付款').getCell('C2').value = '待核对';
  await app.upload('schedule', Buffer.from(await schedule.xlsx.writeBuffer()), admin);
  const forecast = await app.upload('shipment', await syntheticForecast(), admin);
  const draft = await app.preview('monthly_budget', await workbook([
    budgetRow('合成供应商甲', 400, '2026-12-01', 'MDST-DGFK20261101001'),
    budgetRow('多家供应商', 2000, '2026-11-01'),
  ]), admin);
  const options = { payerCorrections: [draft.data.budget[0].key], forecastCoverage: [draft.data.budget[1].key] };
  const applied = await app.activate('monthly_budget', draft, admin, { budgetOptions: options, budgetSourceRevision: draft.data.budgetSourceRevision });
  assert.equal(applied.status, 200);
  const versionId = applied.data.version.id;
  const usage = () => activeData(app.db).budgetReconciliation.find(r => r.supplier === '多家供应商').budgetUsage;
  assert.equal(usage().occupiedCents, 85000); assert.equal(usage().remainingCents, 115000);
  assert.deepEqual(activeData(app.db).budgetSuppressed, []);
  assert.equal(activeData(app.db).records.find(r => r.supplier === '合成供应商甲').payer, '合成主体');
  app.db.prepare("UPDATE file_versions SET parsed_json=json_set(parsed_json,'$.parserVersion',0) WHERE id=?").run(versionId);
  assert.equal(await refreshParsedVersions(app.db), 1);
  assert.equal(usage().occupiedCents, 85000);
  assert.equal(activeData(app.db).budgetReconciliation[0].status, 'matched');
  await app.upload('shipment', await syntheticForecast(80), admin);
  assert.equal(usage().occupiedCents, 88000); assert.equal(usage().remainingCents, 112000);
  const slot = (await app.request('/files', { session: admin })).data.slots.find(s => s.id === 'shipment');
  assert.equal((await app.request('/files/shipment/restore', { method: 'POST', session: admin,
    body: { versionId: forecast.versionId, baseRevision: slot.revision } })).status, 200);
  await app.restart();
  assert.equal(usage().occupiedCents, 85000); assert.equal(usage().remainingCents, 115000);
  const stored = JSON.parse(app.db.prepare('SELECT parsed_json FROM file_versions WHERE id=?').get(versionId).parsed_json);
  assert.deepEqual(stored.budgetOptions, options);
  assert.equal(activeData(app.db).records.some(r => r.category === 'shipment'), true);
});

test('payer correction stays bounded while all same-month payment sources occupy only their own month budget', () => {
  const source = row('a', { payer: '待核对', summary: '待核对' });
  const b = budget('b');
  const pending = mergeMonthlyBudgets([source], [b]);
  assert.equal(pending.rows[0].status, 'review'); assert.equal(pending.rows[0].canCorrectPayer, true);
  const fixed = mergeMonthlyBudgets([source], [{ ...b, budgetOptions: { payerCorrections: ['b'] } }]);
  assert.equal(fixed.rows[0].status, 'matched'); assert.equal(fixed.records[0].payer, '主体甲'); assert.equal(source.payer, '待核对');
  assert.equal(mergeMonthlyBudgets([source, { ...source, key: 'other' }], [{ ...b, budgetOptions: { payerCorrections: ['b'] } }]).rows[0].status, 'review');
  const payments = ['normal', 'negotiated', 'negotiated_normal', 'shipment', 'after_sales', 'unregistered'].map(category => row(category, {
    category, supplier: category, amountCents: 600, plans: [{ month: '2026-12', amountCents: 100 },
      { month: '2027-01', amountCents: 200 }, { month: null, amountCents: 300 }],
  }));
  payments.push(row('excluded', { payer: ' 瑞朗德 ', amountCents: 900000, plans: [{ month: '2026-12', amountCents: 900000 }] }));
  const aggregate = budget('all', { supplier: '综合', amountCents: 2000, plans: [{ month: '2026-12', amountCents: 2000 }], budgetOptions: { forecastCoverage: ['all'] } });
  const before = structuredClone(payments), result = mergeMonthlyBudgets(payments, [aggregate]);
  assert.deepEqual(payments, before); assert.deepEqual(result.suppressed, []);
  const usage = result.rows[0].budgetUsage;
  assert.equal(usage.occupiedCents, 600); assert.equal(usage.remainingCents, 1400); assert.equal(usage.overrunCents, 0);
  assert.equal(usage.details.filter(r => r.status === 'occupied').length, 6);
  assert.equal(usage.details.find(r => r.key === 'excluded').status, 'excluded');
  assert.equal(usage.details.some(r => r.month !== '2026-12'), false);
  for (const payment of payments) assert.deepEqual(result.records.find(r => r.key === payment.key).plans, payment.plans);
  assert.throws(() => validateBudgetOptions({ forecastCoverage: ['missing'] }, [aggregate]), /不符/);
});

test('listed budget details remain visible, only definite outside amounts consume the pool, and uncertain matches remain traceable', () => {
  const source = [
    row('normal', { amountCents: 150509650, summary: '10月货款', plans: [{ month: '2026-12', amountCents: 150509650 }] }),
    row('oldAfter', { amountCents: 1043020, summary: '10月售后', plans: [{ month: '2026-12', amountCents: 1043020 }] }),
    row('goods', { category: 'unregistered', summary: '11月货款', amountCents: 59151750,
      plans: [{ month: '2026-12', amountCents: 59151750 }, { month: '2027-01', amountCents: 900 }] }),
    row('after', { category: 'after_sales', summary: '11月售后', amountCents: 1500000, plans: [{ month: '2026-12', amountCents: 1500000 }] }),
    row('uncertain', { category: 'shipment', supplier: '未确认供应商', amountCents: 1489200, plans: [{ month: '2026-12', amountCents: 1489200 }] }),
  ];
  const budgets = [budget('goodsBudget', { summary: source[2].summary, amountCents: 59151750, plans: [source[2].plans[0]] }),
    budget('afterBudget', { summary: source[3].summary, amountCents: 1500000, plans: source[3].plans }),
    budget('uncertainBudget', { supplier: '未确认供应商', flowCode: 'MDST-DGFK20261201001', amountCents: 1489200, plans: source[4].plans }),
    budget('all', { supplier: '多家供应商', amountCents: 200000000, raw: { 申请付款金额: 2000000 },
      plans: [{ month: '2026-12', amountCents: 200000000 }], budgetOptions: { forecastCoverage: ['all'] } })];
  const before = structuredClone({ source, budgets }), result = mergeMonthlyBudgets(source, budgets);
  assert.deepEqual({ source, budgets }, before);
  assert.deepEqual(result.rows.map(r => r.status), ['matched', 'matched', 'review', 'added']);
  assert.deepEqual(result.suppressed, []);
  const usage = result.rows.find(r => r.key === 'all').budgetUsage;
  assert.equal(usage.budgetCents, 200000000); assert.equal(usage.occupiedCents, 151552670);
  assert.equal(usage.remainingCents, 48447330); assert.equal(usage.overrunCents, 0); assert.equal(usage.reviewCount, 1);
  assert.deepEqual(usage.details.map(r => r.status), ['occupied', 'occupied', 'listed', 'listed', 'review']);
  assert.ok(usage.details.every(r => r.location && r.reason));
  const aggregate = result.records.find(r => r.key === 'all');
  assert.equal(aggregate.amountCents, 200000000); assert.equal(aggregate.raw.申请付款金额, 2000000);
  assert.equal(aggregate.plans[0].amountCents, 48447330);
  for (const payment of source) assert.deepEqual(result.records.find(r => r.key === payment.key).plans, payment.plans);
  const resolved = resolveProgressPayments(result.records, { available: true, rows: [] });
  const dashboard = buildDashboard(resolved.records, resolved.issues, [], { month: '2026-12' });
  assert.equal(dashboard.summary.planCents, 262140950);
  assert.equal(dashboard.summary.remainingCents, 262140950);
  assert.equal(dashboard.summary.unappliedUnpaidCents, 262140950);
  const updated = structuredClone(source); updated[2].plans[0].amountCents += 1;
  const refreshed = mergeMonthlyBudgets(updated, budgets), refreshedUsage = refreshed.rows.find(r => r.key === 'all').budgetUsage;
  assert.equal(refreshed.rows[0].status, 'review'); assert.equal(refreshedUsage.reviewCount, 2);
  assert.equal(refreshedUsage.details.find(r => r.key === 'goods').status, 'review');
  assert.equal(refreshed.records.find(r => r.key === 'goods').plans[0].amountCents, 59151751);
  assert.equal(refreshed.records.find(r => r.key === 'all').plans[0].amountCents, 48447330);
});

test('already paid outside payments occupy their full plan amount without moving payment or application evidence into the pool', () => {
  const paid = row('paid', { category: 'unregistered', supplier: '已支付供应商', flowCode: 'MDST-DGFK20261201001', applicationStatus: '已提交' });
  const applied = row('applied', { category: 'shipment', supplier: '已申请供应商', applicationStatus: '已提交' });
  const total = 50000;
  const budgets = [budget('appliedBudget', { supplier: applied.supplier }),
    budget('all', { supplier: '多家供应商', amountCents: total, plans: [{ month: '2026-12', amountCents: total }], budgetOptions: { forecastCoverage: ['all'] } })];
  const merged = mergeMonthlyBudgets([paid, applied], budgets);
  const usage = merged.rows.find(r => r.key === 'all').budgetUsage;
  assert.equal(usage.occupiedCents, 12345); assert.equal(usage.remainingCents, 37655);
  const resolved = resolveProgressPayments(merged.records, { available: true, rows: [{ flowCode: paid.flowCode,
    supplier: paid.supplier, payer: paid.payer, amountCents: paid.amountCents, status: '已付款' }] });
  const dashboard = buildDashboard(resolved.records, resolved.issues, [], { month: '2026-12' });
  assert.equal(dashboard.summary.planCents, 62345);
  assert.equal(dashboard.summary.paidCents, 12345);
  assert.equal(dashboard.summary.remainingCents, 50000);
  assert.equal(dashboard.summary.appliedUnpaidCents, 12345);
  assert.equal(dashboard.summary.unappliedUnpaidCents, 37655);
  const remaining = resolved.records.find(r => r.key === 'all').plans[0];
  assert.equal(remaining.paidCents, 0); assert.equal(remaining.unpaidCents, 37655);
  assert.deepEqual(merged.suppressed, []);
});

test('zero and exhausted pools retain zero records, overages stay visible, and negative or unknown amounts await review', () => {
  for (const [detailAmount, aggregateAmount, occupied, remaining, overrun, review] of [
    [0, 0, 0, 0, 0, 0], [12345, 0, 12345, 0, 12345, 0], [20000, 10000, 20000, 0, 10000, 0],
    [-1, 10000, 0, 10000, 0, 1], [null, 10000, 0, 10000, 0, 1],
  ]) {
    const source = row('source', { category: 'unregistered', amountCents: detailAmount, plans: [{ month: '2026-12', amountCents: detailAmount }] });
    const aggregate = budget('all', { supplier: '综合', amountCents: aggregateAmount, plans: [{ month: '2026-12', amountCents: aggregateAmount }], budgetOptions: { forecastCoverage: ['all'] } });
    const before = structuredClone({ source, aggregate }), result = mergeMonthlyBudgets([source], [aggregate]);
    assert.deepEqual({ source, aggregate }, before); assert.equal(result.records.length, 2);
    const usage = result.rows[0].budgetUsage;
    assert.deepEqual([usage.occupiedCents, usage.remainingCents, usage.overrunCents, usage.reviewCount], [occupied, remaining, overrun, review]);
    assert.equal(result.records.find(r => r.key === 'all').amountCents, aggregateAmount);
    assert.equal(result.records.find(r => r.key === 'all').plans[0].amountCents, remaining);
    assert.deepEqual(result.records.find(r => r.key === 'source').plans, source.plans);
    assert.equal(usage.details[0].status, review ? 'review' : 'occupied');
  }
});

test('ambiguous duplicate OA records do not consume an allowance before budget matching is resolved', () => {
  const sources = [row('a', { flowCode: 'MDST-DGFK20261201001' }), row('b', { flowCode: 'MDST-DGFK20261201001' })];
  const aggregate = budget('all', { supplier: '综合', amountCents: 100000, plans: [{ month: '2026-12', amountCents: 100000 }], budgetOptions: { forecastCoverage: ['all'] } });
  const result = mergeMonthlyBudgets(sources, [budget('listed', { flowCode: sources[0].flowCode }), aggregate]);
  const usage = result.rows.find(r => r.key === 'all').budgetUsage;
  assert.equal(usage.occupiedCents, 0); assert.equal(usage.remainingCents, 100000); assert.equal(usage.reviewCount, 2);
  assert.ok(usage.details.every(r => r.status === 'review'));
});

test('manual merge does not treat an unselected identical forecast candidate as new outside spending', () => {
  const normal = row('normal', { supplier: '缦德莱', summary: '货款', amountCents: 1489200,
    sourceSheet: '正常付款', sourceRow: 65, plans: [{ month: '2026-12', amountCents: 1489200 }] });
  const forecast = row('forecast', { supplier: normal.supplier, summary: normal.summary, amountCents: normal.amountCents,
    category: 'unregistered', slotId: 'unregistered', sourceSheet: '预估', sourceRow: 3, plans: structuredClone(normal.plans) });
  const listed = budget('listed', { supplier: normal.supplier, summary: normal.summary, amountCents: normal.amountCents,
    sourceRow: 37, plans: structuredClone(normal.plans) });
  listed.manualDecision = { mode: 'merge', targetId: budgetTargets([normal])[0].targetId, budgetFingerprint: budgetFingerprint(listed) };
  const pool = budget('all', { supplier: '多家供应商', amountCents: 200000000,
    plans: [{ month: '2026-12', amountCents: 200000000 }], budgetOptions: { forecastCoverage: ['all'] } });
  const before = structuredClone({ normal, forecast, listed, pool });
  const result = mergeMonthlyBudgets([normal, forecast], [listed, pool]);
  assert.deepEqual({ normal, forecast, listed, pool }, before);
  assert.equal(result.rows[0].status, 'matched');
  const usage = result.rows.find(r => r.key === 'all').budgetUsage;
  assert.deepEqual(usage.details.map(r => [r.key, r.status]), [['normal', 'listed'], ['forecast', 'review']]);
  assert.equal(usage.occupiedCents, 0); assert.equal(usage.remainingCents, 200000000); assert.equal(usage.reviewCount, 1);
  assert.equal(result.records.length, 3);
  assert.deepEqual(result.records.find(r => r.key === 'normal').plans, normal.plans);
  assert.deepEqual(result.records.find(r => r.key === 'forecast').plans, forecast.plans);
  assert.equal(result.records.find(r => r.key === 'all').plans[0].amountCents, 200000000);
  const detail = usage.details.find(r => r.key === 'forecast');
  assert.equal(detail.canDeduct, true);
  assert.equal(usage.details.find(r => r.key === 'normal').canDeduct, false);
  const deduction = { targetId: detail.targetId, budgetFingerprint: budgetFingerprint(pool),
    reason: '保留预估明细，从综合预算扣除', actor: 'admin', updatedAt: '2026-12-01T01:00:00Z', target: detail };
  const deductedPool = { ...pool, usageDecisions: [deduction] };
  const deducted = mergeMonthlyBudgets([normal, forecast], [listed, deductedPool]);
  const deductedUsage = deducted.rows.find(r => r.key === 'all').budgetUsage;
  assert.deepEqual([deductedUsage.occupiedCents, deductedUsage.manualCents, deductedUsage.remainingCents, deductedUsage.reviewCount],
    [1489200, 1489200, 198510800, 0]);
  assert.equal(deductedUsage.details.find(r => r.key === 'forecast').manualDeduction.reason, deduction.reason);
  assert.equal(deducted.records.flatMap(r => r.plans).reduce((sum, p) => sum + p.amountCents, 0), 201489200);
  assert.deepEqual(deducted.records.find(r => r.key === 'forecast').plans, forecast.plans);
  assert.deepEqual({ normal, forecast, listed, pool }, before);

  const replaced = mergeMonthlyBudgets([normal, { ...forecast, versionId: 'new-source' }], [listed, deductedPool]);
  const staleUsage = replaced.rows.find(r => r.key === 'all').budgetUsage;
  assert.equal(staleUsage.manualCents, 0); assert.equal(staleUsage.remainingCents, 200000000);
  assert.equal(staleUsage.details.filter(r => r.deductionStale).length, 1);
  assert.equal(staleUsage.details.find(r => r.deductionStale).manualDeduction.targetId, detail.targetId);
  const changedPool = { ...deductedPool, amountCents: 300000000, plans: [{ month: '2026-12', amountCents: 300000000 }] };
  assert.equal(mergeMonthlyBudgets([normal, forecast], [listed, changedPool]).rows.find(r => r.key === 'all').budgetUsage.manualCents, 0);
  assert.equal(mergeMonthlyBudgets([normal, forecast], [listed, pool]).rows.find(r => r.key === 'all').budgetUsage.remainingCents, 200000000);
});

test('multiple allowances in one month and a manually merged allowance require review instead of guessing allocation', () => {
  const source = row('source');
  const pools = ['poolA', 'poolB'].map(key => budget(key, { supplier: key, amountCents: 50000,
    plans: [{ month: '2026-12', amountCents: 50000 }], budgetOptions: { forecastCoverage: [key] } }));
  const result = mergeMonthlyBudgets([source], pools);
  for (const pool of result.rows) {
    assert.equal(pool.budgetUsage.occupiedCents, 0); assert.equal(pool.budgetUsage.remainingCents, 50000);
    assert.ok(pool.budgetUsage.reviewCount > 0);
  }
  const composite = row('composite', { category: 'shipment', supplier: '综合', amountCents: 50000, plans: [{ month: '2027-01', amountCents: 50000 }] });
  const aggregate = budget('all', { supplier: '综合', amountCents: 50000, plans: [{ month: '2026-12', amountCents: 50000 }], budgetOptions: { forecastCoverage: ['all'] } });
  aggregate.manualDecision = { mode: 'merge', targetId: budgetTargets([composite])[0].targetId, budgetFingerprint: budgetFingerprint(aggregate) };
  const merged = mergeMonthlyBudgets([source, composite], [aggregate]);
  assert.equal(merged.rows[0].status, 'matched'); assert.ok(merged.rows[0].budgetUsage.reviewCount > 0);
  assert.equal(merged.rows[0].budgetUsage.occupiedCents, 0);
  assert.deepEqual(merged.records.flatMap(r => r.plans), [...source.plans, ...composite.plans]);
});

test('month activation, conflict checks, restoration, persistence, permissions and exact export are consistent', async t => {
  const app = await appFixture(t), admin = await app.login();
  await app.upload('schedule', await syntheticSchedule(), admin);
  const original = await app.upload('shipment', await syntheticForecast(), admin);
  const firstBytes = await workbook([budgetRow('合成供应商甲', 400, '2026-12-01', 'MDST-DGFK20261101001', '任意摘要'), budgetRow('新供应商', 12.34)]);
  const first = await app.preview('monthly_budget', firstBytes, admin);
  assert.equal(first.status, 200); assert.deepEqual(first.data.budget.map(r => r.status), ['matched', 'added']);
  const apply = (draft, options = {}) => app.activate('monthly_budget', draft, admin, { budgetSourceRevision: draft.data.budgetSourceRevision, budgetOptions: options });
  const activated = await apply(first); assert.equal(activated.status, 200, JSON.stringify(activated.data));
  const firstId = activated.data.version.id;
  assert.equal(activeData(app.db).budgetReconciliation.length, 2);
  const second = await app.preview('monthly_budget', await workbook([budgetRow('一月新增', 0, '2027-01-01')]), admin);
  assert.equal((await apply(second)).status, 200);
  assert.deepEqual(budgetMonthVersions(app.db).map(r => r.month), ['2027-01', '2026-12']);
  const replace = await app.preview('monthly_budget', await workbook([budgetRow('十二月替换', 50)]), admin);
  assert.equal((await apply(replace)).status, 200);
  assert.equal(activeData(app.db).budgetReconciliation.some(r => r.supplier === '新供应商'), false);
  const slot = (await app.request('/files', { session: admin })).data.slots.find(s => s.id === 'monthly_budget');
  assert.equal((await app.request('/files/monthly_budget/restore', { method: 'POST', session: admin, body: { versionId: firstId, baseRevision: slot.revision } })).status, 200);
  assert.equal(activeData(app.db).budgetReconciliation.length, 3);
  await app.restart();
  assert.equal(activeData(app.db).budgetReconciliation.length, 3);
  const download = await app.request(`/files/monthly_budget/versions/${firstId}/download`, { session: admin });
  assert.deepEqual(download.bytes, firstBytes);
  const exported = await app.request('/monthly-budget/export', { session: admin });
  assert.equal(exported.status, 200); const book = new ExcelJS.Workbook(); await book.xlsx.load(exported.bytes);
  const sheet = book.getWorksheet('月度预算合并明细');
  assert.equal(sheet.rowCount, 4); assert.equal(sheet.getRows(2, 3).find(r => r.getCell(2).value === '新供应商').getCell(5).value, 12.34);
  const active = activeData(app.db), dashboard = buildDashboard(active.records, active.issues, active.slots, { from: '2026-12', to: '2027-01' });
  assert.equal(dashboard.paymentTable.rows.find(r => r.id === 'monthly_budget').period.totalCents, 1234);
  assert.equal(dashboard.paymentTable.rows.find(r => r.id === 'total').period.totalCents, dashboard.summary.planCents);
  const { session: reader } = await app.newUser(admin, 'reader', ['files']);
  assert.equal((await app.request('/monthly-budget', { session: reader })).status, 200);
  assert.equal((await app.request('/monthly-budget/export', { session: reader })).status, 403);
  assert.equal((await app.request(`/files/monthly_budget/versions/${firstId}/download`, { session: reader })).status, 403);
  assert.equal((await app.preview('monthly_budget', firstBytes, reader)).status, 403);
  const stale = await app.preview('monthly_budget', firstBytes, admin);
  await app.upload('shipment', await syntheticForecast(60), admin);
  assert.equal((await apply(stale)).status, 409);
  assert.equal(activeData(app.db).budgetReconciliation.length, 3);
  assert.ok(app.db.prepare('SELECT id FROM file_versions WHERE id=?').get(original.versionId));
});
