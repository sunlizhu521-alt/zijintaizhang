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

test('saved coverage and payer choices survive cache refresh and apply to replaced forecast files', async t => {
  const app = await appFixture(t), admin = await app.login();
  const schedule = new ExcelJS.Workbook(); await schedule.xlsx.load(await syntheticSchedule());
  schedule.getWorksheet('谈判付款').getCell('C2').value = '待核对';
  await app.upload('schedule', Buffer.from(await schedule.xlsx.writeBuffer()), admin);
  await app.upload('shipment', await syntheticForecast(), admin);
  const draft = await app.preview('monthly_budget', await workbook([
    budgetRow('合成供应商甲', 400, '2026-12-01', 'MDST-DGFK20261101001'),
    budgetRow('多家供应商', 2000, '2026-11-01'),
  ]), admin);
  const options = { payerCorrections: [draft.data.budget[0].key], forecastCoverage: [draft.data.budget[1].key] };
  const applied = await app.activate('monthly_budget', draft, admin, { budgetOptions: options, budgetSourceRevision: draft.data.budgetSourceRevision });
  assert.equal(applied.status, 200);
  const versionId = applied.data.version.id;
  assert.equal(activeData(app.db).budgetSuppressed.length, 1);
  assert.equal(activeData(app.db).records.find(r => r.supplier === '合成供应商甲').payer, '合成主体');
  app.db.prepare("UPDATE file_versions SET parsed_json=json_set(parsed_json,'$.parserVersion',0) WHERE id=?").run(versionId);
  assert.equal(await refreshParsedVersions(app.db), 1);
  assert.equal(activeData(app.db).budgetSuppressed.length, 1);
  assert.equal(activeData(app.db).budgetReconciliation[0].status, 'matched');
  await app.upload('shipment', await syntheticForecast(80), admin);
  assert.equal(activeData(app.db).budgetSuppressed[0].amountCents, 8000);
  const stored = JSON.parse(app.db.prepare('SELECT parsed_json FROM file_versions WHERE id=?').get(versionId).parsed_json);
  assert.deepEqual(stored.budgetOptions, options);
  assert.equal(activeData(app.db).records.some(r => r.category === 'shipment'), false);
});

test('confirmed missing-payer correction is bounded by unique supplier, month and cents; coverage affects only three forecasts in the selected month', () => {
  const source = row('a', { payer: '待核对', summary: '待核对' });
  const b = budget('b');
  const pending = mergeMonthlyBudgets([source], [b]);
  assert.equal(pending.rows[0].status, 'review'); assert.equal(pending.rows[0].canCorrectPayer, true);
  const fixed = mergeMonthlyBudgets([source], [{ ...b, budgetOptions: { payerCorrections: ['b'] } }]);
  assert.equal(fixed.rows[0].status, 'matched'); assert.equal(fixed.records[0].payer, '主体甲'); assert.equal(source.payer, '待核对');
  assert.equal(mergeMonthlyBudgets([source, { ...source, key: 'other' }], [{ ...b, budgetOptions: { payerCorrections: ['b'] } }]).rows[0].status, 'review');
  const forecasts = ['shipment', 'after_sales', 'unregistered'].map(category => row(category, { category, supplier: category, plans: [{ month: '2026-12', amountCents: 100 }, { month: '2027-01', amountCents: 200 }] }));
  const aggregate = budget('all', { supplier: '综合', budgetOptions: { forecastCoverage: ['all'] } });
  const result = mergeMonthlyBudgets([row('a'), ...forecasts], [aggregate]);
  assert.equal(result.suppressed.length, 3); assert.equal(result.records.length, 5);
  assert.deepEqual(result.records.filter(r => forecasts.some(f => f.key === r.key)).map(r => r.plans.map(p => p.month)), [['2027-01'], ['2027-01'], ['2027-01']]);
  assert.equal(result.records[0].plans[0].month, '2026-12'); assert.equal(forecasts[0].plans.length, 2);
  assert.throws(() => validateBudgetOptions({ forecastCoverage: ['missing'] }, [aggregate]), /不符/);
});

test('budget-listed forecasts remain visible and are deducted from the single composite budget without changing source values or totals', () => {
  const source = [
    row('normal', { amountCents: 150509650, summary: '10月货款', plans: [{ month: '2026-12', amountCents: 150509650 }] }),
    row('oldAfter', { amountCents: 1043020, summary: '10月售后', plans: [{ month: '2026-12', amountCents: 1043020 }] }),
    row('goods', { category: 'unregistered', summary: '11月货款', amountCents: 59151750,
      plans: [{ month: '2026-12', amountCents: 59151750 }, { month: '2027-01', amountCents: 900 }] }),
    row('after', { category: 'after_sales', summary: '11月售后', amountCents: 1500000, plans: [{ month: '2026-12', amountCents: 1500000 }] }),
    row('unmatched', { category: 'shipment', supplier: '未确认供应商', amountCents: 1489200, plans: [{ month: '2026-12', amountCents: 1489200 }] }),
  ];
  const budgets = [budget('goodsBudget', { summary: source[2].summary, amountCents: 59151750, plans: [source[2].plans[0]] }),
    budget('afterBudget', { summary: source[3].summary, amountCents: 1500000, plans: source[3].plans }),
    budget('uncertain', { supplier: '未确认供应商', flowCode: 'MDST-DGFK20261201001', amountCents: 1489200, plans: source[4].plans }),
    budget('all', { supplier: '多家供应商', amountCents: 200000000, raw: { 申请付款金额: 2000000 },
      plans: [{ month: '2026-12', amountCents: 200000000 }], budgetOptions: { forecastCoverage: ['all'] } })];
  const before = structuredClone({ source, budgets }), result = mergeMonthlyBudgets(source, budgets);
  assert.deepEqual({ source, budgets }, before);
  assert.deepEqual(result.rows.map(r => r.status), ['matched', 'matched', 'review', 'added']);
  assert.deepEqual(result.suppressed.map(r => r.supplier), ['未确认供应商']);
  const aggregate = result.records.find(r => r.key === 'all'), goods = result.records.find(r => r.key === 'goods');
  assert.equal(aggregate.amountCents, 200000000); assert.equal(aggregate.raw.申请付款金额, 2000000);
  assert.equal(aggregate.plans[0].amountCents, 139348250);
  assert.equal(aggregate.plans[0].forecastAllocation.allocatedCents, 60651750);
  assert.equal(result.rows[3].forecastAllocation.items.length, 2);
  assert.equal(result.rows[0].forecastAllocationSource.budgetKey, 'all');
  assert.deepEqual(goods.plans.map(p => p.amountCents), [59151750, 900]);
  assert.equal(result.records.find(r => r.key === 'oldAfter').plans[0].amountCents, 1043020);
  const december = result.records.flatMap(r => r.plans).filter(p => p.month === '2026-12');
  assert.equal(december.reduce((sum, p) => sum + p.amountCents, 0), 351552670);
  const resolved = resolveProgressPayments(result.records, { available: true, rows: [] });
  const dashboard = buildDashboard(resolved.records, resolved.issues, [], { month: '2026-12' });
  assert.equal(dashboard.summary.planCents, 351552670);
  assert.equal(dashboard.summary.remainingCents, 351552670);
  assert.equal(dashboard.summary.unappliedUnpaidCents, 351552670);
  const updated = structuredClone(source);
  updated[2].plans[0].amountCents += 1;
  const refreshed = mergeMonthlyBudgets(updated, budgets);
  assert.equal(refreshed.rows[0].status, 'review');
  assert.equal(refreshed.records.some(r => r.key === 'goods' && r.plans.some(p => p.month === '2026-12')), false);
  assert.equal(refreshed.rows[3].forecastAllocation.allocatedCents, 1500000);
  assert.equal(refreshed.rows[3].forecastAllocation.remainingCents, 198500000);
});

test('allocated forecasts retain their own payment and application evidence while the residual budget is recalculated from its reduced plan', () => {
  const paid = row('paid', { category: 'unregistered', flowCode: 'MDST-DGFK20261201001', applicationStatus: '已提交' });
  const applied = row('applied', { category: 'shipment', supplier: '已申请供应商', applicationStatus: '已提交' });
  const total = 50000;
  const budgets = [budget('paidBudget', { flowCode: paid.flowCode }), budget('appliedBudget', { supplier: applied.supplier }),
    budget('all', { supplier: '多家供应商', amountCents: total, plans: [{ month: '2026-12', amountCents: total }], budgetOptions: { forecastCoverage: ['all'] } })];
  const merged = mergeMonthlyBudgets([paid, applied], budgets);
  const resolved = resolveProgressPayments(merged.records, { available: true, rows: [{ flowCode: paid.flowCode,
    supplier: paid.supplier, payer: paid.payer, amountCents: paid.amountCents, status: '已付款' }] });
  const dashboard = buildDashboard(resolved.records, resolved.issues, [], { month: '2026-12' });
  assert.equal(dashboard.summary.planCents, total);
  assert.equal(dashboard.summary.paidCents, 12345);
  assert.equal(dashboard.summary.remainingCents, 37655);
  assert.equal(dashboard.summary.appliedUnpaidCents, 12345);
  assert.equal(dashboard.summary.unappliedUnpaidCents, 25310);
  assert.equal(resolved.records.find(r => r.key === 'all').plans[0].unpaidCents, 25310);
  assert.equal(resolved.records.find(r => r.key === 'paid').plans[0].paymentEvidence[0].status, '已付款');
});

test('zero allocations are retained; ambiguous, negative, unknown or excessive allocations keep coverage and explain the review', () => {
  const make = (detailAmount, aggregateAmount) => {
    const source = row('source', { category: 'unregistered', amountCents: detailAmount, plans: [{ month: '2026-12', amountCents: detailAmount }] });
    const detail = budget('detail', { amountCents: detailAmount, plans: source.plans });
    const aggregate = budget('all', { supplier: '综合', amountCents: aggregateAmount, plans: [{ month: '2026-12', amountCents: aggregateAmount }], budgetOptions: { forecastCoverage: ['all'] } });
    return { source, detail, aggregate };
  };
  for (const amount of [0, 12345]) {
    const data = make(amount, amount), result = mergeMonthlyBudgets([data.source], [data.detail, data.aggregate]);
    assert.equal(result.records.length, 2); assert.equal(result.suppressed.length, 0);
    assert.equal(result.rows[1].forecastAllocation.remainingCents, 0);
  }
  for (const [detailAmount, aggregateAmount, multiple] of [[20, 10], [-1, 10], [null, 10], [1, null], [1, -1], [Number.MAX_SAFE_INTEGER + 1, 10], [1, 10, true]]) {
    const data = make(detailAmount, aggregateAmount), budgets = [data.detail, data.aggregate];
    if (multiple) budgets.push(budget('second', { supplier: '另一综合', amountCents: 100, plans: [{ month: '2026-12', amountCents: 100 }], budgetOptions: { forecastCoverage: ['second'] } }));
    const result = mergeMonthlyBudgets([data.source], budgets);
    assert.equal(result.suppressed.length, 1);
    assert.equal(result.records.some(r => r.key === 'source'), false);
    assert.equal(result.records.find(r => r.key === 'all').plans[0].amountCents, aggregateAmount);
    assert.ok(result.rows[0].forecastAllocationReview);
    assert.match(result.rows[0].message, /拆分待核对/);
    assert.equal(result.issues.some(i => i.code === 'BUDGET_FORECAST_ALLOCATION_REVIEW'), true);
  }
});

test('a composite budget merged into a covered forecast cannot be silently added back through allocation', () => {
  const detail = row('detail', { category: 'unregistered' });
  const composite = row('composite', { category: 'shipment', supplier: '综合', amountCents: 50000,
    plans: [{ month: '2026-12', amountCents: 50000 }] });
  const aggregate = budget('all', { supplier: '综合', amountCents: 50000, plans: composite.plans,
    budgetOptions: { forecastCoverage: ['all'] } });
  aggregate.manualDecision = { mode: 'merge', targetId: budgetTargets([composite])[0].targetId, budgetFingerprint: budgetFingerprint(aggregate) };
  const result = mergeMonthlyBudgets([detail, composite], [budget('detailBudget'), aggregate]);
  assert.deepEqual(result.rows.map(r => r.status), ['matched', 'matched']);
  assert.equal(result.records.length, 0);
  assert.equal(result.suppressed.length, 2);
  assert.match(result.rows[1].forecastAllocationReview, /被覆盖的预估来源/);
  assert.equal(result.rows[1].forecastAllocation, undefined);
});

test('a composite budget manually merged into a different month cannot move totals across months', () => {
  const detail = row('detail', { category: 'unregistered' });
  const january = row('january', { supplier: '综合', amountCents: 50000,
    plans: [{ month: '2027-01', amountCents: 50000 }] });
  const aggregate = budget('all', { supplier: '综合', amountCents: 50000,
    plans: [{ month: '2026-12', amountCents: 50000 }], budgetOptions: { forecastCoverage: ['all'] } });
  aggregate.manualDecision = { mode: 'merge', targetId: budgetTargets([january])[0].targetId, budgetFingerprint: budgetFingerprint(aggregate) };
  const result = mergeMonthlyBudgets([detail, january], [budget('detailBudget'), aggregate]);
  assert.deepEqual(result.rows.map(r => r.status), ['matched', 'matched']);
  assert.equal(result.suppressed.length, 1);
  assert.deepEqual(result.records.flatMap(r => r.plans), january.plans);
  assert.match(result.rows[1].forecastAllocationReview, /不能跨月拆分/);
  assert.equal(result.rows[1].forecastAllocation, undefined);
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
