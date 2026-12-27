// @vitest-environment happy-dom
/**
 * dsh-provider-usage — 客户端入口装配面（src/client/index.tsx）行为判据（#1248 零覆盖补齐）。
 *
 * 守的事实：apply() 把宿主 ctx（sessions/remote/locale/slots/effect）装配成
 * 胶囊 + 面板 + 设置页 section + 会话/语言订阅的可观察行为；生命周期、轮询、
 * 可见性刷新、provider 交换、面板内容分支与异常隔离均由 happy-dom 真实 DOM /
 * 事件 / 手写窄假件驱动，不做源码字符串扫描。
 *
 * 时间纪律：普通用例只用微任务排空 Promise 链；轮询/定时回退/布局 rAF 用例显式
 * 伪造所需 API（toFake 列出 setTimeout/clearTimeout/setInterval/clearInterval/Date/
 * requestAnimationFrame/cancelAnimationFrame），绝不真实 sleep。
 * 离线纪律：fetch 为手写窄假函数（只按 URL 路由返回 fixture 或抛错），locale/sessions/
 * remote/slots/navigator.clipboard 均为手写窄假件；不触网、不落盘、不读真实凭据。
 * 模块态说明：src/client/index.tsx 的 currentProvider/uiConfig 等模块级状态在 dispose
 * 时不全部复位（生产热卸载语义），故断言只依赖本次挂载后的可观察收敛值；每个用例
 * 都在 afterEach 通过应用自身 effect disposer 拆除挂载与定时器。
 * 类型断言说明：仅在测试替身与 DOM 测量的边界使用 `as unknown as` 收窄，不引入
 * `as any`/`as never`、`vi.mock`/`vi.fn`/`vi.spyOn`。
 */
import * as React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bindLocale } from "../../../../shared/client/i18n.js";
import type {
  HistoryResponseV2,
  StatsResponseV2,
  UiPlacementConfig,
} from "../../src/client/core.ts";

(globalThis as Record<string, unknown>).__DSH_ROUTES__ = undefined;
const { apply, inject } = await import("../../src/client/index.tsx");

type ClientCtx = Parameters<typeof apply>[0];
type SessionsService = NonNullable<ClientCtx["sessions"]>;
type RemoteService = NonNullable<ClientCtx["remote"]>;
type LocaleService = NonNullable<ClientCtx["locale"]>;
type SlotsService = ClientCtx["slots"];

const STYLE_ID = "dsh-provider-usage-style";
const DEFAULT_UI: UiPlacementConfig = {
  placement: "top-right",
  offsetX: 0,
  offsetY: 48,
  panelOffsetY: 10,
  zIndexBase: 40,
};

const realFetch = globalThis.fetch;

/* ------------------------------------------------------------------ 假件 */

interface FixtureResponse {
  body: unknown;
  status?: number;
}

interface DeferredFixture {
  promise: Promise<FixtureResponse>;
  resolve: (value: FixtureResponse) => void;
}

function deferredFixture(): DeferredFixture {
  let resolve: (value: FixtureResponse) => void = () => {};
  const promise = new Promise<FixtureResponse>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

type FixtureHandler = (url: URL) => FixtureResponse | Promise<FixtureResponse>;

interface RouteStubs {
  stats: FixtureHandler;
  history: FixtureHandler;
  uiConfig: FixtureHandler;
}

interface FetchCall {
  raw: string;
  url: URL;
  method: string;
}

interface RouteHarness {
  calls: FetchCall[];
  stubs: RouteStubs;
}

function makeStats(overrides: Partial<StatsResponseV2> = {}): StatsResponseV2 {
  return {
    plugin: "dsh-provider-usage",
    version: 2,
    provider: "vendor-a",
    adapterName: "adapter-vendor-a",
    status: "fresh",
    capsuleHtml: "<b>usage</b>",
    ok: true,
    configured: true,
    error: null,
    fetchedAt: Date.now(),
    adapterVersion: 1,
    ...overrides,
  };
}

function makeHistory(overrides: Partial<HistoryResponseV2> = {}): HistoryResponseV2 {
  return {
    ok: true,
    plugin: "dsh-provider-usage",
    version: 2,
    provider: "vendor-a",
    adapterName: "adapter-vendor-a",
    panelHtml: '<p class="host-panel">panel</p>',
    error: null,
    range: { start: 0, end: 1 },
    ...overrides,
  };
}

function installRoutes(overrides: Partial<RouteStubs> = {}): RouteHarness {
  const calls: FetchCall[] = [];
  const stubs: RouteStubs = {
    stats: (url) => {
      const provider = url.searchParams.get("provider") ?? "";
      return {
        body: makeStats({ provider, adapterName: "adapter-" + provider }),
      };
    },
    history: (url) => {
      const provider = url.searchParams.get("provider") ?? "";
      return { body: makeHistory({ provider }) };
    },
    uiConfig: () => ({ body: { ui: { ...DEFAULT_UI } } }),
    ...overrides,
  };
  const routeTable: Array<{ suffix: string; key: keyof RouteStubs }> = [
    { suffix: "/stats", key: "stats" },
    { suffix: "/history", key: "history" },
    { suffix: "/ui-config", key: "uiConfig" },
  ];
  const fake = async (input: unknown, init?: RequestInit): Promise<Response> => {
    const raw = String(input);
    const url = new URL(raw, "http://localhost");
    const method = init?.method ?? "GET";
    calls.push({ raw, url, method });
    const entry = routeTable.find(
      (route) => method === "GET" && url.pathname.endsWith(route.suffix),
    );
    if (entry === undefined) throw new Error(`unexpected request: ${method} ${raw}`);
    const result = await stubs[entry.key](url);
    const status = result.status ?? 200;
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async (): Promise<unknown> => result.body,
    } as unknown as Response;
  };
  globalThis.fetch = fake as unknown as typeof fetch;
  return { calls, stubs };
}

function statsCalls(routes: RouteHarness): FetchCall[] {
  return routes.calls.filter((call) => call.url.pathname.endsWith("/stats"));
}

function historyCalls(routes: RouteHarness): FetchCall[] {
  return routes.calls.filter((call) => call.url.pathname.endsWith("/history"));
}

function uiConfigCalls(routes: RouteHarness): FetchCall[] {
  return routes.calls.filter((call) => call.url.pathname.endsWith("/ui-config"));
}

interface LocaleHarness {
  service: LocaleService;
  registerCalls: Array<{ ns: string; dict: unknown }>;
  bindNamespaces: string[];
  subscriberCount: () => number;
  setLanguage: (language: "zh" | "en") => void;
  emit: () => void;
}

function makeLocale(
  options: {
    language?: "zh" | "en";
    registerThrows?: boolean;
    subscribe?: boolean;
  } = {},
): LocaleHarness {
  let language: "zh" | "en" = options.language ?? "zh";
  const registerCalls: Array<{ ns: string; dict: unknown }> = [];
  const bindNamespaces: string[] = [];
  const subscribers = new Set<() => void>();
  const translate = (key: string, params?: Record<string, unknown>): string => {
    const base = language === "en" ? `EN:${key}` : key;
    if (params === undefined) return base;
    const details = Object.entries(params)
      .map(([name, value]) => `${name}=${String(value)}`)
      .join(",");
    return `${base}:${details}`;
  };
  const service: {
    register: (ns: string, dict: unknown) => void;
    bind: (ns: string) => (key: string, params?: Record<string, unknown>) => string;
    getSnapshot: () => { language: "zh" | "en" };
    subscribe?: (callback: () => void) => () => void;
  } = {
    register(ns, dict) {
      registerCalls.push({ ns, dict });
      if (options.registerThrows === true) throw new Error("already registered");
    },
    bind(ns) {
      bindNamespaces.push(ns);
      return translate;
    },
    getSnapshot: () => ({ language }),
  };
  if (options.subscribe !== false) {
    service.subscribe = (callback) => {
      subscribers.add(callback);
      return () => {
        subscribers.delete(callback);
      };
    };
  }
  return {
    service: service as unknown as LocaleService,
    registerCalls,
    bindNamespaces,
    subscriberCount: () => subscribers.size,
    setLanguage(next) {
      language = next;
    },
    emit() {
      for (const callback of [...subscribers]) callback();
    },
  };
}

interface SessionRowSpec {
  mainView?: number;
  provider?: string;
  lastUsedProvider?: string;
  parentId?: string;
}

function sessionRow(spec: SessionRowSpec = {}): Record<string, unknown> {
  const row: Record<string, unknown> = {
    retainedBy: { mainView: spec.mainView ?? 0 },
  };
  if (spec.parentId !== undefined) row.parentId = spec.parentId;
  if (spec.provider !== undefined || spec.lastUsedProvider !== undefined) {
    const modelSelection: Record<string, unknown> = {};
    if (spec.provider !== undefined) modelSelection.next = { provider: spec.provider };
    if (spec.lastUsedProvider !== undefined) {
      modelSelection.lastUsed = { provider: spec.lastUsedProvider };
    }
    row.projectionValues = { modelSelection };
  }
  return row;
}

interface SessionsHarness {
  service: SessionsService;
  setRows: (rows: Record<string, Record<string, unknown>>) => void;
  emit: () => void;
  subscriberCount: () => number;
}

function makeSessions(
  initial: Record<string, Record<string, unknown>> = {},
  options: { subscribe?: boolean } = {},
): SessionsHarness {
  let byId = initial;
  const subscribers = new Set<() => void>();
  const list: {
    getSnapshot: () => unknown;
    subscribe?: (callback: () => void) => () => void;
  } = {
    getSnapshot: () => ({ byId }),
  };
  if (options.subscribe !== false) {
    list.subscribe = (callback) => {
      subscribers.add(callback);
      return () => {
        subscribers.delete(callback);
      };
    };
  }
  return {
    service: { list } as unknown as SessionsService,
    setRows(rows) {
      byId = rows;
    },
    emit() {
      for (const callback of [...subscribers]) callback();
    },
    subscriberCount: () => subscribers.size,
  };
}

type CatalogResult =
  { ok: true; value?: { default?: { provider?: string } } } | { ok: false; error?: unknown };

interface RemoteHarness {
  service: RemoteService;
  calls: () => number;
}

function makeRemote(
  handler: () => CatalogResult | Promise<CatalogResult> = () => ({ ok: false }),
): RemoteHarness {
  let calls = 0;
  const service = {
    models: {
      catalog: async (): Promise<CatalogResult> => {
        calls += 1;
        return handler();
      },
    },
  };
  return { service: service as unknown as RemoteService, calls: () => calls };
}

type SlotsInjectMode = "ok" | "throws" | "non-function" | "undefined" | "missing";

interface SlotsHarness {
  service: SlotsService;
  injectedNames: string[];
  registered: Array<{ item: Record<string, unknown>; render: () => unknown }>;
  disposeCalls: () => number;
}

function makeSlots(options: { inject?: SlotsInjectMode } = {}): SlotsHarness {
  const injectedNames: string[] = [];
  const registered: Array<{ item: Record<string, unknown>; render: () => unknown }> = [];
  let disposeCalls = 0;
  const service: Record<string, unknown> = {
    inject(name: string, setup: () => unknown): unknown {
      injectedNames.push(name);
      if (options.inject === "throws") throw new Error("settings inject failed");
      setup();
      if (options.inject === "non-function") return "not-a-disposer";
      if (options.inject === "undefined") return undefined;
      return () => {
        disposeCalls += 1;
      };
    },
    register(item: Record<string, unknown>, render: () => unknown): unknown {
      registered.push({ item, render });
      return undefined;
    },
  };
  if (options.inject === "missing") delete service.inject;
  return {
    service: service as unknown as SlotsService,
    injectedNames,
    registered,
    disposeCalls: () => disposeCalls,
  };
}

interface MountOptions {
  sessions?: SessionsHarness | null;
  remote?: RemoteHarness | null;
  locale?: LocaleHarness | null;
  slots?: SlotsHarness;
  routes?: RouteHarness;
}

interface Mounted {
  effects: Array<{ label: string | undefined; disposer: () => void }>;
  sessions: SessionsHarness | null;
  remote: RemoteHarness | null;
  locale: LocaleHarness | null;
  slots: SlotsHarness;
  routes: RouteHarness;
  dispose: () => void;
}

const activeMounts: Mounted[] = [];

function mountApp(options: MountOptions = {}): Mounted {
  const sessions =
    options.sessions === undefined
      ? makeSessions({ s1: sessionRow({ mainView: 1, provider: "vendor-a" }) })
      : options.sessions;
  const remote = options.remote === undefined ? makeRemote() : options.remote;
  const locale = options.locale === undefined ? makeLocale() : options.locale;
  const slots = options.slots ?? makeSlots();
  const routes = options.routes ?? installRoutes();
  const effects: Array<{ label: string | undefined; disposer: () => void }> = [];
  const ctx: ClientCtx = {
    sessions: sessions?.service,
    remote: remote?.service,
    locale: locale?.service,
    slots: slots.service,
    effect(fn: () => () => void, label?: string) {
      effects.push({ label, disposer: fn() });
    },
  };
  apply(ctx);
  let disposed = false;
  const mounted: Mounted = {
    effects,
    sessions,
    remote,
    locale,
    slots,
    routes,
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const effect of effects) effect.disposer();
    },
  };
  activeMounts.push(mounted);
  return mounted;
}

/* ------------------------------------------------------------------ DOM / 时间 / 全局辅助 */

function makeRect(left: number, top: number, right: number, bottom: number): DOMRect {
  return {
    left,
    top,
    right,
    bottom,
    width: right - left,
    height: bottom - top,
    x: left,
    y: top,
    toJSON: () => ({}),
  } as unknown as DOMRect;
}

function setRect(element: Element, rect: DOMRect): void {
  Object.defineProperty(element, "getBoundingClientRect", {
    configurable: true,
    value: () => rect,
  });
}

function installHost(
  rect: DOMRect,
  attribute = "data-conversation-scroll",
  value = "",
): HTMLElement {
  const host = document.createElement("div");
  host.setAttribute(attribute, value);
  setRect(host, rect);
  document.body.appendChild(host);
  return host;
}

function setBox(element: Element, width: number, height: number): void {
  Object.defineProperty(element, "offsetWidth", { configurable: true, value: width });
  Object.defineProperty(element, "offsetHeight", { configurable: true, value: height });
}

function requireElement(selector: string): HTMLElement {
  const element = document.querySelector<HTMLElement>(selector);
  if (element === null) throw new Error(`missing element: ${selector}`);
  return element;
}

function pillElement(): HTMLElement {
  return requireElement(".dou-float");
}

function panelElement(): HTMLElement {
  return requireElement(".dou-panel");
}

function pillLabel(pill: HTMLElement = pillElement()): HTMLElement {
  const label = pill.querySelector<HTMLElement>(".dou-label");
  if (label === null) throw new Error("missing pill label");
  return label;
}

function pillDot(pill: HTMLElement = pillElement()): HTMLElement {
  const dot = pill.querySelector<HTMLElement>(".dou-dot");
  if (dot === null) throw new Error("missing pill dot");
  return dot;
}

function clickElement(element: Element): void {
  element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
}

async function settle(rounds = 20): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

function useClock(): void {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
  });
  vi.setSystemTime(new Date("2026-01-02T03:04:05.000Z"));
}

async function advance(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  await settle();
}

/** happy-dom 的 requestAnimationFrame 走 Node setImmediate（未被假时钟接管），
 * 用下一枚 immediate 推进一帧而不是真实 sleep。 */
async function flushAnimationFrame(): Promise<void> {
  await settle();
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
  await settle();
}

let warnings: unknown[][] = [];
let originalWarn: typeof console.warn;

let clipboardDescriptor: PropertyDescriptor | undefined;
let clipboardWrites: string[] = [];
let clipboardMode: "ok" | "fail" = "ok";

function installClipboard(): void {
  clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  clipboardWrites = [];
  clipboardMode = "ok";
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: async (text: string): Promise<void> => {
        clipboardWrites.push(text);
        if (clipboardMode === "fail") throw new Error("clipboard denied");
      },
    },
  });
}

function restoreClipboard(): void {
  if (clipboardDescriptor === undefined) {
    Reflect.deleteProperty(navigator, "clipboard");
  } else {
    Object.defineProperty(navigator, "clipboard", clipboardDescriptor);
  }
  clipboardDescriptor = undefined;
}

function resetLocale(): void {
  // shared/client/i18n.ts 的 t 是模块级活绑定：每例后回落 key 本体，避免上一例 locale 泄漏。
  const reset = (key: string): string => key;
  bindLocale({ bind: () => reset }, "providerUsage");
}

beforeEach(() => {
  document.body.textContent = "";
  document.head.querySelectorAll(`#${STYLE_ID}`).forEach((node) => node.remove());
  warnings = [];
  originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args);
  };
  installClipboard();
  // 每例从 identity 译文开始；apply 是否绑定 locale 由用例自己用 EN: 前缀证伪。
  // 经动态绑定的 locale 假件调用 bindLocale 属于生产路径，此处只重置共享 t 的回退值。
  resetLocale();
});

afterEach(() => {
  for (const mount of activeMounts.splice(0)) {
    try {
      mount.dispose();
    } catch {
      /* 清理尽力而为，断言失败不掩盖原始失败 */
    }
  }
  console.warn = originalWarn;
  globalThis.fetch = realFetch;
  vi.useRealTimers();
  restoreClipboard();
  document.body.textContent = "";
  document.head.querySelectorAll(`#${STYLE_ID}`).forEach((node) => node.remove());
  resetLocale();
});

/* ------------------------------------------------------------------ 判据 */

describe("客户端入口装配面：inject 契约", () => {
  it("inject 声明 apply 消费的五个宿主服务且顺序固定", () => {
    expect(inject).toEqual(["locale", "sessions", "remote", "remote:models", "slots"]);
  });
});

describe("客户端入口装配面：样式与首帧挂载", () => {
  it("样式注入按 id 幂等：已有同 id 节点时不重建、不覆盖", async () => {
    const existing = document.createElement("style");
    existing.id = STYLE_ID;
    existing.textContent = "sentinel";
    document.head.appendChild(existing);
    const app = mountApp();
    await settle();
    const styles = document.head.querySelectorAll(`#${STYLE_ID}`);
    expect(styles).toHaveLength(1);
    expect(existing.textContent).toBe("sentinel");
    void app;
  });

  it("首帧胶囊隐藏且空文案，stats 到达后显示 capsuleHtml/状态点/title", async () => {
    const routes = installRoutes();
    mountApp({ routes });
    const pill = pillElement();
    expect(pill.hidden).toBe(true);
    expect(pillLabel(pill).textContent).toBe("");
    expect(pillDot(pill).className).toBe("dou-dot dou-dot-warn");
    expect(pill.getAttribute("aria-label")).toBe("ariaPill");

    await settle();
    expect(pill.hidden).toBe(false);
    expect(pillLabel(pill).innerHTML).toBe("<b>usage</b>");
    expect(pillDot(pill).className).toBe("dou-dot dou-dot-ok");
    expect(pill.title).toBe("adapter-vendor-a · pillFresh · pillUpdatedAt:t=justNow");
    expect(
      statsCalls(routes).every((call) => call.url.searchParams.get("provider") === "vendor-a"),
    ).toBe(true);
    expect(pill.parentElement).toBe(document.body);
  });

  it("胶囊挂到 data-conversation-scroll 宿主（优先于 data-pane=conversation）", async () => {
    const host = installHost(makeRect(100, 20, 500, 300));
    installHost(makeRect(0, 0, 10, 10), "data-pane", "conversation");
    mountApp();
    await settle();
    expect(pillElement().parentElement).toBe(host);
  });
});

describe("客户端入口装配面：provider 检测与数据拉取", () => {
  it("父会话投影沿祖先链解析并作为 stats 请求 provider", async () => {
    const sessions = makeSessions({
      child: sessionRow({ mainView: 1, parentId: "parent" }),
      parent: sessionRow({ provider: "vendor-parent" }),
    });
    const routes = installRoutes();
    mountApp({ sessions, routes });
    await settle();
    const providers = statsCalls(routes).map((call) => call.url.searchParams.get("provider"));
    expect(providers).toEqual(["vendor-parent", "vendor-parent"]);
    expect(statsCalls(routes)[0]?.raw).toBe("/api/dsh-provider-usage/stats?provider=vendor-parent");
  });

  it("投影缺失时经 remote.models.catalog 兜底 provider，且并发检测共享缓存", async () => {
    const sessions = makeSessions({ s1: sessionRow({ mainView: 1 }) });
    const remote = makeRemote(() => ({
      ok: true,
      value: { default: { provider: "catalog-p" } },
    }));
    const routes = installRoutes();
    mountApp({ sessions, remote, routes });
    await settle();
    expect(remote.calls()).toBe(1);
    expect(statsCalls(routes).map((call) => call.url.searchParams.get("provider"))).toEqual([
      "catalog-p",
      "catalog-p",
    ]);
  });

  it("有会话但全链解析失败且从未成功时：回落默认 provider 并标注未识别", async () => {
    const sessions = makeSessions({ s1: sessionRow({ mainView: 1 }) });
    const remote = makeRemote(() => ({ ok: false }));
    const routes = installRoutes();
    mountApp({ sessions, remote, routes });
    await settle();
    expect(statsCalls(routes).map((call) => call.url.searchParams.get("provider"))).toEqual([
      "opencode-go",
      "opencode-go",
    ]);
    expect(pillElement().title).toBe(
      "adapter-opencode-go · pillFresh · pillUpdatedAt:t=justNow · providerUnknown",
    );
  });

  it("无 sessions/remote/locale 时仍以默认 provider 取数并正常挂载", async () => {
    const routes = installRoutes();
    mountApp({ sessions: null, remote: null, locale: null, routes });
    await settle();
    expect(statsCalls(routes).map((call) => call.url.searchParams.get("provider"))).toEqual([
      "opencode-go",
    ]);
    expect(statsCalls(routes)).toHaveLength(1);
    expect(pillElement().hidden).toBe(false);
    expect(pillLabel().innerHTML).toBe("<b>usage</b>");
  });

  it("stats 请求失败（非 2xx）不抛错：胶囊保持隐藏且状态点转 warn", async () => {
    const routes = installRoutes({
      stats: () => ({ body: { ok: false }, status: 503 }),
    });
    mountApp({ routes });
    await settle();
    const pill = pillElement();
    expect(pill.hidden).toBe(true);
    expect(pillLabel(pill).textContent).toBe("");
    expect(pillDot(pill).className).toBe("dou-dot dou-dot-warn");
  });

  it("失败带旧值且 lastSuccessAt 有效时：胶囊追加最后更新标注且 title 带 stale 文案", async () => {
    const lastSuccessAt = Date.now() - 120_000;
    const routes = installRoutes({
      stats: () => ({
        body: makeStats({
          status: "stale",
          ok: false,
          error: "network",
          lastSuccessAt,
          capsuleHtml: "<i>old</i>",
        }),
      }),
    });
    mountApp({ routes });
    await settle();
    const pill = pillElement();
    const label = pillLabel(pill);
    expect(label.innerHTML).toContain("<i>old</i>");
    expect(label.querySelector(".dou-stale-age")?.textContent).toBe(
      " · pillLastSuccess:t=minutesAgo:n=2",
    );
    expect(pillDot(pill).className).toBe("dou-dot dou-dot-warn");
    expect(pill.title).toBe("pillFetchFail:msg=network · pillLastSuccess:t=minutesAgo:n=2");
  });

  it("会话切换（provider 变化）立即按新 provider 重拉 stats，并刷新已打开面板与历史", async () => {
    installHost(makeRect(100, 20, 500, 300));
    const sessions = makeSessions({ s1: sessionRow({ mainView: 1, provider: "vendor-a" }) });
    const routes = installRoutes({
      stats: (url) => {
        const provider = url.searchParams.get("provider") ?? "";
        return {
          body: makeStats({
            provider,
            adapterName: "adapter-" + provider,
            capsuleHtml: undefined,
          }),
        };
      },
      history: (url) => {
        const provider = url.searchParams.get("provider") ?? "";
        return { body: makeHistory({ provider, panelHtml: `<p>${provider}</p>` }) };
      },
    });
    mountApp({ sessions, routes });
    await settle();
    clickElement(pillElement());
    await settle();
    expect(panelElement().hidden).toBe(false);
    expect(panelElement().querySelector(".dou-title")?.textContent).toBe(
      "panelTitle:provider=adapter-vendor-a",
    );
    expect(pillLabel().textContent).toBe("vendor-a");
    const statsBefore = statsCalls(routes).length;
    expect(historyCalls(routes).map((call) => call.url.searchParams.get("provider"))).toEqual([
      "vendor-a",
    ]);

    sessions.setRows({ s1: sessionRow({ mainView: 1, provider: "vendor-b" }) });
    sessions.emit();
    await settle();

    expect(pillLabel().textContent).toBe("vendor-b");
    expect(statsCalls(routes)).toHaveLength(statsBefore + 1);
    expect(statsCalls(routes).at(-1)?.url.searchParams.get("provider")).toBe("vendor-b");
    expect(panelElement().querySelector(".dou-title")?.textContent).toBe(
      "panelTitle:provider=adapter-vendor-b",
    );
    expect(historyCalls(routes).map((call) => call.url.searchParams.get("provider"))).toEqual([
      "vendor-a",
      "vendor-b",
    ]);
    expect(panelElement().querySelector(".dou-charts")?.innerHTML).toBe("<p>vendor-b</p>");
  });

  it("同一 current 会话的噪声快照帧不补刷 stats（不打断轮询节奏）", async () => {
    const sessions = makeSessions({ s1: sessionRow({ mainView: 1, provider: "vendor-a" }) });
    const routes = installRoutes();
    mountApp({ sessions, routes });
    await settle();
    const before = statsCalls(routes).length;
    expect(before).toBe(2);
    sessions.emit();
    await settle();
    expect(statsCalls(routes)).toHaveLength(before);
  });

  it("current 会话切换但 provider 未变：只补刷 stats，并保持上次检测 provider 与未识别标注", async () => {
    const sessions = makeSessions({ s1: sessionRow({ mainView: 1, provider: "vendor-a" }) });
    const remote = makeRemote(() => ({ ok: false }));
    const routes = installRoutes();
    mountApp({ sessions, remote, routes });
    await settle();
    expect(pillElement().title).not.toContain("providerUnknown");
    const before = statsCalls(routes).length;

    sessions.setRows({ s2: sessionRow({ mainView: 1 }) });
    sessions.emit();
    await settle();

    expect(statsCalls(routes)).toHaveLength(before + 1);
    expect(
      statsCalls(routes).every((call) => call.url.searchParams.get("provider") === "vendor-a"),
    ).toBe(true);
    expect(pillElement().title.endsWith(" · providerUnknown")).toBe(true);
    expect(pillElement().title).toContain("adapter-vendor-a");
  });

  it("adapterVersion 变化清空历史缓存：面板刷新按钮同时重拉 stats 与 history", async () => {
    let statsVersion = 1;
    let historyHtml = "<p>v1</p>";
    const routes = installRoutes({
      stats: () => ({ body: makeStats({ adapterVersion: statsVersion }) }),
      history: () => ({ body: makeHistory({ panelHtml: historyHtml }) }),
    });
    mountApp({ routes });
    await settle();
    clickElement(pillElement());
    await settle();
    expect(panelElement().querySelector(".dou-charts")?.innerHTML).toBe("<p>v1</p>");
    expect(historyCalls(routes)).toHaveLength(1);
    const statsBefore = statsCalls(routes).length;

    statsVersion = 2;
    historyHtml = "<p>v2</p>";
    const refreshBtn = panelElement().querySelector(".dou-head button");
    if (refreshBtn === null) throw new Error("missing refresh button");
    clickElement(refreshBtn);
    await settle();

    expect(statsCalls(routes)).toHaveLength(statsBefore + 1);
    expect(historyCalls(routes)).toHaveLength(2);
    expect(panelElement().querySelector(".dou-charts")?.innerHTML).toBe("<p>v2</p>");
  });

  it("provider 切换前在飞的旧 stats 成功/失败响应均按代号丢弃", async () => {
    const pendingA = [deferredFixture(), deferredFixture()];
    let pendingIndex = 0;
    const sessions = makeSessions({ s1: sessionRow({ mainView: 1, provider: "vendor-a" }) });
    const routes = installRoutes({
      stats: (url) => {
        const provider = url.searchParams.get("provider") ?? "";
        if (provider === "vendor-a") {
          const pending = pendingA[pendingIndex];
          pendingIndex += 1;
          if (pending !== undefined) return pending.promise;
        }
        return {
          body: makeStats({
            provider,
            adapterName: "adapter-" + provider,
            capsuleHtml: undefined,
          }),
        };
      },
    });
    mountApp({ sessions, routes });
    await settle();
    expect(statsCalls(routes).map((call) => call.url.searchParams.get("provider"))).toEqual([
      "vendor-a",
      "vendor-a",
    ]);
    expect(pendingIndex).toBe(2);

    sessions.setRows({ s2: sessionRow({ mainView: 1, provider: "vendor-b" }) });
    sessions.emit();
    await settle();
    expect(pillLabel().textContent).toBe("vendor-b");

    pendingA[0]?.resolve({ body: { ok: false }, status: 503 });
    await settle();
    expect(pillLabel().textContent).toBe("vendor-b");

    pendingA[1]?.resolve({
      body: makeStats({ provider: "vendor-a", adapterName: "adapter-vendor-a" }),
    });
    await settle();
    expect(pillLabel().textContent).toBe("vendor-b");
    expect(pillElement().title).toContain("adapter-vendor-b");
    expect(pillElement().title).not.toContain("adapter-vendor-a");
  });
});

describe("客户端入口装配面：轮询 / 可见性 / 配置", () => {
  it("60s 轮询同时刷新 stats 与 ui-config，边界前不触发，dispose 后停止", async () => {
    useClock();
    const routes = installRoutes();
    const app = mountApp({ routes });
    await settle();
    const statsBase = statsCalls(routes).length;
    const uiBase = uiConfigCalls(routes).length;
    expect(statsBase).toBe(2);
    expect(uiBase).toBe(1);

    await advance(59_999);
    expect(statsCalls(routes)).toHaveLength(statsBase);
    expect(uiConfigCalls(routes)).toHaveLength(uiBase);

    await advance(1);
    expect(statsCalls(routes)).toHaveLength(statsBase + 1);
    expect(uiConfigCalls(routes)).toHaveLength(uiBase + 1);

    await advance(60_000);
    expect(statsCalls(routes)).toHaveLength(statsBase + 2);
    expect(uiConfigCalls(routes)).toHaveLength(uiBase + 2);

    app.dispose();
    await advance(60_000);
    expect(statsCalls(routes)).toHaveLength(statsBase + 2);
    expect(uiConfigCalls(routes)).toHaveLength(uiBase + 2);
  });

  it("visibilitychange 仅在 visible 时立即刷新 stats 与 ui-config", async () => {
    const original = Object.getOwnPropertyDescriptor(document, "visibilityState");
    let state: DocumentVisibilityState = "hidden";
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => state,
    });
    try {
      const routes = installRoutes();
      mountApp({ routes });
      await settle();
      const statsBase = statsCalls(routes).length;
      const uiBase = uiConfigCalls(routes).length;

      document.dispatchEvent(new Event("visibilitychange"));
      await settle();
      expect(statsCalls(routes)).toHaveLength(statsBase);
      expect(uiConfigCalls(routes)).toHaveLength(uiBase);

      state = "visible";
      document.dispatchEvent(new Event("visibilitychange"));
      await settle();
      expect(statsCalls(routes)).toHaveLength(statsBase + 1);
      expect(uiConfigCalls(routes)).toHaveLength(uiBase + 1);
    } finally {
      if (original === undefined) {
        Reflect.deleteProperty(document, "visibilityState");
      } else {
        Object.defineProperty(document, "visibilityState", original);
      }
    }
  });
});

describe("客户端入口装配面：面板切换与内容分支", () => {
  it("展开面板：先同步渲染 loading，只拉 history（days=30），随后注入 panelHtml 与头尾", async () => {
    const statsFixture = makeStats();
    const routes = installRoutes({
      stats: () => ({ body: statsFixture }),
    });
    mountApp({ routes });
    await settle();
    expect(historyCalls(routes)).toHaveLength(0);
    const pill = pillElement();
    const panel = panelElement();
    expect(panel.hidden).toBe(true);

    clickElement(pill);
    expect(panel.hidden).toBe(false);
    expect(panel.querySelector(".dou-charts")?.textContent).toBe("loading");
    await settle();

    expect(historyCalls(routes)).toHaveLength(1);
    expect(historyCalls(routes)[0]?.raw).toBe(
      "/api/dsh-provider-usage/history?provider=vendor-a&days=30",
    );
    expect(panel.querySelector(".dou-title")?.textContent).toBe(
      "panelTitle:provider=adapter-vendor-a",
    );
    expect(panel.querySelector(".dou-charts")?.innerHTML).toBe('<p class="host-panel">panel</p>');
    const foot = panel.querySelector(".dou-foot");
    expect(Array.from(foot?.children ?? [], (node) => node.textContent)).toEqual([
      "adapter-vendor-a",
      "更新于 justNow",
    ]);
    expect(foot?.querySelector("[title]")?.getAttribute("title")).toBe(
      new Date(statsFixture.fetchedAt).toLocaleString("zh-CN"),
    );
  });

  it("history 带 error 时在宿主面板 HTML 后追加降级提示", async () => {
    const routes = installRoutes({
      history: () => ({
        body: makeHistory({ panelHtml: '<div id="chart">chart</div>', error: "http-503" }),
      }),
    });
    mountApp({ routes });
    await settle();
    clickElement(pillElement());
    await settle();
    const charts = panelElement().querySelector(".dou-charts");
    expect(charts?.querySelector("#chart")?.textContent).toBe("chart");
    expect(charts?.querySelector(".dou-hint")?.textContent).toBe(
      "hintPrefixerrHttpStatus:code=503",
    );
  });

  it("history 无面板但带 error：内容区渲染 history-error 错误提示", async () => {
    const routes = installRoutes({
      history: () => ({
        body: makeHistory({ panelHtml: undefined, error: "http-500" }),
      }),
    });
    mountApp({ routes });
    await settle();
    clickElement(pillElement());
    await settle();
    const body = panelElement().querySelector(".dou-charts .dou-error");
    expect(body?.textContent).toBe("errHttpStatus:code=500");
  });

  it.each([
    {
      label: "stats.error 有值",
      response: makeStats({ ok: false, error: "network" }),
      expected: "errNetwork",
    },
    {
      label: "stats 只有 reason 降级码",
      response: { ...makeStats({ ok: false, error: null }), reason: "busy" },
      expected: "errBusy",
    },
  ])("stats 失败且历史无 HTML 时渲染 stats-error（$label）", async ({ response, expected }) => {
    const routes = installRoutes({
      stats: () => ({ body: response }),
      history: () => ({ body: makeHistory({ panelHtml: undefined, error: null }) }),
    });
    mountApp({ routes });
    await settle();
    clickElement(pillElement());
    await settle();
    const charts = panelElement().querySelector(".dou-charts");
    expect(charts?.querySelector(".dou-error")?.textContent).toBe(expected);
  });

  it("无启用适配器的历史降级：面板显示引导文案，复制成功切到已复制并 2s 复位", async () => {
    useClock();
    const routes = installRoutes({
      history: () => ({
        body: makeHistory({ panelHtml: undefined, reason: "no-enabled-adapter" }),
      }),
    });
    mountApp({ routes });
    await settle();
    clickElement(pillElement());
    await settle();
    const charts = panelElement().querySelector(".dou-charts");
    expect(charts?.querySelector(".dou-error")?.textContent).toBe("noAdapterTitle");
    expect(charts?.querySelector(".dou-hint")?.textContent).toBe("noAdapterHint");
    const copyBtn = charts?.querySelector("button");
    if (copyBtn === null || copyBtn === undefined) throw new Error("missing copy guide button");
    expect(copyBtn.textContent).toBe("copyGuide");

    clickElement(copyBtn);
    await settle();
    expect(clipboardWrites).toHaveLength(1);
    expect(clipboardWrites[0]).toContain("请为提供商 vendor-a 创建用量统计适配器");
    expect(clipboardWrites[0]).toContain("adapter-guide.md");
    expect(copyBtn.textContent).toBe("copied");

    await advance(1_999);
    expect(copyBtn.textContent).toBe("copied");
    await advance(1);
    expect(copyBtn.textContent).toBe("copyGuide");
  });

  it("引导复制失败时按钮切到复制失败并 2s 复位", async () => {
    useClock();
    clipboardMode = "fail";
    const routes = installRoutes({
      history: () => ({
        body: makeHistory({ panelHtml: undefined, reason: "no-enabled-adapter" }),
      }),
    });
    mountApp({ routes });
    await settle();
    clickElement(pillElement());
    await settle();
    const copyBtn = panelElement().querySelector(".dou-charts button");
    if (copyBtn === null) throw new Error("missing copy guide button");
    clickElement(copyBtn);
    await settle();
    expect(clipboardWrites).toHaveLength(1);
    expect(copyBtn.textContent).toBe("copyFail");
    await advance(2_000);
    expect(copyBtn.textContent).toBe("copyGuide");
  });
});

describe("客户端入口装配面：定位 / 断点 / 宿主跟随", () => {
  it("默认配置按宿主 rect 计算胶囊与面板位置，resize 后重算（含已打开面板）", async () => {
    useClock();
    const host = installHost(makeRect(100, 20, 500, 300));
    mountApp();
    const pill = pillElement();
    const panel = panelElement();
    setBox(pill, 80, 30);
    setBox(panel, 200, 100);
    await settle();

    expect(pill.style.position).toBe("fixed");
    expect(pill.style.left).toBe("420px");
    expect(pill.style.top).toBe("68px");
    expect(pill.style.zIndex).toBe("40");
    expect(pill.dataset.douBp).toBe("narrow");
    expect(panel.dataset.douBp).toBe("narrow");

    setRect(pill, makeRect(420, 68, 500, 98));
    clickElement(pill);
    await settle();
    expect(panel.style.left).toBe("300px");
    expect(panel.style.top).toBe("108px");

    const nextHostRect = makeRect(200, 50, 600, 400);
    setRect(host, nextHostRect);
    setRect(pill, makeRect(520, 98, 600, 128));
    window.dispatchEvent(new Event("resize"));
    await flushAnimationFrame();
    expect(pill.style.left).toBe("520px");
    expect(pill.style.top).toBe("98px");
    expect(panel.style.left).toBe("400px");
    expect(panel.style.top).toBe("138px");

    const scrollHostRect = makeRect(150, 30, 550, 330);
    setRect(host, scrollHostRect);
    setRect(pill, makeRect(470, 78, 550, 108));
    host.dispatchEvent(new Event("scroll"));
    await flushAnimationFrame();
    expect(pill.style.left).toBe("470px");
    expect(pill.style.top).toBe("78px");
  });

  it("自定义 ui-config（bottom-left + zIndexBase）驱动胶囊与面板翻转定位", async () => {
    installHost(makeRect(100, 20, 500, 300));
    const routes = installRoutes({
      uiConfig: () => ({
        body: {
          ui: {
            placement: "bottom-left",
            offsetX: 10,
            offsetY: 20,
            panelOffsetY: 15,
            zIndexBase: 120,
          },
        },
      }),
    });
    mountApp({ routes });
    const pill = pillElement();
    const panel = panelElement();
    setBox(pill, 80, 30);
    setBox(panel, 200, 100);
    await settle();

    expect(pill.style.left).toBe("110px");
    expect(pill.style.top).toBe("250px");
    expect(pill.style.zIndex).toBe("120");
    expect(panel.style.zIndex).toBe("120");

    setRect(pill, makeRect(110, 250, 190, 280));
    clickElement(pill);
    await settle();
    expect(panel.style.left).toBe("110px");
    expect(panel.style.top).toBe("135px");
  });

  it("ui-config 拉取失败回退默认配置（不抛错、仍按默认位置落位）", async () => {
    installHost(makeRect(100, 20, 500, 300));
    const routes = installRoutes({
      uiConfig: () => {
        throw new Error("ui-config unavailable");
      },
    });
    mountApp({ routes });
    const pill = pillElement();
    setBox(pill, 80, 30);
    await settle();
    expect(pill.style.left).toBe("420px");
    expect(pill.style.top).toBe("68px");
    expect(pill.style.zIndex).toBe("40");
  });

  it.each([
    { label: "narrow", right: 500, expectedBp: "narrow", expectedTop: "170px" },
    { label: "wide", right: 1000, expectedBp: "wide", expectedTop: "260px" },
  ])(
    "bottom 锚点在 $label 档且 composer seat 贴底时：仅非 wide 让位到 seat.top",
    async ({ right, expectedBp, expectedTop }) => {
      installHost(makeRect(100, 20, right, 300));
      const seat = document.createElement("div");
      seat.setAttribute("data-composer-seat", "");
      setRect(seat, makeRect(100, 210, right, 300));
      document.body.appendChild(seat);
      const routes = installRoutes({
        uiConfig: () => ({
          body: {
            ui: {
              placement: "bottom-right",
              offsetX: 0,
              offsetY: 10,
              panelOffsetY: 10,
              zIndexBase: 40,
            },
          },
        }),
      });
      mountApp({ routes });
      const pill = pillElement();
      setBox(pill, 80, 30);
      await settle();
      expect(pill.dataset.douBp).toBe(expectedBp);
      expect(pill.style.top).toBe(expectedTop);
    },
  );

  it("宿主 DOM 变化后胶囊跟随新的会话宿主（MutationObserver + rAF 去抖）", async () => {
    useClock();
    const firstHost = installHost(makeRect(100, 20, 500, 300), "data-pane", "conversation");
    mountApp();
    setBox(pillElement(), 80, 30);
    await settle();
    expect(pillElement().parentElement).toBe(firstHost);

    const secondHost = installHost(makeRect(100, 20, 600, 300));
    await flushAnimationFrame();
    expect(pillElement().parentElement).toBe(secondHost);
  });
});

describe("客户端入口装配面：locale / 设置页 / 生命周期与异常隔离", () => {
  it("locale 注册抛错时只 warn 且仍绑定翻译（HMR 重注册幂等）", async () => {
    const locale = makeLocale({ registerThrows: true, language: "en" });
    mountApp({ locale });
    await settle();
    expect(warnings.some((args) => String(args[0]).includes("locale 重注册跳过"))).toBe(true);
    expect(locale.registerCalls).toHaveLength(1);
    expect(locale.registerCalls[0]?.ns).toBe("providerUsage");
    expect(locale.bindNamespaces).toEqual(["providerUsage"]);
    expect(locale.subscriberCount()).toBe(1);
    expect(pillElement().title).toContain("EN:pillFresh");
  });

  it("locale 切换订阅重绑 t 并立即重绘胶囊 title", async () => {
    const locale = makeLocale();
    const routes = installRoutes({
      stats: () => ({ body: makeStats({ capsuleHtml: undefined }) }),
    });
    mountApp({ locale, routes });
    await settle();
    const pill = pillElement();
    expect(pill.title).toBe("adapter-vendor-a · pillFresh · pillUpdatedAt:t=justNow");
    locale.setLanguage("en");
    locale.emit();
    expect(pill.title).toBe("adapter-vendor-a · EN:pillFresh · EN:pillUpdatedAt:t=EN:justNow");
  });

  it("locale 缺订阅能力时仍可绑定，返回无退订函数也可安全卸载", async () => {
    const locale = makeLocale({ subscribe: false });
    const app = mountApp({ locale });
    await settle();
    expect(locale.bindNamespaces).toEqual(["providerUsage"]);
    expect(locale.subscriberCount()).toBe(0);
    expect(() => app.dispose()).not.toThrow();
  });

  it("注册设置页 section：固定 id/order/locale，label thunk 跟随语言，render 返回 React 元素", async () => {
    const slots = makeSlots();
    const locale = makeLocale();
    mountApp({ slots, locale });
    await settle();
    expect(slots.injectedNames).toEqual(["settings.section"]);
    expect(slots.registered).toHaveLength(1);
    const entry = slots.registered[0];
    if (entry === undefined) throw new Error("settings section not registered");
    expect(entry.item).toMatchObject({
      name: "settings.section",
      id: "dsh-provider-usage",
      order: 90,
      locale: "providerUsage",
    });
    const label = entry.item.label;
    if (typeof label !== "function") throw new Error("label must be a thunk");
    expect((label as () => string)()).toBe("settingsTab");
    locale.setLanguage("en");
    expect((label as () => string)()).toBe("EN:settingsTab");
    const rendered = entry.render();
    expect(React.isValidElement(rendered)).toBe(true);
    expect(typeof (rendered as React.ReactElement).type).toBe("function");
  });

  it.each([
    { label: "inject 抛错", mode: "throws", registered: 0, warns: true },
    { label: "inject 返回非函数", mode: "non-function", registered: 1, warns: false },
    { label: "slots 无 inject 方法", mode: "missing", registered: 0, warns: false },
  ] as const)(
    "设置页注册失败隔离（$label）：只 warn（如有），浮窗仍正常挂载",
    async ({ mode, registered, warns }) => {
      const slots = makeSlots({ inject: mode });
      const routes = installRoutes();
      const app = mountApp({ slots, routes });
      await settle();
      expect(slots.registered).toHaveLength(registered);
      const hasSettingsWarn = warnings.some((args) =>
        String(args[0]).includes("设置面板 section 注册失败"),
      );
      expect(hasSettingsWarn).toBe(warns);
      expect(pillElement().hidden).toBe(false);
      expect(statsCalls(routes)).toHaveLength(2);
      app.dispose();
      expect(slots.disposeCalls()).toBe(0);
    },
  );

  it("dispose：执行设置页/会话/语言退订、移除胶囊与面板并停止轮询", async () => {
    useClock();
    installHost(makeRect(100, 20, 500, 300));
    const slots = makeSlots();
    const locale = makeLocale();
    const sessions = makeSessions({ s1: sessionRow({ mainView: 1, provider: "vendor-a" }) });
    const routes = installRoutes();
    const app = mountApp({ slots, locale, sessions, routes });
    await settle();
    expect(app.effects.map((effect) => effect.label)).toEqual(["dsh-provider-usage: float"]);
    const pill = pillElement();
    const panel = panelElement();
    expect(sessions.subscriberCount()).toBe(1);
    expect(locale.subscriberCount()).toBe(1);
    const statsBase = statsCalls(routes).length;

    app.dispose();

    expect(pill.isConnected).toBe(false);
    expect(panel.isConnected).toBe(false);
    expect(sessions.subscriberCount()).toBe(0);
    expect(locale.subscriberCount()).toBe(0);
    expect(slots.disposeCalls()).toBe(1);
    expect(document.querySelector(".dou-float")).toBeNull();
    await advance(60_000);
    expect(statsCalls(routes)).toHaveLength(statsBase);
  });

  it("apply 装配段抛错只 warn 不向上抛（悬浮框启动失败隔离）", () => {
    const slots = makeSlots();
    const faulty = {
      get sessions(): never {
        throw new Error("sessions service broken");
      },
      remote: undefined,
      locale: undefined,
      slots: slots.service,
      effect: (): void => {},
    } as unknown as ClientCtx;
    expect(() => apply(faulty)).not.toThrow();
    expect(warnings.some((args) => String(args[0]).includes("悬浮框挂载失败"))).toBe(true);
    expect(document.querySelector(".dou-float")).toBeNull();
  });
});
