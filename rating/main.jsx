import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { api, download, setCsrf } from './api.js';
import { RATING_BANDS, RATING_PERMISSIONS, RATING_MONTH_LABELS, ratingMonth, defaultRatingMonth, ratingReferenceText, ratingBandScore, isWeightedRule, ratingModel, calculateRating, QCDS_RULE } from '../shared/rating.js';
import { PASSWORD_MESSAGE } from '../shared/password.js';
import FulfillmentImport from './FulfillmentImport.jsx';
import Scoring from './Scoring.jsx';
import RulesEditor from './RulesEditor.jsx';
import Radar from './Radar.jsx';
import { hasRating, ratingRows } from './dashboard-data.js';
import './style.css';
const Feedback = React.createContext({ error: '', busy: false });
const scoreText = value => value == null ? '—' : Number(value).toFixed(1);
const dateText = value => value ? new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date(value)) : '—';
const allowed = (u, p) => u.isAdmin || u.permissions.includes(p);
const SYSTEM_PAGES = [['records', '过程监控'], ['suppliers', '供应商管理'], ['manage', '评价管理'], ['rules', '评价内容设置'], ['users', '用户管理'], ['history', '操作记录']];
function Modal({ title, onClose, children, className }) { const feedback = React.useContext(Feedback); const ref = useRef(); useEffect(() => { ref.current.showModal(); }, []); return <dialog ref={ref} className={className} onCancel={e => { e.preventDefault(); if (!feedback.busy) onClose(); }}><header><h2>{title}</h2><button disabled={feedback.busy} onClick={onClose} aria-label="关闭">×</button></header>{feedback.error && <div className="alert" role="alert">{feedback.error}</div>}{children}</dialog>; }
function Empty({ children = '暂无记录' }) { return <div className="empty">{children}</div>; }
function App() {
  const [user, setUser] = useState(null), [ready, setReady] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState(''), [busy, setBusy] = useState(false);
  const [bootstrap, setBootstrap] = useState(null), [month, setMonth] = useState(null), [bundle, setBundle] = useState(null), [board, setBoard] = useState(null), [revision, setRevision] = useState(0);
  const loadedScope = useRef('');
  const [page, setPage] = useState('score'), [systemPage, setSystemPage] = useState('records'), [password, setPassword] = useState(false);
  const [supplierFilter, setSupplierFilter] = useState(''), [grade, setGrade] = useState(''), [period, setPeriod] = useState('month'), [details, setDetails] = useState(null), [modelFilter, setModelFilter] = useState('');
  const navigate = id => { if (SYSTEM_PAGES.some(([key]) => key === id)) { setPage('system'); setSystemPage(id); } else setPage(id); setNotice(''); setError(''); };
  const logged = data => { setCsrf(data.csrfToken); setUser(data.user); setError(''); setMonth(null); setBootstrap(null); setBundle(null); setBoard(null); setSupplierFilter(''); setModelFilter(''); setGrade(''); setPeriod('month'); setDetails(null); };
  useEffect(() => { api('/auth/session').then(logged).catch(e => { if (e.status !== 401) setError(e.message); }).finally(() => setReady(true)); const expired = () => { setUser(null); setBundle(null); setBoard(null); setCsrf(''); setError('登录已失效，请重新登录'); }; window.addEventListener('rating-expired', expired); return () => window.removeEventListener('rating-expired', expired); }, []);
  useEffect(() => { if (!user || user.mustChangePassword) return; let live = true; const scope = `${user.id}/${month}`; if (loadedScope.current !== scope) { setBundle(null); setBoard(null); loadedScope.current = scope; }
    if (month === null) {
      api('/bootstrap').then(b => { if (live) setMonth(defaultRatingMonth(b.months)); }).catch(e => { if (live) setError(e.message); });
    } else {
      Promise.all([api('/bootstrap'), month ? api(`/months/${month}`).catch(e => { if (e.status === 404) return null; throw e; }) : Promise.resolve(null), month && allowed(user, 'dashboard') ? api(`/dashboard?year=${month.slice(0, 4)}`) : Promise.resolve(null)]).then(([b, m, d]) => { if (live) { setBootstrap(b); setBundle(m); setBoard(d); } }).catch(e => { if (live) setError(e.message); });
    }
    return () => { live = false; }; }, [user?.id, user?.mustChangePassword, month, revision]);
  async function perform(fn, message = '已保存') { setBusy(true); setError(''); setNotice(''); try { const result = await fn(); setRevision(n => n + 1); setNotice(message); return result || true; } catch (e) { setError(e.message); return false; } finally { setBusy(false); } }
  async function logout() { await perform(async () => { await api('/auth/logout', { method: 'POST', body: {} }); setUser(null); setCsrf(''); Object.keys(sessionStorage).filter(k => k.startsWith(`supplier-rating:${user.id}:`)).forEach(k => sessionStorage.removeItem(k)); setBootstrap(null); setBundle(null); setBoard(null); }, ''); }
  const model = period === 'month' ? ratingModel(bundle?.rule || bootstrap?.rule) : modelFilter || ratingModel(bundle?.rule || bootstrap?.rule);
  const scoredSuppliers = [...new Map(ratingRows(board, { month, period, model, grade: model === 'legacy' ? grade : '' }).filter(hasRating).map(row => [row.supplierId, row])).values()];
  const selectedSupplier = scoredSuppliers.some(row => row.supplierId === supplierFilter) ? supplierFilter : '';
  useEffect(() => { if (board && supplierFilter && !selectedSupplier) setSupplierFilter(''); }, [board, supplierFilter, selectedSupplier]);
  if (!ready) return <Empty>正在加载…</Empty>;
  if (!user) return <Auth onLogin={logged} error={error} />;
  if (user.mustChangePassword) return <div className="auth"><section className="auth-card"><Brand /><h1>设置自己的密码</h1><Password onSaved={logged} /><button onClick={logout}>退出登录</button></section></div>;
  const systemPages = SYSTEM_PAGES.filter(([id]) => id === 'records' ? allowed(user, 'rate') : user.isAdmin);
  const pages = [...(allowed(user, 'rate') ? [['score', '月度打分', '✎']] : []), ...(allowed(user, 'dashboard') ? [['dashboard', '汇总看板', '▥']] : []), ...(systemPages.length ? [['system', '系统操作', '⚙']] : [])];
  const active = pages.some(p => p[0] === page) ? page : pages[0]?.[0];
  const activeSystem = systemPages.some(([id]) => id === systemPage) ? systemPage : systemPages[0]?.[0];
  const guideRule = isWeightedRule(bundle?.rule) ? bundle.rule : isWeightedRule(bootstrap?.rule) ? bootstrap.rule : QCDS_RULE;
  return <Feedback.Provider value={{ error, busy }}><div className="shell"><aside><Brand /><p className="sidebar-note">采购履约 · 月度评价</p><nav aria-label="主导航">{pages.map(([id, label, icon]) => <button key={id} className={active === id ? 'active' : ''} onClick={() => navigate(id)}><span>{icon}</span>{label}</button>)}</nav><div className="account"><div className="avatar">{user.displayName.slice(0, 1)}</div><strong>{user.displayName}</strong><small>{user.isAdmin ? '管理员' : '评价人'}</small><div className="account-actions"><button onClick={() => setPassword(true)}>修改密码</button><button disabled={busy} onClick={logout}>退出登录</button></div></div></aside>
    <main><header className="top"><div><p className="eyebrow">SUPPLIER PERFORMANCE</p><h1>{pages.find(p => p[0] === active)?.[1] || '供应商评级'}</h1><p className="muted">以履约事实为依据，让每一次评价都有迹可循。</p></div><div className="top-controls">{active === 'score' && user.isAdmin && bootstrap && <button className="primary" onClick={() => navigate('rules')}>编辑标准与参考分档</button>}<label>评价月份<input type="month" value={month || ''} disabled={month === null} max={ratingMonth()} onChange={e => { if (e.target.value) { setMonth(e.target.value); setSupplierFilter(''); setModelFilter(''); setGrade(''); } }} /></label></div></header>
    {error && <div className="alert" role="alert">{error}</div>}{notice && <div className="notice" role="status">{notice}</div>}
    {!bootstrap ? <Empty>正在加载…</Empty> : <>
      {active === 'score' && <>{bundle ? <Scoring key={`${user.id}/${month}/${bundle.rule.id}`} bundle={bundle} user={user} perform={perform} busy={busy} Modal={Modal} /> : <Empty>{month ? `${month} 尚未开启，请联系管理员设置评价范围。` : '暂无可查看的评价月份，请联系管理员开启月份并设置评价范围。'}</Empty>}<ScoreRules rule={bundle?.rule || bootstrap.rule} currentMonth={!!bundle} /></>}
      {active === 'dashboard' && <>
        <section className="panel qcds-model" aria-labelledby="qcds-title">
          <div className="section-heading"><div><h2 id="qcds-title">供应商 QCDS 考核模型</h2><p className="muted">四个维度加权打分，综合评价供应商表现。</p></div></div>
          <p className="qcds-responsibility">采购履约部负责<strong>交付（D）</strong>和<strong>服务（S）</strong>评分。</p>
          <div className="qcds-grid">
            <article className="qcds-card">
              <header><h3>质量 Q</h3><strong>40%</strong></header>
              <p>来料批次合格率、产线不良率：既看来料是否合格，也看投入产线后的不良情况。</p>
              <p className="qcds-criterion">重大质量事故导致停线：质量项扣完，并执行一票否决。</p>
            </article>
            <article className="qcds-card">
              <header><h3>成本 C</h3><strong>30%</strong></header>
              <p>结合降本配合度与付款条件评价，不能只看采购单价。</p>
              <p className="qcds-criterion">市场均价下降，供应商却不降反涨：成本项直接不及格。</p>
            </article>
            <article className="qcds-card qcds-owned">
              <header><h3>交付 D</h3><strong>20%</strong></header>
              <span className="qcds-owner">采购履约部评分</span>
              <p>{guideRule.items.filter(i => i.group === '交付').map(i => `${i.name} ${i.weight}%`).join('、')}。</p>
              <p className="qcds-criterion">{guideRule.cap ? `${guideRule.items.find(i => i.id === guideRule.cap.itemId)?.name} ≤ ${ratingBandScore(guideRule.items.find(i => i.id === guideRule.cap.itemId), guideRule.cap.threshold)} 分时，个人交付分最高 ${guideRule.cap.max} 分。` : '各项分别评分，再按组内权重计算交付分。'}</p>
            </article>
            <article className="qcds-card qcds-owned">
              <header><h3>服务 S</h3><strong>10%</strong></header>
              <span className="qcds-owner">采购履约部评分</span>
              <p>{guideRule.items.filter(i => i.group === '服务').map(i => `${i.name} ${i.weight}%`).join('、')}。</p>
              <p className="qcds-criterion">各项分别评分并加权；低分只影响对应项目，不扣光整个服务维度。</p>
            </article>
          </div>
          <p className="qcds-note muted">新版贡献分 = 交付分 × 20% + 服务分 × 10%，满分 30；质量、成本仅作模型说明，暂不计算完整 QCDS 总分。具体项目以对应月份规则为准。</p>
        </section>
        <section className="panel filters">
          <label>供应商名称<select value={selectedSupplier} onChange={e => setSupplierFilter(e.target.value)}><option value="">全部供应商</option>{scoredSuppliers.map(s => <option key={s.supplierId} value={s.supplierId}>{s.name}</option>)}</select></label>
          <label>统计期间<select value={period} onChange={e => setPeriod(e.target.value)}><option value="month">当前月份</option>{[1, 2, 3, 4].map(q => <option key={q} value={`Q${q}`}>{q}季度</option>)}<option value="year">全年</option></select></label>
          {period !== 'month' && <label>评分口径<select value={model} onChange={e => { setModelFilter(e.target.value); setGrade(''); }}><option value="ds">交付 / 服务 · 贡献分30</option><option value="legacy">历史履约评分 · 总分100</option></select></label>}
          {model === 'legacy' && <label>等级<select value={grade} onChange={e => setGrade(e.target.value)}><option value="">全部等级</option>{['A', 'B', 'C', 'D'].map(g => <option key={g}>{g}</option>)}</select></label>}
          {month && allowed(user, 'export') && (bundle || period !== 'month') && <button onClick={() => perform(() => download(period === 'month' ? `/months/${month}/export` : `/dashboard/export?${new URLSearchParams({ year: month.slice(0, 4), period, model, ...(selectedSupplier ? { supplier: selectedSupplier } : {}), ...(model === 'legacy' && grade ? { grade } : {}) })}`), '报告已下载')}>导出{period === 'month' ? '当月' : '筛选期间'}报告</button>}
        </section>
        <Dashboard bundle={bundle} perform={perform} busy={busy} board={board} month={month} supplier={selectedSupplier} period={period} grade={model === 'legacy' ? grade : ''} model={model} user={user} showDetails={async row => { const result = await perform(() => api(`/months/${row.month}`), ''); if (result) setDetails({ ...result, selected: row.supplierId }); }} />
      </>}
      {active === 'system' && <>
        <div className="panel system-tabs" role="group" aria-label="系统操作功能">{systemPages.map(([id, label]) => <button key={id} className={activeSystem === id ? 'active' : ''} aria-pressed={activeSystem === id} onClick={() => navigate(id)}>{label}</button>)}</div>
        <section aria-label={systemPages.find(([id]) => id === activeSystem)?.[1]}>
          {activeSystem === 'records' && (bundle ? <Records key={month} bundle={bundle} user={user} perform={perform} busy={busy} /> : <Empty>请先开启月份并上传采购履约表。</Empty>)}
          {['manage', 'suppliers'].includes(activeSystem) && <Management key={`${activeSystem}/${month}`} view={activeSystem} onNavigate={navigate} bootstrap={bootstrap} bundle={bundle} month={month} perform={perform} busy={busy} />}
          {activeSystem === 'rules' && <section className="panel"><h2>评价内容设置</h2><RulesEditor key={bootstrap.rule.id} rule={bootstrap.rule} perform={perform} busy={busy} /></section>}
          {activeSystem === 'users' && <Users perform={perform} busy={busy} revision={revision} user={user} onSelfChanged={logout} />}
          {activeSystem === 'history' && <History month={month} revision={revision} />}
        </section>
      </>}
    </>}
    <footer>供应商评级 · 人工履约评价 · 日期按北京时间</footer></main>
    {password && <Modal title="修改密码" onClose={() => setPassword(false)}><Password onSaved={data => { logged(data); setPassword(false); }} /></Modal>}
    {details && <Modal title="个人评分明细" onClose={() => setDetails(null)}><ScoreDetails details={details} canReject={user.isAdmin} perform={perform} busy={busy} onRejected={score => setDetails(current => ({ ...current, scores: current.scores.map(s => s.supplier_id === score.supplier_id && s.user_id === score.user_id ? score : s) }))} /></Modal>}
  </div></Feedback.Provider>;
}
function Brand() { return <div className="brand"><span className="brand-icon">S</span><div>供应商评级<small>SUPPLIER RATING</small></div></div>; }
function Auth({ onLogin, error }) { const [failure, setFailure] = useState(''), [busy, setBusy] = useState(false); async function submit(e) { e.preventDefault(); setBusy(true); const form = new FormData(e.currentTarget); try { onLogin(await api('/auth/login', { method: 'POST', body: Object.fromEntries(form) })); } catch (err) { setFailure(err.message); } finally { setBusy(false); } } return <div className="auth"><section className="auth-intro"><span className="eyebrow">SUPPLIER PERFORMANCE</span><h1>每一份承诺，<br />都值得认真衡量。</h1><p>交期 · 数量 · 配合<br />连接评价、过程与改善的供应商履约工作台。</p><div className="intro-grid"><span>01<br />独立评价</span><span>02<br />过程留痕</span><span>03<br />月度复盘</span></div></section><section className="auth-card"><Brand /><h2>登录供应商评级</h2><p className="muted">使用管理员为您分配的评级账号。</p>{(failure || error) && <div className="alert">{failure || error}</div>}<form onSubmit={submit}><label>账号<input name="username" autoComplete="username" required autoFocus /></label><label>密码<input name="password" type="password" autoComplete="current-password" required /></label><button className="primary" disabled={busy}>{busy ? '正在登录…' : '登录'}</button></form><small className="muted">独立账号 · 安全保存 · 权限控制</small></section></div>; }
function Password({ onSaved }) { const [error, setError] = useState(''), [busy, setBusy] = useState(false); return <form onSubmit={async e => { e.preventDefault(); const data = Object.fromEntries(new FormData(e.currentTarget)); if (data.newPassword !== data.confirm) return setError('两次密码不一致'); setBusy(true); try { onSaved(await api('/auth/password', { method: 'POST', body: data })); } catch (err) { setError(err.message); } finally { setBusy(false); } }}><label>当前密码<input name="currentPassword" type="password" autoComplete="current-password" required /></label><label>新密码<input name="newPassword" type="password" autoComplete="new-password" required /></label><label>确认新密码<input name="confirm" type="password" autoComplete="new-password" required /></label><small>{PASSWORD_MESSAGE}</small>{error && <div className="alert">{error}</div>}<button className="primary" disabled={busy}>保存新密码</button></form>; }
function Stat({ title, value }) { return <div className="stat"><span>{title}</span><strong>{value}</strong></div>; }
function Bars({ data, color = '#ff6975', max = 100 }) { return <div className="chart" role="img" aria-label={data.map(d => `${d.label}：${d.value == null ? '暂无数据' : scoreText(d.value)}`).join('；')}><div className="gridlines">{[100, 75, 50, 25, 0].map(n => <span key={n}>{Math.round(n * max / 100)}</span>)}</div><div className="bars">{data.map(d => <div className="bar-column" key={d.label}><div className="bar-space"><span className="bar-number">{d.grade && d.grade !== '—' ? `${d.grade} · ` : ''}{scoreText(d.value)}</span><div className="bar" style={{ height: `${d.value == null ? 0 : Math.max(0, Math.min(100, d.value / max * 100))}%`, background: color }} /></div><strong>{d.label}</strong></div>)}</div></div>; }
function Dashboard({ board, bundle, month, supplier, period, grade, model, user, showDetails, perform, busy }) {
  const [selected, setSelected] = useState([]), [rejecting, setRejecting] = useState(null);
  useEffect(() => { setSelected([]); setRejecting(null); }, [month, supplier, period, grade, model]);
  if (!board) return <Empty>暂无可查看的汇总数据。</Empty>;
  const weighted = model === 'ds';
  const rows = ratingRows(board, { month, period, model, grade }).filter(row => !supplier || row.supplierId === supplier);
  const canBatchReject = user.isAdmin && period === 'month' && bundle?.month.month === month && bundle.month.status === 'open';
  const scoreKey = score => JSON.stringify([score.month, score.supplier_id, score.user_id, score.revision]);
  const available = canBatchReject ? bundle.scores.filter(score => score.status === 'submitted' && rows.some(row => row.supplierId === score.supplier_id && !row.exempt)) : [];
  const selectedScores = available.filter(score => selected.includes(scoreKey(score)));
  function toggleScore(score, checked) { const key = scoreKey(score); setSelected(current => checked ? [...new Set([...current, key])] : current.filter(value => value !== key)); }
  async function rejectSelected() {
    const result = await perform(() => api(`/months/${month}/scores/reject`, { method: 'POST', body: { ruleId: rejecting.ruleId, entries: rejecting.scores.map(score => ({ supplierId: score.supplier_id, userId: score.user_id, revision: score.revision })) } }), `已驳回 ${rejecting.scores.length} 份评分，等待所选评价人重新提交`);
    if (result) { setSelected([]); setRejecting(null); }
  }
  const focus = supplier || rows[0]?.supplierId;
  const focusRow = rows.find(s => s.supplierId === focus);
  const dimensions = weighted ? ['交付', '服务'] : [...new Set(rows.flatMap(s => Object.keys(s.groups)))];
  const quarterly = [1, 2, 3, 4].map(q => { const s = board.periods.find(s => s.supplierId === focus && s.period === `Q${q}` && (s.model || 'legacy') === model); return { label: `${q}季度`, value: s?.total, grade: weighted ? undefined : s?.grade }; });
  const periodLabel = period === 'month' ? month : `${month.slice(0, 4)}年 · ${period === 'year' ? '全年' : period.replace('Q', '') + '季度'}`;
  const stats = { graded: rows.filter(s => s.total != null).length, pending: rows.filter(s => s.total == null && !s.exempt).length, low: rows.filter(s => ['C', 'D'].includes(s.grade)).length };
  return <>
    <div className="stats"><Stat title="供应商" value={rows.length} /><Stat title="已有评分" value={stats.graded} /><Stat title="待评分" value={stats.pending} />{weighted ? <Stat title={period === 'month' ? '已提交 / 应评人次' : '统计口径'} value={period === 'month' ? `${rows.reduce((n, r) => n + r.count, 0)} / ${rows.reduce((n, r) => n + r.expected, 0)}` : '贡献分 / 30'} /> : <Stat title="需关注 C / D" value={stats.low} />}</div>
    {period !== 'month' && <p className="muted">当前仅汇总{weighted ? '新版交付 / 服务' : '历史履约'}评分；不同满分口径不混算，缺评不补零。</p>}
    <div className="charts">
      <section className="panel"><h2>{weighted ? '每季度贡献分（满分30）' : '每季度评估等级'}</h2><p className="muted">{focusRow?.name || '请选择供应商'} · {month.slice(0, 4)}年 · 已结月月份等权平均</p><Bars data={quarterly} max={weighted ? 30 : 100} /></section>
      <section className="panel"><h2>{weighted ? '交付与服务（各100分）' : '评估项目分数'}</h2><p className="muted">{focusRow?.name || '请选择供应商'} · {periodLabel}</p><Bars color="#ffb14b" max={weighted ? 100 : Math.max(50, ...Object.values(focusRow?.groups || {}).filter(v => v != null))} data={Object.entries(focusRow?.groups || {}).map(([label, value]) => ({ label, value }))} />{focusRow?.mixedRules && <small>跨规则版本：仅汇总可比项目，缺项留空；同口径总分按月等权。</small>}</section>
    </div>
    {weighted && <Radar rows={rows.filter(hasRating)} periodLabel={periodLabel} />}
    <section className="panel"><div className="section-heading"><h2>供应商评价汇总</h2><small>{weighted ? '个人先封顶，再取平均 · 贡献分满分30 · 暂不评综合等级' : '人工评价分 · 未评不计零 · A≥90 / B≥80 / C≥70 / D＜70'}</small></div>
      {canBatchReject && <div className="actions rating-reject-actions"><label className="check"><input type="checkbox" aria-label="全选当前列表的已评人" disabled={busy || !available.length} checked={available.length > 0 && selectedScores.length === available.length} onChange={e => setSelected(e.target.checked ? available.map(scoreKey) : [])} />全选当前已评人</label><button disabled={busy || !selectedScores.length} onClick={() => setRejecting({ scores: selectedScores, ruleId: bundle.rule.id })}>批量驳回（{selectedScores.length}）</button><small>在“已评人”列勾选具体人员，只驳回选中的评分。</small></div>}
      {rejecting && <Modal title="确认批量驳回" onClose={() => setRejecting(null)}><p>将驳回以下 {rejecting.scores.length} 份评分，暂不计入汇总。原分数和依据保留，未选中的评分不受影响。</p><div className="scroll"><table><thead><tr><th>供应商名称</th><th>评价人</th></tr></thead><tbody>{rejecting.scores.map(score => <tr key={scoreKey(score)}><td>{rows.find(row => row.supplierId === score.supplier_id)?.name}</td><td>{score.raterName}</td></tr>)}</tbody></table></div><div className="actions"><button disabled={busy} onClick={() => setRejecting(null)}>取消</button><button className="primary" disabled={busy} onClick={rejectSelected}>确认驳回</button></div></Modal>}
      {!rows.length ? <Empty>当前筛选下暂无结果。跨期汇总只显示有权查看的完整数据范围。</Empty> : <div className="scroll"><table><thead><tr><th>供应商名称</th><th>已评人</th><th>评价期间</th>{dimensions.map(g => <th key={g}>{g}{weighted ? ' / 100' : ''}</th>)}<th>{weighted ? '贡献分 / 30' : '总分'}</th>{!weighted && <th>级别</th>}<th>{period === 'month' ? '已评 / 应评' : '有效月份'}</th><th>说明</th>{user.isAdmin && period === 'month' && <th>个人评分</th>}</tr></thead><tbody>{rows.map(s => <tr key={`${s.supplierId}/${s.model || 'legacy'}`}><td>{s.name}</td><td className="rated-by-cell">{canBatchReject ? <div className="rated-by-list">{available.filter(score => score.supplier_id === s.supplierId).map(score => <label className="check" key={scoreKey(score)}><input type="checkbox" aria-label={`${s.name} · ${score.raterName} · 选择驳回`} disabled={busy} checked={selected.includes(scoreKey(score))} onChange={e => toggleScore(score, e.target.checked)} />{score.raterName}</label>)}{!available.some(score => score.supplier_id === s.supplierId) && '—'}</div> : (s.ratedBy || []).join('、') || '—'}</td><td>{s.month || `${month.slice(0, 4)} ${s.period}`}</td>{dimensions.map(g => <td key={g}>{scoreText(s.groups[g])}</td>)}<td className="total">{scoreText(s.total)}</td>{!weighted && <td><span className={`grade grade-${s.grade}`}>{s.grade}</span></td>}<td>{period === 'month' ? `${s.count} / ${s.expected}` : s.months.join('、')}</td><td>{s.exempt ? `不参评：${s.reason}` : period === 'month' ? `${RATING_MONTH_LABELS[s.status]}${s.count < s.expected ? ' · 部分评分' : ''}${s.capCount ? ` · ${s.capCount}份评价触发交付封顶` : ''}` : `${s.partial ? '阶段结果 / 含缺评' : '完整期间'}${s.mixedRules ? ' · 跨规则版本' : ''}`}</td>{user.isAdmin && period === 'month' && <td><button onClick={() => showDetails(s)}>查看</button></td>}</tr>)}</tbody></table></div>}
    </section>
  </>;
}
function ScoreDetails({ details, canReject, perform, busy, onRejected }) {
  const weighted = isWeightedRule(details.rule);
  async function reject(score) {
    const name = details.assignments.find(a => a.supplier_id === score.supplier_id)?.name || '';
    if (!window.confirm(`驳回“${name}”的 ${score.raterName} 评分？驳回后暂不计入汇总，原分数和依据保留供重新评分。`)) return;
    const result = await perform(() => api(`/months/${score.month}/scores/${score.supplier_id}/raters/${score.user_id}/reject`, { method: 'POST', body: { revision: score.revision, ruleId: details.rule.id } }), `${name}：已驳回 ${score.raterName} 的评分，等待重新提交`);
    if (result) onRejected(result);
  }
  return <div className="scroll"><table><thead><tr><th>评价人</th><th>状态</th>{details.rule.items.map(i => <th key={i.id}>{i.name}</th>)}{weighted && <><th>交付 / 100</th><th>服务 / 100</th></>}<th>{weighted ? '贡献分 / 30' : '总分'}</th>{weighted && <th>封顶说明</th>}{canReject && <th>操作</th>}</tr></thead><tbody>{details.scores.filter(s => s.supplier_id === details.selected).map(s => {
    const result = calculateRating(details.rule, s.scores), submitted = s.status === 'submitted';
    return <tr key={s.user_id}><td>{s.raterName}</td><td>{submitted ? '已提交' : s.status === 'rejected' ? '已驳回 · 待重评' : '草稿 · 未计入汇总'}</td>{details.rule.items.map(i => <td key={i.id}><strong>{s.scores[i.id] ?? '—'}</strong><small>{s.notes[i.id] || '—'}</small></td>)}{weighted && <><td>{scoreText(submitted ? result.groups['交付'] : null)}</td><td>{scoreText(submitted ? result.groups['服务'] : null)}</td></>}<td>{scoreText(submitted ? result.total : null)}</td>{weighted && <td>{submitted && result.capApplied ? '急单低分，交付最高70' : '—'}</td>}{canReject && <td>{submitted ? <button disabled={busy || details.month.status !== 'open'} title={details.month.status !== 'open' ? '请先恢复或重开此月份' : ''} onClick={() => reject(s)}>驳回重评</button> : '—'}</td>}</tr>;
  })}</tbody></table></div>;
}
function Records({ bundle, user, perform, busy }) {
  const [editing, setEditing] = useState(null);
  const blank = () => ({ id: crypto.randomUUID(), month: bundle.month.month, ruleId: bundle.rule.id, supplierId: bundle.assignments[0]?.supplier_id || '', item: bundle.rule.items[0].id, issue: '', attribution: '', action: '', owner: '', dueDate: '', completedDate: '', state: '待处理', review: '', revision: 0 });
  return <section className="panel"><div className="section-heading"><div><h2>履约过程监控</h2><p className="muted">记录事实与改善进度。结月后仍可跟进整改，已发布报告保留当时快照。</p></div><button className="primary" disabled={busy || !bundle.assignments.length} onClick={() => setEditing(blank())}>新增记录</button></div>{!bundle.records.length ? <Empty>暂无过程记录。</Empty> : <div className="scroll"><table><thead><tr>{['供应商', '项目', '问题及依据', '负责人', '计划完成', '实际完成', '状态', '采购复核', '操作'].map(h => <th key={h}>{h}</th>)}</tr></thead><tbody>{bundle.records.map(r => <tr key={r.id}><td>{bundle.assignments.find(a => a.supplier_id === r.supplier_id)?.name}</td><td>{r.itemName || bundle.rule.items.find(i => i.id === r.item)?.name}{r.sourceRuleId && r.sourceRuleId !== bundle.rule.id && <small>原规则 V{r.sourceRuleId}</small>}</td><td>{r.issue}</td><td>{r.owner}</td><td>{r.dueDate || '—'}</td><td>{r.completedDate || '—'}</td><td>{r.state}</td><td>{r.review || '—'}</td><td><button onClick={() => setEditing({ ...r, supplierId: r.supplier_id })}>查看 / 编辑</button></td></tr>)}</tbody></table></div>}
  {editing && <Modal title="过程记录" onClose={() => setEditing(null)}><form onSubmit={async e => { e.preventDefault(); if (await perform(() => api(`/records/${editing.id}`, { method: 'PUT', body: editing }))) setEditing(null); }}><div className="form-grid"><label>供应商<select required disabled={editing.revision > 0} value={editing.supplierId} onChange={e => setEditing({ ...editing, supplierId: e.target.value })}>{bundle.assignments.map(a => <option key={a.supplier_id} value={a.supplier_id}>{a.name}</option>)}</select></label><label>关联项目<select disabled={editing.revision > 0 && editing.sourceRuleId !== bundle.rule.id} value={editing.item} onChange={e => setEditing({ ...editing, item: e.target.value })}>{editing.revision > 0 && editing.sourceRuleId !== bundle.rule.id ? <option value={editing.item}>{editing.itemName || bundle.rule.items.find(i => i.id === editing.item)?.name || editing.item}</option> : bundle.rule.items.map(i => <option key={i.id} value={i.id}>{i.name}</option>)}</select></label>{[['issue', '问题及依据'], ['attribution', '责任归属（供应商 / 我方 / 共同）'], ['action', '改善措施'], ['owner', '负责人'], ['dueDate', '计划完成日期'], ['completedDate', '实际完成日期'], ['review', '采购复核意见']].map(([key, label]) => <label key={key}>{label}{key.endsWith('Date') ? <input type="date" value={editing[key]} onChange={e => setEditing({ ...editing, [key]: e.target.value })} /> : <textarea required={key === 'issue'} disabled={key === 'review' && !user.isAdmin} maxLength="2000" value={editing[key]} onChange={e => setEditing({ ...editing, [key]: e.target.value })} />}</label>)}<label>状态<select value={editing.state} onChange={e => setEditing({ ...editing, state: e.target.value })}>{['待处理', '处理中', '已完成'].map(s => <option key={s}>{s}</option>)}</select></label></div><button className="primary" disabled={busy}>保存记录</button></form></Modal>}</section>;
}
function Management({ view, onNavigate, bootstrap, bundle, month, perform, busy }) {
  const feedback = React.useContext(Feedback);
  const [supplier, setSupplier] = useState(null), [preview, setPreview] = useState(null), [participation, setParticipation] = useState(null), [sourceMonth, setSourceMonth] = useState('');
  const [closing, setClosing] = useState(false), [reason, setReason] = useState(''), [confirmPartial, setConfirmPartial] = useState(false);
  const [search, setSearch] = useState('');
  const list = bootstrap.suppliers.filter(s => s.name.includes(search));
  async function upload(e) { const file = e.target.files[0]; if (!file) return; const form = new FormData(); form.append('file', file); const result = await perform(() => api('/suppliers/import/preview', { method: 'POST', body: form }), '请核对导入预览，确认后才更新名单'); if (result) setPreview(result); e.target.value = ''; }

  return <>
    {view === 'suppliers' && <FulfillmentImport key={month} month={month} bundle={bundle} perform={perform} busy={busy} error={feedback.error} onPrepareMonth={() => onNavigate('manage')} />}
    {view === 'manage' && <section className="panel"><div className="section-heading"><div><h2>{month ? `${month} · 评价安排` : '请选择评价月份'}</h2><p className="muted">在右上角选择评价月份，可开启当月或历史月份，例如11月补评10月。各月名单、评分和报告独立保存。</p></div>{bundle && <span className="tag">{RATING_MONTH_LABELS[bundle.month.status]} · 规则 V{bundle.rule.id}</span>}</div><button onClick={() => onNavigate('suppliers')}>前往供应商管理</button>
    {!bundle ? <div className="actions"><label>复制已有月份的名单<select value={sourceMonth} onChange={e => setSourceMonth(e.target.value)}><option value="">不复制，上传本月履约表</option>{bootstrap.months.filter(m => m.month < month).map(m => <option key={m.month}>{m.month}</option>)}</select></label><button className="primary" disabled={busy || !month} onClick={() => perform(() => api('/months', { method: 'POST', body: { month, sourceMonth } }), `${month} 评价已开启`)}>开启 {month} 评价</button></div> : <>
      {bundle.month.status === 'paused' && <p className="notice" role="status">此月份已临时关闭，评分和评价人分配已锁定。已有数据可查看、下载，过程整改可继续跟进；恢复后可继续评分，不生成结月报告。</p>}
      <div className="actions">{bundle.month.status === 'open' && <button disabled={busy} onClick={() => { if (window.confirm(`临时关闭 ${month} 评价？\n将暂停评分、撤回和评价人分配，保留已有数据，不生成结月报告。可随时恢复评分。`)) perform(() => api(`/months/${month}/pause`, { method: 'POST', body: { revision: bundle.month.revision } }), `${month} 评价已临时关闭`); }}>临时关闭</button>}{bundle.month.status === 'paused' && <button className="primary" disabled={busy} onClick={() => perform(() => api(`/months/${month}/resume`, { method: 'POST', body: { revision: bundle.month.revision } }), `${month} 已恢复评分`)}>恢复评分</button>}<button className="primary" disabled={busy || bundle.month.status === 'paused'} onClick={() => { setClosing(true); setReason(''); setConfirmPartial(false); }}>{bundle.month.status === 'closed' ? '重开本月' : '结月并生成报告'}</button><button disabled={busy} onClick={() => perform(() => download(`/months/${month}/export`), '报告已下载')}>下载当月报告</button>{bundle.snapshots.map(s => <button key={s.version} onClick={() => perform(() => download(`/months/${month}/export?version=${s.version}`), '历史报告已下载')}>历史 V{s.version} · {dateText(s.created_at)}</button>)}</div>
      {!!bundle.ruleArchives?.length && <div className="notice"><strong>切换前原评分已保留</strong><p>本月已改用新版规则，需要重新评分。已保存的原评分和依据可下载备查，过程整改可继续跟进。</p>{bundle.ruleArchives.map(a => <button key={a.migration_key} disabled={busy} onClick={() => perform(() => download(`/months/${month}/rule-archives/${encodeURIComponent(a.migration_key)}/export`), '原评分备份已下载')}>切换前原评分备份 · {dateText(a.created_at)}</button>)}</div>}
      <div className="scroll"><table><thead><tr><th>供应商</th><th>评价人</th><th>已评 / 应评</th><th>未提交人员</th><th>操作</th></tr></thead><tbody>{bundle.assignments.map(a => { const summary = bundle.summaries.find(s => s.supplierId === a.supplier_id); const missing = a.raters.filter(r => !bundle.scores.some(s => s.supplier_id === a.supplier_id && s.user_id === r.id && s.status === 'submitted')); return <tr key={a.supplier_id}><td>{a.name}</td><td>{a.exempt ? `不参评：${a.reason}` : a.raters.map(r => r.name).join('、')}</td><td>{summary.count} / {summary.expected}</td><td>{a.exempt ? '—' : missing.map(r => r.name).join('、') || '—'}</td><td><button disabled={bundle.month.status !== 'open'} onClick={() => setParticipation(a)}>参评状态</button></td></tr>; })}</tbody></table></div>
    </>}
    </section>}
    {view === 'suppliers' && <section className="panel"><div className="section-heading"><div><h2>供应商名单</h2><p className="muted">只需供应商名称。评价人按履约表的工作表命名人自动识别，同一家有多人时，每人都要评价。</p></div><div className="actions"><button onClick={() => perform(() => download('/suppliers/template'), '模板已下载')}>下载名单模板</button><label className="file-button">上传供应商名单<input type="file" aria-label="上传供应商名单" accept=".xlsx" disabled={busy} onChange={upload} /></label><button className="primary" onClick={() => setSupplier({ name: '', active: true })}>新增供应商</button></div></div>
      <div className="actions"><input aria-label="搜索供应商" placeholder="搜索供应商名称" value={search} onChange={e => setSearch(e.target.value)} /></div>
      {!list.length ? <Empty>上传采购履约表或供应商名单即可，名单只需供应商名称。</Empty> : <div className="scroll"><table><thead><tr><th>供应商名称</th><th>本月评价人</th><th>状态</th><th>操作</th></tr></thead><tbody>{list.map(s => <tr key={s.id}><td>{s.name}</td><td>{bundle?.assignments.find(a => a.supplier_id === s.id)?.raters.map(r => r.name).join('、') || '上传本月履约表后自动识别'}</td><td>{s.active ? '启用' : '停用'}</td><td><button onClick={() => setSupplier({ ...s, active: !!s.active })}>编辑</button></td></tr>)}</tbody></table></div>}
    </section>}
    {supplier && <Modal title={supplier.id ? '编辑供应商' : '新增供应商'} onClose={() => setSupplier(null)}><form onSubmit={async e => { e.preventDefault(); if (await perform(() => api(`/suppliers${supplier.id ? `/${supplier.id}` : ''}`, { method: supplier.id ? 'PUT' : 'POST', body: supplier }))) setSupplier(null); }}><label>供应商名称<input required maxLength="200" value={supplier.name} onChange={e => setSupplier({ ...supplier, name: e.target.value })} /></label><label className="check"><input type="checkbox" checked={supplier.active} onChange={e => setSupplier({ ...supplier, active: e.target.checked })} />启用</label><button className="primary" disabled={busy}>保存供应商</button></form></Modal>}
    {preview && <Modal title={`导入预览 · ${preview.rows.length}家供应商`} onClose={() => setPreview(null)}><p>按供应商名称对应已有名单。未填写状态时保留原状态，历史评价不变。</p><div className="scroll"><table><thead><tr><th>供应商名称</th><th>状态</th><th>处理</th></tr></thead><tbody>{preview.rows.map(s => <tr key={s.name}><td>{s.name}</td><td>{s.active ? '启用' : '停用'}</td><td>{s.before ? '更新' : '新增'}</td></tr>)}</tbody></table></div><button className="primary" disabled={busy} onClick={async () => { if (await perform(() => api('/suppliers/import/commit', { method: 'POST', body: { id: preview.id } }), '名单已导入')) setPreview(null); }}>确认导入</button></Modal>}
    {participation && <Modal title={`参评状态 · ${participation.name}`} onClose={() => setParticipation(null)}><form onSubmit={async e => { e.preventDefault(); if (await perform(() => api(`/months/${month}/assignments/${participation.supplier_id}`, { method: 'PUT', body: { revision: participation.revision, userIds: participation.raters.map(r => r.id), exempt: participation.exempt, reason: participation.reason } }), '参评状态已保存')) setParticipation(null); }}><p>评价人由履约表自动识别：{participation.raters.map(r => r.name).join('、')}。此处只设置本月是否参评。</p><label className="check"><input type="checkbox" checked={participation.exempt} onChange={e => setParticipation({ ...participation, exempt: e.target.checked })} />本月不参评（无业务）</label>{participation.exempt && <label>原因<textarea required value={participation.reason} onChange={e => setParticipation({ ...participation, reason: e.target.value })} /></label>}<button className="primary" disabled={busy}>保存参评状态</button></form></Modal>}
    {closing && <Modal title={bundle.month.status === 'closed' ? '重开月份' : '结月确认'} onClose={() => setClosing(false)}><form onSubmit={async e => { e.preventDefault(); const action = bundle.month.status === 'closed' ? 'reopen' : 'close'; if (await perform(() => api(`/months/${month}/${action}`, { method: 'POST', body: { revision: bundle.month.revision, reason, confirmPartial } }), action === 'close' ? '已结月并保存报告快照' : '月份已重开，原报告版本保留')) setClosing(false); }}><p>{bundle.month.status === 'closed' ? '重开后可撤回并修改评分，再次结月会生成新版本。' : `共${bundle.summaries.filter(s => !s.exempt).length}家参评，${bundle.summaries.filter(s => !s.exempt && s.count < s.expected).length}家存在缺评。`}</p><label>操作原因（重开或缺评结月必填）<textarea value={reason} onChange={e => setReason(e.target.value)} /></label>{bundle.month.status !== 'closed' && <label className="check"><input type="checkbox" checked={confirmPartial} onChange={e => setConfirmPartial(e.target.checked)} />已核对缺评清单，确认按部分评分结果结月</label>}<button className="primary" disabled={busy}>确认{bundle.month.status === 'closed' ? '重开' : '结月'}</button></form></Modal>}
  </>;
}
function Users({ perform, busy, revision, user, onSelfChanged }) {
  const [users, setUsers] = useState([]), [edit, setEdit] = useState(null), [reset, setReset] = useState(null), [loadError, setLoadError] = useState('');
  useEffect(() => { api('/users').then(d => setUsers(d.users)).catch(e => setLoadError(e.message)); }, [revision]);
  return <section className="panel"><div className="section-heading"><h2>评级账号</h2><button className="primary" onClick={() => setEdit({ username: '', displayName: '', password: '', isAdmin: false, active: true, permissions: Object.keys(RATING_PERMISSIONS) })}>创建账号</button></div><p className="muted">新建或重置密码后首次登录必须改密。上传履约表后按工作表命名人自动识别评价人，同一家对应多人时全部参与评价。</p>{loadError && <div className="alert">{loadError}</div>}<div className="scroll"><table><thead><tr><th>姓名</th><th>账号</th><th>角色</th><th>状态</th><th>操作</th></tr></thead><tbody>{users.map(u => <tr key={u.id}><td>{u.displayName}</td><td>{u.username}</td><td>{u.isAdmin ? '管理员' : '评价人'}</td><td>{u.active ? '启用' : '停用'}</td><td><button onClick={() => setEdit({ ...u })}>编辑</button> <button onClick={() => setReset(u)}>重置密码</button></td></tr>)}</tbody></table></div>
    {edit && <Modal title={edit.id ? '编辑账号' : '创建账号'} onClose={() => setEdit(null)}><form onSubmit={async e => { e.preventDefault(); const result = await perform(() => api(`/users${edit.id ? '/' + edit.id : ''}`, { method: edit.id ? 'PATCH' : 'POST', body: edit })); if (result) { setEdit(null); if (edit.id === user.id) await onSelfChanged(); } }}><label>账号<input required disabled={!!edit.id} value={edit.username} onChange={e => setEdit({ ...edit, username: e.target.value })} /></label><label>姓名<input required value={edit.displayName} onChange={e => setEdit({ ...edit, displayName: e.target.value })} /></label>{!edit.id && <label>初始密码<input required type="password" autoComplete="new-password" value={edit.password} onChange={e => setEdit({ ...edit, password: e.target.value })} /><small>{PASSWORD_MESSAGE}</small></label>}<label className="check"><input type="checkbox" checked={edit.isAdmin} onChange={e => setEdit({ ...edit, isAdmin: e.target.checked })} />管理员</label><label className="check"><input type="checkbox" checked={edit.active} onChange={e => setEdit({ ...edit, active: e.target.checked })} />启用</label>{!edit.isAdmin && Object.entries(RATING_PERMISSIONS).map(([key, label]) => <label className="check" key={key}><input type="checkbox" checked={edit.permissions.includes(key)} onChange={e => setEdit({ ...edit, permissions: e.target.checked ? [...edit.permissions, key] : edit.permissions.filter(p => p !== key) })} />{label}</label>)}<button className="primary" disabled={busy}>保存账号</button></form></Modal>}
    {reset && <Modal title={`重置密码 · ${reset.displayName}`} onClose={() => setReset(null)}><form onSubmit={async e => { e.preventDefault(); const password = new FormData(e.currentTarget).get('password'); if (await perform(() => api(`/users/${reset.id}/reset-password`, { method: 'POST', body: { password } }))) { setReset(null); if (reset.id === user.id) await onSelfChanged(); } }}><label>新的初始密码<input name="password" type="password" autoComplete="new-password" required /></label><small>{PASSWORD_MESSAGE}</small><button className="primary" disabled={busy}>重置并撤销旧会话</button></form></Modal>}
  </section>;
}
function ScoreRules({ rule, currentMonth }) {
  const weighted = isWeightedRule(rule);
  return <section className="panel scoring-rules"><h2>评分规则 · {currentMonth ? '本月' : '最新'} V{rule.id}</h2>
    <p className="muted">{weighted ? '交付分、服务分各100分；贡献分 = 交付分 × 20% + 服务分 × 10%，满分30。各项按满分填写，10 分制可保留一位小数；评分依据选填，参考区间之外的分数也可填写。' : '总分 100 分；A ≥ 90，B ≥ 80，C ≥ 70，D ＜ 70。每项按实际履约情况填写 0 至该项满分的整数；评分依据选填。'}</p>
    <details open={weighted}><summary>查看 {rule.items.length} 项评分标准和参考分档</summary>
      {!weighted && <div className="rule-bands">{RATING_BANDS.map(([factor, label], n) => <span key={factor}>第{n + 1}档：{label}</span>)}</div>}
      <div className="scroll"><table><thead><tr><th>维度</th><th>评分项目</th><th>满分</th>{weighted && <th>组内权重</th>}<th>评价标准</th><th>{weighted ? '参考区间（项目分值）' : '参考分值'}</th></tr></thead><tbody>{rule.items.map(item => <tr key={item.id}><td>{item.group}</td><td>{item.name}</td><td>{item.max}</td>{weighted && <td>{item.weight}%</td>}<td className="rule-standard">{item.standard}</td><td className="reference-text">{ratingReferenceText(rule, item)}</td></tr>)}</tbody></table></div>
    </details>
  </section>;
}
function History({ month, revision }) { const [data, setData] = useState(null), [error, setError] = useState(''); useEffect(() => { api(`/history?month=${month}`).then(setData).catch(e => setError(e.message)); }, [month, revision]); return <section className="panel"><h2>业务操作记录</h2><p className="muted">展示当月最近200条操作，历史业务变更长期保存。</p>{error && <div className="alert">{error}</div>}<div className="scroll"><table><thead><tr><th>日期</th><th>操作人</th><th>操作</th><th>月份</th></tr></thead><tbody>{data?.items.map(i => <tr key={i.id}><td>{dateText(i.created_at)}</td><td>{i.display_name}</td><td>{i.action}</td><td>{i.month}</td></tr>)}</tbody></table></div></section>; }
createRoot(document.getElementById('root')).render(<App />);
