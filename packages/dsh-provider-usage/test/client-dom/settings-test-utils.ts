// @vitest-environment happy-dom
/**
 * dsh-provider-usage — 设置页 UI 测试夹具（本 lane 独占，不进 *.test.ts 收集面）。
 *
 * 只提供手写窄假件与 locale 绑定：不实现被测逻辑、不替被测代码做决定。
 * - fetcher 的 Response 假件只回传原始 body/status；
 * - clipboard 假件只记录写入文本并按调用方给的 writeText 行为兑现；
 * - locale 绑定把 key/params 投影成可断言的稳定字符串（不依赖真实字典文案）。
 */
import { act } from "@testing-library/react";
import { bindLocale } from "../../../../shared/client/i18n.js";

/** 假翻译：无参原样 key，有参投影为 `key[a=1,b=2]`（按参数名排序，与对象插入序无关）。 */
export function bindTestLocale(): void {
  bindLocale(
    {
      bind:
        () =>
        (key: string, params?: Record<string, unknown>): string => {
          if (params === undefined) return key;
          const parts = Object.keys(params)
            .sort()
            .map((name) => `${name}=${String(params[name])}`);
          return `${key}[${parts.join(",")}]`;
        },
    },
    "providerUsage",
  );
}

/** 恢复 key 本体回落（与其它 client-dom 用例的 afterEach 口径一致）。 */
export function bindPlainLocale(): void {
  bindLocale(
    {
      bind:
        () =>
        (key: string): string =>
          key,
    },
    "providerUsage",
  );
}

/** 手写 Response 假件：仅 status/ok/json 三面，不实现任何服务端语义。 */
export function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async (): Promise<unknown> => body,
  } as unknown as Response;
}

/** 覆盖 navigator.clipboard.writeText 并返回还原函数（不动原型链其它部分）。 */
export function stubClipboard(writeText: (text: string) => Promise<void>): () => void {
  const own = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
  return () => {
    if (own === undefined) Reflect.deleteProperty(navigator, "clipboard");
    else Object.defineProperty(navigator, "clipboard", own);
  };
}

/** 排空若干轮微任务（无真实时钟、无 sleep；只在 act 内让 Promise 链与 setState 收敛）。 */
export async function settleMicrotasks(rounds = 8): Promise<void> {
  await act(async () => {
    for (let i = 0; i < rounds; i += 1) await Promise.resolve();
  });
}
