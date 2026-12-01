import { useEffect, useState } from 'react';
import { CATEGORIES } from '../shared/constants.js';
import { api, useResource } from './api.js';
import { can, money, monthText, upcomingMonths } from './format.js';
import { Empty, ErrorNotice, Loading, Modal, Notice, Pager } from './components.jsx';
import './manual-estimates.css';

const statusLabels = { active: '已计入', stale: '待确认 · 暂停计入', revoked: '已撤销' };
const calculationLabels = { additional: '额外新增预估', allowance: '预算总额度' };
const calculationMode = row => row?.category === 'monthly_budget' ? row.calculationMode || 'allowance' : 'additional';
const inputAmount = cents => cents == null ? '' : `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`;
function dateOnly(value) {
  const date = new Date(value);
  return value && Number.isFinite(date.getTime()) ? new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date) : '—';
}

export default function ManualEstimates({ user, month, onSaved, refresh = 0 }) {
  const [reload, setReload] = useState(0), [snapshot, setSnapshot] = useState(null);
  const { data, loading, error: loadError } = useResource('/manual-estimates', `${refresh}:${reload}`);
  const [form, setForm] = useState({ month: month || upcomingMonths().from, category: 'monthly_budget', calculationMode: 'additional', amount: '', notes: '' });
  const [formRevision, setFormRevision] = useState(''), [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false), [error, setError] = useState(null), [message, setMessage] = useState('');
  const [revoking, setRevoking] = useState(null), [page, setPage] = useState(1);
  const editable = can(user, 'upload'), rows = snapshot?.rows || [];
  const selected = rows.find(row => row.month === form.month && row.category === form.category);
  const currentPage = Math.min(page, Math.max(1, Math.ceil(rows.length / 20)));
  useEffect(() => { if (data) setSnapshot(data); }, [data]);
  useEffect(() => {
    if (!snapshot || dirty) return;
    const row = snapshot.rows.find(item => item.month === form.month && item.category === form.category);
    setForm(previous => ({ ...previous, amount: inputAmount(row?.amountCents), notes: row?.notes || '', calculationMode: calculationMode(row) }));
    setFormRevision(snapshot.revision);
  }, [snapshot, form.month, form.category, dirty]);

  function choose(values) {
    setForm(previous => ({ ...previous, ...values }));
    setDirty(false); setError(null); setMessage('');
  }
  function edit(name, value) { setDirty(true); setForm(previous => ({ ...previous, [name]: value })); setMessage(''); }
  async function save(mode, row = form) {
    setError(null); setMessage('');
    if (mode === 'save' && (!/^\d{4}-(0[1-9]|1[0-2])$/.test(form.month) || !/^\d+(\.\d{1,2})?$/.test(form.amount.trim()))) {
      setError(new Error('请选择月份，并输入非负金额，最多两位小数。')); return;
    }
    setBusy(true);
    try {
      const result = await api('/manual-estimates', { method: 'POST', body: {
        month: row.month, category: row.category, revision: mode === 'save' ? formRevision : snapshot.revision, mode,
        ...(mode === 'save' ? { amount: form.amount.trim(), notes: form.notes.trim(), calculationMode: form.category === 'monthly_budget' ? form.calculationMode : 'additional' } : {}),
      } });
      setSnapshot(result); setDirty(false); setRevoking(null);
      setMessage(mode === 'revoke' ? '已撤销，汇总已更新。' : mode === 'reconfirm' ? '已重新确认，汇总已更新。' : '已保存，汇总已更新。');
      onSaved?.();
    } catch (err) {
      setError(err);
      if (err.status === 409) {
        setRevoking(null);
        try {
          const current = await api('/manual-estimates');
          setSnapshot(current); setFormRevision(current.revision);
        } catch { setReload(value => value + 1); }
      }
    } finally { setBusy(false); }
  }

  return <section className="panel manual-estimates" aria-label="手动预估金额">
    <div className="section-heading"><h2>手动预估金额</h2><span className="unit-label">单位：元</span></div>
    <ErrorNotice error={error || loadError} />
    {message && <Notice type="success">{message}</Notice>}
    {editable && <form onSubmit={event => { event.preventDefault(); save('save'); }} className="manual-estimate-form">
      <fieldset disabled={busy || loading || !snapshot}>
        <label>预估月份<input type="month" required value={form.month} onChange={event => choose({ month: event.target.value })} /></label>
        <label>预估分类<select value={form.category} onChange={event => choose({ category: event.target.value })}>{Object.entries(CATEGORIES).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
        {form.category === 'monthly_budget' && <label>计入方式<select value={form.calculationMode} onChange={event => edit('calculationMode', event.target.value)}>{Object.entries(calculationLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>}
        <label>预估金额（元）<input type="text" inputMode="decimal" required placeholder="输入金额，如 2000000.00" value={form.amount} onChange={event => edit('amount', event.target.value)} /></label>
        <label className="manual-estimate-notes">备注（可选）<input maxLength={500} value={form.notes} onChange={event => edit('notes', event.target.value)} /></label>
        <button className="primary" type="submit">{busy ? '正在保存…' : selected?.status === 'stale' ? '确认并保存' : selected?.active ? '保存修改' : '保存预估'}</button>
      </fieldset>
      <p className="scope-note">{form.category === 'monthly_budget' && form.calculationMode === 'allowance' ? '填写该月预算总额度，扣除预算外付款占用后，剩余额度计入汇总。' : '新增预估金额叠加到现有付款，计入该月未付、未提交金额。'}同月同类再次保存会更新原金额。</p>
      {selected?.status === 'stale' && <Notice type="warning">{selected.reason || '对应底表已更新，请核对后重新确认；当前人工预估暂停计入。'}</Notice>}
    </form>}
    {loading && !snapshot ? <Loading /> : rows.length ? <>
      <div className="table-wrap"><table aria-label="手动预估记录"><thead><tr>{['月份', '分类', '计入方式', '预估金额（元）', '已占用（元）', '剩余额度（元）', '状态 / 备注', '操作人 / 日期', ...(editable ? ['操作'] : [])].map(title => <th key={title}>{title}</th>)}</tr></thead><tbody>{rows.slice((currentPage - 1) * 20, currentPage * 20).map(row => <tr key={`${row.month}:${row.category}`}>
        <td className="nowrap">{monthText(row.month)}</td><td>{CATEGORIES[row.category] || row.category}</td><td>{calculationLabels[calculationMode(row)]}</td><td className="numeric">{money(row.amountCents)}</td>
        <td className="numeric">{calculationMode(row) === 'allowance' && row.budgetUsage ? money(row.budgetUsage.occupiedCents) : '—'}</td><td className="numeric">{calculationMode(row) === 'allowance' && row.budgetUsage ? money(row.budgetUsage.remainingCents) : '—'}{calculationMode(row) === 'allowance' && row.budgetUsage?.overrunCents > 0 && <small className="manual-estimate-warning">超预算 {money(row.budgetUsage.overrunCents)} 元</small>}</td>
        <td className="manual-estimate-state"><strong className={row.status === 'stale' ? 'manual-estimate-warning' : ''}>{statusLabels[row.status] || row.status}</strong>{row.reason && <p>{row.reason}</p>}{row.notes && <p>{row.notes}</p>}
          {calculationMode(row) === 'allowance' && row.budgetUsage?.reviewCount > 0 && <details><summary className="manual-estimate-warning">{row.budgetUsage.reviewCount} 笔预算占用待核对</summary>{(row.budgetUsage.details || []).filter(item => item.status === 'review' || item.deductionStale).map((item, index) => <p key={item.targetId || index}>{item.supplier || '未填写供应商'} · {money(item.amountCents)} 元<br />{item.reason}{item.location && <><br />{item.location}</>}</p>)}</details>}
        </td>
        <td>{row.updatedBy || '—'}<small>{dateOnly(row.updatedAt)}</small></td>
        {editable && <td><div className="row-actions"><button type="button" className="text-button" disabled={busy || loading} aria-label={`修改${row.month}${CATEGORIES[row.category]}预估`} onClick={() => choose({ month: row.month, category: row.category, amount: inputAmount(row.amountCents), notes: row.notes || '', calculationMode: calculationMode(row) })}>修改</button>{row.status === 'stale' && <button type="button" className="text-button" disabled={busy || loading} aria-label={`重新确认${row.month}${CATEGORIES[row.category]}预估`} onClick={() => save('reconfirm', row)}>重新确认</button>}{row.status !== 'revoked' && <button type="button" className="text-button" disabled={busy || loading} aria-label={`撤销${row.month}${CATEGORIES[row.category]}预估`} onClick={() => { setError(null); setRevoking(row); }}>撤销</button>}</div></td>}
      </tr>)}</tbody></table></div>
      <Pager page={currentPage} total={rows.length} onChange={setPage} />
    </> : !loadError && !loading && <Empty title="暂无手动预估" />}
    <p className="scope-note">新文件覆盖同月同类时，人工预估暂停计入，重新确认后生效。</p>
    {revoking && <Modal title="撤销手动预估" onClose={() => { if (!busy) setRevoking(null); }}>
      <p>{monthText(revoking.month)} · {CATEGORIES[revoking.category]}</p><p>预估金额 {money(revoking.amountCents)} 元，撤销后不再计入汇总。</p>
      <ErrorNotice error={error} /><div className="modal-actions"><button disabled={busy} onClick={() => setRevoking(null)}>取消</button><button className="primary" disabled={busy} onClick={() => save('revoke', revoking)}>{busy ? '正在撤销…' : '确认撤销'}</button></div>
    </Modal>}
  </section>;
}
