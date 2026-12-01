import { Router, json } from 'express';
import { audit, transaction } from './db.js';
import { fail } from './storage.js';
import { barcodeKey, lookupKey, UDI_GROUPS, UDI_MAX_ROWS, UDI_MAX_VALUE_LENGTH, UDI_PAGE_SIZE, UDI_SHEETS, UDI_TITLE } from '../shared/udi.js';

const byId = new Map(UDI_SHEETS.map(sheet => [sheet.id, sheet]));
const beijingDateTime = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'medium', hourCycle: 'h23',
});

export function initializeUdi(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS udi_lookup_slot (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      revision INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT
    );
    INSERT OR IGNORE INTO udi_lookup_slot (id) VALUES (1);
    CREATE TABLE IF NOT EXISTS udi_lookup_rows (
      sheet INTEGER NOT NULL CHECK (sheet BETWEEN 1 AND 4),
      source_row INTEGER NOT NULL,
      data_json TEXT NOT NULL,
      text_keys_json TEXT NOT NULL,
      code_keys_json TEXT NOT NULL,
      PRIMARY KEY (sheet, source_row)
    );
  `);
}

function snapshot(db) {
  const row = db.prepare('SELECT revision, updated_at FROM udi_lookup_slot WHERE id = 1').get();
  const updatedDateTime = row.updated_at ? beijingDateTime.format(new Date(row.updated_at)) : null;
  return { revision: row.revision, updatedDate: updatedDateTime?.slice(0, 10) ?? null, updatedDateTime };
}

function queries(db, { group, q, page: requestedPage, filters = {}, sort = null, facet } = {}) {
  if (typeof group !== 'string' || !Object.hasOwn(UDI_GROUPS, group) || typeof q !== 'string' || q.length > UDI_MAX_VALUE_LENGTH ||
      (requestedPage !== undefined && (typeof requestedPage !== 'string' || !/^[1-9]\d{0,3}$/.test(requestedPage)))) {
    throw fail(400, '查询条件无效。');
  }
  const text = lookupKey(q);
  if (!text) throw fail(400, '请输入型号、SKU 或条码。');
  const code = barcodeKey(q);
  const [firstSheet, lastSheet] = group === 'upc' ? [4, 4] : [1, 3];
  const fields = UDI_GROUPS[group].fields;
  const keys = new Set(fields.map(field => field.key));
  if (group === 'udi') keys.add('sourceSheet');
  const valueSql = key => key === 'sourceSheet' ? 'CAST(sheet AS TEXT)' : `COALESCE(json_extract(data_json, '$.${key}'), '')`;
  if (!filters || typeof filters !== 'object' || Array.isArray(filters) ||
      (facet !== undefined && !keys.has(facet)) ||
      (sort !== null && (!keys.has(sort.key) || !['asc', 'desc'].includes(sort.direction)))) {
    throw fail(400, '列筛选或排序条件无效。');
  }
  let match = `
    WHERE sheet BETWEEN ? AND ? AND (
      EXISTS (SELECT 1 FROM json_each(text_keys_json) WHERE value = ? OR (? AND instr(value, ?) > 0)) OR
      EXISTS (SELECT 1 FROM json_each(code_keys_json) WHERE value = ?)
    )`;
  const params = [firstSheet, lastSheet, text, text.length >= 3 ? 1 : 0, text, code];
  for (const [key, values] of Object.entries(filters)) {
    if (!keys.has(key) || !Array.isArray(values) || values.length > UDI_MAX_ROWS ||
        values.some(value => typeof value !== 'string' || value.length > UDI_MAX_VALUE_LENGTH)) {
      throw fail(400, '列筛选值无效。');
    }
    if (key !== facet) {
      match += ` AND ${valueSql(key)} IN (SELECT value FROM json_each(?))`;
      params.push(JSON.stringify(values));
    }
  }
  if (facet) {
    const expression = valueSql(facet);
    const choices = db.prepare(`SELECT ${expression} AS value, count(*) AS count FROM udi_lookup_rows ${match} GROUP BY ${expression}`).all(...params);
    return { choices };
  }
  const total = db.prepare(`SELECT count(*) AS count FROM udi_lookup_rows ${match}`).get(...params).count;
  const page = Math.min(Number(requestedPage || 1), Math.max(1, Math.ceil(total / UDI_PAGE_SIZE)));
  const expression = sort && valueSql(sort.key);
  const order = sort ? `(${expression} = '') ASC, ${expression} COLLATE NOCASE ${sort.direction}, ` : '';
  const rows = db.prepare(`SELECT data_json FROM udi_lookup_rows ${match} ORDER BY ${order}sheet, source_row LIMIT ? OFFSET ?`)
    .all(...params, UDI_PAGE_SIZE, (page - 1) * UDI_PAGE_SIZE).map(row => {
      const { sheet, row: sourceRow, ...values } = JSON.parse(row.data_json);
      return { sheet, row: sourceRow, ...Object.fromEntries(fields.map(({ key }) => [key, values[key] ?? ''])) };
    });
  return { rows, total, page, pageSize: UDI_PAGE_SIZE };
}

function validatedRows(body) {
  if (!body || Array.isArray(body) || Object.keys(body).length !== 2 ||
      !Number.isSafeInteger(body.baseRevision) || body.baseRevision < 0 ||
      !Array.isArray(body.rows) || body.rows.length > UDI_MAX_ROWS) {
    throw fail(422, '查询数据格式或记录数量不符合要求。');
  }
  const counts = new Map(UDI_SHEETS.map(sheet => [sheet.id, 0]));
  const seen = new Set();
  const rows = body.rows.map(row => {
    const sheet = byId.get(row?.sheet);
    if (!sheet || !Number.isSafeInteger(row.row) || row.row < 2 || row.row > 1_048_576 ||
        Object.keys(row).length !== sheet.fields.length + 2) {
      throw fail(422, '查询数据包含无效工作表、行号或字段。');
    }
    const source = `${row.sheet}:${row.row}`;
    if (seen.has(source)) throw fail(422, '查询数据包含重复的来源行。');
    seen.add(source);
    const data = { sheet: sheet.id, row: row.row };
    const textKeys = [];
    const codeKeys = [];
    for (const { key, partial, searchable = true } of sheet.fields) {
      const value = row[key];
      if (!Object.hasOwn(row, key) || typeof value !== 'string' || value.length > UDI_MAX_VALUE_LENGTH) {
        throw fail(422, '查询字段缺失或格式无效。');
      }
      data[key] = value.trim();
      if (searchable && data[key]) (partial ? textKeys : codeKeys).push(partial ? lookupKey(value) : barcodeKey(value));
    }
    if (!textKeys.length && !codeKeys.length) throw fail(422, '查询数据包含空白记录。');
    counts.set(sheet.id, counts.get(sheet.id) + 1);
    return { data, textKeys, codeKeys };
  });
  if ([...counts.values()].some(count => !count)) throw fail(422, '四张指定工作表都必须有查询记录。');
  return { rows, counts: Object.fromEntries(counts) };
}

export function createUdiRouter(db, auth, adminUserId) {
  const router = Router();
  const canManage = (req, res, next) => {
    if (adminUserId && req.user.id === adminUserId && req.user.isAdmin) return next();
    return res.status(403).json({ error: '只有孙立柱的指定账号可更新对照表。' });
  };
  router.get('/status', (_req, res) => res.json(snapshot(db)));
  router.get('/lookup', (req, res) => {
    const { group, q, page } = req.query;
    res.json(queries(db, { group, q, page }));
  });
  router.post('/lookup', json({ limit: '4mb' }), (req, res) => {
    if (!req.body || Array.isArray(req.body)) throw fail(400, '查询条件无效。');
    res.json(queries(db, req.body));
  });
  router.get('/manage', auth.authenticate, canManage, (_req, res) => res.json(snapshot(db)));
  router.post('/replace', auth.csrfProtection, auth.authenticate, canManage, json({ limit: '4mb' }), auth.authenticate, canManage, (req, res) => {
    const { rows, counts } = validatedRows(req.body);
    const result = transaction(db, () => {
      if (snapshot(db).revision !== req.body.baseRevision) throw fail(409, '对照表已更新，请重新预览后确认。');
      const insert = db.prepare('INSERT INTO udi_lookup_rows VALUES (?, ?, ?, ?, ?)');
      db.exec('DELETE FROM udi_lookup_rows');
      for (const { data, textKeys, codeKeys } of rows) {
        insert.run(data.sheet, data.row, JSON.stringify(data), JSON.stringify(textKeys), JSON.stringify(codeKeys));
      }
      db.prepare('UPDATE udi_lookup_slot SET revision = revision + 1, updated_at = ? WHERE id = 1').run(new Date().toISOString());
      const current = snapshot(db);
      audit(db, { kind: 'operation', action: `更新${UDI_TITLE}`, outcome: 'success', actor: req.user, ip: req.ip,
        method: req.method, path: req.originalUrl, details: { revision: current.revision, counts } });
      return current;
    });
    res.json(result);
  });
  return router;
}
