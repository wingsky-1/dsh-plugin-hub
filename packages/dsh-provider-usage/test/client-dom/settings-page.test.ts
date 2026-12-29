// @vitest-environment happy-dom
/**
 * dsh-provider-usage — 设置页根组件（settings/index.tsx）行为判据。
 *
 * 守的事实：
 * - 初始挂载按 ADAPTERS → STATS(仅启用 provider) 拉数据；头部 pill 反映启用数/最差健康；
 * - 六分段器 tab 切换只改 aria-pressed 与 keep-mounted 窗格的 hidden（页内展开态不销毁），
 *   激活 tab 经 scrollIntoView 滚进视野；切到历史 tab 触发列表重拉；
 * - 适配器/统计路由失败静默（旧 meta/列表保留或落 stale/未配置，不抛错误 UI）；
 * - 分组：modelProviders 为主列表，额外 provider 独立分组；
 * - 开关交互：勾选走 SELECT(adapterName)、取消走 SELECT(adapterName=null)，期间 busy 禁用
 *   面板动作，完成后 reload 刷新列表；动作失败也静默复位；
 * - 添加流程在根层走真实 INSPECT/ADD 路由（状态码/detail/error/非 JSON/网络拒绝各档回显）；
 * - 报告生成成功后经 onGeneratedRow 切到历史 tab，pendingExpand 定位并展开目标行加载详情。
 *
 * 时间纪律：仅报告生成轮询用例显式伪造 setTimeout/clearTimeout/Date（1s 退避）；其余用例
 * 只经 act 排空 microtask，无真实 sleep。Date 供轮询状态投影，断言不依赖具体时间值。
 * 离线纪律：fetch 为按路由表分派的手写窄假件（只回传固定 JSON 体/状态码，不实现服务端逻辑）；
 * scrollIntoView 为普通记录函数（非 vi.fn）。
 */
import * as React from "react";
import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  bindPlainLocale,
  bindTestLocale,
  jsonResponse,
  settleMicrotasks,
} from "./settings-test-utils.ts";

(globalThis as Record<string, unknown>).__DSH_ROUTES__ = undefined;
const { SettingsPage } = await import("../../src/client/settings/index.tsx");

interface CallContext {
  url: URL;
  method: string;
  body: string | null;
}

interface ServerReply {
  status?: number;
  body?: unknown;
  jsonReject?: boolean;
}

type ServerHandler = (ctx: CallContext) => ServerReply | Promise<ServerReply>;

interface FetchCall {
  url: URL;
  method: string;
  body: string | null;
  init: RequestInit | undefined;
}

interface ServerHandlers {
  adapters: ServerHandler;
  stats: ServerHandler;
  select: ServerHandler;
  inspect: ServerHandler;
  add: ServerHandler;
  trend: ServerHandler;
  reportConfig: ServerHandler;
  reportModels: ServerHandler;
  reports: ServerHandler;
  reportDetail: ServerHandler;
  generate: ServerHandler;
  generateStatus: ServerHandler;
  uiConfig: ServerHandler;
}

interface PageServer extends ServerHandlers {
  calls: FetchCall[];
  unexpected: string[];
}

const BASE = "/api/dsh-provider-usage";

const DEFAULT_ADAPTERS = {
  host: [
    { name: "a-fresh", label: "A Fresh", providers: ["provA"], source: "builtin", file: null },
    {
      name: "a-custom",
      label: "A Custom",
      providers: ["provCustom"],
      source: "user-file",
      file: "/p/a-custom.mjs",
    },
  ],
  enabled: { provA: "a-fresh" },
  modelProviders: ["provA"],
  errors: [],
};

const DISABLED_ADAPTERS = {
  ...DEFAULT_ADAPTERS,
  enabled: {},
};

const REPORT_CONFIG = {
  daily: { enabled: true, time: "08:00" },
  weekly: { enabled: false, time: "09:00", weekStartsOn: 1 },
  monthly: { enabled: false, time: "10:00", dayOfMonth: 1 },
  provider: "vendor-a",
  model: "",
  promptTemplate: "legacy",
  prompts: { daily: "daily prompt", weekly: "weekly prompt", monthly: "monthly prompt" },
  sanitizePaths: true,
  push: { enabled: false },
  directories: [],
};

const GENERATED_ROW = {
  period: "daily",
  key: "2026-03-12",
  startDay: "2026-03-12",
  endDay: "2026-03-12",
  provider: "vendor-a",
  model: "vendor-a::model",
  generatedAt: 1_800_000_000_000,
  durationMs: 900,
  ok: true,
};

function emptyTrend(url: URL): unknown {
  return {
    ok: true,
    granularity: url.searchParams.get("granularity") ?? "day",
    metric: url.searchParams.get("metric") ?? "total",
    provider: null,
    byModel: false,
    n: 0,
    retentionDays: 180,
    series: [],
    providers: [],
    dirs: [],
    summary: {
      total: null,
      calls: 0,
      turns: 0,
      toolCalls: 0,
      peakKey: null,
      top: null,
      prevTotal: null,
      prevComplete: true,
    },
    firstDay: null,
  };
}

const realFetch = globalThis.fetch;
let calls: FetchCall[];
let activeServer: PageServer | undefined;

function installServer(overrides: Partial<ServerHandlers> = {}): PageServer {
  const server: PageServer = {
    calls: [],
    unexpected: [],
    adapters: async () => ({ body: DEFAULT_ADAPTERS }),
    stats: async ({ url }) => {
      const provider = url.searchParams.get("provider");
      if (provider === "provA") {
        return {
          body: {
            provider: "provA",
            adapterName: "a-fresh",
            status: "fresh",
            ok: true,
            configured: true,
            fetchedAt: 1_700_000_000_000,
            capsuleHtml: "<span>capsule-provA</span>",
            error: null,
          },
        };
      }
      if (provider === "provCustom") {
        return {
          body: {
            provider: "provCustom",
            adapterName: "a-custom",
            status: "fresh",
            ok: true,
            configured: true,
            fetchedAt: 1_700_000_000_100,
            capsuleHtml: "",
            error: null,
          },
        };
      }
      return { status: 404, body: { ok: false } };
    },
    select: async () => ({ body: { ok: true } }),
    inspect: async () => ({ status: 404, body: { ok: false } }),
    add: async () => ({ status: 404, body: { ok: false } }),
    trend: async ({ url }) => ({ body: emptyTrend(url) }),
    reportConfig: async () => ({
      body: {
        ok: true,
        config: REPORT_CONFIG,
        providers: [{ id: "vendor-a", name: "Vendor A" }],
        dirs: [],
        promptDefaults: REPORT_CONFIG.prompts,
      },
    }),
    reportModels: async () => ({ body: { ok: true, models: [] } }),
    reports: async () => ({ body: { ok: true, reports: [] } }),
    reportDetail: async () => ({ status: 404, body: { ok: false } }),
    generate: async () => ({ status: 404, body: { ok: false } }),
    generateStatus: async () => ({ status: 404, body: { ok: false } }),
    uiConfig: async () => ({
      body: {
        ui: { placement: "top-right", offsetX: 0, offsetY: 48, panelOffsetY: 10, zIndexBase: 4000 },
      },
    }),
    ...overrides,
  };

  const routes: Array<[string, keyof ServerHandlers]> = [
    ["/adapters.json", "adapters"],
    ["/adapters/select", "select"],
    ["/adapters/inspect", "inspect"],
    ["/adapters/add", "add"],
    ["/stats", "stats"],
    ["/trend", "trend"],
    ["/report-config", "reportConfig"],
    ["/report-models", "reportModels"],
    ["/reports/detail", "reportDetail"],
    ["/reports/generate/status", "generateStatus"],
    ["/reports/generate", "generate"],
    ["/reports", "reports"],
    ["/ui-config", "uiConfig"],
  ];

  const pickHandler = (pathname: string): ServerHandler | undefined => {
    const hit = routes.find(([suffix]) => pathname.endsWith(suffix));
    return hit === undefined ? undefined : server[hit[1]];
  };

  const fake = async (input: unknown, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input), "http://localhost");
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? init.body : null;
    calls.push({ url, method, body, init });
    const handler = pickHandler(url.pathname);
    if (handler === undefined) {
      server.unexpected.push(`${method} ${url.pathname}`);
      return jsonResponse({ ok: false, error: "unexpected" }, 404);
    }
    const reply = await handler({ url, method, body });
    const status = reply.status ?? 200;
    if (reply.jsonReject === true) {
      return {
        ok: status >= 200 && status < 300,
        status,
        json: async (): Promise<unknown> => {
          throw new Error("invalid json");
        },
      } as unknown as Response;
    }
    return jsonResponse(reply.body, status);
  };

  globalThis.fetch = fake as unknown as typeof fetch;
  calls = server.calls;
  activeServer = server;
  return server;
}

function callsOf(server: PageServer, path: string, method?: string): FetchCall[] {
  const expected = `${BASE}${path}`;
  return server.calls.filter(
    (call) => call.url.pathname === expected && (method === undefined || call.method === method),
  );
}

function renderPage(): ReturnType<typeof render> {
  return render(React.createElement(SettingsPage));
}

async function settlePage(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await settleMicrotasks(10);
}

function tabButton(view: ReturnType<typeof render>, key: string): HTMLButtonElement {
  const tabs = view.getByRole("group", { name: "settingsNavLabel" });
  return within(tabs).getByRole("button", { name: key }) as HTMLButtonElement;
}

function paneOf(view: ReturnType<typeof render>, keyText: string): HTMLElement {
  const el = view.getByText(keyText);
  const pane = el.closest(".dou-set-pane");
  if (pane === null) throw new Error(`未找到窗格容器：${keyText}`);
  return pane as HTMLElement;
}

async function openAddFormOnPage(): Promise<{
  view: ReturnType<typeof render>;
  pane: HTMLElement;
  input: HTMLInputElement;
}> {
  const view = renderPage();
  await settlePage();
  fireEvent.click(tabButton(view, "pageTabProviders"));
  const pane = paneOf(view, "provTitle");
  fireEvent.click(within(pane).getByRole("button", { name: /provA/ }));
  fireEvent.click(within(pane).getByRole("button", { name: "addAdapter" }));
  const input = within(pane).getByPlaceholderText(
    "~/.dsh/.../xxx.mjs 或绝对路径",
  ) as HTMLInputElement;
  fireEvent.change(input, { target: { value: "  /tmp/page.mjs  " } });
  return { view, pane, input };
}

interface ScrollCall {
  el: HTMLElement;
  arg: boolean | ScrollIntoViewOptions | undefined;
}

type ScrollMethod = (this: HTMLElement, arg?: boolean | ScrollIntoViewOptions) => void;

const scrollProto = HTMLElement.prototype as unknown as { scrollIntoView?: ScrollMethod };
let scrollCalls: ScrollCall[];
let originalScrollIntoView: ScrollMethod | undefined;
let hadOwnScrollIntoView = false;

beforeEach(() => {
  calls = [];
  activeServer = undefined;
  scrollCalls = [];
  bindTestLocale();
  originalScrollIntoView = scrollProto.scrollIntoView;
  hadOwnScrollIntoView = Object.prototype.hasOwnProperty.call(scrollProto, "scrollIntoView");
  scrollProto.scrollIntoView = function (
    this: HTMLElement,
    arg?: boolean | ScrollIntoViewOptions,
  ): void {
    scrollCalls.push({ el: this, arg });
  };
});

afterEach(() => {
  vi.useRealTimers();
  const unexpected = activeServer?.unexpected.slice() ?? [];
  activeServer = undefined;
  cleanup();
  globalThis.fetch = realFetch;
  bindPlainLocale();
  if (hadOwnScrollIntoView && originalScrollIntoView !== undefined) {
    scrollProto.scrollIntoView = originalScrollIntoView;
  } else {
    Reflect.deleteProperty(scrollProto, "scrollIntoView");
  }
  originalScrollIntoView = undefined;
  expect(unexpected).toEqual([]);
});

describe("SettingsPage：初始加载与数据路由", () => {
  it("旧响应含 provider 保留键时，合法主分组和自定义项仍展示，只请求合法启用项", async () => {
    const server = installServer({
      adapters: async () => ({
        body: {
          host: [
            { name: "legacy", providers: ["__proto__", "constructor"], source: "user-file" },
            ...DEFAULT_ADAPTERS.host,
            { name: "local", providers: ["prototype"], source: "user-file" },
          ],
          modelProviders: ["constructor", "provA", "toString"],
          enabled: { ["__proto__"]: "legacy", constructor: "legacy", provA: "a-fresh" },
        },
      }),
    });
    const view = renderPage();
    await settlePage();
    expect(
      Array.from(view.container.querySelectorAll(".dou-provName"), (el) => el.textContent),
    ).toEqual(["provA", "prototype", "provCustom"]);
    expect(callsOf(server, "/stats").map((c) => c.url.searchParams.get("provider"))).toEqual([
      "provA",
    ]);
  });

  it("挂载渲染头/tab/六窗格并按 ADAPTERS→STATS(仅启用) 拉数，pill 显示启用状态", async () => {
    const server = installServer();
    const view = renderPage();
    await settlePage();

    expect(view.getByText("settingsKicker")).toBeTruthy();
    expect(view.getByText("settingsTitle").tagName).toBe("H2");
    const tabs = view.getByRole("group", { name: "settingsNavLabel" });
    const buttons = Array.from(tabs.querySelectorAll("button"));
    expect(buttons.map((button) => button.textContent)).toEqual([
      "pageTabUsage",
      "pageTabTrend",
      "pageTabReport",
      "pageTabHistory",
      "pageTabProviders",
      "pageTabFloat",
    ]);
    expect(buttons.map((button) => button.getAttribute("aria-pressed"))).toEqual([
      "true",
      "false",
      "false",
      "false",
      "false",
      "false",
    ]);

    expect(view.getByText("settingsProvidersOk[n=1]")).toBeTruthy();
    expect(view.getByText(/^a-fresh · statusFresh · updatedAt\[t=.+\]$/)).toBeTruthy();
    expect(view.getByText("provListHint[n=1]")).toBeTruthy();
    expect(view.getByText("customProvTitle")).toBeTruthy();
    expect(view.getByText("provCustom")).toBeTruthy();

    expect(paneOf(view, "usageTitle").hasAttribute("hidden")).toBe(false);
    expect(paneOf(view, "trendTitle").hasAttribute("hidden")).toBe(true);
    expect(paneOf(view, "reportTitle").hasAttribute("hidden")).toBe(true);
    expect(paneOf(view, "reportSectionHistory").hasAttribute("hidden")).toBe(true);
    expect(paneOf(view, "provTitle").hasAttribute("hidden")).toBe(true);
    expect(paneOf(view, "uiTitle").hasAttribute("hidden")).toBe(true);

    const adaptersCalls = callsOf(server, "/adapters.json");
    expect(adaptersCalls).toHaveLength(1);
    const adaptersCall = adaptersCalls[0]!;
    expect(adaptersCall.method).toBe("GET");
    expect(adaptersCall.init?.headers).toEqual({ Accept: "application/json" });
    expect(adaptersCall.init?.cache).toBe("no-store");
    const statsCalls = callsOf(server, "/stats");
    expect(statsCalls).toHaveLength(1);
    const statsCall = statsCalls[0]!;
    expect(`${statsCall.url.pathname}${statsCall.url.search}`).toBe(`${BASE}/stats?provider=provA`);
    expect(statsCall.method).toBe("GET");
    expect(statsCall.init?.headers).toEqual({ Accept: "application/json" });
    expect(statsCall.init?.cache).toBe("no-store");
  });

  it("启用数为零时头 pill 显示未配置，不向 STATS 发请求", async () => {
    const server = installServer({
      adapters: async () => ({ body: DISABLED_ADAPTERS }),
    });
    const view = renderPage();
    await settlePage();

    expect(view.getAllByText("noProviders")).toHaveLength(2);
    expect(view.getByText("provListHint[n=1]")).toBeTruthy();
    expect(callsOf(server, "/adapters.json")).toHaveLength(1);
    expect(callsOf(server, "/stats")).toHaveLength(0);
  });

  it("ADAPTERS 请求失败静默：头 pill 未配置、列表空态提示，不向 STATS 发请求", async () => {
    const server = installServer({
      adapters: async () => ({ status: 500, body: { ok: false } }),
    });
    const view = renderPage();
    await settlePage();

    expect(callsOf(server, "/adapters.json")).toHaveLength(1);
    expect(callsOf(server, "/stats")).toHaveLength(0);
    expect(view.getAllByText("noProviders")).toHaveLength(2);
    expect(view.getByText("noProvHint")).toBeTruthy();
  });

  it("STATS 请求失败静默：列表仍加载，头 pill 记为陈旧，状态行回落未配置", async () => {
    const server = installServer({
      stats: async () => ({ status: 503, body: { ok: false } }),
    });
    const view = renderPage();
    await settlePage();

    expect(callsOf(server, "/stats")).toHaveLength(1);
    expect(view.getByText("settingsProvidersStale[n=1]")).toBeTruthy();
    expect(view.getByText("statusUnconfigured")).toBeTruthy();
    expect(view.getByText("provListHint[n=1]")).toBeTruthy();
  });

  it("多启用 provider：任一非 fresh（含 cached）头 pill 记陈旧并计数启用数，统计按启用顺序请求", async () => {
    const bothAdapters = {
      ...DEFAULT_ADAPTERS,
      enabled: { provA: "a-fresh", provCustom: "a-custom" },
      modelProviders: ["provA", "provCustom"],
    };
    const server = installServer({
      adapters: async () => ({ body: bothAdapters }),
      stats: async ({ url }) => {
        const provider = url.searchParams.get("provider");
        if (provider === "provCustom") {
          return {
            body: {
              provider: "provCustom",
              adapterName: "a-custom",
              status: "cached",
              ok: true,
              configured: true,
            },
          };
        }
        return {
          body: {
            provider: "provA",
            adapterName: "a-fresh",
            status: "fresh",
            ok: true,
            configured: true,
            fetchedAt: 1_700_000_000_000,
          },
        };
      },
    });
    const view = renderPage();
    await settlePage();

    expect(view.getByText("settingsProvidersStale[n=2]")).toBeTruthy();
    expect(view.getByText("provListHint[n=2]")).toBeTruthy();
    expect(view.getByText("a-custom · statusCached")).toBeTruthy();
    expect(view.getByText(/^a-fresh · statusFresh · updatedAt\[t=.+\]$/)).toBeTruthy();
    expect(callsOf(server, "/stats").map((call) => call.url.search)).toEqual([
      "?provider=provA",
      "?provider=provCustom",
    ]);
  });
});

describe("SettingsPage：tab 切换与历史页重拉", () => {
  it("tab 切换只改 aria-pressed 与窗格 hidden；keep-mounted 保留展开态与节点实例", async () => {
    installServer();
    const view = renderPage();
    await settlePage();

    const usagePane = paneOf(view, "usageTitle");
    const trendPane = paneOf(view, "trendTitle");
    const providersPane = paneOf(view, "provTitle");

    fireEvent.click(tabButton(view, "pageTabTrend"));
    expect(tabButton(view, "pageTabTrend").getAttribute("aria-pressed")).toBe("true");
    expect(tabButton(view, "pageTabUsage").getAttribute("aria-pressed")).toBe("false");
    expect(usagePane.hasAttribute("hidden")).toBe(true);
    expect(trendPane.hasAttribute("hidden")).toBe(false);

    fireEvent.click(tabButton(view, "pageTabProviders"));
    expect(trendPane.hasAttribute("hidden")).toBe(true);
    expect(providersPane.hasAttribute("hidden")).toBe(false);
    const head = within(providersPane).getByRole("button", {
      name: /provA/,
    }) as HTMLButtonElement;
    fireEvent.click(head);
    expect(head.getAttribute("aria-expanded")).toBe("true");
    const row = within(providersPane).getByText("A Fresh");

    fireEvent.click(tabButton(view, "pageTabFloat"));
    expect(providersPane.hasAttribute("hidden")).toBe(true);
    expect(providersPane.contains(row)).toBe(true);
    expect(head.getAttribute("aria-expanded")).toBe("true");

    fireEvent.click(tabButton(view, "pageTabProviders"));
    expect(providersPane.hasAttribute("hidden")).toBe(false);
    expect(within(providersPane).getByText("A Fresh")).toBe(row);
  });

  it("初始与切换后均对激活 tab 调 scrollIntoView({block:nearest,inline:nearest})", async () => {
    installServer();
    const view = renderPage();
    await settlePage();

    expect(scrollCalls).toHaveLength(1);
    expect(scrollCalls[0]?.el).toBe(tabButton(view, "pageTabUsage"));
    expect(scrollCalls[0]?.arg).toEqual({ block: "nearest", inline: "nearest" });

    fireEvent.click(tabButton(view, "pageTabTrend"));
    await settleMicrotasks();
    expect(scrollCalls).toHaveLength(2);
    expect(scrollCalls[1]?.el).toBe(tabButton(view, "pageTabTrend"));
    expect(scrollCalls[1]?.el.getAttribute("aria-pressed")).toBe("true");
    expect(scrollCalls[1]?.arg).toEqual({ block: "nearest", inline: "nearest" });
  });

  it("切到历史 tab 触发列表重拉（active 边缘），离开不重复拉取", async () => {
    const server = installServer();
    const view = renderPage();
    await settlePage();

    expect(callsOf(server, "/reports")).toHaveLength(1);
    expect(callsOf(server, "/reports")[0]?.init?.headers).toEqual({ Accept: "application/json" });
    expect(callsOf(server, "/reports")[0]?.init?.cache).toBe("no-store");

    fireEvent.click(tabButton(view, "pageTabHistory"));
    await settlePage();
    expect(callsOf(server, "/reports")).toHaveLength(2);

    fireEvent.click(tabButton(view, "pageTabUsage"));
    await settlePage();
    expect(callsOf(server, "/reports")).toHaveLength(2);

    fireEvent.click(tabButton(view, "pageTabHistory"));
    await settlePage();
    expect(callsOf(server, "/reports")).toHaveLength(3);
  });
});

describe("SettingsPage：适配器开关与 reload", () => {
  it("勾选启用：POST SELECT(provider, adapterName) 期间 busy 禁用面板动作，reload 后勾选/徽标更新", async () => {
    let releaseSelect: (reply: ServerReply) => void = () => {};
    const selectGate = new Promise<ServerReply>((resolve) => {
      releaseSelect = resolve;
    });
    const server = installServer({
      adapters: async () => ({ body: DISABLED_ADAPTERS }),
      select: () => selectGate,
    });
    const view = renderPage();
    await settlePage();
    fireEvent.click(tabButton(view, "pageTabProviders"));
    const pane = paneOf(view, "provTitle");
    fireEvent.click(within(pane).getByRole("button", { name: /provA/ }));
    const checkbox = within(pane).getByRole("checkbox") as HTMLInputElement;
    expect(checkbox.checked).toBe(false);
    expect(within(pane).getAllByText("badgeOff")).toHaveLength(2);

    fireEvent.click(checkbox);
    const selectCalls = callsOf(server, "/adapters/select", "POST");
    expect(selectCalls).toHaveLength(1);
    expect(JSON.parse(selectCalls[0]?.body ?? "null")).toEqual({
      provider: "provA",
      adapterName: "a-fresh",
    });
    expect(selectCalls[0]?.init?.headers).toEqual({ "Content-Type": "application/json" });
    expect(checkbox.disabled).toBe(true);
    expect(
      (within(pane).getByRole("button", { name: "addAdapter" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      (within(pane).getByRole("button", { name: "copyGuide" }) as HTMLButtonElement).disabled,
    ).toBe(true);

    server.adapters = async () => ({ body: DEFAULT_ADAPTERS });
    await act(async () => {
      releaseSelect({ body: { ok: true } });
    });
    await settlePage();

    expect(checkbox.checked).toBe(true);
    expect(checkbox.disabled).toBe(false);
    expect(within(pane).getByText("badgeEnabled[name=a-fresh]")).toBeTruthy();
    expect(view.getByText("settingsProvidersOk[n=1]")).toBeTruthy();
    expect(callsOf(server, "/stats")).toHaveLength(1);
  });

  it("取消勾选：POST SELECT(provider, adapterName=null)，reload 后回到未启用且 pill 未配置", async () => {
    const server = installServer();
    const view = renderPage();
    await settlePage();
    fireEvent.click(tabButton(view, "pageTabProviders"));
    const pane = paneOf(view, "provTitle");
    fireEvent.click(within(pane).getByRole("button", { name: /provA/ }));
    const checkbox = within(pane).getByRole("checkbox") as HTMLInputElement;
    expect(checkbox.checked).toBe(true);

    server.adapters = async () => ({ body: DISABLED_ADAPTERS });
    fireEvent.click(checkbox);
    await settlePage();

    const selectCalls = callsOf(server, "/adapters/select", "POST");
    expect(selectCalls).toHaveLength(1);
    expect(JSON.parse(selectCalls[0]?.body ?? "null")).toEqual({
      provider: "provA",
      adapterName: null,
    });
    expect(callsOf(server, "/adapters.json")).toHaveLength(2);
    expect(callsOf(server, "/stats")).toHaveLength(1);
    expect(checkbox.checked).toBe(false);
    expect(within(pane).getAllByText("badgeOff")).toHaveLength(2);
    expect(view.getAllByText("noProviders")).toHaveLength(2);
  });

  it("SELECT 请求拒绝静默复位 busy 并继续 reload，原启用态保持不变", async () => {
    const server = installServer({
      select: () => Promise.reject(new Error("select down")),
    });
    const view = renderPage();
    await settlePage();
    fireEvent.click(tabButton(view, "pageTabProviders"));
    const pane = paneOf(view, "provTitle");
    fireEvent.click(within(pane).getByRole("button", { name: /provA/ }));
    const checkbox = within(pane).getByRole("checkbox") as HTMLInputElement;

    fireEvent.click(checkbox);
    await settlePage();

    expect(callsOf(server, "/adapters/select", "POST")).toHaveLength(1);
    expect(callsOf(server, "/adapters.json")).toHaveLength(2);
    expect(callsOf(server, "/stats")).toHaveLength(2);
    expect(checkbox.checked).toBe(true);
    expect(checkbox.disabled).toBe(false);
    expect(within(pane).getByText("badgeEnabled[name=a-fresh]")).toBeTruthy();
    expect(view.getByText("settingsProvidersOk[n=1]")).toBeTruthy();
  });

  it("reload 时 ADAPTERS 失败静默：旧 meta/列表保留（展开态与启用徽标原样）且不重拉 STATS", async () => {
    const server = installServer();
    const view = renderPage();
    await settlePage();
    fireEvent.click(tabButton(view, "pageTabProviders"));
    const pane = paneOf(view, "provTitle");
    fireEvent.click(within(pane).getByRole("button", { name: /provA/ }));
    const checkbox = within(pane).getByRole("checkbox") as HTMLInputElement;
    expect(within(pane).getByText("A Fresh")).toBeTruthy();

    server.adapters = async () => ({ status: 500, body: { ok: false } });
    server.stats = async () => ({ status: 500, body: { ok: false } });
    fireEvent.click(checkbox);
    await settlePage();

    expect(callsOf(server, "/adapters/select", "POST")).toHaveLength(1);
    expect(callsOf(server, "/adapters.json")).toHaveLength(2);
    expect(callsOf(server, "/stats")).toHaveLength(1);
    expect(within(pane).getByText("A Fresh")).toBeTruthy();
    expect(within(pane).getByText("badgeEnabled[name=a-fresh]")).toBeTruthy();
    expect(checkbox.checked).toBe(true);
  });

  it("reload 时 STATS 失败静默：列表仍更新，pill 记陈旧且状态行回落未配置", async () => {
    const server = installServer();
    const view = renderPage();
    await settlePage();
    fireEvent.click(tabButton(view, "pageTabProviders"));
    const pane = paneOf(view, "provTitle");
    fireEvent.click(within(pane).getByRole("button", { name: /provA/ }));
    const checkbox = within(pane).getByRole("checkbox") as HTMLInputElement;

    server.stats = async () => ({ status: 500, body: { ok: false } });
    fireEvent.click(checkbox);
    await settlePage();

    expect(callsOf(server, "/adapters.json")).toHaveLength(2);
    expect(callsOf(server, "/stats")).toHaveLength(2);
    expect(view.getByText("settingsProvidersStale[n=1]")).toBeTruthy();
    expect(view.getByText("statusUnconfigured")).toBeTruthy();
    expect(view.queryByText("noProviders")).toBeNull();
    expect(within(pane).getByText("badgeEnabled[name=a-fresh]")).toBeTruthy();
  });
});

describe("SettingsPage：添加适配器的 INSPECT 路由", () => {
  const rows: Array<{ label: string; handler: ServerHandler; expected: string }> = [
    {
      label: "detail 优先于 error",
      handler: async () => ({
        status: 400,
        body: { detail: "detail msg", error: "error msg" },
      }),
      expected: "detail msg",
    },
    {
      label: "缺 detail 回落 error",
      handler: async () => ({ status: 400, body: { error: "error msg" } }),
      expected: "error msg",
    },
    {
      label: "缺 detail/error 回落 HTTP 状态",
      handler: async () => ({ status: 500, body: {} }),
      expected: "HTTP 500",
    },
    {
      label: "非 2xx 且响应体非 JSON 回落 HTTP 状态",
      handler: async () => ({ status: 500, body: {}, jsonReject: true }),
      expected: "HTTP 500",
    },
    {
      label: "网络拒绝 Error 回显 message",
      handler: () => Promise.reject(new Error("offline-inspect")),
      expected: "offline-inspect",
    },
    {
      label: "网络拒绝非 Error 回显 String 化原因",
      handler: () => Promise.reject("raw-inspect"),
      expected: "raw-inspect",
    },
  ];

  it.each(rows)("INSPECT $label", async ({ handler, expected }) => {
    const server = installServer({ inspect: handler });
    const { pane } = await openAddFormOnPage();
    fireEvent.click(within(pane).getByRole("button", { name: "detectFile" }));
    await settleMicrotasks();

    const inspectCalls = callsOf(server, "/adapters/inspect", "POST");
    expect(inspectCalls).toHaveLength(1);
    expect(inspectCalls[0]?.init?.headers).toEqual({ "Content-Type": "application/json" });
    expect(JSON.parse(inspectCalls[0]?.body ?? "null")).toEqual({ file: "/tmp/page.mjs" });
    expect(within(pane).getByText(expected)).toBeTruthy();
    expect(within(pane).queryByText("inspectKName")).toBeNull();
    expect(
      (within(pane).getByRole("button", { name: "confirmAdd" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });
});

describe("SettingsPage：添加适配器的 ADD 路由", () => {
  it("检测通过后确认添加：POST ADD(file)，成功后 reload 并收起表单、候选列表更新", async () => {
    const nextAdapters = {
      host: [
        ...DEFAULT_ADAPTERS.host,
        {
          name: "a-new",
          label: "A New",
          providers: ["provA"],
          source: "user-file",
          file: "/p/a-new.mjs",
        },
      ],
      enabled: { provA: "a-fresh" },
      modelProviders: ["provA"],
      errors: [],
    };
    let addBody: unknown;
    const server = installServer({
      inspect: async () => ({
        body: {
          ok: true,
          adapter: { name: "a-new", label: "A New", providers: ["provA"], version: 2 },
        },
      }),
      add: async ({ body }) => {
        addBody = body === null ? null : (JSON.parse(body) as unknown);
        server.adapters = async () => ({ body: nextAdapters });
        return { body: { ok: true } };
      },
    });
    const { pane } = await openAddFormOnPage();
    fireEvent.click(within(pane).getByRole("button", { name: "detectFile" }));
    await settleMicrotasks();
    expect(within(pane).getByText("inspectKName")).toBeTruthy();
    expect(within(pane).getByText("A New")).toBeTruthy();

    fireEvent.click(within(pane).getByRole("button", { name: "confirmAdd" }));
    await settlePage();

    const addCalls = callsOf(server, "/adapters/add", "POST");
    expect(addCalls).toHaveLength(1);
    expect(addCalls[0]?.init?.headers).toEqual({ "Content-Type": "application/json" });
    expect(addBody).toEqual({ file: "/tmp/page.mjs" });
    expect(callsOf(server, "/adapters.json")).toHaveLength(2);
    expect(callsOf(server, "/stats")).toHaveLength(2);
    expect(within(pane).queryByText("filePath")).toBeNull();
    expect(within(pane).queryByText("inspectKName")).toBeNull();
    expect(within(pane).getByText("A New")).toBeTruthy();
    expect(within(pane).getByText("a-new · adapterCustom · /p/a-new.mjs")).toBeTruthy();
  });

  it("添加失败各档静默回显在表单内、不 reload，可继续重试", async () => {
    let currentAdd: ServerHandler = async () => ({
      status: 400,
      body: { detail: "add detail", error: "add error" },
    });
    const server = installServer({
      inspect: async () => ({
        body: {
          ok: true,
          adapter: { name: "a-new", label: "A New", providers: ["provA"], version: 2 },
        },
      }),
      add: (ctx) => currentAdd(ctx),
    });
    const { pane } = await openAddFormOnPage();
    fireEvent.click(within(pane).getByRole("button", { name: "detectFile" }));
    await settleMicrotasks();

    const cases: Array<{ label: string; handler: ServerHandler; expected: string }> = [
      {
        label: "detail 优先于 error",
        handler: async () => ({ status: 400, body: { detail: "add detail", error: "add error" } }),
        expected: "add detail",
      },
      {
        label: "缺 detail 回落 error",
        handler: async () => ({ status: 400, body: { error: "add error" } }),
        expected: "add error",
      },
      {
        label: "缺 detail/error 回落 HTTP 状态",
        handler: async () => ({ status: 500, body: {} }),
        expected: "HTTP 500",
      },
      {
        label: "非 2xx 且响应体非 JSON 回落 HTTP 状态",
        handler: async () => ({ status: 500, body: {}, jsonReject: true }),
        expected: "HTTP 500",
      },
      {
        label: "网络拒绝 Error 回显 message",
        handler: () => Promise.reject(new Error("offline-add")),
        expected: "offline-add",
      },
      {
        label: "网络拒绝非 Error 回显 String 化原因",
        handler: () => Promise.reject("raw-add"),
        expected: "raw-add",
      },
    ];

    let expectedCalls = 0;
    for (const testCase of cases) {
      currentAdd = testCase.handler;
      expectedCalls += 1;
      fireEvent.click(within(pane).getByRole("button", { name: "confirmAdd" }));
      await settleMicrotasks();
      const addCalls = callsOf(server, "/adapters/add", "POST");
      expect(addCalls).toHaveLength(expectedCalls);
      expect(JSON.parse(addCalls.at(-1)?.body ?? "null")).toEqual({ file: "/tmp/page.mjs" });
      expect(within(pane).getByText(testCase.expected)).toBeTruthy();
      expect(within(pane).getByText("filePath")).toBeTruthy();
      expect(within(pane).getByText("inspectKName")).toBeTruthy();
      expect(
        (within(pane).getByRole("button", { name: "confirmAdd" }) as HTMLButtonElement).disabled,
      ).toBe(false);
    }
    expect(callsOf(server, "/adapters.json")).toHaveLength(1);
    expect(callsOf(server, "/stats")).toHaveLength(1);
  });
});

describe("SettingsPage：报告生成回调跳历史并展开目标行", () => {
  it("生成成功 → 切历史 tab → pendingExpand 定位行并加载详情展开", async () => {
    const server = installServer({
      reports: async () => ({ body: { ok: true, reports: [GENERATED_ROW] } }),
      reportDetail: async () => ({
        body: { ok: true, html: "<p>generated report detail</p>", meta: GENERATED_ROW },
      }),
      generate: async () => ({ status: 202, body: { ok: true, taskId: "task-1" } }),
      generateStatus: async () => ({
        body: { ok: true, status: "done", meta: GENERATED_ROW, reused: false },
      }),
    });
    const view = renderPage();
    await settlePage();

    fireEvent.click(tabButton(view, "pageTabReport"));
    const reportPane = paneOf(view, "reportTitle");
    expect(reportPane.hasAttribute("hidden")).toBe(false);
    fireEvent.click(within(reportPane).getByRole("button", { name: /reportSectionGenerate/ }));
    expect(within(reportPane).getByRole("button", { name: "reportGenerate" })).toBeTruthy();

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    fireEvent.click(within(reportPane).getByRole("button", { name: "reportGenerate" }));
    await settleMicrotasks(20);

    const generateCalls = callsOf(server, "/reports/generate", "POST");
    expect(generateCalls).toHaveLength(1);
    expect(JSON.parse(generateCalls[0]?.body ?? "null")).toEqual({
      period: "daily",
      force: false,
    });
    expect(within(reportPane).getByRole("button", { name: "reportGenerating" })).toBeTruthy();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    await settlePage();

    const statusCalls = callsOf(server, "/reports/generate/status");
    expect(statusCalls).toHaveLength(1);
    expect(statusCalls[0]?.url.searchParams.get("taskId")).toBe("task-1");
    expect(tabButton(view, "pageTabHistory").getAttribute("aria-pressed")).toBe("true");
    expect(tabButton(view, "pageTabReport").getAttribute("aria-pressed")).toBe("false");
    expect(paneOf(view, "reportSectionHistory").hasAttribute("hidden")).toBe(false);
    expect(reportPane.hasAttribute("hidden")).toBe(true);

    const detailCalls = callsOf(server, "/reports/detail");
    expect(detailCalls).toHaveLength(1);
    expect(detailCalls[0]?.url.searchParams.get("period")).toBe("daily");
    expect(detailCalls[0]?.url.searchParams.get("key")).toBe("2026-03-12");
    const historyPane = paneOf(view, "reportSectionHistory");
    expect(within(historyPane).getByText("generated report detail").tagName).toBe("P");
    const rowButton = within(historyPane).getByText("2026-03-12").closest("button");
    expect(rowButton?.getAttribute("aria-expanded")).toBe("true");
  });
});
