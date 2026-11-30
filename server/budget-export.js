import ExcelJS from 'exceljs';
import { makeSheet } from './exports.js';

export async function budgetExport(data) {
  const book = new ExcelJS.Workbook();
  makeSheet(book, '月度预算合并明细', [['月份', 'month'], ['供应商', 'supplier', 36], ['付款主体', 'payer'], ['摘要', 'summary', 40], ['金额（元）', 'amount'],
    ['合并结果', 'result'], ['处理说明', 'message', 55], ['包含本月三类预估', 'coverage'], ['预算原分类', 'budgetCategory', 30], ['计划付款时间', 'budgetPlannedDate'],
    ['预算文件', 'filename', 45], ['工作表', 'sourceSheet'], ['原始行', 'sourceRow'], ['现有记录位置及金额', 'matches', 70]], data.budgetReconciliation.map(r => ({ ...r,
      amount: r.amountCents / 100, result: ({ matched: '已合并', added: '预算补充', review: '待核对' })[r.status], coverage: r.coversForecast ? '是' : '否',
      matches: r.matches.map(m => `${m.location}；${m.month}；${m.payer}；${m.amountCents / 100}元`).join('\n') })));
  makeSheet(book, '综合预算已覆盖预估', [['月份', 'month'], ['供应商', 'supplier', 36], ['金额（元）', 'amount'], ['原表位置', 'location', 60], ['说明', 'message', 50]],
    data.budgetSuppressed.map(r => ({ ...r, amount: r.amountCents / 100 })));
  return book.xlsx.writeBuffer();
}
