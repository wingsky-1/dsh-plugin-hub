// @vitest-environment happy-dom
/**
 * dsh-provider-usage — 设置页「用量可视化」区块（settings/usage.tsx）行为判据。
 *
 * 守的事实：
 * - 挂载对 /trend 发 5 个日面请求（total n=180 + input/output/cacheRead/cacheWrite n=7），
 *   请求带 Accept/cache=no-store；
 * - 加载/失败/空态三态与失败回显（HTTP 非 2xx、坏形状、网络拒绝）；
 * - 今日综合环与模型分担环从数据派生（最新有数日选取、窗口合计 Top 占比、占位符）；
 * - 指标小卡、热力网格与范围切换（纯前端重算、不重发请求）；
 * - 各启用 provider 的状态点色调/元信息/正文三态（capsuleHtml 优先于 error，缺省 noData）。
 *
 * 时间纪律：本文件不用假时钟；render 后只经 act 排空 microtask，不依赖真实 sleep。
 * 离线纪律：fetch 为手写窄假件（按 metric 回传固定 JSON 体），不实现服务端聚合。
 */
import * as React from "react";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  bindPlainLocale,
  bindTestLocale,
  jsonResponse,
  settleMicrotasks,
} from "./settings-test-utils.ts";

(globalThis as Record<string, unknown>).__DSH_ROUTES__ = undefined;
const { UsageSection } = await import("../../src/client/settings/usage.tsx");

type StatsByProvider = React.ComponentProps<typeof UsageSection>["statsByProvider"];

interface FetchCall {
  url: URL;
  init: RequestInit | undefined;
}

interface Reply {
  status?: number;
  body?: unknown;
}

type ReplyFactory = () => Reply | Promise<Reply>;
type Metric = "total" | "input" | "output" | "cacheRead" | "cacheWrite";

const METRICS: readonly Metric[] = ["total", "input", "output", "cacheRead", "cacheWrite"];

interface DayBucketFixture {
  key: string;
  total: number | null;
  parts: Array<{ provider: string; model: string | null; value: number | null }>;
}

interface DaySummaryFixture {
  total: number | null;
  calls: number;
  peakKey: string | null;
  prevTotal: number | null;
  prevComplete: boolean;
}

const emptySummary: DaySummaryFixture = {
  total: null,
  calls: 0,
  peakKey: null,
  prevTotal: null,
  prevComplete: true,
};

function dayBody(series: DayBucketFixture[], summary: Partial<DaySummaryFixture> = {}): unknown {
  return { ok: true, series, summary: { ...emptySummary, ...summary } };
}

const realFetch = globalThis.fetch;
let calls: FetchCall[];

function installTrendFetch(overrides: Partial<Record<Metric, Reply | ReplyFactory>> = {}): void {
  const empty: Reply = { body: dayBody([]) };
  const fake = async (input: unknown, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input), "http://localhost");
    calls.push({ url, init });
    const metric = url.searchParams.get("metric");
    if (metric === null || !METRICS.includes(metric as Metric)) {
      throw new Error(`unexpected metric: ${String(metric)}`);
    }
    const entry = overrides[metric as Metric] ?? empty;
    const reply = typeof entry === "function" ? await entry() : entry;
    return jsonResponse(reply.body, reply.status);
  };
  globalThis.fetch = fake as unknown as typeof fetch;
}

function mount(statsByProvider: StatsByProvider = {}): ReturnType<typeof render> {
  return render(React.createElement(UsageSection, { statsByProvider }));
}

function nextText(view: ReturnType<typeof render>, label: string): string | null {
  return view.getByText(label).nextElementSibling?.textContent ?? null;
}

function heatTitles(view: ReturnType<typeof render>): string[] {
  return Array.from(view.container.querySelectorAll("[title]"))
    .map((el) => el.getAttribute("title") ?? "")
    .filter((value) => value.startsWith("2026-"));
}

function donutCenterTop(view: ReturnType<typeof render>, subTitle: string): string | null {
  const sub = view.container.querySelector(`[title="${subTitle}"]`);
  return sub?.previousElementSibling?.textContent ?? null;
}

beforeEach(() => {
  calls = [];
  bindTestLocale();
});

afterEach(() => {
  cleanup();
  globalThis.fetch = realFetch;
  bindPlainLocale();
});

describe("UsageSection：请求路由与加载态", () => {
  it("挂载即发 5 个 /trend 日面请求（total 180 天，IO 四指标 7 天）并带 Accept/no-store", async () => {
    installTrendFetch();
    const view = mount();
    expect(view.getByText("usageLoading")).toBeTruthy();
    await settleMicrotasks();

    expect(calls.map((call) => `${call.url.pathname}${call.url.search}`)).toEqual([
      "/api/dsh-provider-usage/trend?granularity=day&metric=total&n=180",
      "/api/dsh-provider-usage/trend?granularity=day&metric=input&n=7",
      "/api/dsh-provider-usage/trend?granularity=day&metric=output&n=7",
      "/api/dsh-provider-usage/trend?granularity=day&metric=cacheRead&n=7",
      "/api/dsh-provider-usage/trend?granularity=day&metric=cacheWrite&n=7",
    ]);
    expect(calls.map((call) => call.init?.headers)).toEqual([
      { Accept: "application/json" },
      { Accept: "application/json" },
      { Accept: "application/json" },
      { Accept: "application/json" },
      { Accept: "application/json" },
    ]);
    expect(calls.map((call) => call.init?.cache)).toEqual([
      "no-store",
      "no-store",
      "no-store",
      "no-store",
      "no-store",
    ]);
  });

  it("五个请求未返回前显示加载提示，全部返回后切入今日概览", async () => {
    const pending: Array<(reply: Reply) => void> = [];
    const deferred: ReplyFactory = () =>
      new Promise<Reply>((resolve) => {
        pending.push(resolve);
      });
    installTrendFetch({
      total: deferred,
      input: deferred,
      output: deferred,
      cacheRead: deferred,
      cacheWrite: deferred,
    });
    const view = mount();
    expect(view.getByText("usageLoading")).toBeTruthy();
    expect(view.queryByText("usageToday")).toBeNull();
    expect(pending).toHaveLength(5);

    await act(async () => {
      for (const resolve of pending) resolve({ body: dayBody([]) });
    });
    await settleMicrotasks();

    expect(view.queryByText("usageLoading")).toBeNull();
    expect(view.getByText("usageToday")).toBeTruthy();
  });
});

describe("UsageSection：概览渲染派生", () => {
  it("有数日概览：IO 环取最新非空日、模型环按窗口占比、小卡与热力网格按数据投射", async () => {
    installTrendFetch({
      total: {
        body: dayBody(
          [
            {
              key: "2026-09-20",
              total: 100,
              parts: [{ provider: "provA", model: null, value: 100 }],
            },
            {
              key: "2026-09-21",
              total: 150,
              parts: [
                { provider: "provA", model: null, value: 100 },
                { provider: "provB", model: null, value: 50 },
              ],
            },
            { key: "2026-09-22", total: null, parts: [] },
          ],
          {
            total: 250,
            calls: 42,
            peakKey: "2026-09-21",
            prevTotal: 125,
            prevComplete: true,
          },
        ),
      },
      input: {
        body: dayBody([
          { key: "2026-09-20", total: 10, parts: [] },
          { key: "2026-09-21", total: 20, parts: [] },
          { key: "2026-09-22", total: null, parts: [] },
        ]),
      },
      output: {
        body: dayBody([
          { key: "2026-09-20", total: 5, parts: [] },
          { key: "2026-09-21", total: 30, parts: [] },
          { key: "2026-09-22", total: null, parts: [] },
        ]),
      },
      cacheRead: {
        body: dayBody([
          { key: "2026-09-20", total: 1, parts: [] },
          { key: "2026-09-21", total: 2, parts: [] },
          { key: "2026-09-22", total: null, parts: [] },
        ]),
      },
      cacheWrite: {
        body: dayBody([
          { key: "2026-09-20", total: 0, parts: [] },
          { key: "2026-09-21", total: 3, parts: [] },
          { key: "2026-09-22", total: null, parts: [] },
        ]),
      },
    });

    const view = mount();
    await settleMicrotasks();

    expect(view.queryByText("usageLoading")).toBeNull();
    expect(view.getByText("usageToday")).toBeTruthy();
    expect(view.getAllByRole("img")).toHaveLength(2);
    // 尾日全空 → 回退到 09-21：input 20 + output 30 + (cacheRead 2 + cacheWrite 3) = 55。
    expect(donutCenterTop(view, "usageTodayTokens")).toBe("55");
    expect(view.getByTitle("usageIOLabelInput 20")).toBeTruthy();
    expect(view.getByTitle("usageIOLabelOutput 30")).toBeTruthy();
    expect(view.getByTitle("usageIOLabelCache 5")).toBeTruthy();
    // 模型环：provA 200 / provB 50（窗口 250）→ Top 占比 80%，图例只列前五。
    expect(donutCenterTop(view, "provA")).toBe("80%");
    expect(view.getByTitle("provA 80% · 200")).toBeTruthy();
    expect(view.getByTitle("provB 20% · 50")).toBeTruthy();
    // 指标小卡：总量/调用/活跃天/峰值与环比提示。
    expect(nextText(view, "trendCardTotal")).toBe("250");
    expect(nextText(view, "trendCardCalls")).toBe("42");
    expect(nextText(view, "usageActiveLabel")).toBe("2/3");
    expect(view.getByText("+100.0%")).toBeTruthy();
    expect(nextText(view, "trendCardPeak · 09-21")).toBe("150");
    // 热力网格三桶（含空桶占位）。
    expect(heatTitles(view)).toEqual(["2026-09-20 100", "2026-09-21 150", "2026-09-22 -"]);
  });

  it("空序列：概览仍渲染但环图/小卡以占位符表达，不出百分比与热力单元", async () => {
    installTrendFetch();
    const view = mount();
    await settleMicrotasks();

    expect(view.getByText("usageToday")).toBeTruthy();
    expect(donutCenterTop(view, "usageTodayTokens")).toBe("-");
    expect(view.getByTitle("usageIOLabelInput -")).toBeTruthy();
    expect(view.getByTitle("usageIOLabelOutput -")).toBeTruthy();
    expect(view.getByTitle("usageIOLabelCache -")).toBeTruthy();
    expect(donutCenterTop(view, "noData")).toBe("-");
    expect(nextText(view, "trendCardTotal")).toBe("-");
    expect(nextText(view, "trendCardCalls")).toBe("0");
    expect(nextText(view, "usageActiveLabel")).toBe("0/0");
    expect(nextText(view, "trendCardPeak · -")).toBe("-");
    expect(view.container.textContent ?? "").not.toMatch(/[+-]\d+\.\d+%/);
    expect(heatTitles(view)).toEqual([]);
  });

  it("最新有数日仅 cacheWrite 有值：cache = read(缺) + write，input/output 以 0 入环", async () => {
    const nullSeries = [{ key: "2026-09-20", total: null, parts: [] }];
    installTrendFetch({
      total: {
        body: dayBody([{ key: "2026-09-20", total: 10, parts: [] }], {
          total: 10,
          calls: 1,
          peakKey: "2026-09-20",
        }),
      },
      input: { body: dayBody(nullSeries) },
      output: { body: dayBody(nullSeries) },
      cacheRead: { body: dayBody(nullSeries) },
      cacheWrite: {
        body: dayBody([{ key: "2026-09-20", total: 5, parts: [] }]),
      },
    });
    const view = mount();
    await settleMicrotasks();

    expect(donutCenterTop(view, "usageTodayTokens")).toBe("5");
    expect(view.getByTitle("usageIOLabelInput 0")).toBeTruthy();
    expect(view.getByTitle("usageIOLabelOutput 0")).toBeTruthy();
    expect(view.getByTitle("usageIOLabelCache 5")).toBeTruthy();
    expect(nextText(view, "trendCardPeak · 09-20")).toBe("10");
    expect(nextText(view, "usageActiveLabel")).toBe("1/1");
  });

  it("热力范围切换为纯前端重算：7 天档只保留尾部 7 桶且不重发请求", async () => {
    const series = Array.from({ length: 10 }, (_, index) => {
      const day = String(index + 1).padStart(2, "0");
      const total = (index + 1) * 10;
      return { key: `2026-09-${day}`, total, parts: [] };
    });
    installTrendFetch({
      total: { body: dayBody(series, { total: 550, calls: 10 }) },
    });
    const view = mount();
    await settleMicrotasks();

    expect(heatTitles(view)).toHaveLength(10);
    const by180 = view.getByRole("button", {
      name: "usageHeatDays[n=180]",
    }) as HTMLButtonElement;
    const by7 = view.getByRole("button", { name: "usageHeatDays[n=7]" }) as HTMLButtonElement;
    expect(by180.disabled).toBe(true);
    expect(by180.getAttribute("aria-pressed")).toBe("true");
    expect(by7.disabled).toBe(false);
    expect(by7.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(by7);
    await settleMicrotasks();

    expect(by7.disabled).toBe(true);
    expect(by7.getAttribute("aria-pressed")).toBe("true");
    expect(by180.disabled).toBe(false);
    expect(by180.getAttribute("aria-pressed")).toBe("false");
    expect(heatTitles(view)).toEqual([
      "2026-09-04 40",
      "2026-09-05 50",
      "2026-09-06 60",
      "2026-09-07 70",
      "2026-09-08 80",
      "2026-09-09 90",
      "2026-09-10 100",
    ]);
    expect(calls).toHaveLength(5);
  });
});

describe("UsageSection：概览失败态", () => {
  it.each([
    ["HTTP 非 2xx", { status: 500, body: { ok: false } }, "HTTP 500"],
    ["JSON 体为 null", { body: null }, "bad shape"],
    ["ok 不为 true", { body: { ok: false, series: [] } }, "bad shape"],
    ["series 非数组", { body: { ok: true, series: {} } }, "bad shape"],
  ] as Array<[string, Reply, string]>)("概览请求失败：%s", async (_label, totalReply, message) => {
    installTrendFetch({ total: totalReply });
    const view = mount();
    await settleMicrotasks();

    expect(view.queryByText("usageToday")).toBeNull();
    expect(view.getByText(`usageLoadFail[msg=${message}]`)).toBeTruthy();
    expect(view.getByText("usageTitle")).toBeTruthy();
  });

  it("fetch 拒绝（Error）回显 message", async () => {
    installTrendFetch({ total: () => Promise.reject(new Error("boom")) });
    const view = mount();
    await settleMicrotasks();
    expect(view.getByText("usageLoadFail[msg=boom]")).toBeTruthy();
  });

  it("fetch 拒绝（非 Error）回显 String 化原因", async () => {
    installTrendFetch({ total: () => Promise.reject("offline") });
    const view = mount();
    await settleMicrotasks();
    expect(view.getByText("usageLoadFail[msg=offline]")).toBeTruthy();
  });
});

describe("UsageSection：各启用 provider 状态行", () => {
  it("未传任何 provider 时只出 noProviders 提示", async () => {
    installTrendFetch();
    const view = mount({});
    await settleMicrotasks();
    expect(view.getByText("noProviders")).toBeTruthy();
  });

  it("状态点色调、元信息与正文三态：capsuleHtml 优先于 error，缺省 noData", async () => {
    installTrendFetch({
      total: {
        body: dayBody(
          [
            {
              key: "2026-09-20",
              total: 10,
              parts: [{ provider: "provA", model: null, value: 10 }],
            },
          ],
          { total: 10, calls: 1, peakKey: null },
        ),
      },
    });
    const view = mount({
      provFresh: {
        provider: "provFresh",
        status: "fresh",
        adapterName: "adapter-x",
        fetchedAt: 1_700_000_000_000,
        capsuleHtml: "<b>cap-fresh</b>",
        error: "should-not-show",
      },
      provStale: {
        provider: "provStale",
        status: "stale",
        adapterName: "provStale",
        error: "provider down",
      },
      provCached: {
        provider: "provCached",
        status: "cached",
        adapterName: "adapter-c",
      },
      provMissing: null,
    });
    await settleMicrotasks();

    expect(
      Array.from(view.container.querySelectorAll("[data-dsu-tone]")).map((el) =>
        el.getAttribute("data-dsu-tone"),
      ),
    ).toEqual(["ok", "warn", "ok", "err"]);
    // capsuleHtml 走注入渲染，且优先于 error 字段。
    expect(view.getByText("cap-fresh").tagName).toBe("B");
    expect(view.queryByText("should-not-show")).toBeNull();
    // 错误态与无数据态各自落位（noData 只在两条无正文行出现）。
    expect(view.getByText("provider down")).toBeTruthy();
    expect(view.getAllByText("noData")).toHaveLength(2);
    // 元信息：适配器名同 provider 时省略、fetchedAt 有值才出更新时间。
    expect(view.getByText(/^adapter-x · statusFresh · updatedAt\[t=.+\]$/)).toBeTruthy();
    expect(view.getByText("statusStale")).toBeTruthy();
    expect(view.getByText("adapter-c · statusCached")).toBeTruthy();
    expect(view.getByText("statusUnconfigured")).toBeTruthy();
  });
});
