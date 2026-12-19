import { useState } from 'react';
import { api, useResource } from './api.js';
import { ErrorNotice, Loading, Modal, Notice } from './components.jsx';
import { money } from './format.js';

const states = { empty: '没有到期未付记录', sent: '已收到钉钉回执', sending: '发送中或回执待确认', stopped: '已停止', unconfirmed: '回执不明，请检查群消息' };

function ReminderRows({ rows, review = false }) {
  return <div className="table-wrap reminder-rows"><table aria-label={review ? '提醒前需核对' : '到期未付提醒预览'}>
    <thead><tr><th>供应商</th><th>应付日</th><th>未付（元）</th><th>OA 号</th><th>当前节点 / 状态</th><th>跟单员</th>{review && <th>暂停原因</th>}</tr></thead>
    <tbody>{rows.map((row, i) => <tr key={i}>
      <td>{row.supplier}<span className="cell-secondary">{row.sourceSheet} · 第 {row.sourceRow} 行</span></td>
      <td>{row.dueDate || '待核对'}<span className="cell-secondary">{row.source}</span></td>
      <td>{row.unpaidCents == null ? '待核对' : money(row.unpaidCents)}</td><td>{row.flowCode}</td>
      <td>{row.currentNode} · {row.status}<span className="cell-secondary">{row.nodeSource}</span></td><td>{row.owner}</td>
      {review && <td>{row.reason}</td>}
    </tr>)}</tbody>
  </table></div>;
}

export default function PaymentReminders({ onClose }) {
  const [refresh, setRefresh] = useState(0);
  const { data, loading, error } = useResource('/payment-reminders', refresh);
  const [step, setStep] = useState('');
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState(null);
  const [notice, setNotice] = useState('');
  async function submit(action, fields = {}) {
    setBusy(true); setFailure(null); setNotice('');
    try {
      if (action === 'verify') {
        await api('/payment-reminders/verify', { method: 'POST', body: fields });
        setStep('bind');
      } else {
        await api('/payment-reminders', { method: 'POST', body: { action, ...fields } });
        setStep(''); setRefresh(value => value + 1);
        setNotice(action === 'pause' ? '已暂停群提醒' : '已启用，下次北京时间 09:00 检查。');
      }
    } catch (err) { setFailure(err); }
    finally { setBusy(false); }
  }
  function changeStep(value) { setStep(value); setFailure(null); setNotice(''); }
  return <Modal title="钉钉提醒 · 付款进度提醒群" onClose={onClose} wide>
    <div className="reminder-panel">
      <ErrorNotice error={error || failure} /><Notice>{notice}</Notice>
      {loading ? <Loading /> : data && <>
        <div className="section-heading">
          <h2>{data.enabled ? '已启用' : data.configured ? '已暂停' : '未绑定'} · 每天 09:00（北京时间）</h2>
          <div className="download-actions">
            {data.configured && !step && <button disabled={busy} onClick={() => submit(data.enabled ? 'pause' : 'resume')}>{data.enabled ? '暂停提醒' : '恢复提醒'}</button>}
            <button disabled={busy} className={step || data.configured ? '' : 'primary'} onClick={() => changeStep(step ? '' : 'verify')}>{step ? '取消绑定' : data.configured ? '更换机器人' : '绑定群机器人'}</button>
          </div>
        </div>
        {step && <form key={step} className="robot-setup" autoComplete="off" onSubmit={e => { e.preventDefault(); submit(step, Object.fromEntries(new FormData(e.currentTarget))); }}>
          {step === 'verify' ? <>
            <p>在钉钉「付款进度提醒群」添加自定义机器人，安全设置选“加签”。验证消息只含验证码。</p>
            <label>Webhook 地址<input required name="webhook" type="password" autoComplete="new-password" /></label>
            <label>加签密钥<input required name="secret" type="password" autoComplete="new-password" placeholder="SEC 开头" /></label>
            <button disabled={busy}>发送群验证码</button>
          </> : <>
            <p>请确认验证码来自「付款进度提醒群」。绑定后会向该群发送下方所列付款信息，不 @ 全员。</p>
            <label>群验证码<input name="code" inputMode="numeric" autoComplete="off" required pattern="[0-9]{6}" placeholder="6 位，10 分钟有效" /></label>
            <button type="button" disabled={busy} onClick={() => changeStep('verify')}>重新填写</button>
            <button className="primary" disabled={busy}>确认群并启用</button>
          </>}
        </form>}
        <p className="unit-label">包含今天到期和以前未付的各月记录，付清后停止。谈判日期优先，日期或付款依据冲突时暂停该笔。群提醒不受页面筛选影响。</p>
        {data.last && <p className="unit-label">最近一次 · {data.last.day} · {states[data.last.state]} · 已确认 {data.last.sent}/{data.last.batches} 条消息</p>}
        <div className="section-heading"><h2>{data.day} 提醒预览 · {data.rows.length} 笔</h2><button className="text-button" disabled={busy} onClick={() => setRefresh(v => v + 1)}>刷新预览</button></div>
        <p className="unit-label">按已上传文件读取节点 · {data.schedule || '付款节奏未上传'} · {data.oa || 'OA 文件未上传，使用付款节奏中的节点'}</p>
        {data.rows.length ? <ReminderRows rows={data.rows} /> : <p className="brief-empty">暂无到期未付记录</p>}
        {!!data.review.length && <><h2>提醒前需核对 · {data.review.length} 笔</h2><ReminderRows rows={data.review} review /></>}
      </>}
    </div>
  </Modal>;
}
