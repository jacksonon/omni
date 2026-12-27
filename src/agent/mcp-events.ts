/**
 * MCP Events（SEP-3415）→ Automations event trigger 桥接（轮询 + events/stream 推送 + 游标持久化）。
 *
 * 上游 OpenCode `Mcp.events().list()` 分页发现事件类型 + `events/stream`（push，失败/仅 poll 时回落
 * `events/poll` 游标拉取，POLL_INTERVAL_FLOOR_MS=3000）；持久化最新 cursor 以在重启后续拉。
 * Omni：
 * - 事件类型缓存 + `inputSchema`/`payloadSchema` 校验 + `x-mcp-header` 在 McpClient 内处理；
 * - 每个 (server,event,args) 维护游标，落盘 `<automationsFile>.mcp-events.json`（原子 rename）；
 * - push delivery 用 `events/stream` 长连接并在结束后按游标重连；否则 `events/poll` 轮询；
 * - 每条事件以 `eventId` 幂等交给 `emitAutomationEvent`（code/prompt/shell 复用既有执行器）；
 * - push 通用 MCP 通知（notifications/events/event）由 `handleMcpAutomationNotification` 直接桥接。
 */
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { automationsFile, emitAutomationEvent, listAutomations, type AutomationExecutor, type AutomationRecord } from './automations.js';
import { validateMcpSchema, type McpEventMessage, type McpEventType, type McpServerHandle } from '../tools/mcp.js';

export interface McpEventPollerOptions {
  intervalMs?: number;
  directory?: string;
  /** 测试/自定义 automations 文件（缺省 XDG/omni/automations.json） */
  file?: string;
  /** 游标持久化文件（缺省 `${file 或 automationsFile()}.mcp-events.json`） */
  cursorsFile?: string;
  /** 重连/续拉的最大重放窗口（毫秒，缺省 1h=3600000，对齐 OpenCode REPLAY_LIMIT_MS） */
  replayLimitMs?: number;
  /** 流激活/截断提示（对齐 OpenCode active{ cursor, truncated } / heartbeat 检查点：服务端可能跳过事件） */
  onActive?: (info: { server: string; event: string; cursor: string | null; truncated: boolean; initial: boolean; source?: 'poll' | 'push' }) => void;
  /** poll 每批结束的 heartbeat 检查点（对齐 OpenCode poll 消息流：payload 过滤掉事件后仍落盘 result.cursor 检查点） */
  onHeartbeat?: (info: { server: string; event: string; cursor: string | null; events: number; truncated: boolean; batch: number; initial: boolean }) => void;
  /** 时钟注入（测试 nextPollMs 调度；缺省 Date.now） */
  now?: () => number;
  /** 轮询间隔下限（缺省 3000ms，对齐 OpenCode POLL_INTERVAL_FLOOR_MS） */
  pollIntervalFloorMs?: number;
  onRun?: (ran: AutomationRecord[]) => void;
}

export interface McpEventPoller {
  pollOnce(): Promise<AutomationRecord[]>;
  start(): () => void;
  stop(): void;
}

interface PushStreamHandle {
  abort(): void;
}

function cursorKeyOf(server: string, event: string, args?: Record<string, unknown>): string {
  return JSON.stringify([server, event, args ?? null]);
}

function readCursorFile(file: string): Map<string, string | null> {
  const map = new Map<string, string | null>();
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { cursors?: Record<string, unknown> };
    if (parsed && typeof parsed === 'object' && parsed.cursors && typeof parsed.cursors === 'object') {
      for (const [k, v] of Object.entries(parsed.cursors)) {
        if (typeof v === 'string' || v === null) map.set(k, v);
      }
    }
  } catch {
    /* 文件不存在/损坏：从无游标开始 */
  }
  return map;
}

function writeCursorFile(file: string, cursors: Map<string, string | null>): void {
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    const payload = JSON.stringify({
      version: 1,
      updatedAt: Date.now(),
      cursors: Object.fromEntries(cursors),
    }, null, 2) + '\n';
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, file);
  } catch {
    /* 游标落盘失败不阻塞运行（下次重连从旧游标继续） */
  }
}

const cursorLockWait = new Int32Array(new SharedArrayBuffer(4));

/** 游标文件跨进程锁（openSync wx + PID/10s stale 清理；5ms 自旋最多 500ms） */
function acquireCursorLock(cursorFile: string): (() => void) | null {
  const lock = `${cursorFile}.lock`;
  try { mkdirSync(path.dirname(lock), { recursive: true }); } catch { return null; }
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      const fd = openSync(lock, 'wx', 0o600);
      try { writeFileSync(fd, String(process.pid)); } finally { closeSync(fd); }
      return () => { try { unlinkSync(lock); } catch { /* ignore */ } };
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') return null;
      try {
        const st = statSync(lock);
        if (Date.now() - st.mtimeMs > 10_000) {
          try { unlinkSync(lock); } catch { /* ignore */ }
          continue;
        }
      } catch { continue; }
      Atomics.wait(cursorLockWait, 0, 0, 5);
    }
  }
  return null;
}

/** 加锁读-合并-写游标文件（多工作区 worker/daemon 共写不互相覆盖） */
function updateCursorFile(file: string, memory: Map<string, string | null>, key?: string, cursor?: string | null): void {
  const release = acquireCursorLock(file);
  if (!release) return;
  try {
    const disk = readCursorFile(file);
    for (const [k, v] of memory) if (!disk.has(k)) disk.set(k, v);
    if (key !== undefined && cursor !== undefined) disk.set(key, cursor);
    writeCursorFile(file, disk);
    memory.clear();
    for (const [k, v] of disk) memory.set(k, v);
  } finally {
    release();
  }
}

export function createMcpEventPoller(
  getHandles: () => McpServerHandle[],
  executor: AutomationExecutor,
  opts: McpEventPollerOptions = {}
): McpEventPoller {
  const automationsFileForPoll = opts.file ?? automationsFile();
  const cursorFile = opts.cursorsFile ?? `${automationsFileForPoll}.mcp-events.json`;
  const cursors = readCursorFile(cursorFile);
  const typeCache = new WeakMap<McpServerHandle, { promise: Promise<McpEventType[]>; at: number; version: number }>();
  const eventChain: { promise: Promise<void> } = { promise: Promise.resolve() };
  const pushStreams = new Map<string, PushStreamHandle>();
  const pushTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const nextPollAt = new Map<string, number>();
  const seenPushEvents = new Map<string, string[]>();
  const now = opts.now ?? Date.now;
  const pollFloor = Math.max(0, opts.pollIntervalFloorMs ?? 3000);
  const MAX_EVENT_CURSOR = 4096;
  const SEEN_EVENTS = 100;
  const validCursor = (cursor: string | null): boolean => cursor === null || cursor.length <= MAX_EVENT_CURSOR;
  let polling = false;
  let started = false;
  let stopped = false;
  let timer: ReturnType<typeof setInterval> | null = null;

  const setCursor = (key: string, cursor: string | null): void => {
    if (cursors.get(key) === cursor) return;
    cursors.set(key, cursor);
    updateCursorFile(cursorFile, cursors, key, cursor);
  };

  const eventTypesOf = (handle: McpServerHandle): Promise<McpEventType[]> => {
    if (!handle.events) return Promise.resolve([]);
    const version = handle.events.listVersion?.() ?? 0;
    const cached = typeCache.get(handle);
    // notifications/events/list_changed 版本变化 或 30s TTL 到期 → 重新 events/list
    if (cached && cached.version === version && now() - cached.at < 30_000) return cached.promise;
    const entry = { promise: handle.events.list().catch(() => [] as McpEventType[]), at: now(), version };
    typeCache.set(handle, entry);
    return entry.promise;
  };
  const replayWindow = opts.replayLimitMs ?? 60 * 60 * 1000;

  const listActiveEventRecords = (): AutomationRecord[] =>
    listAutomations(opts.directory ?? undefined, opts.file ? { file: opts.file } : {}).filter(
      (r) => r.status === 'active' && r.trigger.type === 'event'
    );

  const eventOptions = () => ({
    ...(opts.directory ? { directory: opts.directory } : {}),
    ...(opts.file ? { file: opts.file } : {}),
  });

  const queuePushEvent = (server: string, ev: McpEventMessage): void => {
    eventChain.promise = eventChain.promise.then(async () => {
      if (stopped) return;
      const ts = Date.parse(ev.timestamp);
      try {
        const fired = await emitAutomationEvent(
          {
            server,
            event: ev.name,
            args: ev.data,
            id: ev.eventId,
            ...(Number.isFinite(ts) ? { timestamp: ts } : {}),
          },
          executor,
          eventOptions()
        );
        if (fired.length > 0) opts.onRun?.(fired);
      } catch {
        /* 单事件失败不打断流 */
      }
    }).catch(() => {});
  };
  const queuePushError = (server: string, message: string): void => {
    if (process.env.OMNI_DEBUG) console.error(`[mcp-events] ${server}: ${message}`);
  };

  const syncPushStreams = async (records: AutomationRecord[]): Promise<void> => {
    const handles = getHandles();
    const desired = new Map<string, { handle: McpServerHandle; type: McpEventType; record: AutomationRecord }>();
    for (const rec of records) {
      if (rec.trigger.type !== 'event') continue;
      const trigger = rec.trigger;
      const handle = handles.find((h) => h.name === trigger.server && h.events);
      if (!handle?.events) continue;
      try {
        const types = await eventTypesOf(handle);
        const type = types.find((t) => t.name === trigger.event);
        if (!type || !type.delivery.includes('push')) continue;
        desired.set(cursorKeyOf(handle.name, trigger.event, trigger.args), { handle, type, record: rec });
      } catch {
        /* 忽略单个 server 列表失败 */
      }
    }
    for (const [key, stream] of pushStreams) {
      if (!desired.has(key)) {
        stream.abort();
        pushStreams.delete(key);
      }
    }
    for (const [key, timerId] of pushTimers) {
      if (!desired.has(key)) {
        clearTimeout(timerId);
        pushTimers.delete(key);
      }
    }
    for (const [key, want] of desired) {
      if (pushStreams.has(key) || pushTimers.has(key)) continue;
      let aborted = false;
      let current: { abort(): void; done: Promise<'ended' | 'aborted' | 'error'> } | null = null;
      pushStreams.set(key, { abort: () => { aborted = true; current?.abort(); } });
      void (async () => {
        let backoffMs = 1000;
        let cursorRejected = false;
        while (!stopped && !aborted) {
          let activated = false;
          let currentCursor = cursors.get(key) ?? null;
          const rejectCursor = (): void => {
            cursorRejected = true;
            aborted = true;
            current?.abort();
          };
          try {
            const savedCursor = validCursor(currentCursor) ? currentCursor : null;
            current = want.handle.events!.stream(
              {
                name: want.type.name,
                args: want.record.trigger.type === 'event' ? want.record.trigger.args : undefined,
                cursor: savedCursor,
                ...(typeof savedCursor === 'string' ? { maxAgeMs: replayWindow } : {}),
              },
              {
                onEvent: (ev) => {
                  if (aborted || stopped) return;
                  if (ev.name !== want.type.name) return;
                  if (!validateMcpSchema(want.type.payloadSchema ?? {}, ev.data)) return;
                  if (typeof ev.cursor === 'string' && ev.cursor.length > MAX_EVENT_CURSOR) {
                    queuePushError(want.handle.name, `MCP 服务端返回超大事件游标（>${MAX_EVENT_CURSOR}）`);
                    rejectCursor();
                    return;
                  }
                  // 上游 followEvents：按 eventId 去重最近 100 条（重放旧游标可能重复投递）
                  const seen = seenPushEvents.get(key) ?? [];
                  if (seen.includes(ev.eventId)) {
                    if (typeof ev.cursor === 'string' && ev.cursor !== cursors.get(key)) setCursor(key, ev.cursor);
                    return;
                  }
                  seen.push(ev.eventId);
                  if (seen.length > SEEN_EVENTS) seen.splice(0, seen.length - SEEN_EVENTS);
                  seenPushEvents.set(key, seen);
                  queuePushEvent(want.handle.name, ev);
                },
                onCursor: (cursor) => {
                  if (cursor !== null) {
                    if (!validCursor(cursor)) {
                      queuePushError(want.handle.name, `MCP 服务端返回超大事件游标（>${MAX_EVENT_CURSOR}）`);
                      rejectCursor();
                      return;
                    }
                    currentCursor = cursor;
                    setCursor(key, cursor);
                  }
                },
                onActive: (info) => {
                  activated = true;
                  backoffMs = 1000;
                  if (info.cursor !== null) {
                    if (!validCursor(info.cursor)) {
                      queuePushError(want.handle.name, `MCP 服务端返回超大事件游标（>${MAX_EVENT_CURSOR}）`);
                      rejectCursor();
                      return;
                    }
                    currentCursor = info.cursor;
                    setCursor(key, info.cursor);
                  }
                  opts.onActive?.({
                    server: want.handle.name,
                    event: want.type.name,
                    cursor: info.cursor,
                    truncated: info.truncated,
                    initial: true,
                    source: 'push',
                  });
                },
                onError: (message) => {
                  if (process.env.OMNI_DEBUG) console.error(`[mcp-events] ${want.handle.name}/${want.type.name}: ${message}`);
                },
              }
            );
            const outcome = await current.done;
            if (outcome === 'aborted' || stopped || aborted) break;
          } catch {
            /* 流失败：按退避重连 */
          }
          if (stopped || aborted || cursorRejected) break;
          // 仅当自动化仍 active 时按已保存游标重连（避免完成后空转）
          const stillActive = listActiveEventRecords().some((r) =>
            r.trigger.type === 'event' && cursorKeyOf(r.trigger.server, r.trigger.event, r.trigger.args) === key
          );
          if (!stillActive) break;
          // 上游 reopen：已确认 active 后从 1s 重新指数退避，未确认则继续翻倍，上限 30s（±20% 抖动）
          const delay = Math.min(30_000, Math.round(backoffMs * (0.8 + Math.random() * 0.4)));
          if (!activated) backoffMs = Math.min(30_000, backoffMs * 2);
          await new Promise<void>((resolve) => {
            const t = setTimeout(() => { pushTimers.delete(key); resolve(); }, delay);
            pushTimers.set(key, t);
            t.unref?.();
          });
        }
        pushStreams.delete(key);
      })();
    }
  };

  async function pollOnce(): Promise<AutomationRecord[]> {
    if (polling) return [];
    polling = true;
    const ranAll: AutomationRecord[] = [];
    try {
      const records = listActiveEventRecords();
      if (started && !stopped) await syncPushStreams(records);
      if (records.length === 0) return [];
      const handles = getHandles();
      for (const rec of records) {
        if (rec.trigger.type !== 'event') continue;
        const trigger = rec.trigger;
        const handle = handles.find((h) => h.name === trigger.server && h.events);
        if (!handle?.events) continue;
        const key = cursorKeyOf(handle.name, trigger.event, trigger.args);
        try {
          const types = await eventTypesOf(handle);
          const type = types.find((t) => t.name === trigger.event);
          // push-only 由 events/stream 处理；push+poll 在长轮询启动后优先 push，未启动（--once）时回退 poll
          if (!type || !type.delivery.includes('poll')) continue;
          if (started && type.delivery.includes('push')) continue;
          const dueAt = nextPollAt.get(key);
          if (dueAt !== undefined && now() < dueAt) continue;
          let cursor = cursors.get(key) ?? null;
          if (!validCursor(cursor)) cursor = null;
          let firstWithCursor = typeof cursor === 'string';
          let lastNextPollMs = pollFloor;
          // 上游 poll 语义：hasMore 且游标推进 → 立即续拉下一批（truncated 批次边界按 cursor 续接），最多 20 批
          for (let batch = 0; batch < 20; batch++) {
            const batchStartCursor = cursor;
            const res = await handle.events.poll({
              name: trigger.event,
              args: trigger.args,
              cursor,
              ...(firstWithCursor ? { maxAgeMs: replayWindow } : {}),
            });
            firstWithCursor = false;
            const nextCursor = res.cursor ?? cursor;
            if (!validCursor(nextCursor)) throw new Error(`MCP 服务端返回超大事件游标（>${MAX_EVENT_CURSOR}）`);
            lastNextPollMs = res.nextPollMs;
            const progressed = res.events.length > 0 || nextCursor !== cursor;
            // 上游 active 语义：initial（每次轮询流首帧）或 truncated → 提示可能跳过事件；
            // 批次游标安全点仅在已交付批次全部事件后（events 非空时 active.cursor 仍为输入 cursor）
            if (batch === 0 || res.truncated) {
              opts.onActive?.({
                server: handle.name,
                event: trigger.event,
                cursor: res.events.length === 0 ? nextCursor : batchStartCursor,
                truncated: res.truncated,
                initial: batch === 0,
                source: 'poll',
              });
            }
            // 逐事件游标检查点：非末事件沿用旧 cursor，末事件使用新 cursor；事件处理完后再落盘（防崩溃丢事件），
            // 批次结束再以 result.cursor 做 heartbeat 检查点（payload 过滤掉末事件也不丢游标）
            for (let evIdx = 0; evIdx < res.events.length; evIdx++) {
              const ev = res.events[evIdx]!;
              if (ev.name === trigger.event && validateMcpSchema(type.payloadSchema ?? {}, ev.data)) {
                const ts = Date.parse(ev.timestamp);
                const fired = await emitAutomationEvent(
                  {
                    server: handle.name,
                    event: ev.name,
                    args: ev.data,
                    id: ev.eventId,
                    ...(Number.isFinite(ts) ? { timestamp: ts } : {}),
                  },
                  executor,
                  eventOptions()
                );
                ranAll.push(...fired);
              }
              const eventCursor = evIdx === res.events.length - 1 ? nextCursor : batchStartCursor;
              if (eventCursor !== null && cursors.get(key) !== eventCursor) setCursor(key, eventCursor);
            }
            if (res.events.length === 0 && nextCursor !== cursor) setCursor(key, nextCursor);
            cursor = nextCursor;
            opts.onHeartbeat?.({
              server: handle.name,
              event: trigger.event,
              cursor: nextCursor,
              events: res.events.length,
              truncated: res.truncated,
              batch,
              initial: batch === 0,
            });
            if (!res.hasMore || !progressed) break;
          }
          // 上游 sleep(Math.max(POLL_INTERVAL_FLOOR_MS, nextPollMs))：批次结束后记录下次到期时刻
          nextPollAt.set(key, now() + Math.max(pollFloor, lastNextPollMs));
        } catch {
          // 单 server/事件失败不影响其它自动化与下一轮轮询；按间隔下限退避
          nextPollAt.set(key, now() + pollFloor);
        }
      }
      if (ranAll.length > 0) opts.onRun?.(ranAll);
      return ranAll;
    } finally {
      polling = false;
    }
  }

  return {
    pollOnce,
    start(): () => void {
      if (!timer) {
        stopped = false;
        started = true;
        timer = setInterval(() => { void pollOnce().catch(() => {}); }, Math.max(3000, opts.intervalMs ?? 3000));
        timer.unref?.();
        void pollOnce().catch(() => {});
      }
      return () => {
        stopped = true;
        if (timer) { clearInterval(timer); timer = null; }
        for (const stream of pushStreams.values()) { try { stream.abort(); } catch { /* ignore */ } }
        pushStreams.clear();
        for (const t of pushTimers.values()) clearTimeout(t);
        pushTimers.clear();
        updateCursorFile(cursorFile, cursors);
      };
    },
    stop(): void {
      stopped = true;
      if (timer) { clearInterval(timer); timer = null; }
      for (const stream of pushStreams.values()) { try { stream.abort(); } catch { /* ignore */ } }
      pushStreams.clear();
      for (const t of pushTimers.values()) clearTimeout(t);
      pushTimers.clear();
      updateCursorFile(cursorFile, cursors);
    },
  };
}
