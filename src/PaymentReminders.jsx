import { useState } from 'react';
import { api, useResource } from './api.js';
import { ErrorNotice, Loading, Modal, Notice } from './components.jsx';
import { money } from './format.js';

const states = { empty: '没有到期未付记录', sent: '已收到钉钉回执', sending: '发送中或回执待确认', stopped: '已停止', unconfirmed: '回执不明，请检查群消息' };

async function readMembers(file) {
  if (!/\.json$/i.test(file.name) || file.size > 128 * 1024) throw new Error('请选择不超过 128 KB 的 .json 名单。');
  let list;
  try { list = JSON.parse((await file.text()).replace(/^\uFEFF/, '')); }
  catch { throw new Error('无法读取名单，请检查 JSON 格式。'); }
  if (!Array.isArray(list) || !list.length) throw new Error('名单须为至少包含一人的 JSON 数组。');
  const names = new Set(), ids = new Set();
  return list.map((item, index) => {
    const name = typeof item?.name === 'string' && item.name.trim();
    const userId = typeof item?.userId === 'string' && item.userId.trim();
    if (!name || !userId) throw new Error(`第 ${index + 1} 项的 name 和 userId 须为非空字符串。`);
    if (names.has(name) || ids.has(userId)) throw new Error(`第 ${index + 1} 项的姓名或钉钉账号重复，请核对。`);
    names.add(name); ids.add(userId);
    return { name, userId };
  });
}

function ReminderRows({ rows, review = false }) {
  return <div className="table-wrap reminder-rows"><table aria-label={review ? '提醒前需核对' : '到期未付提醒预览'}>
    <thead><tr><th>供应商</th><th>应付日</th><th>未付（元）</th><th>OA 号</th><th>当前节点 / 状态</th><th>跟单员</th>{review && <th>暂停原因</th>}</tr></thead>
    <tbody>{rows.map((row, i) => <tr key={i}>
      <td>{row.supplier}<span className="cell-secondary">{row.sourceSheet} · 第 {row.sourceRow} 行</span></td>
      <td>{row.dueDate || '待核对'}<span className="cell-secondary">{row.source}</span></td>
      <td>{row.unpaidCents == null ? '待核对' : money(row.unpaidCents)}</td><td>{row.flowCode}</td>
      <td>{row.currentNode} · {row.status}<span className="cell-secondary">{row.nodeSource}</span></td>
      <td>{!review && row.mention ? <strong>@{row.owner}</strong> : row.owner}
        {!review && !row.mention && <span className="cell-secondary">{row.mentionedEarlier ? '本轮已 @' : '未匹配'}</span>}
      </td>
      {review && <td>{row.reason}</td>}
    </tr>)}</tbody>
  </table></div>;
}

export default function PaymentReminders({ onClose }) {
  const [refresh, setRefresh] = useState(0);
  const { data, loading, error } = useResource('/payment-reminders', refresh);
  const [step, setStep] = useState('');
  const [members, setMembers] = useState([]);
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
        changeStep(''); setRefresh(value => value + 1);
        setNotice(action === 'mentions' ? '已保存 @ 跟单员名单，提醒开关保持不变。' : action === 'pause' ? '已暂停群提醒' : '已启用，每周三 09:00（北京时间）检查。');
      }
    } catch (err) { setFailure(err); }
    finally { setBusy(false); }
  }
  function changeStep(value) { setStep(value); setMembers([]); setFailure(null); setNotice(''); }
  async function selectMembers(event) {
    const file = event.target.files[0];
    event.target.value = '';
    setMembers([]); setFailure(null);
    if (!file) return;
    setBusy(true);
    try { setMembers(await readMembers(file)); }
    catch (err) { setFailure(err); }
    finally { setBusy(false); }
  }
  return <Modal title="钉钉提醒 · 付款进度提醒群" onClose={onClose} wide>
    <div className="reminder-panel">
      <ErrorNotice error={error || failure} /><Notice>{notice}</Notice>
      {loading ? <Loading /> : data && <>
        <div className="section-heading">
          <h2>{data.enabled ? '已启用' : data.configured ? '已暂停' : '未绑定'} · 每周三 09:00（北京时间）</h2>
          <div className="download-actions">
            {data.configured && !step && <button disabled={busy} onClick={() => submit(data.enabled ? 'pause' : 'resume')}>{data.enabled ? '暂停提醒' : '恢复提醒'}</button>}
            {data.configured && (!step || step === 'mentions') && <button disabled={busy} aria-expanded={step === 'mentions'} onClick={() => changeStep(step ? '' : 'mentions')}>{step ? '收起 @ 设置' : '设置 @ 跟单员'}</button>}
            {step !== 'mentions' && <button disabled={busy} className={step || data.configured ? '' : 'primary'} onClick={() => changeStep(step ? '' : 'verify')}>{step ? '取消绑定' : data.configured ? '更换机器人' : '绑定群机器人'}</button>}
          </div>
        </div>
        {step === 'mentions' && data.configured && <div className="robot-setup">
          <p>当前名单 · {data.mentionNames?.join('、') || '尚未设置'}</p>
          <label>导入跟单员名单（JSON 数组，每项包含 name 和 userId）
            <input type="file" accept=".json,application/json" disabled={busy} onChange={selectMembers} />
          </label>
          {!!members.length && <p role="status">待保存 {members.length} 人 · {members.map(m => m.name).join('、')}</p>}
          <p>保存将替换原名单，不会发送消息。未匹配的跟单员仅显示姓名。</p>
          <button className="primary" disabled={busy || !members.length} onClick={() => submit('mentions', { members })}>确认保存</button>
        </div>}
        {(step === 'verify' || step === 'bind') && <form key={step} className="robot-setup" autoComplete="off" onSubmit={e => { e.preventDefault(); submit(step, Object.fromEntries(new FormData(e.currentTarget))); }}>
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
        <p className="unit-label">预览截至今天的到期未付款。每周三按当日数据汇总，付清后停止提醒。谈判日期优先，日期或付款依据冲突时暂停该笔。群提醒不受页面筛选影响。</p>
        {data.last && <p className="unit-label">最近一次 · {data.last.day} · {states[data.last.state]} · 已确认 {data.last.sent}/{data.last.batches} 条消息</p>}
        <div className="section-heading"><h2>{data.day} 提醒预览 · {data.rows.length} 笔</h2><button className="text-button" disabled={busy || step === 'mentions'} onClick={() => setRefresh(v => v + 1)}>刷新预览</button></div>
        <p className="unit-label">按已上传文件读取节点 · {data.schedule || '付款节奏未上传'} · {data.oa || 'OA 文件未上传，使用付款节奏中的节点'}</p>
        {data.rows.length ? <ReminderRows rows={data.rows} /> : <p className="brief-empty">暂无到期未付记录</p>}
        {!!data.review.length && <><h2>提醒前需核对 · {data.review.length} 笔</h2><ReminderRows rows={data.review} review /></>}
      </>}
    </div>
  </Modal>;
}
