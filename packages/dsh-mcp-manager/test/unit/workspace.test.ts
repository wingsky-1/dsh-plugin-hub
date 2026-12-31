/**
 * dsh-mcp-manager — unit：工作空间路由域（src/workspace/，#664 阶段 4）。
 *
 * 覆盖：
 * - makeResolveRoot 基本路由（agent-less → undefined / 活动目录项目 root 优先）
 * - B3 红测：无活动目录回落 @global 含 runtime 源（runtimeRegistry 并集）
 *
 * - normalizeScope 全分支（#767 S1-5c 自 unit-transport.test.ts 迁入：被测对象是 workspace
 *   域的纯函数，且是全仓唯一覆盖点——随自研连接栈退役，原宿主文件已删）
 *
 * 其余域函数（findProjectRoot/normalizedProjectRoot/full-name）由
 * unit-manager2 / unit-middleware 既有断言面覆盖（T1：经域门面 re-export 面）。
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as catalogApi from "../../src/server/catalog/interface.ts";
import * as configModelApi from "../../src/server/config/interface.ts";
import * as storeApi from "../../src/server/store/interface.ts";
import * as statsApi from "../../src/server/stats/interface.ts";
import * as workspaceApi from "../../src/server/workspace/interface.ts";
import * as runtimeApi from "../../src/server/connection/runtime/interface.ts";
import * as lifecycleApi from "../../src/server/servers/lifecycle/interface.ts";
import * as pipelineApi from "../../src/server/pipeline/interface.ts";
import * as upgradeApi from "../../src/server/upgrade/interface.ts";
import { drainPendingAsync, fakeManagerCtx, markerFreeTempParent } from "../helpers.ts";

// I8①：单元层不得值引组合根 src/index.ts——本文件只取 workspace 域门面与 McpManager 门面，
// 编排子层端口表按组合根同实参在此手装（与 unit-call-timeout / unit-stats-a4 同一配方），
// 不经组合根求值装配。
const { installOrchestrator, releaseOrchestrator, McpManager } =
  await import("../../src/server/connection/orchestrator/interface.ts");
const { McpStore } = await import("../../src/server/store/interface.ts");
const { makeResolveRoot, normalizeScope } = await import("../../src/server/workspace/interface.ts");
const { normalizeServer } = await import("../../src/server/config/interface.ts");
const { MIDDLEWARE_GLOBAL_ROOT, SCOPE_GLOBAL, SCOPE_PROJECT } =
  await import("../../src/shared/interface.ts");

/**
 * 编排子层端口表：九组实参与组合根 src/index.ts 顶层 installOrchestrator 调用逐项同源
 * （静态模块引用，无需宿主 ctx 或配置）。重复装配当场抛错，故每例装配、afterEach 复位。
 */
function installOrchestratorPorts(): void {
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
}

beforeEach(() => {
  installOrchestratorPorts();
});

afterEach(async () => {
  try {
    releaseOrchestrator();
  } catch {
    // 未装配忽略
  }
  await drainPendingAsync();
});

describe("normalizeScope（#767 S1-5c 自 unit-transport.test.ts 迁入）", () => {
  it("project → SCOPE_PROJECT", () => {
    expect(normalizeScope("project")).toBe(SCOPE_PROJECT);
  });

  it("global → SCOPE_GLOBAL", () => {
    expect(normalizeScope("global")).toBe(SCOPE_GLOBAL);
  });

  it("空串 → SCOPE_GLOBAL", () => {
    expect(normalizeScope("")).toBe(SCOPE_GLOBAL);
  });

  it("大小写敏感回落 global", () => {
    expect(normalizeScope("PROJECT")).toBe(SCOPE_GLOBAL);
  });

  it("未知值回落 global", () => {
    expect(normalizeScope("whatever")).toBe(SCOPE_GLOBAL);
  });
});

describe("makeResolveRoot 基本路由（#1137 语义 A：活动目录优先）", () => {
  let dir: string;
  let activeProject: string;
  let manager: InstanceType<typeof McpManager>;
  let session: { header: { cwd: string } };
  let resolveRoot: (agent: unknown) => Promise<string | undefined>;
  let resolveRootWithoutActiveDirectory: (agent: unknown) => Promise<string | undefined>;

  beforeEach(() => {
    // 平台原生绝对路径 + realpath：生产 makeResolveRoot 经 normalizedProjectRoot 做
    // resolve + realpathSync.native（POSIX 的 /active-project 在 win32 会被解析成 <盘符>:\active-project）。
    // 放在 markerFreeTempParent 下保证祖先无项目标记，findProjectRoot 回落 cwd 自身。
    dir = mkdtempSync(join(markerFreeTempParent(), "dsh-mcp-ws-"));
    const headerProject = join(dir, "header-project");
    activeProject = join(dir, "active-project");
    mkdirSync(headerProject, { recursive: true });
    mkdirSync(activeProject, { recursive: true });
    activeProject = realpathSync.native(activeProject);
    const store = new McpStore(join(dir, "global.json"));
    store.data = { version: 1, servers: [] };
    manager = new McpManager(fakeManagerCtx(), store);
    session = { header: { cwd: realpathSync.native(headerProject) } };
    resolveRoot = makeResolveRoot(manager, (candidate) =>
      candidate === session ? activeProject : undefined,
    );
    resolveRootWithoutActiveDirectory = makeResolveRoot(manager, () => undefined);
  });

  afterEach(async () => {
    await manager.dispose();
    rmSync(dir, { recursive: true, force: true });
  });

  it("agent-less 返回 undefined", async () => {
    expect(await resolveRoot(null)).toBeUndefined();
  });

  it("活动目录归一化项目根优先，忽略 header.cwd（不回落 @global）", async () => {
    expect(await resolveRoot({ session })).toBe(activeProject);
  });

  it("只有 header.cwd、无有效活动目录时 fail-closed 返回 undefined", async () => {
    expect(await resolveRootWithoutActiveDirectory({ session })).toBeUndefined();
  });
});

// B3 红测：无活动目录回落 @global 含 runtime 源 ----
// 现状：makeResolveRoot 回落只查 globalServers()=store.data.servers（manager.ts
// L269），不含 runtimeRegistry 注入服务器 → 仅 runtime 服务器（codegraph 等）时
// 回落 undefined（「无法确定工作空间」）；修复（requirements 8.1 纠偏）：改查
// projectServersFor("@global")（含 runtime 并集）。
// #767 笔 1a：这道回落**去掉了 all 条件**（可达性三件套之二）——本组判据与模式无关。
describe("B3 / #767 笔 1a：无活动目录无条件回落 @global（含 runtime 源）", () => {
  let dir: string;
  let manager: InstanceType<typeof McpManager>;
  let resolveRoot: (agent: unknown) => Promise<string | undefined>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "dsh-mcp-ws-b3-"));
    const store = new McpStore(join(dir, "global.json"));
    store.data = { version: 1, servers: [] }; // 无 store 全局服务器（仅 runtime 注入）
    manager = new McpManager(fakeManagerCtx(), store);
    // codegraph 等 runtime 注入服务器不落 store，只进 runtimeRegistry（#413）。
    manager.runtimeRegistry.set(
      "cg",
      normalizeServer({ name: "cg", transport: "stdio", command: "dsh-noop-cmd" }),
    );
    resolveRoot = makeResolveRoot(manager, () => undefined);
  });

  afterEach(async () => {
    await manager.dispose();
    rmSync(dir, { recursive: true, force: true });
  });

  it("B3：无活动目录回落 @global 含 runtime 源", async () => {
    // 会话无有效活动目录 → 回落应含 runtime 源 → @global（无条件，不再看模式）。
    const root = await resolveRoot({ session: { header: {} } });
    expect(root).toBe(MIDDLEWARE_GLOBAL_ROOT);
  });
});
