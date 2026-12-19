import { useEffect, useId, useState } from 'react';
import { CATEGORIES } from '../shared/constants.js';
import { moneyInWan, monthText } from './format.js';
import { Modal, Pager } from './components.jsx';
import { supplierRecordDetails } from './supplier-data.js';
import DashboardDownload from './DashboardDownload.jsx';

export function SupplierSearch({ options, value, onChange }) {
  const id = useId();
  const [text, setText] = useState(value);
  const [open, setOpen] = useState(false);
  const [index, setIndex] = useState(0);
  useEffect(() => setText(value), [value]);
  const matches = text.trim() ? options.filter(option => option.toLocaleLowerCase().includes(text.trim().toLocaleLowerCase())) : ['', ...options];
  function choose(item) { onChange(item); setText(item); setOpen(false); }
  return <div className="supplier-search" onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) { setOpen(false); setText(value); } }}>
    <label htmlFor={id}>供应商</label><div className="supplier-search-control"><input id={id} role="combobox" aria-expanded={open} aria-controls={`${id}-options`} aria-autocomplete="list" aria-activedescendant={open && matches.length ? `${id}-option-${Math.min(index, matches.length - 1)}` : undefined} autoComplete="off" placeholder="全部供应商" value={text} onFocus={() => { setOpen(true); setIndex(0); }} onChange={event => { setText(event.target.value); setOpen(true); setIndex(0); }} onKeyDown={event => {
      if (event.key === 'Escape') { setOpen(false); setText(value); }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); setOpen(true); setIndex(previous => Math.max(0, Math.min(matches.length - 1, previous + (event.key === 'ArrowDown' ? 1 : -1)))); }
      if (event.key === 'Enter' && open && matches.length) { event.preventDefault(); choose(matches[Math.min(index, matches.length - 1)]); }
    }} /><button type="button" className="text-button" onClick={() => choose('')} aria-label="清除供应商筛选">清除</button></div>
    {open && <div id={`${id}-options`} role="listbox" aria-label="供应商选项" className="supplier-options">{!matches.length && <p className="brief-empty">无匹配供应商</p>}{matches.map((option, i) => <button id={`${id}-option-${i}`} role="option" aria-selected={option === value} key={option} className={i === index ? 'highlighted' : ''} onMouseDown={event => event.preventDefault()} onMouseEnter={() => setIndex(i)} onClick={() => choose(option)}>{option || '全部供应商'}</button>)}</div>}
  </div>;
}

export function Trend({ months, pending, onReview }) {
  if (pending || !months.length) return <p className="brief-empty">{pending ? '时间待定记录暂无月度走势' : '暂无月度数据'}</p>;
  const values = months.flatMap(month => {
    const amounts = [month.paidCents, month.unpaidCents].filter(value => value != null);
    return [amounts.reduce((sum, value) => sum + Math.max(0, value), 0), amounts.reduce((sum, value) => sum + Math.min(0, value), 0)];
  });
  const min = Math.min(0, ...values), max = Math.max(1, ...values);
  const top = 40, bottom = 174;
  const y = value => top + (max - value) / (max - min) * (bottom - top);
  const x = position => `${2 + 96 * position / months.length}%`;
  const barWidth = 44;
  return <><div className="trend-scroll"><svg style={{ minWidth: Math.max(320, months.length * 112) }} role="img" aria-label="按月堆叠展示已付和未付金额，已付红色、未付绿色，柱顶数值单位万元">
    <title>月度已付、未付金额（万元）</title>
    {Array.from({ length: 5 }, (_, index) => {
      const amount = min + (max - min) * index / 4;
      return <line key={index} x1="2%" x2="98%" y1={y(amount)} y2={y(amount)} stroke="#E7ECF2" />;
    })}
    {months.map((month, index) => {
      const center = x(index + .5);
      const positiveTotal = Math.max(0, month.paidCents ?? 0) + Math.max(0, month.unpaidCents ?? 0);
      let positive = 0, negative = 0;
      return <g key={month.month}>
      <text x={x(index + .5)} y="204" textAnchor="middle" fill="#6B7280" fontSize="11">{month.month}</text>
      {[['paidCents', '#D94F4F', '已付'], ['unpaidCents', '#20956C', '未付']].map(([key, fill, label], metricIndex) => {
        const amount = month[key];
        const start = amount < 0 ? negative : positive;
        const end = start + (amount ?? 0);
        if (amount < 0) negative = end; else positive = end;
        return <g key={key}>
          {amount != null && <rect x={center} transform={`translate(${-barWidth / 2},0)`} y={Math.min(y(start), y(end))} width={barWidth} height={Math.abs(y(end) - y(start))} fill={fill}><title>{`${monthText(month.month)} ${label} ${moneyInWan(amount)} 万元`}</title></rect>}
          <text className="trend-value" x={center} y={y(positiveTotal) - 24 + metricIndex * 15} textAnchor="middle" fill={fill} fontSize="11" fontWeight="600">{label} {moneyInWan(amount)}</text>
        </g>;
      })}
    </g>; })}
  </svg></div>{months.some(month => month.uncertainCount > 0) && <div className="amount-review-links" aria-label="月度待核对金额">{months.filter(month => month.uncertainCount > 0).map(month => <button className="text-button" key={month.month} onClick={() => onReview?.(month.month)}>{monthText(month.month)} · 付款待核对 {moneyInWan(month.paymentReviewCents)} 万元（{month.uncertainCount} 笔）→</button>)}<span className="unit-label">柱形只含已确认金额</span></div>}</>;
}

function DueInfo({ record }) {
  return record.originalDueDate && <span className="cell-secondary">原应付 {record.originalDueDate}{record.overdueDays && <strong className="past-due"> · 已过 {record.overdueDays} 天</strong>}</span>;
}

export function PaymentRecordsTable({ records = [], summary, size = 20, reviewCount = 0, onReview }) {
  const [page, setPage] = useState(1);
  useEffect(() => setPage(1), [records]);
  const overdue = summary.overdueOnly;
  return <>{!records.length ? <p className="brief-empty">暂无付款记录</p> : <><div className={`table-wrap brief-scroll-table payment-records-scroll${overdue ? ' overdue-records' : ''}`}><table aria-label="付款明细"><thead><tr><th>供应商</th><th>分类</th>{overdue && <><th>未付（万元）</th><th>谈判明细</th></>}<th>总金额（万元）</th><th>已申请未付（万元）</th><th>未申请金额（万元）</th><th>是否提交申请单</th><th>付款 OA 号</th><th>节点</th></tr></thead><tbody>{records.slice((page - 1) * size, page * size).map(record => <tr key={record.key}>
    <td>{record.supplier || '—'}<DueInfo record={record} /></td>
    <td>{CATEGORIES[record.category]}{overdue && <span className="cell-secondary">{record.sourceSheet} · 第 {record.sourceRow} 行 · {record.owner || '—'}</span>}</td>
    {overdue && <><td><strong>{moneyInWan(record.selectedUnpaidCents)}</strong></td><td>{supplierRecordDetails(record).negotiation || '—'}</td></>}
    <td>{moneyInWan(record.selectedPlanCents)}</td><td>{moneyInWan(record.selectedAppliedUnpaidCents)}</td><td>{moneyInWan(record.selectedUnappliedUnpaidCents)}</td>
    <td><span className="tag neutral">{({ applied: '已提交', unapplied: '未提交', partial: '部分已提交', review: '待核对' })[record.applicationState] || '—'}</span><span className="application-basis" title={record.applicationBasis}>{['negotiated', 'negotiated_normal'].includes(record.category) ? '依据分期批注' : `原表：${record.applicationStatus || '—'}`}</span></td><td>{record.flowCode || '—'}</td><td>{record.currentNode || '—'}</td>
  </tr>)}</tbody><tfoot><tr><th colSpan={2}>筛选合计</th>{overdue && <><td>{moneyInWan(summary.remainingCents)}</td><td /></>}<td>{moneyInWan(summary.planCents)}</td><td>{moneyInWan(summary.appliedUnpaidCents)}</td><td>{moneyInWan(summary.unappliedUnpaidCents)}</td><td colSpan={3}>全部 {records.length} 条</td></tr></tfoot></table></div><Pager page={page} total={records.length} size={size} onChange={setPage} /></>}{reviewCount > 0 && <p className="application-review-note">{reviewCount} 笔申请金额待核对 <button className="text-button" onClick={onReview}>查看 →</button></p>}</>;
}

export function ReviewTable({ groups }) {
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState(null);
  useEffect(() => { setPage(1); setSelected(null); }, [groups]);
  return <>{!groups.length ? <p className="brief-empty">暂无待核对供应商</p> : <><p className="unit-label">以下是需要确认的提示，相关记录金额不代表差错金额。</p><div className="table-wrap review-suppliers"><table aria-label="待核对供应商"><thead><tr><th>供应商</th><th>需要核对</th><th>相关记录金额（万元）</th><th>查看详情</th></tr></thead><tbody>{groups.slice((page - 1) * 20, page * 20).map(group => <tr key={group.supplier}><td>{group.supplier || '—'}</td><td><div className="review-reasons">{[...new Set((group.reviewIssues || []).map(issue => issue.title || issue.message))].map(title => <span className="tag neutral" key={title}>{title}</span>)}</div></td><td>{moneyInWan(group.totalCents)}</td><td><button className="text-button" aria-label={`查看${group.supplier || '未填写供应商'}待核对详情`} onClick={() => setSelected(group)}>查看 {group.records.length} 笔</button></td></tr>)}</tbody></table></div><Pager page={page} total={groups.length} onChange={setPage} /></>}{selected && <Modal title={`${selected.supplier || '未填写供应商'} · 待核对明细`} onClose={() => setSelected(null)} wide actions={<DashboardDownload options={{ exportView: 'review', detailSupplier: selected.supplier }} />}><ReviewRecords records={selected.records} /></Modal>}</>;
}
const reviewLocation = location => [location.filename, location.sourceSheet, location.sourceRow ? `第 ${location.sourceRow} 行` : ''].filter(Boolean).join(' · ') || '—';
function ReviewReasons({ issues = [] }) {
  return <div className="review-issue-list">{issues.map((issue, index) => <div key={index}>
    <strong>{issue.title || '核对原表'}</strong><p>{issue.message}</p><p className="review-action">{issue.action}</p>
    {issue.relatedLocations?.length > 0 && <p className="muted">关联记录：{issue.relatedLocations.map(reviewLocation).join('；')}</p>}
  </div>)}</div>;
}
function ReviewRecords({ records }) {
  const [page, setPage] = useState(1);
  return <><p className="unit-label">单位：万元 · 如需修正，请修改原表后重新上传。</p><div className="table-wrap brief-scroll-table review-records"><table aria-label="待核对供应商明细"><thead><tr>{['供应商', '分类', '核对事项', '原表位置', '原台账金额', '已付金额', '剩余金额', '是否提交申请单', '付款OA号', '节点', '孙立柱备注'].map(title => <th key={title}>{title}</th>)}</tr></thead><tbody>{records.slice((page - 1) * 20, page * 20).map(record => { const details = supplierRecordDetails(record); return <tr key={record.key}><td>{record.supplier || '—'}</td><td>{CATEGORIES[record.category]}</td><td><ReviewReasons issues={record.reviewIssues} /></td><td>{reviewLocation(record)}<DueInfo record={record} />{record.overdueDays && <span className="cell-secondary">期间未付 {moneyInWan(record.selectedUnpaidCents)} 万元{details.negotiation && <><br />{details.negotiation}</>}</span>}</td><td>{moneyInWan(record.amountCents)}</td><td>{moneyInWan(record.paidCents)}</td><td>{moneyInWan(record.reviewRemainingCents)}{record.reviewBalanceMismatch && <span className="cell-secondary">余额不一致</span>}</td><td>{record.applicationStatus || '—'}</td><td>{record.flowCode || '—'}</td><td>{record.currentNode || '—'}</td><td>{details.remark || '—'}</td></tr>; })}</tbody></table></div><Pager page={page} total={records.length} onChange={setPage} /></>;
}
