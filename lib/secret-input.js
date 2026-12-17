'use strict';
// Labels and hints use ASCII and Chinese. Never render arbitrary terminal input.
function fit(text, width) {
 let line = '';
 for (const ch of text) {
  width -= ch.codePointAt(0) < 128 ? 1 : 2;
  if (width < 0) break;
  line += ch;
 }
 return line;
}
function secretInput(tui, theme, keys, done, label, visible = false) {
 let value = '', error = '';
 return {
  render(width = 64) {
   const size = Math.min(width, 64);
   const title = theme.fg('accent', fit(label, width));
   const cursor = theme.fg('accent', '▏');
   if (size < 4) return [title, width ? cursor : ''];
   const room = size - 3;
   const shown = visible ? value : '*'.repeat(value.length);
   const tail = shown.slice(-room);
   const hint = value ? '' : fit('输入或粘贴' + (visible ? '' : '（隐藏显示）'), room);
   const padding = ' '.repeat(room - tail.length - hint.length * 2);
   const edge = '─'.repeat(size - 2);
   return [title, `╭${edge}╮`, `│${tail}${cursor}${theme.fg('dim', hint)}${padding}│`, `╰${edge}╯`,
    theme.fg(error ? 'error' : 'muted', fit(error || '回车确认  Esc 取消  退格删除', width))];
  },
  handleInput(data) {
   error = '';
   if (keys.matches(data, 'tui.select.cancel')) return done();
   if (keys.matches(data, 'tui.select.confirm')) {
    if (value) return done(value);
    error = '请先输入内容，Esc 取消';
   } else if (data === '\x7f' || data === '\b' || keys.matches(data, 'tui.editor.deleteCharBackward')) {
    value = value.slice(0, -1);
   } else {
    // Pi delivers a bracketed paste as one event. Never submit pasted newlines.
    if (data.startsWith('\x1b[200~') && data.endsWith('\x1b[201~')) data = data.slice(6, -6).trim();
    else if (data.startsWith('\x1b')) return;
    if (/^[!-~]+$/.test(data)) value += data;
    else error = '仅支持单行英文、数字和符号';
   }
   tui.requestRender();
  },
  invalidate() {},
 };
}
module.exports = {secretInput};
