/**
 * 从 web_search / web_fetch 工具结果提取结构化来源（DeepSeek chat-demo SearchPanel 对等）：
 * - web_search 结果格式为编号块（title / url / snippet 三行；npm/github/DDG 通用）
 * - web_fetch 结果格式为 `### <url>\n\n<text>`，生成单条来源（标题回退 URL/主机名）
 * 只收 http(s) 链接，最多 8 条，防前端渲染过大。
 */
import type { ToolSource } from './types.js';

const MAX_SOURCES = 8;

function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

export function parseWebSources(result: string, tool: 'web_search' | 'web_fetch'): ToolSource[] {
  const text = String(result ?? '');
  if (!text.trim()) return [];
  if (tool === 'web_fetch') {
    const m = /^###\s+(https?:\/\/\S+)/m.exec(text);
    if (!m) return [];
    const url = m[1]!;
    const body = text.slice(m.index + m[0].length).replace(/^\s+/, '');
    const firstLine = body.split('\n').map((l) => l.trim()).find(Boolean) ?? '';
    const snippet = firstLine.slice(0, 180);
    return [{ title: hostnameOf(url), url, ...(snippet ? { snippet } : {}) }];
  }
  const sources: ToolSource[] = [];
  let current: { title: string; url?: string; snippet: string[] } | null = null;
  const flush = (): void => {
    if (!current?.url) {
      current = null;
      return;
    }
    const snippet = current.snippet.join(' ').trim();
    sources.push({
      title: current.title || hostnameOf(current.url),
      url: current.url,
      ...(snippet ? { snippet: snippet.slice(0, 240) } : {}),
    });
    current = null;
  };
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    const numbered = /^(\d+)\.\s+(.+)$/.exec(line);
    if (numbered) {
      if (current) flush();
      if (sources.length >= MAX_SOURCES) break;
      current = { title: numbered[2]!.trim(), snippet: [] };
      continue;
    }
    if (!current) continue;
    // 行内可能带 "1. title\n   url"；只接受纯 URL 行
    if (!current.url && /^https?:\/\/\S+$/.test(line)) {
      current.url = line;
      continue;
    }
    if (current.url && current.snippet.length < 2 && line && !line.startsWith('…')) {
      // snippet 行里去掉 "· GitHub: url" 之类的尾部补充
      current.snippet.push(line.replace(/\s*·\s*GitHub:\s*\S+$/i, ''));
    }
  }
  if (current) flush();
  return sources.filter((s) => /^https?:\/\//i.test(s.url)).slice(0, MAX_SOURCES);
}
