import ExcelJS from 'exceljs';
import { CATEGORIES } from '../shared/constants.js';
import { isInformationIssue } from '../shared/issue-level.js';
import { paymentReviewAmount, applicationReviewAmount } from '../shared/payment-detail-selection.js';
import { supplierRecordDetails } from '../shared/supplier-data.js';

export function overdueExport(summary) {
  if (!summary?.overdueOnly) return { dates: [], payments: [], notes: [] };
  const dates = [['原应付时间', 'originalDueDate', 20], ['超出天数', 'overdueDays']];
  return { dates, payments: [...dates, ['未付（元）', 'unpaid', 22], ['谈判明细', 'negotiation', 55]],
    notes: [{ name: '已过原应付日仍未付', value: `按北京时间 ${summary.asOfDate} 筛选，原应付日早于当天且仍有未付金额。\n排除未来月份分期。超出天数按原应付日计算，另有约定请对照谈判明细。` }] };
}

export function formatOverdueExport(book) {
  book.eachSheet(sheet => {
    sheet.eachRow(row => {
      for (const column of sheet.columns) {
        const cell = row.getCell(column.number);
        cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
        if (row.number > 1 && column.key === 'originalDueDate' && cell.value) {
          cell.value = new Date(cell.value);
          cell.numFmt = 'yyyy-mm-dd';
        } else if (typeof cell.value === 'string') {
          const lines = cell.value.split('\n').reduce((n, line) =>
            n + Math.max(1, Math.ceil(line.replace(/[^\x00-\x7f]/g, 'xx').length / (column.width - 2))), 0);
          row.height = Math.max(row.height, Math.min(409, lines * 16 + 4));
        }
      }
    });
  });
}

export const manualEstimateColumns = [['来源类型', 'entryType'], ['预估计入方式', 'manualMode'], ['预估录入人', 'manualUpdatedBy'], ['预估录入日期', 'manualDate'], ['人工预估备注', 'manualNotes', 50]];
export function manualEstimateFields(record) {
  return { entryType: record.manualEstimate ? '手动预估' : '上传文件',
    manualMode: record.manualEstimate ? (record.manualCalculationMode === 'allowance' ? '预算总额度' : '额外新增预估') : '',
    manualDate: record.manualUpdatedAt && Number.isFinite(Date.parse(record.manualUpdatedAt))
      ? new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(record.manualUpdatedAt)) : '' };
}

export function makeSheet(book, name, columns, rows) {
  const sheet = book.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 1 }] });
  sheet.columns = columns.map(([header, key, width = 18]) => ({ header, key, width }));
  rows.forEach(row => sheet.addRow(row));
  sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: Math.max(1, sheet.rowCount), column: columns.length } };
  sheet.eachRow({ includeEmpty: true }, (row, index) => {
    row.height = index === 1 ? 32 : 40;
    columns.forEach((_, i) => {
      const cell = row.getCell(i + 1);
      cell.font = { name: 'Microsoft YaHei', size: 10, bold: index === 1, color: { argb: 'FF243247' } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: index === 1 ? 'FFEAF0F5' : 'FFFFFFFF' } };
      cell.alignment = { horizontal: typeof cell.value === 'number' ? 'right' : 'center', vertical: 'middle', wrapText: true };
      const edge = { style: 'thin', color: { argb: 'FFD5DCE5' } };
      cell.border = { top: edge, right: edge, bottom: edge, left: edge };
      if (typeof cell.value === 'number') cell.numFmt = '0.00';
      if (typeof cell.value === 'string' && cell.value.length > 70) row.height = Math.min(180, Math.max(row.height, Math.ceil(cell.value.length / 30) * 15));
    });
  });
  return sheet;
}
export function writeAmountReviews(book, records, name = '金额待核对明细') {
  const amount = cents => cents == null ? '待核对' : cents / 100;
  const rows = records.flatMap(record => (record.selectedPlans || record.plans || []).flatMap(plan => {
    const paymentUnknown = plan.paidCents == null || plan.unpaidCents == null;
    const applicationUnknown = !paymentUnknown && (plan.appliedUnpaidCents == null || plan.unappliedUnpaidCents == null);
    if (!paymentUnknown && !applicationUnknown) return [];
    return [{ ...record, category: CATEGORIES[record.category], month: plan.month || '时间待定',
      reviewType: paymentUnknown ? '付款状态待核对' : '申请状态待核对',
      total: amount(plan.amountCents), paid: amount(plan.paidCents), unpaid: amount(plan.unpaidCents),
      paymentReview: amount(paymentReviewAmount(plan)), applicationReview: amount(applicationReviewAmount(plan)),
      reason: paymentUnknown ? plan.paymentBasis : plan.applicationBasis, sourceCell: plan.sourceCell }];
  }));
  makeSheet(book, name, [['月份', 'month'], ['供应商', 'supplier', 34], ['跟单员', 'owner'], ['付款主体', 'payer'], ['分类', 'category', 28],
    ['核对类型', 'reviewType', 24], ['计划金额（元）', 'total', 24], ['原记录已付（元）', 'paid', 24], ['原记录未付（元）', 'unpaid', 24],
    ['付款待核对金额（元）', 'paymentReview', 26], ['申请待核对金额（元）', 'applicationReview', 26], ['需要核对', 'reason', 70],
    ['摘要', 'summary', 45], ['付款OA号', 'flowCode', 32], ['来源文件', 'filename', 42], ['来源工作表', 'sourceSheet', 24], ['原始行', 'sourceRow'], ['金额单元格', 'sourceCell']], rows);
}
export async function dashboardExport(data) {
  const book = new ExcelJS.Workbook(); book.creator = '资金台账';
  const overdue = overdueExport(data.summary);
  const amount = cents => cents == null ? '待核对' : cents / 100;
  const metrics = [['totalCents', '合计'], ['paidCents', '已付'], ['unpaidCents', '未付'], ['unappliedUnpaidCents', '未提交申请单金额'],
    ['paymentReviewCents', '付款待核对金额'], ['applicationReviewCents', '申请待核对金额']];
  const reviewCounts = [['uncertainCount', '付款待核对笔数'], ['applicationReviewCount', '申请待核对笔数']];
  for (const [name, table, includePeriod] of [
    ['月度付款汇总', data.paymentTable, true], ['时间待定付款汇总', data.pendingPaymentTable, false],
  ]) {
    const periods = [...table.months.map(month => [month, month === 'pending' ? '时间待定' : month]), ...(includePeriod ? [['period', '所选期间']] : [])];
    const labels = Object.fromEntries(table.rows.map(row => [row.id, row.label]));
    const monthly = makeSheet(book, name, [['分类', 'label', 28], ['上级分类', 'parent', 24], ['数据状态', 'sourceStatus', 40],
      ...periods.flatMap(([id, label]) => [...metrics.map(([key, title]) => [`${label}${title}（元）`, `${id}:${key}`, 22]),
        ...reviewCounts.map(([key, title]) => [`${label}${title}`, `${id}:${key}`, 22])])],
    table.rows.map(row => ({ label: row.label, parent: labels[row.parentId] || '—',
      sourceStatus: !row.available ? '未上传' : row.missingSources.length ? `已上传部分；缺少：${row.missingSources.join('、')}` : '完整',
      ...Object.fromEntries(periods.flatMap(([id]) => [...metrics.map(([key]) => {
        const value = (id === 'period' ? row.period : row.cells[id])[key];
        return [`${id}:${key}`, !row.available ? '未上传' : value === null ? '待核对' : value / 100];
      }), ...reviewCounts.map(([key]) => [`${id}:${key}`, !row.available ? '未上传' : (id === 'period' ? row.period : row.cells[id])[key]])])) })));
    monthly.views = [{ state: 'frozen', xSplit: 1, ySplit: 1 }];
    table.rows.forEach((item, index) => {
      const row = monthly.getRow(index + 2);
      row.getCell(1).alignment = { horizontal: 'left', vertical: 'middle', wrapText: true, indent: item.depth };
      if (!item.parentId) row.eachCell(cell => {
        cell.font = { ...cell.font, bold: true };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: item.id === 'total' ? 'FFFBEADF' : 'FFF3F5F7' } };
      });
    });
  }
  const detailColumns = [
    ['类别', 'category'], ['供应商', 'supplier', 34], ['付款主体', 'payer', 24], ['跟单员', 'owner'],
    ...overdue.dates,
    ['选定期间计划金额', 'plan', 24], ['原台账申请金额', 'amount', 24], ['原台账累计已付', 'paid', 24], ['原台账剩余金额', 'remaining', 24],
    ['计划月份', 'months', 28], ['流程号', 'flowCode', 30], ['流程状态', 'status'], ['申请状态', 'applicationStatus'],
    ['摘要', 'summary', 40], ['备注', 'notes', 60], ['来源文件', 'filename', 45], ['工作表', 'sourceSheet'], ['原始行', 'sourceRow'],
    ['选定范围已付（新规则）', 'selectedPaid', 26], ['选定范围未付（新规则）', 'selectedUnpaid', 26], ['付款判定依据', 'paymentBasis', 70],
    ['批注付款日期', 'paymentDates', 32], ['付款依据版本', 'progressVersion', 60],
    ['申请判定依据', 'applicationBasis', 55], ['批注申请日期', 'applicationDates', 32], ['申请依据位置及原文', 'applicationEvidence', 70], ['当前节点', 'currentNode', 24],
    ...manualEstimateColumns,
  ];
  const detailRows = records => records.map(r => ({ ...r, ...manualEstimateFields(r), category: CATEGORIES[r.category], plan: r.selectedPlanCents / 100,
    amount: r.amountCents / 100, paid: r.paidCents == null ? '未填写' : r.paidCents / 100,
    remaining: r.remainingCents == null ? '未填写' : r.remainingCents / 100,
    selectedPaid: r.selectedPaidCents == null ? '待核对' : r.selectedPaidCents / 100,
    selectedUnpaid: r.selectedUnpaidCents == null ? '待核对' : r.selectedUnpaidCents / 100,
    paymentBasis: (r.selectedPlans || r.plans).map(p => `${p.month || '时间待定'}：${p.paymentBasis || '待核对'}${p.paymentEvidence?.length ? '\n' + p.paymentEvidence.map(e => `${e.sourceSheet || r.sourceSheet}!${e.sourceCell || `第${e.sourceRow}行`}（${e.amountCents == null ? '金额待核对' : e.amountCents / 100 + '元'}）：${e.comment || e.status || ''}`).join('\n') : ''}`).join('\n'),
    paymentDates: (r.selectedPlans || r.plans).filter(p => p.paymentDates?.length).map(p => `${p.month || '时间待定'}：${p.paymentDates.join('、')}`).join('\n'),
    applicationDates: (r.selectedPlans || r.plans).filter(p => p.applicationDates?.length).map(p => `${p.month || '时间待定'}：${p.applicationDates.join('、')}`).join('\n'),
    applicationEvidence: (r.selectedPlans || r.plans).map(p => `${p.month || '时间待定'}：${p.applicationBasis || ''}${p.applicationEvidence?.length ? '\n' + p.applicationEvidence.map(e => `${r.sourceSheet}!${e.sourceCell || `第${r.sourceRow}行`}（${amount(e.amountCents)}元）：${e.comment || '无申请批注'}`).join('\n') : ''}`).join('\n'),
    progressVersion: [...new Set((r.selectedPlans || r.plans).map(p => p.paymentProgressVersion).filter(Boolean).map(v => `${v.filename}（${v.id}）`))].join('\n'),
    months: [...new Set((r.selectedPlans || r.plans).map(p => p.month || '时间待定'))].join('、') }));
  makeSheet(book, '筛选明细', detailColumns, detailRows(data.records));
  makeSheet(book, '时间待定明细', detailColumns, detailRows(data.pendingRecords));
  writeAmountReviews(book, data.records);
  writeAmountReviews(book, data.pendingRecords, '时间待定金额待核对');
  makeSheet(book, '付款明细', [
    ['供应商', 'supplier', 34], ['分类', 'category', 28], ['总金额（元）', 'total', 26],
    ...overdue.payments,
    ['已申请未付金额（元）', 'appliedUnpaid', 26], ['未申请金额（元）', 'unappliedUnpaid', 26],
    ['是否提交申请单', 'applicationStatus', 24], ['申请单判定', 'applicationLabel', 20], ['付款OA号', 'flowCode', 30], ['节点', 'currentNode', 24],
    ['申请判定依据', 'applicationBasis', 55], ['来源工作表', 'sourceSheet', 24], ['原始行', 'sourceRow'],
    ...manualEstimateColumns,
  ], data.records.map(record => ({ ...record, ...manualEstimateFields(record), category: CATEGORIES[record.category], total: amount(record.selectedPlanCents),
    unpaid: amount(record.selectedUnpaidCents), negotiation: data.summary.overdueOnly ? supplierRecordDetails(record).negotiation : '',
    applicationLabel: ({ applied: '已提交', unapplied: '未提交', partial: '部分已提交', review: '待核对' })[record.applicationState] || '—',
    appliedUnpaid: amount(record.selectedAppliedUnpaidCents), unappliedUnpaid: amount(record.selectedUnappliedUnpaidCents) })));
  makeSheet(book, '统计口径', [['项目', 'name', 26], ['金额或说明', 'value', 90]], [
    ...overdue.notes,
    { name: '期间计划（含预估）', value: amount(data.summary.planCents) },
    { name: '期间已付', value: amount(data.summary.paidCents) },
    { name: '期间未付', value: amount(data.summary.remainingCents) },
    { name: '已申请未付', value: amount(data.summary.appliedUnpaidCents) },
    { name: '未申请未付', value: amount(data.summary.unappliedUnpaidCents) },
    { name: '申请金额待核对计划笔数', value: data.summary.applicationReviewCount },
    { name: '申请金额待核对涉及未付', value: amount(data.summary.applicationReviewCents) },
    { name: '付款拆分待核对计划数', value: data.summary.uncertainCount },
    { name: '付款待核对金额', value: amount(data.summary.paymentReviewCents) },
    { name: '统计范围', value: data.summary.scopeLabel },
    { name: '金额空值口径', value: '金额为空或公式没有已保存计算结果时按0计入；不重新计算公式。' },
    { name: '付款拆分未知口径', value: '已确认金额正常汇总，未知付款拆分单列付款待核对金额：总金额=已确认已付+已确认未付+付款待核对金额。申请待核对金额属于已确认未付，不再加到总金额；原始逐笔未知金额仍显示待核对，具体记录见金额待核对明细。' },
    { name: '父子汇总', value: '谈判付款仅含谈判付款-谈判付款表；正常付款展开为来源汇总：正常付款-谈判付款表、正常付款-资金台账表、正常付款-已付货未对账预估、正常付款-配件发货预估、正常付款-发货计划预估。资金台账表合并原正常对账与未完成对账两类。上传月度预算后另列月度预算补充。总合计只累加合并后的原始分类一次，父级和子级不可再次累加。' },
    { name: '已申请未付口径', value: '谈判付款工作表两类付款逐金额格读取申请批注：有效“申请日期（付款节奏跟进）”或明确申请单已提交表示该批已提交；有效申请日期后附“（批次归属待核对）”仍计该金额格已提交，保留批注原文，不覆盖其他批次。正常付款和三类预估读取原表申请单状态；OA号、节点、OA已备注不作为提交依据。无申请依据、空白或待核对状态计未提交；明确部分提交金额不明、申请依据矛盾或无法定位同批已付金额时列待核对。已确认已申请未付、未提交申请单金额与申请待核对金额之和等于已确认未付，已付款不重复计入。' },
    { name: '付款明细口径', value: '展示当前筛选范围全部记录，含已付及有效零金额。总金额为所选范围计划金额，包含已付；未申请金额仅为尚未申请且未支付的金额，不包含已付。申请或付款拆分无法确定时保留待核对，不补零。' },
    { name: '月度预算', value: '按月保留预算。有效OA号、供应商、付款主体、月份、金额一致且唯一匹配则合并；无OA时使用供应商、主体、月份、金额、摘要。疑似同笔暂不新增，确定未匹配才补入；人工确认主体修正及预算外付款总额度选择保留在版本中。预算付款时间仅为计划时间。' },
    { name: '手动预估', value: '同月同类仅保留一份有效人工预估，修改金额覆盖原人工额，不改底表。月度预算补充可选额外新增预估（全额增加，不占用已有综合额度）或预算总额度（扣除预算外付款，仅剩余额度进入汇总）。普通分类沿用付款及额度占用规则。新文件覆盖同月同类后暂停人工预估，重新确认后生效；撤销不计入。未分配供应商的人工预估不进入供应商Top10。' },
    { name: '综合预算金额', value: '综合预算保留上传原表总额。同月正常付款、谈判付款和三类预估中，预算表未列明且可确定的付款占用额度；预算已列明的不占用，疑似同笔先核对。剩余额度=max(预算总额-已占用,0)，超预算=max(已占用-预算总额,0)。汇总只计实际明细加剩余额度，避免重复相加；待核对金额暂不占用，剩余额度需确认。时间待定及剔除主体不占用当月额度。' },
    { name: '正常付款分类与月份', value: '正常付款工作表中预估时间有内容的归为正常付款-未完成对账，按预估时间归月；其余归为正常付款-正常对账表，按应付时间归月。预估时间无有效年份或日期时单列时间待定，不退回应付时间；是否对账原字段保留供核对，不用于本分类。' },
    { name: '月内已付与未付', value: '谈判付款-谈判付款表按金额格批注判定：明确的“付款时间（付款节奏跟进）：日期”或“付款时间：日期”直接代表已付，也保留日期及已付/已支付标记的写法；付款日期优先取明确付款时间，申请日期不代表已付。正常付款-谈判付款表、正常对账表、未完成对账及三类预估按OA号关联当前付款进度整理，状态明确已付款则计已付；唯一OA对应金额不同不否定已付，同号多笔先消歧，剩余记录均已付款则计已付，状态冲突需核对。综合预算剩余额度计未付，付款依据保留在实际明细。未匹配、空状态、未付款、重新申请或匹配冲突均计未付并说明原因；不再按归档状态判断。谈判批注的部分付款或矛盾金额显示待核对。' },
    { name: '月份与期间合计', value: '月份按来源读取月支付列、应付时间或预估时间，批注付款日期不迁移计划月份，未写年份不推测。普通期间统计不含时间待定；筛选时间待定时统计仅含待定记录。待定汇总和明细另表保留，不重复计入月度表。金额以元精确导出，网页仅显示万元近似值。' },
  ]);
  for (const [name, informational] of [['待核对', false], ['普通提示', true]]) makeSheet(book, name, [['问题', 'message', 70], ['来源工作表', 'sourceSheet', 24], ['原始行', 'sourceRow'], ['类型', 'code', 28],
    ['核对事项', 'title', 32], ['需要核对', 'action', 65], ['来源文件', 'filename', 45], ['关联位置', 'relatedLocationsText', 70]],
  data.issues.filter(issue => isInformationIssue(issue) === informational).map(issue => ({ ...issue, relatedLocationsText: (issue.relatedLocations ?? []).map(location =>
    [location.filename, `${location.sourceSheet || ''}${location.sourceRow == null ? '' : ` 第${location.sourceRow}行`}`, location.supplier]
      .filter(Boolean).join(' · ')).join('\n') })));
  if (data.summary.overdueOnly) formatOverdueExport(book);
  return book.xlsx.writeBuffer();
}
export async function logsExport(items) {
  const book = new ExcelJS.Workbook();
  makeSheet(book, '操作记录', [['北京时间', 'time', 26], ['账号', 'actor', 20], ['动作', 'action', 28], ['对象', 'target', 30],
    ['结果', 'outcome'], ['来源IP', 'ip', 24], ['状态码', 'status'], ['详细信息', 'details', 65]], items.map(i => ({ ...i,
      time: new Date(i.createdAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }),
      actor: i.actorName || i.details?.attemptedUsername || '未登录',
      details: JSON.stringify(i.details), outcome: ({ success: '成功', failure: '失败', blocked: '已拦截' })[i.outcome] || i.outcome,
    })));
  return book.xlsx.writeBuffer();
}
