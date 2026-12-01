import { Fragment, useState } from 'react';
import { CATEGORIES } from '../shared/constants.js';
import { api, download, queryString, useResource } from './api.js';
import { can, money, monthText } from './format.js';
import { Empty, ErrorNotice, Loading, Modal, Notice } from './components.jsx';
import './monthly-budget.css';

const labels = { matched: '已合并', added: '预算补充', review: '待核对' };
const decisionLabels = { merge: '人工确认合并', separate: '人工确认单独计入' };
const usageLabels = { occupied: '预算外占用', listed: '预算已列明', review: '待核对', excluded: '不占用' };
const amount = cents => cents == null ? '待核对' : money(cents);
function decisionDate(value) {
  const date = new Date(value);
  return value && Number.isFinite(date.getTime()) ? new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date) : '—';
}
export function BudgetRows({ rows, options, onOptions, busy, filters, onFilters, onDecide, onUsageDecide }) {
  const [ownFilters, setOwnFilters] = useState({ status: '', search: '' }), [page, setPage] = useState(0);
  const selected = filters || ownFilters;
  function filter(next) { (onFilters || setOwnFilters)({ ...selected, ...next }); setPage(0); }
  const searched = rows.filter(row => row.supplier.includes(selected.search.trim()));
  const filtered = searched.filter(row => !selected.status || row.status === selected.status);
  const pages = Math.max(1, Math.ceil(filtered.length / 20)), current = Math.min(page, pages - 1);
  function toggle(field, key, checked) { onOptions({ ...options, [field]: checked ? [...options[field], key] : options[field].filter(value => value !== key) }); }
  return <>
    <div className="section-heading budget-filters"><div className="row-actions" role="group" aria-label="筛选预算合并结果">
      {Object.entries({ '': '全部', ...labels }).map(([key, label]) => <button type="button" className={`tag ${selected.status === key ? 'budget-filter-active' : 'neutral'}`} aria-pressed={selected.status === key} disabled={busy} key={key} onClick={() => filter({ status: key })}>{label} {key ? searched.filter(row => row.status === key).length : searched.length} 笔</button>)}
    </div><input aria-label="搜索预算供应商" placeholder="搜索供应商" value={selected.search} onChange={event => filter({ search: event.target.value })} /></div>
    <BudgetUsage rows={filtered} busy={busy} onDecide={onUsageDecide} />
    <p className="scope-note">金额单位：元。已合并只计一次；待核对暂不额外计入。</p>
    <div className="table-wrap"><table aria-label="月度预算合并明细"><thead><tr><th>月份</th><th>供应商</th><th>付款主体</th><th>摘要</th><th>预算金额（元）</th><th>结果 / 处理</th><th>预算位置</th><th>现有记录</th>{options && <th>合并选择</th>}{onDecide && <th>确认处理</th>}</tr></thead><tbody>
      {filtered.slice(current * 20, (current + 1) * 20).map(row => <tr key={row.key}>
        <td className="nowrap">{monthText(row.month)}</td><td>{row.supplier}</td><td>{row.payer || '—'}</td><td>{row.summary || '—'}</td><td className="numeric">{amount(row.amountCents)}</td>
        <td><strong>{labels[row.status]}</strong><p>{row.message}</p>{row.coversForecast && <small>本月预算外付款总额度</small>}{row.manualDecision && <p className="budget-decision-note">{decisionLabels[row.manualDecision.mode]}{row.decisionStale ? ' · 需要重新确认' : ''}<br />{row.manualDecision.actor || '—'} · {decisionDate(row.manualDecision.updatedAt)}</p>}</td>
        <td>{row.filename && <p>{row.filename}</p>}{row.sourceSheet} · 第 {row.sourceRow} 行</td><td>{row.matches.length ? row.matches.map((match, index) => <p key={index}>{match.location}<br />{monthText(match.month)} · {match.payer} · {amount(match.amountCents)} 元</p>) : '—'}</td>
        {options && <td>{(row.canCorrectPayer || options.payerCorrections.includes(row.key)) && <label className="check-row"><input type="checkbox" disabled={busy} checked={options.payerCorrections.includes(row.key)} onChange={event => toggle('payerCorrections', row.key, event.target.checked)} />确认同笔，采用预算主体</label>}
          <label className="check-row"><input type="checkbox" disabled={busy} checked={options.forecastCoverage.includes(row.key)} onChange={event => toggle('forecastCoverage', row.key, event.target.checked)} />作为本月预算外付款总额度</label></td>}
        {onDecide && <td><button type="button" className="text-button" disabled={busy} onClick={() => onDecide(row)}>确认合并</button></td>}
      </tr>)}
    </tbody></table></div>
    {!filtered.length && <Empty title="没有匹配的预算记录" />}
    <div className="section-heading"><span>共 {filtered.length} 笔 · 第 {current + 1} / {pages} 页</span><div className="row-actions"><button disabled={current === 0} onClick={() => setPage(current - 1)}>上一页</button><button disabled={current + 1 >= pages} onClick={() => setPage(current + 1)}>下一页</button></div></div>
  </>;
}
export function BudgetPreview({ preview, options, onOptions, busy, onRefresh }) {
  return <section className="page-stack"><Notice>同月预算更新，其他月份保留。综合预算保留原额；同月预算外付款占用额度，预算已列明的不占用，疑似同笔先核对。</Notice>
    <BudgetRows rows={preview.budget || []} options={options} onOptions={onOptions} busy={busy} />
    <button disabled={busy} onClick={onRefresh}>按当前选择重新核对</button>
  </section>;
}
function BudgetUsage({ rows, busy, onDecide }) {
  const [open, setOpen] = useState(''), [status, setStatus] = useState('occupied'), [search, setSearch] = useState(''), [page, setPage] = useState(0);
  const pools = rows.filter(row => row.budgetUsage);
  if (!pools.length) return null;
  return <section className="budget-usage"><h3>综合预算使用情况</h3><p className="scope-note">单位：元。原预算不变；付款汇总只加实际明细和剩余额度。</p>
    <div className="table-wrap"><table aria-label="综合预算使用情况"><thead><tr><th>月份</th><th>预算总额</th><th>已占用</th><th>剩余额度</th><th>超预算</th><th>待核对</th><th>明细</th></tr></thead><tbody>{pools.map(row => {
      const usage = row.budgetUsage, details = usage.details.filter(item => (!status || item.status === status || (status === 'review' && item.deductionStale)) && [item.supplier, item.summary, item.flowCode].some(value => String(value || '').includes(search.trim())));
      const pages = Math.max(1, Math.ceil(details.length / 20)), current = Math.min(page, pages - 1);
      return <Fragment key={row.key}><tr><td>{monthText(row.month)}</td><td className="numeric">{amount(usage.budgetCents)}</td><td className="numeric">{amount(usage.occupiedCents)}{usage.manualCents > 0 && <small className="budget-usage-manual">其中手动扣除 {amount(usage.manualCents)}</small>}</td><td className="numeric">{amount(usage.remainingCents)}{usage.reviewCount > 0 && <small className="budget-usage-review">待核对后确认</small>}</td><td className={`numeric${usage.overrunCents > 0 ? ' budget-usage-review' : ''}`}>{amount(usage.overrunCents)}</td><td>{usage.reviewCount} 笔</td><td><div className="row-actions"><button type="button" className="text-button" aria-expanded={open === row.key} onClick={() => { setOpen(open === row.key ? '' : row.key); setPage(0); }}>{open === row.key ? '收起明细' : '查看明细'}</button>{onDecide && usage.details.some(item => item.canDeduct) && <button type="button" className="text-button" disabled={busy} aria-label={`手动扣除${monthText(row.month)}预算额度`} onClick={() => { setOpen(row.key); setStatus('review'); setSearch(''); setPage(0); }}>手动扣除</button>}</div></td></tr>
        {open === row.key && <tr><td colSpan={7}><div className="budget-usage-detail">
          {usage.reviewCount > 0 && <Notice type="warning">待核对金额暂不占用，剩余额度需确认。</Notice>}
          <div className="section-heading budget-filters"><select aria-label="筛选预算额度明细" value={status} onChange={event => { setStatus(event.target.value); setPage(0); }}><option value="">全部明细</option>{Object.entries(usageLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select><input aria-label="搜索额度明细供应商" placeholder="搜索供应商、摘要、流程号" value={search} onChange={event => { setSearch(event.target.value); setPage(0); }} /></div>
          <div className="table-wrap"><table aria-label="预算额度核对明细"><thead><tr><th>判断结果</th><th>供应商</th><th>付款主体</th><th>类别</th><th>金额（元）</th><th>摘要</th><th>判断依据 / 原表位置</th>{onDecide && <th>手动处理</th>}</tr></thead><tbody>{details.slice(current * 20, (current + 1) * 20).map((item, index) => <tr key={item.targetId || index}><td>{usageLabels[item.status] || item.status}{item.manualDeduction && <small className={item.deductionStale ? 'budget-usage-review' : 'budget-usage-manual'}>{item.deductionStale ? '原扣除已失效' : '手动扣除'}</small>}</td><td>{item.supplier}</td><td>{item.payer || '—'}</td><td>{CATEGORIES[item.category] || item.category || '—'}</td><td className="numeric">{amount(item.amountCents)}</td><td>{item.summary || '—'}</td><td className="budget-usage-basis">{item.reason}<p className="muted">{item.location}</p>{item.manualDeduction && <p className="budget-decision-note">{item.manualDeduction.reason}<br />{item.manualDeduction.actor || '—'} · {decisionDate(item.manualDeduction.updatedAt)}</p>}</td>{onDecide && <td>{item.manualDeduction ? <button type="button" className="text-button" disabled={busy} aria-label={`撤销扣除${item.supplier} ${row.month} ${item.location}`} onClick={() => onDecide(row, item, 'auto')}>撤销扣除</button> : item.canDeduct ? <button type="button" className="text-button" disabled={busy} aria-label={`手动扣除${item.supplier} ${row.month} ${item.location}`} onClick={() => onDecide(row, item, 'deduct')}>手动扣除</button> : '—'}</td>}</tr>)}</tbody></table></div>
          {!details.length && <Empty title="没有符合条件的额度明细" />}
          <div className="section-heading"><span>共 {details.length} 笔 · 第 {current + 1} / {pages} 页</span><div className="row-actions"><button disabled={current === 0} onClick={() => setPage(current - 1)}>上一页</button><button disabled={current + 1 >= pages} onClick={() => setPage(current + 1)}>下一页</button></div></div>
          <p className="scope-note">下载 Excel 包含所选预算的全部额度核对明细。</p>
        </div></td></tr>}
      </Fragment>;
    })}</tbody></table></div>
  </section>;
}
function BudgetDecision({ row, candidates, revision, onClose, onSaved, onConflict }) {
  const [mode, setMode] = useState(row.manualDecision?.mode || (row.matches.length ? 'merge' : 'separate'));
  const [targetId, setTargetId] = useState(row.manualDecision?.targetId || (row.matches.length === 1 ? row.matches[0].targetId : '') || '');
  const [search, setSearch] = useState(''), [page, setPage] = useState(0);
  const [preview, setPreview] = useState(null), [busy, setBusy] = useState(false), [error, setError] = useState(null);
  const related = new Set(row.matches.map(match => match.targetId));
  const visible = candidates.filter(item => [item.supplier, item.payer, item.summary, item.flowCode, item.month, item.location].some(value => String(value || '').includes(search.trim())))
    .sort((a, b) => Number(related.has(b.targetId)) - Number(related.has(a.targetId)));
  const pages = Math.max(1, Math.ceil(visible.length / 20)), current = Math.min(page, pages - 1);
  const target = candidates.find(item => item.targetId === targetId);
  function choose(nextMode, nextTarget = targetId) { setMode(nextMode); setTargetId(nextTarget); setPreview(null); setError(null); }
  async function submit(save) {
    setBusy(true); setError(null);
    try {
      const result = await api(`/monthly-budget/${save ? 'decision' : 'decision-preview'}`, { method: 'POST', body: { key: row.key, revision, mode, ...(mode === 'merge' ? { targetId } : {}) } });
      if (save) onSaved(); else setPreview(result);
    } catch (err) {
      if (err.status === 409) onConflict(err);
      else setError(err);
    } finally { setBusy(false); }
  }
  return <Modal title="确认预算是否合并" onClose={() => { if (!busy) onClose(); }} wide>
    <div className="page-stack budget-decision">
      <div className="table-wrap"><table aria-label="待确认预算"><thead><tr><th>供应商</th><th>月份</th><th>付款主体</th><th>预算金额（元）</th><th>原表位置</th></tr></thead><tbody><tr><td>{row.supplier}</td><td>{monthText(row.month)}</td><td>{row.payer || '—'}</td><td>{amount(row.amountCents)}</td><td>{row.sourceSheet} · 第 {row.sourceRow} 行</td></tr></tbody></table></div>
      <fieldset className="budget-decision-modes" disabled={busy}><legend>处理方式</legend>{[
        ['merge', '确认合并到现有记录'], ['separate', '不合并，单独计入预算'], ['auto', '恢复自动判断'],
      ].map(([value, label]) => <label className="check-row" key={value}><input type="radio" name="budget-decision-mode" checked={mode === value} onChange={() => choose(value)} />{label}</label>)}</fieldset>
      {mode === 'merge' && <>
        <p className="scope-note">选择同一笔付款。合并后沿用现有记录的金额、月份及付款依据，预算金额不再单独加入。</p>
        <input aria-label="搜索合并目标" placeholder="搜索供应商、流程号、摘要或原表位置" value={search} disabled={busy} onChange={event => { setSearch(event.target.value); setPage(0); }} />
        <div className="table-wrap budget-candidates"><table aria-label="选择合并的现有记录"><thead><tr><th>选择</th><th>供应商 / 摘要</th><th>付款主体</th><th>月份</th><th>金额（元）</th><th>流程号 / 原表位置</th></tr></thead><tbody>{visible.slice(current * 20, (current + 1) * 20).map(item => <tr key={item.targetId} className={targetId === item.targetId ? 'budget-target-selected' : ''}>
          <td><input type="radio" name="budget-target" aria-label={`选择${item.supplier} ${item.month || '时间待定'} ${item.location}`} disabled={busy} checked={targetId === item.targetId} onChange={() => choose('merge', item.targetId)} /></td>
          <td>{item.supplier}<p className="muted">{item.summary || '—'}</p>{related.has(item.targetId) && <span className="tag neutral">系统候选</span>}</td><td>{item.payer || '—'}</td><td>{monthText(item.month)}</td><td>{amount(item.amountCents)}</td><td>{item.flowCode || '—'}<p className="muted">{item.location}</p></td>
        </tr>)}</tbody></table></div>
        {!visible.length && <Empty title="没有符合搜索条件的现有记录" />}
        <div className="section-heading"><span>共 {visible.length} 笔 · 第 {current + 1} / {pages} 页</span><div className="row-actions"><button disabled={busy || current === 0} onClick={() => setPage(current - 1)}>上一页</button><button disabled={busy || current + 1 >= pages} onClick={() => setPage(current + 1)}>下一页</button></div></div>
        {target && <Notice>已选：{target.supplier} · {monthText(target.month)} · {amount(target.amountCents)} 元；{target.location}</Notice>}
      </>}
      {mode === 'separate' && <Notice type="warning">{row.coversForecast ? '此笔作为预算外付款总额度，汇总计入剩余额度，原付款明细保留。' : '此笔预算将单独计入，现有付款记录保留。'}保存前请核对下方金额变化。</Notice>}
      {mode === 'auto' && <Notice>撤销这笔人工选择，按当前文件重新自动匹配。</Notice>}
      <ErrorNotice error={error} />
      <button type="button" disabled={busy || (mode === 'merge' && !target)} onClick={() => submit(false)}>{busy ? '正在处理…' : '预览结果'}</button>
      {preview && <section className="page-stack" aria-label="合并结果预览"><Notice>{labels[preview.row.status]}：{preview.row.message}</Notice><div className="table-wrap"><table aria-label="合并前后金额"><thead><tr><th>影响月份</th><th>台账保存前合计（元）</th><th>台账保存后合计（元）</th></tr></thead><tbody>{preview.impacts.map(item => <tr key={item.month || 'pending'}><td>{monthText(item.month)}</td><td>{amount(item.beforeCents)}</td><td>{amount(item.afterCents)}</td></tr>)}</tbody></table></div></section>}
      <div className="modal-actions"><button type="button" disabled={busy} onClick={onClose}>取消</button><button type="button" className="primary" disabled={busy || !preview} onClick={() => submit(true)}>确认保存</button></div>
    </div>
  </Modal>;
}
function BudgetUsageDecision({ row, item, mode, revision, onClose, onSaved, onConflict }) {
  const deduct = mode === 'deduct';
  const [reason, setReason] = useState(''), [preview, setPreview] = useState(null), [busy, setBusy] = useState(false), [error, setError] = useState(null);
  async function submit(save) {
    setBusy(true); setError(null);
    try {
      const result = await api(`/monthly-budget/${save ? 'usage-decision' : 'usage-decision-preview'}`, { method: 'POST', body: { key: row.key, revision, targetId: item.targetId, mode, reason: reason.trim() } });
      if (save) onSaved(); else setPreview(result);
    } catch (err) {
      if (err.status === 409) onConflict(err);
      else setError(err);
    } finally { setBusy(false); }
  }
  return <Modal title={deduct ? '手动扣除预算额度' : '撤销手动扣除'} onClose={() => { if (!busy) onClose(); }} wide>
    <div className="page-stack budget-decision budget-usage-decision">
      <div className="table-wrap"><table aria-label="手动扣除付款明细"><thead><tr><th>预算月份</th><th>供应商</th><th>付款主体</th><th>金额（元）</th><th>摘要 / 原表位置</th></tr></thead><tbody><tr><td>{monthText(row.month)}</td><td>{item.supplier}</td><td>{item.payer || '—'}</td><td className="numeric">{amount(item.amountCents)}</td><td>{item.summary || '—'}<p className="muted">{item.location}</p></td></tr></tbody></table></div>
      <Notice>{deduct ? '将这笔金额计入综合预算已占用，付款明细保留。' : item.deductionStale ? '清除已失效的扣除记录，当前金额不会因此重复变化。' : '撤销这笔人工扣除，恢复系统判断。付款明细保留。'}</Notice>
      {item.manualDeduction && <p className="budget-decision-note">原扣除原因：{item.manualDeduction.reason}<br />{item.manualDeduction.actor || '—'} · {decisionDate(item.manualDeduction.updatedAt)}</p>}
      <label>{deduct ? '扣除原因' : '撤销原因（可选）'}<textarea aria-label={deduct ? '扣除原因' : '撤销原因'} maxLength={500} required={deduct} disabled={busy} value={reason} onChange={event => { setReason(event.target.value); setPreview(null); }} /></label>
      <ErrorNotice error={error} />
      <button type="button" disabled={busy || (deduct && !reason.trim())} onClick={() => submit(false)}>{busy ? '正在处理…' : '预览结果'}</button>
      {preview && <section className="page-stack" aria-label="预算扣除结果预览">
        <div className="table-wrap"><table aria-label="扣除前后预算额度"><thead><tr><th>指标（元）</th><th>保存前</th><th>保存后</th></tr></thead><tbody>{[['已占用', 'occupiedCents'], ['其中手动扣除', 'manualCents'], ['剩余额度', 'remainingCents'], ['超预算', 'overrunCents']].map(([label, field]) => <tr key={field}><th scope="row">{label}</th><td>{amount(preview.beforeUsage[field] ?? (field === 'manualCents' ? 0 : null))}</td><td>{amount(preview.afterUsage[field] ?? (field === 'manualCents' ? 0 : null))}</td></tr>)}</tbody></table></div>
        <div className="table-wrap"><table aria-label="扣除前后台账合计"><thead><tr><th>月份</th><th>保存前合计（元）</th><th>保存后合计（元）</th></tr></thead><tbody>{preview.impacts.map(impact => <tr key={impact.month}><td>{monthText(impact.month)}</td><td>{amount(impact.beforeCents)}</td><td>{amount(impact.afterCents)}</td></tr>)}</tbody></table></div>
      </section>}
      <div className="modal-actions"><button type="button" disabled={busy} onClick={onClose}>取消</button><button type="button" className="primary" disabled={busy || !preview} onClick={() => submit(true)}>确认保存</button></div>
    </div>
  </Modal>;
}
export default function MonthlyBudget({ user, refresh }) {
  const [localRefresh, setLocalRefresh] = useState(0);
  const { data, loading, error } = useResource('/monthly-budget', `${refresh}:${localRefresh}`);
  const [actionError, setActionError] = useState(null), [busy, setBusy] = useState(false), [message, setMessage] = useState('');
  const [filters, setFilters] = useState({ status: '', search: '' }), [decision, setDecision] = useState(null), [usageDecision, setUsageDecision] = useState(null);
  async function save(path, filename) { setBusy(true); setActionError(null); try { await download(path, filename); } catch (err) { setActionError(err); } finally { setBusy(false); } }
  function reload() { setDecision(null); setUsageDecision(null); setLocalRefresh(value => value + 1); }
  const exportQuery = queryString({ status: filters.status, supplier: filters.search.trim() });
  return <section className="panel page-stack"><div className="section-heading"><h2>月度预算合并结果</h2>{can(user, 'export') && <button disabled={busy || loading || !data?.rows.length} onClick={() => save(`/monthly-budget/export${exportQuery ? `?${exportQuery}` : ''}`, '月度预算合并明细.xlsx')}>下载 Excel</button>}</div>
    <ErrorNotice error={error || actionError} /><Notice type="success">{message}</Notice>{loading ? <Loading /> : !data?.months.length ? <Empty title="尚未上传月度预算" /> : <>
      <div className="table-wrap"><table aria-label="各月有效预算"><thead><tr><th>预算月份</th><th>当前文件</th><th>原文件</th></tr></thead><tbody>{data.months.map(month => <tr key={month.month}><td>{monthText(month.month)}</td><td>{month.filename}</td><td>{can(user, 'download') && <button disabled={busy} onClick={() => save(`/files/monthly_budget/versions/${month.versionId}/download`, month.filename)}>下载</button>}</td></tr>)}</tbody></table></div>
      <BudgetRows rows={data.rows} busy={busy} filters={filters} onFilters={setFilters} onDecide={can(user, 'upload') ? row => { setActionError(null); setMessage(''); setUsageDecision(null); setDecision(row); } : undefined} onUsageDecide={can(user, 'upload') ? (row, item, mode) => { setActionError(null); setMessage(''); setDecision(null); setUsageDecision({ row, item, mode }); } : undefined} /></>}
    {decision && data && <BudgetDecision row={decision} candidates={data.candidates || []} revision={data.revision} onClose={() => setDecision(null)} onSaved={() => { setMessage('已保存，合并结果和看板金额已更新。'); reload(); }} onConflict={err => { setActionError(new Error(`${err.message} 已刷新数据，请重新选择并核对。`)); reload(); }} />}
    {usageDecision && data && <BudgetUsageDecision {...usageDecision} revision={data.revision} onClose={() => setUsageDecision(null)} onSaved={() => { setMessage('已保存，预算额度和看板金额已更新。'); reload(); }} onConflict={err => { setActionError(new Error(`${err.message} 已刷新数据，请重新选择并核对。`)); reload(); }} />}
  </section>;
}
