export const UDI_BASE = '/udiduizhaoxinxi';
export const UDI_TITLE = 'UDI对照信息';
export const UDI_PAGE_SIZE = 50;
export const UDI_MAX_ROWS = 10_000;
export const UDI_MAX_VALUE_LENGTH = 512;
export const UDI_MAX_WORKBOOK_BYTES = 128 * 1024 * 1024;

const udiFields = [
  { key: 'model', label: '证书对应型号', headers: ['证书对应型号'], partial: true },
  { key: 'sku', label: 'SKU', headers: ['SKU', '内部SKU'], partial: true },
  { key: 'ean', label: 'EAN 码（69 码）', headers: ['EAN码', 'EAN码(69码)'] },
  { key: 'udi', label: 'UDI', headers: ['UDI', 'UDI-DI码'] },
  { key: 'basicUdi', label: 'Basic UDI', headers: ['Basic UDI', '欧洲Basic UDI(CE、ukca资质使用)'] },
];
const upcFields = [
  { key: 'upc', label: 'UPC-A 码', headers: ['UPC-A码'] },
  { key: 'sku', label: '内部 SKU', headers: ['内部产品SKU(产品部命名大货)'], partial: true },
  { key: 'platformSku', label: '平台 SKU', headers: ['平台SKU(运营特殊需求)'], partial: true },
  { key: 'model', label: '资质证书 / 检测报告型号', headers: ['资质证书/检测报告规格型号'], partial: true },
  { key: 'registeredModel', label: '注册备案型号', headers: ['注册备案型号'], partial: true },
  { key: 'ean', label: 'EAN 码', headers: ['EAN码'] },
];
export const UDI_SHEETS = [
  { id: 1, name: '1-瑞朗德DI信息表', group: 'udi', fields: udiFields },
  { id: 2, name: '2-浙江迈德斯特国内经营+fda+CE+UKCA', group: 'udi', fields: udiFields },
  { id: 3, name: '3-杭州国源ce+ukca+fda', group: 'udi', fields: udiFields },
  { id: 4, name: '4-美国迈德斯特UPC', group: 'upc', fields: upcFields },
];
export const UDI_GROUPS = {
  udi: { label: 'UDI 查询', fields: udiFields },
  upc: { label: 'UPC 查询', fields: upcFields },
};

export function lookupKey(value) {
  return value.normalize('NFKC').trim().toLowerCase();
}

export function barcodeKey(value) {
  return lookupKey(value).replace(/\s+/g, '');
}
