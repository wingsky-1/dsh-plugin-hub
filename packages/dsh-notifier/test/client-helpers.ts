/**
 * dsh-notifier — 客户端判据共用的测试支撑（支撑模块：不入任何层、不计 --min）。
 *
 * 为什么单开一个文件而不是上提 test/helpers.ts：那份是包级夹具（宿主/服务端面），这段替身只服务
 * 客户端判据——支撑面越长，改它要读的文件越多（.dsh/skills/dsh-plugin-hub-testing §3）。
 * 为什么值得共用：它编码的是**宿主 locale 服务的契约**（key 查不到就回落 key 本体、`{name}` 插值），
 * 不是某个用例的局部意图。两处各写一份时，一边改了插值语义，另一边就悄悄在测另一个东西。
 */
import type { NotifierLocaleKey } from "../src/client/locales.ts";
import { en, zh } from "../src/client/locales.ts";

/** 官方向翻译函数的最薄替身：`{name}` 插值 zh 字典（省略的只有 locale 服务的注册面）。
 * key 取宽 string 以适配 Translate 入参位；查不到的 key 回落 key 本体（与宿主契约一致）。 */
export function translateWithZh(key: string, params?: Record<string, unknown>): string {
  const template: string = Object.prototype.hasOwnProperty.call(zh, key)
    ? zh[key as NotifierLocaleKey]
    : key;
  return template.replace(/\{(\w+)\}/gu, (match, name: string) =>
    params !== undefined && Object.prototype.hasOwnProperty.call(params, name)
      ? String(params[name])
      : match,
  );
}

/** 英文替身：与 translateWithZh 同一契约，字典换 en（双语投影各跑各的字典）。 */
export function translateWithEn(key: string, params?: Record<string, unknown>): string {
  const template: string = Object.prototype.hasOwnProperty.call(en, key)
    ? en[key as NotifierLocaleKey]
    : key;
  return template.replace(/\{(\w+)\}/gu, (match, name: string) =>
    params !== undefined && Object.prototype.hasOwnProperty.call(params, name)
      ? String(params[name])
      : match,
  );
}

// ---- SettingsCard 离线行为测试共用夹具（供 client-dom 真实组件用例使用）----

import { act, fireEvent, render, type RenderResult } from "@testing-library/react";
import * as React from "react";
import { vi } from "vitest";

export interface RecordedFetch {
  readonly url: string;
  readonly method: string;
  readonly bodyText: string;
  readonly signal: AbortSignal | undefined;
  readonly atMs: number;
  readonly resolve: (res: Response) => void;
  readonly reject: (err: unknown) => void;
}

export interface TestHistoryItem {
  readonly ts: number;
  readonly kind: string;
  readonly title: string;
  readonly message: string;
  readonly testId?: string;
  readonly channels?: ReadonlyArray<{
    readonly channelId: string;
    readonly status: string;
    readonly reason?: unknown;
  }>;
}

export interface TestStatusEntry {
  readonly lastTs: number;
  readonly lastStatus: "ok" | "failed";
  readonly lastError?: unknown;
}

export const jsonResp = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export const mkTest = (
  ts: number,
  title: string,
  status: "ok" | "failed" | "skipped" = "ok",
  channelId = "browser",
  testId?: string,
): TestHistoryItem => ({
  ts,
  kind: "test",
  title,
  message: "测试消息",
  ...(testId === undefined ? {} : { testId }),
  channels: [{ channelId, status }],
});

const bindAbort = (signal: AbortSignal | undefined, reject: (e: unknown) => void): boolean => {
  if (!signal) return false;
  if (signal.aborted) {
    reject(new DOMException("Aborted", "AbortError"));
    return true;
  }
  signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), {
    once: true,
  });
  return false;
};

export interface TimelineEntry {
  readonly t: number;
  readonly event: string;
  readonly detail: string;
}

export class ControlledFetch {
  readonly calls: RecordedFetch[] = [];
  readonly timeline: TimelineEntry[] = [];
  historyAuto: TestHistoryItem[] = [];
  statusAuto: Record<string, TestStatusEntry> = {};
  channelsConfig: Array<Record<string, unknown>> = [
    { id: "browser", type: "browser", enabled: true, popup: true, sound: false },
  ];
  onHistory: ((req: RecordedFetch) => void) | null = null;
  onStatus: ((req: RecordedFetch) => void) | null = null;
  onPostTest: ((req: RecordedFetch) => void) | null = null;
  onDeleteHistory: ((req: RecordedFetch) => void) | null = null;
  statusReads = 0;

  count = (method: string, path: string): number =>
    this.calls.filter((c) => c.method === method && c.url === path).length;

  callsOf = (method: string, path: string): RecordedFetch[] =>
    this.calls.filter((c) => c.method === method && c.url === path);

  log(event: string, detail: string): void {
    this.timeline.push({ t: Date.now(), event, detail });
  }

  private readonly routes: Readonly<Record<string, (req: RecordedFetch) => void>> = {
    "GET /api/dsh-notifier/config": (r) =>
      r.resolve(
        jsonResp({
          ok: true,
          revision: 1,
          writable: true,
          user: {},
          effective: { channels: this.channelsConfig },
        }),
      ),
    "GET /api/dsh-notifier/history": (r) =>
      this.onHistory
        ? this.onHistory(r)
        : r.resolve(jsonResp({ ok: true, records: this.historyAuto.slice() })),
    "GET /api/dsh-notifier/status": (r) => {
      this.statusReads += 1;
      if (this.onStatus) this.onStatus(r);
      else r.resolve(jsonResp({ ok: true, channels: { ...this.statusAuto } }));
    },
    "GET /api/dsh-notifier/kinds": (r) => r.resolve(jsonResp({ ok: true, kinds: [] })),
    "GET /api/dsh-notifier/diagnostics": (r) =>
      r.resolve(jsonResp({ ok: true, capabilities: { host: null } })),
    "GET /api/dsh-notifier/health": (r) => r.resolve(jsonResp({ ok: true, platform: "win32" })),
    "POST /api/dsh-notifier/test": (r) =>
      this.onPostTest ? this.onPostTest(r) : r.resolve(jsonResp({ ok: true, sseConnections: 1 })),
    "DELETE /api/dsh-notifier/history": (r) => {
      if (this.onDeleteHistory) {
        this.onDeleteHistory(r);
        return;
      }
      this.historyAuto = [];
      r.resolve(jsonResp({ ok: true, removed: 0 }));
    },
  };

  readonly impl = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input.toString();
    const method = (init?.method ?? "GET").toUpperCase();
    const bodyText = typeof init?.body === "string" ? init.body : "";
    const signal = init?.signal ?? undefined;
    const atMs = Date.now();
    this.log("req", `${method} ${url}`);
    return new Promise<Response>((resolve, reject) => {
      const wrappedResolve = (res: Response): void => {
        this.log("res", `${method} ${url} -> ${res.status}`);
        resolve(res);
      };
      const req: RecordedFetch = {
        url,
        method,
        bodyText,
        signal,
        atMs,
        resolve: wrappedResolve,
        reject,
      };
      this.calls.push(req);
      if (bindAbort(signal, reject)) return;
      const h = this.routes[`${method} ${url}`];
      if (h) h(req);
      else wrappedResolve(jsonResp({ ok: true }));
    });
  };
}

export const flush = async (n = 12): Promise<void> => {
  for (let i = 0; i < n; i += 1) await Promise.resolve();
};

/** 按细粒度步长逐段推进假时钟至 targetMs，每次推进后排空微任务，避免一次跳过多轮轮询。 */
export const advanceStepwiseTo = async (targetMs: number, stepMs = 50): Promise<void> => {
  await act(async () => {
    const end = Date.now() + targetMs;
    while (Date.now() < end) {
      if (vi.getTimerCount() === 0) {
        vi.advanceTimersByTime(end - Date.now());
        await flush();
        break;
      }
      const delta = Math.min(stepMs, end - Date.now());
      vi.advanceTimersByTime(delta);
      await flush();
    }
  });
};

export const btn = (c: HTMLElement, text: string): HTMLButtonElement => {
  const el = Array.from(c.querySelectorAll("button")).find((b) =>
    (b.textContent ?? "").includes(text),
  );
  if (!el) throw new Error(`未找到按钮: ${text}`);
  return el;
};

export const items = (c: HTMLElement): string[] =>
  Array.from(c.querySelectorAll(".dn-set-historyItem")).map((el) => el.textContent ?? "");

export const toasts = (): string[] =>
  Array.from(document.body.querySelectorAll(".dn-toast")).map((el) => el.textContent ?? "");

export const clearToasts = (): void => {
  for (const node of document.body.querySelectorAll(".dn-toast")) node.remove();
};

export const clickAct = async (c: HTMLElement, text: string): Promise<void> => {
  await act(async () => {
    fireEvent.click(btn(c, text));
    await flush();
  });
};

export class ThisSensitiveLocale {
  private readonly dicts = new Map<
    string,
    { zh: Record<string, string>; en: Record<string, string> }
  >();
  private readonly bound = new Map<
    string,
    (key: string, params?: Record<string, unknown>) => string
  >();
  private readonly listeners = new Set<() => void>();
  private active: "zh" | "en" = "en";
  register(ns: string, dict: { zh: Record<string, string>; en: Record<string, string> }): void {
    this.dicts.set(ns, dict);
  }
  bind(ns: string): (key: string, params?: Record<string, unknown>) => string {
    let fn = this.bound.get(ns);
    if (fn === undefined) {
      fn = (key: string, params?: Record<string, unknown>) => this.translate(ns, key, params);
      this.bound.set(ns, fn);
    }
    return fn;
  }
  private translate(ns: string, key: string, params?: Record<string, unknown>): string {
    const dict = this.dicts.get(ns);
    if (dict === undefined) return key;
    const table = this.active === "zh" ? dict.zh : dict.en;
    const template = table[key] ?? key;
    if (params === undefined) return template;
    return template.replace(/\{(\w+)\}/gu, (raw, name: string) =>
      Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : raw,
    );
  }
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  getSnapshot(): number {
    return this.listeners.size;
  }
  setLocale(next: "zh" | "en"): void {
    this.active = next;
    const pending = [...this.listeners];
    for (const listener of pending) listener();
  }
}

export async function mountSettingsCard(
  applyFn: (ctx: {
    get: (name: string) => unknown;
    effect: (cb: () => () => void) => void;
  }) => void,
  disposers: Array<() => void>,
): Promise<RenderResult> {
  let renderer: (() => React.ReactElement) | null = null;
  const slots = {
    inject: (_n: string, fn: () => unknown) => fn(),
    register: (_m: unknown, fn: () => React.ReactElement) => {
      renderer = fn;
      return () => {};
    },
  };
  const localeService = new ThisSensitiveLocale();
  localeService.setLocale("zh");
  const effects: Array<() => void> = [];
  applyFn({
    get: (n: string) => (n === "locale" ? localeService : n === "slots" ? slots : undefined),
    effect: (cb: () => () => void) => {
      effects.push(cb());
    },
  });
  disposers.push(...effects);
  if (!renderer) throw new Error("SettingsCard 未注册");
  const view = render((renderer as () => React.ReactElement)());
  await act(async () => flush());
  return view;
}
