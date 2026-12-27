/**
 * 历史会话 ZIP 导出/导入（DeepSeek chat-demo `services/chat/history/*` 对等，格式版本 3）。
 *
 * 归档结构（与上游一致）：
 *   manifest.json                                       {"export_format_version":3}（首个条目）
 *   chat_sessions/{session_id}.json                     会话 JSON（消息树：id/parent_id/role/fragments）
 *   chat_session_index.json                             会话索引
 *
 * 兼容性：
 * - 写入 STORE（不压缩），读取支持 STORE 与 DEFLATE（node:zlib inflateRawSync）；
 * - 导出为严格交替 USER/ASSISTANT 的线性树（当前分支 = 最后一条），可被 DeepSeek chat-demo 导入；
 *   额外携带 `omni_*` 扩展字段（上游读取时只保留已定义字段，忽略未知字段），供 Omni 回导完整保真；
 * - 导入同时支持 Omni 导出与 DeepSeek 真实导出：有 `omni_messages` 用原始消息，否则按
 *   `current_message_id` 回溯父链还原当前分支并把 REQUEST/RESPONSE/THINK/FILE 片段转成 Omni 消息。
 */
import { inflateRawSync } from 'node:zlib';
import { randomUUID } from 'node:crypto';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import { isPersistable, newSessionId, type SessionMeta } from '../agent/session.js';

export const ARCHIVE_FORMAT_VERSION = 3;
const MAX_ENTRY_BYTES = 64 * 1024 * 1024;

export class ArchiveError extends Error {}

/* ------------------------------------------------------------------ CRC32 */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/* ------------------------------------------------------------------ ZIP */

function dosDateTime(d: Date): { time: number; date: number } {
  const year = Math.max(1980, d.getFullYear());
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

/** 写单卷 ZIP32（STORE），条目按给定顺序写入；UTF-8 文件名带 EFS 标志位。 */
export function writeZip(entries: Array<{ name: string; data: Buffer }>, now = new Date()): Buffer {
  const { time, date } = dosDateTime(now);
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name.normalize('NFC'), 'utf8');
    const data = entry.data;
    if (data.length > 0xfffffffe || offset > 0xfffffffe) throw new ArchiveError('归档过大（仅支持 ZIP32）');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // EFS: UTF-8
    local.writeUInt16LE(0, 8); // STORE
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30); // extra
    central.writeUInt16LE(0, 32); // comment
    central.writeUInt16LE(0, 34); // disk
    central.writeUInt16LE(0, 36); // internal attr
    central.writeUInt32LE(0, 38); // external attr
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + data.length;
  }
  const centralSize = centrals.reduce((n, b) => n + b.length, 0);
  if (entries.length > 0xffff || centralSize > 0xfffffffe) throw new ArchiveError('文件条目过多（仅支持 ZIP32）');
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, ...centrals, eocd]);
}

/** 读单卷 ZIP32（STORE/DEFLATE）；校验路径、CRC32、大小，拒绝加密/分卷/ZIP64。 */
export function readZip(buf: Buffer): Map<string, Buffer> {
  if (buf.length < 22) throw new ArchiveError('不是有效的 ZIP 文件');
  let eocd = -1;
  const min = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new ArchiveError('不是有效的 ZIP 文件（缺少目录结束记录）');
  const disk = buf.readUInt16LE(eocd + 4);
  const cdDisk = buf.readUInt16LE(eocd + 6);
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (disk !== 0 || cdDisk !== 0) throw new ArchiveError('不支持分卷 ZIP');
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) throw new ArchiveError('不支持 ZIP64');
  if (cdOffset + cdSize > buf.length) throw new ArchiveError('ZIP 中央目录损坏');
  const out = new Map<string, Buffer>();
  let off = cdOffset;
  let total = 0;
  for (let i = 0; i < count; i++) {
    if (off + 46 > buf.length || buf.readUInt32LE(off) !== 0x02014b50) throw new ArchiveError('ZIP 中央目录损坏');
    const flags = buf.readUInt16LE(off + 8);
    const method = buf.readUInt16LE(off + 10);
    const crc = buf.readUInt32LE(off + 16);
    const csize = buf.readUInt32LE(off + 20);
    const usize = buf.readUInt32LE(off + 24);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOffset = buf.readUInt32LE(off + 42);
    if (flags & 0x1) throw new ArchiveError('不支持加密 ZIP');
    if (method !== 0 && method !== 8) throw new ArchiveError(`不支持的 ZIP 压缩方式：${method}`);
    if (off + 46 + nameLen > buf.length) throw new ArchiveError('ZIP 中央目录损坏');
    const rawName = buf.subarray(off + 46, off + 46 + nameLen).toString('utf8').normalize('NFC');
    if (!rawName || rawName.startsWith('/') || rawName.split('/').includes('..') || rawName.includes('\0')) {
      throw new ArchiveError(`ZIP 条目名非法：${rawName}`);
    }
    off += 46 + nameLen + extraLen + commentLen;
    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new ArchiveError('ZIP 本地文件头损坏');
    }
    const lName = buf.readUInt16LE(localOffset + 26);
    const lExtra = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lName + lExtra;
    if (dataStart + csize > buf.length) throw new ArchiveError('ZIP 条目数据截断');
    if (usize > MAX_ENTRY_BYTES || csize > MAX_ENTRY_BYTES) throw new ArchiveError('ZIP 条目过大');
    total += usize;
    if (total > MAX_ENTRY_BYTES * 2) throw new ArchiveError('ZIP 总解压大小超限');
    const comp = buf.subarray(dataStart, dataStart + csize);
    let data: Buffer;
    if (method === 0) {
      data = Buffer.from(comp);
    } else {
      try {
        data = inflateRawSync(comp);
      } catch {
        throw new ArchiveError(`ZIP 条目解压失败：${rawName}`);
      }
    }
    if (data.length !== usize) throw new ArchiveError(`ZIP 条目大小不匹配：${rawName}`);
    if (crc32(data) !== crc) throw new ArchiveError(`ZIP 条目 CRC 校验失败：${rawName}`);
    out.set(rawName, data);
  }
  return out;
}

/* ------------------------------------------------------- 会话转换 */

type AnyMessage = ChatCompletionMessageParam & Record<string, unknown>;

interface ArchiveMessage {
  id: number;
  parent_id: number | null;
  role: 'USER' | 'ASSISTANT';
  status: string;
  thinking_enabled: boolean;
  search_enabled: boolean;
  accumulated_token_usage: number;
  inserted_at: string;
  fragments: Array<Record<string, unknown>>;
}

function iso(ms: number | undefined, fallback: number): string {
  const t = typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? ms : fallback;
  return new Date(t).toISOString();
}

function contentToText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const part of content) {
    if (part && typeof part === 'object' && (part as { type?: string }).type === 'text') {
      const t = (part as { text?: unknown }).text;
      if (typeof t === 'string') parts.push(t);
    }
  }
  return parts.join('\n');
}

/** 从用户消息 content 数组提取内嵌图片（data URL）→ FILE 原件（DeepSeek chat-demo 图片导出对等） */
function extractMessageImages(content: unknown): { name: string; data: Buffer }[] {
  if (!Array.isArray(content)) return [];
  const out: { name: string; data: Buffer }[] = [];
  for (const part of content) {
    if (!part || typeof part !== 'object' || (part as { type?: string }).type !== 'image_url') continue;
    const url = (part as { image_url?: { url?: unknown } }).image_url?.url;
    if (typeof url !== 'string') continue;
    const m = /^data:image\/([a-zA-Z0-9.+-]+);base64,([\s\S]+)$/.exec(url);
    if (!m) continue;
    const subtype = m[1]!.toLowerCase();
    const ext = subtype === 'jpeg' ? 'jpg' : subtype === 'svg+xml' ? 'svg' : subtype.replace(/[^a-z0-9]/g, '') || 'png';
    try {
      out.push({ name: `image-${out.length + 1}.${ext}`, data: Buffer.from(m[2]!, 'base64') });
    } catch { /* 非法 base64 跳过 */ }
  }
  return out;
}

function mimeFromBytes(buf: Buffer, fileName: string): string {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 4 && buf.toString('ascii', 0, 4) === 'GIF8') return 'image/gif';
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  const ext = /\.([a-zA-Z0-9]+)$/.exec(fileName)?.[1]?.toLowerCase();
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
  if (ext === 'webp') return 'image/webp';
  if (ext === 'gif') return 'image/gif';
  if (ext === 'svg') return 'image/svg+xml';
  return 'image/png';
}

/** 从 DeepSeek 消息树还原当前分支（沿 current_message_id 回溯父链到根）。 */
function currentBranch(messages: ArchiveMessage[], currentId: number): ArchiveMessage[] {
  const byId = new Map<number, ArchiveMessage>();
  for (const m of messages) byId.set(m.id, m);
  const path: ArchiveMessage[] = [];
  const seen = new Set<number>();
  let cur = byId.get(currentId);
  while (cur) {
    if (seen.has(cur.id)) throw new ArchiveError('消息树存在环');
    seen.add(cur.id);
    path.push(cur);
    if (cur.parent_id === null) break;
    const parent = byId.get(cur.parent_id);
    if (!parent) throw new ArchiveError('消息树缺少父节点');
    cur = parent;
  }
  if (!cur) throw new ArchiveError('current_message_id 不存在');
  if (path[path.length - 1]?.role !== 'USER') throw new ArchiveError('消息树根节点必须是用户消息');
  path.reverse();
  return path;
}

function deepSeekMessagesToOmni(branch: ArchiveMessage[], files: Map<string, Buffer>): ChatCompletionMessageParam[] {
  const out: ChatCompletionMessageParam[] = [];
  for (const m of branch) {
    const fragments = Array.isArray(m.fragments) ? m.fragments : [];
    if (m.role === 'USER') {
      const texts: string[] = [];
      const images: Array<{ type: 'image_url'; image_url: { url: string } }> = [];
      for (const f of fragments) {
        if (f?.type === 'REQUEST' && typeof f.content === 'string') texts.push(f.content);
        else if (f?.type === 'FILE' && Array.isArray(f.files)) {
          for (const file of f.files as Array<Record<string, unknown>>) {
            const fileName = typeof file?.file_name === 'string' ? file.file_name : '附件';
            const exportPath = typeof file?.export_path === 'string' ? file.export_path : null;
            const bin = exportPath ? files.get(exportPath.normalize('NFC')) : undefined;
            if (bin && bin.length > 0) {
              const mime = mimeFromBytes(bin, fileName);
              images.push({ type: 'image_url', image_url: { url: `data:${mime};base64,${bin.toString('base64')}` } });
            } else {
              texts.push(`[附件：${fileName}]`);
            }
          }
        }
      }
      const contentText = texts.join('\n');
      const content: ChatCompletionMessageParam['content'] = images.length > 0
        ? [...images, ...(contentText ? [{ type: 'text' as const, text: contentText }] : [])]
        : contentText;
      const prev = out[out.length - 1];
      if (prev && prev.role === 'user') {
        if (typeof prev.content === 'string' && typeof content === 'string') prev.content = `${prev.content}\n\n${content}`;
      } else {
        out.push({ role: 'user', content });
      }
    } else {
      const thinking: string[] = [];
      const responses: string[] = [];
      for (const f of fragments) {
        if (f?.type === 'THINK' && typeof f.content === 'string') thinking.push(f.content);
        else if ((f?.type === 'RESPONSE' || f?.type === 'TEMPLATE_RESPONSE') && typeof f.content === 'string') responses.push(f.content);
      }
      const content = responses.join('\n\n');
      const reasoning = thinking.join('\n\n');
      if (!content && !reasoning) continue;
      const prev = out[out.length - 1];
      if (prev && prev.role === 'assistant') {
        const prevObj = prev as AnyMessage;
        const prevContent = contentToText(prev.content);
        prev.content = [prevContent, content].filter(Boolean).join('\n\n') || null;
        if (reasoning) prevObj.reasoning = [typeof prevObj.reasoning === 'string' ? prevObj.reasoning : '', reasoning].filter(Boolean).join('\n\n');
      } else {
        const msg: AnyMessage = { role: 'assistant', content: content || null };
        if (reasoning) msg.reasoning = reasoning;
        out.push(msg);
      }
    }
  }
  return out;
}

function readIsoTime(value: unknown, field: string): number {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(value)) {
    throw new ArchiveError(`归档字段 ${field} 不是合法 UTC 时间`);
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw new ArchiveError(`归档字段 ${field} 时间非法`);
  return ms;
}

function safeSessionId(raw: unknown, fallbackProject: string, used: Set<string>): string {
  let id = typeof raw === 'string' && raw && !/[/\\]/.test(raw) && raw !== '.' && raw !== '..' ? raw : '';
  if (!id || !/^[A-Za-z0-9._-]{1,120}$/.test(id) || used.has(id)) {
    id = newSessionId(fallbackProject);
    while (used.has(id)) id = newSessionId(fallbackProject);
  }
  used.add(id);
  return id;
}

export interface ExportSessionInput {
  meta: SessionMeta;
  messages: ChatCompletionMessageParam[];
  /** 会话分支树（`${session}.jsonl.branches.json` 内容；导出为 omni_branches 扩展字段） */
  branches?: unknown;
}

export interface ImportedSession {
  meta: SessionMeta;
  messages: ChatCompletionMessageParam[];
  /** 归档携带的 Omni 分支树（导入时恢复侧车；DeepSeek 归档无此字段） */
  branches?: unknown;
}

/** 组装 DeepSeek v3 历史归档 ZIP（含 Omni 回导保真扩展字段）。 */
export function exportHistoryArchive(sessions: ExportSessionInput[], now = new Date()): Buffer {
  const entries: Array<{ name: string; data: Buffer }> = [];
  const allFiles: Array<{ name: string; data: Buffer }> = [];
  const indexEntries: Array<Record<string, unknown>> = [];
  const createdAt = now.getTime();
  for (const { meta, messages, branches } of sessions) {
    const sessionFiles: Array<{ name: string; data: Buffer }> = [];
    const rawMessages = messages.filter(isPersistable);
    const tree: ArchiveMessage[] = [];
    let nextId = 0;
    let parentId: number | null = null;
    let i = 0;
    while (i < rawMessages.length) {
      const m = rawMessages[i]!;
      if (m.role !== 'user') { i++; continue; }
      const userText = contentToText(m.content);
      const userFragments: Array<Record<string, unknown>> = [{ type: 'REQUEST', content: userText }];
      // DeepSeek FILE 片段 + ZIP 图片原件（chat_sessions/{sid}_files/{file_id}_{file_name}）
      const embeddedImages = extractMessageImages(m.content);
      if (embeddedImages.length > 0) {
        const fileEntries: Array<Record<string, unknown>> = [];
        for (const img of embeddedImages) {
          const fileId = randomUUID();
          const exportPath = `chat_sessions/${meta.id}_files/${fileId}_${img.name}`;
          sessionFiles.push({ name: exportPath, data: img.data });
          fileEntries.push({
            id: fileId,
            file_name: img.name,
            file_size: img.data.length,
            token_usage: null,
            inserted_at: iso(meta.created, createdAt),
            export_path: exportPath,
            is_image: true,
            width: null,
            height: null,
          });
        }
        userFragments.push({ type: 'FILE', files: fileEntries });
      }
      const userId = ++nextId;
      tree.push({
        id: userId,
        parent_id: parentId,
        role: 'USER',
        status: 'FINISHED',
        thinking_enabled: false,
        search_enabled: false,
        accumulated_token_usage: 0,
        inserted_at: iso(meta.created, createdAt),
        fragments: userFragments,
      });
      parentId = userId;
      i++;
      const assistantMessages: AnyMessage[] = [];
      while (i < rawMessages.length && rawMessages[i]!.role !== 'user') {
        if (rawMessages[i]!.role === 'assistant') assistantMessages.push(rawMessages[i] as AnyMessage);
        i++;
      }
      if (assistantMessages.length === 0) continue;
      const thinkParts: string[] = [];
      const responseParts: string[] = [];
      for (const a of assistantMessages) {
        if (typeof a.reasoning === 'string' && a.reasoning) thinkParts.push(a.reasoning);
        const text = contentToText(a.content);
        if (text) responseParts.push(text);
      }
      const fragments: Array<Record<string, unknown>> = [];
      if (thinkParts.length) fragments.push({ type: 'THINK', content: thinkParts.join('\n\n'), elapsed_secs: null });
      if (responseParts.length) fragments.push({ type: 'RESPONSE', content: responseParts.join('\n\n') });
      const aid = ++nextId;
      tree.push({
        id: aid,
        parent_id: parentId,
        role: 'ASSISTANT',
        status: 'FINISHED',
        thinking_enabled: thinkParts.length > 0,
        search_enabled: false,
        accumulated_token_usage: 0,
        inserted_at: iso(meta.updated, createdAt),
        fragments,
      });
      parentId = aid;
    }
    if (tree.length === 0) continue;
    const sessionFile = {
      id: meta.id,
      title: meta.title || null,
      pinned: meta.pinned === true,
      current_message_id: nextId,
      inserted_at: iso(meta.created, createdAt),
      updated_at: iso(meta.updated, createdAt),
      messages: tree,
      // Omni 扩展（DeepSeek schema 只保留已知字段，忽略这些键）
      omni_project: meta.project,
      omni_model: meta.model,
      omni_pinned: meta.pinned === true,
      omni_archived: meta.archived === true,
      omni_messages: rawMessages,
      ...(branches !== undefined ? { omni_branches: branches } : {}),
    };
    entries.push({ name: `chat_sessions/${meta.id}.json`, data: Buffer.from(JSON.stringify(sessionFile, null, 2), 'utf8') });
    allFiles.push(...sessionFiles);
    indexEntries.push({
      id: meta.id,
      title: meta.title || null,
      pinned: meta.pinned === true,
      message_count: tree.length,
      inserted_at: iso(meta.created, createdAt),
      updated_at: iso(meta.updated, createdAt),
    });
  }
  entries.unshift({ name: 'manifest.json', data: Buffer.from(JSON.stringify({ export_format_version: ARCHIVE_FORMAT_VERSION }) + '\n', 'utf8') });
  entries.push({ name: 'chat_session_index.json', data: Buffer.from(JSON.stringify(indexEntries, null, 2), 'utf8') });
  // 图片原件位于全部会话 JSON 与索引之后（DeepSeek chat-demo 归档顺序）
  entries.push(...allFiles);
  return writeZip(entries, now);
}

/** 解析 DeepSeek v3 ZIP（或 Omni 导出），返回待写入的会话列表；不触碰磁盘与现有历史。 */
export function importHistoryArchive(
  zip: Buffer,
  ctx: { project: string; model: string; now?: number }
): ImportedSession[] {
  const files = readZip(zip);
  const manifestData = files.get('manifest.json');
  if (!manifestData) throw new ArchiveError('归档缺少 manifest.json');
  let manifest: Record<string, unknown>;
  try { manifest = JSON.parse(manifestData.toString('utf8')); } catch { throw new ArchiveError('manifest.json 解析失败'); }
  const version = manifest?.export_format_version;
  if (typeof version !== 'number') throw new ArchiveError('归档版本缺失');
  if (version > ARCHIVE_FORMAT_VERSION) throw new ArchiveError('归档版本过新，请升级 Omni 后再导入');
  if (version !== ARCHIVE_FORMAT_VERSION) throw new ArchiveError(`不支持的归档版本：${version}`);
  const indexData = files.get('chat_session_index.json');
  if (!indexData) throw new ArchiveError('归档缺少会话索引 chat_session_index.json');
  let indexRaw: unknown;
  try { indexRaw = JSON.parse(indexData.toString('utf8')); } catch { throw new ArchiveError('会话索引解析失败'); }
  if (!Array.isArray(indexRaw)) throw new ArchiveError('会话索引格式非法');
  const usedIds = new Set<string>();
  const imported: ImportedSession[] = [];
  const fallbackNow = ctx.now ?? Date.now();
  for (const item of indexRaw as Array<Record<string, unknown>>) {
    if (!item || typeof item !== 'object') throw new ArchiveError('会话索引条目非法');
    const archiveId = typeof item.id === 'string' ? item.id : '';
    if (!archiveId || !/^[A-Za-z0-9._-]{1,120}$/.test(archiveId)) throw new ArchiveError('会话索引 id 非法');
    const fileData = files.get(`chat_sessions/${archiveId}.json`);
    if (!fileData) throw new ArchiveError(`归档缺少会话文件：${archiveId}`);
    let raw: Record<string, unknown>;
    try { raw = JSON.parse(fileData.toString('utf8')); } catch { throw new ArchiveError(`会话文件解析失败：${archiveId}`); }
    if (!raw || typeof raw !== 'object') throw new ArchiveError(`会话文件非法：${archiveId}`);
    const insertedAt = readIsoTime(raw.inserted_at ?? item.inserted_at, 'inserted_at');
    const updatedAt = readIsoTime(raw.updated_at ?? item.updated_at, 'updated_at');
    let messages: ChatCompletionMessageParam[];
    const omniMessages = raw.omni_messages;
    if (Array.isArray(omniMessages)) {
      messages = omniMessages
        .filter((m): m is ChatCompletionMessageParam =>
          !!m && typeof m === 'object' && ['system', 'user', 'assistant', 'tool'].includes(String((m as { role?: unknown }).role)))
        .filter(isPersistable);
    } else {
      if (!Array.isArray(raw.messages)) throw new ArchiveError(`会话消息树非法：${archiveId}`);
      const treeMessages = raw.messages as ArchiveMessage[];
      const currentId = typeof raw.current_message_id === 'number' ? (raw.current_message_id as number) : NaN;
      if (!Number.isFinite(currentId)) throw new ArchiveError(`会话 current_message_id 非法：${archiveId}`);
      const branch = currentBranch(treeMessages, currentId);
      messages = deepSeekMessagesToOmni(branch, files);
    }
    const id = safeSessionId(archiveId, typeof raw.omni_project === 'string' ? raw.omni_project : ctx.project, usedIds);
    const title = typeof raw.title === 'string' && raw.title ? raw.title : (typeof item.title === 'string' && item.title ? item.title : undefined);
    const meta: SessionMeta = {
      id,
      project: typeof raw.omni_project === 'string' && raw.omni_project ? raw.omni_project : ctx.project,
      model: typeof raw.omni_model === 'string' && raw.omni_model ? raw.omni_model : ctx.model,
      created: insertedAt,
      updated: updatedAt,
      ...(title ? { title } : {}),
      ...((raw.omni_pinned === true || (raw.omni_pinned === undefined && raw.pinned === true) || item.pinned === true) ? { pinned: true } : {}),
      ...((raw.omni_archived === true) ? { archived: true } : {}),
    };
    const archivedBranches = raw.omni_branches && typeof raw.omni_branches === 'object' ? raw.omni_branches : undefined;
    imported.push({ meta, messages, ...(archivedBranches !== undefined ? { branches: archivedBranches } : {}) });
  }
  return imported;
}

/** 生成 Omni 会话 JSONL 文本（meta 首行 + 每条消息一行）。 */
export function sessionJsonl(meta: SessionMeta, messages: ChatCompletionMessageParam[]): string {
  const lines = [JSON.stringify({ t: 'meta', ...meta })];
  for (const m of messages.filter(isPersistable)) lines.push(JSON.stringify({ t: 'm', m }));
  return lines.join('\n') + '\n';
}
