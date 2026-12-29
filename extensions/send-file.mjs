import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

// Only bridges that implement the RPC side of the send-file confirmation may
// register the tool. Registering it on platforms that cannot send files would let
// the model promise something the user never receives.
export const SEND_FILE_TITLE = 'pi-chat-bridge:send-file';

export default function (pi) {
  const platform = process.env.PI_PLATFORM;
  const qqGroup = platform === 'qq' && process.env.PI_QQ_GROUP === '1';
  const names = {weixin: '微信', qq: 'QQ', telegram: 'Telegram'};
  if (!names[platform] || qqGroup) return;
  pi.registerTool({
    name: 'send_file',
    label: '发送文件',
    description: '通过 ' + names[platform] + ' 把本机文件（图片、视频、语音、文档等）发送给当前聊天用户。' +
      'path 必须是当前任务可读的规范真实文件（相对路径按任务目录解析）；caption 可选，作为文件说明发送。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '要发送的文件绝对路径' },
        caption: { type: 'string', description: '可选的说明文字' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      let real;
      try {
        const candidate = resolve(ctx?.cwd || process.cwd(), String(params?.path || ''));
        real = realpathSync(candidate);
        if (real !== candidate) throw Error('请使用规范的真实文件路径');
        const st = statSync(real);
        if (!st.isFile()) throw Error('只能发送普通文件');
        accessSync(real, constants.R_OK);
      } catch (error) {
        const reason = error?.code === 'ENOENT' ? '文件不存在'
          : error?.code === 'EACCES' ? '当前任务无权读取该文件' : (error?.message || '文件不可用');
        return { content: [{ type: 'text', text: '无法发送文件：' + reason }], details: { sent: false } };
      }
      const caption = typeof params?.caption === 'string' ? params.caption.trim() : '';
      let confirmed = false;
      try {
        confirmed = await ctx.ui.confirm(SEND_FILE_TITLE, JSON.stringify({ path: real, caption }));
      } catch {
        confirmed = false;
      }
      return {
        content: [{ type: 'text', text: confirmed ? '文件已发送给用户。' : '文件未发送（用户拒绝或上传失败）。' }],
        details: { sent: !!confirmed },
      };
    },
  });
}
