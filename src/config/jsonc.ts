/**
 * JSONC 解析：去除行/块注释与尾逗号，字符串与转义内的字符原样保留。
 * 词法扫描而非正则，避免误伤字符串中的 "//"、"/*"、",]" 等文本。
 */
export function parseJsonc(text: string): unknown {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  // 第一遍：去注释（保留换行以维持错误位置的大致行号）
  let out = '';
  let i = 0;
  let inStr = false;
  while (i < src.length) {
    const ch = src[i]!;
    if (inStr) {
      out += ch;
      if (ch === '\\' && i + 1 < src.length) {
        out += src[i + 1]!;
        i += 2;
        continue;
      }
      if (ch === '"') inStr = false;
      i++;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === '/' && src[i + 1] === '/') {
      i += 2;
      while (i < src.length && src[i] !== '\n' && src[i] !== '\r') i++;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') out += '\n';
        i++;
      }
      if (i >= src.length) throw new SyntaxError('未闭合的块注释');
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  // 第二遍：去尾逗号（同样跳过字符串）
  let cleaned = '';
  inStr = false;
  for (let j = 0; j < out.length; j++) {
    const ch = out[j]!;
    if (inStr) {
      cleaned += ch;
      if (ch === '\\' && j + 1 < out.length) {
        cleaned += out[++j]!;
        continue;
      }
      if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      cleaned += ch;
      continue;
    }
    if (ch === ',') {
      let k = j + 1;
      while (k < out.length && /\s/.test(out[k]!)) k++;
      if (out[k] === '}' || out[k] === ']') continue;
    }
    cleaned += ch;
  }
  return JSON.parse(cleaned);
}
