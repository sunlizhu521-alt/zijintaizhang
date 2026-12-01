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
  { key: 'productName', label: '产品名称（中文）', headers: ['产品名称（中文）'], partial: true },
  { key: 'description', label: 'Product Description（产品描述）', headers: ['Product Description（产品描述）'], partial: true },
  { key: 'language', label: 'Language', headers: ['Language'], searchable: false },
  { key: 'brand', label: 'Brand Name品牌名称', headers: ['Brand Name品牌名称'], searchable: false },
  { key: 'industry', label: 'Industry工业', headers: ['Industry工业'], searchable: false },
  { key: 'packagingLevel', label: 'Packaging Level', headers: ['Packaging Level'], searchable: false },
  { key: 'model', label: '资质证书/检测报告规格型号', headers: ['资质证书/检测报告规格型号'], partial: true },
  { key: 'salesPlatform', label: '销售途径/平台', headers: ['销售途径/平台'], searchable: false },
  { key: 'productNumber', label: '内部产品品号', headers: ['内部产品品号'] },
  { key: 'sku', label: '内部产品SKU（产品部命名大货）', headers: ['内部产品SKU（产品部命名大货）'], partial: true },
  { key: 'platformSku', label: '平台SKU（运营特殊需求）', headers: ['平台SKU（运营特殊需求）'], partial: true },
  { key: 'usage', label: '使用描述', headers: ['使用描述'], searchable: false },
  { key: 'upc', label: 'UPC-A码', headers: ['UPC-A码'] },
  { key: 'ean', label: 'EAN码', headers: ['EAN码'] },
  { key: 'requesterDate', label: '需求人/日期', headers: ['需求人/日期'], searchable: false },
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
