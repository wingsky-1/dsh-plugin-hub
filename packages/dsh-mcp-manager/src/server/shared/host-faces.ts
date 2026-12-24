/**
 * 宿主能力面的类型定义处（I1 白名单点名的第二处）。
 *
 * 域拿不到 cordis `Context`，只能声明「我要什么能力」；能力的**形状**因此只在这里定义一次——
 * 宿主升级换形时改这一处，域 `deps.ts` 与组合根递进去的对象两侧同时跟随。`Context` 在本包只出现
 * 两处：这里（把它收窄成能力面）与包入口（组合根）。
 *
 * 收哪几条按附录 E.2 的宿主能力实测落定，不收的也有理由：
 * - `settings` 是**晚到服务**（`ctx.inject(["settings"], …)` 的回调里才取得到），`bindHost` 那一刻
 *   拿不到，它的能力面只能由接线点自己声明；
 * - `sessions` 在 E.2 的实测表里零命中，不预置一条没人用过、形状也没验过的门面。
 *
 * 类型锚与豁免（#1164 WP4）——「能锚就锚，锚不到才自写，自写必须带理由」：
 * - 已锚：`ModelInfoPort` 自 `Context["llm"]`（dsh-llm 声明合并）派生、`AgentFace` 自
 *   `Context["agents"]`（dsh-agent 声明合并）派生，两者都只 `Pick` 本包真正用到的成员。
 *   官方换签名时消费点在编译期显形，而不是运行期把 undefined 当「无此能力」。
 * - 豁免自写：`AttachmentsPort` / `LoaderPort` / `SessionProjectionsPort` 对应的官方包都
 *   **不在 catalog**（dsh-attachment / cordis-plugin-loader / dsh-session-projection），
 *   本包类型层解析不到，硬引会判 tsc 红；各自注释里写明取证与「锁定后改回 import type」的退出条件。
 */
import type { Context, Events } from "@deepseek-ai/cordis";
// 宿主服务面靠声明合并挂到 `Context` 上：少了这几行，下面的 `Context["tools"]` / `Context["llm"]` /
// `Context["agents"]` 等取不到成员。官方包一律只 `import type`（编译期擦除，零运行时依赖）。
import type {} from "@deepseek-ai/dsh-agent";
import type {} from "@deepseek-ai/dsh-llm";
import type {} from "@deepseek-ai/dsh-system-prompt";
import type { ToolDefinition } from "@deepseek-ai/dsh-tools";

/**
 * 模型面内容块：官方词表的所有者是 dsh-llm，形状自 `ToolDefinition` 的 `finalizeContent`
 * 接缝派生（返回 `ContentBlock[] | undefined`）。
 *
 * 为什么派生而不是改引 `ContentBlock`：dsh-llm 在本文件只用于把 `Context["llm"]` 的声明合并
 * 拉进来（见下方 `ModelInfoPort`）；内容块形状从更窄的 `ToolDefinition` 接缝已能取到，再引一个
 * 导出面只会扩大宿主升版的影响面。
 */
export type ModelContentBlock = NonNullable<
  ReturnType<NonNullable<ToolDefinition["finalizeContent"]>>
>[number];

/** 附件引用：模型面图片块携带的那个类型（本包同样不引 `dsh-attachment`，自块形状派生）。 */
export type ModelAttachmentRef = Extract<ModelContentBlock, { type: "image" }>["attachment"];

/**
 * 一次图片落库的入参：与官方 `SaveImageAttachment` 逐字段一致，`mediaType` 收窄成四值
 * 字面量联合（宿主白名单）。自持声明而不是引官方包，理由同上一条。
 */
export interface SaveImageInput {
  readonly data: Uint8Array;
  readonly mediaType: "image/png" | "image/jpeg" | "image/webp" | "image/gif";
  readonly name?: string;
}

/**
 * 附件库（`ctx.get("attachments")`）的最小面。**晚读**：服务可能缺席（宿主未挂
 * `dsh-attachment-local`），且 apply 期的早读恒得 undefined——故只能经 thunk 在调用时刻现取。
 *
 * 豁免自写（#1164 表 8）：官方类型在 `@deepseek-ai/dsh-attachment`，该包不在 catalog
 * （`pnpm-workspace.yaml`），也不是本包直接依赖，`import type` 在此解析不到（pnpm 严格布局下
 * 只有直接依赖可达）。形状锚在官方 `SaveImageAttachment` / 模型面 image 块的 `attachment`：
 * 包一旦进 catalog 即改回 `import type`，本条随之删除。
 */
export interface AttachmentsPort {
  saveImages(inputs: readonly SaveImageInput[]): Promise<readonly ModelAttachmentRef[]>;
}

/**
 * 模型目录（`ctx.get("llm")`）的最小面：只问该路由声明了哪些输入模态。**晚读**，理由同上。
 *
 * 类型锚：形状的唯一来源是官方 `Context["llm"]`（dsh-llm 的声明合并），这里只 `Pick` 出
 * `resolveModelInfo` 一条，不把整个 `LlmRuntime` 递给域。宿主改签名（例如返回类型换形）时，
 * 消费点 `image-admission` 会在编译期红，而不是把「解析失败」静默当成「无 image 模态」。
 */
export type ModelInfoPort = Pick<Context["llm"], "resolveModelInfo">;

/**
 * 官方活 agent 句柄：`ctx.agents.list()` 的元素（运行时面由 dsh-agent 的声明合并提供）。
 * 只在本文件内用作派生锚，不对外转发——域拿到的始终是下面的最小 `AgentFace`。
 */
type LiveAgent = ReturnType<Context["agents"]["list"]>[number];

/**
 * 一个活 agent 的模型可见面句柄：`restrict` 是宿主给的**作用域**原语（全局调用会被拒），
 * 故本包必须经 agent 自己的作用域上下文调用它——见 visibility 域。
 *
 * 类型锚：从官方 `Context["agents"]` 的活 agent（`list()` 元素）派生，只留 `id` 与作用域
 * `ctx.tools.restrict`。派生而不是照抄字段名，是为了让宿主改 `Agent.id` / `Agent.ctx.tools`
 * 形状时在组合根（`compose.ts` 的接线点）编译期显形。
 */
export interface AgentFace {
  readonly id: LiveAgent["id"];
  readonly tools: Pick<LiveAgent["ctx"]["tools"], "restrict">;
}

/** 宿主日志出口的收窄面：本包只在诊断处出声，且不因为出声改变动作。 */
export interface LoggerPort {
  warn(message: string): void;
}

/** 宿主路由注册口（`ctx.webServer`）：只取注册一样，摘除器由宿主自己返回。 */
export type RegisterPort = Pick<Context["webServer"], "register">;

/**
 * 注册面的一条只读投影。0.3 移除了 `ToolsService.schemas()` / `getAll()` 枚举可见工具
 * 的能力（PTC root 下 `getAll()` 只返回 `run_code`），因此注册面由本包自有账本提供：
 * 官方实例经装载门面的 `tools` facade 注册时记账，本包中间层工具也记入同一账本。
 */
export interface RegisteredToolView {
  readonly name?: unknown;
  readonly description?: unknown;
  readonly parameters?: unknown;
}

/**
 * 宿主工具注册表（`ctx.tools`）：只取注册与**自有注册账本查询**两样。
 *
 * `registered` 不是宿主 `ToolsService` 的成员（0.3 已无 `schemas`），而是本包在组合根
 * 维护的注册面投影：它同时覆盖官方实例经 facade 注册的 `mcp__<id>__*` 与中间层工具。
 * 活账本随注册/注销实时变化，满足六态投影与可见性隐藏对「注册面变化」的观测需求。
 */
export interface ToolsPort {
  register(definition: ToolDefinition): () => void;
  registered(): readonly RegisteredToolView[];
}

/** 宿主提示词组装口（`ctx.systemPrompt`）：只取分节一样。 */
export type PromptPort = Pick<Context["systemPrompt"], "section">;

/** 宿主出口（`ctx.provide`）：服务的**名字**归提供方所有，这里只负责把服务挂上上下文。 */
export interface ExposePort {
  provide(name: string, service: unknown): () => void;
}

/**
 * 宿主事件面：只放本插件真的订阅的那一条。
 *
 * `agent/pre-step` 是 **waterfall**：处理完必须把判定交还给续行，漏掉就等于替所有人短路了这一步
 * ——所以端口把续行原样递给订阅方，让它在看得见事件的地方决定怎么续（本插件要在这一步注入能力目录）。
 */
export interface EventsPort {
  onPreStep(
    handler: (
      payload: Parameters<Events["agent/pre-step"]>[0],
      next: Parameters<Events["agent/pre-step"]>[1],
    ) => ReturnType<Events["agent/pre-step"]>,
  ): () => void;
  /**
   * 一个新 agent 完成装配（模型视野还完整）——隐藏面必须在这里补上限制。
   *
   * 为什么单列一条而不是复用 `agent/pre-step`：限制只在 agent 的**调用时刻**才被读到
   * （宿主 restriction 是快照语义），而 pre-step 在装配之后、每轮都会跑，挂在那里会把
   * 「装配面」和「每轮」混成一条路径；`agent/created` 是宿主为这件事提供的正解时点。
   */
  onAgentCreated(handler: (agent: AgentFace) => void): () => void;
  /** 一个 agent 离开注册表：它那条限制随作用域一起失效，但要显式摘除并清记忆。 */
  onAgentDisposed(handler: (agent: { id: string }) => void): () => void;
  /**
   * 注册面或限制面变化（宿主原话：无载荷、故意不做作用域过滤，每个监听者都看得到别人的变更）。
   * restriction 是**调用时刻的快照**，后注册的 `mcp__*` 不在旧快照里——重同步只能靠这条。
   */
  onToolsChange(handler: () => void): () => void;
  /** 当前全部活 agent（装载时做一次全量 reconcile；服务缺席给空表）。 */
  liveAgents(): readonly AgentFace[];
}

/**
 * 一条宿主日志记录的收窄面：只声明本包真的会读的四个字段。
 *
 * 为什么不直接引 cordis 的 `Message`：本包对宿主类型一律"自持声明形状、只认运行时真要用到
 * 的部分"（与 `ResolvedLoader` 同思路），宿主加字段不会波及域代码；而少声明一个已用字段会
 * 在消费点编译期暴露，不会静默读到 undefined。
 */
export interface LogRecord {
  /** 记录名：官方 MCP 客户端固定为 `mcp-client`（见共享层常量）。 */
  readonly name: string;
  /** 记录类型（error / warn / info / debug）。 */
  readonly type: string;
  /** 数值级别；排序与过滤用。 */
  readonly level: number;
  /** 格式化参数：官方把可读文案放在字符串参数里。 */
  readonly args: readonly unknown[];
}

/**
 * 宿主日志面：把「日志导出器」这一条能力递进域里。
 *
 * 为什么需要它（换引擎后才有）：官方成功连接零日志，失败与放弃重连才说话——这些原话是
 * 本插件拿到诊断细节的主要通道（rc.3 的状态句柄只给摘要），而宿主默认既不打印也不落盘
 * （实测：dsh.log 只有一行 URL，shipped web-app 无日志消费者）。没有这条面，首连失败对
 * 用户就是静默的。
 *
 * 为什么用 `capture(handler)` 而不是 `tail()`：导出器是**活**订阅（挂上即开始收），域自己
 * 决定何时摘除；宿主 ring buffer 的读取面不在本包里（那是宿主的实现细节，不是契约）。
 */
export interface LogsPort {
  /**
   * 挂一个日志导出器。返回摘除器：日志面是诊断功能，**摘除器必须总能拿到**——官方实例已经
   * 拆了却还占着导出器，是比"少一条日志"严重得多的问题。
   */
  capture(handler: (record: LogRecord) => void): () => void;
}

/**
 * 官方 MCP 客户端 0.3 的 `McpClientHost` 最小面（宿主/装载模块导出的类，经 `new` 消费）。
 * 管理器只经它 mount 服务器实例并拿 0.3 连接状态句柄；`validate` / `probe` /
 * `authorization` 不被本包当前功能面消费，保留在守卫能力面之外。
 */
export interface OfficialMcpServerInstance {
  readonly ready: Promise<McpConnectionStatusHandle>;
  dispose(): Promise<McpCloseResult | undefined>;
}

export interface OfficialMcpClientHost {
  mount(config: unknown): OfficialMcpServerInstance;
}

/**
 * 官方插件的模块面：官方 MCP 客户端 0.3 的**命名空间**形态（`name` / `inject` / `apply` /
 * `Config` / `McpClientHost`，无 `default`）。`McpClientHost` 是 0.3 管理器的唯一合法
 * 装载口（根导出的 `connectionStatusOf` 已移除）；`mount` 缺该类时 fail-closed。
 */
export interface OfficialPluginModule {
  readonly name?: string;
  readonly inject?: readonly string[];
  readonly apply?: (ctx: unknown, config: unknown) => unknown;
  readonly Config?: unknown;
  readonly McpClientHost?: new (ctx: unknown) => OfficialMcpClientHost;
}

/** 官方 OAuth 授权等待原因（`waiting-authorization` 的诊断字段）。 */
export type McpAuthorizationReason = "missing" | "expired" | "binding" | "rejected" | "scope";

/** 官方连接状态的最小投影（覆盖 0.3 的全部状态变体与诊断字段）。 */
export type McpConnectionStatus =
  | { readonly state: "closed"; readonly result?: McpCloseResult }
  | { readonly state: "waiting-credentials"; readonly lastError: string }
  | {
      readonly state: "waiting-authorization";
      readonly reason: McpAuthorizationReason;
      readonly lastError: string;
    }
  | { readonly state: "connecting"; readonly attempt?: number }
  | {
      readonly state: "connected";
      readonly toolCount: number;
      readonly connectedAt: number;
    }
  | {
      readonly state: "reconnecting";
      readonly attempt: number;
      readonly maxAttempts: number;
      readonly nextRetryAtMs: number;
      readonly lastError: string;
    }
  | {
      readonly state: "failed";
      readonly reason: "gave-up" | "reconnect-disabled" | "unclosed-generation";
      readonly lastError?: string;
    };

/** 官方一次代际清理的结算（transport 关闭与本地清理分开报告）。 */
export interface McpCloseResult {
  readonly closeConfirmed: boolean;
  readonly cleanupError?: string;
}

/** 官方连接状态单元：当前值、清理结算、变更订阅。 */
export interface McpConnectionStatusHandle {
  current(): McpConnectionStatus;
  closure(): McpCloseResult;
  onChange(callback: (status: McpConnectionStatus) => void | Promise<void>): () => void;
}

/**
 * 一次装载的句柄：**我方账本**的条目，不是 loader 的 entry。
 *
 * 刻意不含配置内容，也不含账本键：键由调用方（lifecycle 域）自己按 `(scope, name)` 持有，
 * 端口因此对 `unknown` 的配置保持无感知——否则端口就得反过来窥探配置长什么样。
 */
export interface MountedPlugin {
  /**
   * 首次连接尝试结束（成功或失败都 settle）。**不等于 connected**：官方在
   * `failOnStartupError: false` 下即使首连失败也让 `apply` 正常 resolve。
   */
  readonly ready: Promise<void>;
  /**
   * 0.3 的官方连接状态句柄（由 `McpClientHost.mount()` 的实例 `ready` 交付）。
   * 旧 loader 夹具没有该面时保持 undefined，生命周期退回注册面投影。
   */
  readonly connectionStatus?: McpConnectionStatusHandle;
  /** 是否已 dispose：晚到的 ready 结算据此判断还能不能改状态（对齐现有代际守卫语义）。 */
  readonly disposed: boolean;
  /** 释放：官方 `apply` 里注册的 effect 会断开连接、注销工具、释放 serverName 预留。 */
  dispose(): Promise<void>;
}

/**
 * 官方引擎的装载口。
 *
 * 只收两样：按包名解析模块、把模块挂成我方拥有的实例。不收 loader 的 create / update /
 * remove——那三者末端都会写 loader 配置树（`EntryTree.create` 末行 `tree.write()`），把运行期
 * 的 `command` / `args` / `env` 暴露进用户 profile。
 *
 * 豁免自写（#1164 表 8）：官方 loader 服务面的所有者是 `@deepseek-ai/cordis-plugin-loader`，
 * 该包不在 catalog、本包不可解析（`Pick<Context, "loader">` 会直接判 tsc 红，见 `HostContextPort`
 * 注释）；运行时经 `ctx.get("loader")` 现取，形状只保留本包真正调用的 `import`。该包进 catalog
 * 且服务面进 `Context` 后改回官方类型，本条随之删除。
 */
export interface LoaderPort {
  /** 按包名解析官方插件模块：裸包名只有 loader 能解析（锚 `ctx.baseUrl`），是本包唯一合规入口。 */
  load(specifier: string): Promise<OfficialPluginModule>;
  /** 以本插件为父挂载一个官方插件实例，返回自持账本句柄。 */
  mount(module: OfficialPluginModule, config: unknown): MountedPlugin;
}

/**
 * 宿主会话投影服务面（官方 `ctx.sessionProjections`）的最小面。
 *
 * 为什么自持声明而不引官方包：官方 `dsh-working-directory` 与 `dsh-session-projection`
 * 在本包类型层（catalog 锁 0.2.0-rc.2）上**都不存在**（取证见
 * `.maintenance-drafts/rc2-contract-audit/mcp-1137/EVIDENCE-wd-surface.md`：
 * 该包 0.2.1-rc.2 侧 diff 头为 `@@ -0,0 +1,167 @@`，即基线上无此包），
 * 硬引会判 tsc 红；把它们加进 catalog 属 #1139 的锁版范围，不在本任务。
 * 形状与官方 `SessionProjectionService.stateOf(session, key)` 逐字一致，锁版后应改回
 * `import type {} from "@deepseek-ai/dsh-working-directory"`（本文件尾留 TODO 锚点）。
 *
 * 豁免自写（#1164 表 8）：与 attachments / loader 同口径——官方包不在 catalog，故保留自写
 * 最小面；退出条件已写在上一段（锁版后改回 `import type`）。
 *
 * 只收 `stateOf` 一面：本包要的是**原始可空投影**，不是官方 `get()` 的兜底值——
 * `get()` 是 `stateOf(...) ?? defaultDirectory`，会把「未记录」变成进程 cwd，
 * 那正是 #1137 语义 A 明令禁止的隐式退路（判据 F01）。
 */
export interface SessionProjectionsPort {
  /** 取某 Session 某投影的**原始**值；未记录时返回 `null`（不回落部署默认目录）。 */
  stateOf(session: unknown, key: string): unknown;
}

/**
 * 活动工作目录面（#1137 语义 A）。
 *
 * 返回 `undefined` 的每一条都是**判定为无有效活动目录**，调用方须 fail-closed
 * 拒绝项目级操作，且不得回退 `header.cwd` / `process.cwd` / UI 最近 session /
 * 另一个已连接工作区。读的是该 session **自己的**投影，不是进程级全局可变目录。
 */
export type ActiveWorkingDirectoryPort = (session: unknown) => string | undefined;

/**
 * 组合根允许触碰的宿主上下文面：把 `Context` 收窄成九条能力的 `Pick`，`bindHost` 的入参到此为止，
 * 域拿不到更宽的上下文。
 *
 * `loader` 服务本身**不在这里**：它的类型面由不在 catalog 的官方 loader 包经声明合并提供，本包
 * 取不到，`Pick<Context, "loader">` 会直接判 tsc 红；取它走 `get`（见 `compose.ts` 的 `load`）。
 */
export type HostContextPort = Pick<
  Context,
  | "logger"
  | "webServer"
  | "tools"
  | "on"
  | "systemPrompt"
  | "provide"
  | "effect"
  | "plugin"
  | "get"
  | "isolate"
>;

/** 组合根收窄后递给各域的宿主能力面：域再从中 `Pick` 自己那一份。 */
export interface HostFaces {
  readonly logger: LoggerPort;
  readonly logs: LogsPort;
  readonly register: RegisterPort;
  readonly tools: ToolsPort;
  readonly prompt: PromptPort;
  readonly expose: ExposePort;
  readonly events: EventsPort;
  readonly loader: LoaderPort;
  /** 附件库：**晚读** thunk，调用时刻才向宿主现取（服务缺席/apply 期早读都取不到）。 */
  readonly attachments: () => AttachmentsPort | undefined;
  /** 模型目录：**晚读** thunk，同上。 */
  readonly models: () => ModelInfoPort | undefined;
  /**
   * 活动工作目录：**晚读** thunk（`ctx.get` 可能在 apply 期早读不到）。
   *
   * 返回 undefined = 无有效活动目录 → 项目级操作 fail-closed。
   */
  readonly workingDirectory: () => ActiveWorkingDirectoryPort | undefined;
}
