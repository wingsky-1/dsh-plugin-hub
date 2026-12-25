import { describe, expect, it } from "vitest";
import type { IncomingMessage, ServerResponse } from "node:http";

import {
  admitLongLivedRequest,
  bindPeerLifecycle,
  errorMessage,
  guardLoopbackMethod,
  isLoopbackRequest,
  liveConnectionAdmission,
  liveConnectionPeerAdmission,
  readBody,
  readJsonBody,
  readJsonBodyOutcome,
  routeFenceRejection,
  sseData,
  writeJson,
  type ConnectionLookupContext,
  type LoopbackOptions,
  type RemoteAdmissionSource,
  type RemotePeerScope,
} from "../host-utils.ts";

const PEER: RemotePeerScope = { ctx: { effect: () => () => {} } };

interface FakeRequestOptions {
  address?: string | null;
  host?: string | number | null;
  headers?: Record<string, string | number | undefined>;
  method?: string;
}

function fakeRequest(options: FakeRequestOptions = {}): IncomingMessage {
  const headers: Record<string, unknown> = { ...(options.headers ?? {}) };
  if (options.host === null) delete headers.host;
  else if (options.host !== undefined) headers.host = options.host;
  else if (!("host" in headers)) headers.host = "127.0.0.1:3000";

  let socket: { remoteAddress?: string } = { remoteAddress: "127.0.0.1" };
  if (options.address === null) socket = {};
  else if (options.address !== undefined) socket = { remoteAddress: options.address };

  const request: Record<string, unknown> = { headers, socket };
  if (options.method !== undefined) request.method = options.method;
  return request as unknown as IncomingMessage;
}

function guardedRequest(
  method: string | undefined,
  options: FakeRequestOptions = {},
): IncomingMessage {
  const request = fakeRequest(options);
  (request as { method?: string }).method = method;
  return request;
}

function remoteRequest(): IncomingMessage {
  return fakeRequest({ address: "198.51.100.7" });
}

interface ResponseRecord {
  status?: number;
  headers?: Record<string, string>;
  body?: string;
}

function fakeResponse(): { response: ServerResponse; record: ResponseRecord } {
  const record: ResponseRecord = {};
  const response = {
    writeHead(status: number, headers?: Record<string, string>) {
      record.status = status;
      record.headers = headers;
    },
    end(body?: string) {
      record.body = body;
    },
  };
  return { response: response as unknown as ServerResponse, record };
}

function lookupContext(read: () => unknown): {
  ctx: ConnectionLookupContext;
  calls: Array<[string, boolean | undefined]>;
} {
  const calls: Array<[string, boolean | undefined]> = [];
  return {
    ctx: {
      get(name: string, strict?: boolean) {
        calls.push([name, strict]);
        return read();
      },
    },
    calls,
  };
}

function asyncStream(...chunks: unknown[]): IncomingMessage {
  return {
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk;
    },
  } as unknown as IncomingMessage;
}

function failingAsyncStream(error: unknown): IncomingMessage {
  return {
    async *[Symbol.asyncIterator]() {
      throw error;
    },
  } as unknown as IncomingMessage;
}

class EventRequest {
  destroyed = false;
  [Symbol.asyncIterator]?: () => AsyncIterableIterator<unknown>;
  private readonly listeners = new Map<string, Array<(...args: unknown[]) => void>>();

  on(event: string, listener: (...args: unknown[]) => void): this {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
    return this;
  }

  emit(event: string, ...args: unknown[]): void {
    for (const listener of this.listeners.get(event) ?? []) listener(...args);
  }

  destroy(): void {
    this.destroyed = true;
  }
}

/* ------------------------------------------------------------------ 回环围栏 */

describe("host-utils：isLoopbackRequest", () => {
  it.each(["127.0.0.1", "::1", "::ffff:127.0.0.1"])("回环对端 %s + 回环 Host 放行", (address) => {
    expect(isLoopbackRequest(fakeRequest({ address }))).toBe(true);
  });

  it.each(["127.0.0.1:3000", "localhost:3000", "[::1]:3000"])(
    "回环 Host %s 放行（无 Origin、同站）",
    (host) => {
      expect(isLoopbackRequest(fakeRequest({ host }))).toBe(true);
    },
  );

  it("非回环/缺失对端地址 fail-closed", () => {
    expect(isLoopbackRequest(fakeRequest({ address: "192.0.2.10" }))).toBe(false);
    expect(isLoopbackRequest(fakeRequest({ address: null }))).toBe(false);
    const noSocket = { headers: { host: "127.0.0.1" } } as unknown as IncomingMessage;
    expect(isLoopbackRequest(noSocket)).toBe(false);
  });

  it("缺失/非字符串/畸形/非白名单 Host 拒绝", () => {
    expect(isLoopbackRequest(fakeRequest({ host: null }))).toBe(false);
    expect(isLoopbackRequest(fakeRequest({ host: 123 }))).toBe(false);
    expect(isLoopbackRequest(fakeRequest({ host: "[" }))).toBe(false);
    expect(isLoopbackRequest(fakeRequest({ host: "evil.example:3000" }))).toBe(false);
  });

  it("跨站：默认拒绝，allowCrossSiteNoCors 仅放行显式 no-cors", () => {
    const crossSite = (extra: Record<string, string> = {}) =>
      fakeRequest({ headers: { "sec-fetch-site": "cross-site", ...extra } });

    expect(isLoopbackRequest(crossSite())).toBe(false);
    expect(isLoopbackRequest(crossSite({ "sec-fetch-mode": "no-cors" }))).toBe(false);
    expect(
      isLoopbackRequest(crossSite({ "sec-fetch-mode": "no-cors" }), {
        allowCrossSiteNoCors: false,
      }),
    ).toBe(false);
    expect(
      isLoopbackRequest(crossSite({ "sec-fetch-mode": "no-cors" }), {
        allowCrossSiteNoCors: true,
      }),
    ).toBe(true);
    expect(
      isLoopbackRequest(crossSite({ "sec-fetch-mode": "cors" }), {
        allowCrossSiteNoCors: true,
      }),
    ).toBe(false);
    expect(
      isLoopbackRequest(crossSite({ "sec-fetch-mode": "navigate" }), {
        allowCrossSiteNoCors: true,
      }),
    ).toBe(false);
  });

  it("同站（无 sec-fetch-site 或 same-origin）不受跨站开关影响", () => {
    expect(isLoopbackRequest(fakeRequest())).toBe(true);
    expect(isLoopbackRequest(fakeRequest({ headers: { "sec-fetch-site": "same-origin" } }))).toBe(
      true,
    );
  });

  it("Origin 与 Host 同源才放行；缺失放行，畸形/跨源拒绝", () => {
    const withOrigin = (origin: string, host = "localhost:3000") =>
      fakeRequest({ host, headers: { origin } });

    expect(isLoopbackRequest(withOrigin("http://localhost:3000"))).toBe(true);
    expect(isLoopbackRequest(withOrigin("http://localhost:4000"))).toBe(false);
    expect(isLoopbackRequest(withOrigin("https://evil.example"))).toBe(false);
    expect(isLoopbackRequest(withOrigin("not a url"))).toBe(false);
  });
});

/* ------------------------------------------------------------------ 官方 admission 源 */

describe("host-utils：liveConnectionAdmission", () => {
  it("动态读取 connection；requestRejection 优先且绑定 connection this/实参", () => {
    const request = fakeRequest();
    let current: unknown = null;
    const { ctx, calls } = lookupContext(() => current);
    const source = liveConnectionAdmission(ctx);

    expect(source()).toBeUndefined();
    expect(calls).toEqual([["connection", false]]);

    const requests: IncomingMessage[] = [];
    const receivers: unknown[] = [];
    const connection = {
      requestRejection(this: unknown, req: IncomingMessage) {
        receivers.push(this);
        requests.push(req);
        return 403;
      },
    };
    current = connection;
    const admit = source();
    expect(calls).toEqual([
      ["connection", false],
      ["connection", false],
    ]);
    expect(admit?.(request)).toBe(403);
    expect(receivers).toEqual([connection]);
    expect(requests).toEqual([request]);
  });

  it("非对象/缺方法返回 undefined；requestRejection 非函数时回退 admit", () => {
    expect(liveConnectionAdmission(lookupContext(() => null).ctx)()).toBeUndefined();
    expect(liveConnectionAdmission(lookupContext(() => 42).ctx)()).toBeUndefined();
    expect(liveConnectionAdmission(lookupContext(() => ({})).ctx)()).toBeUndefined();
    expect(liveConnectionAdmission(lookupContext(() => ({ admit: "nope" })).ctx)()).toBeUndefined();

    const fallback = liveConnectionAdmission(
      lookupContext(() => ({
        requestRejection: "nope",
        admit: () => ({ rejection: 503 }),
      })).ctx,
    );
    expect(fallback()?.(fakeRequest())).toBe(503);
  });

  it("admit 路径：结果规范化为 401/403/503/undefined，其余 fail-closed 403", () => {
    const rows: Array<[unknown, 401 | 403 | 503 | undefined]> = [
      [{ peer: PEER }, undefined],
      [{ peer: {} }, 403],
      [{ peer: null }, 403],
      [{ peer: { ctx: null } }, 403],
      [{ peer: { ctx: 1 } }, 403],
      [{ peer: { ctx: {} } }, 403],
      [{ peer: { ctx: { effect: 1 } } }, 403],
      [{ rejection: 401 }, 401],
      [{ rejection: 403 }, 403],
      [{ rejection: 503 }, 503],
      [{ rejection: 500 }, 403],
      [{ rejection: "403" }, 403],
      [{}, 403],
      [null, 403],
      ["boom", 403],
    ];
    for (const [result, expected] of rows) {
      const receivers: unknown[] = [];
      const connection = {
        admit(this: unknown) {
          receivers.push(this);
          return result;
        },
      };
      const ctx = lookupContext(() => connection).ctx;
      const source = liveConnectionAdmission(ctx);
      expect(source()?.(fakeRequest())).toBe(expected);
      expect(receivers).toEqual([connection]);
    }
  });
});

describe("host-utils：liveConnectionPeerAdmission", () => {
  it("读取 connection.admit；成功保留 PeerScope，拒绝/非法形状规范化", () => {
    const rows: Array<[unknown, unknown]> = [
      [{ peer: PEER }, { peer: PEER }],
      [{ rejection: 401 }, { rejection: 401 }],
      [{ rejection: 403 }, { rejection: 403 }],
      [{ rejection: 503 }, { rejection: 503 }],
      [{ rejection: 500 }, { rejection: 403 }],
      [{ peer: {} }, { rejection: 403 }],
      [{}, { rejection: 403 }],
      [null, { rejection: 403 }],
      ["nope", { rejection: 403 }],
    ];
    for (const [result, expected] of rows) {
      const receivers: unknown[] = [];
      const connection = {
        admit(this: unknown) {
          receivers.push(this);
          return result;
        },
      };
      const ctx = lookupContext(() => connection).ctx;
      const source = liveConnectionPeerAdmission(ctx);
      expect(source()?.(fakeRequest())).toEqual(expected);
      expect(receivers).toEqual([connection]);
    }
  });

  it("非对象/无 admit/非函数 admit 返回 undefined，每次调用重新取 connection", () => {
    for (const connection of [null, 42, {}, { admit: "nope" }]) {
      const source = liveConnectionPeerAdmission(lookupContext(() => connection).ctx);
      expect(source()).toBeUndefined();
    }
    let current: unknown = undefined;
    const { ctx, calls } = lookupContext(() => current);
    const source = liveConnectionPeerAdmission(ctx);
    expect(source()).toBeUndefined();
    current = { admit: () => ({ peer: PEER }) };
    expect(source()?.(fakeRequest())).toEqual({ peer: PEER });
    expect(calls).toHaveLength(2);
  });
});

/* ------------------------------------------------------------------ 路由短请求/长连接裁决 */

describe("host-utils：routeFenceRejection", () => {
  it("回环快路径：合法放行（undefined），围栏失败 403", () => {
    expect(routeFenceRejection(fakeRequest())).toBeUndefined();
    expect(routeFenceRejection(fakeRequest({ headers: { "sec-fetch-site": "cross-site" } }))).toBe(
      403,
    );
  });

  it("非回环：source 缺失/抛错/非函数一律 fail-closed 403", () => {
    const request = remoteRequest();
    expect(routeFenceRejection(request)).toBe(403);
    expect(
      routeFenceRejection(request, {
        remoteAdmission: () => {
          throw new Error("source boom");
        },
      }),
    ).toBe(403);
    expect(
      routeFenceRejection(request, {
        remoteAdmission: (() => "not-a-function") as unknown as RemoteAdmissionSource,
      }),
    ).toBe(403);
  });

  it("非回环：admission 结果 undefined/401/403/503 透传，其余 403", () => {
    const rows: Array<[unknown, 401 | 403 | 503 | undefined]> = [
      [undefined, undefined],
      [401, 401],
      [403, 403],
      [503, 503],
      [500, 403],
      [null, 403],
      ["401", 403],
    ];
    for (const [result, expected] of rows) {
      const options = {
        remoteAdmission: () => () => result,
      } as unknown as LoopbackOptions;
      expect(routeFenceRejection(remoteRequest(), options)).toBe(expected);
    }
  });

  it("非回环：admission 抛错收敛为 403", () => {
    expect(
      routeFenceRejection(remoteRequest(), {
        remoteAdmission: () => () => {
          throw new Error("admit boom");
        },
      }),
    ).toBe(403);
  });
});

describe("host-utils：admitLongLivedRequest", () => {
  it("回环快路径返回空对象（无 Peer）；跨站/坏 Host 返回 403", () => {
    expect(admitLongLivedRequest(fakeRequest())).toEqual({});
    expect(
      admitLongLivedRequest(fakeRequest({ headers: { "sec-fetch-site": "cross-site" } })),
    ).toEqual({ rejection: 403 });
    expect(admitLongLivedRequest(fakeRequest({ host: "evil.example" }))).toEqual({
      rejection: 403,
    });
  });

  it("非回环：缺源/抛错/非函数 admission/抛错 admission 均 403", () => {
    const request = remoteRequest();
    expect(admitLongLivedRequest(request)).toEqual({ rejection: 403 });
    expect(
      admitLongLivedRequest(request, {
        remotePeerAdmission: () => {
          throw new Error("source boom");
        },
      }),
    ).toEqual({ rejection: 403 });
    expect(
      admitLongLivedRequest(request, {
        remotePeerAdmission: (() => "nope") as unknown as LoopbackOptions["remotePeerAdmission"],
      }),
    ).toEqual({ rejection: 403 });
    expect(
      admitLongLivedRequest(request, {
        remotePeerAdmission: () => () => {
          throw new Error("admit boom");
        },
      }),
    ).toEqual({ rejection: 403 });
  });

  it("非回环：保留有效 Peer / 拒绝码；非法形状 fail-closed 403", () => {
    const request = remoteRequest();
    expect(
      admitLongLivedRequest(request, {
        remotePeerAdmission: () => () => ({ peer: PEER }),
      }),
    ).toEqual({ peer: PEER });
    expect(
      admitLongLivedRequest(request, {
        remotePeerAdmission: () => () => ({ rejection: 401 }),
      }),
    ).toEqual({ rejection: 401 });
    expect(
      admitLongLivedRequest(request, {
        remotePeerAdmission: () => () => ({ rejection: 503 }),
      }),
    ).toEqual({ rejection: 503 });
    expect(
      admitLongLivedRequest(request, {
        remotePeerAdmission: () => () => ({ peer: { ctx: {} } }),
      }),
    ).toEqual({ rejection: 403 });
    expect(
      admitLongLivedRequest(request, {
        remotePeerAdmission: () => () => null,
      }),
    ).toEqual({ rejection: 403 });
  });
});

describe("host-utils：bindPeerLifecycle", () => {
  it("把清理登记进 peer.ctx.effect(label)，返回的 disposer 幂等且触发 effect disposer", () => {
    const events: string[] = [];
    const effectState = { disposeCalls: 0 };
    const disposeEffect = () => {
      effectState.disposeCalls += 1;
      events.push("effect-dispose");
    };
    let runEffect: (() => () => void) | undefined;
    let label: string | undefined;
    const peer: RemotePeerScope = {
      ctx: {
        effect(execute, effectLabel) {
          runEffect = execute;
          label = effectLabel;
          return disposeEffect;
        },
      },
    };
    let cleanups = 0;
    const release = bindPeerLifecycle(
      peer,
      () => {
        cleanups += 1;
      },
      "peer-label",
    );
    expect(label).toBe("peer-label");
    const cleanup = runEffect?.();
    cleanup?.();
    expect(cleanups).toBe(1);

    release();
    release();
    expect(effectState.disposeCalls).toBe(1);
    expect(events).toEqual(["effect-dispose"]);
  });

  it("effect 返回非函数时 disposer 重复调用不抛且不误调", () => {
    const peer: RemotePeerScope = { ctx: { effect: () => undefined } };
    const release = bindPeerLifecycle(peer, () => {}, "label");
    expect(() => {
      release();
      release();
    }).not.toThrow();
  });
});

/* ------------------------------------------------------------------ 路由守卫 / 响应写面 */

describe("host-utils：guardLoopbackMethod", () => {
  it("回环放行：认证通过后才检查方法，方法命中返回 true 且不写响应", () => {
    const { response, record } = fakeResponse();
    expect(guardLoopbackMethod(guardedRequest("GET"), response, ["GET"])).toBe(true);
    expect(record).toEqual({});
  });

  it("回环认证失败先于方法判定：403 而不是 405", () => {
    const { response, record } = fakeResponse();
    const request = guardedRequest("POST", { host: "evil.example" });
    expect(guardLoopbackMethod(request, response, ["GET"])).toBe(false);
    expect(record.status).toBe(403);
    expect(record.body).toBe('{"error":"forbidden: loopback-only"}');
  });

  it("方法不符或缺失 → 405（含方法名）", () => {
    const wrong = fakeResponse();
    expect(guardLoopbackMethod(guardedRequest("POST"), wrong.response, ["GET"])).toBe(false);
    expect(wrong.record.status).toBe(405);
    expect(wrong.record.body).toBe('{"error":"method not allowed: POST"}');

    const absent = fakeResponse();
    expect(guardLoopbackMethod(guardedRequest(undefined), absent.response, ["GET"])).toBe(false);
    expect(absent.record.status).toBe(405);
    expect(absent.record.body).toBe('{"error":"method not allowed: undefined"}');
  });

  it.each([
    [401, "unauthorized"],
    [403, "forbidden: loopback-only"],
    [503, "authentication unavailable"],
  ] as const)("非回环 rejection %i 原样返回（方法错也不改判）", (rejection, error) => {
    const { response, record } = fakeResponse();
    const request = guardedRequest("POST", { address: "198.51.100.7" });
    const options = {
      remoteAdmission: () => () => rejection,
    } as LoopbackOptions;
    expect(guardLoopbackMethod(request, response, ["GET"], options)).toBe(false);
    expect(record.status).toBe(rejection);
    expect(record.body).toBe(JSON.stringify({ error }));
  });

  it("非回环 admission 放行（undefined）后按方法判定；缺 admission 403", () => {
    const ok = fakeResponse();
    expect(
      guardLoopbackMethod(
        guardedRequest("GET", { address: "198.51.100.7" }),
        ok.response,
        ["GET"],
        {
          remoteAdmission: () => () => undefined,
        },
      ),
    ).toBe(true);
    expect(ok.record).toEqual({});

    const method = fakeResponse();
    expect(
      guardLoopbackMethod(
        guardedRequest("DELETE", { address: "198.51.100.7" }),
        method.response,
        ["GET"],
        {
          remoteAdmission: () => () => undefined,
        },
      ),
    ).toBe(false);
    expect(method.record.status).toBe(405);

    const missing = fakeResponse();
    expect(
      guardLoopbackMethod(guardedRequest("GET", { address: "198.51.100.7" }), missing.response, [
        "GET",
      ]),
    ).toBe(false);
    expect(missing.record.status).toBe(403);
  });

  it("回环快路径不调用 remoteAdmission（认证源只在非回环启用）", () => {
    let sourceCalls = 0;
    const { response, record } = fakeResponse();
    const options: LoopbackOptions = {
      remoteAdmission: () => {
        sourceCalls += 1;
        return () => 401;
      },
    };
    expect(guardLoopbackMethod(guardedRequest("GET"), response, ["GET"], options)).toBe(true);
    expect(sourceCalls).toBe(0);
    expect(record).toEqual({});
  });
});

describe("host-utils：writeJson / sseData / errorMessage", () => {
  it("writeJson 写 JSON 响应与 no-referrer 头", () => {
    const { response, record } = fakeResponse();
    writeJson(response, 418, { ok: false, n: 1 });
    expect(record.status).toBe(418);
    expect(record.headers).toEqual({
      "content-type": "application/json; charset=utf-8",
      "referrer-policy": "no-referrer",
    });
    expect(record.body).toBe('{"ok":false,"n":1}');
  });

  it("sseData 输出 data 帧：对象、换行转义、undefined 历史形态", () => {
    expect(sseData({ ok: true })).toBe('data: {"ok":true}\n\n');
    expect(sseData({ text: "line1\nline2" })).toBe('data: {"text":"line1\\nline2"}\n\n');
    expect(sseData(null)).toBe("data: null\n\n");
    expect(sseData(undefined)).toBe("data: undefined\n\n");
  });

  it("errorMessage 处理 Error、非 Error 与不可渲染值", () => {
    expect(errorMessage(new Error("boom"))).toBe("boom");
    expect(errorMessage("plain")).toBe("plain");
    expect(errorMessage(42)).toBe("42");
    expect(
      errorMessage({
        toString() {
          throw new Error("cannot render");
        },
      }),
    ).toBe("[unrenderable thrown value]");

    class BadMessageError extends Error {
      override get message(): string {
        throw new Error("unreadable");
      }
    }
    expect(errorMessage(new BadMessageError())).toBe("[unrenderable thrown value]");
  });
});

/* ------------------------------------------------------------------ 请求体读取 */

describe("host-utils：readJsonBodyOutcome", () => {
  it("合法对象 / 空 / 纯空白分类", async () => {
    expect(await readJsonBodyOutcome(asyncStream())).toEqual({ kind: "absent" });
    expect(await readJsonBodyOutcome(asyncStream(Buffer.from(" \n\t")))).toEqual({
      kind: "absent",
    });
    expect(await readJsonBodyOutcome(asyncStream(Buffer.from('{"a":'), Buffer.from("1}")))).toEqual(
      { kind: "json", value: { a: 1 } },
    );
    expect(await readJsonBodyOutcome(asyncStream(Buffer.from("[1,2]")))).toEqual({
      kind: "json",
      value: [1, 2],
    });
  });

  it("畸形 JSON / 非对象 JSON 分类", async () => {
    expect(await readJsonBodyOutcome(asyncStream(Buffer.from("{bad")))).toEqual({
      kind: "invalid",
      reason: "malformed",
    });
    expect(await readJsonBodyOutcome(asyncStream(Buffer.from("null")))).toEqual({
      kind: "invalid",
      reason: "not-object",
    });
    expect(await readJsonBodyOutcome(asyncStream(Buffer.from("123")))).toEqual({
      kind: "invalid",
      reason: "not-object",
    });
    expect(await readJsonBodyOutcome(asyncStream(Buffer.from('"text"')))).toEqual({
      kind: "invalid",
      reason: "not-object",
    });
  });

  it("限长：超过 limit 即 too-large，恰好等于 limit 仍可解析", async () => {
    expect(await readJsonBodyOutcome(asyncStream(Buffer.from("123456")), 5)).toEqual({
      kind: "invalid",
      reason: "too-large",
    });
    expect(await readJsonBodyOutcome(asyncStream(Buffer.from('{"a":1}')), 7)).toEqual({
      kind: "json",
      value: { a: 1 },
    });
  });

  it("流读取抛错或块无法合并均归为 unreadable（不抛错）", async () => {
    expect(await readJsonBodyOutcome(failingAsyncStream(new Error("stream boom")))).toEqual({
      kind: "invalid",
      reason: "unreadable",
    });
    expect(await readJsonBodyOutcome(asyncStream("not-a-buffer"))).toEqual({
      kind: "invalid",
      reason: "unreadable",
    });
  });
});

describe("host-utils：readJsonBody 宽松包装", () => {
  it("合法对象返回对象；缺席/非法/超限/非对象返回 undefined", async () => {
    expect(await readJsonBody(asyncStream(Buffer.from('{"ok":true}')))).toEqual({ ok: true });
    expect(await readJsonBody(asyncStream())).toBeUndefined();
    expect(await readJsonBody(asyncStream(Buffer.from("{bad")))).toBeUndefined();
    expect(await readJsonBody(asyncStream(Buffer.from("null")))).toBeUndefined();
    expect(await readJsonBody(asyncStream(Buffer.from('{"ok":true}')), 3)).toBeUndefined();
  });
});

describe("host-utils：readBody", () => {
  it("async-iterator 形态：空体 {}、分块解析、超限与畸形 JSON 拒绝", async () => {
    expect(await readBody(asyncStream())).toEqual({});
    expect(await readBody(asyncStream(Buffer.from('{"x":'), Buffer.from("1}")))).toEqual({ x: 1 });
    await expect(readBody(asyncStream(Buffer.from("12345")), 4)).rejects.toThrow("body too large");
    await expect(readBody(asyncStream(Buffer.from("{bad")))).rejects.toThrow();
  });

  it("事件流形态：空体 {}、分块解析、超限拒绝并 destroy", async () => {
    const empty = new EventRequest();
    const emptyPromise = readBody(empty as unknown as IncomingMessage);
    empty.emit("end");
    await expect(emptyPromise).resolves.toEqual({});

    const chunks = new EventRequest();
    const chunksPromise = readBody(chunks as unknown as IncomingMessage);
    chunks.emit("data", Buffer.from('{"x":'));
    chunks.emit("data", Buffer.from("1}"));
    chunks.emit("end");
    await expect(chunksPromise).resolves.toEqual({ x: 1 });

    const tooLarge = new EventRequest();
    const tooLargePromise = readBody(tooLarge as unknown as IncomingMessage, 3);
    tooLarge.emit("data", Buffer.from("1234"));
    await expect(tooLargePromise).rejects.toThrow("body too large");
    expect(tooLarge.destroyed).toBe(true);
  });

  it("事件流形态：畸形 JSON 与流 error 拒绝；同时有 asyncIterator 仍走事件流", async () => {
    const malformed = new EventRequest();
    const malformedPromise = readBody(malformed as unknown as IncomingMessage);
    malformed.emit("data", Buffer.from("{bad"));
    malformed.emit("end");
    await expect(malformedPromise).rejects.toThrow("invalid JSON body:");

    const failed = new EventRequest();
    const failedPromise = readBody(failed as unknown as IncomingMessage);
    const streamError = new Error("stream failed");
    failed.emit("error", streamError);
    await expect(failedPromise).rejects.toBe(streamError);

    const hybrid = new EventRequest();
    hybrid[Symbol.asyncIterator] = async function* () {
      yield Buffer.from('{"from":"async"}');
    };
    const hybridPromise = readBody(hybrid as unknown as IncomingMessage);
    hybrid.emit("data", Buffer.from('{"from":"event"}'));
    hybrid.emit("end");
    await expect(hybridPromise).resolves.toEqual({ from: "event" });
  });
});
