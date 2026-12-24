/**
 * dsh-provider-usage — unit：refreshStats 取数前 provider 复检外壳（issue #71 方案 A1）。
 *
 * 行为级剧本在 client-revalidate.worker.mjs 中以独立子进程执行（其需替换
 * document/fetch/setInterval 全局对象——TLA 并发求值语义下同进程必与 smoke
 * 模块图内其他文件的 fetch 替换/恢复交错冲突，故进程隔离）。本外壳：
 * - 源码契约：A1 接线存在且被 refreshStats/detect 正确调用；
 * - 同步 spawn worker，校验退出码与 WORKER-PASS 标记。
 *
 * 结构：每个主题块一个 describe，每条断言一个 it。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { beforeAll, describe, expect, it } from "vitest";

const pkgDir = fileURLToPath(new URL("../../", import.meta.url));

describe("refreshStats 取数前 provider 复检外壳（issue #71 方案 A1）", () => {
  // ---------------------------------------------------------------- 源码契约：A1 接线存在

  describe("源码契约：A1 接线存在且被正确调用", () => {
    let src = "";
    beforeAll(() => {
      src = readFileSync(join(pkgDir, "src/client/index.tsx"), "utf8");
    });

    it("A1 检测半区函数已抽出", () => {
      expect(src.includes("async function revalidateProvider")).toBeTruthy();
    });

    it("refreshStats 取数前先复检 provider（A1 主接线）", () => {
      // H10 降级：原正则锁同函数内顺序，降为存在性；顺序语义由 worker 行为剧本钉
      // （场景1/2a/2b：复检→重拉→跟随可观测）。
      expect(
        src.includes("async function refreshStats") && src.includes("await revalidateProvider()"),
      ).toBeTruthy();
    });

    it("detect 复检变化 → 立即重拉（切换会话即时跟随）", () => {
      // detect 变化分支 → onProviderChanged 立即重拉；未变分支 → renderPill 后仅 current
      // 会话切换时补刷（#419 diff 语义：投影/运行态噪声帧不刷，收敛高频 /stats 调用）
      // H10 降级：顺序锁降为存在性（即时跟随由 worker 场景2a 钉）。
      expect(
        src.includes("const changed = await revalidateProvider();") &&
          src.includes("onProviderChanged()"),
      ).toBeTruthy();
    });

    it("detect 未变分支按 current diff 判定是否补刷（#419 去高频）", () => {
      // H10 降级：三段顺序锁降为存在性（去高频行为由 worker 场景覆盖）。
      expect(
        src.includes("renderPill();") &&
          src.includes("currentSessionId(sessions)") &&
          src.includes("lastDetectCurrent"),
      ).toBeTruthy();
    });

    it("客户端持有 catalog 缓存实例", () => {
      // #419/0.3：remote.models.catalog 兜底走缓存 loader（官方 catalog 同款），不再裸调跟随帧频率
      expect(src.includes("makeCatalogCache()")).toBeTruthy();
    });

    it("resolveProviderFromSession 注入缓存 loader", () => {
      expect(src.includes("catalogCache.load")).toBeTruthy();
    });

    it("卸载时失效目录缓存", () => {
      expect(src.includes("catalogCache.reset()")).toBeTruthy();
    });
  });

  // ---------------------------------------------------------------- 子进程行为级剧本

  describe("子进程行为级剧本", () => {
    let stdout = "";
    let workerFailed = false;
    let workerFailureDetail = "";

    beforeAll(() => {
      try {
        stdout = execFileSync(
          process.execPath,
          [join(pkgDir, "test/client-revalidate.worker.mjs")],
          {
            encoding: "utf8",
            timeout: 30000,
            stdio: ["ignore", "pipe", "pipe"],
            env: { ...process.env, NODE_NO_WARNINGS: "1" },
          },
        );
        workerFailed = false;
      } catch (error) {
        workerFailed = true;
        // execFileSync 抛错携带 status/stdout/stderr（子进程契约），unknown 收窄后取用。
        const err = error as { status?: unknown; stdout?: unknown; stderr?: unknown };
        workerFailureDetail = `client-revalidate.worker 子进程失败（exit=${err.status}）`;
        console.error("worker stdout:\n" + String(err.stdout ?? ""));
        console.error("worker stderr:\n" + String(err.stderr ?? ""));
      }
    });

    it("client-revalidate.worker 子进程退出码为 0", () => {
      expect(workerFailed, workerFailureDetail).toBe(false);
    });

    it("worker 打印 WORKER-PASS 标记", () => {
      expect(stdout).toMatch(/WORKER-PASS/);
    });
  });
});
