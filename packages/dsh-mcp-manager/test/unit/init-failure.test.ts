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
import { installCompositionPorts, releaseCompositionPorts } from "../helpers.ts";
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
  function expected(key: string) {
    return key === "disabled"
      ? { ...initial, disabled: { A: ["other"], B: ["same"] } }
      : { ...initial, disabledTools: { A: { same: ["search"] }, B: { same: ["search"] } } };
  }

  it.each(["disabled", "disabledTools"])("%s 首次创建，事务中仅一次合并读", async (key) => {
    rmSync(file);
    await save(key);
    expect(disk()).toEqual({
      version: 1,
      [key]: key === "disabled" ? { A: ["other"] } : { A: { same: ["search"] } },
    });
    writeFileSync(file, bytes);
    readers.mockClear().mockResolvedValueOnce(bytes).mockRejectedValueOnce(unitShapeErrno("EIO"));
    await save(key);
    expect(readers).toHaveBeenCalledTimes(1);
    expect(disk()).toEqual(expected(key));
    expect(warn).not.toHaveBeenCalled();
  });

  it.each(["EACCES", "EPERM", "EBUSY", "EIO", "EISDIR"])(
    "%s 持续拒读但可写，两键均保留原字节并在恢复后合并",
    async (code) => {
      for (const key of ["disabled", "disabledTools"]) {
        writeFileSync(file, bytes);
        readers.mockReset().mockRejectedValue(unitShapeErrno(code, "sensitive"));
        writers.mockClear();
        warn.mockClear();
        await save(key);
        expect(readFileSync(file)).toEqual(Buffer.from(bytes));
        expect(readers).toHaveBeenCalledTimes(["EIO", "EISDIR"].includes(code) ? 1 : 9);
        expect(writers).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0][0]).toContain(code);
        expect(warn.mock.calls[0][0]).not.toContain("sensitive");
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
    '{"disabled":{"B":42}}',
    '{"disabledTools":{"B":{"same":"search"}}}',
  ])("不可合并的状态 %s 保留原文并告警", async (text) => {
    writeFileSync(file, text);
    await save("disabled");
    await save("disabledTools");
    expect(readFileSync(file, "utf8")).toBe(text);
    expect(writers).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("读取时保留可识别记录，写入时拒绝覆盖部分损坏的状态", async () => {
    const text = JSON.stringify({ ...initial, disabled: { A: false, B: ["same"] } });
    writeFileSync(file, text);
    expect(await storeApi.loadUserState(file)).toEqual(new Map([["B", new Set(["same"])]]));
    expect(await storeApi.loadDisabledTools(file)).toEqual(
      storeApi.parseDisabledTools(initial.disabledTools),
    );
    await save("disabled");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(readFileSync(file, "utf8")).toBe(text);
  });

  it("目标为目录时保留目录且不进入替换", async () => {
    await storeApi.saveUserState(dir, units(), warn);
    expect(writers).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(readdirSync(dir)).toEqual(["custom.json"]);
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
    await save("disabled");
    expect(writers).toHaveBeenCalledTimes(9);
    expect(readdirSync(dir)).toEqual(["custom.json"]);
    expect(readFileSync(file, "utf8")).toBe(bytes);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("EPERM"));
    writers.mockReset();
    await save("disabledTools");
    expect(disk()).toEqual(expected("disabledTools"));
  });

  it.each([1, 2])("启动第 %i 次读失败向上抛，恢复后重新装配", async (step) => {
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
    await instance.initMiddleware();
    expect(instance.disabledByRoot.get("B")).toEqual(new Set(["same"]));
    expect(instance.disabledTools.get("B")?.get("same")).toEqual(new Set(["search"]));
    await instance.dispose();
  });

  it("仅更改 A/same/search，未载入的 B 和同名工具经重启保持，解除 A 后仍保留 B", async () => {
    const instance = manager();
    readers.mockRejectedValueOnce(unitShapeErrno("EIO"));
    await instance.setToolDisabled("A", "same", "search", true);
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
