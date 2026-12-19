import test from 'node:test';
import assert from 'node:assert/strict';
import { robotCredentials, sendRobotText } from '../server/ding-robot.js';

const token = 'test_token-123', secret = 'SEC-test_123';
const webhook = `https://oapi.dingtalk.com/robot/send?access_token=${token}`;
const credentials = { token, secret };
const safeFailure = status => error => {
  assert.equal(error.status, status);
  for (const sensitive of [token, secret, 'sign=', '模拟付款内容']) assert.ok(!error.stack.includes(sensitive));
  assert.equal(error.cause, undefined);
  return true;
};

test('钉钉机器人只接受官方单参数 Webhook 和加签密钥', () => {
  assert.deepEqual(robotCredentials(webhook, secret), credentials);
  for (const url of [
    null, [webhook], '', webhook.replace('https:', 'http:'), webhook.replace('.com/', '.com.example/'),
    webhook.replace('.com/', '.com@other.example/'), webhook.replace('/send?', '/send/../send?'),
    webhook.replace(token, ''), webhook + '&sign=abc', webhook + '&access_token=another',
    webhook + '%26sign%3Dabc', webhook + '#extra', webhook + '\n',
  ]) assert.throws(() => robotCredentials(url, secret), safeFailure(400));
  for (const key of [undefined, {}, 'SEC', 'invalid', secret + ' ', secret + '\n']) {
    assert.throws(() => robotCredentials(webhook, key), safeFailure(400));
  }
});

test('使用毫秒时间和换行加签，签名只编码一次，发送纯文本且不指定提醒对象', async t => {
  t.mock.method(Date, 'now', () => 1700000000011);
  const content = '模拟付款内容\n2026-12-14';
  const calls = [];
  const sent = await sendRobotText(credentials, content, async (...args) => {
    calls.push(args);
    return Response.json({ errcode: 0, errmsg: 'ok' });
  });
  assert.equal(sent, true);
  assert.equal(calls.length, 1);
  const [[url, options]] = calls;
  assert.equal(url, webhook + '&timestamp=1700000000011&sign=%2FgsMM%2BXibJkEvCZrKBdhb%2FZDBYEniJIFrWxCF7RU1k0%3D');
  assert.equal(options.method, 'POST');
  assert.equal(options.redirect, 'error');
  assert.ok(options.signal instanceof AbortSignal);
  assert.equal(options.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(options.body), { msgtype: 'text', text: { content } });
});

test('凭据或消息无效时不发请求，错误不带原文', async () => {
  let count = 0;
  const mock = async () => { count++; };
  for (const invalid of [null, { token: token + '&sign=bad', secret }, { token, secret: '' }]) {
    await assert.rejects(sendRobotText(invalid, '模拟付款内容', mock), safeFailure(400));
  }
  for (const content of [' \n', null, { text: '模拟付款内容' }]) {
    await assert.rejects(sendRobotText(credentials, content, mock), safeFailure(400));
  }
  assert.equal(count, 0);
});

test('非成功回执、网络异常或超时都不重试，错误隐藏凭据、签名和正文', async t => {
  for (const result of [
    () => Response.json({ errcode: 0 }, { status: 500 }),
    () => Response.json({ errcode: 0 }, { status: 302 }),
    () => ({ ok: true, redirected: true, json: async () => ({ errcode: 0 }) }),
    () => Response.json({ errcode: 310000, errmsg: secret }),
    () => Response.json({ errcode: '0' }), () => Response.json({}), () => new Response(secret),
    (url, options) => { throw new Error(url + secret + options.body); },
  ]) {
    let count = 0;
    await assert.rejects(sendRobotText(credentials, '模拟付款内容', async (...args) => {
      count++;
      return result(...args);
    }), safeFailure(502));
    assert.equal(count, 1);
  }
  const timeout = t.mock.method(AbortSignal, 'timeout', () => AbortSignal.abort(new Error(secret)));
  let count = 0;
  await assert.rejects(sendRobotText(credentials, '模拟付款内容', async (_url, options) => {
    count++;
    options.signal.throwIfAborted();
    return Response.json({ errcode: 0 });
  }), safeFailure(502));
  assert.equal(count, 1);
  assert.equal(timeout.mock.calls[0].arguments[0], 10000);
});

test('定向提醒向钉钉提交去重的人员列表，明确禁止 @ 全员', async () => {
  const content = '供应商甲 · @staff1 \n供应商乙 · @staff1 \n供应商丙 · @staff2 ';
  let payload;
  await sendRobotText(credentials, content, async (_, options) => {
    payload = JSON.parse(options.body);
    return Response.json({ errcode: 0 });
  }, ['staff1', 'staff1', 'staff2']);
  assert.deepEqual(payload, { msgtype: 'text', text: { content }, at: { atUserIds: ['staff1', 'staff2'], isAtAll: false } });
});
