/**
 * dsh-mcp-manager — unit：同路径写串行（R11 的指定用例）。
 *
 * 并发同路径的可判定判据只有「后写者的内容留在盘上」，而两次 rename 的先后在真实文件系统上
 * 由调度决定。这里只拦 `writeFile` 的**一拍**：第一次写挂起不返回，第二次写若越过队列就会
 * 自己跑完 writeFile + rename。挂起放行后，盘上留下的即后写者（有队列）/ 先写者（无队列）
 * ——去掉队列这条用例必然判红，不是装饰。除这一拍外，mkdir / writeFile / rename / 读取都是
 * 真实文件系统。
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFile, rename } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { unitShapeErrno } from "./unit-shape-store-support.ts";
import { saveDisabledTools } from "../../src/server/store/interface.ts";
import {
  configFile,
  readTextFile,
  readJsonFile,
  readTextFileStrict,
  writeFileAtomic,
} from "../../src/server/shared/interface.ts";

/** 挂起闸门：state.held 为真时，下一次 writeFile 等 release() 放行。 */
const gate = vi.hoisted(() => {
  const state = { calls: 0, held: false, release: (): void => {} };
  const released = new Promise<void>((resolve) => {
    state.release = resolve;
  });
  return { state, released };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    readFile: vi.fn(actual.readFile),
    rename: vi.fn(actual.rename),
    writeFile: async (...args: Parameters<typeof actual.writeFile>) => {
      gate.state.calls += 1;
      if (gate.state.held) {
        gate.state.held = false;
        await gate.released;
      }
      return actual.writeFile(...args);
    },
  };
});

vi.mock("node:timers/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:timers/promises")>()),
  setTimeout: vi.fn(async () => undefined),
}));

/** 轮询直到谓词为真；用于等「第一次 writeFile 已被调用」。 */
async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("等待 writeFile 调用超时");
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

/** 谁先到算谁：写已完成，或等待窗口耗尽。 */
async function settleOrWait(pending: Promise<void>, ms: number): Promise<void> {
  await Promise.race([
    pending.then(
      () => undefined,
      () => undefined,
    ),
    new Promise<void>((resolve) => setTimeout(resolve, ms)),
  ]);
}

describe("同路径并发写", () => {
  let home: string;
  let previousHome: string | undefined;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "dsh-mcp-queue-"));
    previousHome = process.env.DSH_HOME;
    process.env.DSH_HOME = home;
    gate.state.calls = 0;
    gate.state.held = false;
  });

  afterEach(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    vi.mocked(readFile).mockReset();
    vi.mocked(rename).mockReset();
    vi.mocked(delay).mockClear();
    vi.unstubAllGlobals();
    rmSync(home, { recursive: true, force: true });
  });

  it("两次并发写同一路径，盘上留下的是后写者", async () => {
    const target = configFile();
    gate.state.held = true;
    const first = writeFileAtomic(target, "first");
    await waitFor(() => gate.state.calls === 1);
    const second = writeFileAtomic(target, "second");
    // 有队列：second 排在 first 之后，这里只会等满窗口；无队列：second 当场写完 rename。
    await settleOrWait(second, 300);
    gate.state.release();
    await Promise.all([first, second]);
    expect(readFileSync(target, "utf8")).toBe("second");
  });
  function platform(value: string) {
    vi.stubGlobal("process", Object.create(process, { platform: { value } }));
  }

  it.each(["EPERM", "EBUSY", "EACCES"])("Windows %s 读写短锁恢复，复用临时名", async (code) => {
    platform("win32");
    const file = configFile();
    vi.mocked(rename).mockRejectedValueOnce(unitShapeErrno(code));
    await writeFileAtomic(file, '{"ok":true}');
    expect(gate.state.calls).toBe(1);
    expect(vi.mocked(rename).mock.calls).toEqual([
      [expect.any(String), file],
      [vi.mocked(rename).mock.calls[0][0], file],
    ]);
    vi.mocked(readFile).mockRejectedValueOnce(unitShapeErrno(code));
    expect(await readJsonFile(file)).toEqual({ ok: true });
    expect(readFile).toHaveBeenCalledTimes(2);
    expect(vi.mocked(delay).mock.calls).toEqual([[5], [5]]);
  });

  it("Windows 持续锁读写均退避八次，保留首错、清理临时文件且队列可恢复", async () => {
    platform("win32");
    const file = configFile();
    const first = unitShapeErrno("EPERM");
    const later = unitShapeErrno("EBUSY");
    const waits = [5, 10, 20, 40, 60, 75, 85, 85].map((ms) => [ms]);
    vi.mocked(rename).mockRejectedValueOnce(first).mockRejectedValue(later);
    await expect(writeFileAtomic(file, "failed")).rejects.toBe(first);
    expect(rename).toHaveBeenCalledTimes(9);
    expect(new Set(vi.mocked(rename).mock.calls.map(([path]) => path)).size).toBe(1);
    expect(gate.state.calls).toBe(1);
    expect(readdirSync(join(file, ".."))).toEqual([]);
    expect(vi.mocked(delay).mock.calls).toEqual(waits);
    vi.mocked(delay).mockClear();
    vi.mocked(rename).mockReset();
    await writeFileAtomic(file, "ok");
    expect(readFileSync(file, "utf8")).toBe("ok");
    vi.mocked(readFile).mockRejectedValueOnce(first).mockRejectedValue(later);
    await expect(readTextFileStrict(file)).rejects.toBe(first);
    expect(readFile).toHaveBeenCalledTimes(9);
    expect(vi.mocked(delay).mock.calls).toEqual(waits);
    expect(await readTextFile(file)).toBeNull();
    expect(readFile).toHaveBeenCalledTimes(18);
  });

  it.each([
    ["linux", "EPERM"],
    ["darwin", "EBUSY"],
    ["linux", "EACCES"],
    ["win32", "EIO"],
  ])("%s 的 %s 立即失败，无等待", async (os, code) => {
    platform(os);
    const cause = unitShapeErrno(code);
    vi.mocked(rename).mockRejectedValue(cause);
    vi.mocked(readFile).mockRejectedValue(cause);
    await expect(writeFileAtomic(configFile(), "x")).rejects.toBe(cause);
    await expect(readTextFileStrict(configFile())).rejects.toBe(cause);
    expect(rename).toHaveBeenCalledTimes(1);
    expect(readFile).toHaveBeenCalledTimes(1);
    expect(delay).not.toHaveBeenCalled();
  });

  it("自定义路径复用短锁替换，严格读取只对不存在返回 null", async () => {
    platform("win32");
    const file = join(home, "custom", "state.json");
    vi.mocked(rename).mockRejectedValueOnce(unitShapeErrno("EACCES"));
    await saveDisabledTools(file, new Map());
    expect(rename).toHaveBeenCalledTimes(2);
    expect(gate.state.calls).toBe(1);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ version: 1, disabledTools: {} });
    expect(await readTextFileStrict(configFile())).toBeNull();
  });
});
