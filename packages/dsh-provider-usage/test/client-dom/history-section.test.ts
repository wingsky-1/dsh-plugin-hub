// @vitest-environment happy-dom
/**
 * dsh-provider-usage — 历史报告独立页（src/client/history.tsx）行为判据（#1248 零覆盖补齐）。
 *
 * 守的事实：HistorySection 经 GET /reports 读索引并渲染三分组/状态筛选/内存分页/空态，
 * 点击行懒加载 GET /reports/detail 并落 hero/token/正文/失败降级；pendingExpandId 在快照
 * 命中、重拉命中、重拉仍缺失三种路径下分别展开/消费/落可见 notice。
 *
 * 时间纪律：只用 act 排空 Promise 链（含可控 deferred 响应），不伪造计时器、不真实 sleep。
 * 离线纪律：fetch 为手写窄假函数（只按 URL 路由返回 fixture 或抛错），locale 回落 key 本体，
 * 无落盘、无网络、无 vi.mock/vi.fn/vi.spyOn；仅测试替身边界使用 `as unknown as`。
 */
import * as React from "react";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bindLocale } from "../../../../shared/client/i18n.js";
import type { HistoryPeriod, ReportMetaView } from "../../src/client/history.tsx";

(globalThis as Record<string, unknown>).__DSH_ROUTES__ = undefined;
const { HistorySection } = await import("../../src/client/history.tsx");

type View = ReturnType<typeof render>;

interface RouteResponse {
  body: unknown;
  status?: number;
}

type RouteHandler = (url: URL) => RouteResponse | Promise<RouteResponse>;

interface HistoryRoutes {
  list: RouteHandler;
  detail: RouteHandler;
}

interface FetchCall {
  raw: string;
  url: URL;
  method: string;
}

const realFetch = globalThis.fetch;
let calls: FetchCall[] = [];

function installRoutes(overrides: Partial<HistoryRoutes> = {}): HistoryRoutes {
  calls = [];
  const installed: HistoryRoutes = {
    list: () => ({ body: { ok: true, reports: [] } }),
    detail: () => ({ body: { ok: false, error: "unexpected-detail" }, status: 500 }),
    ...overrides,
  };
  const fake = async (input: unknown, init?: RequestInit): Promise<Response> => {
    const raw = String(input);
    const url = new URL(raw, "http://localhost");
    const method = init?.method ?? "GET";
    calls.push({ raw, url, method });
    let result: RouteResponse;
    if (url.pathname.endsWith("/reports/detail")) {
      result = await installed.detail(url);
    } else if (url.pathname.endsWith("/reports")) {
      result = await installed.list(url);
    } else {
      throw new Error(`unexpected request: ${raw}`);
    }
    const status = result.status ?? 200;
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async (): Promise<unknown> => result.body,
    } as unknown as Response;
  };
  globalThis.fetch = fake as unknown as typeof fetch;
  return installed;
}

function listCalls(): FetchCall[] {
  return calls.filter((call) => call.url.pathname.endsWith("/reports"));
}

function detailCalls(): FetchCall[] {
  return calls.filter((call) => call.url.pathname.endsWith("/reports/detail"));
}

interface DeferredResponse {
  promise: Promise<RouteResponse>;
  resolve: (value: RouteResponse) => void;
}

function deferredResponse(): DeferredResponse {
  let resolve: (value: RouteResponse) => void = () => {};
  const promise = new Promise<RouteResponse>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function makeRow(
  period: HistoryPeriod,
  key: string,
  overrides: Partial<ReportMetaView> = {},
): ReportMetaView {
  return {
    period,
    key,
    startDay: key,
    endDay: key,
    provider: "vendor-a",
    model: "",
    generatedAt: Date.UTC(2026, 0, 2, 3, 4, 5),
    durationMs: 100,
    ok: true,
    ...overrides,
  };
}

function rowsResponse(rows: ReportMetaView[]): RouteResponse {
  return { body: { ok: true, reports: rows } };
}

function detailResponse(
  row: ReportMetaView,
  overrides: { html?: string; meta?: ReportMetaView } = {},
): RouteResponse {
  return {
    body: {
      ok: true,
      html: overrides.html ?? "<p>detail-body</p>",
      meta: overrides.meta ?? row,
    },
  };
}

function idOf(row: ReportMetaView): string {
  return row.period + ":" + row.key;
}

const ALL_PERIODS: HistoryPeriod[] = ["daily", "weekly", "monthly"];

interface Props {
  pendingExpandId: string | null;
  onConsumePending: () => void;
  active: boolean;
}

function renderHistory(props: Props): View {
  return render(React.createElement(HistorySection, props));
}

async function settle(rounds = 16): Promise<void> {
  await act(async () => {
    for (let i = 0; i < rounds; i += 1) await Promise.resolve();
  });
}

function rowButton(view: View, id: string): HTMLButtonElement {
  const node = view.container.querySelector(`button[aria-controls="${id}-detail"]`);
  if (node === null) throw new Error(`missing row ${id}`);
  return node as HTMLButtonElement;
}

function detailContainer(view: View, id: string): HTMLElement | null {
  return view.container.querySelector(`[id="${id}-detail"]`);
}

function groupButton(view: View, period: HistoryPeriod): HTMLButtonElement {
  const node = view.container.querySelector(`button[aria-controls="dou-hist-${period}-body"]`);
  if (node === null) throw new Error(`missing group ${period}`);
  return node as HTMLButtonElement;
}

function groupBody(view: View, period: HistoryPeriod): HTMLElement | null {
  return view.container.querySelector(`[id="dou-hist-${period}-body"]`);
}

function visibleRowButtons(view: View): HTMLButtonElement[] {
  return Array.from(
    view.container.querySelectorAll('button[aria-controls$="-detail"]'),
    (node) => node as HTMLButtonElement,
  );
}

function visibleRowIds(view: View): string[] {
  return visibleRowButtons(view).map((button) =>
    (button.getAttribute("aria-controls") ?? "").replace(/-detail$/, ""),
  );
}

function headBadge(view: View): string | null {
  const node = view.container.querySelector(".dou-reportHead .dou-reportPromptBudget");
  return node?.textContent ?? null;
}

function heroStats(view: View): Array<[string, string]> {
  const hero = view.container.querySelector(".dou-hero");
  if (hero === null) throw new Error("missing hero");
  return Array.from(hero.querySelectorAll(".dou-heroStat"), (stat): [string, string] => [
    stat.querySelector("small")?.textContent ?? "",
    stat.querySelector("b")?.textContent ?? "",
  ]);
}

function heroRatio(view: View): HTMLElement {
  const ratio = view.container.querySelector<HTMLElement>(".dou-heroBig .dou-heroRatio");
  if (ratio === null) throw new Error("missing hero ratio");
  return ratio;
}

async function openRow(view: View, row: ReportMetaView): Promise<void> {
  fireEvent.click(rowButton(view, idOf(row)));
  await settle();
}

async function renderWithDetail(
  row: ReportMetaView,
  overrides: { html?: string; meta?: ReportMetaView } = {},
): Promise<View> {
  installRoutes({
    list: () => rowsResponse([row]),
    detail: () => detailResponse(row, overrides),
  });
  const view = renderHistory({ pendingExpandId: null, onConsumePending: () => {}, active: true });
  await settle();
  await openRow(view, row);
  return view;
}

beforeEach(() => {
  document.body.textContent = "";
  calls = [];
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
});

afterEach(() => {
  cleanup();
  globalThis.fetch = realFetch;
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

describe("HistorySection：列表渲染、分组折叠与状态筛选", () => {
  it("首拉前只渲染页头/提示/筛选；到达后渲染总数、三分组计数与行内容", async () => {
    const rows = [
      makeRow("daily", "2026-01-02"),
      makeRow("weekly", "2026-W01", { ok: false }),
      makeRow("monthly", "2026-01"),
    ];
    installRoutes({ list: () => rowsResponse(rows) });
    const view = renderHistory({
      pendingExpandId: null,
      onConsumePending: () => {},
      active: true,
    });

    expect(view.getByText("reportSectionHistory").tagName).toBe("H2");
    expect(view.getByText("historySub").textContent).toBe("historySub");
    expect(headBadge(view)).toBeNull();
    expect(view.container.querySelector(".dou-reportEmpty")).toBeNull();
    const filterGroup = view.getByRole("group", { name: "reportFilterStatus" });
    expect(
      Array.from(filterGroup.querySelectorAll("button"), (button) => button.textContent),
    ).toEqual(["reportFilterAll", "reportOk", "reportFailed", "reportFilterNoData"]);

    await settle();
    expect(listCalls()).toHaveLength(1);
    expect(listCalls()[0]?.raw).toBe("/api/dsh-provider-usage/reports");
    expect(headBadge(view)).toBe("reportSummaryNReports:n=3");
    expect(
      Array.from(
        view.container.querySelectorAll(".dou-reportSectionHead"),
        (node) => node.textContent,
      ),
    ).toEqual([
      "▾reportPeriodDailyreportSummaryNReports:n=1",
      "▾reportPeriodWeeklyreportSummaryNReports:n=1",
      "▾reportPeriodMonthlyreportSummaryNReports:n=1",
    ]);
    expect(visibleRowIds(view)).toEqual(["daily:2026-01-02", "weekly:2026-W01", "monthly:2026-01"]);
    const dailyHead = rowButton(view, "daily:2026-01-02");
    expect(dailyHead.textContent).toContain("reportPeriodDaily");
    expect(dailyHead.textContent).toContain("2026-01-02");
    expect(dailyHead.textContent).toContain("reportOk");
    expect(dailyHead.getAttribute("aria-expanded")).toBe("false");
    expect(dailyHead.getAttribute("aria-controls")).toBe("daily:2026-01-02-detail");
    expect(rowButton(view, "weekly:2026-W01").textContent).toContain("reportFailed");
    expect(
      rowButton(view, "weekly:2026-W01").querySelector('[data-dsu-tone="err"]'),
    ).not.toBeNull();
  });

  it("分组头点击折叠/展开对应组内容（aria-expanded、箭头与 body 挂载同步）", async () => {
    installRoutes({
      list: () => rowsResponse([makeRow("daily", "2026-01-02"), makeRow("weekly", "2026-W01")]),
    });
    const view = renderHistory({
      pendingExpandId: null,
      onConsumePending: () => {},
      active: true,
    });
    await settle();
    const dailyHead = groupButton(view, "daily");
    expect(dailyHead.getAttribute("aria-expanded")).toBe("true");
    expect(groupBody(view, "daily")).not.toBeNull();

    fireEvent.click(dailyHead);
    expect(dailyHead.getAttribute("aria-expanded")).toBe("false");
    expect(groupBody(view, "daily")).toBeNull();
    expect(dailyHead.textContent).toContain("▸reportPeriodDaily");
    expect(groupBody(view, "weekly")).not.toBeNull();
    expect(visibleRowIds(view)).toEqual(["weekly:2026-W01"]);

    fireEvent.click(dailyHead);
    expect(dailyHead.getAttribute("aria-expanded")).toBe("true");
    expect(groupBody(view, "daily")).not.toBeNull();
    expect(visibleRowIds(view)).toEqual(["daily:2026-01-02", "weekly:2026-W01"]);
  });

  const filterRows = [
    makeRow("daily", "ok1"),
    makeRow("daily", "fail1", { ok: false }),
    makeRow("daily", "nd1", { noData: true }),
    makeRow("weekly", "wfail", { ok: false }),
    makeRow("monthly", "mok"),
  ];

  it.each([
    {
      label: "全部",
      buttonName: "reportFilterAll",
      expectedIds: ["daily:ok1", "daily:fail1", "daily:nd1", "weekly:wfail", "monthly:mok"],
      expectedBadge: "reportSummaryNReports:n=5",
    },
    {
      label: "成功",
      buttonName: "reportOk",
      expectedIds: ["daily:ok1", "monthly:mok"],
      expectedBadge: "reportSummaryNReports:n=2",
    },
    {
      label: "失败",
      buttonName: "reportFailed",
      expectedIds: ["daily:fail1", "weekly:wfail"],
      expectedBadge: "reportSummaryNReports:n=2",
    },
    {
      label: "空窗口",
      buttonName: "reportFilterNoData",
      expectedIds: ["daily:nd1"],
      expectedBadge: "reportSummaryNReports:n=1",
    },
  ])(
    "状态筛选 $label：只保留匹配行并同步总数徽标",
    async ({ buttonName, expectedIds, expectedBadge }) => {
      installRoutes({ list: () => rowsResponse(filterRows) });
      const view = renderHistory({
        pendingExpandId: null,
        onConsumePending: () => {},
        active: true,
      });
      await settle();
      fireEvent.click(view.getByRole("button", { name: buttonName }));
      expect(view.getByRole("button", { name: buttonName }).getAttribute("aria-pressed")).toBe(
        "true",
      );
      expect(visibleRowIds(view)).toEqual(expectedIds);
      expect(headBadge(view)).toBe(expectedBadge);
    },
  );

  it("列表本身为空时渲染 reportEmpty 空态且不渲染分组", async () => {
    installRoutes({ list: () => rowsResponse([]) });
    const view = renderHistory({
      pendingExpandId: null,
      onConsumePending: () => {},
      active: true,
    });
    await settle();
    expect(headBadge(view)).toBe("reportSummaryNReports:n=0");
    expect(view.container.querySelector(".dou-reportEmpty")?.textContent).toBe("reportEmpty");
    for (const period of ALL_PERIODS) {
      expect(
        view.container.querySelector(`button[aria-controls="dou-hist-${period}-body"]`),
      ).toBeNull();
    }
    expect(visibleRowButtons(view)).toHaveLength(0);
  });

  it("筛选后为空但原始有行时渲染 reportFilterEmpty", async () => {
    installRoutes({ list: () => rowsResponse([makeRow("daily", "ok1")]) });
    const view = renderHistory({
      pendingExpandId: null,
      onConsumePending: () => {},
      active: true,
    });
    await settle();
    fireEvent.click(view.getByRole("button", { name: "reportFailed" }));
    expect(headBadge(view)).toBe("reportSummaryNReports:n=0");
    expect(view.container.querySelector(".dou-reportEmpty")?.textContent).toBe("reportFilterEmpty");
    expect(view.container.querySelector(".dou-reportSections")).toBeNull();
  });

  it("列表请求非 2xx 时显示 reportFetchFail，列表保持未就绪", async () => {
    installRoutes({ list: () => ({ body: { ok: false }, status: 500 }) });
    const view = renderHistory({
      pendingExpandId: null,
      onConsumePending: () => {},
      active: true,
    });
    await settle();
    const fail = view.getByText("reportFetchFail");
    expect(fail.className).toBe("dou-reportFetchFail");
    expect(headBadge(view)).toBeNull();
    expect(view.container.querySelector(".dou-reportSections")).toBeNull();
  });

  it("reports 字段缺失或非数组时按空列表处理", async () => {
    installRoutes({ list: () => ({ body: { ok: true } }) });
    const view = renderHistory({
      pendingExpandId: null,
      onConsumePending: () => {},
      active: true,
    });
    await settle();
    expect(view.container.querySelector(".dou-reportEmpty")?.textContent).toBe("reportEmpty");
  });

  it("每组初始 20 行并可分页加载更多（41 行日报告经两次加载到全量）", async () => {
    const dailyRows = Array.from({ length: 41 }, (_, index) =>
      makeRow("daily", `d${String(index).padStart(2, "0")}`),
    );
    installRoutes({ list: () => rowsResponse(dailyRows) });
    const view = renderHistory({
      pendingExpandId: null,
      onConsumePending: () => {},
      active: true,
    });
    await settle();
    expect(visibleRowButtons(view)).toHaveLength(20);
    expect(rowButton(view, "daily:d00").textContent).toContain("d00");
    expect(view.container.querySelector('button[aria-controls="daily:d20-detail"]')).toBeNull();
    expect(view.getAllByRole("button", { name: "reportLoadMore" })).toHaveLength(1);

    fireEvent.click(view.getByRole("button", { name: "reportLoadMore" }));
    expect(visibleRowButtons(view)).toHaveLength(40);
    expect(rowButton(view, "daily:d20").textContent).toContain("d20");
    expect(view.container.querySelector('button[aria-controls="daily:d40-detail"]')).toBeNull();
    expect(view.getAllByRole("button", { name: "reportLoadMore" })).toHaveLength(1);

    fireEvent.click(view.getByRole("button", { name: "reportLoadMore" }));
    expect(visibleRowButtons(view)).toHaveLength(41);
    expect(rowButton(view, "daily:d40").textContent).toContain("d40");
    expect(view.queryAllByRole("button", { name: "reportLoadMore" })).toHaveLength(0);
  });

  it("active 从 false 切回 true 时重拉列表；初次 active=true 不重复拉", async () => {
    installRoutes({ list: () => rowsResponse([makeRow("daily", "d1")]) });
    const props: Props = {
      pendingExpandId: null,
      onConsumePending: () => {},
      active: true,
    };
    const view = renderHistory(props);
    await settle();
    expect(listCalls()).toHaveLength(1);

    view.rerender(React.createElement(HistorySection, { ...props, active: false }));
    await settle();
    expect(listCalls()).toHaveLength(1);

    view.rerender(React.createElement(HistorySection, { ...props, active: true }));
    await settle();
    expect(listCalls()).toHaveLength(2);
  });
});

describe("HistorySection：详情懒加载与降级", () => {
  it("点击行懒加载详情：请求带 period/key，等待期显示 loading，成功后注入正文并可收起", async () => {
    const row = makeRow("daily", "2026-01-02");
    const pending = deferredResponse();
    installRoutes({
      list: () => rowsResponse([row]),
      detail: () => pending.promise,
    });
    const view = renderHistory({
      pendingExpandId: null,
      onConsumePending: () => {},
      active: true,
    });
    await settle();
    expect(detailCalls()).toHaveLength(0);

    const head = rowButton(view, "daily:2026-01-02");
    fireEvent.click(head);
    expect(head.getAttribute("aria-expanded")).toBe("true");
    expect(detailContainer(view, "daily:2026-01-02")).not.toBeNull();
    expect(view.getByText("loading").className).toBe("dou-reportLoading");
    await settle();
    expect(view.getByText("loading").textContent).toBe("loading");

    await act(async () => {
      pending.resolve(detailResponse(row, { html: "<article>report body</article>" }));
      await Promise.resolve();
    });
    await settle();
    expect(detailCalls()).toHaveLength(1);
    expect(detailCalls()[0]?.raw).toBe(
      "/api/dsh-provider-usage/reports/detail?period=daily&key=2026-01-02",
    );
    expect(view.container.querySelector(".dou-reportDetailBody")?.innerHTML).toBe(
      "<article>report body</article>",
    );
    expect(view.container.querySelector(".dou-hero")).toBeNull();
    expect(view.container.querySelector(".dou-reportDetailMeta")).toBeNull();

    const collapseBlade = view.getByRole("button", { name: "reportCollapse" });
    fireEvent.click(collapseBlade);
    expect(detailContainer(view, "daily:2026-01-02")).toBeNull();
    expect(head.getAttribute("aria-expanded")).toBe("false");
    expect(detailCalls()).toHaveLength(1);
  });

  it("再次点击已展开行头直接收起且不重复请求详情", async () => {
    const row = makeRow("daily", "2026-01-02");
    installRoutes({
      list: () => rowsResponse([row]),
      detail: () => detailResponse(row),
    });
    const view = renderHistory({
      pendingExpandId: null,
      onConsumePending: () => {},
      active: true,
    });
    await settle();
    await openRow(view, row);
    expect(detailCalls()).toHaveLength(1);
    expect(detailContainer(view, "daily:2026-01-02")).not.toBeNull();

    fireEvent.click(rowButton(view, "daily:2026-01-02"));
    expect(detailContainer(view, "daily:2026-01-02")).toBeNull();
    expect(detailCalls()).toHaveLength(1);
  });

  it.each([
    {
      label: "HTTP 500 且行无 error",
      rowError: undefined,
      response: (): RouteResponse => ({ body: { ok: false }, status: 500 }),
      expected: "reportFetchFail",
    },
    {
      label: "200 但 body 缺 meta",
      rowError: "generation-failed-detail",
      response: (): RouteResponse => ({ body: { ok: true, html: "ignored" } }),
      expected: "generation-failed-detail",
    },
  ])("详情失败降级（$label）：显示失败原因与重试提示", async ({ rowError, response, expected }) => {
    const row = makeRow("daily", "2026-01-02", rowError === undefined ? {} : { error: rowError });
    installRoutes({
      list: () => rowsResponse([row]),
      detail: response,
    });
    const view = renderHistory({
      pendingExpandId: null,
      onConsumePending: () => {},
      active: true,
    });
    await settle();
    await openRow(view, row);
    expect(detailCalls()).toHaveLength(1);
    const detail = detailContainer(view, idOf(row));
    expect(detail?.querySelector(".dou-reportFetchFail")?.textContent).toBe(expected);
    expect(detail?.querySelector(".dou-reportHint")?.textContent).toBe("reportRetryHint");
    expect(view.getByRole("button", { name: "reportCollapse" }).textContent).toBe("reportCollapse");
    expect(detail?.querySelector(".dou-reportDetailBody")).toBeNull();
  });

  it("noData 元数据优先渲染无数据提示，不注入 html", async () => {
    const row = makeRow("daily", "2026-01-02", { noData: true });
    const view = await renderWithDetail(row, { html: "<p>should-not-render</p>" });
    expect(view.container.querySelector(".dou-reportGenNotice")?.textContent).toBe("reportNoData");
    expect(view.queryByText("should-not-render")).toBeNull();
    expect(view.container.querySelector(".dou-reportDetailBody")).toBeNull();
    expect(view.container.querySelector(".dou-reportFetchFail")).toBeNull();
  });

  it.each([
    {
      label: "tokens 缺失",
      tokens: undefined,
      expected: null,
    },
    {
      label: "totalTokens 为 null",
      tokens: {
        inputTokens: 10,
        outputTokens: 20,
        totalTokens: null,
        cacheReadTokens: null,
        cacheWriteTokens: null,
      },
      expected: null,
    },
    {
      label: "totalTokens 有值",
      tokens: {
        inputTokens: 10_000,
        outputTokens: 2_000,
        totalTokens: 12_345,
        cacheReadTokens: 300,
        cacheWriteTokens: 40,
      },
      expected: "reportDetailTokens:n=12,345",
    },
  ])("详情消耗 token 行：$label", async ({ tokens, expected }) => {
    const row = makeRow("daily", "2026-01-02", tokens === undefined ? {} : { tokens });
    const view = await renderWithDetail(row);
    const meta = view.container.querySelector(".dou-reportDetailMeta");
    if (expected === null) {
      expect(meta).toBeNull();
    } else {
      expect(meta?.textContent).toBe(expected);
    }
  });
});

describe("HistorySection：hero 摘要渲染", () => {
  it("日报完整摘要：总数/千分位/环比上升/活跃天/高峰钟点/峰值日", async () => {
    const row = makeRow("daily", "2026-01-02", {
      summary: {
        total: 1_234_567,
        calls: 1234,
        activeDays: 3,
        windowDays: 7,
        longestStreak: 2,
        wowRatio: 1.25,
        peakDay: { day: "2026-01-02", total: 9876 },
        peakHour: { hour: 9, calls: 3, total: 1845 },
      },
    });
    const view = await renderWithDetail(row);
    expect(view.container.querySelector(".dou-heroNum")?.textContent).toBe("1,234,567");
    expect(view.container.querySelector(".dou-heroNumUnit")?.textContent).toBe("reportHeroTotal");
    expect(heroRatio(view).textContent).toBe("↑ reportRatioPct:n=25");
    expect(heroRatio(view).className).toBe("dou-heroRatio dou-heroRatioUp");
    expect(heroStats(view)).toEqual([
      ["reportHeroCalls", "1,234"],
      ["reportHeroActive", "3 / 7"],
      ["reportHeroPeakHour", "reportPeakHourValue:n=9"],
      ["reportHeroPeak", "9,876"],
    ]);
  });

  it("周报：total/ratio/peakDay 为 null 显示占位，保留连续天数行且忽略 peakHour", async () => {
    const row = makeRow("weekly", "2026-W01", {
      summary: {
        total: null,
        calls: 10,
        activeDays: 2,
        windowDays: 7,
        longestStreak: 4,
        wowRatio: null,
        peakDay: null,
        peakHour: { hour: 9, calls: 1, total: 5 },
      },
    });
    const view = await renderWithDetail(row);
    expect(view.container.querySelector(".dou-heroNum")?.textContent).toBe("—");
    expect(heroRatio(view).textContent).toBe("—");
    expect(heroRatio(view).className).toBe("dou-heroRatio");
    expect(heroStats(view)).toEqual([
      ["reportHeroCalls", "10"],
      ["reportHeroActive", "2 / 7"],
      ["reportHeroStreak", "4"],
      ["reportHeroPeak", "—"],
    ]);
  });

  it("日报缺 peakHour 且环比下降：不渲染钟点行，peakDay.total=null 记 0", async () => {
    const row = makeRow("daily", "2026-01-03", {
      summary: {
        total: 5000,
        calls: 5,
        activeDays: 1,
        windowDays: 1,
        longestStreak: 1,
        wowRatio: 0.8,
        peakDay: { day: "2026-01-03", total: null },
      },
    });
    const view = await renderWithDetail(row);
    expect(view.container.querySelector(".dou-heroNum")?.textContent).toBe("5,000");
    expect(heroRatio(view).textContent).toBe("↓ reportRatioPct:n=20");
    expect(heroRatio(view).className).toBe("dou-heroRatio dou-heroRatioDown");
    expect(heroStats(view)).toEqual([
      ["reportHeroCalls", "5"],
      ["reportHeroActive", "1 / 1"],
      ["reportHeroPeak", "0"],
    ]);
  });

  it("月报环比持平：↑ 持平文案", async () => {
    const row = makeRow("monthly", "2026-01", {
      summary: {
        total: 2000,
        calls: 2,
        activeDays: 1,
        windowDays: 30,
        longestStreak: 1,
        wowRatio: 1,
        peakDay: { day: "2026-01-02", total: 1234 },
      },
    });
    const view = await renderWithDetail(row);
    expect(heroRatio(view).textContent).toBe("↑ reportRatioFlat");
    expect(heroRatio(view).className).toBe("dou-heroRatio dou-heroRatioUp");
    expect(heroStats(view)).toEqual([
      ["reportHeroCalls", "2"],
      ["reportHeroActive", "1 / 30"],
      ["reportHeroStreak", "1"],
      ["reportHeroPeak", "1,234"],
    ]);
  });
});

describe("HistorySection：pendingExpandId 消费与缺失提示", () => {
  it("命中当前快照：重置筛选/展开分组/扩页到目标行，展开详情后消费 pending", async () => {
    const rows = Array.from({ length: 26 }, (_, index) =>
      makeRow("daily", `d${String(index).padStart(2, "0")}`, index === 25 ? { ok: false } : {}),
    );
    const target = rows[22]!;
    installRoutes({
      list: () => rowsResponse(rows),
      detail: (url) => {
        const period = url.searchParams.get("period");
        const key = url.searchParams.get("key");
        return detailResponse(target, {
          html: `<p>detail-${period}-${key}</p>`,
          meta: target,
        });
      },
    });
    let consumed = 0;
    const props: Props = {
      pendingExpandId: null,
      onConsumePending: () => {
        consumed += 1;
      },
      active: true,
    };
    const view = renderHistory(props);
    await settle();
    expect(listCalls()).toHaveLength(1);

    fireEvent.click(groupButton(view, "daily"));
    fireEvent.click(view.getByRole("button", { name: "reportFailed" }));
    expect(headBadge(view)).toBe("reportSummaryNReports:n=1");
    expect(groupButton(view, "daily").getAttribute("aria-expanded")).toBe("false");
    expect(visibleRowIds(view)).toEqual([]);
    expect(consumed).toBe(0);

    view.rerender(React.createElement(HistorySection, { ...props, pendingExpandId: "daily:d22" }));
    await settle();

    expect(listCalls()).toHaveLength(1);
    expect(view.getByRole("button", { name: "reportFilterAll" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(groupButton(view, "daily").getAttribute("aria-expanded")).toBe("true");
    expect(visibleRowButtons(view)).toHaveLength(23);
    expect(visibleRowIds(view).at(-1)).toBe("daily:d22");
    expect(view.container.querySelector('button[aria-controls="daily:d23-detail"]')).toBeNull();
    expect(rowButton(view, "daily:d22").getAttribute("aria-expanded")).toBe("true");
    expect(
      detailContainer(view, "daily:d22")?.querySelector(".dou-reportDetailBody")?.innerHTML,
    ).toBe("<p>detail-daily-d22</p>");
    expect(detailCalls()).toHaveLength(1);
    expect(detailCalls()[0]?.raw).toBe(
      "/api/dsh-provider-usage/reports/detail?period=daily&key=d22",
    );
    expect(consumed).toBe(1);
  });

  it("快照缺失但重拉命中：先重拉列表再展开详情并消费 pending", async () => {
    const oldRow = makeRow("daily", "old");
    const target = makeRow("weekly", "2026-W05");
    const routes = installRoutes({
      list: () => rowsResponse([oldRow]),
      detail: () => detailResponse(target, { html: "<p>fresh-detail</p>" }),
    });
    let consumed = 0;
    const props: Props = {
      pendingExpandId: null,
      onConsumePending: () => {
        consumed += 1;
      },
      active: true,
    };
    const view = renderHistory(props);
    await settle();
    expect(listCalls()).toHaveLength(1);
    expect(detailCalls()).toHaveLength(0);

    routes.list = () => rowsResponse([oldRow, target]);
    view.rerender(
      React.createElement(HistorySection, {
        ...props,
        pendingExpandId: "weekly:2026-W05",
      }),
    );
    await settle();

    expect(listCalls()).toHaveLength(2);
    expect(detailCalls()).toHaveLength(1);
    expect(detailCalls()[0]?.raw).toBe(
      "/api/dsh-provider-usage/reports/detail?period=weekly&key=2026-W05",
    );
    expect(rowButton(view, "weekly:2026-W05").getAttribute("aria-expanded")).toBe("true");
    expect(
      detailContainer(view, "weekly:2026-W05")?.querySelector(".dou-reportDetailBody")?.innerHTML,
    ).toBe("<p>fresh-detail</p>");
    expect(consumed).toBe(1);
  });

  it("重拉后仍缺目标：落可见 notice 并消费 pending；重新加载按钮可重试并清除 notice", async () => {
    const oldRow = makeRow("daily", "old");
    installRoutes({
      list: () => rowsResponse([oldRow]),
      detail: () => detailResponse(oldRow),
    });
    let consumed = 0;
    const props: Props = {
      pendingExpandId: null,
      onConsumePending: () => {
        consumed += 1;
      },
      active: true,
    };
    const view = renderHistory(props);
    await settle();
    expect(listCalls()).toHaveLength(1);

    view.rerender(
      React.createElement(HistorySection, {
        ...props,
        pendingExpandId: "daily:missing",
      }),
    );
    await settle();

    expect(listCalls()).toHaveLength(2);
    expect(detailCalls()).toHaveLength(0);
    expect(consumed).toBe(1);
    const notice = view.container.querySelector(".dou-reportGenNotice");
    expect(notice?.textContent).toBe("reportGeneratedNotVisiblereportReloadList");
    const reloadButton = view.getByRole("button", { name: "reportReloadList" });

    fireEvent.click(reloadButton);
    await settle();
    expect(listCalls()).toHaveLength(3);
    expect(view.container.querySelector(".dou-reportGenNotice")).toBeNull();
    expect(consumed).toBe(1);
  });

  it("快照缺失后重拉失败：仍落未见目标 notice、消费 pending 并显示列表失败提示", async () => {
    const oldRow = makeRow("daily", "old");
    const routes = installRoutes({ list: () => rowsResponse([oldRow]) });
    let consumed = 0;
    const props: Props = {
      pendingExpandId: null,
      onConsumePending: () => {
        consumed += 1;
      },
      active: true,
    };
    const view = renderHistory(props);
    await settle();
    expect(listCalls()).toHaveLength(1);

    routes.list = () => ({ body: { ok: false }, status: 500 });
    view.rerender(
      React.createElement(HistorySection, {
        ...props,
        pendingExpandId: "daily:missing",
      }),
    );
    await settle();

    expect(listCalls()).toHaveLength(2);
    expect(detailCalls()).toHaveLength(0);
    expect(consumed).toBe(1);
    expect(view.container.querySelector(".dou-reportGenNotice")).not.toBeNull();
    expect(view.getByText("reportFetchFail").className).toBe("dou-reportFetchFail");
  });

  it("pending 生效前撤销（切回 null）：迟到的列表响应不再展开也不消费 pending", async () => {
    const oldRow = makeRow("daily", "old");
    const deferred = deferredResponse();
    const routes = installRoutes({ list: () => rowsResponse([oldRow]) });
    let consumed = 0;
    const props: Props = {
      pendingExpandId: null,
      onConsumePending: () => {
        consumed += 1;
      },
      active: true,
    };
    const view = renderHistory(props);
    await settle();
    expect(listCalls()).toHaveLength(1);

    routes.list = () => deferred.promise;
    view.rerender(
      React.createElement(HistorySection, {
        ...props,
        pendingExpandId: "daily:missing",
      }),
    );
    await settle();
    expect(listCalls()).toHaveLength(2);

    view.rerender(React.createElement(HistorySection, props));
    await act(async () => {
      deferred.resolve(rowsResponse([oldRow, makeRow("daily", "missing")]));
      await Promise.resolve();
    });
    await settle();

    expect(consumed).toBe(0);
    expect(view.container.querySelector(".dou-reportGenNotice")).toBeNull();
    expect(detailCalls()).toHaveLength(0);
    expect(rowButton(view, "daily:missing").getAttribute("aria-expanded")).toBe("false");
  });
});
