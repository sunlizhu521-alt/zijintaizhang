import { createHmac } from 'node:crypto';

const webhookPrefix = 'https://oapi.dingtalk.com/robot/send?access_token=';
const invalid = message => Object.assign(new Error(message), { status: 400 });

function checkedCredentials(token, secret) {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(token)) {
    throw invalid('请填写钉钉群机器人的官方 Webhook 地址，仅保留 access_token 参数。');
  }
  if (typeof secret !== 'string' || !/^SEC[A-Za-z0-9_-]{1,256}$/.test(secret)) {
    throw invalid('请填写以 SEC 开头的钉钉机器人加签密钥。');
  }
  return { token, secret };
}

export function robotCredentials(webhook, secret) {
  const token = typeof webhook === 'string' && webhook.startsWith(webhookPrefix) ? webhook.slice(webhookPrefix.length) : null;
  return checkedCredentials(token, secret);
}

export async function sendRobotText(credentials, content, fetchImpl = fetch, atUserIds = []) {
  const { token, secret } = checkedCredentials(credentials?.token, credentials?.secret);
  if (typeof content !== 'string' || !content.trim()) throw invalid('钉钉提醒内容不能为空。');
  const payload = { msgtype: 'text', text: { content } };
  if (atUserIds.length) payload.at = { atUserIds: [...new Set(atUserIds)], isAtAll: false };
  const timestamp = Date.now();
  const sign = createHmac('sha256', secret).update(`${timestamp}\n${secret}`).digest('base64');
  const url = `${webhookPrefix}${token}&timestamp=${timestamp}&sign=${encodeURIComponent(sign)}`;
  try {
    const response = await fetchImpl(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      redirect: 'error', signal: AbortSignal.timeout(10000),
    });
    if (response.ok && !response.redirected && (await response.json())?.errcode === 0) return true;
  } catch {
    // 原始网络异常可能含完整签名 URL。未取得回执也可能已送达，不能自动重发。
  }
  throw Object.assign(new Error('未收到钉钉成功回执，请先核对群消息。'), { status: 502 });
}
