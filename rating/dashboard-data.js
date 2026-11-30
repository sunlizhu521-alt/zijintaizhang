export function ratingRows(board, { month, period, model, grade = '' }) {
  const rows = period === 'month' ? (board?.monthly || []).filter(row => row.month === month) : (board?.periods || []).filter(row => row.period === period);
  return rows.filter(row => (row.model || 'legacy') === model && (!grade || row.grade === grade));
}

export function hasRating(row) {
  return Number.isFinite(row?.total) || Object.values(row?.normalizedItemScores || {}).some(Number.isFinite);
}
