import { randomBytes, randomUUID } from 'node:crypto';

const BASE = 'https://ilinkai.weixin.qq.com';
const headers = () => ({ 'Content-Type': 'application/json', 'iLink-App-Id': 'bot', 'iLink-App-ClientVersion': '196608' });
function safeBase(value) {
  const u = new URL(value || BASE);
  if (u.protocol !== 'https:' || u.username || u.password || u.port || !(u.hostname === 'weixin.qq.com' || u.hostname.endsWith('.weixin.qq.com'))) throw Error('微信服务地址不可信');
  return u.origin;
}
async function request(base, endpoint, { body, token, signal, timeoutMs = 40000 } = {}) {
  const h = headers();
  if (body !== undefined) {
    h.AuthorizationType = 'ilink_bot_token';
    h['X-WECHAT-UIN'] = Buffer.from(String(randomBytes(4).readUInt32BE())).toString('base64');
    if (token) h.Authorization = `Bearer ${token}`;
  }
  const response = await fetch(new URL(endpoint, safeBase(base)), { method: body === undefined ? 'GET' : 'POST', headers: h, body: body === undefined ? undefined : JSON.stringify(body), signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs), redirect: 'error' });
  if (!response.ok) throw Object.assign(Error(`微信接口 HTTP ${response.status}`), {http:response.status});
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 4 * 1024 * 1024) throw Error('微信响应过大');
    chunks.push(chunk);
  }
  const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('微信响应格式无效');
  if ((data.ret != null && data.ret !== 0) || (data.errcode != null && data.errcode !== 0)) {
    throw Object.assign(Error('微信接口错误'), {ret:data.ret, errcode:data.errcode});
  }
  return data;
}
export async function beginLogin(signal) {
  return request(BASE, '/ilink/bot/get_bot_qrcode?bot_type=3', { body: {}, signal });
}
export async function loginStatus(qrcode, base = BASE, code, signal) {
  const q = new URLSearchParams({ qrcode });
  if (code) q.set('verify_code', code);
  return request(base, `/ilink/bot/get_qrcode_status?${q}`, { signal });
}
export function authorizedText(msg, owner) {
  if (!owner || msg.from_user_id !== owner || msg.group_id || msg.message_type !== 1 || !msg.context_token) return null;
  const items = msg.item_list || [];
  if (!items.length || items.some(item => item.type !== 1)) return null;
  const text = items.map(item => item.text_item?.text || '').join('\n').trim();
  return text || null;
}
export async function processBatch(batch, checkpoint, handle) {
  if (typeof batch.get_updates_buf === 'string') await checkpoint(batch.get_updates_buf);
  for (const msg of batch.msgs || []) await handle(msg);
}
export async function getUpdates(account, cursor, signal) {
  return request(account.baseUrl, '/ilink/bot/getupdates', { token: account.token, signal, body: { get_updates_buf: cursor, base_info: { channel_version: '3.0.0-beta-1', bot_agent: 'Pi/1.0' } } });
}
export function classifyFailure(error) {
  if (error instanceof TypeError && /(?:withTyping|runMessage) is not a function/.test(error.message)) return '桥接加载异常，请重启 Pi 后重试';
  return '桥接内部异常，请检查 Pi 界面提示';
}
export async function runMessage(prompt, reply, report) {
  let answer;
  try { answer = await prompt(); }
  catch (error) {
    const category = error?.name === 'AbortError' ? '操作已取消' : '模型调用或会话执行异常';
    report(`[weixin] 模型处理失败：${category}`);
    throw new Error(`模型处理失败：${category}`);
  }
  try { await reply(answer); }
  catch (error) {
    const category = error?.name === 'AbortError' ? '操作已取消' : '接口或网络异常';
    report(`[weixin] 微信回复失败：${category}`);
    throw new Error(`微信回复失败：${category}`);
  }
}
// One owner per account. Serialize indicator writes across turns so an old
// stop cannot clear a newer start. Never queue model work behind these writes.
const typingWrites = new WeakMap();
export async function withTyping(account, to, context, signal, work) {
  const base_info = { channel_version: '3.0.0-beta-1', bot_agent: 'Pi/1.0' };
  const controller = new AbortController();
  const active = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  let ticket, timer;
  const report = () => console.error('[weixin] 输入状态更新失败，请检查微信网络连接');
  function send(status) {
    const previous = typingWrites.get(account) || Promise.resolve();
    const pending = previous.then(() => {
      if (status === 1 && active.aborted) return;
      return request(account.baseUrl, '/ilink/bot/sendtyping', {
        token: account.token, timeoutMs: 5000,
        ...(status === 1 ? { signal } : {}),
        body: { ilink_user_id: to, typing_ticket: ticket, status, base_info },
      });
    }).catch(report);
    typingWrites.set(account, pending);
    return pending;
  }
  async function refresh() {
    try {
      if (!ticket) {
        const config = await request(account.baseUrl, '/ilink/bot/getconfig', {
          token: account.token, signal: active, timeoutMs: 5000,
          body: { ilink_user_id: to, context_token: context, base_info },
        });
        if (active.aborted || !config.typing_ticket) return;
        ticket = config.typing_ticket;
      }
      await send(1);
      if (!active.aborted) timer = setTimeout(refresh, 10000);
    } catch { if (!active.aborted) report(); }
  }
  timer = setTimeout(refresh, 350);
  try {
    return await work();
  } finally {
    controller.abort();
    clearTimeout(timer);
    if (ticket) void send(2);
  }
}
export async function sendItem(account, to, context, item, signal) {
  return request(account.baseUrl, '/ilink/bot/sendmessage', { token: account.token, signal, body: { msg: { from_user_id: '', to_user_id: to, client_id: randomUUID(), message_type: 2, message_state: 2, context_token: context, item_list: [item] }, base_info: { channel_version: '3.0.0-beta-1', bot_agent: 'Pi/1.0' } } });
}
export async function sendText(account, to, context, text, signal) {
  return sendItem(account, to, context, { type: 1, text_item: { text } }, signal);
}
export async function getUploadUrl(account, {to, mediaType, filekey, rawsize, rawfilemd5, filesize, aeskeyHex, signal}) {
  return request(account.baseUrl, '/ilink/bot/getuploadurl', { token: account.token, signal, body: {
    filekey, media_type: mediaType, to_user_id: to, rawsize, rawfilemd5, filesize,
    no_need_thumb: true, aeskey: aeskeyHex,
    base_info: { channel_version: '3.0.0-beta-1', bot_agent: 'Pi/1.0' },
  } });
}
