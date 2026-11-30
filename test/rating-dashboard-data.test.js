import test from 'node:test';
import assert from 'node:assert/strict';
import { hasRating, ratingRows } from '../rating/dashboard-data.js';

test('有效评分包含0分和部分项目，空白、非法分数和未评分不算数据', () => {
  for (const total of [0, 12.5, 30]) assert.equal(hasRating({ total }), true);
  assert.equal(hasRating({ total: null, normalizedItemScores: { a: null, b: 0 } }), true);
  assert.equal(hasRating({ total: 15, normalizedItemScores: { a: null } }), true, '跨版本没有共同项目时仍保留已评总分');
  for (const value of [null, undefined, '', '0', NaN, Infinity]) assert.equal(hasRating({ total: value, normalizedItemScores: { a: value } }), false);
  assert.equal(hasRating({}), false); assert.equal(hasRating(null), false);
});

test('供应商范围按当前月份和评分口径筛选，汇总未评分行保留供统计，筛选器只取已评分行', () => {
  const monthly = [
    { supplierId: 'zero', month: '2026-11', model: 'ds', total: 0 },
    { supplierId: 'pending', month: '2026-11', model: 'ds', total: null },
    { supplierId: 'old-month', month: '2026-10', model: 'ds', total: 28 },
    { supplierId: 'legacy', month: '2026-11', total: 80, grade: 'B' }
  ];
  const before = structuredClone(monthly), rows = ratingRows({ monthly }, { month: '2026-11', period: 'month', model: 'ds' });
  assert.deepEqual(rows.map(row => row.supplierId), ['zero', 'pending']);
  assert.deepEqual(rows.filter(hasRating).map(row => row.supplierId), ['zero']);
  assert.deepEqual(ratingRows({ monthly }, { month: '2026-11', period: 'month', model: 'legacy', grade: 'B' }).map(row => row.supplierId), ['legacy']);
  assert.deepEqual(ratingRows({ monthly }, { month: '2026-11', period: 'month', model: 'legacy', grade: 'A' }), []);
  assert.deepEqual(monthly, before);
});

test('季度年度使用对应期间结果，不借用其他月份或不同评分口径，空数据安全显示', () => {
  const board = { monthly: [{ supplierId: 'month-only', month: '2026-11', model: 'ds', total: 20 }], periods: [
    { supplierId: 'q4', period: 'Q4', model: 'ds', total: 0 },
    { supplierId: 'q3', period: 'Q3', model: 'ds', total: 26 },
    { supplierId: 'year', period: 'year', model: 'ds', total: 21 },
    { supplierId: 'legacy', period: 'Q4', model: 'legacy', total: 80, grade: 'B' }
  ] };
  assert.deepEqual(ratingRows(board, { period: 'Q4', model: 'ds' }).filter(hasRating).map(row => row.supplierId), ['q4']);
  assert.deepEqual(ratingRows(board, { period: 'year', model: 'ds' }).map(row => row.supplierId), ['year']);
  assert.deepEqual(ratingRows(null, { period: 'month', model: 'ds' }), []);
  assert.deepEqual(ratingRows({}, { period: 'year', model: 'legacy' }), []);
});
