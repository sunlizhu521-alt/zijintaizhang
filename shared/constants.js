export const BASE_PATH = '/zijintaizhang';
export const API_PATH = `${BASE_PATH}/api`;
export const SLOTS = [
  { id: 'schedule', label: '付款节奏' },
  { id: 'shipment', label: '发货计划预估' },
  { id: 'after_sales', label: '售后配件预估' },
  { id: 'unregistered', label: '已发货未登记台账预估' },
];
export const ORDER_SLOT = { id: 'kingdee_orders', label: '金蝶采购订单' };
export const BUDGET_SLOT = { id: 'monthly_budget', label: '月度预算' };
export const FUNDS_FILE_SLOTS = [...SLOTS, BUDGET_SLOT];
export const OA_SLOT = { id: 'corporate_oa', label: '对公付款OA流程' };
export const DELIVERY_SLOTS = [
  { id: 'delivery_orders', label: '金蝶采购订单' },
  { id: 'delivery_inbound', label: '采购入库单' },
  { id: 'delivery_receipts', label: '收料通知单' },
];
export const ALL_SLOTS = [...FUNDS_FILE_SLOTS, OA_SLOT, ORDER_SLOT, ...DELIVERY_SLOTS];
export const CATEGORIES = {
  negotiated: '谈判付款-谈判付款表', negotiated_normal: '正常付款-谈判付款表', normal: '正常付款-正常对账表', normal_unreconciled: '正常付款-未完成对账', shipment: '发货计划预估',
  after_sales: '售后配件预估', unregistered: '已发货未登记台账预估',
  monthly_budget: '正常付款-月度预算补充',
};
export const LEDGER_CATEGORIES = ['negotiated', 'negotiated_normal', 'normal', 'normal_unreconciled'];
export const PARSER_VERSION = 11;
export const PERMISSIONS = {
  dashboard: '查看资金看板', files: '查看文件管理', upload: '上传并替换文件',
  download: '下载原始文件', export: '导出查询结果', restore: '恢复历史版本',
  logsLogin: '查看登录记录', logsOperation: '查看操作记录', logsSecurity: '查看安全异常',
};
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
