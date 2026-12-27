/**
 * Code Mode 程序静态扫描（OpenCode `packages/codemode/src/codemode/scan.ts` 对等实现）：
 * - 使用 acorn 解析完整 JS AST（词法级扫描升级为语法树 + 作用域分析）；
 * - 提取全部静态 `tools.<path>(...)` 调用（首见顺序；支持点链与静态字符串下标）；
 * - 拒绝动态下标（`tools[name]`）、别名/传递 tools 对象（`const t = tools`、`Object.keys(tools)`）；
 * - 拒绝 import/require 加载 tools 与动态模块名；
 * - 记录自由全局引用（如 fetch / Bun）与模块加载，供上层做权限/能力边界判定；
 * - 忽略局部遮蔽的 tools 绑定（函数参数、块级/循环/switch/static block 声明）；
 * - 拒绝转义标识符（如 `\\u0074ools`）绕过扫描。
 */
import { parse } from 'acorn';
import { transform } from 'sucrase';

type AnyNode = {
  type: string;
  start?: number;
  end?: number;
  [key: string]: unknown;
};

export interface CodeModeGlobalUse {
  member?: string;
  resultMembers: Iterable<string | undefined>;
}

export interface CodeModeScanResult {
  tools: string[];
  globals: Map<string, CodeModeGlobalUse[]>;
  modules: Set<string>;
  error?: string;
}

interface ProgramScan {
  tools: string[];
  globals: Map<string, CodeModeGlobalUse[]>;
  modules: Set<string>;
}

const MAX_SCAN_CACHE = 16;
const scans = new Map<string, CodeModeScanResult>();
const compiled = new Map<string, { ok: true; code: string } | { ok: false; error: string }>();

export interface CompiledCodeAction {
  ok: boolean;
  code?: string;
  error?: string;
}

/**
 * 编译 code action（对齐 OpenCode Code Mode 的 TypeScript 类型擦除）：
 * 用 sucrase 将函数体内的 TS 注解/类型/`as` 断言擦除为可执行 JS（不改变值语义），
 * 返回函数体 JS（保留顶层 return/await 供后续 async 包装或沙箱执行）。
 * 语法错误统一为 `code action 语法错误：...`；结果缓存 16 条。
 */
export function compileCodeAction(code: string): CompiledCodeAction {
  const source = String(code ?? '');
  if (source.trim().length === 0) return { ok: false, error: 'code action 不能为空' };
  const cached = compiled.get(source);
  if (cached) return cached.ok ? { ok: true, code: cached.code } : { ok: false, error: cached.error };
  let result: { ok: true; code: string } | { ok: false; error: string };
  try {
    // 包进仅含 input 的函数：允许顶层 return/await，同时保持 tools 为自由全局（可被扫描/局部遮蔽）
    const wrapped = `(async function(input){\n"use strict";\n${source}\n})`;
    const js = transform(wrapped, { transforms: ['typescript'], disableESTransforms: true, keepUnusedImports: true }).code;
    const ast = parse(js, {
      ecmaVersion: 'latest',
      sourceType: 'script',
      allowReturnOutsideFunction: true,
      allowAwaitOutsideFunction: true,
      allowImportExportEverywhere: true,
    }) as unknown as AnyNode;
    const body = Array.isArray(ast.body) ? (ast.body as AnyNode[]) : [];
    const first = body.find((st) => st.type === 'ExpressionStatement');
    let fn = first?.expression as AnyNode | undefined;
    while (fn && (fn.type === 'ParenthesizedExpression' || fn.type === 'ChainExpression')) fn = fn.expression as AnyNode | undefined;
    if (!fn || fn.type !== 'FunctionExpression' || !isNode(fn.body) || fn.body.type !== 'BlockStatement') {
      throw new Error('无法提取函数体');
    }
    const bodyNode = fn.body;
    const start = typeof bodyNode.start === 'number' ? bodyNode.start + 1 : 0;
    const end = typeof bodyNode.end === 'number' ? bodyNode.end - 1 : js.length;
    let inner = js.slice(start, end);
    inner = inner.replace(/^\s*["']use strict["'];?\s*/, '').replace(/\s+$/, '');
    result = { ok: true, code: inner };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    result = { ok: false, error: `code action 语法错误：${msg}` };
  }
  if (compiled.size >= MAX_SCAN_CACHE) {
    const oldest = compiled.keys().next().value;
    if (oldest !== undefined) compiled.delete(oldest);
  }
  compiled.set(source, result);
  return result.ok ? { ok: true, code: result.code } : { ok: false, error: result.error };
}

/** 解析为 acorn AST（允许顶层 return/await 与任意位置 import 声明：扫描器自行判定模块加载） */
function parseProgram(code: string): { ok: true; program: AnyNode } | { ok: false; error: string } {
  if (code.trim().length === 0) return { ok: false, error: 'code action 不能为空' };
  try {
    const program = parse(code, {
      ecmaVersion: 'latest',
      sourceType: 'script',
      allowReturnOutsideFunction: true,
      allowAwaitOutsideFunction: true,
      allowImportExportEverywhere: true,
      allowHashBang: true,
      locations: false,
      ranges: false,
    }) as unknown as AnyNode;
    return { ok: true, program };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `code action 语法错误：${msg}` };
  }
}

function memberName(node: AnyNode): string | undefined {
  const computed = node.computed === true;
  const property = node.property as AnyNode | undefined;
  if (!property) return undefined;
  if (!computed && property.type === 'Identifier') return String(property.name);
  if (computed && property.type === 'Literal' && typeof property.value === 'string') return property.value;
  return undefined;
}

function isNode(value: unknown): value is AnyNode {
  return Boolean(value && typeof value === 'object' && typeof (value as AnyNode).type === 'string');
}

/** 按源码位置遍历子节点（保证 first-seen 顺序与源码顺序一致） */
function childNodes(node: AnyNode): AnyNode[] {
  const children: AnyNode[] = [];
  for (const key of Object.keys(node)) {
    if (key === 'type' || key === 'start' || key === 'end' || key === 'loc' || key === 'range' || key === 'raw') continue;
    const value = node[key];
    if (isNode(value)) children.push(value);
    else if (Array.isArray(value)) {
      for (const item of value) if (isNode(item)) children.push(item);
    }
  }
  children.sort((a, b) => (a.start ?? 0) - (b.start ?? 0));
  return children;
}

/** 跳过不改变值继续可访问性的包装节点（await / chain） */
function valueUse(value: AnyNode, ancestors: AnyNode[], index: number): { value: AnyNode; parent?: AnyNode; index: number } {
  for (; index >= 0; index--) {
    const parent = ancestors[index]!;
    if (
      (parent.type === 'AwaitExpression' && parent.argument === value) ||
      (parent.type === 'ChainExpression' && parent.expression === value)
    ) {
      value = parent;
      continue;
    }
    return { value, parent, index };
  }
  return { value, parent: undefined, index };
}

function resultMember(value: AnyNode, ancestors: AnyNode[], index: number, forwardingMembers: string[]): string | undefined {
  const use = valueUse(value, ancestors, index);
  if (use.parent?.type !== 'MemberExpression' || use.parent.object !== use.value) return undefined;
  const name = memberName(use.parent);
  if (name === undefined || !forwardingMembers.includes(name)) return name;
  const call = ancestors[use.index - 1];
  if (call?.type === 'CallExpression' && call.callee === use.parent) {
    return resultMember(call, ancestors, use.index - 2, forwardingMembers);
  }
  return undefined;
}

/** 该 Identifier 是否处于引用位置（跳过属性名、字面量 key、声明名、标签等） */
function isReferencePosition(node: AnyNode, parent: AnyNode | undefined): boolean {
  if (!parent) return true;
  if (
    parent.type === 'ImportSpecifier' ||
    parent.type === 'ImportDefaultSpecifier' ||
    parent.type === 'ImportNamespaceSpecifier'
  ) return false;
  if (parent.type === 'MemberExpression' && parent.property === node && parent.computed !== true) return false;
  if (parent.type === 'Property' && parent.key === node && parent.computed !== true && parent.shorthand !== true) return false;
  if (parent.type === 'MethodDefinition' && parent.key === node && parent.computed !== true) return false;
  if (
    (parent.type === 'LabeledStatement' || parent.type === 'BreakStatement' || parent.type === 'ContinueStatement') &&
    parent.label === node
  ) return false;
  if (
    (parent.type === 'FunctionDeclaration' || parent.type === 'FunctionExpression' ||
      parent.type === 'ClassDeclaration' || parent.type === 'ClassExpression') &&
    parent.id === node
  ) return false;
  if (parent.type === 'VariableDeclarator' && parent.id === node) return false;
  if (parent.type === 'AssignmentPattern' && parent.left === node) return false;
  if (parent.type === 'RestElement' && parent.argument === node) return false;
  if (parent.type === 'ArrayPattern' || parent.type === 'ObjectPattern') return false;
  return true;
}

/** 读取静态 tools 调用链；返回 path 或失败原因 */
function readStaticToolCall(
  root: AnyNode,
  ancestors: AnyNode[]
): { ok: true; path: string } | { ok: false; reason: string } {
  const segments: string[] = [];
  let current = root;
  let index = ancestors.length - 1;
  while (index >= 0) {
    const parent = ancestors[index]!;
    if (parent.type === 'ChainExpression' && parent.expression === current) {
      current = parent;
      index -= 1;
      continue;
    }
    if (parent.type !== 'MemberExpression' || parent.object !== current) break;
    if (parent.optional === true) {
      return { ok: false, reason: 'code action 中 tools 仅支持静态调用 tools.<name>(...)，不支持可选链' };
    }
    const member = memberName(parent);
    if (member === undefined) {
      return {
        ok: false,
        reason: 'code action 中 tools 仅支持静态调用 tools.<name>(...)，不支持动态下标访问',
      };
    }
    segments.push(member);
    current = parent;
    index -= 1;
  }
  const callParent = index >= 0 ? ancestors[index] : undefined;
  if (callParent?.type === 'CallExpression' && callParent.optional === true) {
    return { ok: false, reason: 'code action 中 tools 仅支持静态调用 tools.<name>(...)，不支持可选链调用' };
  }
  if (segments.length === 0 || callParent?.type !== 'CallExpression' || callParent.callee !== current) {
    return { ok: false, reason: 'code action 中 tools 仅支持静态调用 tools.<name>(...)，不能别名或传递 tools 对象' };
  }
  if (segments.length > 1 && ['call', 'apply', 'bind'].includes(segments[segments.length - 1]!)) {
    return { ok: false, reason: 'code action 中 tools 仅支持静态调用 tools.<name>(...)，不能使用 .call/.apply/.bind' };
  }
  return { ok: true, path: segments.join('.') };
}

function loadedModule(node: AnyNode): string | null | undefined {
  let specifier: AnyNode | undefined;
  if (node.type === 'ImportDeclaration' || node.type === 'ImportExpression') {
    specifier = node.source as AnyNode | undefined;
  } else if (node.type === 'CallExpression' && isNode(node.callee) && node.callee.type === 'Identifier' && node.callee.name === 'require') {
    const args = Array.isArray(node.arguments) ? node.arguments : [];
    specifier = args[0] as AnyNode | undefined;
  } else {
    return undefined;
  }
  if (specifier === undefined) return null;
  if (specifier.type === 'Literal' && typeof specifier.value === 'string') return specifier.value;
  return null;
}

function collectPattern(pattern: AnyNode | null | undefined, names: Set<string>): void {
  if (!pattern) return;
  switch (pattern.type) {
    case 'Identifier':
      names.add(String(pattern.name));
      return;
    case 'AssignmentPattern':
      collectPattern(pattern.left as AnyNode | undefined, names);
      return;
    case 'RestElement':
      collectPattern(pattern.argument as AnyNode | undefined, names);
      return;
    case 'ArrayPattern': {
      const elements = Array.isArray(pattern.elements) ? pattern.elements : [];
      for (const element of elements) if (isNode(element)) collectPattern(element, names);
      return;
    }
    case 'ObjectPattern': {
      const properties = Array.isArray(pattern.properties) ? pattern.properties : [];
      for (const prop of properties) {
        if (!isNode(prop)) continue;
        if (prop.type === 'RestElement') collectPattern(prop.argument as AnyNode | undefined, names);
        if (prop.type === 'Property') collectPattern(prop.value as AnyNode | undefined, names);
      }
      return;
    }
    default:
      return;
  }
}

function collectNestedVars(statements: AnyNode[], names: Set<string>): void {
  const walk = (node: AnyNode | null | undefined): void => {
    if (!node) return;
    if (
      node.type === 'FunctionDeclaration' ||
      node.type === 'FunctionExpression' ||
      node.type === 'ArrowFunctionExpression' ||
      node.type === 'StaticBlock'
    ) return;
    if (node.type === 'VariableDeclaration' && node.kind === 'var') {
      const declarations = Array.isArray(node.declarations) ? node.declarations : [];
      for (const decl of declarations) {
        if (isNode(decl)) collectPattern(decl.id as AnyNode | undefined, names);
      }
    }
    for (const child of childNodes(node)) walk(child);
  };
  for (const stmt of statements) walk(stmt);
}

function collectScope(body: AnyNode[], includeVar: boolean): Set<string> {
  const names = new Set<string>();
  for (const statement of body) {
    if (!isNode(statement)) continue;
    if (statement.type === 'ImportDeclaration') {
      const specifiers = Array.isArray(statement.specifiers) ? statement.specifiers : [];
      for (const specifier of specifiers) {
        if (isNode(specifier) && isNode(specifier.local)) names.add(String(specifier.local.name));
      }
    }
    if ((statement.type === 'FunctionDeclaration' || statement.type === 'ClassDeclaration') && isNode(statement.id)) {
      names.add(String(statement.id.name));
    }
    if (statement.type === 'VariableDeclaration' && (includeVar || statement.kind !== 'var')) {
      const declarations = Array.isArray(statement.declarations) ? statement.declarations : [];
      for (const decl of declarations) {
        if (isNode(decl)) collectPattern(decl.id as AnyNode | undefined, names);
      }
    }
  }
  if (includeVar) collectNestedVars(body, names);
  return names;
}

function enterNodeScope(node: AnyNode): Set<string> | undefined {
  if (
    node.type === 'FunctionDeclaration' ||
    node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression'
  ) {
    const names = new Set<string>();
    if (isNode(node.id)) names.add(String(node.id.name));
    const params = Array.isArray(node.params) ? node.params : [];
    for (const param of params) if (isNode(param)) collectPattern(param, names);
    if (isNode(node.body) && node.body.type === 'BlockStatement') {
      const body = Array.isArray(node.body.body) ? node.body.body : [];
      for (const name of collectScope(body, true)) names.add(name);
    }
    return names;
  }
  if (node.type === 'BlockStatement') {
    const body = Array.isArray(node.body) ? node.body : [];
    return collectScope(body, false);
  }
  if (node.type === 'SwitchStatement') {
    const cases = Array.isArray(node.cases) ? node.cases : [];
    const statements: AnyNode[] = [];
    for (const c of cases) {
      if (!isNode(c)) continue;
      const consequent = Array.isArray(c.consequent) ? c.consequent : [];
      for (const s of consequent) if (isNode(s)) statements.push(s);
    }
    return collectScope(statements, false);
  }
  if (node.type === 'StaticBlock') {
    const body = Array.isArray(node.body) ? node.body : [];
    return collectScope(body, true);
  }
  if (node.type === 'CatchClause') {
    const names = new Set<string>();
    if (isNode(node.param)) collectPattern(node.param, names);
    return names;
  }
  const loopHead =
    node.type === 'ForStatement'
      ? node.init
      : node.type === 'ForInStatement' || node.type === 'ForOfStatement'
        ? node.left
        : undefined;
  if (isNode(loopHead) && loopHead.type === 'VariableDeclaration' && loopHead.kind !== 'var') {
    const names = new Set<string>();
    const declarations = Array.isArray(loopHead.declarations) ? loopHead.declarations : [];
    for (const decl of declarations) {
      if (isNode(decl)) collectPattern(decl.id as AnyNode | undefined, names);
    }
    return names;
  }
  return undefined;
}

function scanProgram(
  program: AnyNode,
  code: string,
  globals: string[],
  forwardingMembers: string[]
): { ok: true; value: ProgramScan } | { ok: false; error: string } {
  const tools = new Set<string>();
  const referenced = new Map<string, CodeModeGlobalUse[]>();
  const localUses = new Map<Set<string>, Map<string, Set<string | undefined>>>();
  const modules = new Set<string>();
  const rootBody = Array.isArray(program.body) ? (program.body as AnyNode[]) : [];
  const scopes: Array<Set<string>> = [collectScope(rootBody, true)];
  const ancestors: AnyNode[] = [];

  const bindingUses = (scope: Set<string>, name: string): Set<string | undefined> => {
    let locals = localUses.get(scope);
    if (!locals) {
      locals = new Map();
      localUses.set(scope, locals);
    }
    let uses = locals.get(name);
    if (!uses) {
      uses = new Set();
      locals.set(name, uses);
    }
    return uses;
  };

  const fail = (node: AnyNode, reason: string): { ok: false; error: string } => {
    const line = typeof node.start === 'number' ? code.slice(0, node.start).split('\n').length : undefined;
    const col = typeof node.start === 'number' && line !== undefined ? node.start - code.lastIndexOf('\n', node.start - 1) : undefined;
    const loc = line !== undefined ? ` (${line}:${col})` : '';
    return { ok: false, error: `${reason}${loc}` };
  };

  const visit = (node: AnyNode | null | undefined): { ok: false; error: string } | undefined => {
    if (!node) return undefined;

    if (node.type === 'Identifier') {
      // 转义标识符（如 \u0074ools）会绕过源码扫描 → 统一拒绝
      if (typeof node.start === 'number' && typeof node.end === 'number' && code.slice(node.start, node.end).includes('\\')) {
        return fail(node, 'code action 不允许转义标识符（\\uXXXX）');
      }
      const name = String(node.name);
      const parent = ancestors[ancestors.length - 1];
      if ((globals.length > 0 || name === 'tools') && isReferencePosition(node, parent)) {
        const scope = [...scopes].reverse().find((s) => s.has(name));
        if (scope && globals.length > 0) {
          bindingUses(scope, name).add(resultMember(node, ancestors, ancestors.length - 1, forwardingMembers));
        }
        if (!scope && name === 'tools') {
          const chain = readStaticToolCall(node, ancestors);
          if (!chain.ok) return fail(node, chain.reason);
          tools.add(chain.path);
          return undefined;
        }
        if (!scope && globals.includes(name)) {
          const uses = referenced.get(name) ?? [];
          referenced.set(name, uses);
          const property = ancestors[ancestors.length - 1];
          const member =
            property?.type === 'MemberExpression' && property.object === node ? memberName(property) : undefined;
          const call = ancestors[ancestors.length - 2];
          if (member === undefined || call?.type !== 'CallExpression' || call.callee !== property) {
            uses.push({ member, resultMembers: [undefined] });
            return undefined;
          }
          const result = valueUse(call, ancestors, ancestors.length - 3);
          if (result.parent?.type === 'ExpressionStatement') {
            uses.push({ member, resultMembers: [] });
            return undefined;
          }
          if (
            result.parent?.type === 'VariableDeclarator' &&
            result.parent.init === result.value &&
            isNode(result.parent.id) &&
            result.parent.id.type === 'Identifier'
          ) {
            const localName = String(result.parent.id.name);
            const binding = [...scopes].reverse().find((s) => s.has(localName));
            if (binding) {
              uses.push({ member, resultMembers: bindingUses(binding, localName) });
              return undefined;
            }
          }
          uses.push({ member, resultMembers: [resultMember(result.value, ancestors, result.index, forwardingMembers)] });
        }
      }
    }

    // import/require 加载 tools 会绕过静态扫描
    const loaded = loadedModule(node);
    if (loaded !== undefined) {
      const name = loaded === null ? undefined : loaded;
      if (name === undefined || name === 'tools' || name === 'node:tools') {
        return fail(node, 'code action 必须直接调用 tools.<name>(...)，不能导入或 require tools');
      }
      if (name === 'node:tools') return fail(node, 'code action 必须直接调用 tools.<name>(...)，不能导入或 require tools');
      modules.add(name);
    }

    // push scope and ancestors
    const pushedScope = enterNodeScope(node);
    ancestors.push(node);
    let error: { ok: false; error: string } | undefined;
    if (node.type === 'SwitchStatement') {
      error = visit(node.discriminant as AnyNode | undefined);
      if (!error && pushedScope) scopes.push(pushedScope);
      if (!error) {
        const cases = Array.isArray(node.cases) ? (node.cases as AnyNode[]) : [];
        for (const item of cases) {
          error = visit(item);
          if (error) break;
        }
      }
      if (pushedScope) scopes.pop();
    } else {
      if (pushedScope) scopes.push(pushedScope);
      for (const child of childNodes(node)) {
        error = visit(child);
        if (error) break;
      }
      if (pushedScope) scopes.pop();
    }
    ancestors.pop();
    return error;
  };

  const failure = visit(program);
  if (failure) return failure;
  return {
    ok: true,
    value: {
      tools: [...tools],
      globals: referenced,
      modules,
    },
  };
}

/**
 * 解析并扫描 code action（带 16 条结果缓存，与上游 `scan` 一致：
 * 只缓存静态扫描结果，不缓存工具/权限决策）。
 */
export function scanCodeModeProgram(
  code: string,
  options: { globals?: string[]; forwardingMembers?: string[] } = {}
): CodeModeScanResult {
  const globalNames = options.globals ?? ['fetch', 'Bun'];
  const forwardingMembers = options.forwardingMembers ?? ['slice'];
  const cacheKey = `${globalNames.join(',')}|${forwardingMembers.join(',')}|${code}`;
  const cached = scans.get(cacheKey);
  if (cached) return cached;
  const compiledCode = compileCodeAction(code);
  let result: CodeModeScanResult;
  if (!compiledCode.ok || compiledCode.code === undefined) {
    result = { tools: [], globals: new Map(), modules: new Set(), error: compiledCode.error ?? 'code action 语法错误' };
  } else {
    const js = compiledCode.code;
    const parsed = parseProgram(js);
    if (!parsed.ok) {
      result = { tools: [], globals: new Map(), modules: new Set(), error: parsed.error };
    } else {
      const scanned = scanProgram(parsed.program, js, globalNames, forwardingMembers);
      result = scanned.ok
        ? { tools: scanned.value.tools, globals: scanned.value.globals, modules: scanned.value.modules }
        : { tools: [], globals: new Map(), modules: new Set(), error: scanned.error };
    }
  }
  if (scans.size >= MAX_SCAN_CACHE) {
    const oldest = scans.keys().next().value;
    if (oldest !== undefined) scans.delete(oldest);
  }
  scans.set(cacheKey, result);
  return result;
}

/** 转义标识符检查等场景需要源码位置时保留导出（调试/测试辅助） */
export function scanCodeModeTools(code: string): { tools: string[]; error?: string } {
  const result = scanCodeModeProgram(code);
  return { tools: result.tools, ...(result.error ? { error: result.error } : {}) };
}
