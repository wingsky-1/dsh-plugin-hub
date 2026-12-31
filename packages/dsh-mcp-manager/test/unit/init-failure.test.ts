/**
 * dsh-mcp-manager — unit：initMiddleware 失败语义（#392 遗留⑤）。
 *
 * 锁定的契约：configStore 加载抛错时 initMiddleware 重置 maps 后重抛——
 * 不静默吞错（apply 中止），this.middleware 保持未赋值（不建半初始化实例）。
 * 同时覆盖端口抛错与真实存储读错，防止底层吞错绕过装配保护。
 * 本文件独占模块图：installOrchestrator 在此装配毒化端口，不影响其它用例文件。
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFile, rename } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { unitShapeErrno } from "./unit-shape-store-support.ts";
import { callHandler, installCompositionPorts, releaseCompositionPorts } from "../helpers.ts";
import { makeRoutes, ROUTES, unitShapeFakeReq } from "./unit-shape-routes-support.ts";
import type { ProjectUnit } from "../../src/server/connection/interface.ts";
import type { Context } from "@deepseek-ai/cordis";
import {
  installOrchestrator,
  releaseOrchestrator,
} from "../../src/server/connection/orchestrator/interface.ts";
import { McpManager } from "../../src/server/connection/orchestrator/manager.ts";
import * as catalogApi from "../../src/server/catalog/interface.ts";
import * as configModelApi from "../../src/server/config/interface.ts";
import * as lifecycleApi from "../../src/server/servers/lifecycle/interface.ts";
import * as pipelineApi from "../../src/server/pipeline/interface.ts";
import * as runtimeApi from "../../src/server/connection/runtime/interface.ts";
import * as statsApi from "../../src/server/stats/interface.ts";
import * as storeApi from "../../src/server/store/interface.ts";
import * as upgradeApi from "../../src/server/upgrade/interface.ts";
import * as workspaceApi from "../../src/server/workspace/interface.ts";
import { McpStore } from "../../src/server/store/interface.ts";

describe("#392 遗留⑤：initMiddleware 加载失败穿透且不残留半初始化状态", () => {
  it("configStore 抛错时重抛、maps 置空、middleware 保持未赋值", async () => {
    const boom = new Error("dsh-mcp-manager: poisoned configStore load");
    // 除加载面外全用真实实现：断言只针对 catch 的重置+重抛语义。
    installOrchestrator({
      catalog: catalogApi,
      configModel: configModelApi,
      configStore: {
        ...storeApi,
        loadUserState: async () => {
          throw boom;
        },
        loadDisabledTools: async () => {
          throw boom;
        },
      },
      runtime: runtimeApi,
      lifecycle: lifecycleApi,
      pipeline: pipelineApi,
      stats: statsApi,
      workspace: workspaceApi,
      upgrade: upgradeApi,
    });
    const dir = mkdtempSync(join(tmpdir(), "dsh-mcp-initfail-"));
    try {
      const store = new McpStore(join(dir, "global.json"));
      store.data = { version: 1, servers: [] };
      const manager = new McpManager(
        {
          logger: {
            info: () => {},
            warn: () => {},
            error: () => {},
          },
        } as unknown as Context,
        store,
      );
      // 失败不吞错：原样穿透给 apply（apply 无 catch，中止装配）。
      await expect(manager.initMiddleware()).rejects.toBe(boom);
      // 半初始化状态已清理：实例未建、两表置空。
      expect(manager.middleware).toBeUndefined();
      expect(manager.disabledByRoot.size).toBe(0);
      expect(manager.disabledTools.size).toBe(0);
    } finally {
      releaseOrchestrator();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, readFile: vi.fn(actual.readFile), rename: vi.fn(actual.rename) };
});
vi.mock("node:timers/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:timers/promises")>()),
  setTimeout: vi.fn(async () => undefined),
}));

describe("用户禁用状态的事务与重启", () => {
  let dir: string;
  let file: string;
  const warn = vi.fn();
  const initial = {
    version: 1,
    disabled: { B: ["same"] },
    disabledTools: { B: { same: ["search"] } },
    extra: "keep",
  };
  const bytes = JSON.stringify(initial, null, 4) + "\n";
  const readers = vi.mocked(readFile);
  const writers = vi.mocked(rename);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "dsh-mcp-state-"));
    vi.stubEnv("DSH_HOME", dir);
    vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
    file = join(dir, "custom.json");
    installCompositionPorts();
    writeFileSync(file, bytes);
  });
  afterEach(() => {
    releaseCompositionPorts();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    readers.mockReset();
    writers.mockReset();
    warn.mockClear();
    rmSync(dir, { recursive: true, force: true });
  });
  function manager() {
    const ctx = { logger: { info: vi.fn(), warn, error: vi.fn() } } as unknown as Context;
    const instance = new McpManager(ctx, new McpStore(join(dir, "global.json")));
    instance.userStatePath = file;
    return instance;
  }
  function units() {
    return new Map([["A", { userDisabled: new Set(["other"]) } as ProjectUnit]]);
  }
  function save(key: string) {
    return key === "disabled"
      ? storeApi.saveUserState(file, units(), warn)
      : storeApi.saveDisabledTools(
          file,
          storeApi.parseDisabledTools({ A: { same: ["search"] } }),
          warn,
        );
  }
  function disk() {
    return JSON.parse(readFileSync(file, "utf8"));
  }
  async function expectFailure(write: Promise<void>, reason: string, original = bytes) {
    const message = `dsh-mcp-manager: user state save failed (${reason})`;
    await expect(write).rejects.toMatchObject({ message, cause: expect.any(Error) });
    expect(warn.mock.calls).toEqual([[message]]);
    expect(readFileSync(file)).toEqual(Buffer.from(original));
  }
  function expected(key: string) {
    return key === "disabled"
      ? { ...initial, disabled: { A: ["other"], B: ["same"] } }
      : { ...initial, disabledTools: { A: { same: ["search"] }, B: { same: ["search"] } } };
  }

  it.each(["disabled", "disabledTools"])("%s 首次创建，事务中仅一次合并读", async (key) => {
    rmSync(file);
    expect(await storeApi.loadUserState(file)).toEqual(new Map());
    expect(await storeApi.loadDisabledTools(file)).toEqual(new Map());
    await save(key);
    expect(disk()).toEqual({
      version: 1,
      [key]: key === "disabled" ? { A: ["other"] } : { A: { same: ["search"] } },
    });
    // 文件存在但只有一个键时，另一个键仍按空表加载。
    if (key === "disabled") expect(await storeApi.loadDisabledTools(file)).toEqual(new Map());
    else expect(await storeApi.loadUserState(file)).toEqual(new Map());
    writeFileSync(file, bytes);
    readers.mockClear().mockResolvedValueOnce(bytes).mockRejectedValueOnce(unitShapeErrno("EIO"));
    await save(key);
    expect(readers).toHaveBeenCalledTimes(1);
    expect(disk()).toEqual(expected(key));
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ["win32", "EACCES", 9],
    ["win32", "EPERM", 9],
    ["win32", "EBUSY", 9],
    ["win32", "EIO", 1],
    ["win32", "EISDIR", 1],
    ["linux", "EPERM", 1],
    ["linux", "EACCES", 1],
    ["linux", "EBUSY", 1],
  ] as const)(
    "%s %s 持续拒读但可写，两键均保留原字节并在恢复后合并",
    async (platform, code, attempts) => {
      vi.stubGlobal("process", Object.create(process, { platform: { value: platform } }));
      for (const key of ["disabled", "disabledTools"]) {
        writeFileSync(file, bytes);
        readers.mockReset().mockRejectedValue(unitShapeErrno(code, `sensitive ${file}`));
        writers.mockClear();
        warn.mockClear();
        await expectFailure(save(key), code);
        expect(readers).toHaveBeenCalledTimes(attempts);
        expect(writers).not.toHaveBeenCalled();
        readers.mockReset();
        await save(key);
        expect(disk()).toEqual(expected(key));
      }
    },
  );

  it.each([
    "{bad json",
    '{"version":2}',
    "null",
    "[]",
    '{"disabled":[]}',
    '{"disabledTools":[]}',
    '{"disabledTools":{"B":[]}}',
    '{"disabled":{"B":42}}',
    '{"disabledTools":{"B":{"same":"search"}}}',
    '{"disabled":{"B":["same",123]}}',
    '{"disabledTools":{"B":{"same":["search",123]}}}',
    '{"disabledTools":{"A":{"same":["ok"]},"B":{"same":[123]}}}',
    JSON.stringify({ ...initial, disabled: { A: false, B: ["same"] } }),
  ])("非法状态 %s 阻止启动和写入，修复后两键可保存", async (text) => {
    writeFileSync(file, text);
    await expect(storeApi.loadUserState(file)).rejects.toThrow(SyntaxError);
    await expect(storeApi.loadDisabledTools(file)).rejects.toThrow(SyntaxError);
    const instance = manager();
    instance.disabledByRoot.set("stale", new Set(["same"]));
    instance.disabledTools.set("stale", new Map());
    await expect(instance.initMiddleware()).rejects.toThrow(SyntaxError);
    expect(instance.middleware).toBeUndefined();
    expect(instance.disabledByRoot.size).toBe(0);
    expect(instance.disabledTools.size).toBe(0);
    await instance.dispose();
    for (const key of ["disabled", "disabledTools"]) {
      warn.mockClear();
      await expectFailure(save(key), "invalid JSON or state", text);
    }
    expect(writers).not.toHaveBeenCalled();
    for (const key of ["disabled", "disabledTools"]) {
      writeFileSync(file, bytes);
      await save(key);
      expect(disk()).toEqual(expected(key));
    }
  });

  it("缺省 version 可启动，合并保存时补齐版本并保留两键", async () => {
    writeFileSync(file, JSON.stringify({ ...initial, version: undefined }));
    const instance = manager();
    const mw = await instance.initMiddleware();
    expect(mw.disabledByRoot).toEqual(new Map([["B", new Set(["same"])]]));
    expect(mw.disabledTools.get("B")?.get("same")).toEqual(new Set(["search"]));
    await save("disabled");
    expect(disk()).toEqual(expected("disabled"));
    await instance.dispose();
  });

  it("工具增量与 Map 快照都忽略空工具名，不持久化空条目", async () => {
    await storeApi.saveDisabledTools(file, { root: "B", server: "same", tool: "", disabled: true });
    expect(disk()).toEqual(initial);
    await storeApi.saveDisabledTools(
      file,
      new Map([
        [
          "B",
          new Map([
            ["same", new Set(["", "search"])],
            ["empty", new Set([""])],
          ]),
        ],
        ["A", new Map([["empty", new Set([""])]])],
      ]),
    );
    expect(disk()).toEqual(initial);
    const instance = manager();
    const mw = await instance.initMiddleware();
    await instance.setToolDisabled("B", "same", "", true);
    expect(mw.disabledTools.get("B")?.get("same")).toEqual(new Set(["search"]));
    expect(disk()).toEqual(initial);
    await instance.dispose();
  });

  it("同文件的下一笔事务已排队时，前笔拒绝不阻断另一键", async () => {
    readers.mockRejectedValueOnce(unitShapeErrno("EIO", file));
    const first = save("disabled");
    const next = save("disabledTools");
    await expect(first).rejects.toThrow(/^dsh-mcp-manager: user state save failed [(]EIO[)]$/);
    await next;
    expect(disk()).toEqual(expected("disabledTools"));
    expect(warn.mock.calls).toEqual([["dsh-mcp-manager: user state save failed (EIO)"]]);
  });

  it("中间层 host.saveUserState 向上抛错，管理器队列仍可保存", async () => {
    const instance = manager();
    const mw = await instance.initMiddleware();
    readers.mockRejectedValueOnce(unitShapeErrno("EIO", file));
    await expectFailure(mw.host.saveUserState(units()), "EIO");
    await mw.host.saveUserState(units());
    expect(disk()).toEqual(expected("disabled"));
    await instance.dispose();
  });

  it("目标为目录时保留目录且不进入替换", async () => {
    await expectFailure(storeApi.saveUserState(dir, units(), warn), "EISDIR");
    expect(writers).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(readdirSync(dir)).toEqual(["custom.json"]);
    await save("disabled");
    expect(disk()).toEqual(expected("disabled"));
  });

  it("短锁恢复后每笔提交一次，两键并发互存，显式空工作区清除工具", async () => {
    readers.mockRejectedValueOnce(unitShapeErrno("EBUSY"));
    writers.mockRejectedValueOnce(unitShapeErrno("EPERM"));
    await Promise.all([save("disabled"), save("disabledTools")]);
    expect(readers).toHaveBeenCalledTimes(3);
    expect(writers).toHaveBeenCalledTimes(3);
    expect(disk()).toEqual({
      ...expected("disabled"),
      disabledTools: expected("disabledTools").disabledTools,
    });
    await storeApi.saveDisabledTools(file, new Map([["A", new Map()]]));
    expect(disk()).toEqual(expected("disabled"));
    expect(warn).not.toHaveBeenCalled();
  });

  it("自定义路径替换耗尽不残留，后续保存恢复", async () => {
    writers.mockRejectedValue(unitShapeErrno("EPERM"));
    await expectFailure(save("disabled"), "EPERM");
    expect(writers).toHaveBeenCalledTimes(9);
    expect(readdirSync(dir)).toEqual(["custom.json"]);
    expect(readFileSync(file, "utf8")).toBe(bytes);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("EPERM"));
    writers.mockReset();
    await save("disabledTools");
    expect(disk()).toEqual(expected("disabledTools"));
  });

  it.each([1, 2])(
    "启动第 %i 次读失败向上抛，手动重入 initMiddleware 验证幂等恢复",
    async (step) => {
      const instance = manager();
      const error = unitShapeErrno(step === 1 ? "EBUSY" : "EIO");
      if (step === 2) readers.mockResolvedValueOnce(bytes);
      readers.mockRejectedValue(error);
      await expect(instance.initMiddleware()).rejects.toBe(error);
      expect(instance.middleware).toBeUndefined();
      expect(instance.disabledByRoot.size).toBe(0);
      expect(instance.disabledTools.size).toBe(0);
      expect(readers).toHaveBeenCalledTimes(step === 1 ? 9 : 2);
      readers.mockReset();
      // 仅测试手动重入。生产环境 fiber.restart() 不会重跑 apply，需重载插件或重启宿主。
      const mw = await instance.initMiddleware();
      expect(await instance.initMiddleware()).toBe(mw);
      expect(instance.disabledByRoot.get("B")).toEqual(new Set(["same"]));
      expect(instance.disabledTools.get("B")?.get("same")).toEqual(new Set(["search"]));
      await instance.dispose();
    },
  );

  async function stateFixture(disabled: boolean) {
    const names = disabled ? ["keep", "same"] : ["keep"];
    const original = JSON.stringify({
      ...initial,
      disabled: { ...initial.disabled, "@global": names },
      disabledTools: { ...initial.disabledTools, "@global": { same: ["keep"] } },
    });
    writeFileSync(file, original);
    const instance = manager();
    const mw = await instance.initMiddleware();
    // 先建空单元，再注册配置，避免惰性连接触发 SDK。失败路径不应尝试挂载。
    const unit = (await mw.projectUnitFor("@global"))!;
    instance.store.upsert(
      configModelApi.normalizeServer({ name: "same", transport: "stdio", command: "echo" }),
    );
    const statuses: unknown[] = [];
    instance.emitStatus = () => {
      statuses.push(instance.summary().servers);
    };
    return { instance, mw, unit, statuses, original, names };
  }

  async function compareRestart(instance: McpManager) {
    const restarted = manager();
    const fresh = await restarted.initMiddleware();
    expect(fresh.disabledByRoot).toEqual(instance.disabledByRoot);
    expect(fresh.disabledTools).toEqual(instance.disabledTools);
    expect((await fresh.projectUnitFor("@global"))!.userDisabled).toEqual(
      instance.middleware!.units.get("@global")!.userDisabled,
    );
    await restarted.dispose();
  }

  describe.each([ROUTES.toolDisable, ROUTES.disconnect, ROUTES.connect])("真实路由 %s", (path) => {
    it.each(["EIO", "ENOSPC", "invalid JSON or state"])(
      "保存遇 %s 返回脱敏 400，禁用表与重启一致",
      async (reason) => {
        const { instance, mw, unit, statuses, original, names } = await stateFixture(
          path === ROUTES.connect,
        );
        const root = mw.disabledByRoot.get("@global");
        const tools = mw.disabledTools.get("@global")!.get("same");
        const bad = '{"sensitive":';
        const corrupt = reason === "invalid JSON or state";
        if (corrupt) writeFileSync(file, bad);
        else if (reason === "EIO")
          readers.mockRejectedValueOnce(unitShapeErrno(reason, `sensitive ${file}`));
        else writers.mockRejectedValueOnce(unitShapeErrno(reason, `sensitive ${file}`));
        const route = makeRoutes(instance).find((item) => item.path === path)!;
        const request = () =>
          path === ROUTES.toolDisable
            ? unitShapeFakeReq("PATCH", path, {
                server: "@global/same",
                tool: "search",
                disabled: true,
              })
            : unitShapeFakeReq("POST", `${path}?name=same&scope=global`);
        const message = `dsh-mcp-manager: user state save failed (${reason})`;
        const response = await callHandler(route, request());
        expect(response).toEqual({ status: 400, payload: { error: message } });
        expect(warn.mock.calls).toEqual([[message]]);
        expect(readFileSync(file)).toEqual(Buffer.from(corrupt ? bad : original));
        expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
        expect(instance.disabledByRoot).toBe(mw.disabledByRoot);
        expect(instance.disabledTools).toBe(mw.disabledTools);
        expect(mw.disabledByRoot.get("@global")).toBe(root);
        expect(mw.disabledTools.get("@global")!.get("same")).toBe(tools);
        expect(root).toEqual(new Set(names));
        expect(unit.userDisabled).toEqual(new Set(names));
        expect(tools).toEqual(new Set(["keep"]));
        expect(unit.connections.size).toBe(0);
        if (path === ROUTES.connect) {
          expect(statuses.at(-1)).toMatchObject([{ status: "failed", error: message }]);
        } else expect(statuses).toEqual([]);
        if (corrupt) {
          const broken = manager();
          await expect(broken.initMiddleware()).rejects.toThrow(SyntaxError);
          expect(broken.middleware).toBeUndefined();
          await broken.dispose();
          writeFileSync(file, original);
        }
        await compareRestart(instance);
        if (path !== ROUTES.connect) {
          const retry = await callHandler(route, request());
          expect(retry).toMatchObject({
            status: path === ROUTES.toolDisable ? 200 : 202,
            payload: { ok: true },
          });
          if (path === ROUTES.toolDisable) expect(tools).toEqual(new Set(["keep", "search"]));
          else expect(root).toEqual(new Set(["keep", "same"]));
          await compareRestart(instance);
        }
        await instance.dispose();
      },
    );
  });

  it("并发连接请求共享保存结果，拒绝时均不能提前返回 202", async () => {
    const { instance, original, unit } = await stateFixture(true);
    const route = makeRoutes(instance).find((item) => item.path === ROUTES.connect)!;
    const request = () =>
      callHandler(route, unitShapeFakeReq("POST", `${ROUTES.connect}?name=same`));
    readers.mockRejectedValueOnce(unitShapeErrno("EIO", file));
    const message = "dsh-mcp-manager: user state save failed (EIO)";
    const failure = { status: 400, payload: { error: message } };
    expect(await Promise.all([request(), request()])).toEqual([failure, failure]);
    expect(warn.mock.calls).toEqual([[message]]);
    expect(readFileSync(file, "utf8")).toBe(original);
    expect(unit.userDisabled).toEqual(new Set(["keep", "same"]));
    await compareRestart(instance);
    await instance.dispose();
  });

  it.each(["connect", "disconnect"] as const)(
    "宿主 %s 保存失败不改变单元与共享表",
    async (action) => {
      const { instance, unit, original, names, statuses } = await stateFixture(
        action === "connect",
      );
      readers.mockRejectedValueOnce(unitShapeErrno("EIO", file));
      await expectFailure(instance[action]("same", "global"), "EIO", original);
      expect(unit.userDisabled).toEqual(new Set(names));
      expect(statuses).toEqual([]);
      await compareRestart(instance);
      await instance.dispose();
    },
  );

  it("同 root 并发断开时，失败增量不混入后续成功写，未建单元也可合并", async () => {
    const instance = manager();
    const mw = await instance.initMiddleware();
    readers.mockRejectedValueOnce(unitShapeErrno("EIO", file));
    const result = await Promise.allSettled(
      ["bad", "one", "two"].map((name) => instance.disconnectForRequest(name, "global")),
    );
    expect(result.map((r) => r.status)).toEqual(["rejected", "fulfilled", "fulfilled"]);
    expect(mw.disabledByRoot.get("@global")).toEqual(new Set(["one", "two"]));
    expect(disk()).toEqual({
      ...initial,
      disabled: { ...initial.disabled, "@global": ["one", "two"] },
    });
    await mw.projectUnitFor("@global");
    await compareRestart(instance);
    await instance.dispose();
  });

  it("仅更改 A/same/search，未载入的 B 和同名工具经重启保持，解除 A 后仍保留 B", async () => {
    const instance = manager();
    readers.mockRejectedValueOnce(unitShapeErrno("EIO"));
    await expectFailure(instance.setToolDisabled("A", "same", "search", true), "EIO");
    expect(instance.disabledTools.size).toBe(0);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("EIO"));
    expect(readFileSync(file, "utf8")).toBe(bytes);
    await instance.setToolDisabled("A", "same", "search", true);
    await instance.saveUserState(units());
    await instance.dispose();
    const restart = manager();
    await restart.initMiddleware();
    expect(restart.disabledByRoot).toEqual(
      new Map([
        ["A", new Set(["other"])],
        ["B", new Set(["same"])],
      ]),
    );
    expect(restart.disabledTools).toEqual(
      storeApi.parseDisabledTools(expected("disabledTools").disabledTools),
    );
    writeFileSync(
      file,
      JSON.stringify({
        ...disk(),
        disabledTools: { A: { same: ["search", "new"] }, B: { same: ["search", "new"] } },
      }),
    );
    await restart.setToolDisabled("A", "same", "search", false);
    expect(disk()).toEqual({
      ...expected("disabled"),
      disabledTools: { A: { same: ["new"] }, B: { same: ["search", "new"] } },
    });
    await restart.dispose();
  });
});
