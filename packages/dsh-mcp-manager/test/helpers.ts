/**
 * dsh-mcp-manager — 测试共享辅助（smoke + 各 unit 双份共用）。
 *
 * 防 flake 纪律（DEVELOPMENT.md §5 / issue #315）：一律用事件驱动 await /
 * pollUntil 轮询替代「固定 sleep 等响应/等后台」的时序假设。本文件是单一事实源：
 * 任何测试文件需要「等 handler 响应」或「等后台异步落定」时，从这里取原语，
 * 禁止在测试里自行写固定 sleep。
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Context } from "@deepseek-ai/cordis";
import type {
  ToolExecutionInput,
  ToolExecutionResult,
  ToolExecutionToken,
} from "@deepseek-ai/dsh-tools";
import type { ScheduledToolDispatch, ToolExecutionSource } from "@deepseek-ai/dsh-tools/pipeline";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { dshHome, userHome } from "../../../shared/dsh-home.js";

/** 路径比较归一：realpath 消解符号链接与 Windows 8.3 短名（如 RUNNER~1），win32 再折叠大小写。 */
function canonicalPathForCompare(target: string): string {
  let real = resolve(target);
  try {
    real = realpathSync.native(real);
  } catch (error) {
    // 只检查现存标记，尚未创建的候选不可能命中。
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return "";
  }
  return process.platform === "win32" ? real.toLowerCase() : real;
}

/** 非全局 `.dsh` 标记判定：排除当前 `DSH_HOME` 与默认 `~/.dsh`（与生产 findProjectRoot 同口径）。 */
function hasNonGlobalDsh(dir: string, globalDshHomes: ReadonlySet<string>): boolean {
  const dotDsh = join(dir, ".dsh");
  return existsSync(dotDsh) && !globalDshHomes.has(canonicalPathForCompare(dotDsh));
}

/** 单级祖先标记检查：用户 home 自身按生产口径豁免；其余层严格查 .git/.mcp.json 与非全局 .dsh。 */
function assertMarkerFreeDir(
  dir: string,
  userHomePath: string,
  globalDshHomes: ReadonlySet<string>,
): void {
  if (canonicalPathForCompare(dir) === userHomePath) return;
  for (const marker of [".git", ".mcp.json"]) {
    if (existsSync(join(dir, marker))) {
      throw new Error(`test temp ancestor has ${marker}: ${dir}`);
    }
  }
  if (hasNonGlobalDsh(dir, globalDshHomes)) {
    throw new Error(`test temp ancestor has .dsh: ${dir}`);
  }
}

/**
 * findProjectRoot 用例的父根必须真实且整条祖先链无项目标记。
 *
 * 全局 `.dsh` 排除口径与生产 `findProjectRoot`（workspace/impl/root-resolution）对齐：
 * 当前 `DSH_HOME` 与默认 `~/.dsh` 不算项目标记；用户 home 自身不参与标记判定（`~/.git`
 * dotfiles 仓库同理）。Windows 的 `TEMP` 在 `%USERPROFILE%` 下，祖先链必经用户 home，
 * 若把 home 的全局 `~/.dsh` 当项目标记，全部走本 helper 的用例都会误判失败。
 */
export function markerFreeTempParent() {
  const explicitTemp = ["TMPDIR", "TMP", "TEMP"].some((key) => process.env[key] !== undefined);
  const parent = realpathSync.native(explicitTemp ? tmpdir() : "/var/tmp");
  const userHomePath = canonicalPathForCompare(userHome());
  const globalDshHomes = new Set([
    canonicalPathForCompare(dshHome()),
    canonicalPathForCompare(join(userHome(), ".dsh")),
  ]);
  for (let dir = parent; ; dir = dirname(dir)) {
    assertMarkerFreeDir(dir, userHomePath, globalDshHomes);
    if (dirname(dir) === dir) return parent;
  }
}

/** 同一fixture持有稳定root映射；首次求路径才建根，由调用文件登记并负责收尾。 */
export function tempCatalogCache(ownRoot: (dir: string) => void) {
  let dir: string | undefined;
  const paths = new Map<string, string>();
  return (root: string) => {
    if (dir === undefined) {
      dir = mkdtempSync(join(tmpdir(), "dsh-mcp-catalog-fixture-"));
      ownRoot(dir);
    }
    let file = paths.get(root);
    if (file === undefined) {
      file = join(dir, `${paths.size}.json`);
      paths.set(root, file);
    }
    return file;
  };
}

/** Windows 普通用户可能无创建符号链接的权限，改用同样可解析的目录联接。 */
export function linkDirectory(target: string, link: string) {
  try {
    symlinkSync(target, link, "dir");
  } catch (error) {
    if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM")
      throw error;
    symlinkSync(target, link, "junction");
  }
}

/**
 * 建一个隔离的 DSH_HOME（临时目录 + `DSH_HOME` 打桩），返回 `{ dir, dispose }`。
 *
 * 为什么必须打桩：落盘面（含迁移用例）会真的建目录、搬文件、改名，**绝不碰真实 `~/.dsh`**
 * （#218 产物零污染）。`dshHome()` 每次调用都读环境变量，故桩随 dispose 还原即可。
 */
export function tempDshHome() {
  const dir = mkdtempSync(join(markerFreeTempParent(), "dsh-mcp-home-"));
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = dir;
  return {
    dir,
    dispose() {
      if (previous === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = previous;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/**
 * 最小假宿主上下文：McpManager 构造器只读 `ctx.logger`（见
 * `server/connection/orchestrator/manager.ts` 构造器），其余 Context 面用例不用——按本仓既有
 * 接缝（`as unknown as`）收窄，不断言无关形状。需要组合根装配（installOrchestrator 等）时仍须
 * 先求值包根入口，本夹具不替代装配。
 */
export function fakeManagerCtx(): Context {
  return { logger: { warn: () => {}, info: () => {}, error: () => {} } } as unknown as Context;
}

/** 收集 warn 的假 logger：upgrade 域的诊断出口只用到 `warn`。 */
export function makeLogger(): { warns: string[]; warn: (message: string) => void } {
  const warns: string[] = [];
  return {
    warns,
    warn(message: string) {
      warns.push(message);
    },
  };
}

/** 伪造 node:http res：捕获 writeHead / end，供断言状态码与响应体。 */
export interface FakeResponseState {
  status: number;
  headers: Record<string, string>;
  body: string;
  destroyed: boolean;
  writableEnded: boolean;
  onClose?: () => void;
}

/** callHandler 的响应桩面：node 响应 + 可读的 state（测试断言状态码与响应体）。 */
export type FakeHandlerResponse = ServerResponse & { state: FakeResponseState };

export function fakeRes(): FakeHandlerResponse {
  const state: FakeResponseState = {
    status: 200,
    headers: {},
    body: "",
    destroyed: false,
    writableEnded: false,
  };
  return {
    state,
    get destroyed() {
      return state.destroyed;
    },
    get writableEnded() {
      return state.writableEnded;
    },
    writeHead(status: number, headers?: Record<string, string>) {
      state.status = status;
      Object.assign(state.headers, headers ?? {});
    },
    write(chunk: { toString(): string }) {
      state.body += chunk.toString();
    },
    end(chunk?: { toString(): string }) {
      if (chunk !== undefined) state.body += chunk.toString();
      state.writableEnded = true;
    },
    setHeader() {},
    on(event: string, cb: () => void) {
      if (event === "close") state.onClose = cb;
    },
    destroy() {
      state.destroyed = true;
    },
  } as unknown as FakeHandlerResponse;
}

/**
 * 统一调用路由 handler 并拿响应。
 *
 * 防 flake 关键形态：async handler 时 await（writeJson 在 resolve 前同步触发
 * end 回调，故 await 返回后 res 已完整写入）；同步 handler 时立即返回。
 * 返回 { status, payload }：payload 为 JSON 解析后的响应体，非 JSON 时回退原文。
 * 禁止在调用方「调用 handler 后 sleep 再读外联变量」——一律用本封装或直接 await。
 *
 * @param {{ handler: Function }} route 路由对象（makeRoutes 产物）。
 * @param {object} req 请求桩（fakeReq 形态）。
 * @param {object} [res] 响应桩，缺省用 fakeRes()。
 */
/**
 * 统一调用路由 handler 并拿响应（req/res 皆为 node:http 面：被测路由的 handler 类型即
 * `WebRoute["handler"]`，桩在调用方按 `as unknown as` 收窄——见各测试文件的 fakeReq/fakeRes）。
 */
export async function callHandler(
  route: { handler: (req: IncomingMessage, res: FakeHandlerResponse) => unknown },
  req: IncomingMessage,
  res: FakeHandlerResponse = fakeRes(),
): Promise<{ status: number; payload: unknown }> {
  const ret: unknown = route.handler(req, res);
  if (
    typeof ret === "object" &&
    ret !== null &&
    typeof (ret as { then: unknown }).then === "function"
  )
    await ret;
  let payload: unknown;
  try {
    payload = JSON.parse(res.state.body || "null");
  } catch {
    payload = res.state.body;
  }
  return { status: res.state.status, payload };
}

/**
 * 轮询等待条件成立（防 flake：轮询替代固定 sleep）。超时抛错。
 * 谓词每 tick 重估；tick 是轮询 tick（语义分类：轮询 tick），非「等够毫秒」。
 */
export async function pollUntil(
  label: string,
  cond: () => boolean,
  { timeoutMs = 5000, tickMs = 10 }: { timeoutMs?: number; tickMs?: number } = {},
): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (cond()) return;
    if (Date.now() - start > timeoutMs) throw new Error(`timeout waiting for ${label}`);
    await new Promise((r) => setTimeout(r, tickMs));
  }
}

/**
 * 观察窗口内持续轮询断言测量值保持 baseline（反向验证：确认某后台行为停止，
 * 如 close/disposer 后不再写心跳帧）。窗口内每 tick 都断言，任何时刻偏离立即失败，
 * 比「单次固定 sleep 后一次性断言」更能即时暴露竞态。窗口时长是物理必需
 * （无法不经过时间就证明『未来无新帧』），tick 属轮询 tick。
 */
export async function assertNoGrowth(
  label: string,
  measure: () => unknown,
  baseline: unknown,
  { windowMs = 120, tickMs = 10 }: { windowMs?: number; tickMs?: number } = {},
): Promise<void> {
  const deadline = Date.now() + windowMs;
  for (;;) {
    assert.equal(measure(), baseline, label);
    if (Date.now() >= deadline) return;
    await new Promise((r) => setTimeout(r, tickMs));
  }
}

/**
 * 假 loader：宿主服务面（`import`）与 LoaderPort 面（`load` / `mount`）合一。
 *
 * 为什么两副面孔合一：`bindHost` 的 `LoaderPort.load` 只经 `ctx.get("loader")` 拿到的**宿主服务**
 * （`import`）解析包名，而 LoaderPort 自己（`load` / `mount`）是域侧要消费的注入面；同一份夹具
 * 同时扮演两侧，探针才能在一条链上端到端验「端口 → 宿主服务」的转发。
 *
 * 为什么不引真 loader：官方 loader 与官方 MCP 客户端都不在 catalog、仓库内不可解析，任何 import
 * （含 import type）在 CI 上都会直接失败；夹具只按自持声明的结构形状造。
 *
 * ready 的三种时序由 `script.ready` 注入（默认 immediate）：immediate 立即 settle、deferred 由测试
 * 显式 `settleReady()` 放闸、never 永不 settle（测超时封装与晚到结算守卫）。禁止用固定 sleep 等
 * 结算（本文件头部的防 flake 纪律）。
 *
 * @param {object} [script]
 * @param {Record<string, unknown>} [script.modules] 包名 → 模块（load/import 按表解析，未登记即抛）
 * @param {"immediate"|"deferred"|"never"} [script.ready] 句柄 ready 的结算时序
 * @param {boolean} [script.disposeThrows] dispose 是否抛错（置位在先，抛错在后）
 */
export interface FakeLoaderScript {
  modules?: Record<string, unknown>;
  ready?: "immediate" | "deferred" | "never";
  disposeThrows?: boolean;
  /** 0.3 状态句柄投影：假模块无真实 McpClientHost 时由夹具按 config 给句柄。 */
  connectionStatus?: (module: unknown, config: unknown) => unknown;
}

export interface FakeMountState {
  disposed: boolean;
  disposeCalls: number;
}

export interface FakeMountRecord {
  module: unknown;
  config: unknown;
  state: FakeMountState;
  ready: Promise<unknown>;
}

export function fakeLoaderPort(script: FakeLoaderScript = {}) {
  const modules = script.modules ?? {};
  const calls: unknown[][] = [];
  const handles: FakeMountRecord[] = [];
  const pendingReady: ((value: unknown) => void)[] = [];
  const makeReady = () => {
    if (script.ready === "never") return new Promise(() => {});
    if (script.ready === "deferred") {
      return new Promise((resolve) => {
        pendingReady.push(resolve);
      });
    }
    return Promise.resolve();
  };
  const loader = {
    calls,
    handles,
    /** deferred 时序的放闸口：一次性结算所有已 mount 句柄的 ready。 */
    settleReady() {
      for (const resolve of pendingReady.splice(0)) resolve(undefined);
    },
    import(specifier: string) {
      calls.push(["import", specifier]);
      if (!(specifier in modules)) {
        throw new Error("fakeLoaderPort: 未登记的包名 " + specifier);
      }
      return modules[specifier];
    },
    async load(specifier: string) {
      calls.push(["load", specifier]);
      return await loader.import(specifier);
    },
    mount(module: unknown, config: unknown) {
      calls.push(["mount", module, config]);
      const state = { disposed: false, disposeCalls: 0 };
      const record = { module, config, state, ready: makeReady() };
      handles.push(record);
      return {
        get disposed() {
          return state.disposed;
        },
        get connectionStatus() {
          return script.connectionStatus?.(module, config);
        },
        ready: record.ready,
        async dispose() {
          state.disposed = true;
          state.disposeCalls += 1;
          calls.push(["dispose", record]);
          if (script.disposeThrows === true) throw new Error("fakeLoaderPort: dispose 失败");
        },
      };
    },
  };
  return loader;
}

/**
 * 假工具服务（宿主 `ctx.tools` 面）：注册面查询 + 执行面，中间层池与 dispatch 的夹具共用。
 *
 * 为什么 `schemas` 返回的是**活数组**而不是快照：换引擎后官方不暴露任何状态 API，「已连上」只能
 * 从注册面的 `mcp__<id>__` 前缀读出来，六态投影的可判时点就是「前缀出现 / 消失」——夹具必须让
 * 用例能在两次读之间改写它，否则「曾连上、前缀消失」这条判据根本构造不出来。
 *
 * 为什么 `execute` 的缺省结果带 `value`：官方执行器返回的 `value` 是远端原始 CallToolResult，
 * 中间层投影吃的就是它（结果形状实测：`{isError, content, value}`）。
 *
 * @param {object} [script]
 * @param {Array} [script.schemas] 初始注册面条目（`{name, description?, parameters?}`）
 * @param {Function} [script.execute] 执行面实现，收官方 ToolExecutionInput；缺省返回空成功结果
 */
export interface FakeToolEntry {
  name: string;
  description?: string;
  parameters?: unknown;
  [key: string]: unknown;
}

export interface FakeToolsScript {
  schemas?: FakeToolEntry[];
  execute?: (input: unknown) => unknown | Promise<unknown>;
  /** 宿主 loader 对 `@deepseek-ai/dsh-tools/pipeline` 的假解析结果。 */
  pipelineModule?: unknown;
}

function isToolExecutionError(record: Record<string, unknown>): boolean {
  const error = record.error;
  return (
    typeof error === "object" &&
    error !== null &&
    "message" in error &&
    typeof error.message === "string"
  );
}

function isToolExecutionResult(value: unknown): value is ToolExecutionResult {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  if (typeof record.isError !== "boolean" || !Array.isArray(record.content)) return false;
  if (!record.isError) return "value" in value;
  return isToolExecutionError(record);
}

export function fakeToolsService(script: FakeToolsScript = {}) {
  let schemas: FakeToolEntry[] = script.schemas ?? [];
  const registered: unknown[] = [];
  const disposed: unknown[] = [];
  const executed: unknown[] = [];
  const pipelineInputs: ToolExecutionInput[] = [];
  const pipelineSources: Array<ToolExecutionSource | undefined> = [];

  function lookup(name: string) {
    return (
      registered.find(
        (definition): definition is FakeToolEntry =>
          typeof definition === "object" &&
          definition !== null &&
          "name" in definition &&
          definition.name === name,
      ) ?? schemas.find((definition) => definition.name === name)
    );
  }

  class ToolExecutionPipeline {
    constructor(
      _ctx: Context,
      readonly source: ToolExecutionSource | undefined,
    ) {}

    async prepare(input: ToolExecutionInput) {
      pipelineInputs.push(input);
      pipelineSources.push(this.source);
      // 与官方 createExecution 同序：source lookup 先于 reject；source 一旦存在就不得回落到
      // 全局注册表，否则受控私有依赖 fixture 会比真实 pipeline 更宽。
      const definition =
        this.source?.get === undefined
          ? lookup(input.name)
          : this.source.get(input.name, input.agent, input.toolStep);
      const rejected = definition === undefined ? undefined : this.source?.reject?.(input);
      const exec = {
        ...input,
        rootCallId: input.rootCallId ?? input.callId,
        token: Symbol("fake-execution") as ToolExecutionToken,
        deferContext() {},
        concludeTurn() {},
      };
      if (rejected !== undefined) {
        return {
          kind: "final-result" as const,
          exec,
          result: {
            isError: true,
            error: {
              message: rejected.message,
              info: { name: "ToolNotFoundError", code: "UNKNOWN_TOOL" },
            },
            content: [{ type: "text", text: `Error: ${rejected.message}` }],
          },
        };
      }
      return { kind: "dispatch" as const, exec };
    }

    async dispatch(exec: ToolExecutionInput): Promise<ScheduledToolDispatch> {
      const result = await execute(exec);
      return { kind: "post-result", result };
    }

    async complete(
      _exec: ToolExecutionInput,
      outcome: ScheduledToolDispatch,
    ): Promise<ToolExecutionResult> {
      return outcome.result;
    }
  }

  async function execute(input: unknown): Promise<ToolExecutionResult> {
    executed.push(input);
    const result = script.execute === undefined ? undefined : await script.execute(input);
    const normalized = result ?? ({ isError: false, content: [], value: { content: [] } } as const);
    if (!isToolExecutionResult(normalized)) {
      throw new Error("fake tools.execute returned a non-ToolExecutionResult value");
    }
    return normalized;
  }

  return {
    registered,
    disposed,
    executed,
    pipelineInputs,
    pipelineSources,
    defaultPipelineModule: { ToolExecutionPipeline },
    get entries() {
      return schemas;
    },
    set entries(next) {
      schemas = next;
    },
    register(def: FakeToolEntry) {
      registered.push(def);
      return () => disposed.push(def?.name);
    },
    schemas() {
      return schemas;
    },
    lookup,
    get(name: string) {
      return lookup(name);
    },
    async execute(input: unknown) {
      return await execute(input);
    },
  };
}

/**
 * 假宿主日志面（`LogsPort`）：把「挂导出器 → 投记录 → 摘除」这条链做成可观测的夹具。
 *
 * 为什么 `emit` 先复制一份订阅者列表：摘除器允许在投递过程中被调用（`collectOfficialLogs.stop()`
 * 就发生在装载窗口的 `finally` 里），原地遍历会因数组被改而漏投后面的订阅者——夹具的投递语义
 * 必须与宿主一致，否则「只收归属本实例的」这类断言会因夹具的缺陷而失真。
 *
 * `captured` 是在册导出器数：装载链的判据之一就是窗口结束后它必须归零。
 */
export function fakeLogsPort() {
  const handlers: ((record: unknown) => void)[] = [];
  const records: unknown[] = [];
  return {
    handlers,
    records,
    capture(handler: (record: unknown) => void) {
      handlers.push(handler);
      return () => {
        const at = handlers.indexOf(handler);
        if (at >= 0) handlers.splice(at, 1);
      };
    },
    emit(record: unknown) {
      records.push(record);
      for (const handler of [...handlers]) handler(record);
    },
    get captured() {
      return handlers.length;
    },
  };
}

// 组合根顶层端口表的手装面（#875 I8①）。
//
// 为什么需要它：编排子层等六张端口表由 src/index.ts 在**模块求值期**装配（顶层 installXxx），
// 而 I8① 判据禁止单元层 import 组合根——直接 import 会把装配顺序与服务面带进单元测试。
// 既有配方（unit-call-timeout / unit-stats-a4 / unit-redaction / unit-stats / unit-visibility /
// unit-erasure / unit-image-admission）是在各测试文件内手装自己用到的那几张；本函数把**组合根
// 顶层那六张全量**收成一处，供「原本靠 import 包根顺带完成装配」的测试改直连域门面后调用。
//
// 实参与 src/index.ts 顶层逐项同源（全是静态模块引用，不需要宿主 ctx 或配置），调用顺序亦同——
// 故装配结果与经包根求值完全一致，而单元层不再触碰组合根。重复装配当场抛错，故须按 beforeEach/afterEach
// 逐例配对（或由调用方在同一用例内装后即释放）。
import * as apiApi from "../src/server/api/interface.ts";
import * as catalogApi from "../src/server/catalog/interface.ts";
import * as configModelApi from "../src/server/config/interface.ts";
import * as dispatchApi from "../src/server/servers/dispatch/interface.ts";
import * as lifecycleApi from "../src/server/servers/lifecycle/interface.ts";
import * as pipelineApi from "../src/server/pipeline/interface.ts";
import * as runtimeApi from "../src/server/connection/runtime/interface.ts";
import * as statsApi from "../src/server/stats/interface.ts";
import * as storeApi from "../src/server/store/interface.ts";
import * as upgradeApi from "../src/server/upgrade/interface.ts";
import * as workspaceApi from "../src/server/workspace/interface.ts";
import { installInject, releaseInject } from "../src/server/inject/interface.ts";
import {
  installOrchestrator,
  releaseOrchestrator,
} from "../src/server/connection/orchestrator/interface.ts";

let testIsolatedDshHome: string | undefined;
let previousDshHomeForTest: string | undefined;

/** 按组合根顶层的同实参、同顺序装齐六张静态端口表。 */
export function installCompositionPorts(): void {
  // 测试隔离：未显式声明 DSH_HOME 的测试（如 managerFixture / catalog 落盘用例）
  // 此前会把 user-state/catalog 写到真实 ~/.dsh（违反「产物零污染」与隔离契约）。
  // 装配端口时统一提供临时 DSH_HOME；用例内自行打桩的 DSH_HOME 会覆盖它并按原逻辑还原。
  if (process.env.DSH_HOME === undefined || process.env.DSH_HOME.trim() === "") {
    previousDshHomeForTest = process.env.DSH_HOME;
    testIsolatedDshHome = mkdtempSync(join(markerFreeTempParent(), "dsh-mcp-test-home-"));
    process.env.DSH_HOME = testIsolatedDshHome;
  }
  catalogApi.installCatalog({ store: storeApi, connection: runtimeApi, workspace: workspaceApi });
  pipelineApi.installPipeline({ workspace: workspaceApi });
  installInject({
    catalog: catalogApi,
    runtime: runtimeApi,
    pipeline: pipelineApi,
    workspace: workspaceApi,
  });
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
  runtimeApi.installRuntime({
    catalog: catalogApi,
    configEnv: configModelApi,
    dispatch: dispatchApi,
    lifecycle: lifecycleApi,
    pipeline: pipelineApi,
    workspace: workspaceApi,
  });
  apiApi.installApi({ workspace: workspaceApi, configModel: configModelApi });
}

/** 逆序复位六张端口表的装配标记（组合根不释放静态端口，单测按需自清以免跨例污染）。 */
export function releaseCompositionPorts(): void {
  for (const release of [
    apiApi.releaseApi,
    runtimeApi.releaseRuntime,
    releaseOrchestrator,
    releaseInject,
    pipelineApi.releasePipeline,
    catalogApi.releaseCatalog,
  ]) {
    try {
      release();
    } catch {
      // 未装配的域忽略：清理面必须对「本例没装过」幂等。
    }
  }
  if (testIsolatedDshHome !== undefined) {
    if (previousDshHomeForTest === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousDshHomeForTest;
    rmSync(testIsolatedDshHome, { recursive: true, force: true });
    testIsolatedDshHome = undefined;
    previousDshHomeForTest = undefined;
  }
}

/**
 * 排空挂起的微任务 / 立即回调 / 本轮 I/O 续体（afterEach 内以当前用例身份收口）：
 * 组合端口复位或 apply effect 处置后，后台任务若在静态阶段（无当前用例标记）才落定，
 * 会对生产路径形成静态变异命中。清理后等待事件循环转空，确保这些续体仍归属本用例。
 */
export async function drainPendingAsync(): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}
