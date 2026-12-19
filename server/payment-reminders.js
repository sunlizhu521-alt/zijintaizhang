import { oaFlowKey } from './oa-parser.js';
import { isLedgerPayerExcluded } from './dashboard.js';
import { originalDueDate, unpaidByDate } from './payment-dates.js';
import { reminderDue } from './negotiated-due.js';

const clean = value => String(value ?? '').replace(/[\s\u0000-\u001f]+/g, ' ').replaceAll('@', '＠').trim();
const amount = cents => `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`;

// A prior cashier signature on a negotiated OA may only cover an earlier installment.
function paymentConflict(record, plan, oa) {
  if (plan.paidCents == null || plan.unpaidCents == null) return '当期付款金额待核对';
  if (oa?.conflict) return '同一 OA 存在不同记录';
  if (record.category === 'negotiated') return '';
  if (oa?.paymentDate) return 'OA 已有出纳执行日期，付款进度仍计未付';
  if (record.settled === '是' || (record.paidCents > 0 && record.remainingCents === 0)) return '原表已结清或已付清，付款进度仍计未付';
  if (/冲突|缺少可用|未匹配流程号/.test(plan.paymentBasis || '')) return plan.paymentBasis;
  if (plan.paymentEvidence?.some(row => !['未付款', '未支付', '重新申请'].includes(clean(row.status)))) {
    return plan.paymentBasis || '付款进度状态不明确，请核对是否已付款';
  }
  return '';
}

const ownerKey = name => name.normalize('NFKC').trim().replace(/\s+/g, ' ');

export function reminderMembers(input) {
  if (!Array.isArray(input) || !input.length || input.length > 500) return null;
  const names = new Set(), ids = new Set(), members = [];
  for (const member of input) {
    if (typeof member?.name !== 'string' || typeof member.userId !== 'string') return null;
    const name = ownerKey(member.name), userId = member.userId.trim();
    if (!name || name.length > 60 || /[@\p{Cc}\p{Cf}]/u.test(name) || /^(all|所有人|全员|跟单员未填)$/i.test(name) ||
        !/^[A-Za-z0-9_.-]{1,128}$/.test(userId) || /^all$/i.test(userId) || names.has(name) || ids.has(userId)) return null;
    names.add(name);
    ids.add(userId);
    members.push({ name, userId });
  }
  return members;
}

function messagesFor(rows, today, members) {
  const directory = new Map(members.map(({ name, userId }) => [name, userId]));
  const batches = [], notified = new Set(), recipients = new Set();
  let body = '';
  function flush() {
    if (!body) return;
    batches.push({ content: body, atUserIds: [...recipients] });
    for (const id of recipients) notified.add(id);
    recipients.clear();
    body = '';
  }
  for (const [index, row] of rows.entries()) {
    const id = directory.get(ownerKey(row.owner));
    const line = owner => `\n${index + 1}. ${row.supplier} · ${owner}\n${row.source} ${row.dueDate} · 未付 ${amount(row.unpaidCents)} 元\nOA ${row.flowCode} · ${row.currentNode}（${row.status}）\n`;
    // DingTalk expects the employee ID in the text as well as in the recipient list.
    const render = () => line(id && !notified.has(id) ? '@' + id + ' ' : row.owner);
    if (body && Buffer.byteLength(body + render()) > 3500) flush();
    row.mention = Boolean(id && !notified.has(id));
    row.mentionedEarlier = notified.has(id);
    if (row.mention) recipients.add(id);
    body += render();
  }
  flush();
  return batches.map(({ content, atUserIds }, i) => ({
    content: `付款进度提醒 · ${today} · 共 ${rows.length} 笔${batches.length > 1 ? `（${i + 1}/${batches.length}）` : ''}\n按最新上传的台账和 OA 文件统计${content}`,
    atUserIds,
  }));
}

export function paymentDigest(records, oaRecords, today, members = []) {
  const flows = new Map(oaRecords.filter(r => r.flowKey).map(r => [r.flowKey, r]));
  const rows = [], review = [];
  for (const record of records) {
    if (record.slotId !== 'schedule' || record.manualEstimate || isLedgerPayerExcluded(record.payer) ||
        oaFlowKey(record.flowCode).includes('不支付')) continue;
    const code = oaFlowKey(record.flowCode);
    const oa = flows.get(code);
    for (const plan of record.plans) {
      if (plan.month && plan.month > today.slice(0, 7)) continue;
      if (plan.unpaidCents != null && !unpaidByDate(record, plan, today)) continue;
      const due = reminderDue(record, plan);
      if (!due.date && !due.reason) {
        const rawDue = Object.entries(record.raw ?? {}).find(([key]) => /^应付[款]?时间$/.test(key.replace(/\s+/g, '')))?.[1];
        const value = rawDue ?? (record.category === 'normal_unreconciled' ? null : record.dueDate);
        if (/^[-—/／]*$/.test(clean(value))) continue;
        due.reason = '原应付时间不明确，请核对完整年月日。';
      }
      if (due.date > today) continue;
      const validFlow = /^[A-Z0-9_-]{6,}$/.test(code) && /\d{5}/.test(code);
      const row = {
        sourceSheet: record.sourceSheet, sourceRow: record.sourceRow, month: plan.month, source: due.source,
        dueDate: due.date, originalDueDate: originalDueDate(record), unpaidCents: plan.unpaidCents,
        supplier: clean(record.supplier), owner: clean(record.owner) || '跟单员未填',
        flowCode: validFlow ? clean(record.flowCode) : '无有效流程号',
        currentNode: clean(oa?.currentNode) || clean(record.currentNode) || '节点未提供',
        status: clean(oa?.status) || clean(record.status) || '状态未提供',
        nodeSource: clean(oa?.currentNode) ? '对公付款OA流程' : clean(record.currentNode) ? '付款节奏' : '无节点数据',
      };
      const reason = due.reason || paymentConflict(record, plan, oa);
      if (reason) review.push({ ...row, reason });
      else if ([row.supplier, row.flowCode, row.owner, row.currentNode, row.status].some(s => s.length > 150)) {
        review.push({ ...row, reason: '提醒字段过长，请核对原表' });
      } else rows.push(row);
    }
  }
  rows.sort((a,b) => a.dueDate.localeCompare(b.dueDate) || a.sourceRow - b.sourceRow);
  return { rows, review, messages: messagesFor(rows, today, reminderMembers(members) || []) };
}
