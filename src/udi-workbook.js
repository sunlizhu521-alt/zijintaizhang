import * as XLSX from 'xlsx';
import { barcodeKey, UDI_MAX_ROWS, UDI_MAX_VALUE_LENGTH, UDI_MAX_WORKBOOK_BYTES, UDI_SHEETS } from '../shared/udi.js';

const MAX_SHEET_ROW = 1_048_576;
const OLE_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const END_OF_CHAIN = 0xfffffffe;
const FREE_SECTOR = 0xffffffff;

// SheetJS's browser CFB reader uses a JS array for large streams. Copy just
// Workbook into a typed array so embedded pictures don't multiply heap usage.
function legacyWorkbookStream(bytes) {
  const invalid = () => { throw new Error('旧版 Excel 结构无法读取，请用 Excel 或 WPS 另存为 .xlsx 后重试。'); };
  const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 512 || header.getUint16(28, true) !== 0xfffe) invalid();
  const version = header.getUint16(26, true);
  const shift = header.getUint16(30, true);
  if (!((version === 3 && shift === 9) || (version === 4 && shift === 12))) invalid();
  const sectorSize = 2 ** shift;
  const sectorCount = Math.floor(bytes.length / sectorSize) - 1;
  const sector = id => {
    if (id >= sectorCount) invalid();
    const offset = (id + 1) * sectorSize;
    return new DataView(bytes.buffer, bytes.byteOffset + offset, sectorSize);
  };
  const fatCount = header.getUint32(44, true);
  const difatCount = header.getUint32(72, true);
  if (!fatCount || fatCount > sectorCount || difatCount > sectorCount) invalid();
  const fatSectors = [];
  const addFat = id => { if (fatSectors.length < fatCount && id !== FREE_SECTOR) fatSectors.push(id); };
  for (let offset = 76; offset < 512; offset += 4) addFat(header.getUint32(offset, true));
  let difat = header.getUint32(68, true);
  const seenDifat = new Set();
  for (let index = 0; index < difatCount; index++) {
    if (seenDifat.has(difat)) invalid();
    seenDifat.add(difat);
    const table = sector(difat);
    for (let offset = 0; offset < sectorSize - 4; offset += 4) addFat(table.getUint32(offset, true));
    difat = table.getUint32(sectorSize - 4, true);
  }
  if (fatSectors.length !== fatCount || new Set(fatSectors).size !== fatCount) invalid();
  const fat = fatSectors.map(sector);
  const entriesPerSector = sectorSize / 4;
  const next = id => {
    const table = fat[Math.floor(id / entriesPerSector)];
    if (!table) invalid();
    return table.getUint32((id % entriesPerSector) * 4, true);
  };
  const decoder = new TextDecoder('utf-16le');
  let workbook;
  let directory = header.getUint32(48, true);
  const seenDirectory = new Set();
  while (directory !== END_OF_CHAIN && !workbook) {
    if (seenDirectory.has(directory)) invalid();
    seenDirectory.add(directory);
    const block = sector(directory);
    for (let entry = 0; entry < sectorSize; entry += 128) {
      const length = block.getUint16(entry + 64, true);
      if (block.getUint8(entry + 66) !== 2 || length < 2 || length > 64 || length % 2) continue;
      const name = decoder.decode(new Uint8Array(block.buffer, block.byteOffset + entry, length - 2));
      if (!/^(workbook|book)$/i.test(name)) continue;
      const size = block.getBigUint64(entry + 120, true);
      if (size < 4096n || size > BigInt(bytes.length)) invalid();
      workbook = { start: block.getUint32(entry + 116, true), size: Number(size) };
      break;
    }
    directory = next(directory);
  }
  if (!workbook) invalid();
  const stream = new Uint8Array(workbook.size);
  let id = workbook.start;
  for (let offset = 0; offset < stream.length; offset += sectorSize) {
    const block = sector(id);
    stream.set(new Uint8Array(block.buffer, block.byteOffset, Math.min(sectorSize, stream.length - offset)), offset);
    id = next(id);
  }
  if (id !== END_OF_CHAIN) invalid();
  return stream;
}

function valueOf(cell) {
  if (cell?.t === 's' || cell?.t === 'str') return String(cell.v ?? '').trim();
  if (cell?.t !== 'n') return '';
  if (!Number.isSafeInteger(cell.v) || Math.abs(cell.v) >= 1e15) {
    throw new Error('发现无法精确保留的数字标识，请在 Excel 中核对并以文本保存。');
  }
  const format = cell.z || '';
  if (/^0{1,32}$/.test(format) && cell.v >= 0) return String(cell.v).padStart(format.length, '0');
  return String(cell.v);
}

function requesterDateOf(cell, date1904) {
  if (cell?.t === 'n' && XLSX.SSF.is_date(cell.z || '')) {
    const date = XLSX.SSF.parse_date_code(cell.v, { date1904 });
    if (date) return [date.y, date.m, date.d].map((part, index) => String(part).padStart(index === 0 ? 4 : 2, '0')).join('-');
  }
  return valueOf(cell).replace(/(?<!\d)(\d{4}|\d{2})[.\/-年](\d{1,2})[.\/-月](\d{1,2})日?(?!\d)/g, (original, y, m, d) => {
    const year = Number(y.length === 2 ? '20' + y : y);
    const month = Number(m);
    const day = Number(d);
    const date = new Date(Date.UTC(year, month - 1, day));
    return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
      ? date.toISOString().slice(0, 10) : original;
  });
}

function extractSheet(sheet, definition, date1904) {
  const cells = sheet['!data'] || [];
  if (cells.length > MAX_SHEET_ROW) throw new Error('工作表超出 Excel 行数上限。');
  const header = cells.slice(0, 8).findIndex(row => row?.some(cell =>
    typeof cell?.v === 'string' && barcodeKey(cell.v) === '序号'
  ));
  if (header < 0) throw new Error(`${definition.name}缺少表头。`);
  const headers = cells[header].map(cell => typeof cell?.v === 'string' ? barcodeKey(cell.v) : '');
  const columns = definition.fields.map(({ key, label, headers: aliases, searchable = true }) => {
    const matches = headers.flatMap((name, column) => aliases.some(alias => name === barcodeKey(alias)) ? [column] : []);
    if (matches.length !== 1) throw new Error(`${definition.name}的「${label}」列缺失或重复。`);
    return { key, column: matches[0], searchable };
  });
  const records = [];
  const mergesByColumn = new Map(columns.map(({ column }) => [column, []]));
  for (const range of sheet['!merges'] || []) {
    if (range.s.r > header && range.s.c === range.e.c && range.s.r < range.e.r) {
      mergesByColumn.get(range.s.c)?.push(range);
    }
  }
  for (let row = header + 1; row < cells.length; row++) {
    const record = { sheet: definition.id, row: row + 1 };
    let populated = false;
    for (const { key, column, searchable } of columns) {
      const range = mergesByColumn.get(column).find(merge => row > merge.s.r && row <= merge.e.r);
      const cell = cells[row]?.[column] ?? (range ? cells[range.s.r]?.[column] : undefined);
      const value = key === 'requesterDate' ? requesterDateOf(cell, date1904) : valueOf(cell);
      if (value.length > UDI_MAX_VALUE_LENGTH) throw new Error(`${definition.name}第 ${row + 1} 行的查询字段太长。`);
      record[key] = value;
      populated ||= searchable && Boolean(value);
    }
    if (populated) records.push(record);
    if (records.length > UDI_MAX_ROWS) throw new Error('查询记录超过 10,000 条。');
  }
  if (!records.length) throw new Error(`${definition.name}没有查询记录。`);
  return records;
}

export function parseUdiWorkbook(bytes) {
  if (!bytes.length || bytes.length > UDI_MAX_WORKBOOK_BYTES) throw new Error('请选择不超过 128 MiB 的 Excel 文件。');
  const legacy = OLE_MAGIC.every((byte, index) => bytes[index] === byte);
  if (!legacy && !(bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 3 && bytes[3] === 4)) {
    throw new Error('请选择有效的 .xls 或 .xlsx 工作簿。');
  }
  const source = legacy && bytes.length > 8 * 1024 * 1024 ? legacyWorkbookStream(bytes) : bytes;
  let workbook;
  try {
    workbook = XLSX.read(source, { type: 'buffer', dense: true, cellNF: true, cellText: false,
      cellHTML: false, cellFormula: false, sheets: UDI_SHEETS.map(sheet => sheet.name) });
  } catch {
    throw new Error('无法读取 Excel，请检查文件是否损坏或加密。');
  }
  const records = UDI_SHEETS.flatMap(definition => {
    if (!workbook.SheetNames.includes(definition.name)) throw new Error(`缺少工作表「${definition.name}」。`);
    return extractSheet(workbook.Sheets[definition.name], definition, Boolean(workbook.Workbook?.WBProps?.date1904));
  });
  if (records.length > UDI_MAX_ROWS) throw new Error('查询记录超过 10,000 条。');
  return records;
}
