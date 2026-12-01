import ExcelJS from 'exceljs';
import { makeSheet } from './exports.js';
import { CATEGORIES } from '../shared/constants.js';

const amount = cents => cents == null ? '待核对' : cents / 100;
const usageLabels = { occupied: '预算外占用', listed: '预算已列明', review: '待核对', excluded: '不占用' };

export async function budgetExport(data) {
  const book = new ExcelJS.Workbook();
  makeSheet(book, '月度预算合并明细', [['月份', 'month'], ['供应商', 'supplier', 36], ['付款主体', 'payer'], ['摘要', 'summary', 40], ['金额（元）', 'amount'],
    ['合并结果', 'result'], ['处理说明', 'message', 55], ['本月预算外付款总额度', 'coverage'], ['预算原分类', 'budgetCategory', 30], ['计划付款时间', 'budgetPlannedDate'],
    ['预算文件', 'filename', 45], ['工作表', 'sourceSheet'], ['原始行', 'sourceRow'], ['现有记录位置及金额', 'matches', 70],
    ['人工处理', 'decision'], ['确认人', 'confirmedBy'], ['确认日期', 'confirmedDate']], data.budgetReconciliation.map(r => ({ ...r,
      amount: amount(r.amountCents), result: ({ matched: '已合并', added: '预算补充', review: '待核对' })[r.status], coverage: r.coversForecast ? '是' : '否',
      decision: r.decisionStale ? '来源变化，需重新确认' : ({ merge: '确认合并', separate: '不合并，单独计入' })[r.manualDecision?.mode] || '自动判断',
      confirmedBy: r.manualDecision?.actor || '', confirmedDate: r.manualDecision?.updatedAt ? new Date(r.manualDecision.updatedAt).toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' }) : '',
      matches: r.matches.map(m => `${m.location}；${m.month}；${m.payer}；${amount(m.amountCents)}元`).join('\n') })));
  const pools = data.budgetReconciliation.filter(row => row.budgetUsage);
  makeSheet(book, '综合预算使用情况', [['月份', 'month'], ['预算供应商', 'supplier', 36], ['预算总额（元）', 'budget'], ['已占用（元）', 'occupied'], ['其中手动扣除（元）', 'manual'],
    ['剩余额度（元）', 'remaining'], ['超预算（元）', 'overrun'], ['待核对笔数', 'reviewCount'], ['说明', 'message', 70], ['预算文件', 'filename', 45], ['预算位置', 'location', 40]],
    pools.map(row => ({ ...row, budget: amount(row.budgetUsage.budgetCents), occupied: amount(row.budgetUsage.occupiedCents), manual: amount(row.budgetUsage.manualCents || 0),
      remaining: amount(row.budgetUsage.remainingCents), overrun: amount(row.budgetUsage.overrunCents), reviewCount: row.budgetUsage.reviewCount,
      message: `原预算保留；同月预算外付款占用额度，预算已列明的不占用。汇总按实际明细加剩余额度计算。${row.budgetUsage.reviewCount ? '待核对金额暂不占用，剩余额度需确认。' : ''}`,
      location: `${row.sourceSheet} 第${row.sourceRow}行` })));
  makeSheet(book, '预算额度核对明细', [['预算月份', 'budgetMonth'], ['预算供应商', 'budgetSupplier', 36], ['判断结果', 'result'], ['供应商', 'supplier', 36],
    ['付款主体', 'payer'], ['类别', 'category', 30], ['付款月份', 'month'], ['金额（元）', 'amount'], ['摘要', 'summary', 40], ['付款OA号', 'flowCode', 30],
    ['判断依据', 'reason', 60], ['原表位置', 'location', 60], ['手动扣除状态', 'manualStatus'], ['手动扣除金额（元）', 'manualAmount'],
    ['手动扣除原因', 'manualReason', 50], ['操作人', 'manualActor'], ['操作日期', 'manualDate']], pools.flatMap(row => row.budgetUsage.details.map(detail => ({ ...detail,
      budgetMonth: row.month, budgetSupplier: row.supplier, result: usageLabels[detail.status] || detail.status,
      category: CATEGORIES[detail.category] || detail.category, amount: amount(detail.amountCents),
      manualStatus: detail.manualDeduction ? detail.deductionStale ? '已失效，未扣除' : '已手动扣除' : '',
      manualAmount: detail.manualDeduction && !detail.deductionStale ? amount(detail.amountCents) : 0,
      manualReason: detail.manualDeduction?.reason || '', manualActor: detail.manualDeduction?.actor || '',
      manualDate: detail.manualDeduction?.updatedAt ? new Date(detail.manualDeduction.updatedAt).toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' }) : '' }))));
  book.eachSheet(sheet => sheet.eachRow(row => row.eachCell(cell => { if (typeof cell.value === 'number') cell.numFmt = '0.00'; })));
  return book.xlsx.writeBuffer();
}
