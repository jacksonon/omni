/** mini 提交类型与键盘协议；队列状态独立于 readline 的隐藏行缓冲。 */
export type MiniSubmitMode = 'queue' | 'steer';
export interface MiniPendingInput {
  id: number;
  mode: MiniSubmitMode;
  text: string;
}
export interface MiniInputActions {
  busy(): boolean;
  pending(): readonly MiniPendingInput[];
  submit(text: string, mode: MiniSubmitMode): boolean;
  editLastQueued(): string | null;
  continueLine(text: string): void;
  /** 当前多行草稿中已缓冲的前置行（用于输入栏内预览）。 */
  continuedLines?(): readonly string[];
}
export interface MiniInputKey {
  name?: string;
  ctrl?: boolean;
  meta?: boolean;
  shift?: boolean;
  super?: boolean;
  sequence?: string;
  miniHandled?: boolean;
  miniBuffered?: boolean;
}

/** 请求区分 Cmd/Ctrl+Enter；不支持的终端会忽略。退出时弹出协议栈。 */
export const ENABLE_MINI_KEYBOARD = '\x1b[>1u';
export const DISABLE_MINI_KEYBOARD = '\x1b[<u';

/** 仅解码 mini 需要的控制键；返回 null 表示原生 readline 继续负责。 */
export function miniExtendedKey(sequence: string): (MiniInputKey & { release: boolean; text: string }) | null {
  const kitty = /^\x1b\[(\d+)(?::\d+){0,2}(?:;(\d+)(?::([123]))?)?u$/.exec(sequence);
  const xterm = /^\x1b\[27;(\d+);(\d+)~$/.exec(sequence);
  if (!kitty && !xterm) return null;
  const code = Number(kitty?.[1] ?? xterm![2]);
  if (![13, 9, 27, 127].includes(code) && (code < 32 || code > 126)) return null;
  const modifiers = Math.max(0, Number(kitty?.[2] ?? xterm?.[1] ?? 1) - 1);
  return {
    name: code === 13 ? 'return' : code === 9 ? 'tab' : code === 27 ? 'escape' : code === 127 ? 'backspace' : code === 32 ? 'space' : String.fromCharCode(code).toLowerCase(),
    text: String.fromCharCode(code),
    shift: !!(modifiers & 1),
    // Node 的 meta 通常代表 Option；Kitty 的 super 才是 macOS Command。
    meta: !!(modifiers & 2),
    ctrl: !!(modifiers & 4),
    super: !!(modifiers & (8 | 32)),
    sequence,
    release: kitty?.[3] === '3',
  };
}

export function isMiniSteerKey(key?: MiniInputKey): boolean {
  return (key?.name === 'return' || key?.name === 'enter') && !!(key.ctrl || key.super);
}

const NORMALIZER_INSTALLED = Symbol.for('omni.miniKeyNormalizerInstalled');

/** 先于所有快捷键监听器规范化，保证 CSI-u 下 Ctrl+C/Ctrl+T 等仍然工作，并吞掉迟到的 OSC 11 应答。
 * 幂等：mini 入口与 runInteractive（console 共用）都可能安装，同一 input 只装一次，先装者负责卸载。 */
export function installMiniKeyNormalizer(input: NodeJS.EventEmitter): () => void {
  const marked = input as unknown as Record<symbol, unknown>;
  if (marked[NORMALIZER_INSTALLED]) return () => {};
  marked[NORMALIZER_INSTALLED] = true;
  let pending = '';
  let pendingAt = 0;
  let osc11 = '';
  let osc11At = 0;
  const swallow = (key: MiniInputKey) => {
    Object.assign(key, { name: undefined, ctrl: false, meta: false, super: false, miniHandled: true, miniBuffered: true });
  };
  const normalize = (text: string, key?: MiniInputKey) => {
    if (!key) return;
    const rawSeq = key.sequence ?? text ?? '';
    const now = Date.now();
    // 吞掉迟到的 OSC 11 背景色应答（完整序列或被 Node 拆成 `\x1b]` + `11;rgb:...` + `\x07`/`\x1b\\`）
    if (osc11 && now - osc11At >= 300) osc11 = '';
    if (!osc11 && /^\x1b\]11;[^\x07\x1b]*(?:\x07|\x1b\\)?$/.test(rawSeq)) {
      swallow(key);
      return;
    }
    if (!osc11 && rawSeq === '\x1b]') {
      osc11 = rawSeq;
      osc11At = now;
      swallow(key);
      return;
    }
    if (osc11) {
      osc11 += rawSeq;
      osc11At = now;
      if (osc11.endsWith('\x07') || osc11.endsWith('\x1b\\')) {
        osc11 = '';
        swallow(key);
        return;
      }
      if (/^\x1b\](?:1(?:1(?:;(?:r(?:g(?:b(?::[\da-fA-F/]*)?)?)?)?)?)?)?$/.test(osc11)) {
        swallow(key);
        return;
      }
      // 并非 OSC 11，放弃缓冲并让当前键正常流过
      osc11 = '';
    }
    let sequence = rawSeq;
    // Node 会拆开 modifyOtherKeys 和 CSI-u 的事件类型字段，先在此重组。
    if (pending && now - pendingAt < 200) sequence = pending + sequence;
    pending = '';
    const decoded = miniExtendedKey(sequence);
    // 未完成的分片继续缓冲：Node 把 Kitty 序列按 `:`/数字逐个事件拆开发出
    // （如 `\x1b[97:` + `6` + `5` + `;` + `2` + `u`），modifyOtherKeys 亦然
    // （`\x1b[27;5;` + `9` + `7` + `~`）。只认带 `;` 的前缀会漏掉码点冒号开头
    // 的分片，让后半段按键原样泄进输入框——故匹配「CSI-u / modifyOtherKeys 的任意未完成前缀」。
    if (!decoded && /^\x1b\[\d+(?::\d*){0,2}(?:;\d*(?::\d*)?){0,2}$/.test(sequence)) {
      pending = sequence;
      pendingAt = now;
      swallow(key);
      return;
    }
    if (!decoded) return;
    if (decoded.release) Object.assign(key, { sequence, name: undefined, ctrl: false, meta: false, super: false, miniHandled: true, miniBuffered: true });
    else Object.assign(key, decoded, { miniBuffered: false });
  };
  Object.assign(normalize, { miniKeyNormalizer: true });
  input.prependListener('keypress', normalize);
  return () => {
    delete marked[NORMALIZER_INSTALLED];
    input.off('keypress', normalize);
  };
}

/** steer 按提交顺序消费，普通 queue 只在当前回合结束后消费。 */
export class MiniInputBuffer {
  private nextId = 1;
  private queued: MiniPendingInput[] = [];
  private interrupts: MiniPendingInput[] = [];

  pending(): readonly MiniPendingInput[] { return [...this.interrupts, ...this.queued]; }
  hasInterrupt(): boolean { return this.interrupts.length > 0; }
  enqueue(text: string, mode: MiniSubmitMode): MiniPendingInput {
    const item = { id: this.nextId++, text, mode };
    (mode === 'steer' ? this.interrupts : this.queued).push(item);
    return item;
  }
  takeInterrupt(): MiniPendingInput | undefined { return this.interrupts.shift(); }
  /** 自然结束/显式取消的边界未消费 steer，保留到下一轮最前面。 */
  deferInterrupts(): void {
    this.queued.unshift(...this.interrupts);
    this.interrupts = [];
  }
  shift(): MiniPendingInput | undefined { return this.queued.shift(); }
  editLastQueued(): string | null {
    for (let i = this.queued.length - 1; i >= 0; i--) {
      if (this.queued[i].mode === 'queue') return this.queued.splice(i, 1)[0]!.text;
    }
    return null;
  }
}
