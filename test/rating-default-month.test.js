import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultRatingMonth } from '../shared/rating.js';

test('默认最新开放月份，不使用自然月，也不被更晚的已结月覆盖', () => {
  const months = [
    { month: '2026-10', status: 'open' },
    { month: '2026-12', status: 'closed' },
    { month: '2026-11', status: 'open' },
  ];
  const before = structuredClone(months);
  assert.equal(defaultRatingMonth(months), '2026-11');
  assert.equal(defaultRatingMonth([{ month: '2025-12', status: 'open' }]), '2025-12');
  assert.deepEqual(months, before);
});

test('无开放月份时默认最近已建立月份；没有可见月份时留空', () => {
  assert.equal(defaultRatingMonth([{ month: '2025-12', status: 'closed' }, { month: '2026-01', status: 'paused' }]), '2026-01');
  assert.equal(defaultRatingMonth([{ month: '2026-11', status: 'closed' }]), '2026-11');
  assert.equal(defaultRatingMonth([]), '');
});
