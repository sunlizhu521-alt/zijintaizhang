import { useState } from 'react';
import { download, useResource } from './api.js';
import { can, money, monthText } from './format.js';
import { Empty, ErrorNotice, Loading, Notice } from './components.jsx';

const labels = { matched: '已合并', added: '预算补充', review: '待核对' };
export function BudgetRows({ rows, options, onOptions, busy }) {
  const [search, setSearch] = useState(''), [page, setPage] = useState(0);
  const filtered = rows.filter(row => row.supplier.includes(search.trim()));
  const pages = Math.max(1, Math.ceil(filtered.length / 20)), current = Math.min(page, pages - 1);
  function toggle(field, key, checked) { onOptions({ ...options, [field]: checked ? [...options[field], key] : options[field].filter(value => value !== key) }); }
  return <>
    <div className="section-heading"><div>{Object.entries(labels).map(([key, label]) => <span className="tag neutral" key={key}>{label} {rows.filter(row => row.status === key).length} 笔</span>)}</div><input aria-label="搜索预算供应商" placeholder="搜索供应商" value={search} onChange={event => { setSearch(event.target.value); setPage(0); }} /></div>
    <p className="scope-note">金额单位：元。已合并只计一次；待核对暂不额外计入。</p>
    <div className="table-wrap"><table aria-label="月度预算合并明细"><thead><tr><th>月份</th><th>供应商</th><th>付款主体</th><th>摘要</th><th>预算金额（元）</th><th>结果 / 处理</th><th>预算位置</th><th>现有记录</th>{options && <th>合并选择</th>}</tr></thead><tbody>
      {filtered.slice(current * 20, (current + 1) * 20).map(row => <tr key={row.key}>
        <td className="nowrap">{monthText(row.month)}</td><td>{row.supplier}</td><td>{row.payer || '—'}</td><td>{row.summary || '—'}</td><td className="numeric">{money(row.amountCents)}</td>
        <td><strong>{labels[row.status]}</strong><p>{row.message}</p>{row.coversForecast && <small>已包含本月三类预估</small>}</td>
        <td>{row.filename && <p>{row.filename}</p>}{row.sourceSheet} · 第 {row.sourceRow} 行</td><td>{row.matches.length ? row.matches.map((match, index) => <p key={index}>{match.location}<br />{match.month} · {match.payer} · {money(match.amountCents)} 元</p>) : '—'}</td>
        {options && <td>{(row.canCorrectPayer || options.payerCorrections.includes(row.key)) && <label className="check-row"><input type="checkbox" disabled={busy} checked={options.payerCorrections.includes(row.key)} onChange={event => toggle('payerCorrections', row.key, event.target.checked)} />确认同笔，采用预算主体</label>}
          <label className="check-row"><input type="checkbox" disabled={busy} checked={options.forecastCoverage.includes(row.key)} onChange={event => toggle('forecastCoverage', row.key, event.target.checked)} />此笔已包含本月发货、配件、未登记预估</label></td>}
      </tr>)}
    </tbody></table></div>
    {!filtered.length && <Empty title="没有匹配的预算记录" />}
    <div className="section-heading"><span>共 {filtered.length} 笔 · 第 {current + 1} / {pages} 页</span><div className="row-actions"><button disabled={current === 0} onClick={() => setPage(current - 1)}>上一页</button><button disabled={current + 1 >= pages} onClick={() => setPage(current + 1)}>下一页</button></div></div>
  </>;
}
export function BudgetPreview({ preview, options, onOptions, busy, onRefresh }) {
  return <section className="page-stack"><Notice>同月预算更新，其他月份保留。综合预算勾选“已包含”后，该月三类预估不再重复相加。</Notice>
    <BudgetRows rows={preview.budget || []} options={options} onOptions={onOptions} busy={busy} />
    <button disabled={busy} onClick={onRefresh}>按当前选择重新核对</button><Suppressed rows={preview.suppressed || []} />
  </section>;
}
function Suppressed({ rows }) {
  if (!rows.length) return null;
  return <details><summary>综合预算已覆盖的预估明细（{rows.length} 笔）</summary><div className="table-wrap"><table><thead><tr><th>月份</th><th>供应商</th><th>金额（元）</th><th>原表位置</th></tr></thead><tbody>{rows.map((row, index) => <tr key={index}><td>{row.month}</td><td>{row.supplier}</td><td>{money(row.amountCents)}</td><td>{row.location}</td></tr>)}</tbody></table></div></details>;
}
export default function MonthlyBudget({ user, refresh }) {
  const { data, loading, error } = useResource('/monthly-budget', refresh);
  const [actionError, setActionError] = useState(null), [busy, setBusy] = useState(false);
  async function save(path, filename) { setBusy(true); setActionError(null); try { await download(path, filename); } catch (err) { setActionError(err); } finally { setBusy(false); } }
  return <section className="panel page-stack"><div className="section-heading"><h2>月度预算合并结果</h2>{can(user, 'export') && <button disabled={busy || !data?.rows.length} onClick={() => save('/monthly-budget/export', '月度预算合并明细.xlsx')}>下载 Excel</button>}</div>
    <ErrorNotice error={error || actionError} />{loading ? <Loading /> : !data?.months.length ? <Empty title="尚未上传月度预算" /> : <>
      <div className="table-wrap"><table aria-label="各月有效预算"><thead><tr><th>预算月份</th><th>当前文件</th><th>原文件</th></tr></thead><tbody>{data.months.map(month => <tr key={month.month}><td>{monthText(month.month)}</td><td>{month.filename}</td><td>{can(user, 'download') && <button disabled={busy} onClick={() => save(`/files/monthly_budget/versions/${month.versionId}/download`, month.filename)}>下载</button>}</td></tr>)}</tbody></table></div>
      <BudgetRows rows={data.rows} /><Suppressed rows={data.suppressed} /></>}
  </section>;
}
