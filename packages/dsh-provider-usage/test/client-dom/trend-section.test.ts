// @vitest-environment happy-dom
/**
 * dsh-provider-usage — 趋势区块直测（#732 阶段1 A片 G3硬门）。
 *
 * 守的事实（一句话）：TrendSection 经 GET /trend 读聚合序列并渲染标题/汇总/图例/图表，
 * fetch 失败渲染错误态，空序列渲染空态；三态任一漂移必须红至少一条。
 *
 * 时间纪律：act 排空 Promise（render+act 即 mount），不用假时钟；pollUntil 不用；
 * 离线（fetch 手写假件），无落盘。
 *
 * 假件说明：fetch 是 globalThis 上的手写假函数（只记调用、按 ok/空/失败分流返回
 * 趋势聚合快照，不实现任何服务端语义）；locale 不装配（t 回落 key 本体，
 * 故标题即 trendTitle）；唯一 vi 用法无（不用 vi.fn）。
 */
import * as React from "react";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bindLocale } from "../../../../shared/client/i18n.js";

// 趋势区块经 shared/contract 取 TREND_URL（构建期 __DSH_ROUTES__ 注入；单测无注入
// 即回落本地镜像）。bare 标识在运行时走全局解析——先置全局再动态 import 被测模块，
// 静态 import 会先于本行求值而抛 ReferenceError。
(globalThis as Record<string, unknown>).__DSH_ROUTES__ = undefined;
const { TrendSection } = await import("../../src/client/trend.tsx");

const realFetch = globalThis.fetch;
const realResizeObserver = globalThis.ResizeObserver;
const realClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
let calls: string[];

type FetchReply = { status?: number; body: unknown };

function bindTestLocale(): void {
  bindLocale(
    {
      bind:
        () =>
        (key: string, params?: Record<string, unknown>): string => {
          if (params === undefined) return key;
          const details = Object.entries(params)
            .map(([name, value]) => `${name}=${String(value)}`)
            .join(",");
          return `${key}:${details}`;
        },
    },
    "providerUsage",
  );
}

function trendPayload(series: unknown[], summary: unknown): unknown {
  return {
    ok: true,
    granularity: "day",
    metric: "total",
    provider: null,
    byModel: false,
    n: series.length,
    retentionDays: 180,
    series,
    providers: [{ provider: "deepseek", model: null }],
    dirs: [],
    summary,
    firstDay: "2026-09-20",
  };
}

function fullSeries(): unknown[] {
  return [
    {
      key: "2026-09-20",
      total: 100,
      parts: [{ provider: "deepseek", model: null, value: 100 }],
    },
    {
      key: "2026-09-21",
      total: 200,
      parts: [{ provider: "deepseek", model: null, value: 200 }],
    },
  ];
}

function fullSummary(): unknown {
  return {
    total: 300,
    calls: 10,
    turns: 5,
    toolCalls: 2,
    peakKey: "2026-09-21",
    top: { provider: "deepseek", model: null, value: 300 },
    prevTotal: 150,
    prevComplete: true,
  };
}

function installFetch(mode: "full" | "empty" | "fail"): void {
  installReplyFetch(() => {
    if (mode === "fail") return { status: 500, body: { ok: false } };
    const series = mode === "empty" ? [] : fullSeries();
    const summary =
      mode === "empty"
        ? {
            total: null,
            calls: 0,
            turns: 0,
            toolCalls: 0,
            peakKey: null,
            top: null,
            prevTotal: null,
            prevComplete: true,
          }
        : fullSummary();
    return { body: trendPayload(series, summary) };
  });
}

function installReplyFetch(reply: (url: string) => FetchReply | Promise<FetchReply>): void {
  const fake = async (input: unknown): Promise<unknown> => {
    const url = String(input);
    calls.push(url);
    const r = await reply(url);
    const status = r.status ?? 200;
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async (): Promise<unknown> => r.body,
    };
  };
  globalThis.fetch = fake as unknown as typeof fetch;
}

function lastUrl(): URL {
  return new URL(calls[calls.length - 1] ?? "", "http://localhost");
}

async function settle(): Promise<void> {
  await act(async () => {});
}

function dayKey(offsetDays: number): string {
  const d = new Date(Date.now() + offsetDays * 86_400_000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

interface TrendPointFixture {
  key: string;
  total: number | null;
  parts: Array<{ provider: string; model: string | null; value: number | null }>;
}

interface TrendPayloadFixture {
  granularity?: "day" | "week" | "month";
  metric?: string;
  byModel?: boolean;
  retentionDays?: number;
  series?: TrendPointFixture[];
  providers?: Array<{ provider: string; model: string | null }>;
  dirs?: Array<{ dir?: string | null }>;
  omitDirs?: boolean;
  byDir?: boolean;
  summary?: {
    total: number | null;
    calls: number;
    turns: number;
    toolCalls: number;
    peakKey: string | null;
    top: { provider: string; model: string | null; value: number } | null;
    prevTotal: number | null;
    prevComplete: boolean;
  };
  firstDay?: string | null;
}

const EMPTY_SUMMARY = {
  total: null,
  calls: 0,
  turns: 0,
  toolCalls: 0,
  peakKey: null,
  top: null,
  prevTotal: null,
  prevComplete: true,
};

function makePayload(over: TrendPayloadFixture = {}): Record<string, unknown> {
  const series = over.series ?? [];
  const payload: Record<string, unknown> = {
    ok: true,
    granularity: "day",
    metric: "total",
    provider: null,
    byModel: false,
    retentionDays: 180,
    providers: [],
    dirs: [],
    summary: EMPTY_SUMMARY,
    firstDay: null,
    ...over,
    series,
    n: series.length,
  };
  if (over.omitDirs === true) delete payload.dirs;
  if (over.byDir === true) payload.byDir = true;
  else delete payload.byDir;
  delete payload.omitDirs;
  return payload;
}

function colOf(view: { container: HTMLElement }): string | null {
  const body = view.container.querySelector(".dou-trend-body");
  return body === null ? null : body.getAttribute("data-dou-col");
}

function svgMarkup(view: { container: HTMLElement }): string {
  const svg = view.container.querySelector(".dou-trend-svg");
  return svg === null ? "" : svg.innerHTML;
}

function groupByLabel(view: { container: HTMLElement }, label: string): HTMLElement {
  const hit = view.container.querySelector(`[role="group"][aria-label="${label}"]`);
  if (hit === null) throw new Error(`missing segmented group: ${label}`);
  return hit as HTMLElement;
}

function buttonsOf(group: HTMLElement): HTMLButtonElement[] {
  return Array.from(group.querySelectorAll("button"));
}

function restoreClientWidth(): void {
  if (realClientWidth === undefined) return;
  Object.defineProperty(HTMLElement.prototype, "clientWidth", realClientWidth);
}

function overrideClientWidth(read: () => number): void {
  Object.defineProperty(HTMLElement.prototype, "clientWidth", {
    configurable: true,
    get: read,
  });
}

async function renderLoaded(): Promise<ReturnType<typeof render>> {
  const view = render(React.createElement(TrendSection));
  await settle();
  return view;
}

beforeEach(() => {
  document.body.textContent = "";
  calls = [];
  bindTestLocale();
});

afterEach(() => {
  cleanup();
  globalThis.fetch = realFetch;
  globalThis.ResizeObserver = realResizeObserver;
  restoreClientWidth();
  document.body.textContent = "";
  bindLocale(
    {
      bind:
        () =>
        (key: string): string =>
          key,
    },
    "providerUsage",
  );
});

describe("TrendSection 三态", () => {
  it("GET 成功有数据时渲染标题与图表区", async () => {
    installFetch("full");
    const view = render(React.createElement(TrendSection));
    await act(async () => {});
    expect(view.getByText("trendTitle").tagName).toBe("H2");
    expect(calls.length).toBe(1);
    expect(calls[0]).toContain("/api/dsh-provider-usage/trend");
  });

  it("GET 失败时渲染错误态", async () => {
    installFetch("fail");
    const view = render(React.createElement(TrendSection));
    await act(async () => {});
    expect(view.getByText("trendFetchFail").textContent).toBe("trendFetchFail");
  });

  it("GET 成功但空序列时渲染空态", async () => {
    installFetch("empty");
    const view = render(React.createElement(TrendSection));
    await act(async () => {});
    expect(view.getByText("trendEmptyTitle").textContent).toBe("trendEmptyTitle");
    expect(view.getByText("trendEmptyHint").textContent).toBe("trendEmptyHint");
  });
});

describe("A1/A2/A3 交互重做：口径三值恒显 + 图例键盘可达 + 窄容器降级", () => {
  /** 用 role/aria 查询（冻结契约①），不按 className 选元素（契约③DOM 结构非契约）。 */
  function caliberGroup(view: { container: HTMLElement }): HTMLElement {
    const hit = view.container.querySelector('[role="group"][aria-label="trendCaliberLabel"]');
    if (hit === null) throw new Error("统计口径分段器缺失");
    return hit as HTMLElement;
  }

  it("统计口径三值恒显（永不条件渲染）", async () => {
    installFetch("full");
    const view = render(React.createElement(TrendSection));
    await act(async () => {});
    const items = caliberGroup(view).querySelectorAll("button");
    expect(items.length).toBe(3);
    const labels = [...items].map((b) => b.textContent ?? "");
    expect(labels[0]).toContain("trendCaliberDir");
    expect(labels[1]).toContain("trendCaliberProvider");
    expect(labels[2]).toContain("trendCaliberModel");
  });

  it("模型档 disabled + 就地说明需宿主支持（不许画一个点了就空的格子）", async () => {
    installFetch("full");
    const view = render(React.createElement(TrendSection));
    await act(async () => {});
    const items = caliberGroup(view).querySelectorAll("button");
    expect((items[0] as HTMLButtonElement).disabled).toBe(false);
    expect((items[1] as HTMLButtonElement).disabled).toBe(false);
    expect((items[2] as HTMLButtonElement).disabled).toBe(true);
    expect(view.container.textContent).toContain("trendCaliberModelNote");
  });

  it("口径分段器用 role=group + button[aria-pressed]，不用 tablist/navigation", async () => {
    installFetch("full");
    const view = render(React.createElement(TrendSection));
    await act(async () => {});
    expect(view.container.querySelector('[role="tablist"]')).toBeNull();
    expect(view.container.querySelector('[role="navigation"]')).toBeNull();
    const active = caliberGroup(view).querySelectorAll('button[aria-pressed="true"]');
    expect(active.length).toBe(1);
  });

  it("对象选择器恒在（不再是按口径条件挂载的下拉）", async () => {
    installFetch("full");
    const view = render(React.createElement(TrendSection));
    await act(async () => {});
    expect(view.container.textContent).toContain("trendObjectLabel");
    expect(view.container.textContent).toContain("trendObjectAllDir");
  });

  it("图例是真 button（Tab 可进出、Space 可切换），非 span role=switch", async () => {
    installFetch("full");
    const view = render(React.createElement(TrendSection));
    await act(async () => {});
    const legend = view.container.querySelector('[role="group"][aria-label="trendLegendLabel"]');
    if (legend === null) throw new Error("图例缺失");
    const sw = legend.querySelectorAll("button[aria-pressed]");
    expect(sw.length).toBeGreaterThan(0);
    // 旧实现是 span[role=switch]（键盘不可达）——负向护栏
    expect(legend.querySelectorAll('span[role="switch"]').length).toBe(0);
  });

  it("图例点击切换 aria-pressed（显隐不发请求）", async () => {
    installFetch("full");
    const view = render(React.createElement(TrendSection));
    await act(async () => {});
    const before = calls.length;
    const legend = view.container.querySelector('[role="group"][aria-label="trendLegendLabel"]');
    const first = legend?.querySelector('button[aria-pressed="true"]') as HTMLButtonElement;
    expect(first).toBeTruthy();
    await act(async () => {
      first.click();
    });
    const legend2 = view.container.querySelector('[role="group"][aria-label="trendLegendLabel"]');
    const after = legend2?.querySelector('button[aria-pressed="false"]') as HTMLButtonElement;
    expect(after).toBeTruthy();
    // 显隐是纯前端行为：不发新请求
    expect(calls.length).toBe(before);
  });

  it("主数值 + 元信息行取代 5 张卡（元信息含按粒度命名的均值）", async () => {
    installFetch("full");
    const view = render(React.createElement(TrendSection));
    await act(async () => {});
    const text = view.container.textContent ?? "";
    expect(text).toContain("trendMetricTotal");
    expect(text).toContain("trendMetaCoverage");
    expect(text).toContain("trendMetaToolCalls");
    // 均值按粒度命名（日粒度 → 日均），不再恒写 trendCardAvg 的「日均」
    expect(text).toContain("trendMetaAvgLabel");
  });
});

type SummaryFixture = NonNullable<TrendPayloadFixture["summary"]>;

function summaryOf(over: Partial<SummaryFixture> = {}): SummaryFixture {
  return {
    total: 300,
    calls: 10,
    turns: 5,
    toolCalls: 2,
    peakKey: null,
    top: null,
    prevTotal: 150,
    prevComplete: true,
    ...over,
  };
}

function clickBucket(
  view: ReturnType<typeof render>,
  index: number,
  init: { clientX?: number; pointerType?: string } = {},
): void {
  const bucket = view.container.querySelector(`[data-bucket="${index}"]`);
  if (bucket === null) throw new Error(`missing bucket ${index}`);
  fireEvent.pointerDown(bucket, {
    clientX: init.clientX ?? 50,
    pointerType: init.pointerType ?? "mouse",
  });
}

function tipOf(view: ReturnType<typeof render>): HTMLElement | null {
  return view.container.querySelector(".dou-trend-tip") as HTMLElement | null;
}

function tipBodyOf(view: ReturnType<typeof render>): HTMLElement | null {
  return (tipOf(view)?.firstElementChild as HTMLElement | null) ?? null;
}

describe("A2 汇总区：主数值、按粒度命名的均值、覆盖度与 Top 占比", () => {
  it("渲染主数值/单位/环比与四格元信息（不再出 5 张卡）", async () => {
    const keys = [dayKey(-200), dayKey(-1), dayKey(0)];
    installReplyFetch(() => ({
      body: makePayload({
        series: [
          {
            key: keys[0]!,
            total: 100,
            parts: [{ provider: "ds", model: null, value: 100 }],
          },
          {
            key: keys[1]!,
            total: 200,
            parts: [
              { provider: "ds", model: null, value: 150 },
              { provider: "zp", model: null, value: 50 },
            ],
          },
          { key: keys[2]!, total: null, parts: [] },
        ],
        summary: summaryOf({
          total: 300,
          calls: 12,
          turns: 4,
          toolCalls: 3,
          prevTotal: 150,
        }),
        firstDay: keys[0]!,
        retentionDays: 180,
      }),
    }));
    const view = await renderLoaded();

    const hero = view.container.querySelector(".dou-trend-hero");
    expect(hero?.textContent).toBe("trendMetricTotal300reportHeroTotaltrendDeltaUp+100.0%");
    expect(view.container.querySelector(".dou-trend-heroUnit")?.textContent).toBe(
      "reportHeroTotal",
    );

    const cells = Array.from(view.container.querySelectorAll(".dou-trend-metaCell"));
    const meta = cells.map((cell) => [
      cell.querySelector(".dou-trend-metaKey")?.textContent,
      cell.querySelector(".dou-trend-metaVal")?.textContent,
      cell.querySelector(".dou-trend-metaNote")?.textContent ?? null,
    ]);
    expect(meta).toEqual([
      ["trendMetaAvgLabel:unit=trendUnitDay", "150", "trendMetaAvgNote:n=2,unit=trendUnitDay"],
      ["trendMetaCoverage", "2/3", null],
      ["trendMetaCalls", "12", "trendMetaTurns 4 · trendMetaToolCalls 3"],
      ["trendCardTop", "ds", "trendMetaTopShare 83%"],
    ]);
    expect(cells[3]?.querySelector(".dou-trend-metaVal")?.className).toBe(
      "dou-trend-metaVal dou-trend-metaValText",
    );
    expect(view.container.querySelector(".dou-trend-notes")).toBeNull();
  });

  it("零总量：均值 0、占比不可算（无 Top 占比注记），且仍展示主数值", async () => {
    const key = dayKey(-1);
    installReplyFetch(() => ({
      body: makePayload({
        series: [
          {
            key,
            total: 0,
            parts: [{ provider: "p1", model: null, value: 0 }],
          },
          { key: dayKey(0), total: null, parts: [] },
        ],
        summary: summaryOf({
          total: 0,
          calls: 0,
          turns: 0,
          toolCalls: 0,
          prevTotal: null,
        }),
        firstDay: dayKey(-200),
      }),
    }));
    const view = await renderLoaded();

    expect(view.container.querySelector(".dou-trend-heroVal")?.textContent).toBe("0");
    const cells = Array.from(view.container.querySelectorAll(".dou-trend-metaCell"));
    const meta = cells.map((cell) => [
      cell.querySelector(".dou-trend-metaVal")?.textContent,
      cell.querySelector(".dou-trend-metaNote")?.textContent ?? null,
    ]);
    expect(meta).toEqual([
      ["0", "trendMetaAvgNote:n=1,unit=trendUnitDay"],
      ["1/2", null],
      ["0", "trendMetaTurns 0 · trendMetaToolCalls 0"],
      ["p1", null],
    ]);
    expect(view.container.querySelector(".dou-trend-heroDelta")).toBeNull();
  });

  it("无段数据桶：Top 值回落占位符且不画图例（stackOrder 为空）", async () => {
    const key = dayKey(-1);
    installReplyFetch(() => ({
      body: makePayload({
        series: [
          { key, total: 5, parts: [] },
          { key: dayKey(0), total: null, parts: [] },
        ],
        summary: summaryOf({ total: 5, prevTotal: null }),
        firstDay: dayKey(-200),
      }),
    }));
    const view = await renderLoaded();

    const topCell = Array.from(view.container.querySelectorAll(".dou-trend-metaCell"))[3];
    expect(topCell?.querySelector(".dou-trend-metaVal")?.textContent).toBe("-");
    expect(topCell?.querySelector(".dou-trend-metaNote")).toBeNull();
    expect(
      view.container.querySelector('[role="group"][aria-label="trendLegendLabel"]'),
    ).toBeNull();

    clickBucket(view, 0);
    const tip = tipOf(view);
    expect(tip?.textContent).toBe(`trendPeakDay:day=${key.slice(5)}trendNoData`);
  });

  it("按模型拆分（byModel）用 provider/model 作为段 id 与 tooltip 标签", async () => {
    const key = dayKey(-2);
    installReplyFetch(() => ({
      body: makePayload({
        byModel: true,
        series: [
          {
            key,
            total: 100,
            parts: [
              { provider: "p1", model: "m1", value: 60 },
              { provider: "p1", model: null, value: 40 },
            ],
          },
          { key: dayKey(0), total: null, parts: [] },
        ],
        summary: summaryOf({ total: 100, prevTotal: null }),
        firstDay: dayKey(-200),
      }),
    }));
    const view = await renderLoaded();

    const legend = view.container.querySelector('[role="group"][aria-label="trendLegendLabel"]');
    if (legend === null) throw new Error("missing legend");
    expect(Array.from(legend.querySelectorAll("button"), (b) => b.textContent)).toEqual([
      "p1/m1",
      "p1/-",
    ]);
    expect(Array.from(legend.querySelectorAll("button"), (b) => b.getAttribute("title"))).toEqual([
      null,
      null,
    ]);

    clickBucket(view, 0);
    const tip = tipBodyOf(view);
    if (tip === null) throw new Error("missing tooltip");
    const rows = Array.from(tip.children, (node) => node.textContent);
    expect(rows).toEqual([
      `trendPeakDay:day=${key.slice(5)}`,
      "p1/m1 60",
      "p1/- 40",
      "trendTipSum100",
    ]);
  });

  it("byModel 关闭时段 id 只取 provider（model 不参与分组）", async () => {
    installReplyFetch(() => ({
      body: makePayload({
        byModel: false,
        series: [
          {
            key: dayKey(-1),
            total: 100,
            parts: [
              { provider: "p1", model: "m1", value: 60 },
              { provider: "p1", model: "m2", value: 40 },
            ],
          },
          { key: dayKey(0), total: null, parts: [] },
        ],
        summary: summaryOf({ total: 100, prevTotal: null }),
        firstDay: dayKey(-200),
      }),
    }));
    const view = await renderLoaded();

    const legend = view.container.querySelector('[role="group"][aria-label="trendLegendLabel"]');
    if (legend === null) throw new Error("missing legend");
    expect(Array.from(legend.querySelectorAll("button"), (b) => b.textContent)).toEqual(["p1"]);
  });
});

describe("A3 环比方向（三态中性）与口径注记", () => {
  it("下降显示 trendDeltaDown 与负号百分比", async () => {
    installReplyFetch(() => ({
      body: makePayload({
        series: [
          { key: dayKey(-1), total: 50, parts: [{ provider: "p1", model: null, value: 50 }] },
          { key: dayKey(0), total: null, parts: [] },
        ],
        summary: summaryOf({ total: 50, prevTotal: 100 }),
        firstDay: dayKey(-200),
      }),
    }));
    const view = await renderLoaded();

    expect(view.container.querySelector(".dou-trend-heroDelta")?.textContent).toBe(
      "trendDeltaDown-50.0%",
    );
  });

  it("环比 0.0% 走 flat 而不误染上升/下降", async () => {
    installReplyFetch(() => ({
      body: makePayload({
        series: [
          { key: dayKey(-1), total: 300, parts: [{ provider: "p1", model: null, value: 300 }] },
          { key: dayKey(0), total: null, parts: [] },
        ],
        summary: summaryOf({ total: 300, prevTotal: 300 }),
        firstDay: dayKey(-200),
      }),
    }));
    const view = await renderLoaded();

    expect(view.container.querySelector(".dou-trend-heroDelta")?.textContent).toBe(
      "trendDeltaFlat+0.0%",
    );
  });

  it("基准不完整：不出环比、注记含基准不完整", async () => {
    installReplyFetch(() => ({
      body: makePayload({
        series: [
          { key: dayKey(-1), total: 300, parts: [{ provider: "p1", model: null, value: 300 }] },
          { key: dayKey(0), total: null, parts: [] },
        ],
        summary: summaryOf({ total: 300, prevTotal: 100, prevComplete: false }),
        firstDay: dayKey(-200),
      }),
    }));
    const view = await renderLoaded();

    expect(view.container.querySelector(".dou-trend-heroDelta")).toBeNull();
    expect(view.container.querySelector(".dou-trend-notes")?.textContent).toBe(
      "trendPrevIncomplete",
    );
  });

  it("无基准（prevTotal=null）不出环比且不虚构注记", async () => {
    installReplyFetch(() => ({
      body: makePayload({
        series: [
          { key: dayKey(-1), total: 300, parts: [{ provider: "p1", model: null, value: 300 }] },
          { key: dayKey(0), total: null, parts: [] },
        ],
        summary: summaryOf({ total: 300, prevTotal: null }),
        firstDay: dayKey(-200),
      }),
    }));
    const view = await renderLoaded();

    expect(view.container.querySelector(".dou-trend-heroDelta")).toBeNull();
    expect(view.container.querySelector(".dou-trend-notes")).toBeNull();
  });

  it("注记单行按序：进行中 · 基准不完整 · 起算日", async () => {
    const first = dayKey(-1);
    installReplyFetch(() => ({
      body: makePayload({
        series: [
          { key: dayKey(-2), total: 100, parts: [{ provider: "p1", model: null, value: 100 }] },
          { key: first, total: 200, parts: [{ provider: "p1", model: null, value: 200 }] },
        ],
        summary: summaryOf({ total: 300, prevTotal: 100, prevComplete: false }),
        firstDay: first,
        retentionDays: 180,
      }),
    }));
    const view = await renderLoaded();

    expect(view.container.querySelector(".dou-trend-notes")?.textContent).toBe(
      `trendPartialOngoing · trendPrevIncomplete · trendCaliberNoteOnset:first=${first}`,
    );
  });

  it("firstDay=null 无起算注记（末桶空数据无进行中注记）", async () => {
    installReplyFetch(() => ({
      body: makePayload({
        series: [
          { key: dayKey(-1), total: 300, parts: [{ provider: "p1", model: null, value: 300 }] },
          { key: dayKey(0), total: null, parts: [] },
        ],
        summary: summaryOf({ total: 300, prevTotal: null }),
        firstDay: null,
      }),
    }));
    const view = await renderLoaded();

    expect(view.container.querySelector(".dou-trend-notes")).toBeNull();
  });

  it("无数据桶合计与全 null 序列：全 null 序列走空态而非图表", async () => {
    installReplyFetch(() => ({
      body: makePayload({
        series: [{ key: dayKey(-1), total: null, parts: [] }],
        summary: summaryOf({ total: null, calls: 0, turns: 0, toolCalls: 0, prevTotal: null }),
        firstDay: dayKey(-200),
      }),
    }));
    const view = await renderLoaded();

    expect(view.getByText("trendEmptyTitle").textContent).toBe("trendEmptyTitle");
    expect(view.container.querySelector(".dou-trend-summary")).toBeNull();
    expect(view.container.querySelector(".dou-trend-chart")).toBeNull();
  });
});

describe("粒度/范围/形态控件与请求参数", () => {
  const baseFixture = (): TrendPayloadFixture => ({
    retentionDays: 180,
    firstDay: dayKey(-200),
    series: [
      {
        key: dayKey(-1),
        total: 100,
        parts: [{ provider: "p1", model: null, value: 100 }],
      },
      { key: dayKey(0), total: null, parts: [] },
    ],
    summary: summaryOf({ total: 100, prevTotal: null }),
  });

  it("默认请求 = 目录口径 byDir=1、日粒度 30 桶；切范围/形态按预期发请求与重绘", async () => {
    installReplyFetch(() => ({ body: makePayload(baseFixture()) }));
    const view = await renderLoaded();

    expect(calls).toHaveLength(1);
    expect(Array.from(lastUrl().searchParams.entries())).toEqual([
      ["granularity", "day"],
      ["metric", "total"],
      ["n", "30"],
      ["byDir", "1"],
    ]);

    const gran = groupByLabel(view, "trendGranularity");
    expect(Array.from(buttonsOf(gran), (b) => b.textContent)).toEqual([
      "trendGranDay",
      "trendGranWeek",
      "trendGranMonth",
    ]);
    expect(buttonsOf(gran)[0]?.getAttribute("aria-pressed")).toBe("true");

    const range = groupByLabel(view, "trendRangeLabel");
    expect(Array.from(buttonsOf(range), (b) => b.textContent)).toEqual([
      "trendRangeDayUnit:n=7",
      "trendRangeDayUnit:n=30",
      "trendRangeDayUnit:n=90",
    ]);
    expect(
      buttonsOf(range)
        .filter((b) => b.getAttribute("aria-pressed") === "true")
        .map((b) => b.textContent),
    ).toEqual(["trendRangeDayUnit:n=30"]);

    fireEvent.click(buttonsOf(range)[0]!);
    await settle();
    expect(calls).toHaveLength(2);
    expect(Array.from(lastUrl().searchParams.entries())).toEqual([
      ["granularity", "day"],
      ["metric", "total"],
      ["n", "7"],
      ["byDir", "1"],
    ]);
    expect(
      buttonsOf(groupByLabel(view, "trendRangeLabel"))
        .filter((b) => b.getAttribute("aria-pressed") === "true")
        .map((b) => b.textContent),
    ).toEqual(["trendRangeDayUnit:n=7"]);

    const viewGroup = groupByLabel(view, "trendViewLabel");
    expect(Array.from(buttonsOf(viewGroup), (b) => b.textContent)).toEqual([
      "trendViewBar",
      "trendViewArea",
    ]);
    const before = calls.length;
    expect(view.container.querySelector(".dou-trend-svg")?.innerHTML.includes("<path")).toBe(false);
    fireEvent.click(buttonsOf(viewGroup)[1]!);
    await settle();
    expect(calls).toHaveLength(before);
    expect(
      buttonsOf(groupByLabel(view, "trendViewLabel"))
        .filter((b) => b.getAttribute("aria-pressed") === "true")
        .map((b) => b.textContent),
    ).toEqual(["trendViewArea"]);
    expect(view.container.querySelector(".dou-trend-svg")?.innerHTML.includes("<path")).toBe(true);
  });

  it("切换粒度：默认范围/形态随粒度重置并重发请求（月默认面积）", async () => {
    installReplyFetch(() => ({ body: makePayload(baseFixture()) }));
    const view = await renderLoaded();
    expect(calls).toHaveLength(1);

    fireEvent.click(buttonsOf(groupByLabel(view, "trendGranularity"))[1]!);
    await settle();
    expect(calls).toHaveLength(2);
    expect(Array.from(lastUrl().searchParams.entries())).toEqual([
      ["granularity", "week"],
      ["metric", "total"],
      ["n", "13"],
      ["byDir", "1"],
    ]);
    expect(
      Array.from(buttonsOf(groupByLabel(view, "trendRangeLabel")), (b) => b.textContent),
    ).toEqual(["trendRangeWeekUnit:n=4", "trendRangeWeekUnit:n=13", "trendRangeWeekUnit:n=26"]);
    expect(
      buttonsOf(groupByLabel(view, "trendRangeLabel"))
        .filter((b) => b.getAttribute("aria-pressed") === "true")
        .map((b) => b.textContent),
    ).toEqual(["trendRangeWeekUnit:n=13"]);
    expect(
      buttonsOf(groupByLabel(view, "trendViewLabel"))
        .filter((b) => b.getAttribute("aria-pressed") === "true")
        .map((b) => b.textContent),
    ).toEqual(["trendViewBar"]);
    expect(view.container.querySelector(".dou-trend-svg")?.innerHTML.includes("<path")).toBe(false);

    fireEvent.click(buttonsOf(groupByLabel(view, "trendGranularity"))[2]!);
    await settle();
    expect(calls).toHaveLength(3);
    expect(Array.from(lastUrl().searchParams.entries())).toEqual([
      ["granularity", "month"],
      ["metric", "total"],
      ["n", "6"],
      ["byDir", "1"],
    ]);
    expect(
      Array.from(buttonsOf(groupByLabel(view, "trendRangeLabel")), (b) => b.textContent),
    ).toEqual(["trendRangeMonthUnit:n=3", "trendRangeMonthUnit:n=6"]);
    expect(
      buttonsOf(groupByLabel(view, "trendRangeLabel"))
        .filter((b) => b.getAttribute("aria-pressed") === "true")
        .map((b) => b.textContent),
    ).toEqual(["trendRangeMonthUnit:n=6"]);
    expect(
      buttonsOf(groupByLabel(view, "trendViewLabel"))
        .filter((b) => b.getAttribute("aria-pressed") === "true")
        .map((b) => b.textContent),
    ).toEqual(["trendViewArea"]);
    expect(view.container.querySelector(".dou-trend-svg")?.innerHTML.includes("<path")).toBe(true);
  });

  it("切换粒度重置自定义范围/形态/隐藏段（不沿用旧粒度档位）", async () => {
    installReplyFetch(() => ({
      body: makePayload({
        ...baseFixture(),
        series: [
          {
            key: dayKey(-1),
            total: 100,
            parts: [
              { provider: "p1", model: null, value: 60 },
              { provider: "p2", model: null, value: 40 },
            ],
          },
          { key: dayKey(0), total: null, parts: [] },
        ],
      }),
    }));
    const view = await renderLoaded();

    fireEvent.click(
      buttonsOf(groupByLabel(view, "trendRangeLabel")).find(
        (b) => b.textContent === "trendRangeDayUnit:n=90",
      )!,
    );
    await settle();
    fireEvent.click(buttonsOf(groupByLabel(view, "trendViewLabel"))[1]!);
    await settle();
    const legend = () =>
      view.container.querySelector('[role="group"][aria-label="trendLegendLabel"]');
    fireEvent.click(legend()!.querySelector("button")!);
    await settle();
    expect(view.container.textContent).toContain("trendHiddenParts:k=1");

    fireEvent.click(buttonsOf(groupByLabel(view, "trendGranularity"))[1]!);
    await settle();
    expect(
      buttonsOf(groupByLabel(view, "trendRangeLabel"))
        .filter((b) => b.getAttribute("aria-pressed") === "true")
        .map((b) => b.textContent),
    ).toEqual(["trendRangeWeekUnit:n=13"]);
    expect(
      buttonsOf(groupByLabel(view, "trendViewLabel"))
        .filter((b) => b.getAttribute("aria-pressed") === "true")
        .map((b) => b.textContent),
    ).toEqual(["trendViewBar"]);
    expect(
      Array.from(legend()!.querySelectorAll("button"), (b) => b.getAttribute("aria-pressed")),
    ).toEqual(["true", "true"]);

    fireEvent.click(buttonsOf(groupByLabel(view, "trendGranularity"))[0]!);
    await settle();
    expect(Array.from(lastUrl().searchParams.entries())).toEqual([
      ["granularity", "day"],
      ["metric", "total"],
      ["n", "30"],
      ["byDir", "1"],
    ]);
    expect(
      buttonsOf(groupByLabel(view, "trendViewLabel"))
        .filter((b) => b.getAttribute("aria-pressed") === "true")
        .map((b) => b.textContent),
    ).toEqual(["trendViewBar"]);
    expect(view.container.textContent).not.toContain("trendHiddenParts");
  });

  it("metrics 下拉提供六项；切 calls 时主数值换标签且无单位", async () => {
    installReplyFetch(() => ({ body: makePayload(baseFixture()) }));
    const view = await renderLoaded();

    const select = view.getByLabelText("trendMetricLabel") as HTMLSelectElement;
    expect(Array.from(select.options, (o) => [o.value, o.textContent])).toEqual([
      ["total", "trendMetricTotal"],
      ["input", "trendMetricInput"],
      ["output", "trendMetricOutput"],
      ["cacheRead", "trendMetricCacheRead"],
      ["cacheWrite", "trendMetricCacheWrite"],
      ["calls", "trendMetricCalls"],
    ]);
    expect(view.container.querySelector(".dou-trend-heroUnit")?.textContent).toBe(
      "reportHeroTotal",
    );

    fireEvent.change(select, { target: { value: "calls" } });
    await settle();
    expect(calls).toHaveLength(2);
    expect(lastUrl().searchParams.get("metric")).toBe("calls");
    expect(view.container.querySelector(".dou-trend-heroLabel")?.textContent).toBe(
      "trendMetricCalls",
    );
    expect(view.container.querySelector(".dou-trend-heroUnit")).toBeNull();

    fireEvent.change(view.getByLabelText("trendMetricLabel"), { target: { value: "output" } });
    await settle();
    expect(calls).toHaveLength(3);
    expect(lastUrl().searchParams.get("metric")).toBe("output");
    expect(view.container.querySelector(".dou-trend-heroLabel")?.textContent).toBe(
      "trendMetricOutput",
    );
    expect(view.container.querySelector(".dou-trend-heroUnit")?.textContent).toBe(
      "reportHeroTotal",
    );
  });
});

describe("A1 统计口径与对象选择器（不静默清零 + 可撤销）", () => {
  const dirsFixture = (): TrendPayloadFixture => ({
    retentionDays: 180,
    firstDay: dayKey(-200),
    series: [
      {
        key: dayKey(-1),
        total: 100,
        parts: [{ provider: "p1", model: null, value: 100 }],
      },
      { key: dayKey(0), total: null, parts: [] },
    ],
    providers: [
      { provider: "ds", model: null },
      { provider: "zp", model: null },
    ],
    dirs: [{ dir: "alpha" }, { dir: "beta" }],
    summary: summaryOf({ total: 100, prevTotal: null }),
  });

  function objectSelect(view: ReturnType<typeof render>): HTMLSelectElement {
    return view.getByLabelText("trendObjectLabel") as HTMLSelectElement;
  }

  it("目录口径：对象下拉列目录候选；选中目录发 dir=<键> 过滤请求不再带 byDir", async () => {
    installReplyFetch(() => ({ body: makePayload(dirsFixture()) }));
    const view = await renderLoaded();

    const select = objectSelect(view);
    expect(Array.from(select.options, (o) => [o.value, o.textContent])).toEqual([
      ["", "trendObjectAllDir"],
      ["alpha", "alpha"],
      ["beta", "beta"],
    ]);
    expect(select.value).toBe("");

    fireEvent.change(select, { target: { value: "alpha" } });
    await settle();
    expect(calls).toHaveLength(2);
    expect(Array.from(lastUrl().searchParams.entries())).toEqual([
      ["granularity", "day"],
      ["metric", "total"],
      ["n", "30"],
      ["dir", "alpha"],
    ]);
    expect(view.container.querySelector(".dou-trend-reset")).toBeNull();
  });

  it("切到适配器口径时落空对象重置并给出可撤销提示；撤销恢复原口径与对象", async () => {
    installReplyFetch(() => ({ body: makePayload(dirsFixture()) }));
    const view = await renderLoaded();
    fireEvent.change(objectSelect(view), { target: { value: "alpha" } });
    await settle();
    expect(calls).toHaveLength(2);

    fireEvent.click(
      buttonsOf(groupByLabel(view, "trendCaliberLabel")).find((b) =>
        (b.textContent ?? "").includes("trendCaliberProvider"),
      )!,
    );
    await settle();
    expect(calls).toHaveLength(3);
    expect(Array.from(lastUrl().searchParams.entries())).toEqual([
      ["granularity", "day"],
      ["metric", "total"],
      ["n", "30"],
    ]);
    expect(objectSelect(view).value).toBe("");
    expect(Array.from(objectSelect(view).options, (o) => o.textContent)).toEqual([
      "trendObjectAllProvider",
      "ds",
      "zp",
    ]);
    const reset = view.container.querySelector(".dou-trend-reset");
    expect(reset?.getAttribute("role")).toBe("status");
    expect(reset?.textContent).toBe(
      "trendObjectResetNotice:all=trendObjectAllProvidertrendObjectUndo",
    );

    fireEvent.click(view.getByRole("button", { name: "trendObjectUndo" }));
    await settle();
    expect(calls).toHaveLength(4);
    expect(Array.from(lastUrl().searchParams.entries())).toEqual([
      ["granularity", "day"],
      ["metric", "total"],
      ["n", "30"],
      ["dir", "alpha"],
    ]);
    expect(view.container.querySelector(".dou-trend-reset")).toBeNull();
    expect(objectSelect(view).value).toBe("alpha");
    expect(
      buttonsOf(groupByLabel(view, "trendCaliberLabel"))
        .filter((b) => b.getAttribute("aria-pressed") === "true")
        .map((b) => b.textContent),
    ).toEqual(["trendCaliberDir"]);
  });

  it("目标口径候选里存在同名对象时保留筛选、不发重置提示，并按其发 provider 请求", async () => {
    installReplyFetch(() => ({
      body: makePayload({
        ...dirsFixture(),
        providers: [
          { provider: "alpha", model: null },
          { provider: "zp", model: null },
        ],
      }),
    }));
    const view = await renderLoaded();
    fireEvent.change(objectSelect(view), { target: { value: "alpha" } });
    await settle();

    const dirButton = buttonsOf(groupByLabel(view, "trendCaliberLabel")).find((b) =>
      (b.textContent ?? "").includes("trendCaliberProvider"),
    )!;
    fireEvent.click(dirButton);
    await settle();
    expect(calls).toHaveLength(3);
    expect(Array.from(lastUrl().searchParams.entries())).toEqual([
      ["granularity", "day"],
      ["metric", "total"],
      ["n", "30"],
      ["provider", "alpha"],
    ]);
    expect(objectSelect(view).value).toBe("alpha");
    expect(view.container.querySelector(".dou-trend-reset")).toBeNull();

    const before = calls.length;
    const activeProvider = buttonsOf(groupByLabel(view, "trendCaliberLabel")).find((b) =>
      (b.textContent ?? "").includes("trendCaliberProvider"),
    )!;
    fireEvent.click(activeProvider);
    await settle();
    // 重新选择当前口径是空操作：不发请求、不改对象
    expect(calls).toHaveLength(before);
    expect(objectSelect(view).value).toBe("alpha");
  });

  it("适配器口径选对象发 provider=<名>；再切回目录口径时跨命名空间对象被重置", async () => {
    installReplyFetch(() => ({
      body: makePayload({
        ...dirsFixture(),
        providers: [
          { provider: "alpha", model: null },
          { provider: "ds", model: null },
        ],
      }),
    }));
    const view = await renderLoaded();
    fireEvent.click(
      buttonsOf(groupByLabel(view, "trendCaliberLabel")).find((b) =>
        (b.textContent ?? "").includes("trendCaliberProvider"),
      )!,
    );
    await settle();
    fireEvent.change(objectSelect(view), { target: { value: "ds" } });
    await settle();
    expect(Array.from(lastUrl().searchParams.entries())).toEqual([
      ["granularity", "day"],
      ["metric", "total"],
      ["n", "30"],
      ["provider", "ds"],
    ]);
    expect(objectSelect(view).value).toBe("ds");

    fireEvent.click(
      buttonsOf(groupByLabel(view, "trendCaliberLabel")).find((b) =>
        (b.textContent ?? "").includes("trendCaliberDir"),
      )!,
    );
    await settle();
    expect(Array.from(lastUrl().searchParams.entries())).toEqual([
      ["granularity", "day"],
      ["metric", "total"],
      ["n", "30"],
      ["byDir", "1"],
    ]);
    expect(objectSelect(view).value).toBe("");
    expect(view.container.querySelector(".dou-trend-reset")?.textContent).toContain(
      "trendObjectResetNotice:all=trendObjectAllProvider",
    );

    // 已选新对象后撤销点清空（不再提示撤销旧口径）
    fireEvent.change(objectSelect(view), { target: { value: "alpha" } });
    await settle();
    expect(view.container.querySelector(".dou-trend-reset")).toBeNull();
  });

  it("清空对象后切口径：无筛选可重置，不出撤销提示", async () => {
    installReplyFetch(() => ({ body: makePayload(dirsFixture()) }));
    const view = await renderLoaded();
    fireEvent.click(
      buttonsOf(groupByLabel(view, "trendCaliberLabel")).find((b) =>
        (b.textContent ?? "").includes("trendCaliberProvider"),
      )!,
    );
    await settle();
    expect(calls).toHaveLength(2);
    expect(objectSelect(view).value).toBe("");
    expect(view.container.querySelector(".dou-trend-reset")).toBeNull();
  });

  it("字段缺失的 dirs（undefined）按空目录候选处理，不崩溃", async () => {
    installReplyFetch(() => ({
      body: makePayload({ ...dirsFixture(), omitDirs: true }),
    }));
    const view = await renderLoaded();
    expect(Array.from(objectSelect(view).options, (o) => o.textContent)).toEqual([
      "trendObjectAllDir",
    ]);
  });
});

describe("B2/B3 目录面图例与 tooltip 标注（未识别桶 + dirMode 展示）", () => {
  const dirFixture = (): TrendPayloadFixture => ({
    byDir: true,
    retentionDays: 180,
    firstDay: dayKey(-200),
    dirs: [{ dir: "alpha" }, { dir: "(unidentified)" }],
    series: [
      {
        key: dayKey(-2),
        total: 100,
        parts: [{ provider: "alpha", model: null, value: 100 }],
      },
      {
        key: dayKey(-1),
        total: 50,
        parts: [{ provider: "(unidentified)", model: null, value: 50 }],
      },
    ],
    summary: summaryOf({ total: 150, prevTotal: null }),
  });

  it("目录面 legend 用展示名，未识别桶带口径 title；Top 标签为目录口径", async () => {
    installReplyFetch(() => ({ body: makePayload(dirFixture()) }));
    const view = await renderLoaded();

    const legend = view.container.querySelector('[role="group"][aria-label="trendLegendLabel"]');
    if (legend === null) throw new Error("missing legend");
    const items = Array.from(legend.querySelectorAll("button"));
    expect(items.map((b) => b.textContent)).toEqual(["alpha", "trendDirUnidentified"]);
    expect(items.map((b) => b.getAttribute("title"))).toEqual([
      "alpha",
      "trendDirUnidentifiedNote",
    ]);
    expect(items.map((b) => b.getAttribute("aria-pressed"))).toEqual(["true", "true"]);

    const cells = Array.from(view.container.querySelectorAll(".dou-trend-metaCell"));
    expect(cells[3]?.querySelector(".dou-trend-metaKey")?.textContent).toBe("trendCardTopDir");
    expect(cells[3]?.querySelector(".dou-trend-metaVal")?.textContent).toBe("alpha");
    expect(cells[3]?.querySelector(".dou-trend-metaNote")?.textContent).toBe(
      "trendMetaTopShare 67%",
    );

    const select = view.getByLabelText("trendObjectLabel") as HTMLSelectElement;
    expect(Array.from(select.options, (o) => [o.value, o.textContent])).toEqual([
      ["", "trendObjectAllDir"],
      ["alpha", "alpha"],
      ["(unidentified)", "trendDirUnidentified"],
    ]);
  });

  it("目录面 tooltip 行用展示名并携口径 title（未识别/具名）", async () => {
    installReplyFetch(() => ({ body: makePayload(dirFixture()) }));
    const view = await renderLoaded();

    clickBucket(view, 0);
    const tip0 = tipBodyOf(view);
    if (tip0 === null) throw new Error("missing tooltip for bucket 0");
    expect(Array.from(tip0.children, (node) => node.textContent)).toEqual([
      `trendPeakDay:day=${dayKey(-2).slice(5)}`,
      "alpha 100",
      "trendTipSum100",
    ]);
    expect(
      Array.from(tip0.querySelectorAll("[title]"), (node) => node.getAttribute("title")),
    ).toEqual(["alpha"]);

    clickBucket(view, 1);
    const tip1 = tipBodyOf(view);
    if (tip1 === null) throw new Error("missing tooltip for bucket 1");
    expect(Array.from(tip1.children, (node) => node.textContent)).toEqual([
      // 目录面最新桶有 ongoing 标记，峰值日与进行中注记同处首行。
      `trendPeakDay:day=${dayKey(-1).slice(5)}trendPartialOngoing`,
      "trendDirUnidentified 50",
      "trendTipSum50",
    ]);
    expect(
      Array.from(tip1.querySelectorAll("[title]"), (node) => node.getAttribute("title")),
    ).toEqual(["trendDirUnidentifiedNote"]);
  });
});

describe("A3 图例显隐：不发请求、隐藏段计入 tooltip 但不计入可见合计", () => {
  const hiddenFixture = (): TrendPayloadFixture => ({
    retentionDays: 180,
    firstDay: dayKey(-200),
    series: [
      {
        key: dayKey(-1),
        total: 100,
        parts: [
          { provider: "p1", model: null, value: 60 },
          { provider: "p2", model: null, value: 40 },
        ],
      },
      { key: dayKey(0), total: null, parts: [] },
    ],
    summary: summaryOf({ total: 100, prevTotal: null }),
  });

  it("图例 toggle 更新 aria-pressed 与数量提示；隐藏行降透明度、合计只算可见段", async () => {
    installReplyFetch(() => ({ body: makePayload(hiddenFixture()) }));
    const view = await renderLoaded();
    const legend = () =>
      view.container.querySelector('[role="group"][aria-label="trendLegendLabel"]');
    if (legend() === null) throw new Error("missing legend");
    expect(legend()!.querySelector(".dou-trend-legendHint")?.textContent).toBe(
      "trendLegendToggleHint",
    );
    expect(Array.from(legend()!.querySelectorAll("button"), (b) => b.textContent)).toEqual([
      "p1",
      "p2",
    ]);

    fireEvent.click(legend()!.querySelectorAll("button")[1]!);
    await settle();
    expect(calls).toHaveLength(1);
    expect(legend()!.querySelector(".dou-trend-legendHint")?.textContent).toBe(
      "trendHiddenParts:k=1",
    );
    expect(
      Array.from(legend()!.querySelectorAll("button"), (b) => b.getAttribute("aria-pressed")),
    ).toEqual(["true", "false"]);
    expect(tipOf(view)).toBeNull();

    clickBucket(view, 0);
    const tip = tipBodyOf(view);
    if (tip === null) throw new Error("missing tooltip");
    expect(Array.from(tip.children, (node) => node.textContent)).toEqual([
      `trendPeakDay:day=${dayKey(-1).slice(5)}`,
      "p1 60",
      "p2 40",
      "trendTipSum（trendViewVisible）60",
    ]);
    const rowOpacities = Array.from(tip.children, (node) => (node as HTMLElement).style.opacity);
    expect(rowOpacities).toEqual(["", "1", "0.45", ""]);

    // 取消隐藏：tip 被清空；再点桶合计回到全部可见段
    fireEvent.click(legend()!.querySelectorAll("button")[1]!);
    await settle();
    expect(tipOf(view)).toBeNull();
    expect(legend()!.querySelector(".dou-trend-legendHint")?.textContent).toBe(
      "trendLegendToggleHint",
    );
    clickBucket(view, 0);
    const tip2 = tipBodyOf(view);
    if (tip2 === null) throw new Error("missing tooltip after unhide");
    expect(Array.from(tip2.children, (node) => node.textContent)).toEqual([
      `trendPeakDay:day=${dayKey(-1).slice(5)}`,
      "p1 60",
      "p2 40",
      "trendTipSum100",
    ]);
  });
});

describe("A3 图表交互：pointer 事件委托、tooltip 贴边定位与清空", () => {
  const tooltipFixture = (): TrendPayloadFixture => ({
    retentionDays: 180,
    firstDay: dayKey(-200),
    series: [
      {
        key: dayKey(-2),
        total: 100,
        parts: [
          { provider: "p1", model: null, value: 60 },
          { provider: "p2", model: null, value: 40 },
        ],
      },
      { key: dayKey(0), total: null, parts: [] },
    ],
    summary: summaryOf({ total: 100, prevTotal: null }),
  });

  it("pointerdown 定位桶并出浮层；width=480 时贴边翻转与最小左边距", async () => {
    overrideClientWidth(() => 480);
    installReplyFetch(() => ({ body: makePayload(tooltipFixture()) }));
    const view = await renderLoaded();

    clickBucket(view, 0, { clientX: 100 });
    expect(tipOf(view)?.style.left).toBe("112px");

    clickBucket(view, 0, { clientX: 450 });
    expect(tipOf(view)?.style.left).toBe("232px");

    clickBucket(view, 0, { clientX: 1 });
    expect(tipOf(view)?.style.left).toBe("13px");
  });

  it("容器未测宽（width=0）时不做贴边翻转，按 offsetX+12 定位", async () => {
    overrideClientWidth(() => 0);
    installReplyFetch(() => ({ body: makePayload(tooltipFixture()) }));
    const view = await renderLoaded();

    clickBucket(view, 0, { clientX: 450 });
    expect(tipOf(view)?.style.left).toBe("462px");
  });

  it("pointermove 仅鼠标生效：触摸滑动不改变选中；移出与空白 pointerdown 清空", async () => {
    overrideClientWidth(() => 480);
    installReplyFetch(() => ({ body: makePayload(tooltipFixture()) }));
    const view = await renderLoaded();
    const chart = view.container.querySelector(".dou-trend-chart");
    if (chart === null) throw new Error("missing chart");

    clickBucket(view, 0, { clientX: 50 });
    expect(tipBodyOf(view)?.children[0]?.textContent).toBe(
      `trendPeakDay:day=${dayKey(-2).slice(5)}`,
    );

    const bucket1 = view.container.querySelector('[data-bucket="1"]');
    if (bucket1 === null) throw new Error("missing bucket 1");
    fireEvent.pointerMove(bucket1, { clientX: 20, pointerType: "touch" });
    expect(tipBodyOf(view)?.children[0]?.textContent).toBe(
      `trendPeakDay:day=${dayKey(-2).slice(5)}`,
    );

    fireEvent.pointerMove(bucket1, { clientX: 20, pointerType: "mouse" });
    const tip = tipBodyOf(view);
    if (tip === null) throw new Error("missing tooltip after mouse move");
    expect(tip.children[0]?.textContent).toBe(`trendPeakDay:day=${dayKey(0).slice(5)}trendNoData`);
    expect(tip.children[1]?.textContent).toBe("trendNoData");

    fireEvent.pointerLeave(chart);
    expect(tipOf(view)).toBeNull();

    clickBucket(view, 0, { clientX: 50 });
    expect(tipOf(view)).not.toBeNull();
    fireEvent.pointerDown(chart, { clientX: 5, pointerType: "mouse" });
    expect(tipOf(view)).toBeNull();
  });

  it("越界桶索引不出 tooltip（tip 只在对应桶存在时渲染）", async () => {
    overrideClientWidth(() => 480);
    installReplyFetch(() => ({ body: makePayload(tooltipFixture()) }));
    const view = await renderLoaded();
    const chart = view.container.querySelector(".dou-trend-chart");
    if (chart === null) throw new Error("missing chart");

    const fake = document.createElement("div");
    fake.setAttribute("data-bucket", "9");
    chart.appendChild(fake);
    fireEvent.pointerDown(fake, { clientX: 50, pointerType: "mouse" });
    expect(tipOf(view)).toBeNull();
  });

  it("切范围会清空已打开的 tooltip", async () => {
    overrideClientWidth(() => 480);
    installReplyFetch(() => ({ body: makePayload(tooltipFixture()) }));
    const view = await renderLoaded();
    clickBucket(view, 0, { clientX: 50 });
    expect(tipOf(view)).not.toBeNull();

    const range = groupByLabel(view, "trendRangeLabel");
    fireEvent.click(buttonsOf(range)[0]!);
    await settle();
    expect(tipOf(view)).toBeNull();
  });
});

interface FakeResizeObserverInstance {
  observed: Element | null;
  disconnected: boolean;
  trigger: () => void;
}

describe("C-1/C-3 容器实测宽：ResizeObserver / 降级 resize / 窄容器早返回", () => {
  function installFakeResizeObserver(): FakeResizeObserverInstance[] {
    const instances: FakeResizeObserverInstance[] = [];
    class FakeResizeObserver {
      observed: Element | null = null;
      disconnected = false;
      private readonly callback: () => void;
      constructor(cb: () => void) {
        this.callback = cb;
        instances.push(this);
      }
      observe(el: Element): void {
        this.observed = el;
      }
      unobserve(): void {}
      disconnect(): void {
        this.disconnected = true;
      }
      trigger(): void {
        this.callback();
      }
    }
    Object.defineProperty(globalThis, "ResizeObserver", {
      configurable: true,
      writable: true,
      value: FakeResizeObserver,
    });
    return instances;
  }

  const measureFixture = (): TrendPayloadFixture => ({
    retentionDays: 180,
    firstDay: dayKey(-200),
    series: [
      {
        key: dayKey(-1),
        total: 100,
        parts: [{ provider: "p1", model: null, value: 100 }],
      },
      { key: dayKey(0), total: null, parts: [] },
    ],
    summary: summaryOf({ total: 100, prevTotal: null }),
  });

  it("实测宽驱动 viewBox 与布局档；扣除左右 padding", async () => {
    let fakeWidth = 500;
    overrideClientWidth(() => fakeWidth);
    const instances = installFakeResizeObserver();
    installReplyFetch(() => ({ body: makePayload(measureFixture()) }));
    const view = await renderLoaded();

    expect(colOf(view)).toBe("wide");
    expect(svgMarkup(view)).toContain('viewBox="0 0 500 190"');
    expect(instances).toHaveLength(1);
    const first = instances[0]!;
    const observed = first.observed;
    if (observed === null) throw new Error("observer did not observe an element");
    expect(view.container.contains(observed)).toBe(true);

    const measured = observed as HTMLElement;
    measured.style.paddingLeft = "12px";
    measured.style.paddingRight = "8px";
    await act(async () => {
      first.trigger();
    });
    expect(svgMarkup(view)).toContain('viewBox="0 0 480 190"');

    measured.style.paddingLeft = "0px";
    measured.style.paddingRight = "0px";
    fakeWidth = 400;
    await act(async () => {
      first.trigger();
    });
    expect(colOf(view)).toBe("s");
    fakeWidth = 401;
    await act(async () => {
      first.trigger();
    });
    expect(colOf(view)).toBe("wide");

    view.unmount();
    expect(first.disconnected).toBe(true);
  });

  it("负 inner 取 0 下限：不进入窄降级，图按 CHART_MIN_W 渲染", async () => {
    const fakeWidth = 20;
    overrideClientWidth(() => fakeWidth);
    const instances = installFakeResizeObserver();
    installReplyFetch(() => ({ body: makePayload(measureFixture()) }));
    const view = await renderLoaded();
    const first = instances[0]!;
    const measured = first.observed as HTMLElement;
    measured.style.paddingLeft = "12px";
    measured.style.paddingRight = "12px";
    await act(async () => {
      first.trigger();
    });
    // inner 20 - 24 = -4 → clamp 0：不进入窄图表早返回，图仍按 CHART_MIN_W 渲染
    expect(colOf(view)).toBe("s");
    expect(view.container.querySelector(".dou-trend-narrow")).toBeNull();
    expect(svgMarkup(view)).toContain('viewBox="0 0 200 190"');
  });

  it("实测宽 < CHART_FALLBACK_W 走可读摘要降级，粒度建议按钮循环切档", async () => {
    let fakeWidth = 200;
    overrideClientWidth(() => fakeWidth);
    const instances = installFakeResizeObserver();
    installReplyFetch(() => ({ body: makePayload(measureFixture()) }));
    const view = await renderLoaded();

    expect(view.container.querySelector(".dou-trend-chart")).toBeNull();
    const narrow = view.container.querySelector(".dou-trend-narrow");
    expect(narrow?.getAttribute("role")).toBe("note");
    expect(narrow?.textContent).toContain("trendNarrowTitle");
    expect(narrow?.textContent).toContain("trendNarrowHint");
    expect(narrow?.textContent).toContain("trendNarrowSuggest");
    expect(view.container.querySelector(".dou-trend-body")?.getAttribute("data-dou-col")).toBe("s");

    // 宽到可画图（但仍是窄布局档）→ 早返回解除
    fakeWidth = 350;
    await act(async () => {
      instances[0]!.trigger();
    });
    expect(view.container.querySelector(".dou-trend-narrow")).toBeNull();
    expect(view.container.querySelector(".dou-trend-chart")).not.toBeNull();

    // 回到窄容器：建议按钮 day → week
    fakeWidth = 200;
    await act(async () => {
      instances[0]!.trigger();
    });
    fireEvent.click(view.getByRole("button", { name: "trendGranularity" }));
    await settle();
    expect(lastUrl().searchParams.get("granularity")).toBe("week");

    // week → day
    fireEvent.click(view.getByRole("button", { name: "trendGranularity" }));
    await settle();
    expect(lastUrl().searchParams.get("granularity")).toBe("day");

    // 已在月档时建议回日（非 day → day）
    fireEvent.click(buttonsOf(groupByLabel(view, "trendGranularity"))[2]!);
    await settle();
    expect(lastUrl().searchParams.get("granularity")).toBe("month");
    fireEvent.click(view.getByRole("button", { name: "trendGranularity" }));
    await settle();
    expect(lastUrl().searchParams.get("granularity")).toBe("day");
  });

  it("无 ResizeObserver 时降级 window resize 监听并随窗宽重算", async () => {
    let fakeWidth = 500;
    overrideClientWidth(() => fakeWidth);
    Object.defineProperty(globalThis, "ResizeObserver", {
      configurable: true,
      writable: true,
      value: undefined,
    });
    installReplyFetch(() => ({ body: makePayload(measureFixture()) }));
    const view = await renderLoaded();

    expect(view.container.querySelector(".dou-trend-svg")?.innerHTML).toContain(
      'viewBox="0 0 500 190"',
    );
    fakeWidth = 420;
    await act(async () => {
      window.dispatchEvent(new Event("resize"));
    });
    expect(view.container.querySelector(".dou-trend-svg")?.innerHTML).toContain(
      'viewBox="0 0 420 190"',
    );
  });

  it("重取数期间保留旧图并置 busy/禁用交互；完成后恢复", async () => {
    let request = 0;
    let release: ((r: FetchReply) => void) | null = null;
    installReplyFetch(() => {
      request += 1;
      if (request === 1) return { body: makePayload(measureFixture()) };
      return new Promise<FetchReply>((resolve) => {
        release = resolve;
      });
    });
    const view = await renderLoaded();
    const idle = () => view.container.querySelector(".dou-trend-chart") as HTMLElement | null;
    expect(idle()?.getAttribute("aria-busy")).toBe("false");
    expect(idle()?.style.opacity).toBe("1");

    fireEvent.click(buttonsOf(groupByLabel(view, "trendGranularity"))[1]!);
    await act(async () => {});
    const busy = idle();
    expect(busy?.getAttribute("aria-busy")).toBe("true");
    expect(busy?.style.opacity).toBe("0.45");
    expect(busy?.style.pointerEvents).toBe("none");

    await act(async () => {
      release!({ body: makePayload(measureFixture()) });
    });
    await settle();
    expect(idle()?.getAttribute("aria-busy")).toBe("false");
    expect(idle()?.style.opacity).toBe("1");
    expect(idle()?.style.pointerEvents).toBe("auto");
  });

  it("网络失败：首载入进入错误态；已有数据时重取失败同样转错误态", async () => {
    installReplyFetch(() => {
      throw new Error("network down");
    });
    const view = await renderLoaded();
    expect(view.getByText("trendFetchFail").textContent).toBe("trendFetchFail");

    cleanup();
    calls = [];
    let request = 0;
    installReplyFetch(() => {
      request += 1;
      if (request === 1) return { body: makePayload(measureFixture()) };
      throw new Error("refetch down");
    });
    const view2 = await renderLoaded();
    expect(view2.container.querySelector(".dou-trend-chart")).not.toBeNull();
    fireEvent.click(buttonsOf(groupByLabel(view2, "trendGranularity"))[1]!);
    await settle();
    expect(view2.getByText("trendFetchFail").textContent).toBe("trendFetchFail");
    expect(view2.container.querySelector(".dou-trend-chart")).toBeNull();
  });
});
