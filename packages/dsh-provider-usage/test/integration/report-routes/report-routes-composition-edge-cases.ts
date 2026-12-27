/**
 * report-routes 组合根：#1248 路由 handler 边界判据（默认值/异常/缺省 skill）。
 *
 * 由 composition-root.test.ts 以原顺序注册；夹具复用 report-routes-composition-fixtures.ts，
 * 落盘一律进 isolatedDir；本模块不是测试文件（不计 --min / 不进测试收集面，仅由测试导入注册）。
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { LlmModelInfo, LlmResolvedModelInfo } from "@deepseek-ai/dsh-llm";
import {
  createReportRoutes,
  handleReportConfig,
  handleReportDetail,
  handleReportGenerate,
  handleReportModels,
  handleReportStatus,
  handleReports,
} from "../../../src/server/report-routes/interface.ts";
import type { ReportRoutesContext } from "../../../src/server/report-routes/interface.ts";
import type { ReportMeta } from "../../../src/server/execute/interface.ts";
import { reportHtmlFile, reportMetaFile } from "../../../src/server/execute/interface.ts";
import { previousClosedWindow } from "../../../src/server/schedule/interface.ts";
import type { ReportTask } from "../../../src/server/schedule/interface.ts";
import {
  DONE_TASK_ID,
  FAILED_TASK_ID,
  UNKNOWN_TASK_ID,
  callStatus,
  fakeReq,
  isolatedDir,
  stubReportCtx,
  type AnyHandler,
} from "./report-routes-composition-fixtures.ts";

const RAW_SECRET = "key=sk-edge-secret path=/private/report.json";

function ctxWithLlm(base: ReportRoutesContext, llm: Record<string, unknown>): ReportRoutesContext {
  return {
    ...base,
    ctx: { llm } as unknown as ReportRoutesContext["ctx"],
  };
}

function expectNoSecret(value: unknown): void {
  const text = JSON.stringify(value);
  expect(text).not.toContain("sk-edge-secret");
  expect(text).not.toContain("/private/report.json");
}

function writeIndex(root: string, lines: unknown[]): void {
  mkdirSync(join(root, "reports"), { recursive: true });
  writeFileSync(
    join(root, "reports", "index.jsonl"),
    lines.map((line) => JSON.stringify(line)).join("\n") + "\n",
    "utf8",
  );
}

function retryEntry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    period: "daily",
    key: "2026-09-09",
    startDay: "2026-09-09",
    endDay: "2026-09-09",
    route: { provider: "stub-p", model: "m1" },
    attempts: 2,
    maxAttempts: 5,
    nextRetryAt: 1234,
    terminal: false,
    reason: null,
    cycleId: "cycle-1",
    phase: "waiting",
    attemptObservations: [],
    usage: {
      inputTokens: 11,
      outputTokens: null,
      reasoningTokens: 3,
      totalTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      durationMs: 42,
    },
    ...overrides,
  };
}

function withRetryState(
  base: ReportRoutesContext,
  retryState: Record<string, unknown>,
): ReportRoutesContext {
  return {
    ...base,
    retryState: retryState as unknown as ReportRoutesContext["retryState"],
  };
}

function registerReportConfigEdgeCases(): void {
  describe("#1248 report-config：畸形宿主清单 / reasoning effort wire / 持久化失败 / retryState 注入", () => {
    it("GET 投影宿主 provider 清单：过滤非对象/无 string id，空 name 不输出，listDirs 缺省为空数组", async () => {
      const root = isolatedDir("dou-routes-edge-config-list-");
      const { ctx } = stubReportCtx(root);
      const custom = ctxWithLlm(ctx, {
        listProviders: () => [
          null,
          "raw-provider",
          { id: 123 },
          { id: "p1" },
          { id: "p2", name: "Provider Two" },
          { id: "p3", name: 42 },
        ],
      });
      const noDirs = { ...custom, listDirs: undefined };

      const response = await callStatus(
        handleReportConfig as AnyHandler,
        fakeReq({ method: "GET" }),
        noDirs,
      );

      expect(response.code).toBe(200);
      expect(response.body).toMatchObject({
        ok: true,
        providers: [{ id: "p1" }, { id: "p2", name: "Provider Two" }, { id: "p3" }],
        dirs: [],
      });
      expect((response.body as { promptDefaults?: unknown }).promptDefaults).toBeDefined();
    });

    it("GET listProviders 返回非数组时降级空清单", async () => {
      const root = isolatedDir("dou-routes-edge-config-nonarray-");
      const { ctx } = stubReportCtx(root);
      const custom = ctxWithLlm(ctx, { listProviders: () => ({ id: "not-array" }) });

      const response = await callStatus(
        handleReportConfig as AnyHandler,
        fakeReq({ method: "GET" }),
        custom,
      );

      expect(response.code).toBe(200);
      expect((response.body as { providers?: unknown[] }).providers).toEqual([]);
    });

    it("GET listProviders 抛错不连坐配置读取（providers 归空、配置照常 200）", async () => {
      const root = isolatedDir("dou-routes-edge-config-throw-");
      const { ctx } = stubReportCtx(root);
      const custom = ctxWithLlm(ctx, {
        listProviders: () => {
          throw new Error(RAW_SECRET);
        },
      });

      const response = await callStatus(
        handleReportConfig as AnyHandler,
        fakeReq({ method: "GET" }),
        custom,
      );

      expect(response.code).toBe(200);
      expect(response.body).toMatchObject({ ok: true, providers: [] });
      expectNoSecret(response.body);
    });

    it("POST 合法 reasoningEffort 字符串被接受并写入配置", async () => {
      const root = isolatedDir("dou-routes-edge-config-effort-ok-");
      const { ctx, cfg } = stubReportCtx(root);

      const response = await callStatus(
        handleReportConfig as AnyHandler,
        fakeReq({
          method: "POST",
          body: JSON.stringify({ reasoningEffort: "vendor::deep" }),
        }),
        ctx,
      );

      expect(response.code).toBe(200);
      expect(response.body).toMatchObject({ ok: true });
      expect((cfg._current() as { reasoningEffort?: unknown }).reasoningEffort).toBe(
        "vendor::deep",
      );
    });

    it.each([
      { label: "数组（有 length 属性）", value: ["x"] },
      { label: "带 length 的对象", value: { length: 2 } },
    ])(
      "POST reasoningEffort 为非字符串但带 length 的$label仍 400 且不改配置",
      async ({ value }) => {
        const root = isolatedDir("dou-routes-edge-config-effort-shape-");
        const { ctx, cfg } = stubReportCtx(root);
        const before = cfg._current();

        const response = await callStatus(
          handleReportConfig as AnyHandler,
          fakeReq({
            method: "POST",
            body: JSON.stringify({ reasoningEffort: value }),
          }),
          ctx,
        );

        expect(response.code).toBe(400);
        expect(response.body).toEqual({ error: "invalid-reasoning-effort" });
        expect(cfg._current()).toBe(before);
      },
    );

    it("POST 畸形 JSON 返回 400 bad-json 且不改配置", async () => {
      const root = isolatedDir("dou-routes-edge-config-badjson-");
      const { ctx, cfg } = stubReportCtx(root);
      const before = cfg._current();

      const response = await callStatus(
        handleReportConfig as AnyHandler,
        fakeReq({ method: "POST", body: "{not-json" }),
        ctx,
      );

      expect(response.code).toBe(400);
      expect(response.body).toEqual({ error: "bad-json" });
      expect(cfg._current()).toBe(before);
    });

    it("POST 配置服务 update 抛错返回 500 persist-failed 且不泄漏原始错误", async () => {
      const root = isolatedDir("dou-routes-edge-config-persist-");
      const { ctx } = stubReportCtx(root);
      const failingCfg = {
        ...ctx.reportCfgService,
        update: async (): Promise<void> => {
          throw new Error(RAW_SECRET);
        },
      };
      const custom = { ...ctx, reportCfgService: failingCfg };

      const response = await callStatus(
        handleReportConfig as AnyHandler,
        fakeReq({
          method: "POST",
          body: JSON.stringify({ daily: { enabled: true, time: "08:00" } }),
        }),
        custom,
      );

      expect(response.code).toBe(500);
      expect(response.body).toEqual({ error: "persist-failed" });
      expectNoSecret(response.body);
    });

    it("retryState 存在时配置 POST 经 retryState 读写 lastRun（不触 context 端口）", async () => {
      const root = isolatedDir("dou-routes-edge-config-retry-");
      const { ctx } = stubReportCtx(root);
      const calls: string[] = [];
      let contextReads = 0;
      let contextUpdates = 0;
      const custom = withRetryState(
        {
          ...ctx,
          readLastRun: async () => {
            contextReads += 1;
            return {};
          },
          updateLastRun: async () => {
            contextUpdates += 1;
          },
        },
        {
          readLastRun: async () => {
            calls.push("read");
            return {};
          },
          updateLastRun: async () => {
            calls.push("update");
          },
        },
      );

      const response = await callStatus(
        handleReportConfig as AnyHandler,
        fakeReq({
          method: "POST",
          body: JSON.stringify({ daily: { enabled: true, time: "08:00" } }),
        }),
        custom,
      );

      expect(response.code).toBe(200);
      expect(response.body).toMatchObject({ ok: true });
      expect(calls).toEqual(["read", "update"]);
      expect(contextReads).toBe(0);
      expect(contextUpdates).toBe(0);
    });

    it("配置未变化（changed=false）时读取 lastRun 但不调用 updateLastRun", async () => {
      const root = isolatedDir("dou-routes-edge-config-unchanged-");
      const { ctx } = stubReportCtx(root);
      const calls: string[] = [];
      const custom = withRetryState(ctx, {
        readLastRun: async () => {
          calls.push("read");
          return {};
        },
        updateLastRun: async () => {
          calls.push("update");
        },
      });

      const response = await callStatus(
        handleReportConfig as AnyHandler,
        fakeReq({ method: "POST", body: JSON.stringify({}) }),
        custom,
      );

      expect(response.code).toBe(200);
      expect(response.body).toMatchObject({ ok: true });
      expect(calls).toEqual(["read"]);
    });

    it("无 retryState 时配置 POST 经 context 注入读写 lastRun", async () => {
      const root = isolatedDir("dou-routes-edge-config-context-");
      const { ctx } = stubReportCtx(root);
      const calls: string[] = [];
      const custom = {
        ...ctx,
        readLastRun: async () => {
          calls.push("read");
          return {};
        },
        updateLastRun: async () => {
          calls.push("update");
        },
      };

      const response = await callStatus(
        handleReportConfig as AnyHandler,
        fakeReq({
          method: "POST",
          body: JSON.stringify({ daily: { enabled: true, time: "08:00" } }),
        }),
        custom,
      );

      expect(response.code).toBe(200);
      expect(calls).toEqual(["read", "update"]);
    });
  });
}

function registerReportModelsEdgeCases(): void {
  describe("#1248 report-models：known provider 逐项匹配 / 清单归一 / 超时与 timer 收口 / selectedModel 降级", () => {
    it("listProviders 含多 provider 时按 some 匹配（非 every）", async () => {
      const root = isolatedDir("dou-routes-edge-models-some-");
      const { ctx } = stubReportCtx(root);
      const custom = ctxWithLlm(ctx, {
        listProviders: () => [{ id: "other" }, { id: "stub-p" }],
        listModels: async () => [{ id: "m1" }],
      });

      const response = await callStatus(
        handleReportModels as AnyHandler,
        fakeReq({ method: "GET", url: "/?provider=stub-p" }),
        custom,
      );

      expect(response.code).toBe(200);
      expect(response.body).toEqual({ ok: true, models: [{ id: "m1" }] });
    });

    it("provider 空串即使注册表含空 id 也归 unknown-provider 且不调 listModels", async () => {
      const root = isolatedDir("dou-routes-edge-models-empty-provider-");
      const { ctx } = stubReportCtx(root);
      let listModelsCalls = 0;
      const custom = ctxWithLlm(ctx, {
        listProviders: () => [{ id: "" }],
        listModels: async () => {
          listModelsCalls += 1;
          return [{ id: "m1" }];
        },
      });

      const response = await callStatus(
        handleReportModels as AnyHandler,
        fakeReq({ method: "GET", url: "/?provider=" }),
        custom,
      );

      expect(response.code).toBe(200);
      expect(response.body).toEqual({ ok: false, reason: "unknown-provider" });
      expect(listModelsCalls).toBe(0);
    });

    it("listProviders 抛错按 unknown-provider 处理且不泄漏错误", async () => {
      const root = isolatedDir("dou-routes-edge-models-throw-provider-");
      const { ctx } = stubReportCtx(root);
      const custom = ctxWithLlm(ctx, {
        listProviders: () => {
          throw new Error(RAW_SECRET);
        },
        listModels: async () => [{ id: "m1" }],
      });

      const response = await callStatus(
        handleReportModels as AnyHandler,
        fakeReq({ method: "GET", url: "/?provider=stub-p" }),
        custom,
      );

      expect(response.code).toBe(200);
      expect(response.body).toEqual({ ok: false, reason: "unknown-provider" });
      expectNoSecret(response.body);
    });

    it("listModels 返回非数组时归一为空 models（不抛错）", async () => {
      const root = isolatedDir("dou-routes-edge-models-nonarray-");
      const { ctx } = stubReportCtx(root);
      const custom = ctxWithLlm(ctx, {
        listProviders: () => [{ id: "stub-p" }],
        listModels: async () => ({ id: "not-array" }),
      });

      const response = await callStatus(
        handleReportModels as AnyHandler,
        fakeReq({ method: "GET", url: "/?provider=stub-p" }),
        custom,
      );

      expect(response.code).toBe(200);
      expect(response.body).toEqual({ ok: true, models: [] });
    });

    it("listModels 项防御归一：丢弃无/空/非 string id，空或非 string name 不输出", async () => {
      const root = isolatedDir("dou-routes-edge-models-normalize-");
      const { ctx } = stubReportCtx(root);
      const custom = ctxWithLlm(ctx, {
        listProviders: () => [{ id: "stub-p" }],
        listModels: async () => [
          null,
          "raw",
          { id: "" },
          { id: 7 },
          { name: "no-id" },
          { id: "ok", name: "" },
          { id: "nick", name: "Nick" },
          { id: "numname", name: 9 },
          { id: "final", name: "Final" },
        ],
      });

      const response = await callStatus(
        handleReportModels as AnyHandler,
        fakeReq({ method: "GET", url: "/?provider=stub-p" }),
        custom,
      );

      expect(response.code).toBe(200);
      expect(response.body).toEqual({
        ok: true,
        models: [
          { id: "ok" },
          { id: "nick", name: "Nick" },
          { id: "numname" },
          { id: "final", name: "Final" },
        ],
      });
    });

    it("listModels 永不 settle 时 5s 收敛 discover-timeout 且不残留 timer", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      try {
        const root = isolatedDir("dou-routes-edge-models-timeout-");
        const { ctx } = stubReportCtx(root);
        const custom = ctxWithLlm(ctx, {
          listProviders: () => [{ id: "stub-p" }],
          listModels: () =>
            new Promise<LlmModelInfo[]>(() => {
              /* 永不 settle：由 deadline 收口 */
            }),
        });

        const pending = callStatus(
          handleReportModels as AnyHandler,
          fakeReq({ method: "GET", url: "/?provider=stub-p" }),
          custom,
        );
        await vi.advanceTimersByTimeAsync(4999);
        await vi.advanceTimersByTimeAsync(1);
        const response = await pending;

        expect(response.code).toBe(200);
        expect(response.body).toEqual({ ok: false, reason: "discover-timeout" });
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it("listModels 立即成功路径清理 5s deadline timer", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      try {
        const root = isolatedDir("dou-routes-edge-models-fast-timer-");
        const { ctx } = stubReportCtx(root);

        const response = await callStatus(
          handleReportModels as AnyHandler,
          fakeReq({ method: "GET", url: "/?provider=stub-p" }),
          ctx,
        );

        expect(response.code).toBe(200);
        expect(response.body).toEqual({ ok: true, models: [{ id: "m1" }] });
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it("listModels 抛普通错误归类 discover-failed 且不泄漏文案", async () => {
      const root = isolatedDir("dou-routes-edge-models-failed-");
      const { ctx } = stubReportCtx(root, { modelsError: RAW_SECRET });

      const response = await callStatus(
        handleReportModels as AnyHandler,
        fakeReq({ method: "GET", url: "/?provider=stub-p" }),
        ctx,
      );

      expect(response.code).toBe(200);
      expect(response.body).toEqual({ ok: false, reason: "discover-failed" });
      expectNoSecret(response.body);
    });

    it("selectedModel：resolver name 为空串时回落清单 name", async () => {
      const root = isolatedDir("dou-routes-edge-models-name-fallback-");
      const capability: LlmResolvedModelInfo = {
        provider: "stub-p",
        id: "m2",
        name: "",
      } as unknown as LlmResolvedModelInfo;
      const { ctx } = stubReportCtx(root, {
        models: [{ id: "m2", name: "Catalog M2" }],
        capability,
      });

      const response = await callStatus(
        handleReportModels as AnyHandler,
        fakeReq({ method: "GET", url: "/?provider=stub-p&model=m2" }),
        ctx,
      );

      expect(response.code).toBe(200);
      expect(response.body).toEqual({
        ok: true,
        models: [{ id: "m2", name: "Catalog M2" }],
        selectedModel: { id: "m2", name: "Catalog M2" },
      });
    });

    it("selectedModel：resolver name 非空串时优先于清单 name", async () => {
      const root = isolatedDir("dou-routes-edge-models-name-priority-");
      const { ctx } = stubReportCtx(root, {
        models: [{ id: "m2", name: "Catalog M2" }],
        capability: routeCapabilityWith({ id: "m2", name: "Resolver M2" }),
      });

      const response = await callStatus(
        handleReportModels as AnyHandler,
        fakeReq({ method: "GET", url: "/?provider=stub-p&model=m2" }),
        ctx,
      );

      expect(response.code).toBe(200);
      expect((response.body as { selectedModel?: unknown }).selectedModel).toEqual({
        id: "m2",
        name: "Resolver M2",
      });
    });

    it("selectedModel：resolver 无 reasoning 段时不输出 reasoning 且无 capabilityError", async () => {
      const root = isolatedDir("dou-routes-edge-models-no-reasoning-");
      const { ctx } = stubReportCtx(root, {
        models: [{ id: "m2" }],
        capability: routeCapabilityWith({ id: "m2", name: "Plain M2" }),
      });

      const response = await callStatus(
        handleReportModels as AnyHandler,
        fakeReq({ method: "GET", url: "/?provider=stub-p&model=m2" }),
        ctx,
      );

      expect(response.code).toBe(200);
      expect((response.body as { selectedModel?: unknown }).selectedModel).toStrictEqual({
        id: "m2",
        name: "Plain M2",
      });
    });

    it("selectedModel：effort description 仅 string 输出、缺省 description/defaultEffort 不创建对应键", async () => {
      const root = isolatedDir("dou-routes-edge-models-no-optional-");
      const capability = {
        provider: "stub-p",
        id: "m2",
        name: "Cap",
        reasoning: {
          efforts: [
            { id: "vendor::deep", name: "Deep", description: 42 },
            { id: "vendor::balanced", name: "Balanced", description: "说明" },
          ],
        },
      } as unknown as LlmResolvedModelInfo;
      const { ctx } = stubReportCtx(root, {
        models: [{ id: "m2" }],
        capability,
      });

      const response = await callStatus(
        handleReportModels as AnyHandler,
        fakeReq({ method: "GET", url: "/?provider=stub-p&model=m2" }),
        ctx,
      );

      expect(response.code).toBe(200);
      const selected = (response.body as { selectedModel?: Record<string, unknown> }).selectedModel;
      const reasoning = selected?.reasoning as Record<string, unknown> | undefined;
      expect(reasoning).toBeDefined();
      const efforts = reasoning?.efforts as Array<Record<string, unknown>>;
      expect(efforts).toEqual([
        { id: "vendor::deep", name: "Deep" },
        { id: "vendor::balanced", name: "Balanced", description: "说明" },
      ]);
      expect(Object.hasOwn(efforts[0]!, "description")).toBe(false);
      expect(Object.hasOwn(reasoning!, "defaultEffort")).toBe(false);
    });
  });
}

function routeCapabilityWith(over: Record<string, unknown>): LlmResolvedModelInfo {
  return {
    provider: "stub-p",
    id: "m2",
    name: "Resolver",
    ...over,
  } as unknown as LlmResolvedModelInfo;
}

function registerReportHistoryEdgeCases(): void {
  describe("#1248 reports/detail：响应体 ok 字段 / 详情成功与 meta 缺失分支 / sanitize", () => {
    it("GET reports 返回完整 ok:true + reports 数组", async () => {
      const root = isolatedDir("dou-routes-edge-reports-list-");
      const { ctx } = stubReportCtx(root);

      const response = await callStatus(
        handleReports as AnyHandler,
        fakeReq({ method: "GET" }),
        ctx,
      );

      expect(response.code).toBe(200);
      expect(response.body).toEqual({ ok: true, reports: [] });
    });

    it("report-detail 非法 period 返回精确 400 invalid-period", async () => {
      const root = isolatedDir("dou-routes-edge-detail-period-");
      const { ctx } = stubReportCtx(root);

      const response = await callStatus(
        handleReportDetail as AnyHandler,
        fakeReq({ method: "GET", url: "/?period=bogus&key=2026-09-09" }),
        ctx,
      );

      expect(response.code).toBe(400);
      expect(response.body).toEqual({ error: "invalid-period" });
    });

    it("report-detail 非法 key 返回精确 400 invalid-key", async () => {
      const root = isolatedDir("dou-routes-edge-detail-key-");
      const { ctx } = stubReportCtx(root);

      const response = await callStatus(
        handleReportDetail as AnyHandler,
        fakeReq({ method: "GET", url: "/?period=daily&key=2026-9-9" }),
        ctx,
      );

      expect(response.code).toBe(400);
      expect(response.body).toEqual({ error: "invalid-key" });
    });

    it("report-detail 文件齐全：返回净化 HTML 与解析后的 meta", async () => {
      const root = isolatedDir("dou-routes-edge-detail-ok-");
      const { ctx } = stubReportCtx(root);
      mkdirSync(join(root, "reports"), { recursive: true });
      writeFileSync(
        reportHtmlFile(root, "daily", "2026-09-09"),
        "<script>alert(1)</script><p>报告正文</p>",
        "utf8",
      );
      const meta = { ok: true, provider: "stub-p", model: "m1" };
      writeFileSync(reportMetaFile(root, "daily", "2026-09-09"), JSON.stringify(meta), "utf8");

      const response = await callStatus(
        handleReportDetail as AnyHandler,
        fakeReq({ method: "GET", url: "/?period=daily&key=2026-09-09" }),
        ctx,
      );

      expect(response.code).toBe(200);
      expect(response.body).toMatchObject({ ok: true, meta });
      const html = (response.body as { html?: string }).html ?? "";
      expect(html).toContain("<p>报告正文</p>");
      expect(html).not.toContain("<script");
    });

    it("report-detail HTML 缺失返回 404 report-not-found", async () => {
      const root = isolatedDir("dou-routes-edge-detail-nohtml-");
      const { ctx } = stubReportCtx(root);

      const response = await callStatus(
        handleReportDetail as AnyHandler,
        fakeReq({ method: "GET", url: "/?period=daily&key=2026-09-09" }),
        ctx,
      );

      expect(response.code).toBe(404);
      expect(response.body).toEqual({ error: "report-not-found" });
    });

    it("report-detail HTML 存在但 meta 缺失返回 404 report-not-found", async () => {
      const root = isolatedDir("dou-routes-edge-detail-nometa-");
      const { ctx } = stubReportCtx(root);
      mkdirSync(join(root, "reports"), { recursive: true });
      writeFileSync(reportHtmlFile(root, "daily", "2026-09-09"), "<p>x</p>", "utf8");

      const response = await callStatus(
        handleReportDetail as AnyHandler,
        fakeReq({ method: "GET", url: "/?period=daily&key=2026-09-09" }),
        ctx,
      );

      expect(response.code).toBe(404);
      expect(response.body).toEqual({ error: "report-not-found" });
    });

    it("report-detail meta JSON 损坏返回 404 report-not-found", async () => {
      const root = isolatedDir("dou-routes-edge-detail-badmeta-");
      const { ctx } = stubReportCtx(root);
      mkdirSync(join(root, "reports"), { recursive: true });
      writeFileSync(reportHtmlFile(root, "daily", "2026-09-09"), "<p>x</p>", "utf8");
      writeFileSync(reportMetaFile(root, "daily", "2026-09-09"), "{bad-json", "utf8");

      const response = await callStatus(
        handleReportDetail as AnyHandler,
        fakeReq({ method: "GET", url: "/?period=daily&key=2026-09-09" }),
        ctx,
      );

      expect(response.code).toBe(404);
      expect(response.body).toEqual({ error: "report-not-found" });
    });
  });
}

function registerReportGenerateEdgeCases(): void {
  describe("#1248 report-generate：入队/复用/force/retry 409/503 精确响应", () => {
    it("畸形 JSON → 400 bad-json", async () => {
      const root = isolatedDir("dou-routes-edge-gen-badjson-");
      const { ctx } = stubReportCtx(root);

      const response = await callStatus(
        handleReportGenerate as AnyHandler,
        fakeReq({ method: "POST", body: "{bad" }),
        ctx,
      );

      expect(response.code).toBe(400);
      expect(response.body).toEqual({ error: "bad-json" });
    });

    it("period 非字符串 → 400 invalid-period", async () => {
      const root = isolatedDir("dou-routes-edge-gen-period-type-");
      const { ctx } = stubReportCtx(root);

      const response = await callStatus(
        handleReportGenerate as AnyHandler,
        fakeReq({ method: "POST", body: JSON.stringify({ period: 123 }) }),
        ctx,
      );

      expect(response.code).toBe(400);
      expect(response.body).toEqual({ error: "invalid-period" });
    });

    it("非 force 空索引入队：202 精确 taskId，submit 收到 force:false 的上一完整周期", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const now = Date.UTC(2026, 8, 10, 12, 0, 0);
        vi.setSystemTime(now);
        const root = isolatedDir("dou-routes-edge-gen-queue-");
        const { ctx } = stubReportCtx(root);
        const due = previousClosedWindow("daily", ctx.reportCfgService.get(), now);
        const inputs: unknown[] = [];
        const custom = {
          ...ctx,
          reportQueue: {
            ...ctx.reportQueue,
            submit: (input: unknown) => {
              inputs.push(input);
              return { taskId: DONE_TASK_ID, existing: false };
            },
          },
        };

        const response = await callStatus(
          handleReportGenerate as AnyHandler,
          fakeReq({ method: "POST", body: JSON.stringify({ period: "daily" }) }),
          custom,
        );

        expect(response.code).toBe(202);
        expect(response.body).toEqual({ ok: true, taskId: DONE_TASK_ID });
        expect(inputs).toEqual([{ ...due, force: false }]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("force=true 走 submitForce（保留 this 与 force:true 输入）、202 精确响应", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const now = Date.UTC(2026, 8, 10, 12, 0, 0);
        vi.setSystemTime(now);
        const root = isolatedDir("dou-routes-edge-gen-force-");
        const { ctx } = stubReportCtx(root);
        const due = previousClosedWindow("daily", ctx.reportCfgService.get(), now);
        const taskId = "55555555-5555-4555-8555-555555555555";
        const captured: unknown[] = [];
        const queue = {
          submit: () => ({ taskId: DONE_TASK_ID, existing: false }),
          get: () => undefined,
          submitForce(this: unknown, input: unknown) {
            const self = this as { marker?: string } | undefined;
            expect(self?.marker).toBe("queue-instance");
            captured.push(input);
            return Promise.resolve({ taskId, existing: false });
          },
          marker: "queue-instance",
        };
        const custom = { ...ctx, reportQueue: queue };

        const response = await callStatus(
          handleReportGenerate as AnyHandler,
          fakeReq({ method: "POST", body: JSON.stringify({ period: "daily", force: true }) }),
          custom,
        );

        expect(response.code).toBe(202);
        expect(response.body).toEqual({ ok: true, taskId });
        expect(captured).toEqual([{ ...due, force: true }]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("索引仅含不匹配/未成功的干扰记录时不误复用：正常 202 入队", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const now = Date.UTC(2026, 8, 10, 12, 0, 0);
        vi.setSystemTime(now);
        const root = isolatedDir("dou-routes-edge-gen-decoy-");
        const { ctx } = stubReportCtx(root);
        const due = previousClosedWindow("daily", ctx.reportCfgService.get(), now);
        writeIndex(root, [
          { period: "weekly", key: due.key, ok: true },
          { period: "daily", key: "2020-01-01", ok: true },
          { period: "daily", key: due.key, ok: false },
          { period: "daily", key: due.key, ok: "true" },
        ]);
        let submits = 0;
        const custom = {
          ...ctx,
          reportQueue: {
            ...ctx.reportQueue,
            submit: () => {
              submits += 1;
              return { taskId: DONE_TASK_ID, existing: false };
            },
          },
        };

        const response = await callStatus(
          handleReportGenerate as AnyHandler,
          fakeReq({ method: "POST", body: JSON.stringify({ period: "daily" }) }),
          custom,
        );

        expect(response.code).toBe(202);
        expect(response.body).toEqual({ ok: true, taskId: DONE_TASK_ID });
        expect(submits).toBe(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("已有成功报告且无 retryState：复用 200 精确 body、不入队、不触 reconcileIndex", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const now = Date.UTC(2026, 8, 10, 12, 0, 0);
        vi.setSystemTime(now);
        const root = isolatedDir("dou-routes-edge-gen-reuse-");
        const { ctx } = stubReportCtx(root);
        const due = previousClosedWindow("daily", ctx.reportCfgService.get(), now);
        const meta = {
          period: "daily",
          key: due.key,
          startDay: due.startDay,
          endDay: due.endDay,
          provider: "stub-p",
          model: "m1",
          generatedAt: now - 10,
          durationMs: 10,
          ok: true,
          cycleId: "cycle-9",
        };
        writeIndex(root, [meta]);
        let submits = 0;
        const custom = {
          ...ctx,
          reportQueue: {
            ...ctx.reportQueue,
            submit: () => {
              submits += 1;
              return { taskId: DONE_TASK_ID, existing: false };
            },
          },
        };

        const response = await callStatus(
          handleReportGenerate as AnyHandler,
          fakeReq({ method: "POST", body: JSON.stringify({ period: "daily" }) }),
          custom,
        );

        expect(response.code).toBe(200);
        expect(response.body).toEqual({ ok: true, meta, reused: true });
        expect(submits).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it("复用路径 retryState 存在：reconcileIndex 精确收到 indexed:true 与 cycleId", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const now = Date.UTC(2026, 8, 10, 12, 0, 0);
        vi.setSystemTime(now);
        const root = isolatedDir("dou-routes-edge-gen-reconcile-");
        const { ctx } = stubReportCtx(root);
        const due = previousClosedWindow("daily", ctx.reportCfgService.get(), now);
        const meta = {
          period: "daily",
          key: due.key,
          startDay: due.startDay,
          endDay: due.endDay,
          provider: "stub-p",
          model: "m1",
          generatedAt: now - 10,
          durationMs: 10,
          ok: true,
          cycleId: "cycle-9",
        };
        writeIndex(root, [meta]);
        const reconciles: unknown[] = [];
        const custom = withRetryState(ctx, {
          reconcileIndex: async (input: unknown) => {
            reconciles.push(input);
            return true;
          },
        });

        const response = await callStatus(
          handleReportGenerate as AnyHandler,
          fakeReq({ method: "POST", body: JSON.stringify({ period: "daily" }) }),
          custom,
        );

        expect(response.code).toBe(200);
        expect(response.body).toEqual({ ok: true, meta, reused: true });
        expect(reconciles).toEqual([
          {
            period: "daily",
            key: due.key,
            indexed: true,
            cycleId: "cycle-9",
          },
        ]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("复用路径 reconcileIndex 抛错 → 503 retry-state-unavailable 且不入队", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const now = Date.UTC(2026, 8, 10, 12, 0, 0);
        vi.setSystemTime(now);
        const root = isolatedDir("dou-routes-edge-gen-reconcile-fail-");
        const { ctx } = stubReportCtx(root);
        const due = previousClosedWindow("daily", ctx.reportCfgService.get(), now);
        writeIndex(root, [
          {
            period: "daily",
            key: due.key,
            startDay: due.startDay,
            endDay: due.endDay,
            provider: "stub-p",
            model: "m1",
            generatedAt: now - 10,
            durationMs: 10,
            ok: true,
            cycleId: "cycle-9",
          },
        ]);
        let submits = 0;
        const custom = withRetryState(
          {
            ...ctx,
            reportQueue: {
              ...ctx.reportQueue,
              submit: () => {
                submits += 1;
                return { taskId: DONE_TASK_ID, existing: false };
              },
            },
          },
          {
            reconcileIndex: async () => {
              throw new Error(RAW_SECRET);
            },
          },
        );

        const response = await callStatus(
          handleReportGenerate as AnyHandler,
          fakeReq({ method: "POST", body: JSON.stringify({ period: "daily" }) }),
          custom,
        );

        expect(response.code).toBe(503);
        expect(response.body).toEqual({ ok: false, error: "retry-state-unavailable" });
        expect(submits).toBe(0);
        expectNoSecret(response.body);
      } finally {
        vi.useRealTimers();
      }
    });

    it("retryState 读失败 → 503 retry-state-unavailable（不泄漏错误）", async () => {
      const root = isolatedDir("dou-routes-edge-gen-retry-read-fail-");
      const { ctx } = stubReportCtx(root);
      const custom = withRetryState(ctx, {
        get: async () => {
          throw new Error(RAW_SECRET);
        },
      });

      const response = await callStatus(
        handleReportGenerate as AnyHandler,
        fakeReq({ method: "POST", body: JSON.stringify({ period: "daily" }) }),
        custom,
      );

      expect(response.code).toBe(503);
      expect(response.body).toEqual({ ok: false, error: "retry-state-unavailable" });
      expectNoSecret(response.body);
    });

    it("retryState 无条目 → 正常入队 202", async () => {
      const root = isolatedDir("dou-routes-edge-gen-retry-empty-");
      const { ctx } = stubReportCtx(root);
      const custom = withRetryState(ctx, { get: async () => undefined });

      const response = await callStatus(
        handleReportGenerate as AnyHandler,
        fakeReq({ method: "POST", body: JSON.stringify({ period: "daily" }) }),
        custom,
      );

      expect(response.code).toBe(202);
      expect(response.body).toEqual({ ok: true, taskId: DONE_TASK_ID });
    });

    it("non-force 遇 terminal 且 reason=null：409 精确 body（reason=terminal、terminalReason=null）", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const now = Date.UTC(2026, 8, 10, 12, 0, 0);
        vi.setSystemTime(now);
        const root = isolatedDir("dou-routes-edge-gen-terminal-null-");
        const { ctx } = stubReportCtx(root);
        const due = previousClosedWindow("daily", ctx.reportCfgService.get(), now);
        const entry = retryEntry({
          key: due.key,
          startDay: due.startDay,
          endDay: due.endDay,
          terminal: true,
          reason: null,
          phase: "terminal",
        });
        const custom = withRetryState(ctx, { get: async () => entry });

        const response = await callStatus(
          handleReportGenerate as AnyHandler,
          fakeReq({ method: "POST", body: JSON.stringify({ period: "daily" }) }),
          custom,
        );

        expect(response.code).toBe(409);
        expect(response.body).toEqual({
          ok: false,
          status: "terminal",
          reason: "terminal",
          retry: {
            attempts: 2,
            maxAttempts: 5,
            nextRetryAt: 1234,
            terminal: true,
            terminalReason: null,
            usage: entry.usage,
          },
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it("non-force 遇 terminal 且 reason 非空：409 reason 取 reason.code、terminalReason 完整投影", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const now = Date.UTC(2026, 8, 10, 12, 0, 0);
        vi.setSystemTime(now);
        const root = isolatedDir("dou-routes-edge-gen-terminal-code-");
        const { ctx } = stubReportCtx(root);
        const due = previousClosedWindow("daily", ctx.reportCfgService.get(), now);
        const entry = retryEntry({
          key: due.key,
          startDay: due.startDay,
          endDay: due.endDay,
          terminal: true,
          reason: { code: "quota", kind: "permanent" },
          phase: "terminal",
        });
        const custom = withRetryState(ctx, { get: async () => entry });

        const response = await callStatus(
          handleReportGenerate as AnyHandler,
          fakeReq({ method: "POST", body: JSON.stringify({ period: "daily" }) }),
          custom,
        );

        expect(response.code).toBe(409);
        expect(response.body).toMatchObject({
          ok: false,
          status: "terminal",
          reason: "quota",
          retry: {
            terminal: true,
            terminalReason: { code: "quota", kind: "permanent" },
          },
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it("non-force 遇 in-flight 非终态 → 409 busy 精确 body", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const now = Date.UTC(2026, 8, 10, 12, 0, 0);
        vi.setSystemTime(now);
        const root = isolatedDir("dou-routes-edge-gen-inflight-");
        const { ctx } = stubReportCtx(root);
        const due = previousClosedWindow("daily", ctx.reportCfgService.get(), now);
        const entry = retryEntry({
          key: due.key,
          startDay: due.startDay,
          endDay: due.endDay,
          terminal: false,
          phase: "in-flight",
        });
        const custom = withRetryState(ctx, { get: async () => entry });

        const response = await callStatus(
          handleReportGenerate as AnyHandler,
          fakeReq({ method: "POST", body: JSON.stringify({ period: "daily" }) }),
          custom,
        );

        expect(response.code).toBe(409);
        expect(response.body).toEqual({
          ok: false,
          status: "busy",
          reason: "retry-in-progress",
          retry: {
            attempts: 2,
            maxAttempts: 5,
            nextRetryAt: 1234,
            terminal: false,
            terminalReason: null,
            usage: entry.usage,
          },
        });
      } finally {
        vi.useRealTimers();
      }
    });
  });
}

function registerReportStatusEdgeCases(): void {
  describe("#1248 report-status：status 响应字段矩阵 / 非法 taskId / retry 读面", () => {
    const baseTask = (
      id: string,
      status: ReportTask["status"],
      extra: Partial<ReportTask> = {},
    ): ReportTask => ({
      id,
      period: "daily",
      key: "2026-09-09",
      startDay: "2026-09-09",
      endDay: "2026-09-09",
      force: false,
      status,
      createdAt: 1,
      updatedAt: 2,
      ...extra,
    });

    const cases: Array<{
      name: string;
      task: ReportTask;
      expected: Record<string, unknown>;
    }> = [
      {
        name: "done + meta + reused=true 全字段透出",
        task: baseTask(DONE_TASK_ID, "done", {
          meta: { ok: true, key: "k" } as unknown as ReportMeta,
          reused: true,
        }),
        expected: {
          ok: true,
          status: "done",
          meta: { ok: true, key: "k" },
          reused: true,
        },
      },
      {
        name: "done 无 meta / reused=false 不创建可选字段",
        task: baseTask(DONE_TASK_ID, "done", { reused: false }),
        expected: { ok: true, status: "done" },
      },
      {
        name: "failed 无 error 回落生成失败",
        task: baseTask(FAILED_TASK_ID, "failed"),
        expected: { ok: true, status: "failed", error: "生成失败" },
      },
      {
        name: "failed 有 error 时保留原 error 文案",
        task: baseTask(FAILED_TASK_ID, "failed", { error: "boom" }),
        expected: { ok: true, status: "failed", error: "boom" },
      },
      {
        name: "failed 携带 reused/meta 防御字段时不输出（仅 done 面透出）",
        task: baseTask(FAILED_TASK_ID, "failed", {
          error: "boom",
          reused: true,
          meta: { ok: true, key: "x" } as unknown as ReportMeta,
        }),
        expected: { ok: true, status: "failed", error: "boom" },
      },
      {
        name: "running 不输出 meta/reused/error",
        task: baseTask(UNKNOWN_TASK_ID, "running", {
          reused: true,
          meta: { ok: true, key: "y" } as unknown as ReportMeta,
        }),
        expected: { ok: true, status: "running" },
      },
      {
        name: "queued 不输出可选字段",
        task: baseTask(DONE_TASK_ID, "queued"),
        expected: { ok: true, status: "queued" },
      },
    ];

    for (const testCase of cases) {
      it(testCase.name, async () => {
        const root = isolatedDir("dou-routes-edge-status-matrix-");
        const { ctx } = stubReportCtx(root);
        const custom = {
          ...ctx,
          reportQueue: {
            ...ctx.reportQueue,
            get: (id: string) => (id === testCase.task.id ? testCase.task : undefined),
          },
        };

        const response = await callStatus(
          handleReportStatus as AnyHandler,
          fakeReq({ method: "GET", url: `/?taskId=${testCase.task.id}` }),
          custom,
        );

        expect(response.code).toBe(200);
        expect(response.body).toEqual(testCase.expected);
      });
    }

    it("非法 taskId 即使在队列中也不查询：404 task-not-found", async () => {
      const root = isolatedDir("dou-routes-edge-status-badid-");
      const { ctx } = stubReportCtx(root);
      let queueCalls = 0;
      const invalidId = "not-a-uuid";
      const task = baseTask(DONE_TASK_ID, "done");
      const custom = {
        ...ctx,
        reportQueue: {
          ...ctx.reportQueue,
          get: (id: string) => {
            queueCalls += 1;
            if (id === invalidId) return { ...task, id } as ReportTask;
            return ctx.reportQueue.get(id);
          },
        },
      };

      const response = await callStatus(
        handleReportStatus as AnyHandler,
        fakeReq({ method: "GET", url: `/?taskId=${invalidId}` }),
        custom,
      );

      expect(response.code).toBe(404);
      expect(response.body).toEqual({ error: "task-not-found" });
      expect(queueCalls).toBe(0);
    });

    it("有效 taskId 但队列无任务：404 task-not-found", async () => {
      const root = isolatedDir("dou-routes-edge-status-unknown-");
      const { ctx } = stubReportCtx(root);

      const response = await callStatus(
        handleReportStatus as AnyHandler,
        fakeReq({ method: "GET", url: `/?taskId=${UNKNOWN_TASK_ID}` }),
        ctx,
      );

      expect(response.code).toBe(404);
      expect(response.body).toEqual({ error: "task-not-found" });
    });

    it("retryState 返回条目时 status 响应携带完整 retry 视图", async () => {
      const root = isolatedDir("dou-routes-edge-status-retry-");
      const { ctx } = stubReportCtx(root);
      const entry = retryEntry({
        terminal: true,
        reason: { code: "quota", kind: "permanent" },
        phase: "terminal",
      });
      const custom = withRetryState(ctx, { get: async () => entry });

      const response = await callStatus(
        handleReportStatus as AnyHandler,
        fakeReq({ method: "GET", url: `/?taskId=${DONE_TASK_ID}` }),
        custom,
      );

      expect(response.code).toBe(200);
      expect(response.body).toEqual({
        ok: true,
        status: "done",
        retry: {
          attempts: 2,
          maxAttempts: 5,
          nextRetryAt: 1234,
          terminal: true,
          terminalReason: { code: "quota", kind: "permanent" },
          usage: entry.usage,
        },
      });
    });

    it("retryState 无条目时 status 响应不含 retry 键", async () => {
      const root = isolatedDir("dou-routes-edge-status-no-retry-");
      const { ctx } = stubReportCtx(root);
      const custom = withRetryState(ctx, { get: async () => undefined });

      const response = await callStatus(
        handleReportStatus as AnyHandler,
        fakeReq({ method: "GET", url: `/?taskId=${DONE_TASK_ID}` }),
        custom,
      );

      expect(response.code).toBe(200);
      expect(response.body).toEqual({ ok: true, status: "done" });
      expect(Object.hasOwn(response.body as object, "retry")).toBe(false);
    });

    it("retryState 读取抛错时 status 返回 503 retry-state-unavailable", async () => {
      const root = isolatedDir("dou-routes-edge-status-retry-fail-");
      const { ctx } = stubReportCtx(root);
      const custom = withRetryState(ctx, {
        get: async () => {
          throw new Error(RAW_SECRET);
        },
      });

      const response = await callStatus(
        handleReportStatus as AnyHandler,
        fakeReq({ method: "GET", url: `/?taskId=${DONE_TASK_ID}` }),
        custom,
      );

      expect(response.code).toBe(503);
      expect(response.body).toEqual({ ok: false, error: "retry-state-unavailable" });
      expectNoSecret(response.body);
    });
  });
}

function registerReportRoutesWiringEdgeCases(): void {
  describe("#1248 createReportRoutes：六路由 handler 实际委派到对应领域 handler", () => {
    it("六条 exact 路由按序返回且 handler 调用各自语义实现", async () => {
      const root = isolatedDir("dou-routes-edge-wiring-");
      const { ctx } = stubReportCtx(root);
      const routes = createReportRoutes(
        {
          reportConfig: "/cfg",
          reportModels: "/models",
          reports: "/reports",
          reportDetail: "/detail",
          reportGenerate: "/generate",
          reportGenerateStatus: "/generate/status",
        },
        ctx,
      );

      expect(routes.map((route) => route.path)).toEqual([
        "/cfg",
        "/models",
        "/reports",
        "/detail",
        "/generate",
        "/generate/status",
      ]);
      expect(routes.every((route) => route.kind === "exact" && route.auth === "anonymous")).toBe(
        true,
      );

      const expectations: Array<{
        path: string;
        req: ReturnType<typeof fakeReq>;
        code: number;
        check: (body: Record<string, unknown>) => void;
      }> = [
        {
          path: "/cfg",
          req: fakeReq({ method: "GET" }),
          code: 200,
          check: (body) => expect(body.ok).toBe(true),
        },
        {
          path: "/models",
          req: fakeReq({ method: "GET", url: "/?provider=stub-p" }),
          code: 200,
          check: (body) => expect(body).toMatchObject({ ok: true, models: [{ id: "m1" }] }),
        },
        {
          path: "/reports",
          req: fakeReq({ method: "GET" }),
          code: 200,
          check: (body) => expect(body).toEqual({ ok: true, reports: [] }),
        },
        {
          path: "/detail",
          req: fakeReq({ method: "GET", url: "/?period=bogus&key=x" }),
          code: 400,
          check: (body) => expect(body).toEqual({ error: "invalid-period" }),
        },
        {
          path: "/generate",
          req: fakeReq({ method: "POST", body: JSON.stringify({ period: "bogus" }) }),
          code: 400,
          check: (body) => expect(body).toEqual({ error: "invalid-period" }),
        },
        {
          path: "/generate/status",
          req: fakeReq({ method: "GET", url: "/?taskId=bad" }),
          code: 404,
          check: (body) => expect(body).toEqual({ error: "task-not-found" }),
        },
      ];

      for (const expected of expectations) {
        const route = routes.find((candidate) => candidate.path === expected.path);
        if (route === undefined) throw new Error(`missing route ${expected.path}`);
        const response = await callStatus(route.handler as AnyHandler, expected.req, ctx);
        expect(response.code, expected.path).toBe(expected.code);
        expected.check(response.body as Record<string, unknown>);
      }
    });
  });
}

export function registerReportRoutesEdgeCases(): void {
  registerReportConfigEdgeCases();
  registerReportModelsEdgeCases();
  registerReportHistoryEdgeCases();
  registerReportGenerateEdgeCases();
  registerReportStatusEdgeCases();
  registerReportRoutesWiringEdgeCases();
}
