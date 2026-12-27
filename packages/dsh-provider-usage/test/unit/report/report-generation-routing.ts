/**
 * dsh-provider-usage report generation suites by natural responsibility.
 *
 * Assertion bodies, suite titles, tables, hooks, and fixtures are moved from the
 * single report runner. The runner imports these modules in original suite order.
 */
import { describe, expect, it } from "vitest";
import {
  CHUNKS,
  GEN,
  fakeLlm,
  generateReport,
  generateReportOutcome,
  resolveGenerateRoute,
  type ReportLlmService,
} from "./report-generation-support.ts";
import { GENERIC_CAPABILITY, RAW_PROVIDER_FAILURE } from "./report-generation-fixtures.ts";

describe("generate：路由解析异常稳定脱敏", () => {
  it("listModels 结构化 transient 返回 unresolved outcome，保留非空 ledger marker 且不 stream", async () => {
    const f = fakeLlm(CHUNKS);
    const llm: ReportLlmService = {
      ...f.llm,
      listModels: async () => {
        throw { code: "TIMEOUT", message: RAW_PROVIDER_FAILURE };
      },
    };
    const route = await resolveGenerateRoute({ llm, provider: "", model: "" });

    expect(route).toMatchObject({
      status: "failure",
      unresolved: true,
      failure: { kind: "transient", code: "route-resolution-failed" },
    });
    expect(route.route.provider).not.toBe("");
    expect(route.route.model).not.toBe("");
    expect(JSON.stringify(route)).not.toContain(RAW_PROVIDER_FAILURE);
    expect(f.seen.calls).toHaveLength(0);
  });

  it("listModels 未知异常 fail closed，不标记为 transient", async () => {
    const f = fakeLlm(CHUNKS, { throwInListModels: RAW_PROVIDER_FAILURE });
    const route = await resolveGenerateRoute({ llm: f.llm, provider: "", model: "" });

    expect(route).toMatchObject({
      status: "failure",
      unresolved: false,
      failure: { kind: "unknown", code: "route-resolution-failed" },
    });
    expect(JSON.stringify(route)).not.toContain(RAW_PROVIDER_FAILURE);
    expect(f.seen.calls).toHaveLength(0);
  });

  it("空 route 永不 stream", async () => {
    const f = fakeLlm(CHUNKS);
    const result = await generateReportOutcome(
      GEN({
        llm: f.llm,
        route: { status: "success", route: { provider: "", model: "" } },
      }),
    );

    expect(result).toMatchObject({
      status: "failure",
      failure: { kind: "permanent", code: "route-unavailable" },
      result: {
        body: "",
        meta: { ok: false, error: "无可用的已注册 provider/model（须先在 dsh 注册适配器路由）" },
      },
    });
    expect(f.seen.calls).toHaveLength(0);
  });

  it.each([
    { name: "listProviders", options: { throwInListProviders: RAW_PROVIDER_FAILURE } },
    { name: "listModels", options: { throwInListModels: RAW_PROVIDER_FAILURE } },
  ])("$name 抛错返回固定安全错误且不启动 stream", async ({ options }) => {
    const f = fakeLlm(CHUNKS, options);

    const result = await generateReport(GEN({ llm: f.llm }));

    expect(result.meta).toMatchObject({ ok: false, error: "模型路由解析失败" });
    expect(result.body).toBe("");
    expect(result.meta.error).not.toContain("sk-test-not-a-real-key");
    expect(result.meta.error).not.toContain("/home/private/report.json");
    expect(result.meta.error).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    expect(f.seen.calls).toHaveLength(0);
  });
});

describe("#1248 路由轮廓边界：未解析任一形态 / 空候选 / 快照字段 / 解析期取消", () => {
  it.each([
    {
      name: "provider 为未解析占位",
      route: { provider: "__dsh_provider_usage_unresolved__", model: "m" },
    },
    {
      name: "model 为未解析占位",
      route: { provider: "p", model: "__dsh_provider_usage_unresolved__" },
    },
    { name: "provider 为空串", route: { provider: "", model: "m" } },
    { name: "model 为空串", route: { provider: "p", model: "" } },
  ])("未解析路由形态：$name 一律 route-unavailable 且不 stream", async ({ route }) => {
    const f = fakeLlm(CHUNKS);
    const outcome = await generateReportOutcome(
      GEN({
        llm: f.llm,
        provider: "opts-provider",
        model: "opts-model",
        route: { status: "success", route },
      }),
    );

    expect(outcome).toMatchObject({
      status: "failure",
      failure: { kind: "permanent", code: "route-unavailable" },
      result: {
        body: "",
        meta: {
          ok: false,
          error: "无可用的已注册 provider/model（须先在 dsh 注册适配器路由）",
        },
      },
    });
    expect(f.seen.calls).toHaveLength(0);
  });

  it("provider 空串 + 显式 model 但无 provider 候选 → route-unavailable（不返回空 provider 成功）", async () => {
    const f = fakeLlm(CHUNKS, { noProviders: true });
    const route = await resolveGenerateRoute({
      llm: f.llm,
      provider: "",
      model: "explicit-model",
    });

    expect(route).toMatchObject({
      status: "failure",
      failure: { kind: "permanent", code: "route-unavailable" },
      route: {
        provider: "__dsh_provider_usage_unresolved__",
        model: "__dsh_provider_usage_unresolved__",
      },
    });
    expect(f.seen.listModelsCalls).toEqual([]);
  });

  it("显式 provider + 空 model 但 listModels 无候选 → route-unavailable（不返回空 model 成功）", async () => {
    const f = fakeLlm(CHUNKS, { noModels: true });
    const route = await resolveGenerateRoute({
      llm: f.llm,
      provider: "explicit-provider",
      model: "",
    });

    expect(route).toMatchObject({
      status: "failure",
      failure: { kind: "permanent", code: "route-unavailable" },
      route: {
        provider: "__dsh_provider_usage_unresolved__",
        model: "__dsh_provider_usage_unresolved__",
      },
    });
    expect(f.seen.listModelsCalls).toEqual(["explicit-provider"]);
  });

  it("空 provider/model 解析为注册序首个并落 route 快照（无 reasoningEffort 键）", async () => {
    const f = fakeLlm(CHUNKS);
    const route = await resolveGenerateRoute({ llm: f.llm, provider: "", model: "" });

    expect(route).toEqual({
      status: "success",
      route: { provider: "prov-a", model: "model-a" },
    });
  });

  it("显式 provider/model/reasoningEffort 落 route 快照（effort 字段保留）", async () => {
    const f = fakeLlm(CHUNKS);
    const route = await resolveGenerateRoute({
      llm: f.llm,
      provider: "prov-b",
      model: "custom-model",
      reasoningEffort: "vendor::deep",
    });

    expect(route).toEqual({
      status: "success",
      route: { provider: "prov-b", model: "custom-model", reasoningEffort: "vendor::deep" },
    });
  });

  it("failure 路由状态即使携带已解析 route 也拒绝进入 stream", async () => {
    const f = fakeLlm(CHUNKS);
    const outcome = await generateReportOutcome(
      GEN({
        llm: f.llm,
        route: {
          status: "failure",
          route: { provider: "p-resolved", model: "m-resolved" },
          failure: { kind: "transient", code: "route-resolution-failed" },
        },
      }),
    );

    expect(outcome).toMatchObject({
      status: "failure",
      failure: { kind: "transient", code: "route-resolution-failed" },
      result: { body: "", meta: { ok: false, error: "模型路由解析失败" } },
    });
    expect(f.seen.calls).toHaveLength(0);
  });

  it("路由解析期间取消优先于 capability 探测（resolver 不调用、route 解析后立即 aborted）", async () => {
    const controller = new AbortController();
    const f = fakeLlm(CHUNKS, { capability: GENERIC_CAPABILITY });
    const baseListModels = f.llm.listModels;
    f.llm.listModels = async (provider: string) => {
      controller.abort();
      return baseListModels(provider);
    };

    const outcome = await generateReportOutcome(
      GEN({
        llm: f.llm,
        provider: "",
        model: "",
        reasoningEffort: "vendor::deep",
        signal: controller.signal,
      }),
    );

    expect(outcome).toMatchObject({
      status: "failure",
      failure: { kind: "aborted", code: "request-aborted" },
      result: { body: "", meta: { ok: false, error: "模型请求已取消" } },
    });
    expect(f.seen.resolveCalls).toHaveLength(0);
    expect(f.seen.calls).toHaveLength(0);
  });

  it("未传 signal 时 GenerateOptions 不创建 signal 属性", async () => {
    const f = fakeLlm(CHUNKS);
    const outcome = await generateReportOutcome(
      GEN({ llm: f.llm, provider: "generic-provider", model: "generic-model" }),
    );

    expect(outcome.status).toBe("success");
    expect(f.seen.calls).toHaveLength(1);
    expect(Object.hasOwn(f.seen.calls[0]!, "signal")).toBe(false);
  });
});
