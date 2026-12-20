import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createReminderService } from '../server/reminder-service.js';
import { sendRobotText } from '../server/ding-robot.js';
import { appFixture, syntheticSchedule } from './helpers.js';

const endpoint = '/payment-reminders';
const token = 'mock_reminder_token', secret = 'SEC_mock_reminder_secret';
const credentials = { webhook: 'https://oapi.dingtalk.com/robot/send?access_token=' + token, secret };
function noCredentials(text) {
  for (const value of [token, secret, 'access_token=', 'sign=']) assert.ok(!text.includes(value));
}

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'mock-payment-reminders-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'robot.json'), calls = [], recipients = [];
  let time = new Date('2026-12-23T00:59:59Z'), fail = false;
  const reminderOptions = {
    file, now: () => time,
    async send(robot, message, ids) {
      recipients.push(ids);
      calls.push(message);
      if (fail) return sendRobotText(robot, message, async url => { throw new Error(url + secret); });
    },
  };
  const app = await appFixture(t, { reminderOptions });
  const admin = await app.login();
  const post = (body, session = admin, csrf = true, path = endpoint) =>
    app.request(path, { method: 'POST', body, session, csrf });
  const verify = (session, csrf) => post(credentials, session, csrf, endpoint + '/verify');
  const preview = () => app.request(endpoint, { session: admin });
  const code = () => calls.at(-1).match(/\d{6}/)[0];
  async function bind() {
    assert.equal((await verify()).status, 204);
    const result = await post({ action: 'bind', code: code() });
    assert.equal(result.status, 200);
    assert.equal(result.data.enabled, true);
    calls.length = 0;
  }
  return { app, admin, file, calls, recipients, post, verify, preview, code, bind,
    at: iso => { time = new Date(iso); }, failSend: value => { fail = value; },
    service: () => createReminderService(app.db, reminderOptions) };
}

test('群提醒管理仅限管理员，写入校验 CSRF，绑定前不推送业务内容', async t => {
  const f = await fixture(t);
  const { session } = await f.app.newUser(f.admin, 'reminder-viewer', ['dashboard', 'files', 'upload']);
  assert.equal((await f.app.request(endpoint)).status, 401);
  assert.equal((await f.app.request(endpoint, { session })).status, 403);
  for (const [user, csrf] of [[session, true], [f.admin, false]]) {
    assert.equal((await f.verify(user, csrf)).status, 403);
    assert.equal((await f.post({ action: 'mentions', members: [] }, user, csrf)).status, 403);
    assert.equal((await f.post({ action: 'pause' }, user, csrf)).status, 403);
  }
  assert.equal((await f.post({ action: 'resume' })).status, 400);
  assert.equal((await f.preview()).data.enabled, false);
  assert.equal(f.calls.length, 0);
  assert.equal((await f.verify()).status, 204);
  assert.match(f.calls[0], /验证码/);
  assert.equal((await f.preview()).data.configured, false);
  assert.equal((await f.verify()).status, 429);
  assert.equal((await f.post({ action: 'bind', code: '000000' })).status, 400);
  const challenge = { action: 'bind', code: f.code() };
  const bound = await f.post(challenge);
  assert.equal(bound.data.enabled, true);
  noCredentials(bound.bytes.toString());
  assert.equal((await stat(f.file)).mode & 0o777, 0o600);
  assert.equal((await f.post(challenge)).status, 400);
  assert.equal((await f.post({ action: 'pause' })).data.enabled, false);
  assert.equal((await f.post({ action: 'resume' })).data.enabled, true);
  noCredentials((await f.preview()).bytes.toString());
  assert.equal(f.calls.length, 1);
});

test('无效配置与模拟发送失败返回明确错误，响应及审计日志不含凭据', async t => {
  const f = await fixture(t);
  const invalid = await f.post({ ...credentials, webhook: credentials.webhook + '&extra=1' },
    f.admin, true, endpoint + '/verify');
  assert.equal(invalid.status, 400);
  noCredentials(invalid.bytes.toString());
  assert.equal(f.calls.length, 0);
  f.failSend(true);
  const error = await f.verify();
  assert.equal(error.status, 502);
  noCredentials(error.bytes.toString());
  assert.equal((await f.post({ action: 'bind', code: f.code() })).status, 400);
  assert.equal((await f.preview()).data.configured, false);
  noCredentials(JSON.stringify(f.app.db.prepare('SELECT * FROM audit_logs').all()));
});

test('验证码绑定到发起管理员，限时、限次且成功后不复用', async t => {
  const f = await fixture(t), service = f.service();
  await service.verify('A', credentials);
  const challenge = { action: 'bind', code: f.code() };
  assert.throws(() => service.configure('B', challenge), { status: 400 });
  f.at('2026-12-23T01:09:59Z');
  assert.throws(() => service.configure('A', challenge), { status: 400 });
  await service.verify('A', credentials);
  for (let n = 0; n < 5; n++) assert.throws(() => service.configure('A', { action: 'bind', code: '000000' }), { status: 400 });
  assert.throws(() => service.configure('A', { action: 'bind', code: f.code() }), { status: 400 });
  assert.equal(service.status().configured, false);
});

test('每周三北京时间九点开始提醒，并行调度和重启不重复，付清后仅记录空结果', async t => {
  const f = await fixture(t);
  const { versionId } = await f.app.upload('schedule', await syntheticSchedule(), f.admin);
  await f.bind();
  const service = f.service();
  const preview = (await f.preview()).data;
  assert.equal(preview.day, '2026-12-23');
  assert.ok(preview.rows.length > 0);
  assert.equal(Object.hasOwn(preview, 'messages'), false);
  await service.tick();
  assert.equal(f.calls.length, 0);
  f.at('2026-12-23T01:00:00Z');
  await Promise.all([service.tick(), f.service().tick(), service.tick()]);
  assert.equal(f.calls.length, 1);
  assert.match(f.calls[0], /合成供应商丙/);
  assert.doesNotMatch(f.calls[0], /合成供应商乙/);
  assert.equal(service.status().last.state, 'sent');
  assert.equal(service.status().last.items, preview.rows.length);
  await f.app.restart();
  await f.service().tick();
  assert.equal(f.calls.length, 1);
  // 模拟同一套合成数据的分期批注已付，正常付款在进度表也已更新。
  const parsed = JSON.parse(f.app.db.prepare('SELECT parsed_json FROM file_versions WHERE id=?').get(versionId).parsed_json);
  for (const row of parsed.paymentProgress.rows) row.status = '已付款';
  for (const row of parsed.records) for (const plan of row.plans) {
    plan.paidCents = plan.amountCents;
    plan.unpaidCents = 0;
  }
  f.app.db.prepare('UPDATE file_versions SET parsed_json=? WHERE id=?').run(JSON.stringify(parsed), versionId);
  f.at('2026-12-30T01:00:00Z');
  await f.service().tick();
  const { last } = f.service().status();
  assert.deepEqual([last.day, last.state, last.sent, last.items], ['2026-12-30', 'empty', 0, 0]);
  assert.equal(f.calls.length, 1);
});

test('仅在北京时间周三提醒，跨年仍未付下周再提醒，非周三可预览但不补发', async t => {
  const f = await fixture(t);
  await f.app.upload('schedule', await syntheticSchedule(), f.admin);
  await f.bind();
  const service = f.service();
  // 上个周三未启动，周四零时重启时 UTC 日期仍为周三。
  f.at('2026-12-23T16:00:00Z');
  await service.tick();
  assert.ok((await f.preview()).data.rows.length > 0);
  for (let day = 24; day <= 29; day++) {
    f.at(`2026-12-${day}T01:00:00Z`);
    await service.tick();
  }
  assert.equal(f.calls.length, 0);
  assert.equal(service.status().last, null);
  for (const day of ['2026-12-30', '2027-01-06']) {
    f.at(day + 'T01:00:00Z');
    await service.tick();
    assert.equal(service.status().last.day, day);
    assert.equal(service.status().last.state, 'sent');
    f.at(day + 'T15:59:59Z');
    await service.tick();
  }
  assert.equal(f.calls.length, 2);
});

test('暂停期间不发，周三九点后恢复下周三生效，未确认送达不自动重发', async t => {
  const f = await fixture(t);
  await f.app.upload('schedule', await syntheticSchedule(), f.admin);
  await f.bind();
  await f.post({ action: 'pause' });
  f.at('2026-12-23T01:01:00Z');
  await f.service().tick();
  await f.post({ action: 'resume' });
  await f.service().tick();
  assert.equal(f.calls.length, 0);
  f.failSend(true);
  f.at('2026-12-30T01:10:00Z');
  await f.service().tick();
  const { last } = f.service().status();
  assert.deepEqual([last.day, last.state, last.sent], ['2026-12-30', 'unconfirmed', 0]);
  await f.app.restart();
  f.failSend(false);
  await f.service().tick();
  assert.equal(f.calls.length, 1);
  noCredentials(JSON.stringify(f.app.db.prepare('SELECT * FROM audit_logs').all()));
});

test('名单配置仅限已绑定群，不触发发送或改变启用时间，预览与日志不泄漏员工号', async t => {
  const f = await fixture(t);
  await f.app.upload('schedule', await syntheticSchedule(), f.admin);
  const member = { name: '乙', userId: 'employee_230' };
  const update = members => f.post({ action: 'mentions', members });
  assert.equal((await update([member])).status, 400);
  await f.bind();
  await f.post({ action: 'pause' });
  assert.equal((await update([member])).data.enabled, false);
  await f.post({ action: 'resume' });
  f.at('2026-12-23T01:01:00Z');
  const saved = await update([member]);
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.data.mentionNames, ['乙']);
  assert.ok(!saved.bytes.toString().includes(member.userId));
  for (const invalid of [null, [], [null], [member, { name: ' 乙 ', userId: 'other' }],
    [member, { name: '甲', userId: member.userId }], [{ name: '', userId: 'emp' }],
    [{ name: '甲', userId: 'all' }], [{ name: '跟单员未填', userId: 'emp' }],
    [{ name: '乙', userId: 'x @all' }], [{ name: '乙', userId: 101 }]]) {
    assert.equal((await update(invalid)).status, 400);
  }
  await f.app.restart();
  const preview = await f.preview();
  assert.ok(!preview.bytes.toString().includes(member.userId));
  assert.equal(preview.data.rows.find(row => row.supplier === '合成供应商丙').mention, true);
  assert.equal(f.calls.length, 0);
  await f.service().tick();
  assert.equal(f.calls.length, 1);
  assert.match(f.calls[0], /合成供应商丙 · @employee_230 /);
  assert.deepEqual(f.recipients.at(-1), [member.userId]);
  assert.ok(!JSON.stringify(f.app.db.prepare('SELECT * FROM audit_logs').all()).includes(member.userId));
  await f.bind();
  assert.deepEqual((await f.preview()).data.mentionNames, []);
});
