import { useEffect, useRef, useState } from 'react';
import { lookupKey, UDI_SHEETS } from '../shared/udi.js';
import { useResource } from './api.js';
import { ErrorNotice, Loading } from './components.jsx';

export function FilterIcon({ active }) {
  return <svg width="13" height="13" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
    <path d={active ? 'M1 3h14L10 9v4l-4 2V9z' : 'M3 6h10l-5 5z'} />
  </svg>;
}

const collator = new Intl.Collator('zh-CN', { numeric: true });
const optionLabel = (column, value) => column === 'sourceSheet'
  ? UDI_SHEETS.find(sheet => String(sheet.id) === value)?.name ?? value
  : value || '（空白）';

export default function UdiColumnFilter({ column, anchor, request, selected, sorted, onClose, onApply, onSort, onClear }) {
  const dialog = useRef(null);
  const selectAll = useRef(null);
  const [term, setTerm] = useState('');
  const [draft, setDraft] = useState(() => selected ? new Set(selected) : null);
  const { data, loading, error } = useResource('/udi/lookup', 0, request);
  const options = (data?.choices || []).map(option => ({ ...option, label: optionLabel(column.key, option.value) }))
    .sort((a, b) => Number(a.value === '') - Number(b.value === '') || collator.compare(a.label, b.label));
  const matching = (keyword) => options.filter(option => lookupKey(option.label).includes(lookupKey(keyword)));
  const visible = matching(term);
  const checked = (value) => draft === null || draft.has(value);
  const selectedInView = visible.filter(option => checked(option.value)).length;
  useEffect(() => {
    const popup = dialog.current;
    popup.showModal();
    return () => popup.close();
  }, []);
  useEffect(() => {
    if (selectAll.current) selectAll.current.indeterminate = selectedInView > 0 && selectedInView < visible.length;
  }, [selectedInView, visible.length]);

  function toggle(values, enabled) {
    const next = new Set(draft ?? options.map(option => option.value));
    for (const value of values) {
      if (enabled) next.add(value);
      else next.delete(value);
    }
    setDraft(next);
  }

  const left = Math.max(8, Math.min(anchor.left, window.innerWidth - 296));
  const top = Math.max(8, Math.min(anchor.bottom + 5, window.innerHeight - 378));
  return <dialog className="udi-filter-menu" ref={dialog} style={{ left, top }} aria-label={`筛选 ${column.label}`}
    onClick={event => { if (event.currentTarget === event.target) onClose(); }}
    onCancel={event => { event.preventDefault(); onClose(); }}>
    <div className="udi-filter-content">
      <div className="udi-filter-heading"><strong>{column.label}</strong>
        <button type="button" aria-label="关闭筛选" onClick={onClose}>×</button></div>
      <div className="udi-filter-actions">
        <button type="button" onClick={() => onSort('asc')}>↑ 升序</button>
        <button type="button" onClick={() => onSort('desc')}>↓ 降序</button>
        <button type="button" disabled={!selected && !sorted} onClick={onClear}>清除此列</button>
      </div>
      <input type="search" aria-label="搜索筛选值" placeholder="搜索并选中匹配项" autoFocus disabled={loading || Boolean(error)}
        value={term} onChange={event => {
          const value = event.target.value;
          setTerm(value);
          setDraft(value.trim() ? new Set(matching(value).map(option => option.value)) : (selected ? new Set(selected) : null));
        }} />
      {loading ? <Loading /> : error ? <ErrorNotice error={error} /> : <>
        <label className="udi-filter-option udi-filter-all">
          <input ref={selectAll} type="checkbox" checked={visible.length > 0 && selectedInView === visible.length}
            disabled={!visible.length} onChange={event => {
              if (event.target.checked && !term.trim()) setDraft(null);
              else toggle(visible.map(option => option.value), event.target.checked);
            }} />
          <span>{term.trim() ? '全选搜索结果' : '全选'}</span>
        </label>
        <div className="udi-filter-options" role="group" aria-label="筛选值">
          {visible.length ? visible.map(option => <label className="udi-filter-option" key={option.value}>
            <input type="checkbox" checked={checked(option.value)} onChange={event => toggle([option.value], event.target.checked)} />
            <span>{option.label}</span><small>{option.count}</small>
          </label>) : <p>没有匹配的筛选项</p>}
        </div>
      </>}
      <div className="udi-filter-footer">
        <button type="button" onClick={onClose}>取消</button>
        <button type="button" className="primary" disabled={loading || Boolean(error)}
          onClick={() => onApply(draft === null ? null : [...draft])}>确定</button>
      </div>
    </div>
  </dialog>;
}
