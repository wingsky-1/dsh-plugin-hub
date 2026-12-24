/**
 * dsh-notifier api 域 route 块 —— 每条浏览器请求都要穿过的三道围栏。
 *
 * 为什么单独一测：围栏是**唯一**的实现（本域是浏览器唯一入口），少一道就是一个洞，而洞的症状不会
 * 出现在功能用例里——非回环请求照样能读到设置、写设置、清历史。故这里逐道断言：回环 → 方法 →
 * 异常收口，且顺序不能颠倒（403 必须早于 405：安全判定不能被方法判定绕过）。
 */
import type { IncomingMessage } from "node:http";
import { describe, expect, it } from "vitest";

import { registerEndpoints, sendJson } from "../../../src/server/api/impl/route/index.ts";
import type {
  Endpoint,
  HttpMethod,
  RouteHandler,
} from "../../../src/server/api/impl/route/type.ts";
import {
  jsonReq,
  makeLogger,
  makeRegister,
  makeRemoteAccess,
  makeRes,
  pollUntil,
} from "../../helpers.ts";
import { liveConnectionAdmission } from "../../../../../shared/host-utils.js";
import type { RemoteAdmissionSource } from "../../../../../shared/host-utils.js";

/** 假请求：默认是合法回环请求，`body` 由 async 迭代器吐出（`readJsonBody` 走的就是这条路）。 */
function makeReq(
  options: {
    method?: string;
    body?: unknown;
    rawBody?: string;
    remoteAddress?: string;
    host?: string;
  } = {},
): IncomingMessage {
  return jsonReq({
    method: options.method ?? "GET",
    url: "/api/dsh-notifier/config",
    body: options.body,
    rawBody: options.rawBody,
    remoteAddress: options.remoteAddress,
    host: options.host,
  });
}

/** 一个端点组，handler 可替换：围栏用例只关心 handler 有没有被调到。 */
function endpointWith(handler: RouteHandler, methods: HttpMethod[] = ["GET"]): Endpoint {
  return {
    path: "/api/dsh-notifier/probe",
    methods: Object.fromEntries(methods.map((method) => [method, handler])) as Partial<
      Record<HttpMethod, RouteHandler>
    >,
  };
}

/** 注册一个端点并取回宿主真正会调用的那个 handler。 */
function install(
  handler: RouteHandler,
  methods: HttpMethod[] = ["GET"],
  remoteAdmission?: RemoteAdmissionSource,
) {
  const hub = makeRegister();
  const logger = makeLogger();
  const disposers = registerEndpoints(
    hub.register,
    [endpointWith(handler, methods)],
    logger,
    makeRemoteAccess({ remoteAdmission }),
  );
  return { route: hub.routes[0]!, logger, disposers, hub };
}

describe("回环围栏：非回环一律 403", () => {
  it("局域网来源的请求被拒且 handler 根本不被调用（能读到设置就等于把设置面板暴露给了整个内网）", () => {
    let called = 0;
    const { route } = install(() => {
      called += 1;
    });
    const { res, rec, json } = makeRes();
    route.handler(makeReq({ remoteAddress: "192.168.1.5", host: "192.168.1.5:3080" }), res);
    expect(rec.status).toBe(403);
    expect(json()).toEqual({
      error: "forbidden: loopback-only",
      code: "FORBIDDEN_LOOPBACK",
      status: 403,
    });
    expect(called).toBe(0);
  });

  it("Host 头指向外部域名时同样被拒（DNS 重绑定：来源地址是回环也不够）", () => {
    let called = 0;
    const { route } = install(() => {
      called += 1;
    });
    const { res, rec } = makeRes();
    route.handler(makeReq({ host: "evil.example.com" }), res);
    expect(rec.status).toBe(403);
    expect(called).toBe(0);
  });
});

describe("方法围栏：表里没有的方法给 405 而不是 404", () => {
  it("支持的方法放行到 handler，且 JSON 响应带 no-store（设置视图被浏览器缓存住 = 页面一直显示旧设置）", () => {
    const { route } = install((_req, res) => {
      sendJson(res, 200, { ok: true });
    });
    const { res, rec, json } = makeRes();
    route.handler(makeReq(), res);
    expect(rec.status).toBe(200);
    expect(json()).toEqual({ ok: true });
    expect(rec.headers["content-type"]).toBe("application/json; charset=utf-8");
    expect(rec.headers["cache-control"]).toBe("no-store");
  });

  it.each(["POST", "OPTIONS"])("%s 不在方法表里 → 405，并带 allow 头列出支持的方法", (method) => {
    let called = 0;
    const { route } = install((_req, res) => {
      called += 1;
      sendJson(res, 200, { ok: true });
    });
    const { res, rec, json } = makeRes();
    route.handler(makeReq({ method }), res);
    expect(rec.status).toBe(405);
    expect(rec.headers.allow).toBe("GET");
    expect(json()).toEqual({
      error: `method not allowed: ${method}`,
      code: "METHOD_NOT_ALLOWED",
      status: 405,
    });
    expect(called).toBe(0);
  });

  it("403 先于 405：非回环 + 非法方法给 403（安全判定不能被方法判定绕过去）", () => {
    const { route } = install((_req, res) => sendJson(res, 200, { ok: true }));
    const { res, rec, json } = makeRes();
    route.handler(
      makeReq({ method: "POST", remoteAddress: "10.0.0.9", host: "10.0.0.9:3080" }),
      res,
    );
    expect(rec.status).toBe(403);
    expect(json()).toEqual({
      error: "forbidden: loopback-only",
      code: "FORBIDDEN_LOOPBACK",
      status: 403,
    });
  });
});

describe("native LAN：非回环路径复用官方 connection admission", () => {
  it("官方 undefined 放行非回环请求，认证通过后错方法仍是 405", () => {
    const allowed = install(
      (_req, res) => sendJson(res, 200, { ok: true }),
      ["GET"],
      () => () => undefined,
    );
    const ok = makeRes();
    allowed.route.handler(
      makeReq({ remoteAddress: "192.168.1.5", host: "192.168.1.5:3080" }),
      ok.res,
    );
    expect(ok.rec.status).toBe(200);

    const wrongMethod = makeRes();
    allowed.route.handler(
      makeReq({
        method: "POST",
        remoteAddress: "192.168.1.5",
        host: "192.168.1.5:3080",
      }),
      wrongMethod.res,
    );
    expect(wrongMethod.rec.status).toBe(405);
  });

  it("官方 401/403/503 原样返回，并保留结构化拒绝码与文案", () => {
    const expected: Record<number, { code: string; error: string }> = {
      401: { code: "UNAUTHORIZED", error: "unauthorized" },
      403: { code: "FORBIDDEN_LOOPBACK", error: "forbidden: loopback-only" },
      503: { code: "AUTH_UNAVAILABLE", error: "authentication unavailable" },
    };
    for (const status of [401, 403, 503] as const) {
      // 端点只认 DELETE，请求用 GET：401/403/503 必须早于方法判定出现（不能返回 405）。
      const { route } = install(
        (_req, res) => sendJson(res, 200, { ok: true }),
        ["DELETE"],
        () => () => status,
      );
      const { res, rec, json } = makeRes();
      route.handler(
        makeReq({ method: "GET", remoteAddress: "192.168.1.5", host: "192.168.1.5:3080" }),
        res,
      );
      expect(rec.status).toBe(status);
      expect(json()).toEqual({
        error: expected[status]!.error,
        code: expected[status]!.code,
        status,
      });
    }
  });

  it("admission 缺失、读取异常或 connection 卸载均 403", () => {
    const sources: Array<RemoteAdmissionSource | undefined> = [
      undefined,
      () => undefined,
      () => {
        throw new Error("connection unloaded");
      },
    ];
    for (const remoteAdmission of sources) {
      const { route } = install(
        (_req, res) => sendJson(res, 200, { ok: true }),
        ["GET"],
        remoteAdmission,
      );
      const { res, rec } = makeRes();
      route.handler(makeReq({ remoteAddress: "192.168.1.5", host: "192.168.1.5:3080" }), res);
      expect(rec.status).toBe(403);
    }
  });
});

describe("DSH 0.3 connection.admit 结果形状", () => {
  it("503/401 透传，有效 peer 放行，{peer:{}} 与 {} 一律 fail-closed 403", () => {
    const cases: Array<{
      readonly label: string;
      readonly admitted: unknown;
      readonly status: number;
      readonly code?: string;
    }> = [
      { label: "rejection 401", admitted: { rejection: 401 }, status: 401, code: "UNAUTHORIZED" },
      {
        label: "rejection 503",
        admitted: { rejection: 503 },
        status: 503,
        code: "AUTH_UNAVAILABLE",
      },
      {
        label: "有效 peer",
        admitted: { peer: { ctx: { effect: () => () => {} } } },
        status: 200,
      },
      {
        label: "peer 缺 ctx.effect",
        admitted: { peer: {} },
        status: 403,
        code: "FORBIDDEN_LOOPBACK",
      },
      { label: "空对象", admitted: {}, status: 403, code: "FORBIDDEN_LOOPBACK" },
    ];
    for (const item of cases) {
      const connection = { admit: () => item.admitted };
      const remoteAdmission = liveConnectionAdmission({
        get: (name) => (name === "connection" ? connection : undefined),
      });
      let called = 0;
      const { route } = install(
        (_req, res) => {
          called += 1;
          sendJson(res, 200, { ok: true });
        },
        ["GET"],
        remoteAdmission,
      );
      const { res, rec, json } = makeRes();
      route.handler(makeReq({ remoteAddress: "192.168.1.5", host: "192.168.1.5:3080" }), res);
      expect(rec.status, item.label).toBe(item.status);
      if (item.code === undefined) {
        expect(called, item.label).toBe(1);
      } else {
        expect(called, item.label).toBe(0);
        expect(json(), item.label).toMatchObject({ code: item.code, status: item.status });
      }
    }
  });
});

describe("拒答体的机读字段：新客户端按 code 分流，旧客户端只认裸字符串 error", () => {
  it("403 与 405 各自带稳定的 code/status，且 error 仍是裸字符串（旧客户端的状态码兜底靠它）", () => {
    let called = 0;
    const { route } = install(() => {
      called += 1;
    });

    const forbidden = makeRes();
    route.handler(
      makeReq({ remoteAddress: "192.168.1.5", host: "192.168.1.5:3080" }),
      forbidden.res,
    );
    const forbiddenBody = forbidden.json();
    expect(forbiddenBody).toEqual({
      error: "forbidden: loopback-only",
      code: "FORBIDDEN_LOOPBACK",
      status: 403,
    });
    // 向后兼容的关键：error 不能被升级成对象——旧客户端读失败提示的顺序是
    // 「details → error → HTTP <status>」，它识别局域网直连只认最后那条兜底里的状态码。
    expect(typeof forbiddenBody.error).toBe("string");

    const notAllowed = makeRes();
    route.handler(makeReq({ method: "DELETE" }), notAllowed.res);
    expect(notAllowed.json()).toEqual({
      error: "method not allowed: DELETE",
      code: "METHOD_NOT_ALLOWED",
      status: 405,
    });
    expect(called).toBe(0);
  });
});

describe("异常收口：端点失败必须变成一次响应，而不是挂住的连接", () => {
  it("同步抛出 → 500 + 失败体，并记一条 warn（漏出去的异常留下的不是错误页，是挂住的连接）", () => {
    const { route, logger } = install(() => {
      throw new Error("读设置炸了");
    });
    const { res, rec, json } = makeRes();
    route.handler(makeReq(), res);
    expect(rec.status).toBe(500);
    expect(json()).toEqual({ ok: false, error: { error: "读设置炸了" } });
    expect(logger.warns).toHaveLength(1);
    expect(logger.warns[0]).toContain("读设置炸了");
  });

  it("异步端点 reject 也被收口（异步端点的异常否则会变成未捕获拒绝）", async () => {
    const { route, logger } = install(async () => {
      throw new Error("写盘炸了");
    });
    const { res, rec, json } = makeRes();
    route.handler(makeReq(), res);
    expect(rec.status).toBe(0);
    await pollUntil(() => rec.status === 500, "异步端点失败被收口为 500");
    expect(json()).toEqual({ ok: false, error: { error: "写盘炸了" } });
    expect(logger.warns[0]).toContain("写盘炸了");
  });

  it("响应头已发出后失败只记日志不重写头（重复写会抛 ERR_HTTP_HEADERS_SENT，把端点失败升级成宿主侧未捕获异常）", () => {
    const { route, logger } = install((_req, res) => {
      sendJson(res, 200, { ok: true });
      throw new Error("晚到的失败");
    });
    const { res, rec, json } = makeRes();
    route.handler(makeReq(), res);
    expect(rec.status).toBe(200);
    expect(json()).toEqual({ ok: true });
    expect(logger.warns[0]).toContain("晚到的失败");
  });
});

describe("注册与摘除", () => {
  it("注册的宿主路由显式 auth=anonymous（DSH 0.3 WebServer 默认 required 会在 handler 前 503）", () => {
    const { hub } = install((_req, res) => sendJson(res, 200, {}));
    expect(hub.routes[0]!.kind).toBe("exact");
    expect(hub.routes[0]!.auth).toBe("anonymous");
  });

  it("摘除器与端点一一对应：宿主收回路由靠它，漏一个就是卸载后路由还在", () => {
    const hub = makeRegister();
    const disposers = registerEndpoints(
      hub.register,
      [
        endpointWith((_req, res) => sendJson(res, 200, {})),
        {
          path: "/api/dsh-notifier/other",
          methods: { GET: (_req, res) => sendJson(res, 200, {}) },
        },
      ],
      makeLogger(),
      makeRemoteAccess(),
    );
    expect(disposers).toHaveLength(2);
    for (const dispose of disposers) dispose();
    expect(hub.disposed).toEqual(["/api/dsh-notifier/probe", "/api/dsh-notifier/other"]);
  });
});
