/** mini 输入块和内联面板共用的页底区域；退出时恢复正文输出位置。 */
export function dockMiniViewport(out: NodeJS.WriteStream, height: number): number {
  const termRows = Math.max(1, out.rows || 24);
  const rows = Math.max(1, Math.min(height, termRows));
  const top = Math.max(1, termRows - rows + 1);
  // 正文接近页底时仅预留 rows - 1 行，避免多滚一行制造多余空白且不越过屏幕顶边。
  const reserve = rows - 1;
  if (reserve > 0) out.write('\x1b[0m' + '\n\r'.repeat(reserve) + `\x1b[${reserve}A`);
  else out.write('\x1b[0m');
  out.write(`\x1b7\x1b[${top};1H`);
  return top;
}

export function restoreMiniViewport(out: NodeJS.WriteStream): void {
  out.write('\x1b8\x1b[0m\r\x1b[0J');
}
