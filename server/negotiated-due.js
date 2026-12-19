import { originalDueDate, parseDate } from './payment-dates.js';

const review = reason => ({ date: null, source: '谈判明细', reason });
const dateLine = /^(?:(\d{4})[年./-])?(\d{1,2})[月./-](\d{1,2})(?!\d)[日号]?(.*)$/;
const amount = /^(?:[-—–:])?(?:支付|付款|付)?[¥￥]?((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?)元?$/;

// 仅核对谈判明细中的本期金额。部分已付时，约定金额仍与整期计划比较。
function matchesAmount(tail, plan) {
  if (!tail || /^(?:另行)?(?:支付|付款|付)$/.test(tail)) return true;
  const match = tail.match(amount);
  if (!match) return false;
  const [whole, fraction = ''] = match[1].replaceAll(',', '').split('.');
  return Number.isSafeInteger(plan.amountCents) && Number(whole + fraction.padEnd(2, '0')) === plan.amountCents;
}

export function reminderDue(record, plan) {
  const original = { date: originalDueDate(record), source: '原应付日', reason: '' };
  if (record.slotId !== 'schedule' || record.manualEstimate ||
      !['negotiated', 'negotiated_normal'].includes(record.category)) return original;

  const detail = Object.entries(record.raw ?? {}).find(([name]) => name.replace(/\s+/g, '') === '谈判明细')?.[1];
  const entries = [];
  for (const line of String(detail ?? '').normalize('NFKC').split(/[\r\n;]+/)) {
    const text = line.replace(/\s+/g, '').replace(/^\d+、/, '').replace(/。$/, '');
    if (!text) continue;
    const match = text.match(dateLine);
    if (!match) {
      if (/\d[年月日号./-]|月[初中底末]|年底|下周|次月|待定|待核对|延期|暂缓/.test(text)) return review('谈判日期不明确，请核对约定付款日。');
      continue;
    }
    const [, year, month, day, tail] = match;
    entries.push({ year, month: month.padStart(2, '0'), day, tail });
  }
  if (!entries.length) return original;

  // 只有单笔、单条且写明年份的改期可直接跨月；分期须唯一对应计划月。
  const single = entries.length === 1 && entries[0].year && (record.plans?.length ?? 1) === 1;
  const matches = single ? entries : entries.filter(({ year, month }) =>
    /^\d{4}-\d{2}$/.test(plan.month) && month === plan.month.slice(5) && (!year || year === plan.month.slice(0, 4)));
  if (!matches.length) return review('谈判日期无法对应计划月份，请核对年月。');
  if (matches.length > 1) return review('当月有多笔谈判安排，请核对每笔付款日。');
  const { year, month, day, tail } = matches[0];
  if (!year && record.plans?.some(p => p.month && p.month !== plan.month && p.month.slice(5) === month)) {
    return review('多个年份有同月分期，请核对谈判日期的年份。');
  }
  const date = parseDate(`${year || plan.month.slice(0, 4)}-${month}-${day}`)?.date;
  if (!date) return review('谈判日期无效，请核对年月日。');
  if (/\d[年月日号]|待定|延期|暂缓/.test(tail)) return review('谈判日期不明确，请核对约定付款日。');
  if (!matchesAmount(tail, plan)) return review('谈判金额不明确或与当月计划金额不符，请核对。');
  return { date, source: '谈判明细', reason: '' };
}
