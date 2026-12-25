/**
 * dsh-mcp-manager — 中间层工具注册（ws_mcp_search / ws_mcp_call /
 * ws_mcp_list / ws_mcp_detail + 策略 guard）。
 *
 * 注册四个中间层工具与工具级禁用 guard 层；类型面自各域门面（store/interface.ts 的
 * DisabledToolsMap）与 stats/interface.ts（McpStatsCollector）取，连接池类
 * McpMiddleware 自
 * connection/runtime/interface.ts 只作 `import type`（防运行值环）。跨域取数一律经
 * `injectPorts.get()`（端口声明见 ../deps.ts）——catalog 检索族、pipeline
 * 裁决族与超时兜底、workspace 全名解析，本文件对四个提供域没有值 import。外层调用超时
 * 不再读 runtime 限额口（#935）：组合根按全量源现算经 options.callTimeoutMs 递入。跨端契约常量
 * MIDDLEWARE_GLOBAL_ROOT 与值常量 LIST_DEFAULT_TOOLS_PER_SERVER 直接取自共享层门面（W3b 迁移）。
 * 全局可见性（评审 A）：search/list/detail 恒合并查询「项目 root 单元 + @global 单元」；
 * call 放行 @global root。单池（#767 笔 1a/笔 2）后没有模式分支。
 */

import type { Context } from "@deepseek-ai/cordis";
import type {
  ToolDefinition,
  ToolExecution,
  ToolExecutionResult,
  PreToolDecision,
  ToolRunContext,
} from "@deepseek-ai/dsh-tools";
import type { McpMiddleware, ProjectUnit } from "../connection/runtime/interface.ts";
import { LIST_DEFAULT_TOOLS_PER_SERVER, trackToolRegistration } from "../shared/interface.ts";
import type { ModelContentBlock } from "../shared/interface.ts";
import { MIDDLEWARE_GLOBAL_ROOT } from "../../shared/interface.ts";
import type { McpStatsCollector } from "../stats/interface.ts";
import type { DisabledToolsMap } from "../store/interface.ts";
import { injectPorts } from "./impl/service/index.ts";
import { projectImageAdmission, type ImageAdmissionFaces } from "./impl/image-admission/index.ts";
import { resolveMiddlewareCallTimeoutMs } from "./impl/call-timeout/index.ts";

/**
 * #770-A4 统计落盘脱敏：回答「stats.json 的 lastError 怎么不存明文？」——收集器
 * （McpStatsCollector）保持纯（不引 pipeline），调用方（本文件 executeCall 的
 * catch）在传入前先脱敏：复用 C 快照（mw.host.redactionServers()，manager
 * .getRedactionServers 的展开后快照）+ pipeline.createRedactor。脱敏失败时回落
 * 省略 lastError（仍计 errors，不把原文落盘）。
 *
 * 模块函数而非类成员：本文件无类，纯函数便于单测直调（不经完整工具注册链）。
 */
function redactedStatsError(mw: McpMiddleware, error: unknown): string | undefined {
  try {
    const {
      pipeline: { msgOf, createRedactor },
    } = injectPorts.get();
    const redactor = createRedactor([...mw.host.redactionServers()]);
    return redactor(new Error(msgOf(error))).slice(0, 200);
  } catch {
    return undefined;
  }
}

/** 工具执行与组装上下文。 */
interface MiddlewareToolContext {
  mw: McpMiddleware;
  resolveRoot: (agent: unknown) => Promise<string | undefined>;
  stats?: McpStatsCollector;
  /**
   * A+ 图片策略的模型面投影表。键是**本次 exec 对象身份**（宿主在 `execute` 与
   * `finalizeContent` 之间递的是同一个对象，官方也以它做 WeakMap 键）——不用模块级单例，
   * 并发调用之间不会串投影。
   */
  projections: WeakMap<ToolExecution, ModelContentBlock[]>;
  /** 图片准入要用的宿主能力（晚读 thunk）；接线点省略时退化成纯诊断（不抛）。 */
  faces: ImageAdmissionFaces;
}

/** 空 query 搜索无命中时的可归因提示（纯 render 文案，C 项）。 */
const SEARCH_EMPTY_HINT =
  "(No matching MCP tools found in current workspace; use ws_mcp_list for full inventory or verify server/tool names before searching)";

/**
 * 项目级可见服务器名列表（A1 归因文案用；排序去重）。
 *
 * 数据源是 catalog 域的目录读口（#767 S1-3b）：`units` 已不再持目录，根过滤由读口自己做
 * ——单元在册但目录没有任何服务器时给空表，与「单元不在册」在下游都不产生文案差异。
 */
function visibleProjectServers(root: string): string[] {
  const { catalog } = injectPorts.get();
  return [...new Set(catalog.catalogDirectory.serverNamesFor(root))].sort();
}

/** 等待 in-flight 连接/发现（8s 预算，与 search 对齐；超时不阻塞返回已有目录）。 */
async function waitForDiscovery(
  unit: NonNullable<Awaited<ReturnType<McpMiddleware["projectUnitFor"]>>>,
): Promise<void> {
  const {
    pipeline: { withTimeout },
  } = injectPorts.get();
  const inflight = [...unit.inFlight.values()];
  if (inflight.length === 0) return;
  try {
    await withTimeout(Promise.allSettled(inflight), 8000, "等待连接/发现超时");
  } catch {
    // 超时不阻塞（返回已有目录）
  }
}

/**
 * 可见单元集合：项目 root + @global（评审 A 全局可见性修复）。
 * root 本身为 @global 时去重（防无项目 cwd 下服务器翻倍）。
 *
 * 单池（#767 笔 1a）：@global 恒可见——「按模式合并」的分支已删。
 */
function visibleMiddlewareRoots(root: string | undefined): string[] {
  if (root === undefined) return [];
  return root === "@global" ? ["@global"] : [root, "@global"];
}

/**
 * 路由一致性校验（detail/call 共用；A2）：目标 root 必须等于当前 root，或 @global
 * （全局配置跨工作空间共享，语义成立）。
 *
 * 单池（#767 笔 1a）：原「@global 且非 all 模式 → 拒绝」那道门已删——可达性
 * 三件套之一。全局服务器不再有 mcp__ 直呼面，@global 必须对所有调用方可达。
 * 「其他 root（≠ 当前 root 且 ≠ @global）恒拒」逐字保持（防跨空间串台）。
 * @returns 校验通过的 root；抛错则拒绝。
 */
async function checkMiddlewareRoot(
  caller: string,
  server: string,
  root: string,
): Promise<string | undefined> {
  const {
    workspace: { parseFullServerName },
  } = injectPorts.get();
  const parsed = parseFullServerName(server);
  if (parsed === undefined) {
    throw new Error(`${caller}: server 参数格式非法，应为 @<root>/<server>`);
  }
  if (parsed.root !== root && parsed.root !== MIDDLEWARE_GLOBAL_ROOT) {
    throw new Error(
      `${caller}: server ${JSON.stringify(server)} 不属于当前工作空间 ${JSON.stringify(root)}；路由一致性校验失败（防跨空间串台）`,
    );
  }
  return parsed.root;
}

// ---------------------------------------------------------------------------
// 1. ws_mcp_search
// ---------------------------------------------------------------------------

function formatSearchHit(hit: Record<string, unknown>): string {
  const server = String(hit.server ?? "");
  const tool = String(hit.tool ?? "");
  const description = String(hit.description ?? "");
  return `${server}/${tool}: ${description}`;
}

function formatUnavailableServer(entry: Record<string, unknown>): string {
  return `${String(entry.server ?? "")}: ${String(entry.reason ?? "")}`;
}

function renderSearchOutput(_args: unknown, value: unknown) {
  const v = (value ?? {}) as {
    results?: Array<Record<string, unknown>>;
    unavailable?: Array<Record<string, unknown>>;
    truncated?: unknown;
  };
  const lines = (v.results ?? []).map(formatSearchHit);
  let body = lines.length > 0 ? lines.join("\n") : SEARCH_EMPTY_HINT;
  if (v.truncated === true) {
    body +=
      "\n(Results reached limit and may be incomplete — increase limit or use ws_mcp_list for full audit)";
  }
  const unavailable = (v.unavailable ?? []).map(formatUnavailableServer);
  const text =
    unavailable.length > 0 ? `${body}\n\nUnavailable servers:\n${unavailable.join("\n")}` : body;
  return [{ type: "text" as const, text }];
}

function parseSearchParams(args: unknown): { query: string; serverFilter?: string; limit: number } {
  const params = (typeof args === "object" && args !== null ? args : {}) as Record<string, unknown>;
  const query = typeof params.query === "string" ? params.query : "";
  const serverFilter = typeof params.server === "string" ? params.server : undefined;
  const requested = typeof params.limit === "number" ? Math.floor(params.limit) : 5;
  const limit = Math.max(1, Math.min(requested, 10));
  return { query, serverFilter, limit };
}

async function executeSearch(
  toolCtx: MiddlewareToolContext,
  args: unknown,
  exec: { signal?: AbortSignal; agent?: unknown },
) {
  const root = await toolCtx.resolveRoot(exec.agent);
  if (root === undefined) throw new Error("ws_mcp_search: 无法确定工作空间，请先选择工作区");
  const { query, serverFilter, limit } = parseSearchParams(args);
  if (toolCtx.stats?.isEnabled()) {
    toolCtx.stats.recordSearch(query);
  }
  const roots = visibleMiddlewareRoots(root);
  const unit = await toolCtx.mw.projectUnitFor(root);
  if (unit === undefined) {
    return { results: [], unavailable: [], truncated: false };
  }
  // 等待 in-flight 连接/发现（预算内），再搜索。对可见全部单元
  // （含 @global 首次触达）都等待——否则全局目录首次为空（P1-3 修复）。
  for (const visible of roots) {
    const visibleUnit = visible === root ? unit : await toolCtx.mw.projectUnitFor(visible);
    if (visibleUnit !== undefined) await waitForDiscovery(visibleUnit);
  }
  const {
    catalog: { searchCatalogMulti },
  } = injectPorts.get();
  const { results, unavailable, truncated } = searchCatalogMulti(
    toolCtx.mw.units,
    roots,
    query,
    limit,
  );
  // truncated 由检索函数返回截断事实（恰好命中 limit 不误报，B10 修正——
  // 旧实现按过滤前 results.length >= limit 判定，恰恰等于 limit 也误报
  // 「可能未列全」）；serverFilter 过滤在截断判定之后，纯展示层过滤。
  const filtered =
    serverFilter === undefined ? results : results.filter((hit) => hit.server === serverFilter);
  return { results: filtered, unavailable, truncated };
}

function buildSearchTool(toolCtx: MiddlewareToolContext): ToolDefinition {
  return {
    name: "ws_mcp_search",
    description:
      "Search workspace MCP tools catalog by keyword (matches server, tool, description, and parameter names). Search first, then invoke with ws_mcp_call; use ws_mcp_list for full inventory audits. Empty query returns capability summary.",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Search query / keywords; empty returns capability summary",
        },
        server: { type: "string", description: "Optional: @<root>/<server> full name filter" },
        limit: { type: "number", description: "Max results to return (default 5, max 10)" },
      },
    },
    output: {
      schema: {
        type: "object",
        properties: {
          results: { type: "array", items: {} },
          unavailable: { type: "array", items: {} },
          truncated: {
            type: "boolean",
            description:
              "结果是否因 limit 截断（results 达到 limit 时为 true，提示模型可能未列全）",
          },
        },
        required: ["results", "unavailable", "truncated"],
        additionalProperties: false,
      },
      render: renderSearchOutput,
    },
    isConcurrencySafe: () => true,
    execute: (args, exec) => executeSearch(toolCtx, args, exec),
  };
}

// ---------------------------------------------------------------------------
// 2. ws_mcp_call
// ---------------------------------------------------------------------------

function formatCallContentBlock(block: unknown): string {
  if (typeof block !== "object" || block === null) {
    return "[unsupported MCP content]";
  }
  const rec = block as Record<string, unknown>;
  if (rec.type === "text" && typeof rec.text === "string") {
    return rec.text;
  }
  if (rec.type === "resource" || rec.type === "resource_link") {
    return "[resource: content discarded]";
  }
  return `[${String(rec.type ?? "unknown")} content]`;
}

function renderCallOutput(_args: unknown, value: unknown) {
  const v = (value ?? {}) as { content?: unknown };
  const content = Array.isArray(v.content) ? v.content : [];
  const parts = content.map(formatCallContentBlock);
  return [
    {
      type: "text" as const,
      text: parts.length > 0 ? parts.join("\n") : "(MCP tool returned no content)",
    },
  ];
}

function parseCallParams(args: unknown): { server: string; tool: string; arguments?: unknown } {
  const params = (typeof args === "object" && args !== null ? args : {}) as Record<string, unknown>;
  const server = typeof params.server === "string" ? params.server : "";
  const tool = typeof params.tool === "string" ? params.tool : "";
  return { server, tool, arguments: params.arguments };
}

/** 调用前置校验：解析 server 全名、校验路由一致性、定位目标单元（任一环不可达即抛）。 */
export async function assertCallableTarget(
  toolCtx: MiddlewareToolContext,
  server: string,
  root: string,
): Promise<{ parsed: { root: string; server: string }; unit: ProjectUnit }> {
  const {
    workspace: { parseFullServerName },
  } = injectPorts.get();
  const parsed = parseFullServerName(server);
  if (parsed === undefined)
    throw new Error("ws_mcp_call: server 参数格式非法，应为 @<root>/<server>");
  const targetRoot = await checkMiddlewareRoot("ws_mcp_call", server, root);
  if (targetRoot === undefined) {
    throw new Error(
      `ws_mcp_call: server ${JSON.stringify(server)} 不属于当前工作空间 ${JSON.stringify(root)}；路由一致性校验失败（防跨空间串台）`,
    );
  }
  const unit = await toolCtx.mw.projectUnitFor(targetRoot);
  if (unit === undefined)
    throw new Error(`ws_mcp_call: 工作空间 ${JSON.stringify(targetRoot)} 无项目级 MCP 配置`);
  return { parsed, unit };
}

/** 调用成功出口的统计记账（未启用统计即无操作）。 */
export function recordCallOk(
  toolCtx: MiddlewareToolContext,
  server: string,
  tool: string,
  startTime: number,
): void {
  if (toolCtx.stats?.isEnabled() !== true) return;
  toolCtx.stats.recordCall(server, tool, Date.now() - startTime, true);
}

/** 调用失败出口的统计记账（错因先脱敏，见 redactedStatsError）。 */
export function recordCallFailed(
  toolCtx: MiddlewareToolContext,
  server: string,
  tool: string,
  startTime: number,
  error: unknown,
): void {
  if (toolCtx.stats?.isEnabled() !== true) return;
  const durationMs = Date.now() - startTime;
  // #770-A4：先脱敏再传入（复用 C 快照 + 展开，见 redactedStatsError）；
  // 收集器保持纯，不在内部引 pipeline。回落 undefined 时仍计 errors、不存原文。
  const redacted = redactedStatsError(toolCtx.mw, error);
  if (redacted === undefined) toolCtx.stats.recordCall(server, tool, durationMs, false);
  else toolCtx.stats.recordCall(server, tool, durationMs, false, redacted);
}
async function executeCall(
  toolCtx: MiddlewareToolContext,
  args: unknown,
  /**
   * 完整执行身份。为什么不是 `Pick<ToolRunContext, ...>`：A+ 图片投影要以**本 exec 对象**
   * 为键存进 WeakMap，而 `finalizeContent` 收到的是 `ToolExecution`——两处必须表达同一个
   * 对象身份（`ToolRunContext extends ToolExecution`，收窄无损）。
   */
  exec: ToolRunContext,
) {
  const root = await toolCtx.resolveRoot(exec.agent);
  if (root === undefined) throw new Error("ws_mcp_call: 无法确定工作空间，请先选择工作区");
  const { server, tool, arguments: callArguments } = parseCallParams(args);
  if (server === "" || tool === "") throw new Error("ws_mcp_call: server 与 tool 均为必填");
  const { parsed, unit } = await assertCallableTarget(toolCtx, server, root);
  await toolCtx.mw.ensureConnected(unit.root, parsed.server);
  // agent/toolStep/callId/rootCallId/token 共同构成 nested execution identity（0.3 parent
  // 为 { token, host }；外层 definition 作为 Step 准入证据一并下发）。远端分支必须
  // 原样保留，才能维持 scope、step admission、PTC parent 判定与取消语义。
  const startTime = Date.now();
  let value: unknown;
  let nestedModelContent: readonly ModelContentBlock[] | undefined;
  try {
    // callTool 的已发布签名保持原状；变量断开了 excess-property 检查，运行时仍携带
    // nested pipeline 所需的外层 ToolRunContext 字段。
    const nestedIdentity = {
      agent: exec.agent,
      callId: exec.callId,
      ...(exec.rootCallId === undefined ? {} : { rootCallId: exec.rootCallId }),
      // 0.3 parent 是 ToolCallParent { token, host }；guard 按 parent.token 区分「模型直呼」与「我方转发」。
      parent: { token: exec.token, host: exec.host },
      toolStep: exec.toolStep,
      parentDefinition: exec.definition,
      deferContext: exec.deferContext,
      concludeTurn: exec.concludeTurn,
      onModelContent: (content: Extract<ToolExecutionResult, { isError: false }>["content"]) => {
        nestedModelContent = content;
      },
    };
    value = await toolCtx.mw.callTool(server, tool, callArguments, exec.signal, nestedIdentity);
    // 官方 nested pipeline 的 projectContent 已消费首次 official save 并经 hook 交回模型面；
    // `value` 仍保持原协议 content。A+ 会先复核本包上限，再决定复用或诊断。
    recordCallOk(toolCtx, parsed.server, tool, startTime);
  } catch (error) {
    recordCallFailed(toolCtx, parsed.server, tool, startTime, error);
    throw error;
  }
  // A+ 图片策略：先复核远端原始 content 的统一硬上限；官方 nested definition 已有物化投影时
  // 直接复用，避免二次落库；无该信号的 custom tool 才走自持准入，失败只降级为诊断。
  // 投影按 exec 键控存入表；无图片（或图片块已是模型面形态）时 finalizeContent 返回 undefined，
  // 继续走 render。投影基于这里 return 的 value.content（含 stale 前置提示），不是渲染产物。
  const projection = await projectImageAdmission({
    agent: exec.agent,
    content: callValueContent(value),
    projectedContent: nestedModelContent,
    signal: exec.signal,
    faces: toolCtx.faces,
    formatBlock: formatCallContentBlock,
  });
  if (projection !== undefined) toolCtx.projections.set(exec, projection);
  return value;
}

/** 取 `mw.callTool` 返回值里的 content 数组（非数组/缺席 → 空表：不可能有图片块）。 */
function callValueContent(value: unknown): readonly unknown[] {
  const content = (value as { content?: unknown } | undefined)?.content;
  return Array.isArray(content) ? content : [];
}

function buildCallTool(toolCtx: MiddlewareToolContext, callTimeoutMs: number): ToolDefinition {
  return {
    name: "ws_mcp_call",
    description:
      "Invoke an MCP tool in the current workspace (executes on live server). Verify parameter schema with ws_mcp_detail beforehand (can invoke directly if server and tool are known); obtain user consent before write or sensitive operations.",
    parameters: {
      type: "object",
      properties: {
        server: {
          type: "string",
          description: "Required: @<root>/<server> full name (from ws_mcp_search / ws_mcp_list)",
        },
        tool: {
          type: "string",
          description: "Required: bare remote tool name (from ws_mcp_search / ws_mcp_list)",
        },
        arguments: {
          type: "object",
          additionalProperties: true,
          description:
            "Arguments matching inputSchema from ws_mcp_detail (properties/required/enum/description); check with ws_mcp_detail when uncertain",
        },
      },
      required: ["server", "tool"],
    },
    output: {
      schema: {
        type: "object",
        properties: {
          content: { type: "array", items: {} },
          structuredContent: {},
        },
        required: ["content"],
        additionalProperties: false,
      },
      render: renderCallOutput,
    },
    isConcurrencySafe: () => true,
    // 外层超时由调用方现算递入（#935：max(全量源) + 25s 内部尾；旧 55s 写死值已删）。
    timeoutMs: callTimeoutMs,
    /**
     * 官方 `applyFinalContent` 接缝：把 A+ 图片投影换进模型面（返回 `undefined`
     * 则保留原内容 = 继续走 `render`）。命中即删——每次执行只消费一次。`isError` 时把内容
     * 交回宿主：错误面不该被换面。
     */
    finalizeContent(exec, result) {
      const projection = toolCtx.projections.get(exec);
      if (projection === undefined) return undefined;
      toolCtx.projections.delete(exec);
      if (result.isError === true) return undefined;
      return projection;
    },
    execute: (args, exec) => executeCall(toolCtx, args, exec),
  };
}

// ---------------------------------------------------------------------------
// 3. ws_mcp_list
// ---------------------------------------------------------------------------

function formatListTool(t: Record<string, unknown>): string {
  return `  - ${String(t.tool ?? "")}: ${String(t.description ?? "")}`;
}

function formatListServerEntry(entry: Record<string, unknown>): string {
  const server = String(entry.server ?? "");
  const tools = Array.isArray(entry.tools) ? (entry.tools as Array<Record<string, unknown>>) : [];
  const head =
    tools.length > 0
      ? `${server} (${tools.length} tools):\n${tools.map(formatListTool).join("\n")}`
      : `${server} (0 tools)`;
  const disabled = entry.disabled === true ? " [disabled]" : "";
  const unavailable =
    typeof entry.unavailable === "string" && entry.unavailable !== ""
      ? ` [unavailable: ${entry.unavailable}]`
      : "";
  const truncated =
    entry.toolsTruncated === true
      ? " [toolsTruncated: tool count reached limit, increase perServerLimit to retry]"
      : "";
  return `${head}${disabled}${unavailable}${truncated}`;
}

function renderListOutput(_args: unknown, value: unknown) {
  const v = (value ?? {}) as {
    workspace?: unknown;
    servers?: Array<Record<string, unknown>>;
    totalServers?: unknown;
    totalTools?: unknown;
    toolsTruncated?: unknown;
    message?: unknown;
  };
  const servers = v.servers ?? [];
  const lines = servers.map(formatListServerEntry);
  const prefix = `Workspace ${String(v.workspace ?? "")}: ${String(v.totalServers ?? 0)} servers / ${String(v.totalTools ?? 0)} tools in total`;
  const body =
    lines.length > 0
      ? lines.join("\n\n")
      : String(v.message ?? "(No MCP servers found in current workspace)");
  const truncated =
    v.toolsTruncated === true
      ? "\n(Some server tool lists were truncated; increase perServerLimit if needed)"
      : "";
  return [{ type: "text" as const, text: `${prefix}\n\n${body}${truncated}` }];
}

function parseListParams(args: unknown): { serverFilter?: string; toolLimit: number } {
  const {
    runtime: { LIST_MAX_TOOLS_PER_SERVER },
  } = injectPorts.get();
  const params = (typeof args === "object" && args !== null ? args : {}) as Record<string, unknown>;
  const serverFilter =
    typeof params.server === "string" && params.server !== "" ? params.server : undefined;
  const requested =
    typeof params.perServerLimit === "number"
      ? Math.floor(params.perServerLimit)
      : LIST_DEFAULT_TOOLS_PER_SERVER;
  const toolLimit = Math.max(1, Math.min(requested, LIST_MAX_TOOLS_PER_SERVER));
  return { serverFilter, toolLimit };
}

function resolveEmptyListMessage(
  serverFilter: string | undefined,
  mw: McpMiddleware,
  root: string,
): string {
  if (serverFilter !== undefined) {
    const visible = visibleProjectServers(root);
    const visibleText =
      visible.length > 0
        ? `可见项目级服务器：${visible.join(" / ")}；`
        : "当前工作空间无已发现的项目级服务器；";
    return `没有匹配 server=${JSON.stringify(serverFilter)} 的项目级服务器。${visibleText}全局级服务器不在此列出：请用 ws_mcp_call 按全名访问（全局级写作 @global/<server>，项目级写作 @<root>/<server>；全名从 ws_mcp_list / ws_mcp_search 读），封装定义条目同样经它访问`;
  }
  // 单池后「无项目单元」不再等于「只有项目级可见」：@global 单元同样会被查询。
  return "当前工作空间没有可用 MCP 服务器（项目级与全局均未发现；若刚添加配置，请稍后重试）";
}

async function resolveListWithoutUnit(
  mw: McpMiddleware,
  root: string,
  serverFilter: string | undefined,
  toolLimit: number,
) {
  const {
    catalog: { listCatalog },
  } = injectPorts.get();
  // 单池：单元缺失也查 @global（原「非 all 模式 → 只报项目级未配置」的分支已删）。
  const globalUnit = await mw.projectUnitFor("@global");
  if (globalUnit !== undefined) await waitForDiscovery(globalUnit);
  return listCatalog(
    mw.units,
    ["@global"],
    serverFilter,
    toolLimit,
    "当前工作空间没有可用 MCP 服务器（项目级与全局均未发现；若刚添加配置，请稍后重试）",
    mw.disabledTools,
  );
}

async function executeList(
  toolCtx: MiddlewareToolContext,
  args: unknown,
  exec: { signal?: AbortSignal; agent?: unknown },
) {
  const root = await toolCtx.resolveRoot(exec.agent);
  if (root === undefined) throw new Error("ws_mcp_list: 无法确定工作空间，请先选择工作区");
  const { serverFilter, toolLimit } = parseListParams(args);
  if (toolCtx.stats?.isEnabled()) {
    toolCtx.stats.recordList(serverFilter);
  }
  const roots = visibleMiddlewareRoots(root);
  const unit = await toolCtx.mw.projectUnitFor(root);
  if (unit === undefined) {
    return resolveListWithoutUnit(toolCtx.mw, root, serverFilter, toolLimit);
  }
  // 等待 in-flight 连接/发现（预算内），再搜索。对可见全部单元
  // （含 @global 首次触达）都等待——否则全局目录首次为空（P1-3 修复）。
  for (const visible of roots) {
    const visibleUnit = visible === root ? unit : await toolCtx.mw.projectUnitFor(visible);
    if (visibleUnit !== undefined) await waitForDiscovery(visibleUnit);
  }
  const {
    catalog: { listCatalog },
  } = injectPorts.get();
  const result = listCatalog(
    toolCtx.mw.units,
    roots,
    serverFilter,
    toolLimit,
    "",
    toolCtx.mw.disabledTools,
  );
  // A1：带 serverFilter 过滤后 0 命中 → message 可归因（不谎报「未配置」）。
  if (result.servers.length === 0) {
    result.message = resolveEmptyListMessage(serverFilter, toolCtx.mw, root);
  }
  return result;
}

function buildListTool(toolCtx: MiddlewareToolContext): ToolDefinition {
  const {
    runtime: { LIST_MAX_TOOLS_PER_SERVER },
  } = injectPorts.get();
  return {
    name: "ws_mcp_list",
    description:
      "List all MCP servers and their complete tool inventories in current workspace (not truncated by search limit). Returns full server names, tool names, and descriptions. Does not return inputSchema (use ws_mcp_detail for full schemas). Includes project-level and global servers.",
    parameters: {
      type: "object",
      properties: {
        server: {
          type: "string",
          description:
            "Optional: @<root>/<server> full name or bare name filter (error if root is not in current workspace)",
        },
        perServerLimit: {
          type: "number",
          description: `Optional: max tools per server (default ${LIST_DEFAULT_TOOLS_PER_SERVER}, max ${LIST_MAX_TOOLS_PER_SERVER}; sets toolsTruncated=true when exceeded)`,
        },
      },
    },
    output: {
      schema: {
        type: "object",
        properties: {
          workspace: { type: "string" },
          servers: { type: "array", items: {} },
          totalServers: { type: "number" },
          totalTools: { type: "number" },
          toolsTruncated: { type: "boolean" },
          message: { type: "string" },
        },
        required: ["workspace", "servers", "totalServers", "totalTools", "toolsTruncated"],
        additionalProperties: false,
      },
      render: renderListOutput,
    },
    isConcurrencySafe: () => true,
    execute: (args, exec) => executeList(toolCtx, args, exec),
  };
}

// ---------------------------------------------------------------------------
// 4. ws_mcp_detail
// ---------------------------------------------------------------------------

function renderDetailOutput(_args: unknown, value: unknown) {
  const v = (value ?? {}) as {
    server?: unknown;
    tool?: unknown;
    description?: unknown;
    inputSchema?: unknown;
    fresh?: unknown;
    disabled?: unknown;
  };
  const server = String(v.server ?? "");
  const tool = String(v.tool ?? "");
  const description =
    typeof v.description === "string" && v.description !== "" ? v.description : "（无描述）";
  const schema = v.inputSchema === undefined ? "{}" : JSON.stringify(v.inputSchema, null, 2);
  const fresh = v.fresh === true ? "fresh" : "stale";
  const disabled = v.disabled === true ? " [disabled]" : "";
  return [
    {
      type: "text" as const,
      text: `${server}/${tool}（${fresh}${disabled}）：${description}\n\ninputSchema:\n${schema}`,
    },
  ];
}

function parseDetailParams(args: unknown): { server: string; tool: string } {
  const params = (typeof args === "object" && args !== null ? args : {}) as Record<string, unknown>;
  const server = typeof params.server === "string" ? params.server : "";
  const tool = typeof params.tool === "string" ? params.tool : "";
  return { server, tool };
}

async function executeDetail(
  toolCtx: MiddlewareToolContext,
  args: unknown,
  exec: { signal?: AbortSignal; agent?: unknown },
) {
  const root = await toolCtx.resolveRoot(exec.agent);
  if (root === undefined) throw new Error("ws_mcp_detail: 无法确定工作空间，请先选择工作区");
  const { server, tool } = parseDetailParams(args);
  if (server === "" || tool === "") throw new Error("ws_mcp_detail: server 与 tool 均为必填");
  const {
    workspace: { parseFullServerName },
    catalog: { findToolDetail },
  } = injectPorts.get();
  const parsed = parseFullServerName(server);
  if (toolCtx.stats?.isEnabled()) {
    toolCtx.stats.recordDetail(parsed?.server ?? server, tool);
  }
  const targetRoot = await checkMiddlewareRoot("ws_mcp_detail", server, root);
  if (targetRoot === undefined) {
    throw new Error(
      `ws_mcp_detail: server ${JSON.stringify(server)} 不属于当前工作空间 ${JSON.stringify(root)}；路由一致性校验失败（防跨空间串台）`,
    );
  }
  const unit = await toolCtx.mw.projectUnitFor(targetRoot);
  if (unit !== undefined) await waitForDiscovery(unit);
  return findToolDetail(toolCtx.mw.units, targetRoot, server, tool);
}

function buildDetailTool(toolCtx: MiddlewareToolContext): ToolDefinition {
  return {
    name: "ws_mcp_detail",
    description:
      "Query the exact parameter schema (inputSchema: properties/required/enum/description) of a single MCP tool by @<root>/<server> full name and bare tool name. Used before ws_mcp_call. Does not perform keyword search (use ws_mcp_list or ws_mcp_search to find tools).",
    parameters: {
      type: "object",
      properties: {
        server: {
          type: "string",
          description: "Required: @<root>/<server> full name (from ws_mcp_list / ws_mcp_search)",
        },
        tool: {
          type: "string",
          description: "Required: bare remote tool name (from ws_mcp_list / ws_mcp_search)",
        },
      },
      required: ["server", "tool"],
    },
    output: {
      schema: {
        type: "object",
        properties: {
          server: { type: "string" },
          tool: { type: "string" },
          description: { type: "string" },
          inputSchema: {},
          fresh: { type: "boolean" },
          disabled: { type: "boolean" },
        },
        required: ["server", "tool", "description", "inputSchema", "fresh"],
        additionalProperties: false,
      },
      render: renderDetailOutput,
    },
    isConcurrencySafe: () => true,
    execute: (args, exec) => executeDetail(toolCtx, args, exec),
  };
}

// ---------------------------------------------------------------------------
// 5. Pre-execute Guard
// ---------------------------------------------------------------------------

function handleCallGuard(args: unknown, mw: McpMiddleware): PreToolDecision | undefined {
  const {
    workspace: { parseFullServerName, fullServerName },
    pipeline: { isToolDenied, toolDisabledReason },
  } = injectPorts.get();
  const { server, tool } = parseCallParams(args);
  const parsed = parseFullServerName(server);
  if (parsed === undefined || parsed.server === "") return undefined;
  const serverKey = fullServerName(parsed.root, parsed.server);
  if (isToolDenied(mw.disabledTools, serverKey, tool)) {
    return { kind: "deny", reason: toolDisabledReason(serverKey, tool) };
  }
  return undefined;
}

/**
 * 注册名中段 → (root, 裸名) 的反查面。
 *
 * 为什么按入参递入而不是本域自己查：注册名自 #767 S1-4d 换引擎起是 `mcp__<id>__`，id 由
 * (root, name) 分配、只有持账本的一侧知道（池侧是单元表的 entry.id，直连侧是 manager 的
 * 直连账本）。本域若自己 import 那两个域就是新增跨域值边（I2① 硬红），故按调用点入参契约
 * 递进——与既有的 `resolveRoot` 同一形态。
 */
type ServerIdResolver = (id: string) => { root: string; server: string } | undefined;

/** 注册名 `mcp__<id>__<tool>` → (id 段, 工具裸名)；无 `__` 或空工具名 → undefined（不归本守卫管）。 */
export function splitRegisteredName(name: string): { segment: string; tool: string } | undefined {
  const rest = name.slice("mcp__".length);
  const separator = rest.indexOf("__");
  if (separator <= 0) return undefined;
  const tool = rest.slice(separator + 2);
  if (tool === "") return undefined;
  return { segment: rest.slice(0, separator), tool };
}

/**
 * id 反解（#767 S1-5b 裁定 AG③ / S1-4d 遗留缺口）：注册名中段是 (root, name) 分配的 id，
 * 不是裸服务器名——不反解就把它当 server 名查禁用表，工具级禁用对直呼路径**恒 miss**。
 * 反查不到时按裸名解释：未登记 id 的注册面（旧形态名、测试注入的假条目）口径不变。
 */
export async function resolveRegisteredTarget(
  agent: unknown,
  segment: string,
  resolveRoot: (agent: unknown) => Promise<string | undefined>,
  resolveServerId: ServerIdResolver | undefined,
): Promise<{ server: string; root: string | undefined }> {
  const resolved = resolveServerId?.(segment);
  return {
    server: resolved?.server ?? segment,
    root: resolved?.root ?? (await resolveRoot(agent)),
  };
}

/** @global 共享禁用记录命中判定（root 解析不出时的最宽可见面）。 */
export function globalScopeToolDisabled(
  disabledTools: DisabledToolsMap | undefined,
  server: string,
  tool: string,
): boolean {
  return disabledTools?.get(MIDDLEWARE_GLOBAL_ROOT)?.get(server)?.has(tool) === true;
}
async function handleDirectMcpGuard(
  name: string,
  agent: unknown,
  disabledTools: DisabledToolsMap | undefined,
  resolveRoot: (agent: unknown) => Promise<string | undefined>,
  resolveServerId?: ServerIdResolver,
): Promise<PreToolDecision | undefined> {
  const {
    workspace: { fullServerName },
    pipeline: { isToolDenied, toolDisabledReason },
  } = injectPorts.get();
  const split = splitRegisteredName(name);
  if (split === undefined) return undefined;
  const { segment, tool } = split;
  // B11（规格化不可逆；#903 B-M4 由 fail-open 改 fail-closed）：server/tool 名含连续
  // 双下划线时，第一个 `__` 分割无法唯一还原 (server, tool)（mcp__my__sv__t 既可能是
  // server="my"+tool="sv__t"，也可能是 server="my__sv"+tool="t"）——tool 段仍含 `__`
  // 即存在歧义。放行会让已禁用的含 __ 工具经直呼路径绕过禁用（dispatch 侧
  // normalizeToolName 对跨 server 前缀是 fail-closed，见 workspace/impl/full-name），
  // 故此处同样 fail-closed：拒绝并指往 ws_mcp_call（裸名确定性裁决，含 __ 工具经由
  // 该路径照常用）。映射表列入后续增强；不改 publicToolName/INVALID_NAME_CHARS
  // （防冲击官方 mcp__ 契约）。
  if (tool.includes("__")) {
    return {
      kind: "deny",
      reason:
        `工具注册名 ${JSON.stringify(name)} 含连续双下划线，无法唯一反解 (server, tool)；` +
        "请经 ws_mcp_call 用服务器裸名与工具裸名调用（该路径确定性裁决）",
    };
  }
  // id 反解（#767 S1-5b 裁定 AG③ / S1-4d 遗留缺口）：注册名中段是 (root, name) 分配的 id，
  // 不是裸服务器名——不反解就把它当 server 名查禁用表，工具级禁用对直呼路径**恒 miss**。
  // 反查不到时按裸名解释：未登记 id 的注册面（旧形态名、测试注入的假条目）口径不变。
  const { server, root } = await resolveRegisteredTarget(
    agent,
    segment,
    resolveRoot,
    resolveServerId,
  );
  if (root === undefined) {
    // 无法解析会话 root：按最宽可见范围放行（仅 @global 共享记录生效）。
    if (globalScopeToolDisabled(disabledTools, server, tool)) {
      return {
        kind: "deny",
        reason: toolDisabledReason(`@${MIDDLEWARE_GLOBAL_ROOT}/${server}`, tool),
      };
    }
    return undefined;
  }
  const serverKey = fullServerName(root, server);
  if (isToolDenied(disabledTools, serverKey, tool)) {
    return { kind: "deny", reason: toolDisabledReason(serverKey, tool) };
  }
  return undefined;
}

/**
 * 池侧的反查面：单元表的连接条目就是 id 的唯一事实源（`entry.id` 由装载返回写回）。
 * 跨 root 同名各有一条，故扫描必须遍历全部单元。
 */
function resolveServerIdFor(mw: McpMiddleware): ServerIdResolver {
  return (id: string) => {
    for (const unit of mw.units.values()) {
      for (const [name, entry] of unit.connections) {
        if (entry.id === id) return { root: unit.root, server: name };
      }
    }
    return undefined;
  };
}

/**
 * 本地自有 `mcp__` 注册名的裁决。
 *
 * 共存边界：只裁决本插件 own 集合里的注册名。官方/兄弟插件直接装载的
 * `mcp__<serverName>__<tool>` 不归本包管，必须原样放行（不 deny、不改名）。
 * 形状不良或 id 未登记的 mcp__ 同样不认领——它们不可能是本地安装的实例。
 *
 * @returns undefined 表示不认领（调用方直接 next），否则返回本包的裁决。
 */
async function ownedMcpNameDecision(
  name: string,
  agent: unknown,
  mw: McpMiddleware,
  resolveRoot: (agent: unknown) => Promise<string | undefined>,
  hostResolveServerId?: ServerIdResolver,
): Promise<PreToolDecision | undefined> {
  const registered = splitRegisteredName(name);
  if (registered === undefined || !mw.ownsServerId(registered.segment)) return undefined;
  // 直连账本优先、池侧兜底：project/off 下全局直连条目的 id 只在本层反查得到，
  // 而 all/project 的池条目只在单元表里。
  //
  // 顺序承重：**先前缀、后解析、最后兜底拒**。前缀命中即「这是内部注册名」，
  // 后面的解析只用来挑一条更具体的 deny 文案（工具级禁用 / 双下划线歧义），
  // 不再决定放行与否——因此哈希名、截断名、以及解析不出来的畸形名一律落到兜底拒，
  // 不依赖 splitRegisteredName 能否反解（RECON 绕过面：把反解改成 fail-open 即可
  // 复活直呼）。
  const poolResolve = resolveServerIdFor(mw);
  const decision = await handleDirectMcpGuard(
    name,
    agent,
    mw.disabledTools,
    resolveRoot,
    (id) => hostResolveServerId?.(id) ?? poolResolve(id),
  );
  if (decision !== undefined) return decision;
  return {
    kind: "deny",
    reason:
      `工具注册名 ${JSON.stringify(name)} 是内部标识，模型可见面只有 ws_mcp_search / ` +
      "ws_mcp_list / ws_mcp_detail / ws_mcp_call，不可直呼；" +
      "请经 ws_mcp_call 以服务器全名 + 工具裸名调用（同一次调用不要重试本条）",
  };
}

/** 判断一次 pre-execute 的 parent 是否指向本包在飞的转发执行（0.3 ToolCallParent.token）。 */
function isForwardedParent(parent: ToolExecution["parent"], mw: McpMiddleware): boolean {
  return parent !== undefined && parent.token !== undefined && mw.forwarding.has(parent.token);
}

/**
 * pre-execute 守卫的**唯一**注册点（#1014 B4）。
 *
 * 为什么曾是两个：历史上「模式为 off 时不建中间层实例」让本守卫无法保证挂载，于是另立一条
 * 与中间层实例解耦的独立注册路径（registerDirectMcpGuard）。单池化（#767 笔 1a）后中间层
 * 实例在 apply 完成后恒在，两条路径并存只剩代价：
 *  - 同一个 mcp__ 直呼会被**两个 handler 依次裁决**，豁免判据只有其中一个有（它读
 *    mw.forwarding）；翻转默认值时，缺豁免的那条会把自家转发打死；
 *  - 两条路径各自维护一份 mcp__ 裁决调用，随时会漂移。
 * 本函数把豁免、ws_mcp_call 参数禁用与 mcp__ 直呼裁决收在一个 handler 里：任一路径想改
 * 判定，只有这一处可改。
 */
function registerPreExecuteGuard(
  ctx: Context,
  mw: McpMiddleware,
  resolveRoot: (agent: unknown) => Promise<string | undefined>,
  /** 装配点给的直连账本反查（可选）；未命中回落池侧反查。 */
  hostResolveServerId?: ServerIdResolver,
): (() => void) | undefined {
  if (typeof ctx.on !== "function") return undefined;
  return ctx.on(
    "tools/pre-execute",
    async function (
      exec: Pick<ToolExecution, "name" | "arguments" | "agent" | "parent">,
      next: () => Promise<PreToolDecision>,
    ): Promise<PreToolDecision> {
      const name = exec?.name;
      if (typeof name !== "string" || name === "") return next();
      // 裁定 R/Z：判发起者不判名字。我方 dispatch 经公开 nested pipeline 转发出去的子调用，
      // 其 parent 就是外层 ws_mcp_call 的 token，派发前已登记进 mw.forwarding——这里必须在
      // 任何 mcp__ 解析与 B11 早返回**之前**放行：放行晚一步，阶段 3 的模型面收敛会把自家
      // 转发当成模型直呼误拒（RECON 反例 9）。集合判定即全部裁决，工具级禁用已在 dispatch
      // 侧按 isToolDenied 判过。
      //
      // 这个集合是 mcp__ 直呼**唯一**的放行位（#1014 B5 / I-E）：放行只认「parent 是
      // 飞行中的 ws_mcp_call token」，集合判定之外没有任何按名字或按 (root, server) 的
      // 旁路——那些键可重放，token 不可构造（宿主注册表赋予）。
      if (isForwardedParent(exec.parent, mw)) return next();
      if (name === "ws_mcp_call") {
        const decision = handleCallGuard(exec.arguments, mw);
        if (decision !== undefined) return decision;
        return next();
      }
      if (name.startsWith("mcp__")) {
        const decision = await ownedMcpNameDecision(
          name,
          exec.agent,
          mw,
          resolveRoot,
          hostResolveServerId,
        );
        return decision ?? next();
      }
      return next();
    },
  );
}

// ---------------------------------------------------------------------------
// 6. registerMiddlewareTools 入口函数
// ---------------------------------------------------------------------------

/**
 * 注册 ws_mcp_search / ws_mcp_call / ws_mcp_list / ws_mcp_detail 四个中间层工具。
 * @param ctx Cordis 宿主上下文。
 * @param mw 中间层实例。
 * @param resolveRoot 路由：exec.agent → 归一化项目根（agent-less → undefined）。
 * @param options 可选配置（支持传入自定义工具级禁用表）。
 *
 * 单池（#767 笔 1a）：不再接受模式入参——可见单元集合恒为「项目 root + @global」；
 * `ws_mcp_list` 的输出里没有模式字段（笔 2 随 `middleware` 配置键一并删除）。
 */
export function registerMiddlewareTools(
  ctx: Context,
  mw: McpMiddleware,
  resolveRoot: (agent: unknown) => Promise<string | undefined>,
  options: {
    /** 工具级禁用映射（root → server → Set<tool>）；缺省取 mw.disabledTools。 */
    disabledTools?: DisabledToolsMap;
    /** 可选调用统计收集器。 */
    stats?: McpStatsCollector;
    /**
     * id → (root, 裸名) 反查面（可选）。装配点递入 manager 账本的反查：只靠池侧反查
     * 会把 id 当裸名、工具级禁用对直呼路径恒 miss。
     * 给出时优先，未命中回落池侧反查（`resolveServerIdFor`）。
     */
    resolveServerId?: ServerIdResolver;
    /**
     * 外层 `ws_mcp_call` 注册超时（#935）：组合根按在用全量源现算（纯函数
     * `resolveMiddlewareCallTimeoutMs`）后递入。省略（旧调用点/夹具）时按空集回落
     * （缺省 15s + 25s 内部尾 = 40s），行为与旧缺省可调用性一致。
     */
    callTimeoutMs?: number;
  } = {},
  /**
   * 图片准入要用的宿主能力面（`faces.attachments` / `faces.models` 两条**晚读** thunk）。
   *
   * **为什么是 options 之后的第 5 个位置参数，而不是 options 袋里的一个键**：导出面快照按
   * 「顶层 `export declare` 块」比对，而块提取器在第一个深度 0 的 `}` 处截断（见
   * `registerDirectMcpGuard` 的同款说明）——#935 起袋里新增 `callTimeoutMs` 已 intentional
   * 更新基线一次，faces 仍保持位置参数、不再动声明块。省略时退化成纯诊断（不落图）。
   */
  faces?: ImageAdmissionFaces,
): () => void {
  const disposers: Array<() => void> = [];
  // 单一事实源：options 显式传入时同步到 mw（guard 与 callTool 同源，防漂移）。
  const disabledTools = options.disabledTools ?? mw.disabledTools;
  if (options.disabledTools !== undefined) mw.disabledTools = disabledTools;

  const toolCtx: MiddlewareToolContext = {
    mw,
    resolveRoot,
    stats: options.stats,
    projections: new WeakMap(),
    // faces 缺省：两条能力都取不到 → 图片面退化成诊断文本（与「宿主未挂附件库」同一条文案），
    // 不影响任何无图片的调用面。
    faces: faces ?? { attachments: () => undefined, models: () => undefined },
  };
  // 外层超时：调用方现算递入优先；省略时按空集回落（40s），旧调用点与夹具行为不变。
  const callTimeoutMs = options.callTimeoutMs ?? resolveMiddlewareCallTimeoutMs([]);
  const tools = [
    buildSearchTool(toolCtx),
    buildCallTool(toolCtx, callTimeoutMs),
    buildListTool(toolCtx),
    buildDetailTool(toolCtx),
  ];
  for (const tool of tools) {
    const untrack = trackToolRegistration(ctx, tool);
    try {
      const dispose = ctx.tools.register(tool);
      disposers.push(() => {
        untrack();
        dispose();
      });
    } catch (error) {
      untrack();
      throw error;
    }
  }

  const guardDispose = registerPreExecuteGuard(ctx, mw, resolveRoot, options.resolveServerId);
  if (guardDispose !== undefined) {
    disposers.push(guardDispose);
  }

  return () => {
    for (const dispose of disposers) dispose();
  };
}
