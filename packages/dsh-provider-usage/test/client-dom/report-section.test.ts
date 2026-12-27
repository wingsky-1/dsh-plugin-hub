// @vitest-environment happy-dom
/**
 * dsh-provider-usage — 报告 reasoning effort 垂直切片（#1010）。
 *
 * 时间纪律：普通用例只用 act 排空 Promise 链；poll 用例显式伪造 setTimeout/clearTimeout/Date
 * （Date 覆盖 src/client/report.tsx 的 new Date(nextRetryAt) 投影，避免真时钟混进断言），绝不真实 sleep。
 * 离线纪律：fetch 与 Response 均为手写窄假件；不实现服务端 capability 判定。
 * locale 回落为 key 本体，断言只观察用户可见标签、wire URL 与保存 JSON。
 */
import * as React from "react";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bindLocale } from "../../../../shared/client/i18n.js";

(globalThis as Record<string, unknown>).__DSH_ROUTES__ = undefined;
const { ReportSection } = await import("../../src/client/report.tsx");

interface FetchCall {
  url: string;
  method: string;
  body: string | null;
}

interface SelectedModelFixture {
  id: string;
  name?: string;
  reasoning?: {
    efforts: Array<{ id: string; name: string; description?: string }>;
    defaultEffort?: string;
  };
  capabilityError?: true;
}

interface HttpFixture {
  body: unknown;
  status?: number;
}

type ReplyFixture = HttpFixture | { reject: unknown };

interface GenerateFixture {
  post: ReplyFixture;
  statuses: ReplyFixture[];
}

const BASE_CONFIG = {
  daily: { enabled: true, time: "08:00" },
  weekly: { enabled: false, time: "09:00", weekStartsOn: 1 },
  monthly: { enabled: false, time: "10:00", dayOfMonth: 1 },
  provider: "vendor-a",
  model: "",
  promptTemplate: "legacy",
  prompts: {
    daily: "daily prompt",
    weekly: "weekly prompt",
    monthly: "monthly prompt",
  },
  sanitizePaths: true,
  push: { enabled: false },
  directories: [] as string[],
};

const DEFAULT_SELECTED_MODEL: SelectedModelFixture = {
  id: "vendor-b::model",
  name: "Vendor B Model",
  reasoning: {
    efforts: [
      {
        id: "vendor::balanced",
        name: "Balanced",
        description: "Balanced description from DSH",
      },
      {
        id: "vendor::deep",
        name: "Deep",
        description: "Deep description from DSH",
      },
    ],
    defaultEffort: "vendor::deep",
  },
};

const COMPLETE_META = {
  period: "daily",
  key: "2026-03-12",
  startDay: "2026-03-12",
  endDay: "2026-03-12",
  provider: "vendor-a",
  model: "vendor-a::model",
  generatedAt: 1_800_000_000_000,
  durationMs: 900,
  ok: true,
} as const;

const COMPLETE_RETRY = {
  attempts: 2,
  maxAttempts: 5,
  nextRetryAt: null,
  terminal: false,
  terminalReason: null,
  usage: {
    inputTokens: 120,
    outputTokens: 30,
    reasoningTokens: 18,
    totalTokens: 168,
    cacheReadTokens: 40,
    cacheWriteTokens: 7,
    durationMs: 2_750,
  },
} as const;

const NULL_RETRY = {
  attempts: 0,
  maxAttempts: 5,
  nextRetryAt: null,
  terminal: false,
  terminalReason: null,
  usage: {
    inputTokens: null,
    outputTokens: null,
    reasoningTokens: null,
    totalTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    durationMs: null,
  },
} as const;

const realFetch = globalThis.fetch;
let calls: FetchCall[];

function response(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async (): Promise<unknown> => body,
  } as unknown as Response;
}

function configWith(
  patch: Partial<typeof BASE_CONFIG> & { reasoningEffort?: string },
): typeof BASE_CONFIG & { reasoningEffort?: string } {
  return { ...BASE_CONFIG, ...patch };
}

/** 路由处理的入参：URL 已解析、调用已记账，处理器只管造响应。 */
interface RouteContext {
  readonly options: FetchOptions;
  readonly parsed: URL;
  readonly body: string | null;
  /** 回复序列游标（按发生顺序取下一条；仅 status 路由会动它）。 */
  takeStatus: () => ReplyFixture | undefined;
}

type FetchOptions = {
  config: typeof BASE_CONFIG & { reasoningEffort?: string };
  modelsByProvider: Record<string, Array<{ id: string; name?: string }>>;
  selectedModels?: Record<string, SelectedModelFixture>;
  generate?: GenerateFixture;
  providers?: Array<{ id: string; name?: string }>;
  dirs?: Array<{ dir?: string | null }>;
  promptDefaults?: Record<string, string> | null;
  configGet?: ReplyFixture;
  saveReply?: ReplyFixture;
  modelsListReply?: ReplyFixture;
  selectedModelReply?: ReplyFixture;
};

/** 回复件判形：`reject` 抛错模拟网络拒绝，否则造响应（未给 status 用该路由默认值）。 */
function replyOrThrow(fixture: ReplyFixture, defaultStatus = 200): Response {
  if ("reject" in fixture) throw fixture.reject;
  return response(fixture.body, fixture.status ?? defaultStatus);
}

/** 未登记的请求：路由不认就是用例没铺到位，报出来而不是静默回 200。 */
function unexpected(what: string): Response {
  return response({ ok: false, error: `unexpected-${what}` }, 500);
}

/**
 * 一条路由：命中条件是**二维**的（method + 路径后缀），`*` 表示不限方法。
 * 写成条目数组而不是 `{ [`${method} ${suffix}`]: handler }`：后者的键是拼出来的字符串，
 * 拼错一个空格编译器不吭声、命中静默落空（正是 D5 禁 Record<string, ...> 的原因）。
 */
interface RouteEntry {
  readonly method: string;
  readonly suffix: string;
  readonly handle: (ctx: RouteContext) => Response;
}

const ROUTES: readonly RouteEntry[] = [
  {
    method: "GET",
    suffix: "/report-config",
    handle: ({ options }) => {
      if (options.configGet !== undefined) return replyOrThrow(options.configGet);
      return response({
        ok: true,
        config: options.config,
        providers: options.providers ?? [
          { id: "vendor-a", name: "Vendor A" },
          { id: "vendor-b", name: "Vendor B" },
        ],
        dirs: options.dirs ?? [],
        promptDefaults:
          options.promptDefaults === undefined ? BASE_CONFIG.prompts : options.promptDefaults,
      });
    },
  },
  {
    method: "*",
    suffix: "/report-models",
    // 候选模型列表：带 model 参数时附带该模型的 reasoning 元数据（缺则不下发该键）。
    handle: ({ options, parsed }) => {
      const provider = parsed.searchParams.get("provider") ?? "";
      const model = parsed.searchParams.get("model");
      const models = options.modelsByProvider[provider] ?? [];
      if (model === null) {
        if (options.modelsListReply !== undefined) return replyOrThrow(options.modelsListReply);
        return response({ ok: true, models });
      }
      if (options.selectedModelReply !== undefined) {
        return replyOrThrow(options.selectedModelReply);
      }
      const selectedModel = options.selectedModels?.[model];
      return response({
        ok: true,
        models,
        ...(selectedModel === undefined ? {} : { selectedModel }),
      });
    },
  },
  {
    method: "POST",
    suffix: "/report-config",
    handle: ({ options, body }) => {
      if (options.saveReply !== undefined) return replyOrThrow(options.saveReply);
      const posted = JSON.parse(body ?? "{}") as Record<string, unknown>;
      return response({ ok: true, config: posted });
    },
  },
  {
    method: "POST",
    suffix: "/reports/generate",
    handle: ({ options }) => {
      const fixture = options.generate?.post;
      return fixture === undefined ? unexpected("generate") : replyOrThrow(fixture, 202);
    },
  },
  {
    method: "GET",
    suffix: "/reports/generate/status",
    handle: ({ takeStatus }) => {
      const fixture = takeStatus();
      return fixture === undefined ? unexpected("status") : replyOrThrow(fixture, 200);
    },
  },
];

/**
 * 命中路由：路径后缀与 method 两条同时成立才算命中（`*` 收录不限方法的路由）。
 * 后缀互不为彼此后缀，故至多一条能满足后缀条件——find 命中哪条与表内顺序无关，
 * 两条都中的那条也不会被别的条目提前截走。
 */
function matchRoute(method: string, pathname: string): RouteEntry | undefined {
  return ROUTES.find(
    (r) => pathname.endsWith(r.suffix) && (r.method === "*" || r.method === method),
  );
}

function installFetch(options: FetchOptions): void {
  let statusIndex = 0;
  const takeStatus = (): ReplyFixture | undefined => {
    const fixture = options.generate?.statuses[statusIndex];
    statusIndex += 1;
    return fixture;
  };
  const fake = async (input: unknown, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? init.body : null;
    calls.push({ url, method, body });
    const parsed = new URL(url, "http://localhost");
    const entry = matchRoute(method, parsed.pathname);
    if (entry === undefined) return unexpected("request");
    return entry.handle({ options, parsed, body, takeStatus });
  };
  globalThis.fetch = fake as unknown as typeof fetch;
}

async function settle(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 4; i += 1) await Promise.resolve();
  });
}

function renderReport(
  onGeneratedRow: (meta: unknown) => void = (): void => {},
): ReturnType<typeof render> {
  return render(
    React.createElement(ReportSection, {
      onGeneratedRow,
    }),
  );
}

async function selectExactModel(): Promise<ReturnType<typeof render>> {
  const view = renderReport();
  await settle();
  calls = [];

  fireEvent.change(view.getByLabelText("reportProvider"), { target: { value: "vendor-b" } });
  await settle();

  fireEvent.change(view.getByLabelText("reportModel"), {
    target: { value: "vendor-b::model" },
  });
  await settle();
  return view;
}

/** 全部 POST 请求体（按发生顺序）：调用点自行钉死条数与内容，不在此处做存在性兜底。 */
function postBodies(): Record<string, unknown>[] {
  return calls
    .filter((call) => call.method === "POST")
    .map((call) => JSON.parse(call.body ?? "{}") as Record<string, unknown>);
}

/** 未保存标记的宿主 class 名列表：空数组即「无脏」，非空即逐个点名是头还是段。 */
function dirtyScopes(view: ReturnType<typeof render>): string[] {
  return Array.from(view.container.querySelectorAll(".dou-reportDirty")).map(
    (node) => node.parentElement?.className ?? "",
  );
}

async function openGenerateSection(view: ReturnType<typeof render>): Promise<void> {
  fireEvent.click(view.getByRole("button", { name: /reportSectionGenerate/ }));
  await settle();
}

async function runPoll(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
  await settle();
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
  vi.useRealTimers();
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

/**
 * 假 fetch 路由表自身的契约（不是 ReportSection 的行为）。
 *
 * 这三条盯的是**匹配规则**本身：结尾匹配、method 收窄、未登记即报错。把 endsWith 换成
 * includes、把 method 判定去掉、或漏登记一条路由，都各自打红其中一条。
 */
describe("假 fetch 路由表（#732 契约）", () => {
  it("后缀按结尾匹配：同前缀不同结尾不误命中已登记路由", async () => {
    installFetch({ config: BASE_CONFIG, modelsByProvider: {} });
    const res = await globalThis.fetch("/report-config-extra");
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ ok: false, error: "unexpected-request" });
  });

  it("method 不符不命中：同路径换 method 仍报未登记", async () => {
    installFetch({ config: BASE_CONFIG, modelsByProvider: {} });
    const res = await globalThis.fetch("/report-config", { method: "DELETE" });
    expect(await res.json()).toEqual({ ok: false, error: "unexpected-request" });
  });

  it("已登记的 method 命中：GET /report-config 出配置回包", async () => {
    installFetch({ config: BASE_CONFIG, modelsByProvider: {} });
    const res = await globalThis.fetch("/report-config");
    expect(res.ok).toBe(true);
    expect(((await res.json()) as { ok: boolean }).ok).toBe(true);
  });
});

describe("ReportSection：provider → exact model → reasoning effort", () => {
  it("列表请求不带 model，选中模型后只请求该 exact id 并保持 DSH 展示顺序", async () => {
    installFetch({
      config: BASE_CONFIG,
      modelsByProvider: {
        "vendor-a": [{ id: "vendor-a::model", name: "A Model" }],
        "vendor-b": [
          { id: "vendor-b::model", name: "B Model" },
          { id: "vendor-b::other", name: "Other Model" },
        ],
      },
      selectedModels: { "vendor-b::model": DEFAULT_SELECTED_MODEL },
    });

    const view = await selectExactModel();
    const providerListCalls = calls.filter((call) => call.url.includes("/report-models"));
    expect(providerListCalls).toHaveLength(2);
    expect(providerListCalls[0]!.url).toBe(
      "/api/dsh-provider-usage/report-models?provider=vendor-b",
    );
    const exactUrl = new URL(providerListCalls[1]!.url, "http://localhost");
    expect(exactUrl.searchParams.get("provider")).toBe("vendor-b");
    expect(exactUrl.searchParams.get("model")).toBe("vendor-b::model");

    const effort = view.getByLabelText("reportReasoningEffort") as HTMLSelectElement;
    const options = Array.from(effort.options);
    expect(effort.disabled).toBe(false);
    expect(effort.value).toBe("");
    // 展示顺序与文案整体比对：DSH 顺序保持、默认档位标记只落在 defaultEffort 上。
    expect(
      options.map((option) => [option.value, option.textContent, option.getAttribute("title")]),
    ).toEqual([
      ["", "reportReasoningUnset", null],
      ["vendor::balanced", "Balanced (vendor::balanced)", "Balanced description from DSH"],
      ["vendor::deep", "Deep (vendor::deep) · reportReasoningDefault", "Deep description from DSH"],
    ]);
    // 选中模型名进 title：档位描述取自 DSH 而非客户端自造。
    expect(effort.getAttribute("title")).toBe("Vendor B Model");
  });

  it("选择后进入 dirty/save，清除后保存整份配置但省略 reasoningEffort", async () => {
    installFetch({
      config: BASE_CONFIG,
      modelsByProvider: {
        "vendor-a": [{ id: "vendor-a::model" }],
        "vendor-b": [{ id: "vendor-b::model", name: "B Model" }],
      },
      selectedModels: { "vendor-b::model": DEFAULT_SELECTED_MODEL },
    });
    const view = await selectExactModel();

    fireEvent.change(view.getByLabelText("reportReasoningEffort"), {
      target: { value: "vendor::deep" },
    });
    // 脏标记恰好两处：全局头 + routing 段头（探针实测），不多不少。
    expect(dirtyScopes(view)).toEqual(["dou-reportHead", "dou-reportSectionHead"]);
    fireEvent.click(view.getByRole("button", { name: "reportSave" }));
    await settle();
    expect(dirtyScopes(view)).toEqual([]);
    expect(postBodies()).toEqual([
      {
        ...BASE_CONFIG,
        provider: "vendor-b",
        model: "vendor-b::model",
        reasoningEffort: "vendor::deep",
      },
    ]);

    fireEvent.change(view.getByLabelText("reportReasoningEffort"), { target: { value: "" } });
    expect(dirtyScopes(view)).toEqual(["dou-reportHead", "dou-reportSectionHead"]);
    fireEvent.click(view.getByRole("button", { name: "reportSave" }));
    await settle();
    expect(dirtyScopes(view)).toEqual([]);
    // 两次保存各发一次 POST；第二条整体比对即覆盖「省略 reasoningEffort」。
    const saved = postBodies();
    expect(saved).toHaveLength(2);
    expect(saved[1]).toEqual({
      ...BASE_CONFIG,
      provider: "vendor-b",
      model: "vendor-b::model",
    });
    expect(Object.hasOwn(saved[1]!, "reasoningEffort")).toBe(false);
  });

  it("保留 stale effort 且提示，用户清除后不静默丢失其他配置", async () => {
    installFetch({
      config: configWith({ model: "vendor-a::model", reasoningEffort: "vendor::retired" }),
      modelsByProvider: {
        "vendor-a": [{ id: "vendor-a::model", name: "A Model" }],
      },
      selectedModels: {
        "vendor-a::model": {
          id: "vendor-a::model",
          reasoning: {
            efforts: [{ id: "vendor::current", name: "Current" }],
            defaultEffort: "vendor::current",
          },
        },
      },
    });
    const view = renderReport();
    await settle();
    calls = [];

    const effort = view.getByLabelText("reportReasoningEffort") as HTMLSelectElement;
    expect(effort.value).toBe("vendor::retired");
    expect(Array.from(effort.options).map((option) => option.value)).toEqual([
      "",
      "vendor::retired",
      "vendor::current",
    ]);
    // 提示是独立 hint，且「不可用 / 能力错误」两条提示互斥（report.tsx:504-509 各自条件渲染）。
    expect(view.getAllByText("reportReasoningStale")).toHaveLength(1);
    expect(view.getByText("reportReasoningStale").className).toBe("dou-reportHint");
    expect(view.queryAllByText("reportReasoningUnavailable")).toHaveLength(0);
    expect(view.queryAllByText("reportReasoningCapabilityError")).toHaveLength(0);

    fireEvent.change(effort, { target: { value: "" } });
    expect((view.getByLabelText("reportReasoningEffort") as HTMLSelectElement).value).toBe("");
    expect(view.queryAllByText("reportReasoningStale")).toHaveLength(0);
    fireEvent.click(view.getByRole("button", { name: "reportSave" }));
    await settle();
    const saved = postBodies();
    expect(saved).toHaveLength(1);
    expect(saved[0]).toEqual({ ...configWith({ model: "vendor-a::model" }) });
    expect(Object.hasOwn(saved[0]!, "reasoningEffort")).toBe(false);
  });

  it.each([
    {
      label: "reasoning 缺失",
      selectedModel: { id: "vendor-a::model" },
      hint: "reportReasoningUnavailable",
      otherHint: "reportReasoningCapabilityError",
    },
    {
      label: "capabilityError",
      selectedModel: { id: "vendor-a::model", capabilityError: true },
      hint: "reportReasoningCapabilityError",
      otherHint: "reportReasoningUnavailable",
    },
  ] as const)("$label 显示独立安全提示且不伪造档位", async ({ selectedModel, hint, otherHint }) => {
    installFetch({
      config: configWith({ model: "vendor-a::model" }),
      modelsByProvider: {
        "vendor-a": [{ id: "vendor-a::model", name: "A Model" }],
      },
      selectedModels: { "vendor-a::model": selectedModel },
    });
    const view = renderReport();
    await settle();

    const effort = view.getByLabelText("reportReasoningEffort") as HTMLSelectElement;
    expect(view.getAllByText(hint)).toHaveLength(1);
    expect(view.getByText(hint).className).toBe("dou-reportHint");
    expect(view.queryAllByText(otherHint)).toHaveLength(0);
    expect(view.queryAllByText("reportReasoningStale")).toHaveLength(0);
    expect(effort.disabled).toBe(true);
    // 只剩「未设置」一项：不伪造档位，也不把未知值回显成可选项。
    expect(Array.from(effort.options).map((option) => [option.value, option.textContent])).toEqual([
      ["", "reportReasoningUnset"],
    ]);
  });
});

describe("ReportSection：#1010 A8 retry 状态与累计成本", () => {
  it("poll 投影显示 outer attempt、六类累计 token 与 duration", async () => {
    installFetch({
      config: BASE_CONFIG,
      modelsByProvider: {},
      generate: {
        post: { body: { ok: true, taskId: "task-1010" } },
        statuses: [
          { body: { ok: true, status: "running", retry: COMPLETE_RETRY } },
          { body: { ok: true, status: "done", meta: COMPLETE_META } },
        ],
      },
    });
    // toFake 只列真实用到的那几个：poll 退避 sleep 用 setTimeout（report.tsx:48），
    // Date 供 nextRetryAt 的 new Date(...).toISOString() 投影（report.tsx:832）。
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const view = renderReport();
    await settle();
    await openGenerateSection(view);

    fireEvent.click(view.getByRole("button", { name: "reportGenerate" }));
    await settle();
    // busy 期：按钮换文案且 disabled，force 勾选框同时禁用。
    const busy = view.getByRole("button", { name: "reportGenerating" }) as HTMLButtonElement;
    expect(busy.disabled).toBe(true);
    expect(view.queryAllByRole("button", { name: "reportGenerate" })).toHaveLength(0);
    expect((view.getByLabelText("reportForceRegen") as HTMLInputElement).disabled).toBe(true);

    await runPoll(1_000);
    // 逐个子节点比对：条数、顺序、文本同时锁死（探针实测为 8 个 span）。
    const status = view.getByRole("status");
    expect(status.getAttribute("aria-live")).toBe("polite");
    expect(Array.from(status.children, (node) => node.textContent)).toEqual([
      "reportRetryRunning",
      "reportRetryAttempt:attempt=3,maxAttempts=5",
      "reportRetryInputTokens:value=120",
      "reportRetryOutputTokens:value=30",
      "reportRetryReasoningTokens:value=18",
      "reportRetryTotalTokens:value=168",
      "reportRetryCacheTokens:read=40,write=7",
      "reportRetryDuration:value=2750",
    ]);
    // running 态不渲染 nextRetryAt / terminal 两行（否则会被上面数组的长度挡住）。
    expect(status.querySelectorAll(".dou-reportGenNotice")).toHaveLength(1);

    await runPoll(2_000);
    expect(view.queryByRole("status")).toBeNull();
    // done 后回到可再次触发的空闲态。
    const idle = view.getByRole("button", { name: "reportGenerate" }) as HTMLButtonElement;
    expect(idle.disabled).toBe(false);
  });

  it.each([
    {
      label: "busy",
      response: {
        body: {
          ok: false,
          status: "busy",
          reason: "retry-in-progress",
          retry: { ...COMPLETE_RETRY, nextRetryAt: null },
        },
        status: 409,
      },
      rows: [
        "reportRetryBusy",
        "reportRetryAttempt:attempt=3,maxAttempts=5",
        "reportRetryInputTokens:value=120",
        "reportRetryOutputTokens:value=30",
        "reportRetryReasoningTokens:value=18",
        "reportRetryTotalTokens:value=168",
        "reportRetryCacheTokens:read=40,write=7",
        "reportRetryDuration:value=2750",
      ],
    },
    {
      label: "deferred",
      response: {
        body: {
          ok: false,
          status: "deferred",
          reason: "retry-in-progress",
          retry: { ...COMPLETE_RETRY, nextRetryAt: 1_800_000_000_000 },
        },
        status: 409,
      },
      // nextRetryAt 非空时多渲染一行（report.tsx:831-834），故此处 9 行。
      rows: [
        "reportRetryDeferred",
        "reportRetryAttempt:attempt=3,maxAttempts=5",
        "reportRetryNextAt:at=2027-01-15T08:00:00.000Z",
        "reportRetryInputTokens:value=120",
        "reportRetryOutputTokens:value=30",
        "reportRetryReasoningTokens:value=18",
        "reportRetryTotalTokens:value=168",
        "reportRetryCacheTokens:read=40,write=7",
        "reportRetryDuration:value=2750",
      ],
    },
    {
      label: "terminal",
      response: {
        body: {
          ok: false,
          status: "terminal",
          reason: "empty-output",
          retry: {
            ...NULL_RETRY,
            attempts: 5,
            terminal: true,
            terminalReason: { code: "empty-output", kind: "empty-output" },
          },
        },
        status: 409,
      },
      // 成本全 null → 每项显示「未知」，且 terminal 不再渲染 nextRetryAt。
      rows: [
        "reportRetryTerminal:code=empty-output,kind=empty-output",
        "reportRetryAttempt:attempt=6,maxAttempts=5",
        "reportRetryInputTokens:value=reportRetryUnknown",
        "reportRetryOutputTokens:value=reportRetryUnknown",
        "reportRetryReasoningTokens:value=reportRetryUnknown",
        "reportRetryTotalTokens:value=reportRetryUnknown",
        "reportRetryCacheTokens:read=reportRetryUnknown,write=reportRetryUnknown",
        "reportRetryDuration:value=reportRetryUnknown",
      ],
    },
  ] as const)("$label 状态可理解且 null 成本显示未知", async ({ response, rows }) => {
    installFetch({
      config: BASE_CONFIG,
      modelsByProvider: {},
      generate: { post: response, statuses: [] },
    });
    const view = renderReport();
    await settle();
    await openGenerateSection(view);
    fireEvent.click(view.getByRole("button", { name: "reportGenerate" }));
    await settle();

    // 409 重试占用也要发一次 generate POST：请求语义不因状态分支而变。
    expect(postBodies()).toEqual([{ period: "daily", force: false }]);
    const status = view.getByRole("status");
    expect(Array.from(status.children, (node) => node.textContent)).toEqual(rows);
  });

  it("旧 poll body 无 retry 时保持旧 UI，并继续完成或失败", async () => {
    const generated: unknown[] = [];
    installFetch({
      config: BASE_CONFIG,
      modelsByProvider: {},
      generate: {
        post: { body: { ok: true, taskId: "task-old" } },
        statuses: [
          { body: { ok: true, status: "queued" } },
          { body: { ok: true, status: "done", meta: COMPLETE_META } },
        ],
      },
    });
    // 同上：只伪造 poll 退避与日期投影真正用到的三个 API。
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const view = renderReport((meta) => generated.push(meta));
    await settle();
    await openGenerateSection(view);
    fireEvent.click(view.getByRole("button", { name: "reportGenerate" }));
    await settle();

    await runPoll(1_000);
    // 无 retry 字段 → 不出 status 区，但仍在轮询（按钮保持 busy）。
    expect(view.queryByRole("status")).toBeNull();
    const busy = view.getByRole("button", { name: "reportGenerating" }) as HTMLButtonElement;
    expect(busy.disabled).toBe(true);
    await runPoll(2_000);
    expect(generated).toEqual([COMPLETE_META]);
    expect(view.queryByRole("status")).toBeNull();
    expect(
      (view.getByRole("button", { name: "reportGenerate" }) as HTMLButtonElement).disabled,
    ).toBe(false);

    cleanup();
    installFetch({
      config: BASE_CONFIG,
      modelsByProvider: {},
      generate: {
        post: { body: { ok: true, taskId: "task-old-failed" } },
        statuses: [{ body: { ok: true, status: "failed", error: "legacy failure" } }],
      },
    });
    const failedView = renderReport();
    await settle();
    await openGenerateSection(failedView);
    fireEvent.click(failedView.getByRole("button", { name: "reportGenerate" }));
    await settle();
    await runPoll(1_000);
    // 失败文案落在 error 槽，且不与 retry status 区混用同一个节点类型。
    const failure = failedView.getByText("reportGenerateFail:msg=legacy failure");
    expect(failure.className).toBe("dou-reportGenError");
    expect(failedView.queryAllByText("reportGenerateFail:msg=legacy failure")).toHaveLength(1);
    expect(failedView.queryByRole("status")).toBeNull();
    expect(
      (failedView.getByRole("button", { name: "reportGenerate" }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it("manual force、reused 与 HTTP error 维持既有文案和请求语义", async () => {
    const generated: unknown[] = [];
    installFetch({
      config: BASE_CONFIG,
      modelsByProvider: {},
      generate: {
        post: { body: { ok: true, meta: COMPLETE_META, reused: true } },
        statuses: [],
      },
    });
    const reusedView = renderReport((meta) => generated.push(meta));
    await settle();
    await openGenerateSection(reusedView);
    fireEvent.click(reusedView.getByLabelText("reportForceRegen"));
    fireEvent.click(reusedView.getByRole("button", { name: "reportGenerate" }));
    await settle();
    expect(postBodies()).toEqual([{ period: "daily", force: true }]);
    // 命中缓存：出 notice，且不新增报告行（onGeneratedRow 不被调用）。
    expect(reusedView.getAllByText("reportReused")).toHaveLength(1);
    expect(reusedView.getByText("reportReused").className).toBe("dou-reportGenNotice");
    expect(reusedView.queryByRole("status")).toBeNull();
    expect(generated).toEqual([]);

    cleanup();
    installFetch({
      config: BASE_CONFIG,
      modelsByProvider: {},
      generate: {
        post: { body: { ok: false, error: "legacy unavailable" }, status: 503 },
        statuses: [],
      },
    });
    const errorView = renderReport();
    await settle();
    await openGenerateSection(errorView);
    fireEvent.click(errorView.getByRole("button", { name: "reportGenerate" }));
    await settle();
    // 503 直接带出 HTTP error 文案，并伴随「可重试」提示（report.tsx:934-936）。
    const failure = errorView.getByText("reportGenerateFail:msg=legacy unavailable");
    expect(failure.className).toBe("dou-reportGenError");
    expect(errorView.getAllByText("reportRetryHint")).toHaveLength(1);
    expect(errorView.queryByRole("status")).toBeNull();
    expect(
      (errorView.getByRole("button", { name: "reportGenerate" }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });
});

// ---------------------------------------------------------------- #1248 分支与边界补强

const STRUCTURED_DAILY = [
  "【任务目标】",
  "你是主笔。写 80–150 字的日报。",
  "",
  "【统计数据】",
  "{stats}",
  "",
  "【撰写结构（按顺序）】",
  "- 开场一句",
  "",
  "【硬性约束（违背将视为严重错误）】",
  "- 约束一",
  "- 约束二",
].join("\n");

function sectionHead(view: ReturnType<typeof render>, title: string): HTMLButtonElement {
  const hits = Array.from(
    view.container.querySelectorAll<HTMLButtonElement>(".dou-reportSectionHead"),
  );
  const hit = hits.find((b) => (b.textContent ?? "").includes(title));
  if (hit === undefined) throw new Error(`missing section head: ${title}`);
  return hit;
}

function summaryOfSection(view: ReturnType<typeof render>, title: string): string {
  return sectionHead(view, title).querySelector(".dou-reportSectionSummary")?.textContent ?? "";
}

describe("提示词编辑器：结构化四块编辑、只读 {stats}、回退与恢复默认", () => {
  it("结构化模板分块编辑；{stats} 只读；约束默认折叠；改 goal 保存回写只动 goal 块", async () => {
    installFetch({
      config: configWith({
        prompts: { daily: STRUCTURED_DAILY, weekly: "raw-w", monthly: "raw-m" },
      }),
      modelsByProvider: {},
      promptDefaults: { daily: "默认模板", weekly: "默认周", monthly: "默认月" },
    });
    const view = renderReport();
    await settle();

    expect(view.container.textContent).toContain("reportPromptWordUnit");
    expect(view.container.textContent).toContain("reportBudgetLabel 80–150reportPromptWordUnit");
    expect(view.container.textContent).toContain("reportConstraintCount:n=2");
    expect(view.queryByLabelText("reportStatsLabel")).toBeNull();

    const goal = view.getByLabelText("reportGoalLabel") as HTMLTextAreaElement;
    expect(goal.value).toBe("你是主笔。写 80–150 字的日报。");
    const structure = view.getByLabelText("reportStructureLabel") as HTMLTextAreaElement;
    expect(structure.value).toBe("- 开场一句");
    expect(view.queryByLabelText("reportConstraintsLabel")).toBeNull();
    const redline = view.getByRole("button", { name: /reportConstraintsLabel/ });
    expect(redline.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(redline);
    const constraints = view.getByLabelText("reportConstraintsLabel") as HTMLTextAreaElement;
    expect(constraints.value).toBe("- 约束一\n- 约束二");
    fireEvent.click(view.getByRole("button", { name: /reportConstraintsLabel/ }));
    expect(view.queryByLabelText("reportConstraintsLabel")).toBeNull();

    fireEvent.change(goal, { target: { value: "新目标 90–120 字" } });
    expect(dirtyScopes(view)).toEqual(["dou-reportHead", "dou-reportSectionHead"]);
    fireEvent.click(view.getByRole("button", { name: "reportSave" }));
    await settle();
    expect(dirtyScopes(view)).toEqual([]);
    const expectedDaily = [
      "【任务目标】",
      "新目标 90–120 字",
      "",
      "【统计数据】",
      "{stats}",
      "",
      "【撰写结构（按顺序）】",
      "- 开场一句",
      "",
      "【硬性约束（违背将视为严重错误）】",
      "- 约束一",
      "- 约束二",
    ].join("\n");
    expect(postBodies()[0]?.prompts).toEqual({
      daily: expectedDaily,
      weekly: "raw-w",
      monthly: "raw-m",
    });
  });

  it("统计块有额外文本时可编辑；清空后保存仍回填 {stats} 注入点", async () => {
    const withStats = STRUCTURED_DAILY.replace(
      "【统计数据】\n{stats}",
      "【统计数据】\n{stats}\n补充说明",
    );
    installFetch({
      config: configWith({
        prompts: { daily: withStats, weekly: "raw-w", monthly: "raw-m" },
      }),
      modelsByProvider: {},
    });
    const view = renderReport();
    await settle();

    const stats = view.getByLabelText("reportStatsLabel") as HTMLTextAreaElement;
    expect(stats.value).toBe("{stats}\n补充说明");
    fireEvent.change(stats, { target: { value: "   " } });
    fireEvent.click(view.getByRole("button", { name: "reportSave" }));
    await settle();
    const saved = postBodies()[0]?.prompts as { daily: string };
    expect(saved.daily).toContain("【统计数据】\n{stats}\n");
    expect(saved.daily).not.toContain("补充说明");
    expect(saved.daily).toBe(
      [
        "【任务目标】",
        "你是主笔。写 80–150 字的日报。",
        "",
        "【统计数据】",
        "{stats}",
        "",
        "【撰写结构（按顺序）】",
        "- 开场一句",
        "",
        "【硬性约束（违背将视为严重错误）】",
        "- 约束一",
        "- 约束二",
      ].join("\n"),
    );
  });

  it("结构块与约束块编辑回写各自块，其余块保持不变", async () => {
    installFetch({
      config: configWith({
        prompts: { daily: STRUCTURED_DAILY, weekly: "raw-w", monthly: "raw-m" },
      }),
      modelsByProvider: {},
    });
    const view = renderReport();
    await settle();

    fireEvent.change(view.getByLabelText("reportStructureLabel"), {
      target: { value: "新结构一\n新结构二" },
    });
    fireEvent.click(view.getByRole("button", { name: "reportSave" }));
    await settle();
    const afterStructure = (postBodies()[0]?.prompts as { daily: string }).daily;
    expect(afterStructure).toContain(
      "【撰写结构（按顺序）】\n新结构一\n新结构二\n\n【硬性约束（违背将视为严重错误）】\n- 约束一\n- 约束二",
    );

    fireEvent.click(view.getByRole("button", { name: /reportConstraintsLabel/ }));
    fireEvent.change(view.getByLabelText("reportConstraintsLabel"), {
      target: { value: "- 新约束" },
    });
    fireEvent.click(view.getByRole("button", { name: "reportSave" }));
    await settle();
    const afterConstraints = postBodies()[1]?.prompts as { daily: string };
    expect(afterConstraints.daily).toContain("【硬性约束（违背将视为严重错误）】\n- 新约束");
    expect(afterConstraints.daily).toContain("【撰写结构（按顺序）】\n新结构一\n新结构二");
  });

  it("非标准模板回退整体 textarea（不丢文本）；恢复默认回填默认模板", async () => {
    installFetch({
      config: configWith({
        prompts: { daily: "plain raw prompt", weekly: "raw-w", monthly: "raw-m" },
      }),
      modelsByProvider: {},
      promptDefaults: { daily: "默认原始模板", weekly: "默认周", monthly: "默认月" },
    });
    const view = renderReport();
    await settle();

    expect(view.container.textContent).toContain("reportPromptRawHint");
    expect(view.container.textContent).toContain("reportBudgetLabel —reportConstraintCount:n=0");
    expect(view.queryByLabelText("reportGoalLabel")).toBeNull();
    const raw = view.getByDisplayValue("plain raw prompt") as HTMLTextAreaElement;
    fireEvent.change(raw, { target: { value: "edited raw prompt" } });
    expect(dirtyScopes(view)).toEqual(["dou-reportHead", "dou-reportSectionHead"]);
    fireEvent.click(view.getByRole("button", { name: "reportSave" }));
    await settle();
    expect((postBodies()[0]?.prompts as { daily: string }).daily).toBe("edited raw prompt");

    fireEvent.click(view.getByRole("button", { name: "reportPromptReset" }));
    expect((view.getByDisplayValue("默认原始模板") as HTMLTextAreaElement).value).toBe(
      "默认原始模板",
    );
    fireEvent.click(view.getByRole("button", { name: "reportSave" }));
    await settle();
    expect((postBodies()[1]?.prompts as { daily: string }).daily).toBe("默认原始模板");
  });

  it("promptDefaults 为 null：无恢复默认按钮", async () => {
    installFetch({
      config: configWith({
        prompts: { daily: "plain raw prompt", weekly: "raw-w", monthly: "raw-m" },
      }),
      modelsByProvider: {},
      promptDefaults: null,
    });
    const view = renderReport();
    await settle();
    expect(view.queryByRole("button", { name: "reportPromptReset" })).toBeNull();
  });

  it("周期 tab 切换：编辑器文本/摘要随 tab 变，月报显示弱模型提示", async () => {
    installFetch({
      config: configWith({
        prompts: { daily: "daily raw", weekly: "weekly raw", monthly: "monthly raw" },
      }),
      modelsByProvider: {},
    });
    const view = renderReport();
    await settle();

    const promptGroup = view.getByRole("group", { name: "reportPrompt" });
    const tabButtons = Array.from(promptGroup.querySelectorAll("button"));
    expect(tabButtons.map((b) => b.textContent)).toEqual([
      "reportPeriodDaily",
      "reportPeriodWeekly",
      "reportPeriodMonthly",
    ]);
    expect(view.container.textContent).not.toContain("reportWeakModelNote");
    expect((view.getByDisplayValue("daily raw") as HTMLTextAreaElement).value).toBe("daily raw");

    fireEvent.click(tabButtons[1]!);
    expect(view.queryByDisplayValue("daily raw")).toBeNull();
    expect((view.getByDisplayValue("weekly raw") as HTMLTextAreaElement).value).toBe("weekly raw");
    expect(summaryOfSection(view, "reportSectionPrompts")).toContain("reportPeriodWeekly");

    fireEvent.click(tabButtons[2]!);
    expect(view.queryByDisplayValue("weekly raw")).toBeNull();
    expect((view.getByDisplayValue("monthly raw") as HTMLTextAreaElement).value).toBe(
      "monthly raw",
    );
    expect(view.container.textContent).toContain("reportWeakModelNote");
    expect(summaryOfSection(view, "reportSectionPrompts")).toContain("reportPeriodMonthly");
  });
});

describe("调度区编辑：逐字段写回、摘要与周末起点/月内日边界", () => {
  async function openSchedule(): Promise<ReturnType<typeof render>> {
    installFetch({ config: BASE_CONFIG, modelsByProvider: {} });
    const view = renderReport();
    await settle();
    fireEvent.click(sectionHead(view, "reportSectionSchedule"));
    await settle();
    return view;
  }

  it("默认收起；展开后启用开关/时间/周起点/月内日可见，摘要区分启用与关闭", async () => {
    installFetch({ config: BASE_CONFIG, modelsByProvider: {} });
    const view = renderReport();
    await settle();
    const head = sectionHead(view, "reportSectionSchedule");
    expect(head.getAttribute("aria-expanded")).toBe("false");
    expect(summaryOfSection(view, "reportSectionSchedule")).toBe(
      "reportPeriodDaily 08:00 · reportPeriodWeekly reportSectionOff · reportPeriodMonthly reportSectionOff",
    );
    fireEvent.click(head);
    await settle();
    expect(sectionHead(view, "reportSectionSchedule").getAttribute("aria-expanded")).toBe("true");

    const dailyTime = view.getByLabelText("reportPeriodDaily reportTime") as HTMLInputElement;
    expect(dailyTime.disabled).toBe(false);
    expect(dailyTime.value).toBe("08:00");
    expect(
      (view.getByLabelText("reportPeriodWeekly reportTime") as HTMLInputElement).disabled,
    ).toBe(true);
    expect((view.getByLabelText("reportPeriodWeekly reportTime") as HTMLInputElement).value).toBe(
      "09:00",
    );
    expect((view.getByLabelText("reportWeekStartsOn") as HTMLSelectElement).disabled).toBe(true);
    expect((view.getByLabelText("reportDayOfMonth") as HTMLInputElement).disabled).toBe(true);
  });

  it("切换启用与时刻/周起点/月内日：摘要更新、脏标记与保存载荷同步", async () => {
    const view = await openSchedule();
    const dailyCheck = view.getByLabelText("reportPeriodDaily") as HTMLInputElement;
    const weeklyCheck = view.getByLabelText("reportPeriodWeekly") as HTMLInputElement;
    const monthlyCheck = view.getByLabelText("reportPeriodMonthly") as HTMLInputElement;
    expect(dailyCheck.checked).toBe(true);
    expect(weeklyCheck.checked).toBe(false);
    expect(monthlyCheck.checked).toBe(false);

    fireEvent.click(weeklyCheck);
    expect((view.getByLabelText("reportWeekStartsOn") as HTMLSelectElement).disabled).toBe(false);
    expect(
      (view.getByLabelText("reportPeriodWeekly reportTime") as HTMLInputElement).disabled,
    ).toBe(false);
    expect(dirtyScopes(view)).toEqual(["dou-reportHead", "dou-reportSectionHead"]);
    expect(summaryOfSection(view, "reportSectionSchedule")).toBe(
      "reportPeriodDaily 08:00 · reportPeriodWeekly 09:00 · reportPeriodMonthly reportSectionOff",
    );
    fireEvent.change(view.getByLabelText("reportWeekStartsOn"), { target: { value: "1" } });
    fireEvent.change(view.getByLabelText("reportWeekStartsOn"), { target: { value: "0" } });
    fireEvent.change(view.getByLabelText("reportPeriodWeekly reportTime"), {
      target: { value: "09:30" },
    });
    fireEvent.change(view.getByLabelText("reportPeriodDaily reportTime"), {
      target: { value: "08:15" },
    });

    fireEvent.click(monthlyCheck);
    expect((view.getByLabelText("reportDayOfMonth") as HTMLInputElement).disabled).toBe(false);
    fireEvent.change(view.getByLabelText("reportDayOfMonth"), { target: { value: "15" } });
    fireEvent.click(view.getByRole("button", { name: "reportSave" }));
    await settle();
    expect(dirtyScopes(view)).toEqual([]);
    const saved = postBodies()[0] as Record<string, unknown>;
    expect(saved.daily).toEqual({ enabled: true, time: "08:15" });
    expect(saved.weekly).toEqual({ enabled: true, time: "09:30", weekStartsOn: 0 });
    expect(saved.monthly).toEqual({ enabled: true, time: "10:00", dayOfMonth: 15 });
  });

  it("月内日输入非整数时不写坏 draft（保持上次整数）", async () => {
    const view = await openSchedule();
    fireEvent.click(view.getByLabelText("reportPeriodMonthly"));
    const dayInput = view.getByLabelText("reportDayOfMonth") as HTMLInputElement;
    fireEvent.change(dayInput, { target: { value: "12" } });
    expect(dayInput.value).toBe("12");
    fireEvent.change(dayInput, { target: { value: "12.5" } });
    expect(dayInput.value).toBe("12");
  });
});

describe("路由与范围区：provider 默认回退、模型候选兜底、目录多选", () => {
  it("provider 候选项名称为空/缺失时显示 id 本身", async () => {
    installFetch({
      config: BASE_CONFIG,
      providers: [{ id: "vendor-a" }, { id: "vendor-x", name: "" }],
      modelsByProvider: {},
    });
    const view = renderReport();
    await settle();
    const select = view.getByLabelText("reportProvider") as HTMLSelectElement;
    expect(Array.from(select.options, (o) => [o.value, o.textContent])).toEqual([
      ["", "reportProviderDefault"],
      ["vendor-a", "vendor-a"],
      ["vendor-x", "vendor-x"],
    ]);
  });

  it("provider 为空串时按候选首项派生模型查询；model 为空不发 exact-model 查询", async () => {
    installFetch({
      config: configWith({ provider: "", model: "" }),
      providers: [{ id: "vendor-a", name: "Vendor A" }],
      modelsByProvider: { "vendor-a": [{ id: "m1", name: "M1" }] },
    });
    const view = renderReport();
    await settle();
    const modelCalls = calls.filter((c) => c.url.includes("/report-models"));
    expect(modelCalls.map((c) => c.url)).toEqual([
      "/api/dsh-provider-usage/report-models?provider=vendor-a",
    ]);
    const select = view.getByLabelText("reportModel") as HTMLSelectElement;
    expect(Array.from(select.options, (o) => [o.value, o.textContent])).toEqual([
      ["", "reportModelDefault"],
      ["m1", "M1 (m1)"],
    ]);
  });

  it("无 provider 候选时不请求模型列表，模型降级为手填 + 回退提示", async () => {
    installFetch({
      config: configWith({ provider: "", model: "" }),
      providers: [],
      modelsByProvider: {},
    });
    const view = renderReport();
    await settle();
    expect(calls.filter((c) => c.url.includes("/report-models"))).toHaveLength(0);
    expect(view.container.textContent).toContain("reportModelFallback");
    const input = view.getByPlaceholderText("reportModelHint") as HTMLInputElement;
    expect(input.value).toBe("");
    expect((view.getByLabelText("reportReasoningEffort") as HTMLSelectElement).disabled).toBe(true);
  });

  it("模型候选列表为空/失败时降级手填并保留草稿值；改手填值保存回写", async () => {
    installFetch({
      config: configWith({ provider: "vendor-a", model: "vendor-a::kept" }),
      modelsByProvider: { "vendor-a": [] },
    });
    const view = renderReport();
    await settle();
    const input = view.getByPlaceholderText("reportModelHint") as HTMLInputElement;
    expect(input.value).toBe("vendor-a::kept");
    expect(view.container.textContent).toContain("reportModelFallback");
    fireEvent.change(input, { target: { value: "vendor-a::typed" } });
    fireEvent.click(view.getByRole("button", { name: "reportSave" }));
    await settle();
    expect(postBodies()[0]?.model).toBe("vendor-a::typed");

    cleanup();
    calls = [];
    installFetch({
      config: configWith({ provider: "vendor-a", model: "vendor-a::kept" }),
      modelsByProvider: { "vendor-a": [{ id: "m1" }] },
      modelsListReply: { reject: new Error("models down") },
    });
    const failed = renderReport();
    await settle();
    const failedInput = failed.getByPlaceholderText("reportModelHint") as HTMLInputElement;
    expect(failedInput.value).toBe("vendor-a::kept");
    expect(failed.container.textContent).not.toContain("reportModelFallback");
  });

  it("已配置模型不在候选中：保留旧值兜底项，改选后兜底项消失且回写新值", async () => {
    installFetch({
      config: configWith({ provider: "vendor-a", model: "stale::model" }),
      modelsByProvider: {
        "vendor-a": [{ id: "m1" }, { id: "m2", name: "" }],
      },
      providers: [{ id: "vendor-a", name: "Vendor A" }],
    });
    const view = renderReport();
    await settle();
    const select = view.getByLabelText("reportModel") as HTMLSelectElement;
    expect(select.value).toBe("stale::model");
    expect(Array.from(select.options, (o) => [o.value, o.textContent])).toEqual([
      ["", "reportModelDefault"],
      ["stale::model", "reportModelKept:v=stale::model"],
      ["m1", "m1"],
      ["m2", "m2"],
    ]);

    fireEvent.change(select, { target: { value: "" } });
    const next = view.getByLabelText("reportModel") as HTMLSelectElement;
    expect(Array.from(next.options, (o) => o.value)).toEqual(["", "m1", "m2"]);
    fireEvent.click(view.getByRole("button", { name: "reportSave" }));
    await settle();
    expect(postBodies()[0]?.model).toBe("");
  });

  it("exact-model 能力查询失败：显示能力错误提示且档位下拉禁用", async () => {
    installFetch({
      config: configWith({ provider: "vendor-a", model: "vendor-a::m1" }),
      modelsByProvider: { "vendor-a": [{ id: "vendor-a::m1" }] },
      selectedModelReply: { reject: new Error("capability down") },
    });
    const view = renderReport();
    await settle();
    const effort = view.getByLabelText("reportReasoningEffort") as HTMLSelectElement;
    expect(effort.disabled).toBe(true);
    expect(view.getAllByText("reportReasoningCapabilityError")).toHaveLength(1);
    expect(Array.from(effort.options).map((option) => option.value)).toEqual([""]);
  });

  it("目录候选加载：去重/异常值归未识别；全选/清空/单勾切换与保存载荷一致", async () => {
    installFetch({
      config: BASE_CONFIG,
      dirs: [
        { dir: "alpha" },
        { dir: "beta" },
        { dir: "alpha" },
        { dir: null },
        { dir: "" },
        { dir: "(unidentified)" },
      ],
      modelsByProvider: {},
    });
    const view = renderReport();
    await settle();

    const dirBoxes = () =>
      Array.from(
        view.container.querySelectorAll<HTMLInputElement>(
          ".dou-reportDirList input[type=checkbox]",
        ),
      );
    expect(dirBoxes()).toHaveLength(3);
    const labels = Array.from(
      view.container.querySelectorAll(".dou-reportDirItem"),
      (el) => el.textContent,
    );
    expect(labels).toEqual(["alpha", "beta", "trendDirUnidentified"]);
    const unidLabel = Array.from(view.container.querySelectorAll(".dou-reportDirItem")).find(
      (el) => el.textContent === "trendDirUnidentified",
    );
    expect(unidLabel?.getAttribute("title")).toBe("trendDirUnidentifiedNote");
    const alphaLabel = Array.from(view.container.querySelectorAll(".dou-reportDirItem")).find(
      (el) => el.textContent === "alpha",
    );
    expect(alphaLabel?.getAttribute("title")).toBeNull();
    expect(view.container.textContent).toContain("reportDirectoriesHintAll");
    expect((view.getByLabelText("reportDirectoriesAll") as HTMLInputElement).checked).toBe(true);

    fireEvent.click(view.getByRole("button", { name: "reportDirectoriesSelectAll" }));
    expect(dirBoxes().map((b) => b.checked)).toEqual([true, true, true]);
    expect(summaryOfSection(view, "reportSectionRouting")).toContain("reportSummaryNDirs:n=3");
    expect(view.container.textContent).toContain("reportDirectoriesHintScoped");
    expect(dirtyScopes(view)).toEqual(["dou-reportHead", "dou-reportSectionHead"]);
    fireEvent.click(view.getByRole("button", { name: "reportSave" }));
    await settle();
    expect(postBodies()[0]?.directories).toEqual(["alpha", "beta", "(unidentified)"]);

    fireEvent.click(view.getByRole("button", { name: "reportDirectoriesClear" }));
    expect(dirBoxes().map((b) => b.checked)).toEqual([false, false, false]);
    expect(view.container.textContent).toContain("reportDirectoriesHintAll");

    fireEvent.click(view.getByLabelText("alpha"));
    expect(dirBoxes().map((b) => b.checked)).toEqual([true, false, false]);
    fireEvent.click(view.getByRole("button", { name: "reportSave" }));
    await settle();
    expect(postBodies()[1]?.directories).toEqual(["alpha"]);

    fireEvent.click(view.getByLabelText("alpha"));
    expect(dirBoxes().map((b) => b.checked)).toEqual([false, false, false]);
  });

  it("目录候选为空：全部复选框禁用、无全选/清空按钮、提示空候选", async () => {
    installFetch({ config: BASE_CONFIG, dirs: [], modelsByProvider: {} });
    const view = renderReport();
    await settle();
    const all = view.getByLabelText("reportDirectoriesAll") as HTMLInputElement;
    expect(all.disabled).toBe(true);
    expect(view.container.textContent).toContain("reportDirectoriesEmpty");
    expect(view.queryByRole("button", { name: "reportDirectoriesSelectAll" })).toBeNull();
    expect(view.queryByRole("button", { name: "reportDirectoriesClear" })).toBeNull();
  });

  it("已保存目录不在候选中：兜底项保留旧值且可取消勾选", async () => {
    installFetch({
      config: configWith({ directories: ["old-dir"] }),
      dirs: [{ dir: "alpha" }],
      modelsByProvider: {},
    });
    const view = renderReport();
    await settle();
    const items = () =>
      Array.from(view.container.querySelectorAll(".dou-reportDirItem"), (el) => el.textContent);
    const boxes = () =>
      Array.from(
        view.container.querySelectorAll<HTMLInputElement>(
          ".dou-reportDirList input[type=checkbox]",
        ),
      );
    const allChecked = () =>
      (view.getByLabelText("reportDirectoriesAll") as HTMLInputElement).checked;

    expect(items()).toEqual(["alpha", "old-dir"]);
    expect((view.getByLabelText("old-dir") as HTMLInputElement).checked).toBe(true);
    expect(allChecked()).toBe(false);
    expect(boxes().map((b) => b.checked)).toEqual([false, true]);

    // 取消兜底项 → 已保存值清空，兜底项随引用消失，回到「全部目录」
    fireEvent.click(view.getByLabelText("old-dir"));
    expect(items()).toEqual(["alpha"]);
    expect(boxes().map((b) => b.checked)).toEqual([false]);
    expect(allChecked()).toBe(true);

    // 单独勾选候选目录 → 收窄范围，全选未选中
    fireEvent.click(view.getByLabelText("alpha"));
    expect(boxes().map((b) => b.checked)).toEqual([true]);
    expect(allChecked()).toBe(false);

    // 重新选中「全部目录」→ 清空范围，不再带回旧兜底项
    fireEvent.click(view.getByLabelText("reportDirectoriesAll"));
    expect(items()).toEqual(["alpha"]);
    expect(boxes().map((b) => b.checked)).toEqual([false]);
    expect(allChecked()).toBe(true);
  });

  it("推送开关切换：脏标记与保存载荷同步；保存后 saved 标记在下次编辑清除", async () => {
    installFetch({ config: BASE_CONFIG, modelsByProvider: {} });
    const view = renderReport();
    await settle();
    const push = view.getByLabelText("reportPush") as HTMLInputElement;
    expect(push.checked).toBe(false);
    fireEvent.click(push);
    expect(dirtyScopes(view)).toEqual(["dou-reportHead", "dou-reportSectionHead"]);
    fireEvent.click(view.getByRole("button", { name: "reportSave" }));
    await settle();
    expect(postBodies()[0]?.push).toEqual({ enabled: true });
    expect(view.container.textContent).toContain("reportSaved");

    fireEvent.change(view.getByLabelText("reportProvider"), { target: { value: "vendor-b" } });
    expect(view.container.textContent).not.toContain("reportSaved");
    expect(dirtyScopes(view)).toEqual(["dou-reportHead", "dou-reportSectionHead"]);
  });
});

describe("头部折叠/保存失败与配置加载失败", () => {
  it("全部收起/全部展开切换四个折叠区并保留摘要", async () => {
    installFetch({ config: BASE_CONFIG, modelsByProvider: {} });
    const view = renderReport();
    await settle();
    const expanded = () =>
      Array.from(
        view.container.querySelectorAll<HTMLButtonElement>(".dou-reportSectionHead"),
        (b) => b.getAttribute("aria-expanded"),
      );
    expect(expanded()).toEqual(["false", "true", "true", "false"]);
    expect(view.container.querySelectorAll(".dou-reportSectionBody")).toHaveLength(2);

    fireEvent.click(view.getByRole("button", { name: "reportCollapseAll" }));
    expect(expanded()).toEqual(["false", "false", "false", "false"]);
    expect(view.container.querySelectorAll(".dou-reportSectionBody")).toHaveLength(0);
    expect(summaryOfSection(view, "reportSectionRouting")).toBe(
      "vendor-a · reportModelDefault · reportDirectoriesAll",
    );

    fireEvent.click(view.getByRole("button", { name: "reportExpandAll" }));
    expect(expanded()).toEqual(["true", "true", "true", "true"]);
    expect(view.container.querySelectorAll(".dou-reportSectionBody")).toHaveLength(4);
  });

  it("保存失败（HTTP 500）显示 reportSaveFail 并保留脏标记；日志记录错误", async () => {
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]): void => {
      warnings.push(args.map((a) => String(a)).join(" "));
    };
    try {
      installFetch({
        config: BASE_CONFIG,
        modelsByProvider: {},
        saveReply: { status: 500, body: { ok: false, error: "boom" } },
      });
      const view = renderReport();
      await settle();
      fireEvent.change(view.getByLabelText("reportProvider"), { target: { value: "vendor-b" } });
      fireEvent.click(view.getByRole("button", { name: "reportSave" }));
      await settle();
      expect(view.container.textContent).toContain("reportSaveFail:msg=HTTP error");
      expect(dirtyScopes(view)).toEqual(["dou-reportHead", "dou-reportSectionHead"]);
      expect((view.getByRole("button", { name: "reportSave" }) as HTMLButtonElement).disabled).toBe(
        false,
      );
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("boom");
    } finally {
      console.warn = originalWarn;
    }
  });

  it("保存响应 200 但缺 config 同样判失败（不误报 saved）", async () => {
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]): void => {
      warnings.push(args.map((a) => String(a)).join(" "));
    };
    try {
      installFetch({
        config: BASE_CONFIG,
        modelsByProvider: {},
        saveReply: { body: { ok: true } },
      });
      const view = renderReport();
      await settle();
      fireEvent.click(view.getByRole("button", { name: "reportSave" }));
      await settle();
      expect(view.container.textContent).toContain("reportSaveFail:msg=HTTP error");
      expect(view.container.textContent).not.toContain("reportSaved");
      expect(warnings[0]).toContain("HTTP 200");
    } finally {
      console.warn = originalWarn;
    }
  });

  it("配置加载 HTTP 失败与网络拒绝：渲染 reportFetchFail、无保存/配置区", async () => {
    installFetch({
      config: BASE_CONFIG,
      modelsByProvider: {},
      configGet: { status: 500, body: { ok: false } },
    });
    const view = renderReport();
    await settle();
    expect(view.getByText("reportFetchFail").textContent).toBe("reportFetchFail");
    expect(view.queryByRole("button", { name: "reportSave" })).toBeNull();
    expect(sectionHead(view, "reportSectionGenerate").getAttribute("aria-expanded")).toBe("false");

    cleanup();
    calls = [];
    installFetch({
      config: BASE_CONFIG,
      modelsByProvider: {},
      configGet: { reject: new Error("down") },
    });
    const view2 = renderReport();
    await settle();
    expect(view2.getByText("reportFetchFail").textContent).toBe("reportFetchFail");
  });

  it("配置响应缺 config：不标错、不显示可保存区块（generate 区仍在）", async () => {
    installFetch({
      config: BASE_CONFIG,
      modelsByProvider: {},
      configGet: { body: { ok: true, providers: [{ id: "vendor-a" }], dirs: [] } },
    });
    const view = renderReport();
    await settle();
    expect(view.queryByText("reportFetchFail")).toBeNull();
    expect(view.queryByRole("button", { name: "reportSave" })).toBeNull();
    expect(view.container.querySelector(".dou-reportSections")).toBeNull();
    expect(sectionHead(view, "reportSectionGenerate").getAttribute("aria-expanded")).toBe("false");
  });
});

describe("手动生成：即时/轮询终态、错误兜底、瞬态重试与卸载保护", () => {
  it("生成区折叠头带周期/force 摘要；空窗口即时提示 reportNoData 不跳转", async () => {
    const generated: unknown[] = [];
    installFetch({
      config: BASE_CONFIG,
      modelsByProvider: {},
      generate: {
        post: {
          body: { ok: true, meta: { ...COMPLETE_META, noData: true } },
          status: 200,
        },
        statuses: [],
      },
    });
    const view = renderReport((meta) => generated.push(meta));
    await settle();
    expect(summaryOfSection(view, "reportSectionGenerate")).toBe(
      "reportPeriodDaily · reportNoForceShort",
    );
    await openGenerateSection(view);
    const period = view.getByLabelText("reportPeriodSelect") as HTMLSelectElement;
    expect(Array.from(period.options, (o) => [o.value, o.textContent])).toEqual([
      ["daily", "reportPeriodDaily"],
      ["weekly", "reportPeriodWeekly"],
      ["monthly", "reportPeriodMonthly"],
    ]);
    fireEvent.change(period, { target: { value: "monthly" } });
    fireEvent.click(view.getByLabelText("reportForceRegen"));
    expect(summaryOfSection(view, "reportSectionGenerate")).toBe(
      "reportPeriodMonthly · reportForceShort",
    );
    fireEvent.click(view.getByRole("button", { name: "reportGenerate" }));
    await settle();
    expect(postBodies()).toEqual([{ period: "monthly", force: true }]);
    expect(view.getByText("reportNoData").className).toBe("dou-reportGenNotice");
    expect(generated).toEqual([]);
    expect(view.queryByText("reportRetryHint")).toBeNull();
    expect(
      (view.getByRole("button", { name: "reportGenerate" }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it.each([
    ["HTTP 503 无 error 体", { status: 503, body: {} }, "reportGenerateFail:msg=HTTP 503"],
    [
      "200 但缺 meta/taskId",
      { status: 200, body: { ok: true } },
      "reportGenerateFail:msg=HTTP 200",
    ],
    ["网络拒绝（非 Error）", { reject: "boom-string" }, "reportGenerateFail:msg=boom-string"],
    [
      "网络拒绝（Error）",
      { reject: new Error("network down") },
      "reportGenerateFail:msg=network down",
    ],
  ] as const)("POST 生成失败：%s → 错误槽 + 重试提示", async (_label, post, expected) => {
    installFetch({
      config: BASE_CONFIG,
      modelsByProvider: {},
      generate: { post, statuses: [] },
    });
    const view = renderReport();
    await settle();
    await openGenerateSection(view);
    fireEvent.click(view.getByRole("button", { name: "reportGenerate" }));
    await settle();
    const failure = view.container.querySelector(".dou-reportGenError");
    expect(failure?.textContent).toBe(expected);
    expect(view.getAllByText("reportRetryHint")).toHaveLength(1);
    expect(view.queryByRole("status")).toBeNull();
    expect(
      (view.getByRole("button", { name: "reportGenerate" }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it("轮询 404（任务已被 TTL 修剪）转正向提示 reportStillGenerating", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const generated: unknown[] = [];
    installFetch({
      config: BASE_CONFIG,
      modelsByProvider: {},
      generate: {
        post: { body: { ok: true, taskId: "task-404" }, status: 202 },
        statuses: [{ status: 404, body: { ok: false } }],
      },
    });
    const view = renderReport((meta) => generated.push(meta));
    await settle();
    await openGenerateSection(view);
    fireEvent.click(view.getByRole("button", { name: "reportGenerate" }));
    await settle();
    await runPoll(1_000);
    expect(view.getByText("reportStillGenerating").className).toBe("dou-reportGenNotice");
    expect(generated).toEqual([]);
    expect(view.queryByText("reportRetryHint")).toBeNull();
    expect(
      (view.getByRole("button", { name: "reportGenerate" }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it.each([
    ["状态非 ok（HTTP 500）", { status: 500, body: {} }, "reportGenerateFail:msg=HTTP 500"],
    [
      "done 但缺 meta",
      { body: { ok: true, status: "done" } },
      "reportGenerateFail:msg=bad-task-result",
    ],
    [
      "failed 无 error 文案",
      { body: { ok: true, status: "failed" } },
      "reportGenerateFail:msg=生成失败",
    ],
    [
      "非瞬态 DOMException",
      { reject: new DOMException("notfound", "NotFoundError") },
      "reportGenerateFail:msg=notfound",
    ],
    ["非瞬态普通 Error", { reject: new Error("plain boom") }, "reportGenerateFail:msg=plain boom"],
  ] as const)("轮询单轮失败：%s → 错误槽", async (_label, statusReply, expected) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    installFetch({
      config: BASE_CONFIG,
      modelsByProvider: {},
      generate: {
        post: { body: { ok: true, taskId: "task-err" }, status: 202 },
        statuses: [statusReply],
      },
    });
    const view = renderReport();
    await settle();
    await openGenerateSection(view);
    fireEvent.click(view.getByRole("button", { name: "reportGenerate" }));
    await settle();
    await runPoll(1_000);
    expect(view.container.querySelector(".dou-reportGenError")?.textContent).toBe(expected);
    expect(
      (view.getByRole("button", { name: "reportGenerate" }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it.each([
    ["TypeError 断网", () => new TypeError("fetch failed")],
    ["AbortError", () => new DOMException("aborted", "AbortError")],
    ["TimeoutError", () => new DOMException("timed out", "TimeoutError")],
  ] as const)("轮询瞬态错误 %s：退避续轮并在 done 落地回调", async (_label, makeError) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const generated: unknown[] = [];
    installFetch({
      config: BASE_CONFIG,
      modelsByProvider: {},
      generate: {
        post: { body: { ok: true, taskId: "task-transient" }, status: 202 },
        statuses: [
          { reject: makeError() },
          { body: { ok: true, status: "done", meta: COMPLETE_META } },
        ],
      },
    });
    const view = renderReport((meta) => generated.push(meta));
    await settle();
    await openGenerateSection(view);
    fireEvent.click(view.getByRole("button", { name: "reportGenerate" }));
    await settle();

    await runPoll(1_000);
    expect(generated).toEqual([]);
    expect(
      (view.getByRole("button", { name: "reportGenerating" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    await runPoll(2_000);
    expect(generated).toEqual([COMPLETE_META]);
    expect(view.queryByRole("status")).toBeNull();
    expect(calls.filter((call) => call.url.includes("/reports/generate/status"))).toHaveLength(2);
  });

  it("轮询 done 带 noData / reused：只留提示，不触发跳转回调", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const generated: unknown[] = [];
    installFetch({
      config: BASE_CONFIG,
      modelsByProvider: {},
      generate: {
        post: { body: { ok: true, taskId: "task-nodata" }, status: 202 },
        statuses: [
          { body: { ok: true, status: "done", meta: { ...COMPLETE_META, noData: true } } },
        ],
      },
    });
    const view = renderReport((meta) => generated.push(meta));
    await settle();
    await openGenerateSection(view);
    fireEvent.click(view.getByRole("button", { name: "reportGenerate" }));
    await settle();
    await runPoll(1_000);
    expect(view.getByText("reportNoData").className).toBe("dou-reportGenNotice");
    expect(generated).toEqual([]);

    cleanup();
    calls = [];
    installFetch({
      config: BASE_CONFIG,
      modelsByProvider: {},
      generate: {
        post: { body: { ok: true, taskId: "task-reused" }, status: 202 },
        statuses: [{ body: { ok: true, status: "done", meta: COMPLETE_META, reused: true } }],
      },
    });
    const reusedView = renderReport((meta) => generated.push(meta));
    await settle();
    await openGenerateSection(reusedView);
    fireEvent.click(reusedView.getByRole("button", { name: "reportGenerate" }));
    await settle();
    await runPoll(1_000);
    expect(reusedView.getByText("reportReused").className).toBe("dou-reportGenNotice");
    expect(generated).toEqual([]);
  });

  it("轮询 25 轮仍在进行：转 reportStillGenerating，不报错、按钮恢复", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const generated: unknown[] = [];
    installFetch({
      config: BASE_CONFIG,
      modelsByProvider: {},
      generate: {
        post: { body: { ok: true, taskId: "task-timeout" }, status: 202 },
        statuses: Array.from({ length: 25 }, () => ({
          body: { ok: true, status: "running" },
        })),
      },
    });
    const view = renderReport((meta) => generated.push(meta));
    await settle();
    await openGenerateSection(view);
    fireEvent.click(view.getByRole("button", { name: "reportGenerate" }));
    await settle();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });
    await settle();
    expect(view.getByText("reportStillGenerating").className).toBe("dou-reportGenNotice");
    expect(generated).toEqual([]);
    expect(view.queryByText("reportRetryHint")).toBeNull();
    expect(calls.filter((call) => call.url.includes("/reports/generate/status"))).toHaveLength(25);
    expect(
      (view.getByRole("button", { name: "reportGenerate" }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it("轮询期间卸载：不再发起后续状态请求与回调", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const generated: unknown[] = [];
    installFetch({
      config: BASE_CONFIG,
      modelsByProvider: {},
      generate: {
        post: { body: { ok: true, taskId: "task-unmount" }, status: 202 },
        statuses: [{ body: { ok: true, status: "done", meta: COMPLETE_META } }],
      },
    });
    const view = renderReport((meta) => generated.push(meta));
    await settle();
    await openGenerateSection(view);
    fireEvent.click(view.getByRole("button", { name: "reportGenerate" }));
    await settle();
    view.unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_000);
    });
    await settle();
    expect(calls.filter((call) => call.url.includes("/reports/generate/status"))).toHaveLength(0);
    expect(generated).toEqual([]);
  });
});

describe("配置加载/保存响应形状与失败诊断补充", () => {
  it("保存网络拒绝非 Error：显示 reportSaveFail、日志保留字符串原值", async () => {
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]): void => {
      warnings.push(args.map((a) => String(a)).join(" "));
    };
    try {
      installFetch({
        config: BASE_CONFIG,
        modelsByProvider: {},
        saveReply: { reject: "save-string-error" },
      });
      const view = renderReport();
      await settle();
      fireEvent.click(view.getByRole("button", { name: "reportSave" }));
      await settle();
      expect(view.container.textContent).toContain("reportSaveFail:msg=HTTP error");
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("save-string-error");
    } finally {
      console.warn = originalWarn;
    }
  });

  it("配置响应缺可选项（providers/dirs/promptDefaults）：仍渲染配置区且降级为空候选", async () => {
    installFetch({
      config: BASE_CONFIG,
      modelsByProvider: {},
      configGet: { body: { ok: true, config: BASE_CONFIG } },
    });
    const view = renderReport();
    await settle();
    expect(view.queryByText("reportFetchFail")).toBeNull();
    expect((view.getByRole("button", { name: "reportSave" }) as HTMLButtonElement).disabled).toBe(
      false,
    );
    const provider = view.getByLabelText("reportProvider") as HTMLSelectElement;
    expect(Array.from(provider.options, (o) => o.value)).toEqual([""]);
    expect(view.container.textContent).toContain("reportDirectoriesEmpty");
    expect(view.queryByRole("button", { name: "reportPromptReset" })).toBeNull();
    // 配置响应缺 providers 时仍按 config.provider 拉模型候选（降级为空候选，不阻断配置区渲染）。
    expect(calls.filter((c) => c.url.includes("/report-models")).map((c) => c.url)).toEqual([
      "/api/dsh-provider-usage/report-models?provider=vendor-a",
    ]);
  });

  it("模型列表响应 ok:false：按失败降级手填且不显示模型回退提示", async () => {
    installFetch({
      config: configWith({ provider: "vendor-a", model: "vendor-a::m1" }),
      modelsByProvider: { "vendor-a": [{ id: "m1" }] },
      modelsListReply: { body: { ok: false, models: [{ id: "m1" }] } },
    });
    const view = renderReport();
    await settle();
    const input = view.getByPlaceholderText("reportModelHint") as HTMLInputElement;
    expect(input.value).toBe("vendor-a::m1");
    expect(view.container.textContent).not.toContain("reportModelFallback");
  });
});
