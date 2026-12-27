/**
 * 终端桌面通知（Codex `notifications/{mod,osc}.rs` + OpenCode attention 对等）：
 * - 协议：OSC 9（`ESC ] 9 ; msg BEL`）、OSC 777（`ESC ] 777 ; notify ; title ; msg ST`）、BEL；
 *   tmux 下以 DCS passthrough 包裹（ESC 双写）；
 * - `auto` 按 TERM_PROGRAM/TERM 检测：Ghostty/iTerm2/Kitty/WezTerm/Warp → osc9，其余回退 bel；
 * - 文本去除控制字符，OSC 777 的分号替换为全角分号，按字节上限截断（Ghostty OSC9 255B）；
 * - 配置 `attention.notifications` 默认 false（opt-in）；`condition` 默认 unfocused（终端失焦才通知）。
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AttentionSoundName, OmniConfig } from '../config/index.js';

export type TerminalNotificationMethod = 'osc9' | 'osc777' | 'bel';
export type TerminalNotificationSetting = 'auto' | TerminalNotificationMethod;
export type AttentionWhen = 'always' | 'focused' | 'unfocused';

export interface TerminalAttentionConfig {
  notifications?: boolean;
  method?: TerminalNotificationSetting;
  condition?: 'unfocused' | 'always';
  sound?: boolean;
  volume?: number;
  sounds?: Partial<Record<AttentionSoundName, string>>;
}

/** 按终端环境选择通知协议（显式配置优先；auto 走 Codex 同款 OSC9 支持终端清单） */
export function resolveTerminalNotificationMethod(
  setting: TerminalNotificationSetting | undefined,
  env: NodeJS.ProcessEnv = process.env
): TerminalNotificationMethod {
  const method = setting ?? 'auto';
  if (method !== 'auto') return method;
  const program = String(env.TERM_PROGRAM ?? '').toLowerCase();
  const term = String(env.TERM ?? '').toLowerCase();
  const osc9Terminals = ['iterm', 'wezterm', 'ghostty', 'kitty', 'warp'];
  if (osc9Terminals.some((name) => program.includes(name) || term.includes(name))) return 'osc9';
  return 'bel';
}

function sanitizeNotificationText(input: string, protocol: TerminalNotificationMethod): string {
  let text = String(input ?? '')
    .replace(/[\u0000-\u0009\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (protocol === 'osc777') text = text.replace(/;/g, '；');
  return text;
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const suffix = '…';
  const budget = Math.max(0, maxBytes - Buffer.byteLength(suffix, 'utf8'));
  let out = '';
  let used = 0;
  for (const ch of text) {
    const bytes = Buffer.byteLength(ch, 'utf8');
    if (used + bytes > budget) break;
    out += ch;
    used += bytes;
  }
  return out + suffix;
}

/** 构造终端通知转义序列（含 tmux DCS passthrough 包裹；空消息返回空串） */
export function formatTerminalNotification(
  message: string,
  opts: {
    method: TerminalNotificationMethod;
    title?: string;
    env?: NodeJS.ProcessEnv;
    maxBytes?: number;
  }
): string {
  const env = opts.env ?? process.env;
  const protocol = opts.method;
  const bodyText = sanitizeNotificationText(message, protocol);
  if (!bodyText) return '';
  const defaultLimit = protocol === 'osc9' && String(env.TERM_PROGRAM ?? '').toLowerCase().includes('ghostty') ? 255 : 4096;
  const body = truncateUtf8(bodyText, opts.maxBytes ?? defaultLimit);
  let seq: string;
  if (protocol === 'bel') {
    seq = '\x07';
  } else if (protocol === 'osc777') {
    const title = sanitizeNotificationText(opts.title || 'Omni', protocol) || 'Omni';
    seq = `\x1b]777;notify;${title};${body}\x1b\\`;
  } else {
    seq = `\x1b]9;${body}\x07`;
  }
  if (env.TMUX) {
    // tmux DCS passthrough：ESC 字节双写，外层 ST 结束
    return `\x1bPtmux;${seq.replace(/\x1b/g, '\x1b\x1b')}\x1b\\`;
  }
  return seq;
}

export interface TerminalAttentionEvent {
  kind: 'done' | 'permission' | 'question' | 'error' | string;
  message: string;
  title?: string;
  /** 单事件关闭桌面通知（对齐 OpenCode notification: false） */
  notification?: boolean;
  /** 单事件覆盖音效：false 关闭；对象可指定 name/when */
  sound?: boolean | { name?: AttentionSoundName; when?: AttentionWhen };
}

export interface TerminalAttentionResult {
  ok: boolean;
  notification: boolean;
  sound: boolean;
  /** 兼容旧字段：是否已输出（通知或音效） */
  sent: boolean;
  method?: TerminalNotificationMethod;
  soundName?: AttentionSoundName;
  skipped?: 'disabled' | 'focused' | 'empty';
}

export interface AttentionSoundPlayback {
  name: AttentionSoundName;
  file?: string;
  volume: number;
}

/** 事件类型 → OpenCode attention 音效名（done/permission/question/error/subagent_done） */
export function attentionSoundNameForKind(kind: string): AttentionSoundName {
  if (kind === 'question') return 'question';
  if (kind === 'permission') return 'permission';
  if (kind === 'error') return 'error';
  if (kind === 'done') return 'done';
  if (kind === 'subagent' || kind === 'subagent_done') return 'subagent_done';
  return 'default';
}

/** 音量夹取：非法值回退默认 0.5，范围 0..1（对齐 OpenCode clampVolume） */
export function clampAttentionVolume(volume: unknown, fallback = 0.5): number {
  if (typeof volume !== 'number' || !Number.isFinite(volume)) return fallback;
  return Math.min(1, Math.max(0, volume));
}

/**
 * 内置 attention 音效资源包（OpenCode BUILTIN_SOUNDS 对等）：
 * 纯代码合成 16-bit mono PCM WAV（无二进制依赖），首次使用时落盘到缓存目录并复用。
 * 六类事件各有独立音色：done/default 上行双音、question 三连上行、permission 双脉冲、
 * error 下行低音、subagent_done 轻快高音。
 */
const BUILTIN_SOUND_NOTES: Record<AttentionSoundName, Array<{ hz: number; ms: number; gapMs?: number }>> = {
  default: [{ hz: 660, ms: 90 }, { hz: 880, ms: 120 }],
  done: [{ hz: 660, ms: 90 }, { hz: 880, ms: 120 }],
  question: [{ hz: 523, ms: 70 }, { hz: 659, ms: 70 }, { hz: 784, ms: 110 }],
  permission: [{ hz: 880, ms: 80, gapMs: 50 }, { hz: 880, ms: 100 }],
  error: [{ hz: 440, ms: 110, gapMs: 30 }, { hz: 330, ms: 150 }],
  subagent_done: [{ hz: 784, ms: 70 }, { hz: 988, ms: 100 }],
};

function synthesizeAttentionWav(name: AttentionSoundName): Buffer {
  const sampleRate = 16000;
  const notes = BUILTIN_SOUND_NOTES[name] ?? BUILTIN_SOUND_NOTES.default;
  const totalSamples = notes.reduce((sum, n) => sum + Math.round((n.ms + (n.gapMs ?? 0)) * sampleRate / 1000), 0);
  const dataSize = totalSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataSize, 40);
  let offset = 44;
  for (const note of notes) {
    const count = Math.round(note.ms * sampleRate / 1000);
    const fade = Math.max(1, Math.round(0.008 * sampleRate));
    for (let i = 0; i < Math.round((note.ms + (note.gapMs ?? 0)) * sampleRate / 1000); i++) {
      let sample = 0;
      if (i < count) {
        const env = Math.min(1, i / fade, (count - i) / fade);
        sample = Math.round(Math.sin((2 * Math.PI * note.hz * i) / sampleRate) * 0.32 * 32767 * env);
      }
      buf.writeInt16LE(sample, offset);
      offset += 2;
    }
  }
  return buf;
}

/** 内置音效缓存目录（OMNI_ATTENTION_SOUND_DIR 可覆盖；测试可指向临时目录） */
export function attentionSoundDir(): string {
  const custom = process.env.OMNI_ATTENTION_SOUND_DIR;
  if (custom && custom.trim()) return custom.trim();
  return path.join(os.tmpdir(), `omni-attention-sounds-${typeof process.getuid === 'function' ? process.getuid() : 'user'}`);
}

/** 确保内置音效 WAV 落盘；返回文件路径（失败返回 null，调用方回退 BEL） */
export function ensureBuiltinAttentionSound(name: AttentionSoundName): string | null {
  try {
    const dir = attentionSoundDir();
    const file = path.join(dir, `${name}.wav`);
    if (existsSync(file)) return file;
    mkdirSync(dir, { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, synthesizeAttentionWav(name));
    renameSync(tmp, file);
    return file;
  } catch {
    return null;
  }
}

/** 通过系统播放器播放自定义音效文件（后台分离，失败忽略；macOS afplay / Linux paplay / Windows SoundPlayer） */
export function playSoundFile(file: string, volume: number): boolean {
  try {
    let cmd: string;
    let args: string[];
    if (process.platform === 'darwin') {
      cmd = 'afplay';
      args = ['-v', String(volume), file];
    } else if (process.platform === 'win32') {
      cmd = 'powershell';
      const quoted = file.replace(/'/g, "''");
      args = ['-NoProfile', '-NonInteractive', '-Command', `(New-Object Media.SoundPlayer '${quoted}').PlaySync()`];
    } else {
      cmd = 'paplay';
      args = [`--volume=${Math.round(volume * 65536)}`, file];
    }
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

function focusSkip(when: AttentionWhen, focused: boolean): 'focused' | false {
  if (when === 'always') return false;
  if (when === 'focused') return focused ? false : 'focused';
  return focused ? 'focused' : false;
}

/** 创建终端 attention 控制器（TUI 注入 focus 状态；缺省视为 focused） */
export function createTerminalAttention(opts: {
  config?: Pick<OmniConfig, 'attention'> | null;
  isFocused?: () => boolean;
  env?: NodeJS.ProcessEnv;
  write?: (text: string) => void;
  /** 测试/宿主注入的音效播放器；缺省：有文件走系统播放器，无文件写 BEL */
  playSound?: (playback: AttentionSoundPlayback) => boolean;
}): { notify(event: TerminalAttentionEvent): TerminalAttentionResult } {
  const cfg: TerminalAttentionConfig = opts.config?.attention ?? {};
  const env = opts.env ?? process.env;
  const write = opts.write ?? ((text: string) => {
    try {
      process.stdout.write(text);
    } catch {
      /* stdout 关闭时忽略 */
    }
  });
  const play = opts.playSound ?? ((info: AttentionSoundPlayback) => {
    if (info.file && existsSync(info.file) && playSoundFile(info.file, info.volume)) return true;
    try {
      write('\x07'); // 无可用音效文件/播放器时回退终端 BEL
      return true;
    } catch {
      return false;
    }
  });
  return {
    notify(event: TerminalAttentionEvent): TerminalAttentionResult {
      if (cfg.notifications !== true && cfg.sound !== true) {
        return { ok: false, notification: false, sound: false, sent: false, skipped: 'disabled' };
      }
      const focused = opts.isFocused?.() ?? true;
      const notificationEnabled = cfg.notifications === true && event.notification !== false;
      const notificationWhen = cfg.condition === 'always' ? 'always' : 'unfocused';
      const notificationSkip = focusSkip(notificationWhen, focused);
      const shouldNotify = notificationEnabled && !notificationSkip;
      const emptyMessage = !String(event.message ?? '').trim();
      let method: TerminalNotificationMethod | undefined;
      let notification = false;
      if (shouldNotify && !emptyMessage) {
        method = resolveTerminalNotificationMethod(cfg.method, env);
        const seq = formatTerminalNotification(event.message, { method, title: event.title, env });
        if (seq) {
          write(seq);
          notification = true;
        }
      }
      const requestedSound = typeof event.sound === 'object' ? event.sound : undefined;
      const soundOff = event.sound === false;
      const volume = cfg.sound === true && !soundOff ? clampAttentionVolume(cfg.volume) : undefined;
      const soundWhen: AttentionWhen = requestedSound?.when ?? 'always';
      const soundSkip = volume === undefined ? 'disabled' : focusSkip(soundWhen, focused);
      let sound = false;
      let soundName: AttentionSoundName | undefined;
      if (volume !== undefined && !soundSkip) {
        soundName = requestedSound?.name ?? attentionSoundNameForKind(event.kind);
        const configured = cfg.sounds?.[soundName];
        let file = configured;
        if (!file || !existsSync(file)) {
          // 与 OpenCode soundCandidates 对齐：配置音效不可用时回退内置资源包（纯代码合成 WAV）
          file = ensureBuiltinAttentionSound(soundName) ?? file;
        }
        try {
          sound = !!play({ name: soundName, ...(file ? { file } : {}), volume });
        } catch {
          sound = false;
        }
      }
      const ok = notification || sound;
      if (!ok) {
        if (emptyMessage && notificationEnabled && !notificationSkip) {
          return { ok: false, notification: false, sound: false, sent: false, skipped: 'empty' };
        }
        if ((notificationEnabled && notificationSkip) || (volume !== undefined && soundSkip)) {
          return { ok: false, notification: false, sound: false, sent: false, skipped: 'focused' };
        }
        return { ok: false, notification: false, sound: false, sent: false, skipped: 'disabled' };
      }
      return {
        ok: true,
        notification,
        sound,
        sent: ok,
        ...(notification && method ? { method } : {}),
        ...(sound && soundName ? { soundName } : {}),
      };
    },
  };
}


/* ---------------- 终端焦点上报（DECSET 1004）与跨端 attention 派发 ---------------- */

export const FOCUS_REPORT_ENABLE = '\x1b[?1004h';
export const FOCUS_REPORT_DISABLE = '\x1b[?1004l';

export interface FocusKeyLike {
  sequence?: string;
  name?: string;
  ctrl?: boolean;
  meta?: boolean;
  shift?: boolean;
  super?: boolean;
  miniHandled?: boolean;
  miniBuffered?: boolean;
}

/** 识别终端焦点上报序列：ESC[I = focus in，ESC[O = focus out */
export function focusKeyDirection(sequence: unknown): 'in' | 'out' | null {
  if (sequence === '\x1b[I') return 'in';
  if (sequence === '\x1b[O') return 'out';
  return null;
}

/**
 * 为 readline/mini/console 安装终端焦点上报（Codex/OpenCode terminal focus 对等）：
 * 开启 DECSET 1004，监听 keypress 的 ESC[I / ESC[O 并吞掉该键避免泄漏进输入框；
 * 返回卸载函数（关闭 1004 并移除监听）。非 TTY 返回 no-op。
 */
export function installTerminalFocusReporter(opts: {
  input: {
    isTTY?: boolean;
    on(event: 'keypress', listener: (ch: unknown, key?: FocusKeyLike) => void): unknown;
    off(event: 'keypress', listener: (ch: unknown, key?: FocusKeyLike) => void): unknown;
  };
  output: { isTTY?: boolean; write(text: string): unknown };
  onChange?: (focused: boolean) => void;
}): () => void {
  if (!opts.input.isTTY || !opts.output.isTTY) return () => {};
  let active = true;
  const onKey = (_ch: unknown, key?: FocusKeyLike): void => {
    const dir = focusKeyDirection(key?.sequence);
    if (!dir) return;
    opts.onChange?.(dir === 'in');
    if (key) {
      Object.assign(key, {
        name: undefined, ctrl: false, meta: false, shift: false, super: false,
        miniHandled: true, miniBuffered: true,
      });
    }
  };
  opts.input.on('keypress', onKey);
  try { opts.output.write(FOCUS_REPORT_ENABLE); } catch { /* TTY 已关闭 */ }
  return () => {
    if (!active) return;
    active = false;
    try { opts.input.off('keypress', onKey); } catch { /* ignore */ }
    try { opts.output.write(FOCUS_REPORT_DISABLE); } catch { /* ignore */ }
  };
}

export interface AttentionSink {
  onAttention?: (event: TerminalAttentionEvent) => void;
}

/** 向 Output 实例的 attention 钩子派发事件（未安装静默；异常不影响渲染） */
export function emitAttention(out: unknown, event: TerminalAttentionEvent): void {
  try {
    (out as AttentionSink | null)?.onAttention?.(event);
  } catch {
    /* attention 失败不影响主流程 */
  }
}
