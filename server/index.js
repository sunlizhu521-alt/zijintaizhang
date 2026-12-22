import path from 'node:path';
import { mkdirSync } from 'node:fs';
import { openDatabase, pruneLogs } from './db.js';
import { createApp } from './app.js';
import { initializeStorage } from './storage.js';
import { refreshParsedVersions } from './refresh-parsed.js';
import { activateFulfillment } from './dingdanlvyue/server/activation.js';

const port = Number(process.env.PORT || 4010);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('PORT必须是1024至65535之间的独立端口');
const production = process.env.NODE_ENV === 'production';
const origin = process.env.PUBLIC_ORIGIN || '';
if (production && !/^https:\/\/[^/]+$/.test(origin)) throw new Error('生产环境必须设置PUBLIC_ORIGIN为HTTPS正式入口（不带路径）');
const dataDir = path.resolve(process.env.DATA_DIR || 'data');
mkdirSync(dataDir, { recursive: true, mode: 0o700 });
const db = openDatabase(path.join(dataDir, 'zijintaizhang.sqlite'));
initializeStorage(db);
await refreshParsedVersions(db);
const ratingDb = openDatabase(path.join(dataDir, 'gongyingshangpingji.sqlite'));
const fulfillmentOptions = production ? activateFulfillment(db, {
  userId: process.env.FULFILLMENT_ADMIN_USER_ID || process.env.UDI_ADMIN_USER_ID,
  expectedName: '孙立柱', dimensionFile: process.env.FULFILLMENT_DIMENSION_FILE,
}) : { adminUserId: process.env.FULFILLMENT_ADMIN_USER_ID };
if (fulfillmentOptions.adminUserId) {
  fulfillmentOptions.partsReminderOptions = { file: path.join(dataDir, 'parts-robot.json') };
}
const app = createApp({ db, ratingDb, fulfillmentOptions, reminderOptions: { file: path.join(dataDir, 'payment-robot.json') }, secureCookies: production, publicOrigin: origin,
  trustProxy: process.env.TRUST_PROXY === 'loopback' ? 'loopback' : false, udiAdminUserId: process.env.UDI_ADMIN_USER_ID });
const server = app.listen(port, process.env.HOST || '127.0.0.1', () => console.log(`资金台账：http://127.0.0.1:${port}/zijintaizhang/`));
server.requestTimeout = 60_000; server.headersTimeout = 15_000;
const cleanup = setInterval(() => {
  pruneLogs(db);
  pruneLogs(ratingDb);
  db.prepare('DELETE FROM upload_drafts WHERE created_at < ?').run(new Date(Date.now() - 3600_000).toISOString());
}, 86400_000).unref();
const checkReminders = () => {
  app.locals.reminders.tick().catch(() => console.error('钉钉付款提醒检查失败，请核对台账或配置。'));
  app.locals.partsReminders.tick().catch(() => console.error('钉钉配件提醒检查失败，请核对配件总表或配置。'));
};
const reminderTimer = setInterval(checkReminders, 30000).unref();
checkReminders();
function stop() { clearInterval(reminderTimer); clearInterval(cleanup); server.close(() => { db.close(); ratingDb.close(); process.exit(0); }); }
process.on('SIGTERM', stop); process.on('SIGINT', stop);
