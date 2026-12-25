/** native LAN SSE：admitted Peer 生命周期与旧 loopback 快路径的隔离反例。 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import type { TrendTracker } from "../../../src/server/aggregate/interface.ts";
import type { StatsService } from "../../../src/server/pipeline/interface.ts";
import type { LayerErrorSurface } from "../../../src/server/shared/interface.ts";
import { UiRoutesContext, handleEvents } from "../../../src/server/ui-routes/interface.ts";
import type { RemotePeerAdmissionSource } from "../../../src/server/ui-routes/context.ts";
import { DEFAULT_UI_CONFIG } from "../../../src/shared/interface.ts";
import { liveConnectionPeerAdmission } from "../../../../../shared/host-utils.js";

function req(method = "GET", remoteAddress = "10.0.0.2"): IncomingMessage {
  return {
    method,
    socket: { remoteAddress },
    headers: { host: remoteAddress === "127.0.0.1" ? "127.0.0.1:3080" : "192.0.2.10:3080" },
  } as unknown as IncomingMessage;
}

function context(remotePeerAdmission?: RemotePeerAdmissionSource): UiRoutesContext {
  return new UiRoutesContext({
    statsService: {} as StatsService,
    trend: {} as TrendTracker,
    uiConfig: { ...DEFAULT_UI_CONFIG },
    sseClients: new Set<ServerResponse>(),
    broadcastUiConfigChanged: () => {},
    layerErrors: {} as LayerErrorSurface,
    remotePeerAdmission,
  });
}

function response(): {
  readonly res: ServerResponse;
  readonly status: () => number;
  readonly body: () => string;
  readonly destroys: () => number;
} {
  const listeners = new Map<string, Array<() => void>>();
  const chunks: string[] = [];
  let status = 0;
  let destroys = 0;
  let destroyed = false;
  const res = {
    get destroyed() {
      return destroyed;
    },
    get writableEnded() {
      return false;
    },
    writeHead(code: number) {
      status = code;
    },
    write(chunk: string) {
      chunks.push(String(chunk));
    },
    end(chunk?: string) {
      if (chunk !== undefined) chunks.push(String(chunk));
    },
    on(event: string, handler: () => void) {
      listeners.set(event, [...(listeners.get(event) ?? []), handler]);
    },
    destroy() {
      destroys += 1;
      destroyed = true;
      for (const handler of listeners.get("close") ?? []) handler();
    },
  } as unknown as ServerResponse;
  return {
    res,
    status: () => status,
    body: () => chunks.join(""),
    destroys: () => destroys,
  };
}

describe("native LAN SSE lifecycle", () => {
  it("Peer 释放主动移除并关闭流", () => {
    let cleanup: (() => void) | undefined;
    const ctx = context(() => () => ({
      peer: {
        ctx: {
          effect(execute: () => () => void, label?: string) {
            expect(label).toContain("admitted Peer");
            cleanup = execute();
            return () => cleanup?.();
          },
        },
      },
    }));
    const stream = response();
    handleEvents(req(), stream.res, ctx);
    expect(stream.status()).toBe(200);
    expect(ctx.sseClients.size).toBe(1);

    cleanup?.();
    expect(ctx.sseClients.size).toBe(0);
    expect(stream.destroys()).toBe(1);
  });

  it("拒绝或 effect 注册失败时不写 200/注册流（含 503 认证不可用）", () => {
    const expectedError = {
      401: "unauthorized",
      403: "forbidden: loopback-only",
      503: "authentication unavailable",
    } as const;
    for (const status of [401, 403, 503] as const) {
      const denied = context(() => () => ({ rejection: status }));
      const rejected = response();
      handleEvents(req(), rejected.res, denied);
      expect(rejected.status()).toBe(status);
      expect(JSON.parse(rejected.body()).error).toBe(expectedError[status]);
      expect(denied.sseClients.size).toBe(0);
    }

    const broken = context(() => () => ({
      peer: {
        ctx: {
          effect() {
            throw new Error("peer disposed");
          },
        },
      },
    }));
    const unavailable = response();
    handleEvents(req(), unavailable.res, broken);
    expect(unavailable.status()).toBe(403);
    expect(broken.sseClients.size).toBe(0);
  });

  it("拒绝先于方法判定，已认证错方法 405 且不绑定流", () => {
    const denied = context(() => () => ({ rejection: 401 }));
    const anonymous = response();
    handleEvents(req("POST"), anonymous.res, denied);
    expect(anonymous.status()).toBe(401);

    let effects = 0;
    const admitted = context(() => () => ({
      peer: {
        ctx: {
          effect() {
            effects += 1;
          },
        },
      },
    }));
    const wrongMethod = response();
    handleEvents(req("POST"), wrongMethod.res, admitted);
    expect(wrongMethod.status()).toBe(405);
    expect(effects).toBe(0);
    expect(admitted.sseClients.size).toBe(0);
  });

  it("loopback 保留插件生命周期且不调用官方 peer admission", () => {
    let calls = 0;
    const ctx = context(() => {
      calls += 1;
      return () => ({ rejection: 403 });
    });
    const stream = response();
    handleEvents(req("GET", "127.0.0.1"), stream.res, ctx);
    expect(stream.status()).toBe(200);
    expect(ctx.sseClients.size).toBe(1);
    expect(calls).toBe(0);
  });
});

describe("native LAN SSE 0.3 admission 边界", () => {
  it("admit-only connection：长连接 admission 经 liveConnectionPeerAdmission 判定", () => {
    let cleanup: (() => void) | undefined;
    let decision: unknown = {
      peer: {
        ctx: {
          effect(execute: () => () => void, label?: string) {
            expect(label).toContain("admitted Peer");
            cleanup = execute();
            return () => cleanup?.();
          },
        },
      },
    };
    const connection = {
      admit(request: IncomingMessage) {
        expect(request.socket.remoteAddress).toBe("10.0.0.2");
        return decision;
      },
    };
    const ctx = context(liveConnectionPeerAdmission({ get: () => connection }));
    const stream = response();
    handleEvents(req(), stream.res, ctx);
    expect(stream.status()).toBe(200);
    expect(ctx.sseClients.size).toBe(1);
    cleanup?.();
    expect(ctx.sseClients.size).toBe(0);
    expect(stream.destroys()).toBe(1);

    decision = { rejection: 503 };
    const unavailable = response();
    const deniedCtx = context(liveConnectionPeerAdmission({ get: () => connection }));
    handleEvents(req(), unavailable.res, deniedCtx);
    expect(unavailable.status()).toBe(503);
    expect(JSON.parse(unavailable.body()).error).toBe("authentication unavailable");
    expect(deniedCtx.sseClients.size).toBe(0);

    // 伪 Peer（缺 ctx.effect）、空对象、未知 rejection、connection 卸载一律 fail-closed 403
    for (const malformed of [{ peer: {} }, {}, null, { rejection: 500 }]) {
      decision = malformed;
      const badCtx = context(liveConnectionPeerAdmission({ get: () => connection }));
      const bad = response();
      handleEvents(req(), bad.res, badCtx);
      expect(bad.status()).toBe(403);
      expect(badCtx.sseClients.size).toBe(0);
    }
    const unloadedCtx = context(liveConnectionPeerAdmission({ get: () => undefined }));
    const unloaded = response();
    handleEvents(req(), unloaded.res, unloadedCtx);
    expect(unloaded.status()).toBe(403);
  });

  it("peer admission 源缺失或返回空对象 fail-closed 403", () => {
    for (const source of [() => undefined, () => () => undefined as never] as const) {
      const ctx = context(source as RemotePeerAdmissionSource);
      const stream = response();
      handleEvents(req(), stream.res, ctx);
      expect(stream.status()).toBe(403);
      expect(ctx.sseClients.size).toBe(0);
    }
    const noSource = new UiRoutesContext({
      statsService: {} as StatsService,
      trend: {} as TrendTracker,
      uiConfig: { ...DEFAULT_UI_CONFIG },
      sseClients: new Set<ServerResponse>(),
      broadcastUiConfigChanged: () => {},
      layerErrors: {} as LayerErrorSurface,
    });
    const stream = response();
    handleEvents(req(), stream.res, noSource);
    expect(stream.status()).toBe(403);
  });
});
