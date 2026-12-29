/** HTTP 连接受理相关用例注册；测试生命周期由调用方提供。 */
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { callHandler, fakeRes, pollUntil } from "../helpers.ts";
import type { FakeToolEntry } from "../helpers.ts";
import { makeEventsRoute, makeRoutes, ROUTES } from "../../src/server/api/interface.ts";
import { sseData } from "../../../../shared/host-utils.js";
import { lifecyclePorts } from "../../src/server/servers/lifecycle/impl/service/index.ts";
import { mountLedger } from "../../src/server/servers/lifecycle/interface.ts";
import { orchestratorPorts } from "../../src/server/connection/orchestrator/impl/service/index.ts";
import { unitShapeFakeReq } from "./unit-shape-routes-support.ts";
import {
  managerFixture,
  loaderScript,
  poolLoader,
  summaryView,
  McpStore,
  normalizeServer,
  quietServer,
} from "./manager-shape-support.ts";

async function pendingServer() {
  const fixture = managerFixture("dsh-mcp-1187-");
  fixture.manager.userStatePath = join(fixture.dir, "user-state.json");
  loaderScript.ready = "deferred";
  fixture.store.upsert(normalizeServer(quietServer("pending")));
  await fixture.manager.initMiddleware();
  return fixture;
}

export function registerHttpConnectionTests(): void {
  registerWriteTests();
  registerCase0();
  registerCase1();
  registerCase2();
  registerCase3();
  registerCase4();
  registerCase5();
  registerCase6();
  registerCase7();
  registerCase8();
  registerCase9();
  registerCase10();
  registerCase11();
  registerCase12();
  registerCase13();
  registerCase14();
}

function registerCase0(): void {
  describe("HTTP 连接受理与宿主连接", () => {
    it("路由在 SDK ready 前返回 202 和 connecting，重复请求复用同一连接", async () => {
      const { manager } = await pendingServer();
      const route = makeRoutes(manager).find((item) => item.path === ROUTES.connect)!;
      const req = () => unitShapeFakeReq("POST", `${ROUTES.connect}?name=pending&scope=global`);
      const first = await callHandler(route, req());
      expect(first.status).toBe(202);
      expect(
        (first.payload as { summary: { servers: Array<{ status: string }> } }).summary.servers[0]
          .status,
      ).toBe("connecting");
      await pollUntil("SDK mount 已发起", () => poolLoader!.handles.length === 1);
      const second = await callHandler(route, req());
      expect(second.status).toBe(202);
      expect(poolLoader!.handles.length).toBe(1);
      poolLoader!.settleReady();
    });
  });
}

function registerCase1(): void {
  describe("HTTP 连接受理与宿主连接", () => {
    it("挂起期间断开不等 ready，旧连接迟到后不能复活", async () => {
      const { manager } = await pendingServer();
      const routes = makeRoutes(manager);
      const connect = routes.find((item) => item.path === ROUTES.connect)!;
      const disconnect = routes.find((item) => item.path === ROUTES.disconnect)!;
      const query = "?name=pending&scope=global";
      expect(
        (await callHandler(connect, unitShapeFakeReq("POST", ROUTES.connect + query))).status,
      ).toBe(202);
      await pollUntil("SDK mount 已发起", () => poolLoader!.handles.length === 1);
      expect(
        (await callHandler(disconnect, unitShapeFakeReq("POST", ROUTES.disconnect + query))).status,
      ).toBe(202);
      expect(manager.middleware!.units.get("@global")!.connections.has("pending")).toBe(false);
      poolLoader!.settleReady();
      await poolLoader!.handles[0].ready;
      await pollUntil("旧挂载已释放", () => poolLoader!.handles[0].state.disposed);
      expect(manager.middleware!.units.get("@global")!.connections.has("pending")).toBe(false);
      expect(summaryView(manager).servers[0].status).not.toBe("connecting");
    });
  });
}

function registerCase2(): void {
  describe("HTTP 连接受理与宿主连接", () => {
    it("连接挂起时 PATCH 禁用，迟到的 ready 不能覆盖禁用状态", async () => {
      const { manager } = await pendingServer();
      const routes = makeRoutes(manager);
      const connect = routes.find((item) => item.path === ROUTES.connect)!;
      const servers = routes.find((item) => item.path === ROUTES.servers)!;
      const query = "?name=pending&scope=global";
      expect(
        (await callHandler(connect, unitShapeFakeReq("POST", ROUTES.connect + query))).status,
      ).toBe(202);
      await pollUntil("SDK mount 已发起", () => poolLoader!.handles.length === 1);
      const patched = await callHandler(
        servers,
        unitShapeFakeReq("PATCH", ROUTES.servers + query, { enabled: false }),
      );
      expect(patched.status).toBe(202);
      expect((patched.payload as { server: { status: string } }).server.status).toBe("disabled");
      expect(summaryView(manager).servers[0].status).toBe("disabled");
      poolLoader!.settleReady();
      await poolLoader!.handles[0].ready;
      await pollUntil("旧挂载已释放", () => poolLoader!.handles[0].state.disposed);
      expect(summaryView(manager).servers[0].status).toBe("disabled");
      expect(manager.middleware!.units.get("@global")!.connections.has("pending")).toBe(false);
      const retry = await callHandler(connect, unitShapeFakeReq("POST", ROUTES.connect + query));
      expect(retry.status).toBe(400);
      expect(poolLoader!.handles.length).toBe(1);
    });
  });
}

function registerCase3(): void {
  describe("HTTP 连接受理与宿主连接", () => {
    it("连接挂起时 PATCH 启用创建新代连接，不复用旧 job", async () => {
      const { manager } = await pendingServer();
      const routes = makeRoutes(manager);
      const connect = routes.find((item) => item.path === ROUTES.connect)!;
      const servers = routes.find((item) => item.path === ROUTES.servers)!;
      const query = "?name=pending&scope=global";
      expect(
        (await callHandler(connect, unitShapeFakeReq("POST", ROUTES.connect + query))).status,
      ).toBe(202);
      await pollUntil("旧连接 mount", () => poolLoader!.handles.length === 1);
      const oldHandle = poolLoader!.handles[0];
      const oldEntry = manager.middleware!.units.get("@global")!.connections.get("pending");
      const response = await callHandler(
        servers,
        unitShapeFakeReq("PATCH", ROUTES.servers + query, { enabled: true }),
      );
      expect(response.status).toBe(202);
      expect((response.payload as { server: { status: string } }).server.status).toBe("connecting");
      await pollUntil("新连接 mount", () => poolLoader!.handles.length === 2);
      const newEntry = manager.middleware!.units.get("@global")!.connections.get("pending");
      expect(newEntry).toBeDefined();
      expect(newEntry).not.toBe(oldEntry);
      expect(oldHandle.state.disposed).toBe(true);
      poolLoader!.settleReady();
      await Promise.all(poolLoader!.handles.map((handle) => handle.ready));
      await pollUntil("新连接完成", () => newEntry?.id !== undefined);
      expect(manager.middleware!.units.get("@global")!.connections.get("pending")).toBe(newEntry);
      expect(poolLoader!.handles[1].state.disposed).toBe(false);
    });
  });
}

function registerCase4(): void {
  describe("HTTP 连接受理与宿主连接", () => {
    it("GET 带 cwd 在加载期间切会话仍读取请求 root，不改变会话", async () => {
      const { dir, manager } = await pendingServer();
      const [requestedRoot, otherRoot] = [join(dir, "requested"), join(dir, "other")];
      for (const [index, root] of [requestedRoot, otherRoot].entries()) {
        mkdirSync(join(root, ".git"), { recursive: true });
        const store = new McpStore(join(root, "project.json"));
        store.upsert(
          normalizeServer(quietServer(index === 0 ? "requested-server" : "other-server")),
        );
        manager.projectStores.set(root, store);
      }
      manager.projectRoot = requestedRoot;
      manager.projectStore = manager.projectStores.get(requestedRoot);
      const original = manager.projectStoreFor.bind(manager);
      let release: () => void = () => {};
      let started = false;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      manager.projectStoreFor = async (root) => {
        if (root === requestedRoot) {
          started = true;
          await gate;
        }
        return original(root);
      };
      const route = makeRoutes(manager).find((item) => item.path === ROUTES.servers)!;
      const request = callHandler(
        route,
        unitShapeFakeReq("GET", `${ROUTES.servers}?cwd=${encodeURIComponent(requestedRoot)}`),
      );
      try {
        await pollUntil("GET 项目读取已挂起", () => started);
        await manager.setSession(otherRoot);
        release();
        const response = await request;
        expect(response.status).toBe(200);
        const body = response.payload as {
          cwd: string;
          servers: Array<{ name: string; scope: string }>;
        };
        expect(body.cwd).toBe(requestedRoot);
        expect(
          body.servers.filter((server) => server.scope === "project").map((server) => server.name),
        ).toEqual(["requested-server"]);
        expect(manager.projectRoot).toBe(otherRoot);
      } finally {
        release();
        manager.projectStoreFor = original;
      }
    });
  });
}

function registerCase5(): void {
  describe("HTTP 连接受理与宿主连接", () => {
    it("删除并重加同名禁用服务器后，旧 job 的迟到 ready 不覆盖新配置", async () => {
      const { manager, store } = await pendingServer();
      await manager.acceptConnection("pending", "global");
      await pollUntil("旧 SDK mount 已发起", () => poolLoader!.handles.length === 1);
      const oldHandle = poolLoader!.handles[0];
      await manager.remove("pending", "global");
      await manager.add(
        quietServer("pending", { command: "new-command", enabled: false }),
        "global",
      );
      expect(store.find("pending")?.command).toBe("new-command");
      expect(summaryView(manager).servers[0].status).toBe("disabled");
      poolLoader!.settleReady();
      await oldHandle.ready;
      await pollUntil("旧挂载已释放", () => oldHandle.state.disposed);
      expect(store.find("pending")?.command).toBe("new-command");
      expect(summaryView(manager).servers[0].status).toBe("disabled");
      expect(manager.middleware!.units.get("@global")!.connections.has("pending")).toBe(false);
      expect(poolLoader!.handles.length).toBe(1);
    });
  });
}

function registerCase6(): void {
  describe("HTTP 连接受理与宿主连接", () => {
    it("项目 PATCH 保存期间切换会话，响应和写入仍属于原请求 root", async () => {
      const { dir, manager } = await pendingServer();
      const [firstRoot, secondRoot] = [join(dir, "first"), join(dir, "second")];
      const stores = [firstRoot, secondRoot].map((root, index) => {
        mkdirSync(join(root, ".git"), { recursive: true });
        const store = new McpStore(join(root, "project.json"));
        store.upsert(normalizeServer(quietServer("shared", { command: `command-${index}` })));
        manager.projectStores.set(root, store);
        return store;
      });
      manager.projectRoot = firstRoot;
      manager.projectStore = stores[0];
      const originalSave = stores[0].save.bind(stores[0]);
      let release: () => void = () => {};
      let saveStarted = false;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      stores[0].save = async () => {
        saveStarted = true;
        await gate;
        await originalSave();
      };
      const route = makeRoutes(manager).find((item) => item.path === ROUTES.servers)!;
      const url = `${ROUTES.servers}?name=shared&scope=project&cwd=${encodeURIComponent(firstRoot)}`;
      const pending = callHandler(route, unitShapeFakeReq("PATCH", url, { enabled: false }));
      try {
        await pollUntil("项目 PATCH 已到保存闸门", () => saveStarted);
        await manager.setSession(secondRoot);
        release();
        const response = await pending;
        expect(response.status).toBe(202);
        const body = response.payload as {
          server: { command: string; status: string };
          summary: {
            cwd: string;
            servers: Array<{ name: string; scope: string; command: string; status: string }>;
          };
        };
        expect(body.server.command).toBe("command-0");
        expect(body.server.status).toBe("disabled");
        expect(body.summary.cwd).toBe(firstRoot);
        expect(
          body.summary.servers
            .filter((server) => server.scope === "project")
            .map((server) => [server.name, server.command, server.status]),
        ).toEqual([["shared", "command-0", "disabled"]]);
        expect(stores[0].find("shared")?.enabled).toBe(false);
        expect(stores[1].find("shared")?.enabled).toBe(true);
        expect(manager.projectRoot).toBe(secondRoot);
      } finally {
        release();
        stores[0].save = originalSave;
      }
    });
  });
}

function registerCase7(): void {
  describe("HTTP 连接受理与宿主连接", () => {
    it("宿主 connect 等待 SDK ready", async () => {
      const { manager } = await pendingServer();
      let settled = false;
      const connecting = manager.connect("pending", "global").then(() => {
        settled = true;
      });
      await pollUntil("SDK mount 已发起", () => poolLoader!.handles.length === 1);
      expect(settled).toBe(false);
      poolLoader!.settleReady();
      await connecting;
      expect(settled).toBe(true);
    });
  });
}

function registerCase8(): void {
  describe("HTTP 连接受理与宿主连接", () => {
    it("连接与断开写状态交错后重启仍保持停止", async () => {
      const { manager } = await pendingServer();
      const deps = orchestratorPorts.get();
      const originalStore = deps.configStore;
      let firstStarted = false;
      let secondStarted = false;
      let releaseFirst: () => void = () => {};
      let finishFirst: () => void = () => {};
      let finishSecond: () => void = () => {};
      const firstGate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      const firstDone = new Promise<void>((resolve) => {
        finishFirst = resolve;
      });
      const secondDone = new Promise<void>((resolve) => {
        finishSecond = resolve;
      });
      deps.configStore = {
        ...originalStore,
        async saveUserState(file, units) {
          const snapshot = new Map(
            [...units].map(([root, unit]) => [
              root,
              { ...unit, userDisabled: new Set(unit.userDisabled) },
            ]),
          );
          if (!firstStarted) {
            firstStarted = true;
            await firstGate;
            try {
              await originalStore.saveUserState(file, snapshot);
            } finally {
              finishFirst();
            }
          } else {
            secondStarted = true;
            try {
              await originalStore.saveUserState(file, snapshot);
            } finally {
              finishSecond();
            }
          }
        },
      };
      try {
        const accepted = manager.acceptConnection("pending", "global");
        await pollUntil("连接状态写入已挂起", () => firstStarted);
        const disconnect = manager.disconnectForRequest("pending", "global");
        // 让断开请求通过 root 解析。首笔仍在闸门内，第二笔不能抢写或提前发布禁用。
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(secondStarted).toBe(false);
        expect(manager.middleware!.disabledByRoot.has("@global")).toBe(false);
        releaseFirst();
        await Promise.all([accepted, disconnect]);
        expect(manager.middleware!.disabledByRoot.get("@global")?.has("pending")).toBe(true);
        await firstDone;
        await pollUntil("磁盘反映断开", () => secondStarted);
        await secondDone;
        const restarted = managerFixture("dsh-mcp-1187-restart-");
        restarted.manager.userStatePath = manager.userStatePath;
        restarted.store.upsert(normalizeServer(quietServer("pending")));
        await restarted.manager.initMiddleware();
        expect(restarted.manager.middleware!.disabledByRoot.get("@global")?.has("pending")).toBe(
          true,
        );
        expect(summaryView(restarted.manager).servers[0].status).toBe("stopped");
      } finally {
        releaseFirst();
        deps.configStore = originalStore;
      }
    });
  });
}

function registerCase9(): void {
  describe("HTTP 连接受理与宿主连接", () => {
    it("ledger 挂载后日志捕获失败，重试先释放旧实例再成功", async () => {
      const { manager } = await pendingServer();
      const logs = lifecyclePorts.get().logs;
      const capture = logs.capture;
      logs.capture = () => {
        throw new Error("fixture capture failed");
      };
      try {
        await manager.acceptConnection("pending", "global");
        await pollUntil("日志捕获失败", () => summaryView(manager).servers[0].status === "failed");
        expect(poolLoader!.handles.length).toBe(2);
        const oldHandle = poolLoader!.handles[1];
        logs.capture = capture;
        await manager.acceptConnection("pending", "global");
        await pollUntil("重试挂载新实例", () => poolLoader!.handles.length === 3);
        expect(oldHandle.state.disposed).toBe(true);
        const id = (poolLoader!.handles[2].config as { serverName: string }).serverName;
        (manager.ctx.tools as unknown as { entries: FakeToolEntry[] }).entries = [
          { name: `mcp__${id}__tool` },
        ];
        poolLoader!.settleReady();
        await pollUntil(
          "重试的 id 已回填",
          () =>
            manager.middleware!.units.get("@global")?.connections.get("pending")?.id !== undefined,
        );
        const entry = manager.middleware!.units.get("@global")!.connections.get("pending")!;
        expect(mountLedger.get(entry.id!)).toBeDefined();
        expect(poolLoader!.handles[2].state.disposed).toBe(false);
        expect(entry.error).toBeUndefined();
        expect(entry.status).toBe("connected");
      } finally {
        logs.capture = capture;
        poolLoader!.settleReady();
      }
    });
  });
}

function registerCase10(): void {
  describe("HTTP 连接受理与宿主连接", () => {
    it("宿主 disconnect 取消仍在项目配置校验中的 HTTP 连接", async () => {
      const { dir, manager } = await pendingServer();
      mkdirSync(join(dir, ".git"), { recursive: true });
      const store = new McpStore(join(dir, "project.json"));
      store.upsert(normalizeServer(quietServer("pending")));
      manager.projectRoot = dir;
      manager.projectStore = store;
      manager.projectStores.set(dir, store);
      const original = manager.projectStoreFor.bind(manager);
      let release: () => void = () => {};
      let started = false;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      manager.projectStoreFor = async (root) => {
        started = true;
        await gate;
        return original(root);
      };
      const accepted = manager.acceptConnection("pending", "project", dir);
      const result = accepted.then(
        () => "accepted",
        () => "cancelled",
      );
      await pollUntil("项目校验开始", () => started);
      await manager.disconnect("pending", "project");
      release();
      expect(await result).toBe("cancelled");
      expect(poolLoader!.handles.length).toBe(0);
    });
  });
}

function registerCase11(): void {
  describe("HTTP 连接受理与宿主连接", () => {
    it("项目请求的空 cwd 不回落到其他会话", async () => {
      const { dir, manager } = await pendingServer();
      const store = new McpStore(join(dir, "project.json"));
      store.upsert(normalizeServer(quietServer("pending")));
      manager.projectRoot = dir;
      manager.projectStore = store;
      manager.projectStores.set(dir, store);
      await expect(manager.acceptConnection("pending", "project", "")).rejects.toThrow();
      expect(poolLoader!.handles.length).toBe(0);
    });
  });
}

function registerCase12(): void {
  describe("HTTP 连接受理与宿主连接", () => {
    it("失败后 SSE 通知可读取脱敏摘要", async () => {
      const { manager, store } = await pendingServer();
      const secret = "fixture-private-value-1187";
      store.upsert(normalizeServer(quietServer("pending", { env: { TOKEN: secret } })));
      const originalLoad = poolLoader!.load;
      let rejectLoad: (error: Error) => void = () => {};
      let loadStarted = false;
      // 持续故障夹具：首次 load 挂起等 reject，其后每次 load 都按同一错因立即拒绝。
      // 装载失败的合法后续是同 tick 再次触达；换新挂起 promise 会让它永不 settle，
      // entry 卡在 connecting，本用例等的「失败后 SSE 广播」永不到来。
      let failure: Error | undefined;
      poolLoader!.load = () => {
        loadStarted = true;
        if (failure !== undefined) return Promise.reject(failure);
        return new Promise((_, reject) => {
          rejectLoad = reject;
        });
      };
      const res = fakeRes();
      makeEventsRoute(manager).handler(unitShapeFakeReq("GET", ROUTES.events), res);
      const observed: unknown[] = [];
      const off = manager.onStatus(() => {
        observed.push(summaryView(manager).servers[0].status);
        manager.sseHub?.broadcast(sseData({ type: "summary" }));
      });
      try {
        const route = makeRoutes(manager).find((item) => item.path === ROUTES.connect)!;
        expect(
          (
            await callHandler(
              route,
              unitShapeFakeReq("POST", `${ROUTES.connect}?name=pending&scope=global`),
            )
          ).status,
        ).toBe(202);
        await pollUntil("SDK load 已发起", () => loadStarted);
        await pollUntil("连接中 SSE 状态广播", () => observed.includes("connecting"));
        const beforeFailure = res.state.body;
        // 显式驱动已存在的宏任务竞态：用一个 0-timer 排一次重试触达，使其明确排在
        // 失败通知的 setTimeout(0) 合并之前到达；reject 的微任务先置 failed。
        let retryDone: () => void = () => {};
        const retryGate = new Promise<void>((resolve) => {
          retryDone = resolve;
        });
        const retryTimer = setTimeout(() => {
          manager.reconcileServers();
          retryDone();
        }, 0);
        failure = new Error(`SDK failed ${secret}`);
        rejectLoad(failure);
        await retryGate;
        clearTimeout(retryTimer);
        await pollUntil("失败状态 SSE 广播", () => observed.includes("failed"));
        expect(res.state.body.slice(beforeFailure.length)).toContain('"type":"summary"');
        const summary = JSON.stringify(manager.summary());
        expect(summary).toContain("SDK failed");
        expect(summary).toContain("[REDACTED]");
        expect(summary).not.toContain(secret);
        expect(res.state.body).not.toContain(secret);
      } finally {
        off();
        manager.sseHub?.dispose();
        poolLoader!.load = originalLoad;
      }
    });
  });
}

function registerCase13(): void {
  describe("HTTP 连接受理与宿主连接", () => {
    it("HTTP 失败后宿主成功连接不保留失败覆盖状态", async () => {
      const { manager } = await pendingServer();
      const originalLoad = poolLoader!.load;
      poolLoader!.load = async () => {
        throw new Error("fixture load failed");
      };
      await manager.acceptConnection("pending", "global");
      await pollUntil(
        "HTTP 失败状态可读",
        () => summaryView(manager).servers[0].status === "failed",
      );
      poolLoader!.load = originalLoad;
      const connecting = manager.connect("pending", "global");
      await pollUntil("宿主重新挂载", () => poolLoader!.handles.length === 1);
      poolLoader!.settleReady();
      await connecting;
      const id = manager.middleware!.units.get("@global")!.connections.get("pending")!.id;
      expect(id).toBeDefined();
      (manager.ctx.tools as unknown as { entries: FakeToolEntry[] }).entries = [
        { name: `mcp__${id}__tool` },
      ];
      expect(summaryView(manager).servers[0].status).toBe("connected");
      expect(JSON.stringify(manager.summary())).not.toContain("fixture load failed");
    });
  });
}

function registerCase14(): void {
  describe("HTTP 连接受理与宿主连接", () => {
    it("同名项目连接按请求 root 隔离，切换会话不改变在途连接", async () => {
      const { dir, manager } = await pendingServer();
      const roots = [join(dir, "one"), join(dir, "two")];
      for (const root of roots) {
        mkdirSync(join(root, ".git"), { recursive: true });
        const store = new McpStore(join(root, "project.json"));
        store.upsert(normalizeServer(quietServer("pending")));
        manager.projectStores.set(root, store);
      }
      await manager.setSession(roots[0]);
      await manager.acceptConnection("pending", "project", roots[0]);
      await manager.setSession(roots[1]);
      await manager.acceptConnection("pending", "project", roots[1]);
      await pollUntil("两个 root 均已挂载", () => poolLoader!.handles.length === 2);
      expect(manager.middleware!.units.get(roots[0])!.connections.has("pending")).toBe(true);
      expect(manager.middleware!.units.get(roots[1])!.connections.has("pending")).toBe(true);
      await manager.disconnectForRequest("pending", "project", roots[0]);
      expect(manager.middleware!.units.get(roots[0])!.connections.has("pending")).toBe(false);
      expect(manager.middleware!.units.get(roots[1])!.connections.has("pending")).toBe(true);
      poolLoader!.settleReady();
    });
  });
}

function workspaces(dir: string) {
  const paths = ["A", "B", "C", "D"].map((name) => join(dir, name));
  for (const path of paths) mkdirSync(join(path, ".git"), { recursive: true });
  return paths;
}

function serverRequest(manager: ReturnType<typeof managerFixture>["manager"]) {
  const route = makeRoutes(manager).find((item) => item.path === ROUTES.servers)!;
  return (method: string, query: string, body?: unknown) =>
    callHandler(route, unitShapeFakeReq(method, ROUTES.servers + query, body));
}

function registerWriteTests() {
  it.each(["user", "dsh"])("拒绝 %s 家目录作为项目根，Windows 忽略大小写且不开库", async (home) => {
    const { manager, dir } = managerFixture("mcp-home-");
    const [a] = workspaces(dir);
    const windows = process.platform === "win32";
    const key = home === "dsh" ? "DSH_HOME" : windows ? "USERPROFILE" : "HOME";
    const previous = process.env[key];
    const path = home === "dsh" ? join(a, ".dsh") : a;
    const opened: string[] = [];
    manager.projectStoreFor = async (root) => {
      opened.push(root);
      throw new Error("unexpected project store");
    };
    try {
      process.env[key] = windows ? path.toLowerCase() : path;
      const result = await serverRequest(manager)("POST", "", {
        ...quietServer("same"),
        scope: "project",
        cwd: a,
        enabled: false,
      });
      expect(result).toEqual({ status: 400, payload: { error: "invalid project cwd" } });
      expect(opened).toEqual([]);
      expect(manager.projectStores.size).toBe(0);
    } finally {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
  });

  it.each(["POST", "PATCH"])("%s 去掉 serverCwd 首尾空白并拒绝纯空白", async (method) => {
    const { manager, dir } = managerFixture("mcp-trim-");
    const [a, , c, d] = workspaces(dir);
    const request = serverRequest(manager);
    const input = { ...quietServer("same"), scope: "project", cwd: a, enabled: false };
    if (method === "PATCH") await manager.add({ ...input, cwd: d }, "project", a);
    const query = method === "POST" ? "" : "?name=same&scope=project&cwd=" + encodeURIComponent(a);
    const send = (serverCwd: string) =>
      request(method, query, method === "POST" ? { ...input, serverCwd } : { serverCwd });
    expect(await send("   ")).toEqual({
      status: 400,
      payload: { error: "serverCwd must be a non-empty string or null" },
    });
    const response = await send(`  ${c}  `);
    expect(response.status).toBe(method === "POST" ? 201 : 200);
    expect(response.payload).toMatchObject({ server: { cwd: c }, summary: { projectRoot: a } });
    const disk = new McpStore(manager.projectStores.get(a)!.path);
    expect(JSON.parse(readFileSync(disk.path, "utf8")).servers).toMatchObject([
      { name: "same", cwd: c },
    ]);
    await disk.load();
    expect(disk.find("same")!.cwd).toBe(c);
  });

  it("PATCH 禁用落盘失败恢复旧配置，保留挂起连接，后续保存不带入失败更新", async () => {
    const { manager, store } = await pendingServer();
    await store.save();
    const previous = store.find("pending")!;
    await manager.acceptConnection("pending", "global");
    await pollUntil("SDK mount 已发起", () => poolLoader!.handles.length === 1);
    const connections = manager.middleware!.units.get("@global")!.connections;
    const entry = connections.get("pending")!;
    const save = store.save;
    store.save = async () => {
      throw new Error("write failed");
    };
    try {
      const result = await serverRequest(manager)("PATCH", "?name=pending&scope=global", {
        command: "failed-command",
        enabled: false,
      });
      expect(result).toEqual({ status: 400, payload: { error: "write failed" } });
      expect(store.find("pending")).toBe(previous);
      expect(connections.get("pending")).toBe(entry);
    } finally {
      store.save = save;
      poolLoader!.settleReady();
    }
    await pollUntil("原连接完成", () => entry.id !== undefined);
    expect(poolLoader!.handles[0].state.disposed).toBe(false);
    await store.save();
    const disk = new McpStore(store.path);
    await disk.load();
    expect(disk.find("pending")).toEqual(previous);
  });

  it("PATCH 落盘失败不覆盖保存期间已替换的同名配置", async () => {
    const { manager, store } = managerFixture("mcp-replaced-");
    store.upsert(normalizeServer(quietServer("same")));
    const newer = normalizeServer(quietServer("same", { command: "newer" }));
    store.save = async () => {
      store.upsert(newer);
      throw new Error("write failed");
    };
    await expect(manager.update("same", { command: "failed" })).rejects.toThrow("write failed");
    expect(store.find("same")).toBe(newer);
  });

  it("新建和删除落盘失败时后续保存不带入失败的改动", async () => {
    const { manager, dir } = managerFixture("mcp-write-error-");
    const [a, b] = workspaces(dir);
    await manager.setSession(b);
    const src = normalizeServer(quietServer("same", { enabled: false }));
    await manager.add(src, "project", a);
    const store = manager.projectStores.get(a)!;
    const save = store.save.bind(store);
    store.save = async () => {
      throw new Error("write failed");
    };
    const request = serverRequest(manager);
    const query = "?name=same&scope=project&cwd=" + encodeURIComponent(a);
    const failed = await request("POST", "", {
      ...src,
      name: "new",
      scope: "project",
      cwd: a,
      serverCwd: null,
    });
    expect(failed).toEqual({ status: 400, payload: { error: "write failed" } });
    expect(await request("DELETE", query)).toEqual({
      status: 400,
      payload: { error: "write failed" },
    });
    store.save = save;
    await manager.add({ ...src, name: "other" }, "project", a);
    const disk = new McpStore(store.path);
    await disk.load();
    expect(disk.data.servers.map((s) => s.name)).toEqual(["same", "other"]);
    expect(manager.projectRoot).toBe(b);
  });

  it("拒绝冲突的项目定位和不存在的目标目录", async () => {
    const { manager, dir } = managerFixture("mcp-ambiguous-");
    const [a, b] = workspaces(dir);
    const request = serverRequest(manager);
    const input = { ...quietServer("same"), scope: "project", cwd: a, enabled: false };
    const query = "?cwd=" + encodeURIComponent(b);
    expect((await request("POST", query, input)).status).toBe(400);
    expect((await request("POST", query + "&cwd=" + encodeURIComponent(a), input)).status).toBe(
      400,
    );
    expect((await request("POST", "", { ...input, cwd: join(b, "missing") })).status).toBe(400);
    expect(manager.projectStores.size).toBe(0);
  });
  it.each([undefined, "", "   ", "relative"])("项目写入拒绝 cwd=%j，不得回落 B", async (cwd) => {
    const { dir, manager } = managerFixture("mcp-target-");
    const [, b] = workspaces(dir);
    await manager.setSession(b);
    const store = manager.projectStore!;
    store.upsert(normalizeServer(quietServer("same", { enabled: false })));
    await store.save();
    const before = store.snapshot;
    // 旧实现会将相对路径解析到测试进程目录。即使回归也不允许打开沙箱外的 store。
    const open = manager.projectStoreFor.bind(manager);
    manager.projectStoreFor = async (root) => {
      if (root !== b) throw new Error("outside test sandbox");
      return open(root);
    };
    const request = serverRequest(manager);
    const query =
      "?name=same&scope=project" + (cwd === undefined ? "" : "&cwd=" + encodeURIComponent(cwd));
    for (const [method, response] of [
      [
        "POST",
        await request("POST", "", {
          ...quietServer("added"),
          scope: "project",
          cwd,
          enabled: false,
        }),
      ],
      ["PATCH", await request("PATCH", query, { command: "changed" })],
      ["DELETE", await request("DELETE", query)],
    ] as const) {
      expect(response.status, method).toBe(400);
      expect(response.payload).toMatchObject({ error: expect.stringMatching(/cwd/) });
    }
    expect(store.snapshot).toBe(before);
    expect(await store.changedOnDisk()).toBe(false);
  });

  it("POST 保存时切到 B，启动连接、响应、重载仍属于 A", async () => {
    const { dir, manager } = managerFixture("mcp-pin-");
    manager.userStatePath = join(dir, "user-state.json");
    await manager.initMiddleware();
    const [a, b] = workspaces(dir);
    const store = (await manager.projectStoreFor(a))!;
    const save = store.save.bind(store);
    store.save = async () => {
      await manager.setSession(b);
      await save();
    };
    const request = serverRequest(manager);
    const result = await request("POST", "", { ...quietServer("same"), scope: "project", cwd: a });
    expect(result.status).toBe(201);
    expect(result.payload).toMatchObject({
      summary: { projectRoot: a, servers: [{ name: "same", scope: "project" }] },
    });
    expect(manager.projectRoot).toBe(b);
    expect(manager.projectStore!.find("same")).toBeUndefined();
    const disk = new McpStore(store.path);
    await disk.load();
    expect(disk.find("same")!.command).toBe("dsh-noop-cmd");
    await pollUntil(
      "连接属于 A",
      () => manager.middleware!.units.get(a)?.connections.has("same") === true,
    );
    expect(manager.middleware!.units.get(b)?.connections.has("same")).not.toBe(true);
  });

  it("stdio 目录 C 传给连接器，PATCH 省略保留、显式清空删除，旧 cwd 可更新为 D", async () => {
    const { manager, dir } = managerFixture("mcp-child-");
    manager.userStatePath = join(dir, "user-state.json");
    await manager.initMiddleware();
    const [a, b, c, d] = workspaces(dir);
    await manager.setSession(b);
    const request = serverRequest(manager);
    const query = "?name=same&scope=project&cwd=" + encodeURIComponent(a);
    const created = await request("POST", "", {
      ...quietServer("same"),
      scope: "project",
      cwd: a,
      serverCwd: c,
    });
    expect(created.status).toBe(201);
    expect(created.payload).toMatchObject({ server: { cwd: c }, summary: { projectRoot: a } });
    await pollUntil("连接器收到配置", () => poolLoader!.handles.length === 1);
    expect(poolLoader!.handles[0].config).toMatchObject({ cwd: c, command: "dsh-noop-cmd" });
    expect(manager.middleware!.units.get(a)?.connections.has("same")).toBe(true);
    expect(manager.middleware!.units.get(b)?.connections.has("same")).not.toBe(true);
    const store = manager.projectStores.get(a)!;
    const reload = async () => {
      const disk = new McpStore(store.path);
      await disk.load();
      return disk.find("same")!;
    };
    expect((await reload()).cwd).toBe(c);
    expect((await request("PATCH", query, { enabled: false, description: "edit" })).status).toBe(
      202,
    );
    expect(await reload()).toMatchObject({ cwd: c, description: "edit" });
    expect((await request("PATCH", query, { cwd: d })).status).toBe(200);
    expect((await reload()).cwd).toBe(d);
    expect((await request("PATCH", query, { cwd: a, serverCwd: null })).status).toBe(200);
    expect(await reload()).not.toHaveProperty("cwd");
    expect((await request("PATCH", query, { serverCwd: c })).status).toBe(200);
    expect((await reload()).cwd).toBe(c);
    expect(
      (
        await request("PATCH", query, {
          transport: "streamable-http",
          url: "http://127.0.0.1:1/search",
          serverCwd: d,
        })
      ).status,
    ).toBe(200);
    expect(await reload()).not.toHaveProperty("cwd");
    expect(manager.projectRoot).toBe(b);
  });

  it.each(["global", "project"])(
    "旧 POST %s 单 cwd 与新请求的缺省、清空分别落盘",
    async (scope) => {
      const { manager, dir } = managerFixture("mcp-legacy-");
      const [a, b, c] = workspaces(dir);
      await manager.setSession(b);
      const request = serverRequest(manager);
      const input = { ...quietServer("old"), scope, enabled: false };
      const cwd = scope === "project" ? a : c;
      const query = scope === "project" ? "?cwd=" + encodeURIComponent(a) : "";
      expect((await request("POST", "", { ...input, cwd })).status).toBe(201);
      expect((await request("POST", query, { ...input, name: "missing" })).status).toBe(201);
      expect(
        (await request("POST", "", { ...input, name: "null", cwd, serverCwd: null })).status,
      ).toBe(201);
      expect(
        (await request("POST", "", { ...input, name: "invalid", cwd, serverCwd: 12 })).status,
      ).toBe(400);
      const disk = new McpStore(
        scope === "project" ? manager.projectStores.get(a)!.path : manager.store.path,
      );
      await disk.load();
      expect(disk.data.servers.map((s) => s.name)).toEqual(["old", "missing", "null"]);
      expect(disk.find("old")!.cwd).toBe(cwd);
      expect(disk.find("missing")).not.toHaveProperty("cwd");
      expect(disk.find("null")).not.toHaveProperty("cwd");
      expect(manager.projectRoot).toBe(b);
    },
  );
}
