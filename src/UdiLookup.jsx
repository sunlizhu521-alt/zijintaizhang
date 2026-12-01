import { useEffect, useRef, useState } from 'react';
import { UDI_GROUPS, UDI_MAX_VALUE_LENGTH, UDI_MAX_WORKBOOK_BYTES, UDI_SHEETS, UDI_TITLE } from '../shared/udi.js';
import { api, setCsrfToken, useResource } from './api.js';
import { PasswordForm } from './App.jsx';
import { Empty, ErrorNotice, Loading, Modal, Notice, Pager } from './components.jsx';
import UdiColumnFilter, { FilterIcon } from './UdiColumnFilter.jsx';
import './udi-lookup.css';

const descriptions = {
  udi: '证书对应型号、SKU、EAN 码、UDI 或 Basic UDI',
  upc: '产品名称、型号、SKU、内部品号、UPC-A 或 EAN 码',
};

export default function UdiLookup() {
  const [group, setGroup] = useState('udi');
  const [input, setInput] = useState('');
  const [search, setSearch] = useState(null);
  const [refresh, setRefresh] = useState(0);
  const [managing, setManaging] = useState(false);
  const [filterMenu, setFilterMenu] = useState(null);
  const [updated, setUpdated] = useState(false);
  const status = useResource('/udi/status', refresh);
  const results = useResource(search ? '/udi/lookup' : null, refresh, search);
  const fields = UDI_GROUPS[group].fields;
  const showSource = group === 'udi';
  const columns = showSource ? [...fields, { key: 'sourceSheet', label: '来源工作表' }] : fields;
  const hasFilters = search && (Object.keys(search.filters).length > 0 || search.sort);

  function submit(event) {
    event.preventDefault();
    if (input.trim()) {
      setSearch({ group, q: input.trim(), page: '1', filters: {}, sort: null });
      setRefresh(previous => previous + 1);
    }
  }

  function openFilter(column, element) {
    const { left, bottom } = element.getBoundingClientRect();
    setFilterMenu({ column, anchor: { left, bottom },
      request: { group, q: search.q, filters: search.filters, facet: column.key } });
  }

  function changeFilter(key, values, clearSort = false) {
    setSearch(previous => {
      const filters = { ...previous.filters };
      if (values === null) delete filters[key];
      else filters[key] = values;
      return { ...previous, filters, page: '1', sort: clearSort && previous.sort?.key === key ? null : previous.sort };
    });
    setFilterMenu(null);
  }

  return <main className="udi-page">
    <header className="udi-heading">
      <div>
        <h1>{UDI_TITLE}</h1>
        <p>{status.data?.updatedDateTime ? `数据更新于 ${status.data.updatedDateTime}` : status.data ? '对照表待更新' : ''}</p>
      </div>
      <button type="button" onClick={() => { setUpdated(false); setManaging(true); }}>管理文件</button>
    </header>
    <ErrorNotice error={status.error} />
    {updated && <Notice type="success">对照表已更新。</Notice>}
    <section className="udi-panel" aria-label="对照信息查询">
      <div className="udi-query-types" role="group" aria-label="查询类型">
        {Object.entries(UDI_GROUPS).map(([id, { label }]) =>
          <button type="button" key={id} aria-pressed={group === id}
            onClick={() => { if (group !== id) { setGroup(id); setSearch(null); } }}>{label}</button>)}
      </div>
      <form className="udi-search" onSubmit={submit}>
        <label htmlFor="udi-keyword">查询关键词</label>
        <div>
          <input id="udi-keyword" type="search" required maxLength={UDI_MAX_VALUE_LENGTH} value={input}
            placeholder={descriptions[group]} onChange={event => setInput(event.target.value)} />
          <button type="submit" className="primary">查询</button>
        </div>
        <small>{showSource ? '型号和 SKU 可输入部分内容，条码请输入完整值。' : '产品名称、型号和 SKU 支持关键词查询，条码和内部品号请输入完整值。'}</small>
      </form>
      {search && <section className="udi-results" aria-label="查询结果" aria-busy={results.loading}>
        {results.loading ? <Loading /> : results.error ? <ErrorNotice error={results.error} /> :
          results.data && (results.data.rows.length || hasFilters ? <>
            <div className="udi-result-controls">
              <label className="udi-mobile-filter">按列筛选
                <select value="" onChange={event => {
                  const column = columns.find(field => field.key === event.target.value);
                  if (column) openFilter(column, event.currentTarget);
                }}>
                  <option value="" disabled>选择列</option>
                  {columns.map(column => <option key={column.key} value={column.key}>
                    {column.label}{(Object.hasOwn(search.filters, column.key) || search.sort?.key === column.key) ? ' · 已设置' : ''}
                  </option>)}
                </select>
              </label>
              {hasFilters && <button type="button" onClick={() => setSearch(previous => ({ ...previous, filters: {}, sort: null, page: '1' }))}>清除筛选和排序</button>}
            </div>
            <div className="table-wrap"><table className={showSource ? undefined : 'udi-upc-table'} role="table" aria-label={UDI_GROUPS[group].label}>
              <thead role="rowgroup"><tr role="row">{columns.map(column => {
                const sorted = search.sort?.key === column.key ? search.sort.direction : null;
                const filtered = Object.hasOwn(search.filters, column.key);
                return <th key={column.key} scope="col" aria-sort={sorted ? (sorted === 'asc' ? 'ascending' : 'descending') : undefined}>
                  <div className="udi-filter-header"><span>{column.label}</span>
                    <button type="button" className={filtered || sorted ? 'is-active' : undefined}
                      aria-label={`筛选 ${column.label}`} aria-haspopup="dialog"
                      aria-expanded={filterMenu?.column.key === column.key} onClick={event => openFilter(column, event.currentTarget)}>
                      {sorted && !filtered ? <span aria-hidden="true">{sorted === 'asc' ? '↑' : '↓'}</span> : <FilterIcon active={filtered} />}
                    </button>
                  </div>
                </th>;
              })}</tr></thead>
              <tbody role="rowgroup">{results.data.rows.map(record => <tr role="row" key={`${record.sheet}:${record.row}`}>
                {fields.map(field => <td role="cell" key={field.key}>
                  <span className="udi-field-label" aria-hidden="true">{field.label}</span>
                  <span className={!field.partial && field.searchable !== false ? 'udi-code' : undefined}>{record[field.key] || '—'}</span>
                </td>)}
                {showSource && <td role="cell"><span className="udi-field-label" aria-hidden="true">来源工作表</span>
                  <span className="udi-source">{UDI_SHEETS.find(sheet => sheet.id === record.sheet).name}<small>第 {record.row} 行</small></span>
                </td>}
              </tr>)}</tbody>
            </table></div>
            {results.data.total ? <Pager page={results.data.page} size={results.data.pageSize} total={results.data.total}
              onChange={page => setSearch(previous => ({ ...previous, page: String(page) }))} />
              : <Empty title="没有符合筛选条件的记录">可调整列筛选，或清除筛选和排序。</Empty>}
          </> : <Empty title="未查到匹配记录">请核对关键词，或切换查询类型。</Empty>)}
      </section>}
    </section>
    {filterMenu && <UdiColumnFilter {...filterMenu} selected={search.filters[filterMenu.column.key]}
      sorted={search.sort?.key === filterMenu.column.key} onClose={() => setFilterMenu(null)}
      onApply={values => changeFilter(filterMenu.column.key, values)}
      onClear={() => changeFilter(filterMenu.column.key, null, true)}
      onSort={direction => {
        const key = filterMenu.column.key;
        setSearch(previous => ({ ...previous, sort: { key, direction }, page: '1' }));
        setFilterMenu(null);
      }} />}
    {managing && <Modal title="管理对照表" onClose={() => setManaging(false)}>
      <UdiManagement onUpdated={() => {
        setManaging(false);
        setUpdated(true);
        setRefresh(previous => previous + 1);
      }} />
    </Modal>}
  </main>;
}

function UdiManagement({ onUpdated }) {
  const [account, setAccount] = useState(null);
  const [current, setCurrent] = useState(null);
  const [checking, setChecking] = useState(true);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState('');
  const [preview, setPreview] = useState(null);
  const workerRef = useRef(null);

  function stopWorker() {
    if (!workerRef.current) return;
    const { worker, timer } = workerRef.current;
    clearTimeout(timer);
    worker.terminate();
    workerRef.current = null;
  }

  async function authorize(session, signal) {
    setCsrfToken(session.csrfToken);
    setAccount(session.user);
    if (!session.user.mustChangePassword) setCurrent(await api('/udi/manage', { signal }));
  }

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    api('/auth/session', { signal }).then(session => authorize(session, signal)).catch(err => {
      if (!signal.aborted && err.status !== 401) setError(err);
    }).finally(() => { if (!signal.aborted) setChecking(false); });
    function expire() {
      stopWorker();
      setCsrfToken('');
      setAccount(null);
      setCurrent(null);
      setPreview(null);
    }
    window.addEventListener('session-expired', expire);
    return () => {
      window.removeEventListener('session-expired', expire);
      controller.abort();
      stopWorker();
    };
  }, []);

  async function login(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const credentials = new FormData(form);
    setError(null);
    setBusy('login');
    try {
      const session = await api('/auth/login', { method: 'POST',
        body: { username: credentials.get('username'), password: credentials.get('password') } });
      await authorize(session);
    } catch (err) { setError(err); }
    finally { form.reset(); setBusy(''); }
  }

  async function logout() {
    setBusy('logout');
    setError(null);
    try {
      await api('/auth/logout', { method: 'POST', body: {} });
      setCsrfToken('');
      setAccount(null);
      setCurrent(null);
      setPreview(null);
    } catch (err) { setError(err); }
    finally { setBusy(''); }
  }

  function selectFile(event) {
    const file = event.target.files[0];
    event.target.value = '';
    if (!file) return;
    setPreview(null);
    setError(null);
    if (!/\.xlsx?$/i.test(file.name) || !file.size || file.size > UDI_MAX_WORKBOOK_BYTES) {
      setError(new Error('请选择不超过 128 MiB 的 .xls 或 .xlsx 文件。'));
      return;
    }
    setBusy('parse');
    function finish(message) {
      stopWorker();
      setBusy('');
      if (message.error) setError(new Error(message.error));
      else setPreview({ filename: file.name, rows: message.rows, baseRevision: current.revision });
    }
    try {
      const worker = new Worker(new URL('./udi-worker.js', import.meta.url), { type: 'module' });
      workerRef.current = { worker, timer: setTimeout(() => finish({ error: '解析超时，请精简工作簿后重试。' }), 60_000) };
      worker.onmessage = ({ data }) => finish(data);
      worker.onerror = () => finish({ error: '无法在此浏览器读取 Excel，请刷新页面后重试。' });
      worker.postMessage(file);
    } catch {
      finish({ error: '无法启动本地 Excel 读取，请刷新页面后重试。' });
    }
  }

  async function replace() {
    setError(null);
    setBusy('save');
    try {
      await api('/udi/replace', { method: 'POST', body: { baseRevision: preview.baseRevision, rows: preview.rows } });
      onUpdated();
    } catch (err) {
      setError(err);
      if (err.status === 409) {
        setPreview(null);
        try { setCurrent(await api('/udi/manage')); } catch (refreshError) { setError(refreshError); }
      }
    } finally { setBusy(''); }
  }

  if (checking) return <Loading />;
  return <>
    <ErrorNotice error={error} />
    {!account ? <form className="form-stack" onSubmit={login}>
      <p>孙立柱可使用现有资金台账账号登录。</p>
      <label>账号<input name="username" autoComplete="username" maxLength={64} required /></label>
      <label>密码<input name="password" type="password" autoComplete="current-password" required /></label>
      <button className="primary" type="submit" disabled={Boolean(busy)}>{busy ? '正在登录…' : '登录'}</button>
    </form> : <>
      {account.mustChangePassword && <PasswordForm onSaved={session => authorize(session).catch(setError)} />}
      {current && <section className="udi-file-slot" aria-label="对照信息文件槽位">
        <label>选择新版对照表<input type="file" accept=".xls,.xlsx" onChange={selectFile} disabled={Boolean(busy)} /></label>
        {busy === 'parse' && <Loading />}
        {preview && <>
          <p className="udi-preview-filename">{preview.filename}</p>
          <ul>{UDI_SHEETS.map(sheet => <li key={sheet.id}>
            <span>{sheet.name}</span> <strong>{preview.rows.filter(row => row.sheet === sheet.id).length} 条</strong>
          </li>)}</ul>
          <p>确认后立即替换公开查询数据。浏览器只提交查询字段和来源行号。</p>
          <button className="primary" type="button" disabled={Boolean(busy)} onClick={replace}>{busy === 'save' ? '正在更新…' : '确认替换'}</button>
        </>}
      </section>}
      <div className="udi-admin-actions">
        <button type="button" disabled={Boolean(busy)} onClick={logout}>退出登录</button>
      </div>
    </>}
  </>;
}
