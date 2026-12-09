'use strict';
function secretInput(tui, theme, keys, done, label) {
 let value = '';
 return {
  render: width => [theme.fg('accent', `${label}（输入显示 *；回车确认，Esc 取消）`), '*'.repeat(Math.min(Array.from(value).length, 40, width ?? 40))],
  handleInput: data => {
   if (keys.matches(data, 'tui.select.cancel')) return done();
   if (keys.matches(data, 'tui.select.confirm')) return done(value);
   if (data === '\x7f' || data === '\b') value = Array.from(value).slice(0, -1).join('');
   else if (!/[\x00-\x1f\x7f]/.test(data)) value += data;
   tui.requestRender();
  },
  invalidate() {},
 };
}
module.exports = {secretInput};
