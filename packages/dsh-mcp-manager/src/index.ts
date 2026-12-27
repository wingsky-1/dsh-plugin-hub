/**
 * dsh-mcp-manager — 主机端（组合根）。
 *
 * 管理本机的 MCP（Model Context Protocol）服务器并桥接到 DSH：
 *  - 服务器配置持久化在本插件私有目录（路径与权限的单一事实源是 server/shared/paths.ts，
 *    版本化，原子写入）；
 *  - 连接与协议交官方 @deepseek-ai/dsh-mcp-client（经宿主 cordis loader 按包名装载，
 *    stdio / streamable-http 两种传输），本插件只留配置面与模型可见面；有界退避重连由
 *    官方插件承担（自研连接栈已随 #767 S1-5c 整体退役）；
 *  - 每个已连接服务器的工具以 mcp__<id>__<rawName> 注册进 ctx.tools（与官方 dsh-mcp-client
 *    的装载路径同形）；`id` 是本次装配按 (工作空间, 服务器名) 现分配的不透明短串，`/api/dsh-mcp/servers`
 *    的 summary.tools 才是注册名以外的裸名口径；
 *  - /api/dsh-mcp/* 路由（loopback-only）供 web GUI 分级展示、快速接入、粘贴
 *    mcpServers JSON 导入；
 *  - 零运行时依赖：官方客户端不随包分发（不经 import 值引用，避免打包副本），由宿主
 *    解析到 dsh 安装内的副本。
 *
 * 激活：安装进 profile（见 cordis.patch.yml 注释），重启一次 dsh web 后，侧边栏出现
 * 「MCP」入口。
 *
 * 结构：#767 W11a 起本文件是唯一的组合根与 apply 装配体——静态端口的模块求值期装配、
 * apply 主流程与配置解析、存量存储迁移的接线、包导出面与声明合并都在这里（原
 * src/bootstrap/** 六文件并入；src 顶层只允许 client / index.ts / server / shared 四项）。
 * 各落点域端口化之后才谈把它再拆出去。
 */

// 类型面加载（declare module 合并）：dsh-agent 注入 agent/* 事件（含 pre-step
// waterfall）、dsh-tools 注入 ctx.tools、dsh-system-prompt 注入 ctx.systemPrompt。
import type { PreStepDecision } from "@deepseek-ai/dsh-agent";
import type {} from "@deepseek-ai/dsh-system-prompt";
import type {} from "@deepseek-ai/dsh-tools";
import type { Context } from "@deepseek-ai/cordis";
import { dirname } from "node:path";
import { installSettingsNamespace } from "../../../shared/settings-namespace.js";
import {
  liveConnectionAdmission,
  liveConnectionPeerAdmission,
  sseData,
} from "../../../shared/host-utils.js";
import type { McpManagerService } from "./shared/interface.ts";
import { installOrchestrator, McpManager } from "./server/connection/orchestrator/interface.ts";
import * as apiApi from "./server/api/interface.ts";
import {
  makeEventsRouteWithAccess,
  makeHealthRouteWithAccess,
  makeRoutesWithAccess,
  uiConfigChangedFrame,
} from "./server/api/interface.ts";
import * as catalogApi from "./server/catalog/interface.ts";
import {
  DEFAULT_ANNOUNCE_CATALOG,
  DEFAULT_CATALOG_MAX_ENTRIES,
  resolveCatalogInjection,
} from "./server/catalog/interface.ts";
import type {
  CatalogAgent,
  CatalogDecision,
  CatalogMessage,
  SupervisorLite,
} from "./server/catalog/interface.ts";
import * as configModelApi from "./server/config/interface.ts";
import { Config } from "./server/config/interface.ts";
import * as dispatchApi from "./server/servers/dispatch/interface.ts";
import * as lifecycleApi from "./server/servers/lifecycle/interface.ts";
import {
  installLifecycle,
  mountLedger,
  releaseLifecycle,
} from "./server/servers/lifecycle/interface.ts";
import * as pipelineApi from "./server/pipeline/interface.ts";
import * as runtimeApi from "./server/connection/runtime/interface.ts";
import * as statsApi from "./server/stats/interface.ts";
import type { DebugConfig } from "./server/stats/interface.ts";
import * as storeApi from "./server/store/interface.ts";
import { defaultStorePath, McpStore } from "./server/store/interface.ts";
import {
  installInject,
  registerMiddlewareTools,
  resolveMiddlewareCallTimeoutMs,
} from "./server/inject/interface.ts";
import { installUpgrade, releaseUpgrade } from "./server/upgrade/interface.ts";
import * as upgradeApi from "./server/upgrade/interface.ts";
import { bindHost, type HostFaces } from "./server/shared/interface.ts";
import { startAgentVisibility } from "./server/visibility/interface.ts";
import { startSdkErasure } from "./server/erasure/interface.ts";
import { MCP_MANAGER_IDENTITY, SSE_FRAMES } from "./shared/interface.ts";
import type { McpServerSummary, SseFramePayload } from "./shared/interface.ts";
import { makeResolveRoot, makeServerIdTable } from "./server/workspace/interface.ts";
import * as workspaceApi from "./server/workspace/interface.ts";

// 目录域的静态端口装配。三组 Port 全是静态模块引用（不需要宿主 ctx 或配置），故写在入口
// 顶层、模块求值期写定。宿主能力（工具注册表读口 / 日志出口 / 落盘路径）不进端口：它们是本域
// 声明的入参契约，由 connection 在调用点构造递入（见 catalog/deps.ts 头注释）。实参必须是可解析
// 的对象字面量、键集与 catalog/deps.ts 的 CatalogDeps 严格相等——旧注入面门禁已随新 CI
// 对账强制；调用点必须落在入口，写在别处该对账会静默空转（附录 G·G20）。
catalogApi.installCatalog({ store: storeApi, connection: runtimeApi, workspace: workspaceApi });

// 执行管道域的静态端口装配。同上：实参必须是可解析的对象字面量、键集与 pipeline/deps.ts 的
// PipelineDeps 严格相等，且调用点必须落在入口（written elsewhere → 该对账静默空转，附录 G·G20）。
pipelineApi.installPipeline({ workspace: workspaceApi });

// 工具注册域的静态端口装配。同上：实参必须是可解析的对象字面量、键集与 inject/deps.ts 的
// InjectDeps 严格相等，且调用点必须落在入口（written elsewhere → 该对账静默空转，附录 G·G20）。
installInject({
  catalog: catalogApi,
  runtime: runtimeApi,
  pipeline: pipelineApi,
  workspace: workspaceApi,
});

// 连接编排子层的静态端口装配。同上：实参必须是可解析的对象字面量、键集与
// connection/orchestrator/deps.ts 的 OrchestratorDeps 严格相等，且调用点必须落在入口
// （written elsewhere → 该对账静默空转，附录 G·G20）。
installOrchestrator({
  catalog: catalogApi,
  configModel: configModelApi,
  configStore: storeApi,
  runtime: runtimeApi,
  lifecycle: lifecycleApi,
  pipeline: pipelineApi,
  stats: statsApi,
  workspace: workspaceApi,
  upgrade: upgradeApi,
});

// 连接运行时子层的静态端口装配。同上：实参必须是可解析的对象字面量、键集与
// connection/runtime/deps.ts 的 RuntimeDeps 严格相等，且调用点必须落在入口
// （written elsewhere → 该对账静默空转，附录 G·G20）。
runtimeApi.installRuntime({
  catalog: catalogApi,
  configEnv: configModelApi,
  dispatch: dispatchApi,
  lifecycle: lifecycleApi,
  pipeline: pipelineApi,
  workspace: workspaceApi,
});

// API 层域的静态端口装配。同上：实参必须是可解析的对象字面量、键集与 api/deps.ts 的
// ApiDeps 严格相等，且调用点必须落在入口（written elsewhere → 该对账静默空转，附录 G·G20）。
// 本域只接 workspace 与 config/model 两条 Port——对 manager 的结构参数消费没有 import 边，
// 命名能力对象不在 W10 的施工面（附录 G·G19；D.3·37），归后续刀。
apiApi.installApi({ workspace: workspaceApi, configModel: configModelApi });

/** 稳定的 cordis 插件名。 */
export const name = "mcp-manager";

/** 需要已初始化的工具注册表、web 服务器、提示词组装器与官方连接认证子服务。 */
// connection:authentication：非回环路由围栏调用官方 connection.admit()，Cordis 4.3
// 的 canonical 关联服务键（normalizeServiceName 规范为 `:` 形态）；要求调用方注入该
// 子服务，否则 admit 内部子服务访问抛错，已认证 LAN 请求误判 403。
export const inject = ["tools", "webServer", "systemPrompt", "connection:authentication"];

// 浮窗定位/层级/断点纯函数（shared/placement-math.ts 的 17 条）已退出包导出面（#875 M2c，
// 判据 (b) 能力内部的纯判定）：它们是客户端与宿主端共用的几何换算，不是本包对外承诺。
// 域门面保留为包内 seam，src/client 经 ../../shared/interface.ts 取用不经本入口。

// ------------------------------------------------------------ re-export
// 导出面与拆分前 lib/index.js 完全一致（smoke 验收契约）。

// 组合根装配体（apply 主流程 / 配置解析 / 运行期装配工厂 / 服务注入面 / 宣告文案与迁移接线）
// 在本文件内就地定义；导出面与拆分前逐字相同。

export const MCP_GUIDANCE =
  "dsh-mcp-manager is active: centrally manages MCP server connections without preset servers. MCP tools execute on real servers with inherited host permissions; results may contain sensitive data — explain and obtain user consent before write or sensitive operations. Terms like 'MCP / context server' refer to this plugin. Invocation rules:\n" +
  "- Project-level servers: search with `ws_mcp_search`, verify schema with `ws_mcp_detail` if uncertain, then invoke with `ws_mcp_call`. Do NOT call mcp__ prefixed tools directly. mcp__ tools are normally hidden from your tool list; if any mcp__ declarations transiently appear inside the SDK, treat them as hidden and keep routing through `ws_mcp_*`.\n" +
  "- Global servers: reach them the same way — `ws_mcp_call` addressed by full name `@global/<server>` (project-level servers use `@<root>/<server>`); read the full name from `ws_mcp_list` / `ws_mcp_search`. The `mcp__`-prefixed tools are normally not in your tool list and must never be called directly — a transient appearance inside SDK declarations during connection changes does not authorize direct calls.\n" +
  "- Do not retry a failing server tool more than twice.";

/** apply 顶层解析后的增强/开关配置集合。 */
interface ApplyOptions {
  enabled: boolean;
  announceToAgent: boolean;
  announceCatalog: boolean;
  catalogMaxEntries: number;
  debug: DebugConfig;
}

/** 解析 storePath（显式配置优先，回落默认路径）。 */
function resolveStorePath(config: Record<string, unknown> | undefined): string {
  return typeof config?.storePath === "string" && config.storePath !== ""
    ? config.storePath
    : defaultStorePath();
}

/** 解析 debug 配置。 */
export function resolveDebugConfig(
  config: Record<string, unknown> | undefined,
  settingsSource?: unknown,
): DebugConfig {
  const settings =
    typeof settingsSource === "object" && settingsSource !== null
      ? (settingsSource as Record<string, unknown>).debug
      : undefined;
  const rawDebug = (
    typeof settings === "object" && settings !== null ? settings : config?.debug
  ) as Record<string, unknown> | undefined;
  return {
    callStats: rawDebug?.callStats === true,
    statsFile: typeof rawDebug?.statsFile === "string" ? rawDebug.statsFile : "",
  };
}

/** 解析全部布尔/数值/策略配置（兜底链引用具名常量，单一事实源）。 */
function resolveApplyOptions(
  config: Record<string, unknown> | undefined,
  settingsSource?: unknown,
): ApplyOptions {
  const announceCatalog =
    (config?.announceCatalog as boolean | undefined) ?? DEFAULT_ANNOUNCE_CATALOG;
  const catalogMaxEntries =
    Number.isFinite(config?.catalogMaxEntries) && (config?.catalogMaxEntries as number) > 0
      ? Math.floor(config?.catalogMaxEntries as number)
      : DEFAULT_CATALOG_MAX_ENTRIES;
  return {
    enabled: config?.enabled !== false,
    announceToAgent: config?.announceToAgent !== false,
    announceCatalog,
    catalogMaxEntries,
    debug: resolveDebugConfig(config, settingsSource),
  };
}

/**
 * 插件行配置的宿主读面：Config schema 只开放 ui child，官方 ConfigForm 变更经既有
 * SSE events 通道广播一帧，客户端收到后重新 GET /api/dsh-mcp/config 就地更新浮窗位置。
 */
function installConfigSettings(
  ctx: Context,
  manager: McpManager,
  config: Record<string, unknown> | undefined,
  syncFromSettings: () => void,
): void {
  const broadcastUiConfigChanged = () => {
    // #515：广播收口到共享 hub（未创建 = 尚无 events 订阅，跳过）。
    manager.sseHub?.broadcast(uiConfigChangedFrame());
  };
  installSettingsNamespace(ctx, MCP_MANAGER_IDENTITY.settingsNamespace, Config, config ?? {}, {
    setSource: (source) => {
      manager.uiConfigSource = source as () => unknown;
    },
    onScope: (scope) => {
      const uiScope = scope as {
        update(patch: Record<string, unknown>): Promise<unknown>;
      };
      manager.uiUpdate = (patch) => uiScope.update(patch);
    },
    onChange: () => {
      broadcastUiConfigChanged();
      syncFromSettings();
    },
  });
}

/**
 * 读取本插件已经提供的核心化服务。`false` 表示服务缺席时不抛错——这是幂等短路的
 * 唯一探针：重载 / 重复 apply 时不能再建第二套 manager / 路由 / settings / watch。
 *
 * 只认本插件自己的 `wsMcpManager`。官方或兄弟插件的 `ctx.mcpManager` 不参与判定，
 * 本插件也**不**提供 `mcpManager` 别名（共存时两边各管各的服务名）。
 */
function existingMcpManagerService(ctx: Context): McpManagerService | undefined {
  if (typeof (ctx as unknown as { get?: unknown }).get !== "function") return undefined;
  try {
    return ctx.get(MCP_MANAGER_SERVICE, false) as McpManagerService | undefined;
  } catch {
    return undefined;
  }
}

/**
 * 向宿主容器提供核心化服务 `ctx.wsMcpManager`（供其他插件运行时注入/控制/查询
 * MCP 服务器）。提供时机由调用方保证（store.load 之后 manager 已就绪）；卸载
 * 由 mcp-manager 自身 dispose() 全量清理（含 runtime 条目与 supervisor）。
 * 兼容：fake ctx（单元测试 mock）可能无 provide / get，可选调用静默降级。
 *
 * 幂等：已存在同名服务即复用短路，不再覆盖或重建。本插件不提供 `mcpManager`
 * 别名，官方 `mcpManager` 被占用时既不冲突也不报错。
 *
 * 不修项备注（#770-14 低价值收尾，用户裁决）：#5 关闭理由与官方一致（URL 由用户 review，本处不写链）；
 * B1 按 YAGNI 保留双短路防风暴现状；contract-check 盲区与 zIndexBase 非本 issue 面，另开 issue 跟踪，本轮不修。
 */
function provideMcpManagerService(ctx: Context, manager: McpManager): void {
  if (existingMcpManagerService(ctx) !== undefined) return;
  if (typeof (ctx as unknown as { provide?: unknown }).provide !== "function") return;
  ctx.provide(MCP_MANAGER_SERVICE, {
    // 注入面（内存态不落盘，同名幂等；toolDefinitions 可选封装定义透传 supervisor）
    registerServer: (server: Record<string, unknown>) => manager.registerServer(server),
    unregisterServer: (name: string) => manager.unregisterServer(name),
    // 控制面（通用 MCP 生命周期：注册即连、注销即断的补充控制）
    connect: (name: string, scope?: string) => manager.connect(name, scope),
    disconnect: (name: string, scope?: string) => manager.disconnect(name, scope),
    reconnect: (name: string, scope?: string) => manager.reconnect(name, scope),
    // 查询面（服务状态感知：连接状态 / 工具列表 / 全量摘要）
    getStatus: (name: string) => {
      const servers = (manager.summary().servers ?? []) as Array<Record<string, unknown>>;
      const found = servers.find((s) => s.name === name);
      if (found === undefined) return undefined;
      // 豁免（#770-14 E）：manager.summary() 宽面 Record<string, unknown>，宿主类型未声明 servers 元素形状，经 unknown 中转收窄到 McpServerSummary；不断言改动、不重构类型。
      return found as unknown as McpServerSummary;
    },
    getTools: (name: string) => {
      // 契约（#382 F4 / M5 = A）：getTools 返回**注册名**（mcp__<id>__<tool> 前缀，`id` 不透明，
      // 与 ctx.tools 注册表一致）；summary().tools 返回**裸名**（展示/禁用表
      // 键口径）。消费方按需自取，勿混用两套键。
      //
      // 单池（#767 笔 1a）：数据源从旧直连账本的 supervisor.toolMeta 换成连接池单元表
      // （manager.registeredToolsFor 经单元条目的 id 读注册面）——旧数据源只由直连路径
      // 填充，被中间层接管的服务器恒返回 []（既有缺陷 A13/B6）。
      return manager.registeredToolsFor(name);
    },
    // 豁免（#770-14 E）：同上，summary() 宽面经 unknown 中转到 McpServerSummary[]；不断言改动、不重构类型。
    list: () => (manager.summary().servers ?? []) as unknown as McpServerSummary[],
  });
}

/**
 * 外层超时源收集（#935）：`mw.units` 全 root（含 `@global`）连接条目的
 * `server.toolCallTimeoutMs` + `manager.runtimeRegistry` 内存注入项的同字段（#413
 * 封装定义等运行时注入不落盘：单元未建或已拆时只有这里能见到它）。原值直递（含缺席
 * `undefined`），缺省与非法值由纯函数统一按 15s 计；跨 root 同名各算一条，max 语义下重复无害。
 */
function collectCallTimeoutSources(
  manager: McpManager,
  mw: InstanceType<typeof runtimeApi.McpMiddleware>,
): Array<number | undefined> {
  const sources: Array<number | undefined> = [];
  for (const unit of mw.units.values()) {
    for (const entry of unit.connections.values()) {
      sources.push(entry.server.toolCallTimeoutMs);
    }
  }
  for (const server of manager.runtimeRegistry.values()) {
    sources.push(server.toolCallTimeoutMs);
  }
  return sources;
}

/**
 * 中间层工具（ws_mcp_*）+ pre-execute 守卫的一次性注册。
 *
 * #1014 B4：此前这里注册**两个** pre-execute 守卫——registerMiddlewareTools 内的那条，
 * 与与中间层实例解耦的 registerDirectMcpGuard。两者都裁决 mcp__ 直呼，但只有前者带
 * 我方转发的豁免判据（读 mw.forwarding）。现在守卫只有一条注册路径，豁免、ws_mcp_call
 * 参数禁用与 mcp__ 裁决收在同一 handler 里；`resolveServerId` 仍按入参递入，域间不加值边。
 *
 * 独立守卫退役后，"mcp__ 直呼即使中间层实例缺席也要拦"这一性质改由「实例缺席即无转发、
 * 直呼照常裁决」保证：豁免只在 mw.forwarding 命中时生效，实例不在场时集合为空，直呼
 * 走与此前独立守卫相同的禁用判定路径。
 *
 * 单池（#767 笔 1a）：中间层实例与 ws_mcp_* 无条件装配——apply 完成后实例恒在。
 * 外层超时（#935）：注册时按全量源现算 max + 25s 内部尾经 options.callTimeoutMs 递入；
 * 后续变更由 assemble 内的 refreshCallTimeout 追（dispose + 重注册，见该处注释）。
 */
function registerMiddlewareAndGuard(
  ctx: Context,
  manager: McpManager,
  mw: InstanceType<typeof runtimeApi.McpMiddleware>,
  resolveRoot: (agent: unknown) => Promise<string | undefined>,
  /** 宿主能力面；省略（旧调用点/夹具）时图片面退化成纯诊断，不影响其余行为。 */
  faces: HostFaces | undefined,
): () => void {
  const resolveServerId = (id: string) => manager.serverNameForId(id);
  const callTimeoutMs = resolveMiddlewareCallTimeoutMs(collectCallTimeoutSources(manager, mw));
  const disposeTools = registerMiddlewareTools(
    ctx,
    mw,
    resolveRoot,
    {
      disabledTools: manager.disabledTools,
      stats: manager.stats,
      resolveServerId,
      callTimeoutMs,
    },
    // 图片准入的两条晚读 thunk（第 5 个位置参数：options 袋里加键会改导出面声明块）。
    faces === undefined ? undefined : { attachments: faces.attachments, models: faces.models },
  );
  return () => {
    disposeTools();
  };
}

/**
 * L1 能力目录注入（history-based 去重，仿 dsh-tool-skill catalog）：
 * 决策逻辑在 resolveCatalogInjection（纯函数，可单测）。
 */
function registerCatalogInjection(
  ctx: Context,
  manager: McpManager,
  catalogMaxEntries: number,
  /** 活动工作目录读取面（#1137 语义 A）：目录数据源跟随会话**活动**目录，不是 header.cwd。 */
  activeDirectory: (session: unknown) => string | undefined,
): () => void {
  // 官方强类型 payload：PreStepDecision waterfall（{kind:'reject'}|{kind:'enter';messages}）。
  // 目录决策逻辑在纯函数 resolveCatalogInjection（自建 CatalogDecision 宽面，
  // 可单测），此处仅做边界收窄/放宽。
  return ctx.on("agent/pre-step", async ({ agent, messages, signal }, next) => {
    const decision = await next();
    signal.throwIfAborted();
    // 目录数据源按会话**活动**目录计算（工作区缓存），不跟随 host 的"当前工作区"
    // 实时状态——切换目录不改变本会话目录集合，MCP 没变化就不重复注入。
    //
    // #1137 语义 A：这里原先读 header.cwd（创建目录），会话内切过目录后注入的目录会停在旧项目。
    // 改读活动目录；取不到（服务缺席/未记录/非法）时传 undefined，让 manager 侧走
    // 「无项目根 → 仅全局目录」既有分支，而不是回退 header.cwd。
    const activeCwd =
      agent === undefined || agent === null ? undefined : activeDirectory(agent.session);
    const supervisors = await manager.catalogServersFor(activeCwd);
    // #569：合成注入端目录缓存视图（B 起步 + 中间层 per-root 目录覆盖 +
    // 磁盘 last-good 兜底）。manager.catalogCache 是 supervisor（直呼）路径的
    // 摘要缓存；middleware 模式下其采集的工具目录注入端此前读不到——视图把
    // 两套数据源收口为一个 CatalogCache 形态，公共函数签名不变。
    const catalogView = await manager.catalogViewFor(activeCwd, supervisors);
    // 边界放宽：纯函数吃自建宽面 CatalogDecision，返回值即本轮 PreStepDecision
    return resolveCatalogInjection(
      decision as unknown as CatalogDecision,
      messages as CatalogMessage[],
      supervisors as Map<string, SupervisorLite>,
      catalogMaxEntries,
      catalogView,
      agent as unknown as CatalogAgent | undefined,
    ) as unknown as PreStepDecision;
  });
}

/**
 * 注册 /api/dsh-mcp/* 路由 + SSE 状态广播接线。
 * 状态变化 → 广播 SSE 帧（hub 在 makeEventsRoute 中惰性创建，#515）。
 */
function setupRoutesAndBroadcast(ctx: Context, manager: McpManager): () => void {
  // 两类源都只闭包 Context；每次请求/连接现取 ctx.connection，不缓存 service。
  const remoteAdmission = liveConnectionAdmission(ctx);
  const remotePeerAdmission = liveConnectionPeerAdmission(ctx);
  const routes = makeRoutesWithAccess(manager, undefined, { remoteAdmission });
  const eventsRoute = makeEventsRouteWithAccess(manager, { remotePeerAdmission });
  const healthRoute = makeHealthRouteWithAccess(manager, { remoteAdmission });
  const disposers = [...routes, eventsRoute, healthRoute].map((route) =>
    ctx.webServer.register(route),
  );
  const unsubscribeStatus = manager.onStatus(() => {
    manager.sseHub?.broadcast(sseData({ type: SSE_FRAMES.summary } satisfies SseFramePayload));
  });
  return () => {
    unsubscribeStatus();
    for (const dispose of disposers) dispose();
    // #515：hub.dispose() 统一停心跳 + destroy 全部连接（幂等，不依赖
    // close 事件异步时序）；取代旧 sseHeartbeatCleanups 逐连接清理。
    manager.sseHub?.dispose();
    manager.sseHub = undefined;
  };
}

/**
 * 变更点驱动（#111）：fs.watch 监听全局与当前项目 mcp.json 配置目录，
 * 外部编辑/落盘 → 防重入 reconcile（运行中排队补跑）。取代 mtime 轮询。
 */
async function setupConfigWatchersAsync(manager: McpManager): Promise<() => void> {
  try {
    const fs = await import("node:fs");
    const watchers: Array<{ close(): void }> = [];
    const watched = new Set<string>();
    const watchConfig = (dir: string) => {
      if (watched.has(dir)) return;
      watched.add(dir);
      let busy = false;
      let rerun = false;
      const run = () => {
        if (busy) {
          rerun = true;
          return;
        }
        busy = true;
        void (async () => {
          try {
            await manager.refreshFromDisk();
          } finally {
            busy = false;
            if (rerun) {
              rerun = false;
              run();
            }
          }
        })();
      };
      try {
        const watcher = fs.watch(dir, { persistent: false }, () => run());
        // 目录被删/重命名等场景 FSWatcher 会 emit error；无监听器会抛
        // uncaught exception 崩溃宿主进程（P1 修复）。
        watcher.on("error", () => {
          // 目录消失/权限变化：移除 watcher（配置写路径仍会 reconcile）。
          const index = watchers.indexOf(watcher);
          if (index >= 0) watchers.splice(index, 1);
          try {
            watcher.close();
          } catch {
            // 已关闭
          }
        });
        watchers.push(watcher);
      } catch {
        // watch 不可用（某些平台/只读目录）：降级无 watcher（写路径仍会 reconcile）。
      }
    };
    watchConfig(dirname(manager.store.path));
    if (manager.projectStore !== undefined) watchConfig(dirname(manager.projectStore.path));
    // 会话切换时项目 store 变化 → 重新挂 watcher。
    const unwatchProject = manager.onStatus(() => {
      if (manager.projectStore !== undefined) watchConfig(dirname(manager.projectStore.path));
    });
    return () => {
      unwatchProject();
      for (const watcher of watchers.splice(0)) {
        try {
          watcher.close();
        } catch {
          // 已关闭
        }
      }
    };
  } catch {
    // fs.watch 不可用：保持既有行为（写路径仍会 reconcile）。
    return () => {};
  }
}

/**
 * 只读的「显式键」解析：upgrade 域判「用户是否接管了落点」要的是用户真的写进配置的原始值，
 * 不是解析后的生效路径。未配置时生效路径恰好是待迁移的旧默认落点（resolveStorePath 的回落），
 * 照生效值判会把每一次默认安装都当成「用户接管了路径」→ 迁移整段跳过、刻度照常推进，表现为
 * 静默丢用户配置。故这里只读键、不回落默认值（空串 = 未配置）。
 */
function explicitConfigPaths(config: Record<string, unknown> | undefined): {
  storePath: string;
  statsFile: string;
} {
  const debug =
    typeof config?.debug === "object" && config.debug !== null
      ? (config.debug as Record<string, unknown>)
      : undefined;
  return {
    storePath: typeof config?.storePath === "string" ? config.storePath : "",
    statsFile: typeof debug?.statsFile === "string" ? debug.statsFile : "",
  };
}

/**
 * MCP 能力宣告在系统提示中的排序位置：紧随部署 persona 之后、计划策略之前
 * （官方 SECTION_ORDERS 里 DEPLOYMENT_PERSONA_PREFIX=0 与 PLAN_POLICY=500 之间）。
 *
 * 不写成 getSectionOrder() 派生：0.1.5 把 HARNESS_SOURCE/WEB_SURFACE 从 -900/-800
 * 移到 10000/10100（官方对提示词整体重排），本段落与相邻段的相对位置不受影响，
 * 派生只多一层运行时依赖与失败面；改由 smoke 的分节顺序断言锁定区间。
 */
export const MCP_SECTION_ORDER = 160;

/** enabled 分支装配产物（disposer 集合，顶层 effect 统一收口）。 */
interface EnabledRuntimeDisposers {
  // ctx.effect 的 disposer 是异步签名（Disposable<Promise<void>>，见 cordis fiber 类型），
  // 路由清理正来自它。声明成 `() => void` 会让类型与事实不符，并把异步性藏到调用点看不见
  // （#764 的三条类型感知规则正是抓这类「签名撒谎」）。
  disposeRoutes: () => void | Promise<void>;
  disposeSection: () => void;
  disposeInjection: () => void;
  disposeMiddleware: () => void;
  /** 模型可见面隐藏（#767 笔 1b 交付物 A）：撤掉每个 agent 上那条 restrict 并摘监听。 */
  disposeVisibility: () => void;
  /** 装配侧兜底擦除（#922 伴随项 E）：摘组装监听，计数器随域一起释放。 */
  disposeErasure: () => void;
  /** 目录失效消费（#1014 B7b）：摘 tools/change 监听。 */
  disposeCatalogInvalidation: () => void;
  watchCleanup: () => void;
}

/**
 * 挂载 MCP 管理器：加载存储、启动已启用服务器、注册路由与提示词。
 * @param {import("@deepseek-ai/cordis").Context} ctx - 宿主插件上下文。
 * @param config 解析后的插件配置。
 */
export async function apply(
  ctx: Context,
  config: Record<string, unknown> | undefined,
): Promise<void> {
  // #1196：重复 apply 复用已提供的服务，不重建 manager / 路由 / settings / watch。
  // 判定必须在任何存储迁移与装配之前；只认本插件自己的服务名。
  if (existingMcpManagerService(ctx) !== undefined) return;
  const options = resolveApplyOptions(config);

  // 装配顺序（§十二 接线顺序约束）：存量存储迁移必须在任何读存储的域之前跑完——先建存储再
  // 迁移，各域会读到旧布局（旧文件那时已被归档，读到的是空盘）。链是异步的，不 await 就等于
  // 没有顺序保证。
  //
  // 装配前先复位单例标记：apply 在同一进程里会被多次调用（宿主重载插件；测试对多个假宿主各
  // apply 一次），而 upgrade 域的标记是进程级的；链本身幂等（归档名固定、目标存在即不覆盖），
  // 重跑不累积。真正的双重装配仍由 installUpgrade 自己的标记在直接调用面上兜住。
  const explicitPaths = explicitConfigPaths(config);
  releaseUpgrade();
  await installUpgrade({
    logger: ctx.logger,
    storePath: explicitPaths.storePath,
  });

  // 装载生命周期域的接线（#767 S1-4c）。为什么在 apply 里而不是模块求值期：本域要的 loader 是
  // **宿主服务**（官方 loader 包不在 catalog、类型面取不到，只能经 ctx.get 现取），静态模块引用
  // 给不出来。bindHost 交付的是能力转发（不是装配期快照），loader.load 到调用时才向宿主取服务。
  //
  // 先 release 再 install：apply 在同一进程里会被多次调用（宿主重载插件、测试对多个假宿主各
  // apply 一次），而域内的装配标记是进程级的；不先复位，第二次装配会当场抛。
  //
  // id 表（(scope,name)→注册名）由组合根建立、随装配一起换代：它是 workspace 域的工厂产物
  // （767-v6-STAGED-PLAN §2.6 裁定 B），而实例的生命周期属于装配——表是纯内存态、不进任何
  // 持久化键，换一次装配就换一批 id 不牵动用户配置。
  const host = bindHost(ctx);
  const serverIds = makeServerIdTable();
  releaseLifecycle();
  installLifecycle({
    loader: host.loader,
    tools: host.tools,
    pipeline: pipelineApi,
    workspace: serverIds,
    config: configModelApi,
    logs: host.logs,
  });

  const store = new McpStore(resolveStorePath(config));
  await store.load();
  const manager = new McpManager(ctx, store);

  // 核心化服务（官方 storageDomain 模式）：对外暴露 ctx.wsMcpManager（见本文件的 provideMcpManagerService）。
  provideMcpManagerService(ctx, manager);

  // settings 命名空间合并面 → 运行时同步（debug/stats）。
  // 此同步函数在 settings onChange（运行期变更）与启动兜底（enabled 分支内）
  // 两处调用：前者覆盖运行期变更，后者覆盖启动时 settings 已就绪的场景。
  // #767 笔 2：原来的「中间层模式同步」整段随 `middleware` 键删除。
  const syncFromSettings = (): void => {
    const source = manager.uiConfigSource();
    const debugCfg = resolveDebugConfig(config, source);
    manager.stats.configure({
      enabled: debugCfg.callStats,
      filePath: debugCfg.statsFile || undefined,
      logger: manager.logger,
    });
  };
  installConfigSettings(ctx, manager, config, syncFromSettings);

  // 初始化 stats 配置
  manager.stats.configure({
    enabled: options.debug.callStats,
    filePath: options.debug.statsFile || undefined,
    logger: manager.logger,
  });

  let runtime: EnabledRuntimeDisposers = {
    disposeRoutes: () => {},
    disposeSection: () => {},
    disposeInjection: () => {},
    disposeMiddleware: () => {},
    disposeVisibility: () => {},
    disposeErasure: () => {},
    disposeCatalogInvalidation: () => {},
    watchCleanup: () => {},
  };

  if (options.enabled) {
    runtime = await assembleEnabledRuntime(ctx, manager, options, syncFromSettings, host);
  }

  ctx.effect(
    () => () => {
      runtime.disposeInjection();
      runtime.disposeSection();
      // 显式不等待：本清理面是同步语义（其余 disposer 同步），路由清理的异步性由类型写明，
      // 不在卸载路径上引入等待点。
      void runtime.disposeRoutes();
      runtime.disposeMiddleware();
      runtime.disposeVisibility();
      runtime.disposeErasure();
      runtime.disposeCatalogInvalidation();
      runtime.watchCleanup();
      void manager.dispose();
      // 装载账本只发起 dispose、不等结算（官方 dispose 会等在途首连，挂死的服务器能把它拖到
      // SDK 的 60s 超时），故这里单独排空一次；错因降到日志：卸载路径上抛错只会盖掉首因。
      releaseLifecycle();
      void mountLedger.flushDisposals().catch((error: unknown) => {
        ctx.logger.warn(`dsh-mcp-manager: flush loader disposals failed: ${String(error)}`);
      });
      // 逆序释放：upgrade 是第一个装配的域，故最后复位它的标记。
      releaseUpgrade();
    },
    "dsh-mcp-manager: dispose",
  );
}

/** enabled 分支装配（中间层 / 启动 / catalog / 路由 / watchers / 提示词）。 */
async function assembleEnabledRuntime(
  ctx: Context,
  manager: McpManager,
  options: {
    announceCatalog: boolean;
    announceToAgent: boolean;
    catalogMaxEntries: number;
  },
  syncFromSettings: () => void,
  /** 组合根收窄后的宿主能力面（bindHost 的产物）：图片准入与模型可见面隐藏的取数口。 */
  faces: HostFaces,
): Promise<EnabledRuntimeDisposers> {
  // F3（#382）：中间层初始化提前到 startAll 之前（防「先建后停」竞态，详见
  // 本文件运行期装配段的注释）。
  // 活动工作目录读取面（#1137 语义 A）：late-read thunk 现取，服务缺席即 fail-closed。
  const activeDirectory = faces.workingDirectory();
  const resolveRoot = makeResolveRoot(manager, activeDirectory);
  let currentMiddlewareDispose = () => {};
  // 禁用表不在此预载：守卫读到的是 init 后的唯一引用（先 init 后注册，预载值恒被替换、零引用）。
  // init 失败即 apply 中止——不存在“实例缺席但守卫存活”的中间态需要保数据源（#392 遗留⑤：
  // initMiddleware 重置 maps 后重抛，this.middleware 保持未赋值，见 manager.ts initMiddleware）。
  // 中间层实例 + ws_mcp_* 无条件装配（单池后它是唯一连接路径）。
  const mw = await manager.initMiddleware();
  // 外层超时基线（#935）：注册时刻全量源的 max；后续变更由 refreshCallTimeout 追。
  let currentCallTimeoutMs = resolveMiddlewareCallTimeoutMs(collectCallTimeoutSources(manager, mw));
  currentMiddlewareDispose = registerMiddlewareAndGuard(ctx, manager, mw, resolveRoot, faces);
  // 卸载后冻结：refresh 与方法织入在卸载后恒为 no-op（dispose 闭包内复位，见本函数末尾）。
  let callTimeoutWatched = true;
  /**
   * 外层超时刷新（#935）：超时源变更后重算，变了才 dispose + 按新 max 重注册。
   *
   * 为什么是 dispose + 重注册而不是原地改值：宿主工具注册表只有 `register` /
   * 自有注册账本查询两样（`ToolsPort` 见 server/shared/host-faces.ts），没有改已注册定义
   * `timeoutMs` 的口——旧值改不动，只能重建。
   *
   * 缺席窗口与在飞调用：外层超时是注册时刻快照语义——已派发的在飞调用按旧快照的
   * `timeoutMs` 结算，不受重建影响；dispose 与重注册之间新到的 `ws_mcp_call` 会命中
   * 「未知工具」（窗口内仅此一种失败形态，重试即恢复）。
   */
  const refreshCallTimeout = (): void => {
    if (!callTimeoutWatched) return;
    const next = resolveMiddlewareCallTimeoutMs(collectCallTimeoutSources(manager, mw));
    if (next === currentCallTimeoutMs) return;
    currentCallTimeoutMs = next;
    currentMiddlewareDispose();
    currentMiddlewareDispose = registerMiddlewareAndGuard(ctx, manager, mw, resolveRoot, faces);
  };
  // 超时源变更织入：orchestrator/runtime 域不得反向依赖 inject 域（I2①），刷新只能落
  // 在同时持有两边实例的组合根。覆盖 add / update / remove / registerServer /
  // unregisterServer（async：结算成功后刷，失败抛错不刷——配置没变）与 start、
  // mw.evictIfNeeded（sync：调用后即刷）。start 是 fire-and-forget，建连落地的异步
  // 部分由下面的 onStatus 订阅补（装载结算必经 emitStatus）。
  {
    const origAdd = manager.add.bind(manager);
    manager.add = (async (...args: Parameters<typeof manager.add>) => {
      const created = await origAdd(...args);
      refreshCallTimeout();
      return created;
    }) as typeof manager.add;
    const origUpdate = manager.update.bind(manager);
    manager.update = (async (...args: Parameters<typeof manager.update>) => {
      const updated = await origUpdate(...args);
      refreshCallTimeout();
      return updated;
    }) as typeof manager.update;
    const origRemove = manager.remove.bind(manager);
    manager.remove = (async (...args: Parameters<typeof manager.remove>) => {
      await origRemove(...args);
      refreshCallTimeout();
    }) as typeof manager.remove;
    const origRegisterServer = manager.registerServer.bind(manager);
    manager.registerServer = (async (...args: Parameters<typeof manager.registerServer>) => {
      const result = await origRegisterServer(...args);
      refreshCallTimeout();
      return result;
    }) as typeof manager.registerServer;
    const origUnregisterServer = manager.unregisterServer.bind(manager);
    manager.unregisterServer = (async (...args: Parameters<typeof manager.unregisterServer>) => {
      await origUnregisterServer(...args);
      refreshCallTimeout();
    }) as typeof manager.unregisterServer;
    const origStart = manager.start.bind(manager);
    manager.start = ((...args: Parameters<typeof manager.start>) => {
      origStart(...args);
      refreshCallTimeout();
    }) as typeof manager.start;
    const origEvict = mw.evictIfNeeded.bind(mw);
    mw.evictIfNeeded = ((...args: Parameters<typeof mw.evictIfNeeded>) => {
      origEvict(...args);
      refreshCallTimeout();
    }) as typeof mw.evictIfNeeded;
  }
  // 异步落地兜底：建连/拆连/重连结算是异步的，落定必经 emitStatus；无变更时只是活表
  // 扫描 + 比较，不重注册。退订随 disposeMiddleware（见本函数末尾）。
  const timeoutStatusUnsub = manager.onStatus(() => {
    refreshCallTimeout();
  });

  // 交付物 A（#767 笔 1b）：把 mcp__* 从每个 agent 的模型视野摘掉。**必须在 startAll 之前**——
  // 连接（以及工具注册）发生在 startAll 期间：先挂隐藏面，初始 reconcile 才能覆盖已 live 的
  // agent，startAll 期间新注册的 mcp__* 再经 tools/change 收敛（restriction 是调用时刻快照，
  // 后注册的名字不在旧快照里）。units 与自有注册账本都是活引用，域每次现算名单。
  const disposeVisibility = startAgentVisibility({
    events: faces.events,
    isOwnedServerId: (id) => mw.ownsServerId(id),
    registeredNames: () =>
      faces.tools
        .registered()
        .map((schema) => schema.name)
        .filter((name): name is string => typeof name === "string"),
    logger: faces.logger,
  });

  // 伴随项 E（#922）：装配侧兜底擦除——visibility 的 deny 在连接翻转期必有窗口，
  // 本监听对下游 tools:sdk 段做声明级擦除并记数告警，不修窗口本身（根因归方案 B）。
  // 宿主事件表无本事件的类型印记时随 tsc 报错显形，不在此预支断言。
  const disposeErasure = startSdkErasure({
    assemble: {
      onAssemble: (handler) => ctx.on("system-prompt/assemble", handler),
    },
    logger: faces.logger,
  });

  // #1014 B7b：目录失效消费口。宿主 tools/change 无载荷，且本包 visibility 的 restrict
  // 自身也会发它——所以重投影按 server diff 逐台判定（reprojectCatalogs 内），不做全量刷新。
  // 必须挂在 startAll **之前**：startAll 期间的注册才不会被漏掉。
  const disposeCatalogInvalidation = faces.events.onToolsChange(() => {
    void mw.reprojectCatalogs().catch((error: unknown) => {
      faces.logger.warn(`dsh-mcp-manager: catalog reprojection failed: ${String(error)}`);
    });
  });

  await manager.startAll();
  await manager.loadCatalogCache();
  manager.reconcileServers();
  manager.logger.info(
    "dsh-mcp-manager: middleware assembled (single pool, all servers via middleware)",
  );

  // 启动阶段把 settings 合并面的 debug/stats 同步到运行时（兜底）。
  syncFromSettings();

  let disposeInjection = () => {};
  if (options.announceCatalog) {
    disposeInjection = registerCatalogInjection(
      ctx,
      manager,
      options.catalogMaxEntries,
      // 同一次装配内与 resolveRoot 共用同一个读取面（口径必须一致，否则目录注入与
      // 工具路由会在「活动目录缺失」时给出两套答案）。缺席时退化为无活动目录的闭包。
      activeDirectory ?? (() => undefined),
    );
  }

  const disposeRoutes = ctx.effect(
    () => setupRoutesAndBroadcast(ctx, manager),
    "dsh-mcp-manager: routes",
  );
  const watchCleanup = await setupConfigWatchersAsync(manager);

  let disposeSection = () => {};
  if (options.announceToAgent) {
    // 官方 SystemPrompt.section(opts) 签名（PromptSection）；此处传参满足其形状，
    // 经 unknown 中转以维持局部最小面写法。
    disposeSection = (
      ctx.systemPrompt as unknown as { section(opts: Record<string, unknown>): () => void }
    ).section({
      name: "plugin:dsh-mcp-manager",
      order: MCP_SECTION_ORDER,
      text: MCP_GUIDANCE,
    });
  }

  return {
    disposeRoutes,
    disposeSection,
    disposeInjection,
    // 闭包读当前值：refresh 重建后卸载必须拆最新一次注册（值捕获会漏拆）；同时退订
    // 超时订阅并冻结后续刷新（防卸载后方法织入复活注册）。
    disposeMiddleware: () => {
      callTimeoutWatched = false;
      timeoutStatusUnsub();
      currentMiddlewareDispose();
    },
    disposeVisibility,
    disposeErasure,
    disposeCatalogInvalidation,
    watchCleanup,
  };
}

// 插件 Config schema 与配置归一化（类型自 types.ts 取）
// panelTopForAnchor（几何纯判定）与 expandEnv（${ENV} 预展开步骤）按 (b)(c) 退出导出面：
// 前者是跨端共用的定位换算，后者是配置写入通道的实现步骤，产出物 DEFAULT_UI_CONFIG /
// normalizeUiConfig / buildConfigUiPatch 才是配置面。
export {
  DEFAULT_UI_CONFIG,
  normalizeUiConfig,
  buildConfigUiPatch,
  Config,
} from "./server/config/interface.ts";
export type { UiPlacementConfig } from "./server/config/interface.ts";
export type { ClientUiConfig } from "./shared/interface.ts";

// 管理器 / 连接域（orchestrator+runtime：#664 阶段 6 集中搬移完成）。runtime 的值面自 W10 起
// 直接取自子层门面——connection/interface.ts 只留类型出口，不再转发值符号。
// #875 M2c：McpManager / McpMiddleware 两个句柄类与 10 条超时/截断档位常量按 (b) 退出导出面
// （判据 R1：本包 12 个域门面的首句全是 seam 陈述，无一命名对外承诺，故不满足 (a) 的前置）。
// 对外能力仍经 ctx.wsMcpManager 服务面（见本文件 provideMcpManagerService）与 official 协议栈。
export {
  DEFAULT_TOOL_CALL_TIMEOUT_MS,
  publicToolName,
} from "./server/connection/runtime/interface.ts";
// 工作空间路由域（项目根发现 / 全名解析 / scope / 模式归一化；阶段 4 成形）
// #875 M2c：findProjectRoot / normalizedProjectRoot / fullServerName / parseFullServerName /
// normalizeToolName 按 (b) 退出——项目根发现与全名解析是 workspace 域内部的路由实现步骤。
export { makeResolveRoot } from "./server/workspace/interface.ts";
// 执行管道域（两路径同构纯函数族；#664 阶段 2）
// #875 M2c：8 条纯函数与 2 个中间态类型按 (b) 退出——两路径同构的参数归一 / 消息提取 /
// 禁用判定 / 超时包装 / 结果投影是管道内部的实现步骤。createRedactor 保留：它是 (d4)
// 经 ctx.tools 注册工具返回的脱敏器工厂（登记文件列了产出点），契约面。
export { createRedactor } from "./server/pipeline/interface.ts";
// 核心化 service（官方 storageDomain 模式）：ctx.wsMcpManager 类型面 + 声明合并。
// 仅类型导出（无副作用导入）：消费方 import 类型时 tsc 会解析 shared 门面，
// 入口的 declare module 合并自动生效；副作用导入会让 stryker sandbox 解析
// src/service.js 失败（sandbox 只有 .ts），也避免 .d.ts 里残留 .ts 引用。
export type { McpManagerServerInput, McpManagerService } from "./shared/interface.ts";

/**
 * 服务名：本插件对兄弟插件开放的 ABI。声明合并的键与 provide 调用都引用它，而不是各写一遍
 * 字面量——两处字面量在改名时只会有一处被改到，而症状（消费方 `ctx.get` 拿到空）出现在别的
 * 插件里。名字的所有权在提供方（本文件的 provideMcpManagerService）；service-contract.test.ts
 * 的源文本 marker 与它同源。
 *
 * 它不进包导出面：入口对外只有声明合并本身，常量不外放。
 */
const MCP_MANAGER_SERVICE = "wsMcpManager" as const;

/**
 * 对外名字的声明合并。**必须写在包入口**：declare module 是全局增强，入口声明面不可达时
 * `lib/index.d.ts` 里就没有它（包测试/评审需检查声明合并可达性）。
 */
declare module "@deepseek-ai/cordis" {
  interface Context {
    /** mcp-manager 核心服务：其他插件运行时注入/控制/查询 MCP 服务器（官方 storageDomain 模式）。 */
    [MCP_MANAGER_SERVICE]: McpManagerService;
  }
}

// 存储与状态持久化（config/store：#664 阶段 6 落位）
// #875 M2c：McpStore 句柄类与 8 条用户态/禁用表读写通道按 (b)(c) 退出——它们是落盘通道的
// 实现步骤与投影形状，写入产出物（磁盘上的 mcp.json / user-state.json）才是对外事实。
export { defaultStorePath } from "./server/store/interface.ts";
// 能力目录 / 目录缓存（#664 阶段 5：catalog 域成形）
// #875 M2c：16 条目录物化步骤（档位常量 / 摘要裁剪 / 检索打分 / 目录缓存读写）按 (b) 退出；
// 保留的是经宿主通道交付的形状与两个策略选择常量（见登记文件 (d4) 各条产出点）。
export {
  DEFAULT_ANNOUNCE_CATALOG,
  DEFAULT_CATALOG_MAX_ENTRIES,
  renderMcpCatalogMessage,
  findCatalogMessage,
  readCatalogEntries,
  isCatalogSource,
  resolveCatalogEntries,
  CATALOG_SOURCE_PLUGIN,
  CATALOG_SECTION_NAME,
  renderMcpCatalogUpdate,
  resolveCatalogInjection,
} from "./server/catalog/interface.ts";
// mcpServers JSON 导入 / 归一化（config/model）
export {
  fromClaudeEntry,
  parseClaudeJson,
  SERVER_NAME_PATTERN,
  normalizeServer,
} from "./server/config/interface.ts";
// 统计与 Debug
// #875 M2c：McpStatsCollector 句柄类按 (b)(R1) 退出——它是统计域的收集器实现，不是对外承诺。
export { defaultStatsPath } from "./server/stats/interface.ts";
export type {
  McpStatsSnapshot,
  ServerStats,
  ToolCallMetric,
  ProgressiveDisclosureStats,
  DebugConfig,
} from "./server/stats/interface.ts";
// 工具注册面（inject：#664 阶段 6 落位）
export { registerMiddlewareTools } from "./server/inject/interface.ts";
// 共享类型面（物理定义在各域 impl/<块>/type.ts，按落点域门面分组转出；#767 W11b2a）
// #875 M2c：ProjectUnit 按 (b) 退出——它是 connection 域内部的池单元账本条目。
export type {
  SearchHit,
  ListToolEntry,
  ListServerEntry,
  ListCatalogResult,
  ToolDetail,
} from "./server/catalog/interface.ts";
export type { DisabledToolsMap } from "./server/store/interface.ts";
export type { ServerConfig } from "./server/config/interface.ts";
// #875 M2c：ServerStatus 按 (b) 退出——HTTP 响应的实际形状由 (d1) 已登记的序列化位置给出
// （/api/dsh-mcp/servers 的 summary 字段），这个 TS 形状只是响应体的内部别名。

// 路由
// SSE_HEARTBEAT_MS 已按 (c) 退出并删除——它是 30s 心跳的实现档位，现由共享 hub
// （shared/sse-hub.js 缺省）承担；帧的 wire 形状由 SSE_PING_FRAME 与 broadcastFrame（(d1)/(d4)）承担。
export {
  ROUTES,
  makeRoutes,
  makeEventsRoute,
  makeHealthRoute,
  uiConfigChangedFrame,
  broadcastFrame,
  SSE_PING_FRAME,
} from "./server/api/interface.ts";
// 跨端契约常量（物理定义在 shared/constants.ts）：入口经共享层门面取，与两端消费者同一份；
// workspace 域门面仍为域内消费者转出同一份。客户端目前仍以字面量重复实现 scope 与全局 root
// 前缀，改引属 #769。
export { MIDDLEWARE_GLOBAL_ROOT, SCOPE_GLOBAL, SCOPE_PROJECT } from "./shared/interface.ts";
// #875 M2c：仓级共享接缝的 4 条转发（loopback 围栏 / writeJson / readJsonBody / sseData）
// 全部退出包导出面——它们是仓级 shared 层的转发，不是本包契约，各包不重复转发同一份。
// provider-usage（#1052）与 lan-proxy（#1049）已同批撤出，本包是最后一个。
// 围栏与序列化仍在本文件内按需从 shared 层直取（见 imports），对内行为不变。
