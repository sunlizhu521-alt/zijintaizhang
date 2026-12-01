import { reviewIssueCount } from '../shared/issue-level.js';
import { randomUUID } from 'node:crypto';
import { ALL_SLOTS, PARSER_VERSION, SLOTS, BUDGET_SLOT } from '../shared/constants.js';
import { mergeMonthlyBudgets, budgetFingerprint, budgetTargets } from './monthly-budget.js';
import { audit, transaction } from './db.js';
import { resolveProgressPayments, filterProgressOverriddenIssues } from './payment-progress.js';
import { isLedgerPayerExcluded } from './dashboard.js';
import { initializeManualEstimates, manualRevision, readManualEstimates, validateManualInput,
  manualSourceContext, materializeManualEstimates } from './manual-estimates.js';

export function initializeStorage(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS file_slots (
      id TEXT PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 0,
      current_version_id TEXT, updated_at TEXT, updated_by TEXT,
      FOREIGN KEY(current_version_id) REFERENCES file_versions(id)
    );
    CREATE TABLE IF NOT EXISTS file_versions (
      id TEXT PRIMARY KEY, slot_id TEXT NOT NULL REFERENCES file_slots(id),
      filename TEXT NOT NULL, content BLOB NOT NULL, parsed_json TEXT NOT NULL,
      selected_sheets_json TEXT NOT NULL, uploaded_by TEXT NOT NULL,
      uploaded_at TEXT NOT NULL, record_count INTEGER NOT NULL, issue_count INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS versions_slot ON file_versions(slot_id, uploaded_at);
    CREATE TABLE IF NOT EXISTS file_parse_cache (
      version_id TEXT PRIMARY KEY REFERENCES file_versions(id),
      parser_version INTEGER NOT NULL, parsed_json TEXT NOT NULL,
      record_count INTEGER NOT NULL, issue_count INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS upload_drafts (
      token TEXT PRIMARY KEY, slot_id TEXT NOT NULL REFERENCES file_slots(id),
      user_id TEXT NOT NULL REFERENCES users(id), base_revision INTEGER NOT NULL,
      filename TEXT NOT NULL, content BLOB NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS monthly_budget_versions (
      month TEXT PRIMARY KEY, version_id TEXT NOT NULL REFERENCES file_versions(id)
    );
    CREATE TABLE IF NOT EXISTS monthly_budget_decisions (
      version_id TEXT NOT NULL REFERENCES file_versions(id), row_key TEXT NOT NULL,
      decision_json TEXT NOT NULL, PRIMARY KEY(version_id,row_key)
    );
    CREATE TABLE IF NOT EXISTS monthly_budget_usage_decisions (
      version_id TEXT NOT NULL REFERENCES file_versions(id), row_key TEXT NOT NULL,
      target_id TEXT NOT NULL, decision_json TEXT NOT NULL,
      PRIMARY KEY(version_id,row_key,target_id)
    );
  `);
  const insert = db.prepare('INSERT OR IGNORE INTO file_slots(id) VALUES (?)');
  ALL_SLOTS.forEach(s => insert.run(s.id));
  initializeManualEstimates(db);
}

export function fail(status, message) { return Object.assign(new Error(message), { status }); }
export function requireSlot(db, id) {
  const row = db.prepare('SELECT * FROM file_slots WHERE id = ?').get(id);
  if (!row) throw fail(404, '文件槽位不存在');
  return row;
}
function versionInfo(row) {
  return {
    id: row.id, filename: row.filename, uploadedBy: row.uploaded_by, uploadedAt: row.uploaded_at,
    recordCount: row.record_count, issueCount: row.issue_count,
    selectedSheets: JSON.parse(row.selected_sheets_json), current: Boolean(row.current),
  };
}
export function listSlots(db, definitions = SLOTS) {
  return definitions.map(s => {
    const row = db.prepare(`SELECT s.*, v.filename, v.uploaded_by, v.uploaded_at,
      COALESCE(c.record_count, v.record_count) AS record_count,
      COALESCE(c.issue_count, v.issue_count) AS issue_count FROM file_slots s
      LEFT JOIN file_versions v ON v.id = s.current_version_id
      LEFT JOIN file_parse_cache c ON c.version_id=v.id AND c.parser_version=? WHERE s.id = ?`).get(PARSER_VERSION, s.id);
    return { ...s, revision: row.revision, currentVersionId: row.current_version_id,
      filename: row.filename, uploadedBy: row.uploaded_by, uploadedAt: row.uploaded_at,
      recordCount: row.record_count || 0, issueCount: row.issue_count || 0,
      updatedAt: row.updated_at, updatedBy: row.updated_by };
  });
}
export function createDraft(db, { slotId, userId, filename, content }) {
  const slot = requireSlot(db, slotId);
  const now = new Date().toISOString();
  const token = randomUUID();
  transaction(db, () => {
    db.prepare('DELETE FROM upload_drafts WHERE created_at < ?').run(new Date(Date.now() - 3600_000).toISOString());
    // Only the newest pending upload per user and slot needs to remain in temporary storage.
    db.prepare('DELETE FROM upload_drafts WHERE user_id = ? AND slot_id = ?').run(userId, slotId);
    db.prepare(`INSERT INTO upload_drafts VALUES (?,?,?,?,?,?,?)`)
      .run(token, slotId, userId, slot.revision, filename, content, now);
  });
  return { token, baseRevision: slot.revision };
}
export function getDraft(db, token, slotId, userId) {
  if (typeof token !== 'string') throw fail(400, '请选择需要上传的文件');
  const row = db.prepare('SELECT * FROM upload_drafts WHERE token = ? AND slot_id = ? AND user_id = ?')
    .get(token, slotId, userId);
  if (!row || Date.now() - Date.parse(row.created_at) > 3600_000) throw fail(409, '待上传文件已失效，请重新选择文件');
  return row;
}
function checkRevision(slot, revision) {
  if (!Number.isSafeInteger(revision) || revision !== slot.revision) {
    throw fail(409, '这个槽位已被更新，请刷新并重新选择文件，避免覆盖他人的修改');
  }
}
export function activateDraft(db, draft, parsed, revision, event) {
  return transaction(db, () => {
    const slot = requireSlot(db, draft.slot_id);
    checkRevision(slot, revision);
    if (draft.base_revision !== revision) throw fail(409, '上传期间文件已变化，请重新上传');
    if (!db.prepare('SELECT token FROM upload_drafts WHERE token = ?').get(draft.token)) throw fail(409, '这个上传已完成或失效');
    const id = randomUUID(); const now = new Date().toISOString();
    db.prepare('INSERT INTO file_versions VALUES (?,?,?,?,?,?,?,?,?,?)').run(
      id, draft.slot_id, draft.filename, draft.content, JSON.stringify(parsed),
      JSON.stringify(parsed.selectedSheets), event.actor, now, parsed.records.length, reviewIssueCount(parsed.issues),
    );
    db.prepare('UPDATE file_slots SET current_version_id=?, revision=revision+1, updated_at=?, updated_by=? WHERE id=?')
      .run(id, now, event.actor, draft.slot_id);
    db.prepare('DELETE FROM upload_drafts WHERE token=?').run(draft.token);
    if (draft.slot_id === BUDGET_SLOT.id) setBudgetMonths(db, id, parsed);
    audit(db, { ...event, kind: 'operation', action: '上传并替换文件', target: draft.slot_id, outcome: 'success',
      details: { previousVersionId: slot.current_version_id, versionId: id, filename: draft.filename,
        recordCount: parsed.records.length, issueCount: reviewIssueCount(parsed.issues), selectedSheets: parsed.selectedSheets,
        ...(parsed.budgetOptions ? { budgetOptions: parsed.budgetOptions, months: parsed.months } : {}) } });
    return { slot: listSlots(db, ALL_SLOTS).find(s => s.id === draft.slot_id), version: { id } };
  });
}
export function listVersions(db, slotId) {
  const slot = requireSlot(db, slotId);
  return db.prepare(`SELECT v.id,v.filename,v.uploaded_by,v.uploaded_at,v.selected_sheets_json,
    COALESCE(c.record_count, v.record_count) AS record_count, COALESCE(c.issue_count, v.issue_count) AS issue_count,
    v.id = ? AS current FROM file_versions v
    LEFT JOIN file_parse_cache c ON c.version_id=v.id AND c.parser_version=?
    WHERE v.slot_id=? ORDER BY v.uploaded_at DESC, v.rowid DESC`)
    .all(slot.current_version_id, PARSER_VERSION, slotId).map(versionInfo);
}
export function getVersion(db, slotId, id) {
  requireSlot(db, slotId);
  const row = db.prepare('SELECT * FROM file_versions WHERE slot_id=? AND id=?').get(slotId, id);
  if (!row) throw fail(404, '文件版本不存在');
  return row;
}
const progressVersion = row => row ? ({ id: row.id, filename: row.filename, uploadedAt: row.uploaded_at, uploadedBy: row.uploaded_by }) : null;
function currentProgress(db) {
  const row = db.prepare(`SELECT v.*, COALESCE(c.parsed_json,v.parsed_json) AS effective_parsed_json
    FROM file_slots s JOIN file_versions v ON v.id=s.current_version_id
    LEFT JOIN file_parse_cache c ON c.version_id=v.id AND c.parser_version=? WHERE s.id='schedule'`).get(PARSER_VERSION);
  return { progress: row ? JSON.parse(row.effective_parsed_json).paymentProgress : null, source: progressVersion(row) };
}
export function versionDetails(db, slotId, id) {
  const row = getVersion(db, slotId, id);
  const cached = db.prepare('SELECT parsed_json,record_count,issue_count FROM file_parse_cache WHERE version_id=? AND parser_version=?')
    .get(id, PARSER_VERSION);
  const parsed = JSON.parse(cached?.parsed_json ?? row.parsed_json);
  if (['delivery', 'corporate_oa', 'monthly_budget'].includes(parsed.kind)) return {
    version: versionInfo({ ...row, ...cached, current: requireSlot(db, slotId).current_version_id === id }),
    kind: parsed.kind, selectedSheets: parsed.selectedSheets,
    records: parsed.records.map(r => ({ ...r, filename: row.filename, versionId: row.id, slotId })),
    issues: parsed.issues.map(i => ({ ...i, versionId: row.id, slotId })),
  };
  const context = slotId === 'schedule' ? { progress: parsed.paymentProgress, source: progressVersion(row) } :
    parsed.kind === 'archive' ? { progress: null, source: null } : currentProgress(db);
  const resolved = resolveProgressPayments(parsed.records.map(r => ({ ...r, filename: row.filename, versionId: row.id, slotId })), context.progress, context.source);
  return { version: versionInfo({ ...row, ...cached, current: requireSlot(db, slotId).current_version_id === id }),
    ...(parsed.kind === 'archive' ? { kind: parsed.kind, sheets: parsed.sheets, selectedSheets: parsed.selectedSheets } : {}),
    progressSource: context.source, progressScope: slotId === 'schedule' ? 'self' : 'current',
    records: resolved.records,
    issues: [...filterProgressOverriddenIssues(parsed.issues, resolved.records).map(i => ({ ...i, versionId: row.id, slotId })), ...resolved.issues] };
}
export function restoreVersion(db, slotId, id, revision, event) {
  return transaction(db, () => {
    const slot = requireSlot(db, slotId); checkRevision(slot, revision);
    const version = getVersion(db, slotId, id);
    if (slot.current_version_id === id) throw fail(400, '该版本已经是当前有效版本');
    db.prepare('UPDATE file_slots SET current_version_id=?,revision=revision+1,updated_at=?,updated_by=? WHERE id=?')
      .run(id, new Date().toISOString(), event.actor, slotId);
    if (slotId === BUDGET_SLOT.id) setBudgetMonths(db, id, JSON.parse(version.parsed_json));
    audit(db, { ...event, kind: 'operation', action: '恢复历史版本', target: slotId, outcome: 'success',
      details: { previousVersionId: slot.current_version_id, versionId: id } });
    return { slot: listSlots(db, ALL_SLOTS).find(s => s.id === slotId) };
  });
}
function activeSourceData(db) {
  const records = []; const issues = [];
  for (const row of db.prepare(`SELECT v.id,v.slot_id,v.filename,COALESCE(c.parsed_json,v.parsed_json) AS parsed_json FROM file_slots s
    JOIN file_versions v ON v.id=s.current_version_id
    LEFT JOIN file_parse_cache c ON c.version_id=v.id AND c.parser_version=?
    WHERE s.id IN (${SLOTS.map(() => '?').join(',')}) ORDER BY s.rowid`).all(PARSER_VERSION, ...SLOTS.map(slot => slot.id))) {
    const parsed = JSON.parse(row.parsed_json);
    records.push(...parsed.records.map(r => ({ ...r, slotId: row.slot_id, versionId: row.id, filename: row.filename })));
    issues.push(...parsed.issues.map(i => ({ ...i, slotId: row.slot_id, versionId: row.id })));
  }
  return { records, issues };
}
function manualCalculationData(db, fileBudgets = activeBudgetRecords(db)) {
  const { records, issues } = activeSourceData(db);
  const manual = materializeManualEstimates(readManualEstimates(db), manualSourceContext(records, fileBudgets));
  // Explicit extra monthly budgets join after reconciliation, outside existing allowances and merge candidates.
  const additional = manual.records.filter(record => record.category === 'monthly_budget');
  const source = [...records, ...manual.records.filter(record => record.category !== 'monthly_budget')];
  return { records, issues, fileBudgets, manual, source, additional, budgets: [...fileBudgets, ...manual.budgets] };
}
export function activeData(db, { includeBudget = true } = {}) {
  const { records, issues, fileBudgets, manual, source, additional, budgets } = manualCalculationData(db);
  const budget = includeBudget ? mergeMonthlyBudgets(source, budgets) : { records: source, issues: [], rows: [], suppressed: [] };
  if (includeBudget) budget.records.push(...additional);
  const context = currentProgress(db);
  const resolved = resolveProgressPayments(budget.records, context.progress, context.source);
  const retained = new Set(budget.records.map(r => r.key));
  const slots = listSlots(db);
  if (includeBudget && fileBudgets.length) slots.push(...listSlots(db, [BUDGET_SLOT]));
  return { records: resolved.records, issues: [...filterProgressOverriddenIssues(issues.filter(i => !i.recordKey || retained.has(i.recordKey)), budget.records), ...manual.issues, ...budget.issues, ...resolved.issues], slots,
    manualUpdatedAt: manual.rows.map(row => row.updatedAt).sort().at(-1),
    manualEstimates: manual.rows.map(row => {
      const pool = budget.rows.find(b => b.manualEstimate && b.month === row.month && b.category === row.category);
      return { ...row, ...(pool?.budgetUsage ? { budgetUsage: pool.budgetUsage } : {}) };
    }),
    budgetReconciliation: budget.rows.filter(row => !row.manualEstimate), budgetSuppressed: budget.suppressed };
}

function setBudgetMonths(db, versionId, parsed) {
  const update = db.prepare('INSERT INTO monthly_budget_versions VALUES (?,?) ON CONFLICT(month) DO UPDATE SET version_id=excluded.version_id');
  for (const month of parsed.months) update.run(month, versionId);
}
export function budgetMonthVersions(db) {
  return db.prepare(`SELECT m.month,v.id AS versionId,v.filename,v.uploaded_at AS uploadedAt
    FROM monthly_budget_versions m JOIN file_versions v ON v.id=m.version_id ORDER BY m.month DESC`).all();
}
function activeBudgetRecords(db) {
  const records = [];
  const decisions = new Map(db.prepare('SELECT version_id,row_key,decision_json FROM monthly_budget_decisions').all()
    .map(d => [`${d.version_id}:${d.row_key}`, JSON.parse(d.decision_json)]));
  const usageDecisions = new Map();
  for (const d of db.prepare('SELECT version_id,row_key,decision_json FROM monthly_budget_usage_decisions').all()) {
    const key = `${d.version_id}:${d.row_key}`;
    if (!usageDecisions.has(key)) usageDecisions.set(key, []);
    usageDecisions.get(key).push(JSON.parse(d.decision_json));
  }
  for (const row of db.prepare(`SELECT v.*,group_concat(m.month) AS active_months,COALESCE(c.parsed_json,v.parsed_json) AS effective_parsed_json
    FROM monthly_budget_versions m JOIN file_versions v ON v.id=m.version_id
    LEFT JOIN file_parse_cache c ON c.version_id=v.id AND c.parser_version=? GROUP BY v.id`).all(PARSER_VERSION)) {
    const original = JSON.parse(row.parsed_json), parsed = JSON.parse(row.effective_parsed_json), months = new Set(row.active_months.split(','));
    records.push(...parsed.records.filter(r => months.has(r.plans[0].month)).map(r => ({ ...r, budgetRowKey: r.key, key: `${row.id}:${r.key}`,
      filename: row.filename, versionId: row.id, budgetOptions: original.budgetOptions || {},
      manualDecision: decisions.get(`${row.id}:${r.key}`) || null,
      usageDecisions: usageDecisions.get(`${row.id}:${r.key}`) || [],
      budgetIssues: parsed.issues.filter(i => i.recordKey === r.key).map(i => ({ ...i, recordKey: `${row.id}:${r.key}`, filename: row.filename, versionId: row.id })) })));
  }
  return records;
}
export function budgetSourceRevision(db) { return JSON.stringify([...listSlots(db).map(s => [s.id, s.revision]), manualRevision(db)]); }
export function budgetDecisionRevision(db) { return JSON.stringify([PARSER_VERSION, ...listSlots(db, [...SLOTS, BUDGET_SLOT]).map(s => [s.id, s.revision]), manualRevision(db)]); }
export function budgetDecisionContext(db) {
  return { revision: budgetDecisionRevision(db), candidates: budgetTargets(activeData(db, { includeBudget: false }).records) };
}

export function manualEstimates(db) {
  return { rows: activeData(db).manualEstimates, revision: budgetDecisionRevision(db) };
}

export function saveManualEstimate(db, body, event) {
  const input = validateManualInput(body);
  return transaction(db, () => {
    if (input.revision !== budgetDecisionRevision(db)) throw fail(409, '底表、预算或人工预估已变化，请刷新后重新保存。');
    const before = activeData(db);
    const previous = db.prepare('SELECT * FROM manual_estimates WHERE month=? AND category=?').get(input.month, input.category);
    if (input.mode !== 'save' && !previous) throw fail(404, '未找到这笔人工预估。');
    if (input.mode === 'reconfirm' && !previous.active) throw fail(409, '该人工预估已撤销，请修改金额后重新保存。');
    const calculationMode = input.mode === 'save' ? input.calculationMode : previous.calculation_mode;
    const context = manualSourceContext(activeSourceData(db).records, activeBudgetRecords(db));
    if (input.mode !== 'revoke' && calculationMode === 'allowance' && context.hasPool(input.month)) {
      throw fail(409, '该月已有文件综合预算额度，请在文件管理中查看，不可重复增加人工额度。');
    }
    const amountCents = input.mode === 'save' ? input.amountCents : previous.amount_cents;
    const notes = input.mode === 'save' ? input.notes || '' : previous.notes;
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO manual_estimates (month,category,amount_cents,notes,active,source_fingerprint,revision,updated_at,updated_by,calculation_mode)
      VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(month,category) DO UPDATE SET amount_cents=excluded.amount_cents,notes=excluded.notes,
      active=excluded.active,source_fingerprint=excluded.source_fingerprint,revision=excluded.revision,
      updated_at=excluded.updated_at,updated_by=excluded.updated_by,calculation_mode=excluded.calculation_mode`).run(input.month, input.category, amountCents,
      notes, input.mode === 'revoke' ? 0 : 1, context.fingerprint(input.month, input.category), (previous?.revision || 0) + 1, now, event.actor, calculationMode);
    const after = activeData(db);
    const current = after.manualEstimates.find(row => row.month === input.month && row.category === input.category);
    audit(db, { ...event, kind: 'operation', action: ({ save: '保存人工预估', reconfirm: '重新确认人工预估', revoke: '撤销人工预估' })[input.mode],
      target: `manual:${input.month}:${input.category}`, outcome: 'success',
      details: { previous: previous ? { amountCents: previous.amount_cents, notes: previous.notes, active: Boolean(previous.active), calculationMode: previous.calculation_mode,
        updatedAt: previous.updated_at, updatedBy: previous.updated_by } : null, current,
        impacts: budgetImpacts(before.records, after.records, input.month) } });
    return { rows: after.manualEstimates, revision: budgetDecisionRevision(db) };
  });
}

function budgetImpacts(before, after, scopeMonth) {
  const totals = records => {
    const amounts = new Map();
    for (const record of records.filter(r => !isLedgerPayerExcluded(r.payer))) for (const plan of record.plans) {
      const month = plan.month || 'pending', current = amounts.has(month) ? amounts.get(month) : 0;
      if (current !== null && Number.isSafeInteger(plan.amountCents) && !Number.isSafeInteger(current + plan.amountCents)) throw fail(422, '汇总金额超过可安全计算范围。');
      amounts.set(month, current === null || !Number.isSafeInteger(plan.amountCents) ? null : current + plan.amountCents);
    }
    return amounts;
  };
  const oldAmounts = totals(before), newAmounts = totals(after);
  return [...new Set([...oldAmounts.keys(), ...newAmounts.keys(), scopeMonth])].sort().map(month => ({ month,
    beforeCents: oldAmounts.has(month) ? oldAmounts.get(month) : 0, afterCents: newAmounts.has(month) ? newAmounts.get(month) : 0 }))
    .filter(item => item.beforeCents !== item.afterCents || item.month === scopeMonth);
}

// Decisions are separate from the immutable workbook and apply only to its active month/row.
export function decideBudget(db, input, event, save = false) {
  const evaluate = () => {
    if (!input || typeof input.key !== 'string' || typeof input.revision !== 'string' || !['merge', 'separate', 'auto'].includes(input.mode)
      || (input.mode === 'merge' && typeof input.targetId !== 'string')) throw fail(400, '请选择有效的预算记录及处理方式。');
    if (input.revision !== budgetDecisionRevision(db)) throw fail(409, '预算、付款来源或合并结果已变化，请刷新后重新确认。');
    const { budgets, additional } = manualCalculationData(db), index = budgets.findIndex(b => !b.manualEstimate && b.key === input.key);
    if (index < 0) throw fail(409, '此笔预算已被替换，请刷新后重新确认。');
    const original = budgets[index], source = activeData(db, { includeBudget: false }).records;
    if (input.mode === 'merge' && !budgetTargets(source).some(t => t.targetId === input.targetId)) throw fail(409, '所选付款来源已失效，请重新选择。');
    const previous = original.manualDecision;
    const decision = input.mode === 'auto' ? null : { mode: input.mode, targetId: input.mode === 'merge' ? input.targetId : null,
      budgetFingerprint: budgetFingerprint(original), actor: event.actor, updatedAt: new Date().toISOString() };
    const before = mergeMonthlyBudgets(source, budgets);
    budgets[index] = { ...original, manualDecision: decision };
    const after = mergeMonthlyBudgets(source, budgets), row = after.rows.find(r => r.key === input.key);
    if (input.mode === 'merge' && row.status !== 'matched') throw fail(409, row.message);
    const impacts = budgetImpacts([...before.records, ...additional], [...after.records, ...additional], row.month);
    if (save) {
      if (decision) db.prepare(`INSERT INTO monthly_budget_decisions VALUES (?,?,?) ON CONFLICT(version_id,row_key) DO UPDATE SET decision_json=excluded.decision_json`)
        .run(original.versionId, original.budgetRowKey, JSON.stringify(decision));
      else db.prepare('DELETE FROM monthly_budget_decisions WHERE version_id=? AND row_key=?').run(original.versionId, original.budgetRowKey);
      db.prepare('UPDATE file_slots SET revision=revision+1,updated_at=?,updated_by=? WHERE id=?').run(new Date().toISOString(), event.actor, BUDGET_SLOT.id);
      audit(db, { ...event, kind: 'operation', action: '确认月度预算合并', target: original.key, outcome: 'success',
        details: { versionId: original.versionId, month: row.month, supplier: row.supplier, previous, decision, impacts,
          result: row.status, matches: row.matches } });
    }
    return { row, impacts, ...(save ? { saved: true } : {}) };
  };
  return save ? transaction(db, evaluate) : evaluate();
}

export function decideBudgetUsage(db, input, event, save = false) {
  const evaluate = () => {
    if (!input || Object.keys(input).some(key => !['key', 'revision', 'targetId', 'mode', 'reason'].includes(key))
      || typeof input.key !== 'string' || typeof input.revision !== 'string' || typeof input.targetId !== 'string'
      || !['deduct', 'auto'].includes(input.mode) || (input.reason !== undefined && typeof input.reason !== 'string')
      || (input.reason?.length || 0) > 500 || (input.mode === 'deduct' && !input.reason?.trim())) throw fail(400, '请选择付款明细并填写扣除原因（最多500字）。');
    if (input.revision !== budgetDecisionRevision(db)) throw fail(409, '预算、付款来源或扣除结果已变化，请刷新后重新确认。');
    const { budgets, additional } = manualCalculationData(db), index = budgets.findIndex(row => !row.manualEstimate && row.key === input.key);
    if (index < 0) throw fail(409, '此笔预算已被替换，请刷新后重新确认。');
    const original = budgets[index], source = activeData(db, { includeBudget: false }).records;
    const before = mergeMonthlyBudgets(source, budgets), beforeRow = before.rows.find(row => row.key === input.key);
    const detail = beforeRow.budgetUsage?.details.find(item => item.targetId === input.targetId);
    const previous = original.usageDecisions.find(item => item.targetId === input.targetId);
    if (input.mode === 'deduct' && (!detail?.canDeduct || previous)) throw fail(409, '此明细不能手动扣除，可能已占用、已列入预算或来源已变化，请刷新核对。');
    if (input.mode === 'auto' && !previous) throw fail(409, '该明细没有可撤销的手动扣除，请刷新核对。');
    const decision = input.mode === 'auto' ? null : {
      targetId: input.targetId, budgetFingerprint: budgetFingerprint(original), reason: input.reason.trim(),
      actor: event.actor, updatedAt: new Date().toISOString(),
      target: Object.fromEntries(['targetId', 'key', 'supplier', 'payer', 'summary', 'flowCode', 'month', 'amountCents', 'location', 'category'].map(key => [key, detail[key]])),
    };
    budgets[index] = { ...original, usageDecisions: [...original.usageDecisions.filter(item => item.targetId !== input.targetId), ...(decision ? [decision] : [])] };
    const after = mergeMonthlyBudgets(source, budgets), row = after.rows.find(item => item.key === input.key);
    const afterDetail = row.budgetUsage?.details.find(item => item.targetId === input.targetId);
    if (decision && (!afterDetail?.manualDeduction || afterDetail.deductionStale || afterDetail.status !== 'occupied')) throw fail(409, '此明细扣除条件已变化，请刷新核对。');
    const impacts = budgetImpacts([...before.records, ...additional], [...after.records, ...additional], row.month);
    if (save) {
      if (decision) db.prepare(`INSERT INTO monthly_budget_usage_decisions VALUES (?,?,?,?) ON CONFLICT(version_id,row_key,target_id) DO UPDATE SET decision_json=excluded.decision_json`)
        .run(original.versionId, original.budgetRowKey, input.targetId, JSON.stringify(decision));
      else db.prepare('DELETE FROM monthly_budget_usage_decisions WHERE version_id=? AND row_key=? AND target_id=?').run(original.versionId, original.budgetRowKey, input.targetId);
      db.prepare('UPDATE file_slots SET revision=revision+1,updated_at=?,updated_by=? WHERE id=?').run(new Date().toISOString(), event.actor, BUDGET_SLOT.id);
      audit(db, { ...event, kind: 'operation', action: decision ? '手动扣除综合预算额度' : '撤销综合预算手动扣除', target: original.key, outcome: 'success',
        details: { versionId: original.versionId, month: row.month, reason: input.reason?.trim() || '', previous, decision, impacts } });
    }
    return { row, beforeUsage: beforeRow.budgetUsage || null, afterUsage: row.budgetUsage || null, impacts, ...(save ? { saved: true } : {}) };
  };
  return save ? transaction(db, evaluate) : evaluate();
}
export function previewBudget(db, parsed) {
  const incoming = parsed.records.map(r => ({ ...r, budgetOptions: parsed.budgetOptions || {} }));
  const incomingMonths = new Set(incoming.flatMap(row => row.plans.map(plan => plan.month)));
  const { source, manual, additional } = manualCalculationData(db, [...activeBudgetRecords(db).filter(row => !incomingMonths.has(row.plans[0].month)), ...incoming]);
  const result = mergeMonthlyBudgets(source, [...incoming, ...manual.budgets]);
  return { ...result, records: [...result.records, ...additional], rows: result.rows.filter(row => !row.manualEstimate) };
}

export function activeSlotData(db, slotId) {
  const row = db.prepare(`SELECT v.*, COALESCE(c.parsed_json,v.parsed_json) AS effective_parsed_json FROM file_slots s
    JOIN file_versions v ON v.id=s.current_version_id
    LEFT JOIN file_parse_cache c ON c.version_id=v.id AND c.parser_version=? WHERE s.id=?`).get(PARSER_VERSION, slotId);
  if (!row) return { records: [], issues: [], version: null };
  const parsed = JSON.parse(row.effective_parsed_json);
  return { ...parsed, records: parsed.records.map(r => ({ ...r, filename: row.filename, versionId: row.id })),
    version: { id: row.id, filename: row.filename, uploadedAt: row.uploaded_at } };
}
