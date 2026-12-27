// @vitest-environment happy-dom
/**
 * dsh-provider-usage — 设置页共享片段（settings/shared.ts）行为判据。
 *
 * 守的事实：
 * - jsonGet 发 GET（Accept: application/json / no-store），成功返回 JSON 体；
 *   HTTP 非 2xx、fetch 拒绝与 JSON 解析失败都向上抛给调用方兜底（不吞错）；
 * - copyText 成功写剪贴板返回 true，缺失/拒绝一律静默返回 false。
 *
 * 离线纪律：fetch 与 navigator.clipboard 均为手写窄假件，无网络、无真实剪贴板、无时钟。
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  bindPlainLocale,
  bindTestLocale,
  jsonResponse,
  stubClipboard,
} from "./settings-test-utils.ts";

(globalThis as Record<string, unknown>).__DSH_ROUTES__ = undefined;
const { jsonGet, copyText } = await import("../../src/client/settings/shared.ts");

interface FetchCall {
  url: string;
  init: RequestInit | undefined;
}

const realFetch = globalThis.fetch;
let calls: FetchCall[];
let restoreClipboard: (() => void) | undefined;

function installFetch(handler: (url: string, init?: RequestInit) => Promise<Response>): void {
  const fake = async (input: unknown, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    calls.push({ url, init });
    return handler(url, init);
  };
  globalThis.fetch = fake as unknown as typeof fetch;
}

beforeEach(() => {
  calls = [];
  bindTestLocale();
});

afterEach(() => {
  restoreClipboard?.();
  restoreClipboard = undefined;
  globalThis.fetch = realFetch;
  bindPlainLocale();
});

describe("settings/shared：jsonGet", () => {
  it("GET 带 Accept/cache=no-store，成功返回解析后的 JSON 体", async () => {
    installFetch(async () => jsonResponse({ ok: true, enabled: { provA: "a1" } }));
    await expect(jsonGet("/api/dsh-provider-usage/adapters.json")).resolves.toEqual({
      ok: true,
      enabled: { provA: "a1" },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("/api/dsh-provider-usage/adapters.json");
    expect(calls[0]?.init?.method).toBeUndefined();
    expect(calls[0]?.init?.headers).toEqual({ Accept: "application/json" });
    expect(calls[0]?.init?.cache).toBe("no-store");
  });

  it("HTTP 非 2xx 时抛出携带状态码的 Error（不静默返回空）", async () => {
    installFetch(async () => jsonResponse({ ok: false }, 404));
    await expect(jsonGet("/api/x")).rejects.toThrow(new Error("HTTP 404"));
    expect(calls).toHaveLength(1);
  });

  it("fetch 拒绝原样向上抛（由调用方 catch 兜底）", async () => {
    installFetch(() => Promise.reject(new Error("network down")));
    await expect(jsonGet("/api/x")).rejects.toThrow(new Error("network down"));
  });

  it("响应体 JSON 解析失败向上抛（不吞成 undefined）", async () => {
    installFetch(async () => {
      return {
        ok: true,
        status: 200,
        json: async (): Promise<unknown> => {
          throw new Error("invalid json");
        },
      } as unknown as Response;
    });
    await expect(jsonGet("/api/x")).rejects.toThrow(new Error("invalid json"));
  });
});

describe("settings/shared：copyText", () => {
  it("写剪贴板成功返回 true 并透传原文", async () => {
    const written: string[] = [];
    restoreClipboard = stubClipboard(async (text) => {
      written.push(text);
    });
    await expect(copyText("引导指令原文")).resolves.toBe(true);
    expect(written).toEqual(["引导指令原文"]);
  });

  it("剪贴板写入拒绝时静默返回 false", async () => {
    restoreClipboard = stubClipboard(() => Promise.reject(new Error("denied")));
    await expect(copyText("引导指令原文")).resolves.toBe(false);
  });

  it("剪贴板 API 缺失时静默返回 false", async () => {
    const own = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
    restoreClipboard = () => {
      if (own === undefined) Reflect.deleteProperty(navigator, "clipboard");
      else Object.defineProperty(navigator, "clipboard", own);
    };
    await expect(copyText("引导指令原文")).resolves.toBe(false);
  });
});
