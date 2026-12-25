/**
 * dsh-mcp-manager — erasure/impl/guard/index.ts：tools:sdk 段的 mcp__ 声明级擦除。
 *
 * 0.3 的 PTC SDK 渲染（`renderToolsSdk`）产出 `interface ToolArgsMap { ... }` 与
 * `interface ToolOutputMap { ... }`，工具成员以行首 key（合法标识符裸写、非标识符按
 * `renderKey` 用 JSON 双引号加转义）声明，类型可以是单行（`unknown`、`Record<...>`、
 * `string`）也可能是跨多行对象/联合类型，并带紧邻的 JSDoc 行。本模块在声明层擦除：
 *
 * 1. 只处理 `ToolArgsMap` / `ToolOutputMap` 映射体深度 1 上的成员声明（嵌套对象属性
 *    不误擦）；非标识符引号 key 经 JSON 解析还原为真实工具名后按 `mcp__` 判定。
 * 2. 注释连带：紧贴声明上方的 JSDoc / 空行随声明一起带走，不留无主注释；非 mcp__
 *    条目的注释原样保留。
 * 3. 多行类型按括号深度/字符串/注释状态扫描到成员顶层 `;` 收口；未知或畸形形状
 *    原样保留、不计数（宁漏不坏）。
 * 4. 兼容旧形状（`mcp__...: unknown;` 与 `mcp__...: { ... };`）——同一扫描器覆盖。
 */
import type { StartSdkErasureArgs } from "../../interface.ts";

/** 宿主 tools:sdk 分节名（dsh-tools sdkSection 的注册名，本包只读不拥有）。 */
const SDK_SECTION_NAME = "tools:sdk";

/** 注册名前缀（与 server/shared/tool-names.ts 的派生点同源，这里只读不造名）。 */
const MCP_PREFIX = "mcp__";

/** 累计计数（warn 里携带，根因修复前窗口统计不丢失）。 */
export interface ErasureStats {
  rounds: number;
  declarations: number;
}

/** 单次擦除结果。 */
export interface ErasureResult {
  text: string;
  erased: number;
}

/** 工具单参数/输出映射的接口头（官方渲染逐字为 `interface ToolArgsMap {`）。 */
const TOOL_MAP_HEADER = /^\s*(?:export\s+)?interface\s+(?:ToolArgsMap|ToolOutputMap)\s*\{\s*$/;

/** 成员类型扫描状态：括号深度、注释/字符串环境与「已见过类型字符」标记。 */
interface TypeScanState {
  depth: number;
  blockComment: boolean;
  lineComment: boolean;
  quote: string | undefined;
  started: boolean;
}

function newScanState(): TypeScanState {
  return { depth: 0, blockComment: false, lineComment: false, quote: undefined, started: false };
}

/**
 * 可附着行：文档注释行或空行。暂存，见分晓后再决定去留——后面若紧跟 mcp__ 声明
 * 则连带擦掉，否则原样吐回（注释归属判定只看紧邻，不做跨行语义分析）。
 */
function isAttachableLine(line: string): boolean {
  const text = line.trimStart();
  return (
    text === "" ||
    text.startsWith("/**") ||
    text.startsWith("*/") ||
    text.startsWith("* ") ||
    text === "*"
  );
}

function isIdentChar(ch: string): boolean {
  return (
    (ch >= "a" && ch <= "z") ||
    (ch >= "A" && ch <= "Z") ||
    (ch >= "0" && ch <= "9") ||
    ch === "_" ||
    ch === "$"
  );
}

function skipSpaces(line: string, start: number): number {
  let index = start;
  while (index < line.length && /\s/.test(line[index]!)) index += 1;
  return index;
}

function findClosingQuote(line: string, openIndex: number): number {
  let escaped = false;
  for (let index = openIndex + 1; index < line.length; index += 1) {
    const ch = line[index]!;
    if (escaped) escaped = false;
    else if (ch === "\\") escaped = true;
    else if (ch === '"') return index;
  }
  return -1;
}

function readQuotedKey(line: string, index: number): { name: string; next: number } | undefined {
  const close = findClosingQuote(line, index);
  if (close < 0) return undefined;
  try {
    const parsed: unknown = JSON.parse(line.slice(index, close + 1));
    return typeof parsed === "string" ? { name: parsed, next: close + 1 } : undefined;
  } catch {
    return undefined;
  }
}

function readBareKey(line: string, index: number): { name: string; next: number } {
  let end = index;
  while (end < line.length && isIdentChar(line[end]!)) end += 1;
  return { name: line.slice(index, end), next: end };
}

function isMcpToolName(name: string): boolean {
  return name.startsWith(MCP_PREFIX) && name.length > MCP_PREFIX.length;
}

/**
 * 解析一条映射成员声明的 key 与冒号位置。裸标识符与 JSON 引号 key 都认；
 * 只认 `mcp__` 前缀且非空工具段的名字。非声明行返回 undefined。
 */
function parseMcpDeclaration(line: string): { name: string; colon: number } | undefined {
  const start = skipSpaces(line, 0);
  const key = line[start] === '"' ? readQuotedKey(line, start) : readBareKey(line, start);
  if (key === undefined || !isMcpToolName(key.name)) return undefined;
  let index = skipSpaces(line, key.next);
  if (line[index] === "?") index = skipSpaces(line, index + 1);
  return line[index] === ":" ? { name: key.name, colon: index } : undefined;
}

/** 注释/字符串环境推进：消费当前字符并返回下一个索引；不属于该状态时返回 undefined。 */
function consumeComment(line: string, index: number, state: TypeScanState): number | undefined {
  if (state.blockComment) {
    if (line[index] === "*" && line[index + 1] === "/") {
      state.blockComment = false;
      return index + 1;
    }
    return index;
  }
  if (state.lineComment) return line.length;
  const next = line[index + 1];
  if (line[index] === "/" && next === "*") {
    state.blockComment = true;
    return index + 1;
  }
  if (line[index] === "/" && next === "/") {
    state.lineComment = true;
    return line.length;
  }
  return undefined;
}

function consumeString(line: string, index: number, state: TypeScanState): number | undefined {
  const ch = line[index]!;
  if (state.quote !== undefined) {
    if (ch === "\\") return index + 1;
    if (ch === state.quote) state.quote = undefined;
    return index;
  }
  if (ch === '"' || ch === "'" || ch === "`") {
    state.quote = ch;
    state.started = true;
    return index;
  }
  return undefined;
}

const OPEN_BRACKETS = "{([";
const CLOSE_BRACKETS = "})]";

function consumeBracket(
  line: string,
  index: number,
  state: TypeScanState,
): { invalid: boolean } | undefined {
  const ch = line[index]!;
  if (OPEN_BRACKETS.includes(ch)) {
    state.depth += 1;
    state.started = true;
    return { invalid: false };
  }
  if (CLOSE_BRACKETS.includes(ch)) {
    state.depth -= 1;
    state.started = true;
    return { invalid: state.depth < 0 };
  }
  return undefined;
}

function consumeTerminator(
  line: string,
  index: number,
  state: TypeScanState,
): { invalid: boolean; terminated: boolean } | undefined {
  if (line[index] !== ";" || state.depth !== 0) return undefined;
  if (!state.started) return { invalid: true, terminated: false };
  if (line.slice(index + 1).trim() !== "") return { invalid: true, terminated: false };
  return { invalid: false, terminated: true };
}

interface LineScanOutcome {
  readonly invalid: boolean;
  readonly terminated: boolean;
}

interface TypeCharStep {
  readonly next: number;
  readonly outcome?: LineScanOutcome;
}

function invalidOutcome(): LineScanOutcome {
  return { invalid: true, terminated: false };
}

function stepTypeChar(line: string, index: number, state: TypeScanState): TypeCharStep {
  const comment = consumeComment(line, index, state);
  if (comment !== undefined) return { next: comment + 1 };
  const string = consumeString(line, index, state);
  if (string !== undefined) return { next: string + 1 };
  const bracket = consumeBracket(line, index, state);
  if (bracket !== undefined) {
    return bracket.invalid ? { next: index + 1, outcome: invalidOutcome() } : { next: index + 1 };
  }
  const terminator = consumeTerminator(line, index, state);
  if (terminator !== undefined) {
    return terminator.invalid
      ? { next: index + 1, outcome: invalidOutcome() }
      : { next: index + 1, outcome: terminator };
  }
  if (!/\s/.test(line[index]!)) state.started = true;
  return { next: index + 1 };
}

function scanTypeLine(line: string, from: number, state: TypeScanState): LineScanOutcome {
  state.lineComment = false;
  let index = from;
  while (index < line.length) {
    const step = stepTypeChar(line, index, state);
    if (step.outcome !== undefined) return step.outcome;
    index = step.next;
  }
  return { invalid: false, terminated: false };
}

interface ScanResult {
  readonly ok: boolean;
  readonly endLine: number;
}

/**
 * 从声明行冒号后扫描成员类型，直到顶层 `;`。跟踪 `{}`/`()`/`[]` 深度、字符串与注释，
 * 避免把类型内部的对象成员分号或字面量字符当成员终止。顶层 `;` 后只允许空白。
 */
function scanMemberType(lines: readonly string[], startLine: number, colon: number): ScanResult {
  const state = newScanState();
  for (let lineIndex = startLine; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex]!;
    const outcome = scanTypeLine(line, lineIndex === startLine ? colon + 1 : 0, state);
    if (outcome.invalid) return { ok: false, endLine: lineIndex };
    if (outcome.terminated) return { ok: true, endLine: lineIndex };
  }
  return { ok: false, endLine: lines.length - 1 };
}

/** 非声明行对映射体相对深度的净贡献（忽略字符串与注释中的括号）。 */
function lineBraceDelta(line: string, state: { block: boolean }): number {
  const scan: TypeScanState = { ...newScanState(), blockComment: state.block };
  let delta = 0;
  let index = 0;
  while (index < line.length) {
    const comment = consumeComment(line, index, scan);
    if (comment !== undefined) {
      index = comment + 1;
      continue;
    }
    const string = consumeString(line, index, scan);
    if (string !== undefined) {
      index = string + 1;
      continue;
    }
    if (line[index] === "{") delta += 1;
    else if (line[index] === "}") delta -= 1;
    index += 1;
  }
  state.block = scan.blockComment;
  return delta;
}

interface ErasureWalk {
  readonly lines: readonly string[];
  readonly kept: string[];
  pending: string[];
  erased: number;
  mapDepth: number;
  readonly commentState: { block: boolean };
}

function flushPending(walk: ErasureWalk): void {
  if (walk.pending.length > 0) {
    walk.kept.push(...walk.pending);
    walk.pending = [];
  }
}

function processOutsideMapLine(walk: ErasureWalk, index: number): number {
  const line = walk.lines[index]!;
  if (isAttachableLine(line)) {
    walk.pending.push(line);
    return index + 1;
  }
  flushPending(walk);
  walk.kept.push(line);
  if (TOOL_MAP_HEADER.test(line)) walk.mapDepth = 1;
  return index + 1;
}

function consumePlainMapLine(walk: ErasureWalk, index: number): number {
  const line = walk.lines[index]!;
  flushPending(walk);
  walk.kept.push(line);
  walk.mapDepth = Math.max(0, walk.mapDepth + lineBraceDelta(line, walk.commentState));
  return index + 1;
}

function processInsideMapLine(walk: ErasureWalk, index: number): number {
  const line = walk.lines[index]!;
  if (isAttachableLine(line)) {
    walk.pending.push(line);
    return index + 1;
  }
  if (walk.mapDepth === 1 && line.trim() === "}") {
    flushPending(walk);
    walk.kept.push(line);
    walk.mapDepth = 0;
    return index + 1;
  }
  if (walk.mapDepth === 1) {
    const declaration = parseMcpDeclaration(line);
    if (declaration !== undefined) {
      const scan = scanMemberType(walk.lines, index, declaration.colon);
      if (scan.ok) {
        walk.pending = [];
        walk.erased += 1;
        return scan.endLine + 1;
      }
    }
  }
  return consumePlainMapLine(walk, index);
}

/**
 * 擦掉 SDK 文本里全部 mcp__ 映射成员声明及其附着注释。
 * 未知形状的行一律保留且不计数（warn 只覆盖成功擦除；未知形状由单测形状断言覆盖）：误删则直接损坏提示词。
 */
export function eraseMcpSdkDeclarations(text: string): ErasureResult {
  const walk: ErasureWalk = {
    lines: text.split("\n"),
    kept: [],
    pending: [],
    erased: 0,
    mapDepth: 0,
    commentState: { block: false },
  };
  let index = 0;
  while (index < walk.lines.length) {
    index =
      walk.mapDepth === 0 ? processOutsideMapLine(walk, index) : processInsideMapLine(walk, index);
  }
  flushPending(walk);
  return { text: walk.kept.join("\n"), erased: walk.erased };
}

/**
 * 启动装配侧兜底擦除：订阅宿主组装 waterfall，对下游结果的 tools:sdk 段做声明级擦除。
 * 无泄漏时原样返回下游结果（同一引用，不制造装配抖动）；有泄漏时返回替换了该段文本
 * 的新装配，并 warn 一次（累计计数见 ErasureStats 语义，根因未修前统计不丢）。
 */
export function startSdkErasure(args: StartSdkErasureArgs): () => void {
  const { assemble, logger } = args;
  const stats: ErasureStats = { rounds: 0, declarations: 0 };
  return assemble.onAssemble(async (_assembly, _context, next) => {
    const downstream = await next();
    // 上游其他监听可能在运行时改写形状（宿主类型只约束编译期），先守形状再动手。
    if (!Array.isArray(downstream.sections)) return downstream;
    let roundErased = 0;
    const nextSections = downstream.sections.map((section) => {
      // 上游监听运行在类型之外：空段与异形段直接透传，绝不在此抛（抛即短路整条 waterfall）。
      if (typeof section !== "object" || section === null) return section;
      if (section.name !== SDK_SECTION_NAME || typeof section.text !== "string") return section;
      const result = eraseMcpSdkDeclarations(section.text);
      if (result.erased === 0) return section;
      roundErased += result.erased;
      return { ...section, text: result.text };
    });
    if (roundErased === 0) return downstream;
    stats.rounds += 1;
    stats.declarations += roundErased;
    logger.warn(
      "dsh-mcp-manager: erased " +
        roundErased +
        " leaked mcp__ declaration(s) from tools:sdk (round " +
        stats.rounds +
        ", total " +
        stats.declarations +
        "; transient registration race, see #922)",
    );
    return { ...downstream, sections: nextSections };
  });
}
