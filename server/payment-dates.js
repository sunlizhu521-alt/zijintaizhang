export const beijingDate = (now = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);

export function parseDate(value, date1904 = false) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0 || value > 2958465) return null;
    const serial = Math.floor(value);
    const epoch = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, serial < 60 ? 31 : 30);
    value = new Date(epoch + serial * 86400000);
  }
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) return null;
    const date = value.toISOString().slice(0, 10);
    return { date, month: date.slice(0, 7) };
  }
  const input = String(value).normalize('NFKC').trim().replace(/[ T]\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z?$/, '');
  const text = input.replace(/\s+/g, '');
  if (/^\d{5}(?:\.\d+)?$/.test(text)) return parseDate(Number(text), date1904);
  const match = text.match(/^(\d{4})[年/.-](\d{1,2})(?:[月/.-](\d{1,2}))?(?:日|月)?(?:周)?(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z?)?$/);
  if (!match) return null;
  const year = Number(match[1]), month = Number(match[2]), day = match[3] ? Number(match[3]) : 1;
  if (year < 1900 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  const monthText = `${year}-${String(month).padStart(2, '0')}`;
  return { date: match[3] ? `${monthText}-${String(day).padStart(2, '0')}` : monthText, month: monthText };
}

// 未完成对账的 dueDate 是预估时间，只有原始应付列可以用于到期判断。
export function originalDueDate(record) {
  if (record.slotId !== 'schedule' || record.manualEstimate || !['normal', 'normal_unreconciled', 'negotiated', 'negotiated_normal'].includes(record.category)) return null;
  const value = record.category === 'normal_unreconciled'
    ? Object.entries(record.raw ?? {}).find(([name]) => name.replace(/\s+/g, '') === '应付时间')?.[1]
    : record.dueDate;
  const date = parseDate(value, record.date1904)?.date;
  return date?.length === 10 && date >= '1900-01-01' ? date : null;
}

export function unpaidByDate(record, plan, today) {
  return !String(record.flowCode ?? '').replace(/\s+/g, '').includes('不支付') &&
    plan.paidCents != null && plan.unpaidCents > 0 && (!plan.month || plan.month <= today.slice(0, 7));
}
