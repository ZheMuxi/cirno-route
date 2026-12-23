import { getKeybindings, isKeyRelease } from '@earendil-works/pi-tui';

const ratings = new Map([['满意', 1], ['基本满意', 0.6], ['不满意', 0]]);
const selectionKeys = ['tui.select.up', 'tui.select.down', 'tui.select.confirm', 'tui.select.cancel'];

export function canAsk(ctx) {
  return ctx.mode === 'tui' && ctx.hasUI !== false && typeof ctx.ui?.select === 'function';
}

// Pi's selector shares the input slot with the editor. A draft takes priority.
// Abort synchronously on typing so Pi delivers the very same key to the editor.
export async function askRating(ctx, label, signal) {
  if (!canAsk(ctx) || signal.aborted || ctx.hasPendingMessages?.() || ctx.ui.getEditorText?.()) return;
  const typing = new AbortController();
  const dialog = AbortSignal.any([signal, typing.signal]);
  const unlisten = ctx.ui.onTerminalInput?.(data => {
    if (!data || isKeyRelease(data) || data === '\n' || data === '\x1b[I' || data === '\x1b[O') return;
    if (!selectionKeys.some(key => getKeybindings().matches(data,key))) typing.abort();
  });
  try {
    const name = label.replace(/[\x00-\x1f\x7f]/g, '').slice(0,160);
    const choice = await ctx.ui.select('本次任务完成得怎么样？ · ' + name + '  （Esc 跳过）',
      ['跳过评价', ...ratings.keys()], { signal:dialog, timeout:30000 });
    if (!dialog.aborted) return ratings.get(choice);
  } finally { unlisten?.(); }
}
