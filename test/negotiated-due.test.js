import test from 'node:test';
import assert from 'node:assert/strict';
import { reminderDue } from '../server/negotiated-due.js';

const december = { month: '2026-12', amountCents: 123450, unpaidCents: 85000 };
const january = { month: '2027-01', amountCents: 32100 };
const schedule = text => ({
  slotId: 'schedule', category: 'negotiated', dueDate: '2026-10-01',
  raw: { 谈判明细: text }, plans: [december, january]
});
const agreed = date => ({ date, source: '谈判明细', reason: '' });
const original = date => ({ date, source: '原应付日', reason: '' });

test('谈判表两类按计划年月识别无年份分期，金额核对整期而非未付余额', () => {
  for (const category of ['negotiated', 'negotiated_normal']) {
    const record = { ...schedule('1、11月20日－100\n2、12月25日－1,234.50\n3、1月6日-321.0'), category };
    assert.deepEqual(reminderDue(record, december), agreed('2026-12-25'));
    assert.deepEqual(reminderDue(record, january), agreed('2027-01-06'));
  }
});

test('明确的日期可不附金额，单笔明确写出跨年改期时保留新日期', () => {
  assert.deepEqual(reminderDue(schedule('12月25日另行支付'), december), agreed('2026-12-25'));
  assert.deepEqual(reminderDue(schedule('12月25日 1234.50'), december), agreed('2026-12-25'));
  assert.deepEqual(reminderDue(schedule('2026-12-05；2027年1月8日'), december), agreed('2026-12-05'));
  const single = { ...schedule('2027年1月5日-1234.50元'), plans: [december] };
  assert.deepEqual(reminderDue(single, december), agreed('2027-01-05'));
});

test('同月多日只暂停该月，不把缺少年份的日期同时分配给不同年份', () => {
  const record = schedule('12月3日-1000\n12月8日-234.50\n1月10日-321');
  assert.ok(reminderDue(record, december).reason);
  assert.deepEqual(reminderDue(record, january), agreed('2027-01-10'));
  const crossYear = { ...schedule('12月5日'), plans: [december, { ...december, month: '2027-12' }] };
  assert.match(reminderDue(crossYear, december).reason, /年份/);
});

test('无谈判日期取原应付日，申请日期、付款批注和预估时间不得替代应付日', () => {
  const record = { ...schedule('分批处理'), applicationDates: ['2026-12-01'], notes: '申请日期：12月5日' };
  assert.deepEqual(reminderDue(record, { ...december, sourceComment: '付款时间：12月3日' }), original('2026-10-01'));
  const normal = { ...schedule('12月25日'), category: 'normal' };
  assert.deepEqual(reminderDue(normal, december), original('2026-10-01'));
  assert.deepEqual(reminderDue({ ...normal, category: 'normal_unreconciled' }, december), original(null));
  assert.deepEqual(reminderDue({ ...normal, slotId: 'shipment' }, december), original(null));
  assert.deepEqual(reminderDue({ ...normal, manualEstimate: true }, december), original(null));
  assert.deepEqual(reminderDue({ ...schedule(''), dueDate: '2026-12' }, december), original(null));
});

test('日期、批次或金额不明确时单列核对，不回退早于约定日的原应付时间', () => {
  for (const text of ['12月7日－234.50\n12月25日-1000', '12月25日-1234.49', '12月25日-0',
    '12月25日-1,23.45', '12月25日-1234.501', '12月25日-待核对', '12月32日', '12月下旬', '12月底',
    '12月25日或26日', '2025年12月25日', '1月6日', '另行延期']) {
    const result = reminderDue(schedule(text), december);
    assert.equal(result.source, '谈判明细', text);
    assert.equal(result.date, null, text);
    assert.ok(result.reason, text);
  }
  assert.ok(reminderDue(schedule('12月25日'), { ...december, month: null }).reason);
  assert.ok(reminderDue(schedule('12月25日-1234.50'), { ...december, amountCents: null }).reason);
  assert.ok(reminderDue(schedule('2月29日'), { month: '2027-02' }).reason);
  assert.deepEqual(reminderDue(schedule('2月29日-0'), { month: '2028-02', amountCents: 0 }), agreed('2028-02-29'));
});
