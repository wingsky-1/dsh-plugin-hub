/**
 * 组合根机制：把宿主上下文收窄成能力面、按依赖顺序成对装配各域、逆序释放。
 *
 * 为什么不在 `src/index.ts`：包入口的**任何新导出**都会让 `export-surface-snapshot` 判红
 * （B1.4 的硬判据是入口导出面零 diff），而写在入口又不导出的函数测试不可达——夹具域驱动的探针
 * 必须 import 得到它。入口仍然是组合根：B2 由它调用这里的三个函数
 * （`bindHost(ctx)` → `assemble(host, domains)` → `ctx.effect(() => () => safeDisposeAll(disposers))`）。
 */
import type { Context, Fiber } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { ToolDefinition } from "@deepseek-ai/dsh-tools";
import { isAbsolute } from "node:path";
import type {
  AttachmentsPort,
  HostContextPort,
  HostFaces,
  ModelInfoPort,
  MountedPlugin,
  McpConnectionStatusHandle,
  OfficialMcpServerInstance,
  OfficialPluginModule,
  RegisteredToolView,
  ToolsPort,
} from "./host-faces.ts";
import { assertMcpImageBatch } from "./constants.ts";

/**
 * 宿主 loader 服务的收窄面：本包不引官方 loader 的类型（`@deepseek-ai/cordis-plugin-loader` 不在
 * catalog、仓库内不可解析），只认运行时真要用到的那一个方法。
 */
interface ResolvedLoader {
  /** 按包名解析模块；官方实现可能同步返回，故一律按 `await` 消费。 */
  import(specifier: string): unknown;
}

/**
 * 本包自有的注册账本：0.3 的 `ToolsService` 不再暴露 `schemas()` / `getAll()` 枚举能力
 * （PTC root 下 `getAll()` 只返回 `run_code`），故由组合根在注册入口处记账，供目录投影、
 * 六态投影与模型可见面隐藏读取。键按宿主上下文对象存放，生命周期随装配。
 */
interface LedgerRecord {
  readonly definition: unknown;
}

class ToolLedger {
  private readonly records: LedgerRecord[] = [];

  add(definition: unknown): () => void {
    const record: LedgerRecord = { definition };
    this.records.push(record);
    let removed = false;
    return () => {
      if (removed) return;
      removed = true;
      const index = this.records.indexOf(record);
      if (index >= 0) this.records.splice(index, 1);
    };
  }

  lookup(name: string): ToolDefinition | undefined {
    for (let index = this.records.length - 1; index >= 0; index -= 1) {
      const definition = this.records[index]?.definition;
      if (
        typeof definition === "object" &&
        definition !== null &&
        (definition as { name?: unknown }).name === name
      ) {
        return definition as ToolDefinition;
      }
    }
    return undefined;
  }

  views(): RegisteredToolView[] {
    return this.records.map(({ definition }) => {
      const value =
        typeof definition === "object" && definition !== null
          ? (definition as Record<string, unknown>)
          : {};
      return {
        ...(typeof value.name === "string" ? { name: value.name } : {}),
        ...(value.description !== undefined ? { description: value.description } : {}),
        ...(value.parameters !== undefined ? { parameters: value.parameters } : {}),
      };
    });
  }
}

const ledgersByContext = new WeakMap<object, ToolLedger>();

function ledgerFor(ctx: unknown): ToolLedger {
  if (typeof ctx !== "object" || ctx === null) return new ToolLedger();
  let ledger = ledgersByContext.get(ctx);
  if (ledger === undefined) {
    ledger = new ToolLedger();
    ledgersByContext.set(ctx, ledger);
  }
  return ledger;
}

/** 把一条经外部注册的工具记进上下文账本；返回撤销记账的 disposer（不撤销宿主注册）。 */
export function trackToolRegistration(ctx: unknown, definition: unknown): () => void {
  return ledgerFor(ctx).add(definition);
}

function asViews(value: unknown): RegisteredToolView[] {
  return Array.isArray(value) ? (value as RegisteredToolView[]) : [];
}

/**
 * 读本包自有注册面投影。上下文挂过账本（真实组合根）时直接读账本；单元夹具没有账本时
 * 回退到宿主工具服务上可选的 `registered()`（新夹具）或 `schemas()`（旧夹具形状）。
 */
export function readRegisteredTools(ctx: unknown): RegisteredToolView[] {
  if (typeof ctx === "object" && ctx !== null) {
    const ledger = ledgersByContext.get(ctx);
    if (ledger !== undefined) return ledger.views();
  }
  const tools = (ctx as { tools?: Record<string, unknown> } | null | undefined)?.tools;
  if (tools !== undefined && tools !== null) {
    if (typeof tools.registered === "function") return asViews(tools.registered.call(tools));
    if (typeof tools.schemas === "function") return asViews(tools.schemas.call(tools));
  }
  return [];
}

function toolsOf(ctx: unknown): Record<string, unknown> | undefined {
  if (typeof ctx !== "object" || ctx === null) return undefined;
  const tools = (ctx as { tools?: unknown }).tools;
  return typeof tools === "object" && tools !== null
    ? (tools as Record<string, unknown>)
    : undefined;
}

function ledgerLookup(ctx: unknown, name: string): ToolDefinition | undefined {
  if (typeof ctx !== "object" || ctx === null) return undefined;
  return ledgersByContext.get(ctx)?.lookup(name);
}

function lookupOnTools(tools: Record<string, unknown>, name: string): ToolDefinition | undefined {
  if (typeof tools.lookup === "function") {
    const found = tools.lookup.call(tools, name);
    return (found as ToolDefinition | undefined) ?? undefined;
  }
  if (typeof tools.get !== "function") return undefined;
  try {
    return (tools.get.call(tools, name) as ToolDefinition | undefined) ?? undefined;
  } catch {
    return undefined;
  }
}

/** 按精确工具名解析当前活的注册定义（nested 转发只认本包注册账本/夹具查表）。 */
export function lookupRegisteredDefinition(ctx: unknown, name: string): ToolDefinition | undefined {
  const fromLedger = ledgerLookup(ctx, name);
  if (fromLedger !== undefined) return fromLedger;
  const tools = toolsOf(ctx);
  return tools === undefined ? undefined : lookupOnTools(tools, name);
}

/**
 * 给单个官方 MCP client 提供 attachments facade。
 *
 * 官方 client 在自己的 definition 内直接调用 `ctx.get("attachments").saveImages()`；隔离 scope
 * 让这次调用先落到本 facade。真实 store 必须从**未隔离的父 Context**逐次读取，不能缓存：
 * 附件服务可能晚到、卸载或被替换，旧引用会让新批次继续写入已失效实例。
 */
function guardedAttachments(ctx: HostContextPort): AttachmentsPort {
  return {
    async saveImages(inputs) {
      assertMcpImageBatch(inputs);
      const store = ctx.get("attachments") as AttachmentsPort | undefined;
      if (store === undefined || store === null || typeof store.saveImages !== "function") {
        throw new Error("no attachment store is mounted");
      }
      return store.saveImages(inputs);
    },
  };
}

/**
 * 一个域给组合根的装配对。
 *
 * `install` / `release` **成对**：`install` 收本域需要的外部能力，`release` 复位本域**自己的**
 * 装配标记并放开入参。没有配对的下半截，域就只能在下次装配时静默复用上一次的状态。
 */
export interface DomainSpec<Host = HostFaces> {
  /** 域标识：只用于装配错误文案，域内断言不依赖它。 */
  readonly name: string;
  /** 装配。入参是组合根收窄后的宿主能力面——域拿不到 `Context`。 */
  install(host: Host): void | Promise<void>;
  /** 释放：与 `install` 配对，复位本域标记；重复调用无害。 */
  release(): void;
}

/**
 * 把宿主上下文收窄成能力面。
 *
 * 交付的是**能力**而不是装配期算好的值：算一次的快照看起来与实时读取一模一样，却在用户改了设置
 * 之后继续用旧值（E.2 实测：`webServer.register` 的摘除器、`ctx.tools` 的注册表都是活对象）。
 */
function createToolsPort(ctx: HostContextPort, ledger: ToolLedger): ToolsPort {
  return {
    register: (definition) => {
      const untrack = ledger.add(definition);
      let dispose: () => void;
      try {
        dispose = ctx.tools.register(definition);
      } catch (error) {
        untrack();
        throw error;
      }
      return () => {
        untrack();
        dispose();
      };
    },
    // 自有账本而不是宿主枚举：0.3 的 PTC root 下 ctx.tools.getAll() 只有 run_code，
    // 注册面投影必须从「我方见过注册的 `mcp__<id>__*`」与中间层工具取（活引用）。
    registered: () => ledger.views(),
  };
}

function createToolsFacade(
  ctx: HostContextPort,
  ledger: ToolLedger,
): { register(definition: unknown): () => void } {
  return {
    register(definition: unknown) {
      const untrack = ledger.add(definition);
      let dispose: () => void;
      try {
        dispose = ctx.tools.register(definition as ToolDefinition);
      } catch (error) {
        untrack();
        throw error;
      }
      return () => {
        untrack();
        dispose();
      };
    },
  };
}

function mountWithClientHost(
  ctx: HostContextPort,
  ledger: ToolLedger,
  module: OfficialPluginModule,
  config: unknown,
): MountedPlugin {
  // 0.3 契约：管理器必须创建自己的 McpClientHost，并由它 mount 实例、拿状态句柄。
  const Host = module.McpClientHost;
  if (typeof Host !== "function") {
    throw new Error(
      "dsh-mcp-manager: 官方 @deepseek-ai/dsh-mcp-client 未导出 McpClientHost，无法按 0.3 契约装载实例",
    );
  }
  // 每个官方实例独立隔离 attachments（图片落库守卫）、tools（注册账本截获）与
  // mcpClientHost（官方 McpClientHost 构造器会注册同名 service；0.3 官方 web profile 自身
  // 也挂载 @deepseek-ai/dsh-mcp-manager 并创建 mcpClientHost，不隔离会撞名 service 注册）。
  const isolated = ctx.isolate("attachments").isolate("tools").isolate("mcpClientHost");
  const toolsFacade = createToolsFacade(ctx, ledger);
  let instance: OfficialMcpServerInstance | undefined;
  let statusHandle: McpConnectionStatusHandle | undefined;
  let providerFiber: Fiber | undefined;
  const state = { disposed: false };
  // Cordis 4.2 的 inject 严格解析只看见已就绪（state=2）的 provider。若在同一个 async apply
  // 里 provide("tools") 后立刻 host.mount()，子插件的 tools 依赖永远等不到、await 会提前
  // 结算且拿不到连接状态（实测 "activated without connection status"）。故拆成两步：
  // 1) 同步 provider 插件只负责 provide attachments/tools 并完成加载；2) 其就绪后由
  //    独立 context 上的 McpClientHost mount 实例。
  const ready = (async (): Promise<void> => {
    const provider = isolated.plugin({
      name: "dsh-mcp-manager:guarded-mcp-client",
      apply(inner: Context) {
        inner.provide("attachments", guardedAttachments(ctx));
        inner.provide("tools", toolsFacade);
      },
    });
    providerFiber = provider;
    await provider.await();
    if (state.disposed) return;
    const host = new Host(provider.ctx);
    const mounted = host.mount(config);
    instance = mounted;
    statusHandle = await mounted.ready;
  })();
  let disposal: Promise<void> | undefined;
  const handle: MountedPlugin = {
    ready,
    get connectionStatus() {
      return statusHandle;
    },
    get disposed() {
      return state.disposed;
    },
    dispose() {
      state.disposed = true;
      disposal ??= (async () => {
        try {
          if (instance !== undefined) await instance.dispose();
        } finally {
          if (providerFiber !== undefined) await providerFiber.dispose();
        }
      })();
      return disposal;
    },
  };
  // 兜底回收链：宿主卸载本插件时跑。某个域漏了 release，官方实例也不会活到下一次装配。
  ctx.effect(
    () => () => {
      void handle.dispose();
    },
    "dsh-mcp-manager: loader mount",
  );
  return handle;
}

function createLoaderPort(ctx: HostContextPort, ledger: ToolLedger): HostFaces["loader"] {
  return {
    load: async (specifier) => {
      const loader = ctx.get("loader") as ResolvedLoader | undefined;
      if (loader === undefined || loader === null) {
        throw new Error(
          "dsh-mcp-manager: 宿主未提供 loader 服务，无法按包名解析官方 MCP 客户端——" +
            "裸包名只有 loader 能解析（锚 ctx.baseUrl）",
        );
      }
      return (await loader.import(specifier)) as OfficialPluginModule;
    },
    mount: (module, config) => mountWithClientHost(ctx, ledger, module, config),
  };
}

/**
 * 把宿主上下文收窄成能力面。
 *
 * 交付的是**能力**而不是装配期算好的值：算一次的快照看起来与实时读取一模一样，却在用户改了设置
 * 之后继续用旧值（E.2 实测：`webServer.register` 的摘除器、`ctx.tools` 的注册表都是活对象）。
 */
export function bindHost(ctx: HostContextPort): HostFaces {
  const ledger = ledgerFor(ctx);
  return {
    logger: ctx.logger,
    logs: {
      capture: (handler) => {
        // 摘除器类型是 Disposable<Promise<void>>（宿主按 fiber 回收）；本包只承诺同步摘除语义，
        // 异步那一半由宿主自己的 effect 负责——把 Promise 递到域里只会让域多一个不该管的等待点。
        //
        // 必须显式给 levels：宿主的投递闸是
        // `(exporter.levels?.[name] ?? exporter.levels?.default ?? 发出方 level) < level` 即丢。
        // Cordis 4.1 的等级为 ERROR=0 / WARN=1 / INFO=2 / DEBUG=3；取 2 保留
        // error/warn/info。debug 是官方内部噪音，不属于本包诊断口径。
        const dispose = ctx.logger.exporter({
          levels: { default: 2 },
          export: (message) => handler(message),
        });
        return () => {
          void dispose();
        };
      },
    },
    register: { register: (route) => ctx.webServer.register(route) },
    tools: createToolsPort(ctx, ledger),
    prompt: { section: (section) => ctx.systemPrompt.section(section) },
    expose: { provide: (name, service) => ctx.provide(name, service) },
    events: {
      onPreStep: (handler) => ctx.on("agent/pre-step", handler),
      // agent 作用域边：restrict 只在**作用域**上下文上可用（全局调用被宿主当场拒），故这里把
      // agent 自己的 tools 面连同 id 一起交出去——域拿不到 Context，也就没有第二处作用域入口。
      // 0.1.7-rc.1 引入、rc.2 沿用的 serial：`agent/created` 监听须返回 `undefined | Promise<undefined>`。
      // 转发 handler 保持同步，并显式 `return undefined` 满足监听返回契约。
      onAgentCreated: (handler) =>
        ctx.on("agent/created", ({ agent }) => {
          handler({ id: agent.id, tools: agent.ctx.tools });
          return undefined;
        }),
      onAgentDisposed: (handler) =>
        ctx.on("agent/disposed", ({ agent }) => handler({ id: agent.id })),
      onToolsChange: (handler) => ctx.on("tools/change", handler),
      liveAgents: () => {
        if (typeof ctx.get !== "function") return [];
        const agents = ctx.get("agents") as { list(): readonly Agent[] } | undefined;
        return (agents?.list() ?? []).map((agent) => ({ id: agent.id, tools: agent.ctx.tools }));
      },
    },
    // 晚读 thunk（不是装配期快照）：attachments/llm 都是晚到服务，apply 期取恒 undefined。
    attachments: () => ctx.get("attachments") as AttachmentsPort | undefined,
    models: () => ctx.get("llm") as ModelInfoPort | undefined,
    workingDirectory: () => {
      if (typeof ctx.get !== "function") return undefined;
      const projections = ctx.get("sessionProjections") as
        { stateOf(session: unknown, key: string): unknown } | undefined;
      if (projections === undefined || projections === null) return undefined;
      return (session: unknown): string | undefined => {
        if (session === undefined || session === null) return undefined;
        let raw: unknown;
        try {
          raw = projections.stateOf(session, "workingDirectory");
        } catch {
          return undefined;
        }
        if (typeof raw !== "string") return undefined;
        const directory = raw.trim();
        if (directory === "") return undefined;
        if (!isAbsolute(directory)) return undefined;
        return directory;
      };
    },
    loader: createLoaderPort(ctx, ledger),
  };
}

/**
 * 按依赖顺序装配各域，返回它们的释放函数（逆序交给 `safeDisposeAll`）。
 *
 * `install` 一律 `await`：`upgrade` 域的装配是异步的（落盘原语只有 Promise 面），不等待就等于
 * 让各域在存储迁移跑完之前去读旧布局——那时旧文件已被归档，读到的是空盘。
 *
 * 装配期不吞错：任一步抛错即中止，已装好的域保持已装状态——各域的 `install` 都保证「抛错等于没装」
 * （标记在最后一步才置位），宿主重试装配时从同一步重跑。
 */
export async function assemble<Host>(
  host: Host,
  domains: readonly DomainSpec<Host>[],
): Promise<Array<() => void>> {
  const seen = new Set<string>();
  const disposers: Array<() => void> = [];
  for (const domain of domains) {
    // 同一个域在一次装配里出现两次 = 装配表写错了，放过去就是两份能力挂在同一份状态上。
    if (seen.has(domain.name)) {
      throw new Error("dsh-mcp-manager: 装配表里 " + domain.name + " 域出现了两次");
    }
    seen.add(domain.name);
    await domain.install(host);
    disposers.push(() => {
      domain.release();
    });
  }
  return disposers;
}

/**
 * 逐个释放；单个释放失败不阻断其余（否则一个域的清理会拖垮整条卸载链）。
 *
 * **逆序**：后装的先释放，否则出口域会在别人已经放开的入参上继续服务。
 */
export function safeDisposeAll(disposers: readonly (() => void)[]): void {
  for (const dispose of [...disposers].reverse()) {
    try {
      dispose();
    } catch {
      // 卸载阶段不做失败上报：首因已经发生，再抛一个只会把它盖掉。
    }
  }
}
