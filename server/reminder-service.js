import { randomInt, randomUUID } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { audit } from './db.js';
import { activeData, activeSlotData, fail } from './storage.js';
import { beijingDate } from './payment-dates.js';
import { paymentDigest, reminderMembers } from './payment-reminders.js';
import { robotCredentials, sendRobotText } from './ding-robot.js';

export function createReminderService(db, {
  file, send = (robot, text, ids) => sendRobotText(robot, text, fetch, ids), now = () => new Date(),
} = {}) {
  db.exec(`CREATE TABLE IF NOT EXISTS payment_reminder_runs (
    day TEXT PRIMARY KEY, state TEXT NOT NULL, items INTEGER DEFAULT 0,
    sent INTEGER DEFAULT 0, batches INTEGER DEFAULT 0, reviewed INTEGER DEFAULT 0
  )`);
  const lastRun = db.prepare('SELECT * FROM payment_reminder_runs ORDER BY day DESC LIMIT 1');
  // Robot credentials live outside the web root, exported workbooks and database backups.
  function config() {
    if (!file) return null;
    try { return JSON.parse(readFileSync(file, 'utf8')); }
    catch (error) {
      if (error.code === 'ENOENT') return null;
      throw fail(503, '钉钉配置无法读取，请检查服务器配置。');
    }
  }
  function save(value) {
    const temp = file + '.' + randomUUID();
    writeFileSync(temp, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
    renameSync(temp, file);
  }
  function preview(day, current = config()) {
    const { records, slots } = activeData(db);
    const oa = activeSlotData(db, 'corporate_oa');
    const schedule = slots.find(slot => slot.id === 'schedule');
    return { day, schedule: schedule?.filename || '', oa: oa.version?.filename || '',
      ...paymentDigest(records, oa.records, day, current?.members) };
  }
  function status() {
    const current = config();
    return { configured: Boolean(current), enabled: Boolean(current?.enabled), last: lastRun.get() || null,
      mentionNames: (current?.members || []).map(member => member.name) };
  }
  let challenge, lastAttempt = 0;
  async function verify(user, body) {
    if (!file) throw fail(503, '未配置钉钉存储目录。');
    const credentials = robotCredentials(body.webhook, body.secret);
    const time = now().getTime();
    if (time - lastAttempt < 60000) throw fail(429, '请一分钟后再发送验证码。');
    lastAttempt = time;
    challenge = null;
    const code = String(randomInt(100000, 1000000));
    await send(credentials, `付款进度提醒群 · 机器人绑定验证码 ${code}，10 分钟内有效。仅在资金付款台账内输入，请勿转发。`);
    challenge = { user, code, credentials, expires: time + 600000, attempts: 0 };
  }
  function configure(user, body) {
    if (body.action === 'bind') {
      if (!challenge || challenge.user !== user || challenge.expires <= now().getTime() || challenge.attempts >= 5) {
        throw fail(400, '请重新发送群验证码。');
      }
      challenge.attempts++;
      if (body.code !== challenge.code) throw fail(400, '群验证码不正确。');
      save({ ...challenge.credentials, enabled: true, updated: now().toISOString() });
    } else if (body.action === 'mentions') {
      const current = config();
      if (!current) throw fail(400, '请先绑定付款进度提醒群。');
      const members = reminderMembers(body.members);
      if (!members) throw fail(400, '请提供 1 至 500 名有效跟单员，姓名和员工号均不可重复。');
      // Keep the schedule activation time intact when replacing the directory.
      save({ ...current, members, rosterVersion: randomUUID() });
    } else {
      const current = config();
      if (!current || !['pause', 'resume'].includes(body.action)) throw fail(400, '请先绑定付款进度提醒群。');
      save({ ...current, enabled: body.action === 'resume', updated: now().toISOString() });
    }
    challenge = null;
    return status();
  }
  async function tick() {
    const time = now(), day = beijingDate(time);
    // day 已是北京时间的日历日期，以 UTC 读取星期，避免依赖服务器本地时区。
    if (new Date(day).getUTCDay() !== 3) return;
    const nine = Date.parse(day + 'T09:00:00+08:00');
    if (time.getTime() < nine || lastRun.get()?.day === day) return;
    const current = config();
    // 周三 09:00 后新启用的从下周开始，已启用的仅在周三当天补检。
    if (!current?.enabled || Date.parse(current.updated) > nine) return;
    const digest = preview(day, current);
    const { messages, rows, review } = digest;
    const claim = db.prepare(`INSERT OR IGNORE INTO payment_reminder_runs(day,state,items,batches,reviewed)
      VALUES(?, 'sending', ?, ?, ?)`).run(day, rows.length, messages.length, review.length);
    if (!claim.changes) return;
    let sent = 0, state = messages.length ? 'sent' : 'empty';
    try {
      for (const message of messages) {
        if (sent && sent % 15 === 0) await delay(61000);
        const latest = config();
        if (!latest?.enabled || latest.updated !== current.updated || latest.rosterVersion !== current.rosterVersion ||
            beijingDate(now()) !== day) {
          state = 'stopped';
          break;
        }
        await send(current, message.content, message.atUserIds);
        db.prepare('UPDATE payment_reminder_runs SET sent=? WHERE day=?').run(++sent, day);
      }
    } catch {
      // An interrupted HTTP response does not prove that delivery failed. Never blindly resend.
      state = 'unconfirmed';
    }
    db.prepare('UPDATE payment_reminder_runs SET state=? WHERE day=?').run(state, day);
    audit(db, { actor: '系统', kind: 'operation', action: '钉钉付款进度提醒',
      outcome: ['sent','empty'].includes(state) ? 'success' : 'failure',
      details: { day, state, count: rows.length, sent, batches: messages.length, reviewed: review.length } });
  }
  return { status, verify, configure, tick, preview: () => preview(beijingDate(now())) };
}
