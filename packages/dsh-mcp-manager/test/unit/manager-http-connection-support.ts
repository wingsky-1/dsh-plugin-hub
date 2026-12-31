/** HTTP 连接受理相关用例注册；测试生命周期由调用方提供。 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { describe, expect, it } from "vitest";
import { catalogDirectory } from "../../src/server/catalog/interface.ts";
import { callHandler, fakeRes, linkDirectory, pollUntil } from "../helpers.ts";
import type { FakeToolEntry } from "../helpers.ts";
import { makeEventsRoute, makeRoutes, ROUTES } from "../../src/server/api/interface.ts";
import { sseData } from "../../../../shared/host-utils.js";
import { lifecyclePorts } from "../../src/server/servers/lifecycle/impl/service/index.ts";
import { mountLedger } from "../../src/server/servers/lifecycle/interface.ts";
import { orchestratorPorts } from "../../src/server/connection/orchestrator/impl/service/index.ts";
import { unitShapeFakeReq } from "./unit-shape-routes-support.ts";
import {
  managerFixture,
  tempDirs,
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
  registerColdConnectionTests();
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

function registerColdConnectionTests(): void {
  it.each([0, 30])(
    "冷启动 PATCH 启用遇状态保存失败不挂载，配置仍可重载并重试（%i ms）",
    async (delay) => {
      const { manager, store } = await pendingServer();
      const deps = orchestratorPorts.get();
      const original = deps.configStore;
      const broken = '{"private":';
      writeFileSync(manager.userStatePath, broken);
      deps.configStore = {
        ...original,
        async saveUserState(...args) {
          if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
          await original.saveUserState(...args);
        },
      };
      const message = "dsh-mcp-manager: user state save failed (invalid JSON or state)";
      try {
        const result = await serverRequest(manager)("PATCH", "?name=pending&scope=global", {
          command: "new-command",
          enabled: true,
        });
        expect(result).toEqual({ status: 400, payload: { error: message } });
      } finally {
        deps.configStore = original;
      }
      expect(summaryView(manager).servers[0]).toMatchObject({ status: "failed", error: message });
      const unit = manager.middleware!.units.get("@global")!;
      expect(unit.inFlight.has("pending")).toBe(false);
      expect(unit.connections.has("pending")).toBe(false);
      expect(poolLoader!.handles).toHaveLength(0);
      expect(readFileSync(manager.userStatePath, "utf8")).toBe(broken);
      // mcp.json 已成功提交，后续 user-state.json 失败不得回滚配置或毒化队列。
      const disk = new McpStore(store.path);
      await disk.load();
      expect(disk.find("pending")?.command).toBe("new-command");
      writeFileSync(manager.userStatePath, "{}");
      await manager.acceptConnection("pending", "global");
      await pollUntil("修复后只挂载一次", () => poolLoader!.handles.length === 1);
      poolLoader!.settleReady();
      await pollUntil("重试连接完成", () => unit.connections.get("pending")?.id !== undefined);
      const id = unit.connections.get("pending")!.id;
      (manager.ctx.tools as unknown as { entries: FakeToolEntry[] }).entries = [
        { name: `mcp__${id}__tool` },
      ];
      await pollUntil(
        "重试状态已发布",
        () => summaryView(manager).servers[0].status === "connected",
      );
      expect(poolLoader!.handles).toHaveLength(1);
      expect(summaryView(manager).servers[0].status).toBe("connected");
    },
  );

  it("冷启动共享初始化只推迟显式连接的目标，状态写失败不影响其它服务器", async () => {
    const { manager, store } = await pendingServer();
    for (const name of ["second", "other"]) store.upsert(normalizeServer(quietServer(name)));
    writeFileSync(manager.userStatePath, "{");
    const opening = manager.middleware!.projectUnitFor("@global");
    const failed = ["pending", "second"].map((name) =>
      expect(manager.connect(name, "global")).rejects.toThrow("user state save failed"),
    );
    await Promise.all(failed);
    const unit = (await opening)!;
    await pollUntil(
      "其它服务器仍自动挂载",
      () => unit.connections.has("other") && poolLoader!.handles.length === 1,
    );
    expect([...unit.connections.keys()]).toEqual(["other"]);
    expect([...unit.inFlight.keys()]).toEqual(["other"]);
    expect(poolLoader!.handles).toHaveLength(1);
    poolLoader!.settleReady();
    await pollUntil("其它服务器已就绪", () => unit.connections.get("other")?.id !== undefined);
  });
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
      const { manager } = await pendingServer();
      const [first, second] = workspaceInputs();
      const firstRoot = realpathSync.native(first);
      const secondRoot = realpathSync.native(second);
      const stores = [firstRoot, secondRoot].map((root, index) => {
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
      const url = `${ROUTES.servers}?name=shared&scope=project&cwd=${encodeURIComponent(first)}`;
      const pending = callHandler(route, unitShapeFakeReq("PATCH", url, { enabled: false }));
      try {
        await pollUntil("项目 PATCH 已到保存闸门", () => saveStarted);
        await manager.setSession(second);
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
        // 独立触发首次惰性挂载，等它失败后再显式连接，不能依赖状态保存前抢跑。
        const unit = (await manager.middleware!.projectUnitFor("@global"))!;
        await pollUntil("首次惰性挂载失败", () => !unit.inFlight.has("pending"));
        expect(poolLoader!.handles).toHaveLength(1);
        expect(unit.connections.get("pending")?.status).toBe("failed");
        await manager.acceptConnection("pending", "global");
        await pollUntil("日志捕获失败", () => summaryView(manager).servers[0].status === "failed");
        expect(poolLoader!.handles[0].state.disposed).toBe(true);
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

// 故意把 TEMP 原始拼写传给路由。只有库、连接和响应按物理根断言，子进程 cwd 保留原值。
function workspaceInputs() {
  const dir = mkdtempSync(join(tmpdir(), "mcp-input-"));
  tempDirs.push(dir);
  return workspaces(dir);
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

async function assertProjectPathConverges(
  manager: ReturnType<typeof managerFixture>["manager"],
  dir: string,
  inputCwd: string,
  expectedRoot: string,
  serverName: string,
  query = "",
  fields: Record<string, unknown> = {},
) {
  const root = realpathSync.native(expectedRoot);
  manager.userStatePath = join(dir, "user-state.json");
  await manager.initMiddleware();
  await manager.setSession(inputCwd);
  const response = await serverRequest(manager)("POST", query, {
    ...quietServer(serverName),
    scope: "project",
    cwd: inputCwd,
    ...fields,
  });
  expect(response.status).toBe(201);
  expect(response.payload).toMatchObject({ summary: { projectRoot: root } });
  expect(manager.projectRoot).toBe(root);
  expect([...manager.projectStores.keys()]).toEqual([root]);
  await pollUntil(
    `${serverName} 进入真实 root 单元`,
    () => manager.middleware?.units.get(root)?.connections.has(serverName) === true,
  );
  expect(manager.middleware?.units.has(inputCwd)).toBe(false);
  return response;
}

/** 保留真实 save 链、序列化与原子落盘，仅令指定次写盘失败。 */
function failSnapshot(store: McpStore, at: number) {
  const writer = store as unknown as { writeSnapshot(): Promise<void> };
  const write = writer.writeSnapshot.bind(store);
  let calls = 0;
  writer.writeSnapshot = async () => {
    if (++calls === at) throw new Error("write failed");
    await write();
  };
  return () => calls;
}

function registerConcurrentWrites() {
  it("并发写首次打开同一项目时共用同一实例和磁盘快照", async () => {
    const { manager, dir } = managerFixture("mcp-cold-");
    const [a] = workspaces(dir);
    const [first, second] = await Promise.all([
      manager.projectStoreFor(a),
      manager.projectStoreFor(a),
    ]);
    expect(first).toBeDefined();
    expect(second).toBe(first);
    await Promise.all(
      ["one", "two"].map((name) =>
        manager.add(quietServer(name, { enabled: false }), "project", { root: a }),
      ),
    );
    expect(JSON.parse(readFileSync(first!.path, "utf8")).servers).toMatchObject([
      { name: "one" },
      { name: "two" },
    ]);
    expect(await first!.changedOnDisk()).toBe(false);
  });

  it("JS 直传 null 定位参数时全局写入不会解引用空对象", async () => {
    const { manager, store } = managerFixture("mcp-null-");
    await manager.add(quietServer("direct", { enabled: false }), "global", JSON.parse("null"));
    expect(store.find("direct")?.enabled).toBe(false);
  });

  it.each(["first", "second", "update", "remove", "same-name"] as const)(
    "并发写 %s 失败条目不进入成功快照，内存、文件、重载一致",
    async (scenario) => {
      const { manager, store } = managerFixture("mcp-concurrent-");
      const config = (name: string) => normalizeServer(quietServer(name, { enabled: false }));
      const a = config("A");
      const b = config("B");
      const c = config("C");
      const updated = { ...c, command: "changed" };
      if (["update", "remove", "same-name"].includes(scenario)) await manager.add(c);
      const failAt = scenario === "second" ? 2 : 1;
      const calls = failSnapshot(store, failAt);
      const first = () => {
        if (scenario === "remove") return manager.remove("C");
        if (scenario === "same-name") return manager.update("C", { description: "failed" });
        return manager.add(a);
      };
      const patch = scenario === "update" || scenario === "same-name";
      const results = await Promise.allSettled([
        first(),
        patch ? manager.update("C", { command: "changed" }) : manager.add(b),
      ]);
      expect(calls()).toBe(2);
      expect(results[failAt - 1]).toMatchObject({
        status: "rejected",
        reason: new Error("write failed"),
      });
      expect(results[2 - failAt].status).toBe("fulfilled");
      const expected = {
        first: [b],
        second: [a],
        update: [updated],
        remove: [c, b],
        "same-name": [updated],
      }[scenario];
      expect(store.data.servers).toEqual(expected);
      expect(JSON.parse(readFileSync(store.path, "utf8")).servers).toEqual(expected);
      expect(await store.changedOnDisk()).toBe(false);
      const disk = new McpStore(store.path);
      await disk.load();
      expect(disk.data.servers).toEqual(expected);
    },
  );

  it("并发同名新建在前一笔回滚后重新检查存在性", async () => {
    const { manager, store } = managerFixture("mcp-retry-");
    const input = quietServer("same", { enabled: false });
    failSnapshot(store, 1);
    const [failed, added] = await Promise.allSettled([
      manager.add(input),
      manager.add({ ...input, command: "newer" }),
    ]);
    expect(failed.status).toBe("rejected");
    expect(added.status).toBe("fulfilled");
    expect(store.find("same")?.command).toBe("newer");
    expect(JSON.parse(readFileSync(store.path, "utf8")).servers).toEqual(store.data.servers);
  });
}

function registerDirectoryTests() {
  it("全局 .dsh 尚不存在时，目录链接或 TEMP 短名祖先仍须在开库前拒绝", async () => {
    const { manager, dir } = managerFixture("mcp-missing-home-");
    // 故意保留原始 TEMP 拼写，Windows CI 下可包含 RUNNER~1。另建链接覆盖无短名的卷。
    const project = mkdtempSync(join(tmpdir(), "mcp-global-parent-"));
    const previous = process.env.DSH_HOME;
    try {
      mkdirSync(join(project, ".git"));
      const root = realpathSync.native(project);
      const alias = join(dir, "alias");
      linkDirectory(project, alias);
      const opened: string[] = [];
      manager.projectStoreFor = async (path) => {
        opened.push(String(path));
        throw new Error("unexpected project store");
      };
      const request = serverRequest(manager);
      const query = "?name=protected&scope=project&cwd=" + encodeURIComponent(root);
      const denied = { status: 400, payload: { error: "invalid project cwd" } };
      for (const parent of [alias, project]) {
        process.env.DSH_HOME = join(parent, ".dsh");
        expect(existsSync(process.env.DSH_HOME)).toBe(false);
        expect(
          await request("POST", "", { ...quietServer("new"), scope: "project", cwd: root }),
        ).toEqual(denied);
        expect(await request("PATCH", query, { enabled: false })).toEqual(denied);
        expect(await request("DELETE", query)).toEqual(denied);
        expect(opened).toEqual([]);
        expect(manager.projectStores.size).toBe(0);
        expect(existsSync(join(root, ".dsh"))).toBe(false);
      }
    } finally {
      if (previous === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = previous;
      rmSync(project, { recursive: true, force: true });
    }
  });

  it("Windows 8.3 临时路径在会话、写根、store 和连接池中收敛为同一物理根", async (context) => {
    if (process.platform !== "win32") {
      context.skip();
      return;
    }
    const shortTemp = tmpdir();
    const nativeTemp = realpathSync.native(shortTemp);
    // 只有当前进程确实通过含 ~ 的 8.3 路径访问临时目录时才运行这条 Windows 特例。
    // 其余 Windows NTFS 配置仍由上面的跨平台目录链接回归覆盖，不把系统能力缺失误报成失败。
    if (!shortTemp.includes("~") || shortTemp === nativeTemp) {
      context.skip();
      return;
    }

    const { manager, dir } = managerFixture("mcp-short-path-");
    const project = mkdtempSync(join(nativeTemp, "mcp-83-project-"));
    tempDirs.push(project);
    mkdirSync(join(project, ".git"), { recursive: true });
    const shortProject = join(shortTemp, basename(project));
    const realProject = realpathSync.native(project);
    expect(realpathSync.native(shortProject)).toBe(realProject);

    const previous = process.env.DSH_HOME;
    try {
      // DSH_HOME 故意留在未创建状态，确保 assertProjectRoot 也走同一祖先归一口径。
      process.env.DSH_HOME = join(dir, "missing-global-home");
      await assertProjectPathConverges(manager, dir, shortProject, realProject, "short-path");
    } finally {
      if (previous === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = previous;
    }
  });

  it.each(["home", "parent", "dot-dsh"])(
    "项目目录链接 %s 不得写全局配置或打开项目库",
    async (kind) => {
      const { manager, store, dir } = managerFixture("mcp-link-home-");
      const [home, parent, project] = workspaces(dir);
      const globalHome = join(kind === "home" ? home : parent, ".dsh");
      const key = process.platform === "win32" ? "USERPROFILE" : "HOME";
      const previous = { [key]: process.env[key], DSH_HOME: process.env.DSH_HOME };
      process.env[key] = home;
      process.env.DSH_HOME = globalHome;
      try {
        store.path = join(globalHome, "@wingsky-1", "dsh-mcp-manager", "mcp.json");
        store.upsert(normalizeServer(quietServer("protected", { enabled: false })));
        await store.save();
        const before = readFileSync(store.path, "utf8");
        const alias = join(dir, "alias");
        if (kind === "dot-dsh") linkDirectory(globalHome, join(project, ".dsh"));
        linkDirectory(kind === "home" ? home : kind === "parent" ? parent : project, alias);
        const opened: string[] = [];
        manager.projectStoreFor = async (root) => {
          opened.push(String(root));
          throw new Error("unexpected project store");
        };
        const request = serverRequest(manager);
        const denied = { status: 400, payload: { error: "invalid project cwd" } };
        expect(
          await request("POST", "", {
            ...quietServer("new"),
            scope: "project",
            cwd: alias,
            enabled: false,
          }),
        ).toEqual(denied);
        expect(
          await request("DELETE", "?name=protected&scope=project&cwd=" + encodeURIComponent(alias)),
        ).toEqual(denied);
        expect(opened).toEqual([]);
        expect(manager.projectStores.size).toBe(0);
        expect(readFileSync(store.path, "utf8")).toBe(before);
      } finally {
        for (const [name, value] of Object.entries(previous)) {
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        }
      }
    },
  );

  it("项目真实路径与目录链接的读写共用一个库，定位允许末尾分隔符", async () => {
    const { manager, dir } = managerFixture("mcp-link-project-");
    const [a, child] = workspaceInputs();
    const root = realpathSync.native(a);
    const alias = join(dir, "alias");
    linkDirectory(a, alias);
    const request = serverRequest(manager);
    const query = (cwd: string) => "?cwd=" + encodeURIComponent(cwd);
    const created = await assertProjectPathConverges(
      manager,
      dir,
      alias,
      root,
      "one",
      query(alias + "/"),
      { serverCwd: child },
    );
    expect(created.payload).toMatchObject({ server: { cwd: child } });
    const store = manager.projectStores.get(root)!;
    expect(store.path).toBe(join(root, ".dsh", "@wingsky-1", "dsh-mcp-manager", "mcp.json"));
    expect(
      (
        await request("POST", query(a), {
          ...quietServer("two", { enabled: false }),
          scope: "project",
          cwd: alias,
          serverCwd: child,
        })
      ).status,
    ).toBe(201);
    const changed = await request("PATCH", query(alias) + "&name=one&scope=project", {
      serverCwd: null,
    });
    expect(changed.payload).toMatchObject({ summary: { projectRoot: root } });
    expect(store.find("one")).not.toHaveProperty("cwd");
    for (const cwd of [a, root, alias]) {
      const result = await request("GET", query(cwd));
      expect(result.payload).toMatchObject({
        projectRoot: root,
        servers: [{ name: "one" }, { name: "two" }],
      });
      expect(manager.projectStores.size).toBe(1);
      expect(manager.projectStores.get(root)).toBe(store);
    }
    expect((await request("DELETE", query(alias) + "&name=one&scope=project")).status).toBe(200);
    expect(JSON.parse(readFileSync(store.path, "utf8")).servers).toMatchObject([
      { name: "two", cwd: child },
    ]);
  });

  it("全局 POST 同传 cwd 和 serverCwd 明确拒绝且不写配置", async () => {
    const { manager, store, dir } = managerFixture("mcp-double-");
    const input = {
      ...quietServer("ambiguous"),
      scope: "global",
      cwd: dir,
      serverCwd: null,
      enabled: false,
    };
    expect(await serverRequest(manager)("POST", "", input)).toEqual({
      status: 400,
      payload: { error: "ambiguous serverCwd and cwd" },
    });
    expect(store.data.servers).toEqual([]);
    expect(store.snapshot).toBeNull();
  });
}

function registerWriteTests() {
  registerDirectoryTests();
  registerConcurrentWrites();
  it.each(["user", "dsh"])("拒绝 %s 家目录作为项目根，Windows 忽略大小写且不开库", async (home) => {
    const { manager } = managerFixture("mcp-home-");
    const [a] = workspaceInputs();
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
    const { manager } = managerFixture("mcp-trim-");
    const [a, , c, d] = workspaceInputs();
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
    expect(response.payload).toMatchObject({
      server: { cwd: c },
      summary: { projectRoot: realpathSync.native(a) },
    });
    const disk = new McpStore(manager.projectStores.get(realpathSync.native(a))!.path);
    expect(JSON.parse(readFileSync(disk.path, "utf8")).servers).toMatchObject([
      { name: "same", cwd: c },
    ]);
    await disk.load();
    expect(disk.find("same")!.cwd).toBe(c);
  });

  it.each([0, 30])(
    "PATCH 禁用落盘失败恢复旧配置，保留挂起连接，后续保存不带入失败更新（状态写入延迟 %i ms）",
    async (delay) => {
      const { manager, store } = await pendingServer();
      await store.save();
      const previous = store.find("pending")!;
      const mw = manager.middleware!;
      const saveState = manager.saveUserState.bind(manager);
      manager.saveUserState = async (units) => {
        if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
        await saveState(units);
      };
      // 等状态写完再复用单元的首连，不启动可能迟到的 HTTP force 任务。
      await mw.projectUnitFor("@global");
      await manager.saveUserState(mw.units);
      const connecting = mw.ensureConnected("@global", "pending");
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
      await connecting;
      await pollUntil("原连接完成", () => entry.id !== undefined);
      expect(poolLoader!.handles).toHaveLength(1);
      expect(poolLoader!.handles[0].state.disposed).toBe(false);
      await store.save();
      const disk = new McpStore(store.path);
      await disk.load();
      expect(disk.find("pending")).toEqual(previous);
    },
  );

  async function liveServer() {
    const { manager, store, dir } = managerFixture("mcp-delete-");
    manager.userStatePath = join(dir, "user-state.json");
    const previous = normalizeServer(quietServer("live"));
    store.upsert(previous);
    await store.save();
    const mw = await manager.initMiddleware();
    const unit = (await mw.projectUnitFor("@global"))!;
    await mw.ensureConnected("@global", "live");
    const entry = unit.connections.get("live")!;
    expect(entry.id).toBeDefined();
    const handle = poolLoader!.handles[0];
    expect(handle.state.disposed).toBe(false);
    return { manager, store, unit, entry, previous, handle };
  }

  it("并发写成功禁用后启用落盘失败，保留禁用结果并拆掉原连接", async () => {
    const { manager, store, unit, handle } = await liveServer();
    failSnapshot(store, 2);
    const [disabled, failed] = await Promise.allSettled([
      manager.update("live", { enabled: false }),
      manager.update("live", { enabled: true }),
    ]);
    expect(disabled.status).toBe("fulfilled");
    expect(failed).toMatchObject({ status: "rejected", reason: new Error("write failed") });
    expect(store.find("live")?.enabled).toBe(false);
    expect(JSON.parse(readFileSync(store.path, "utf8")).servers[0].enabled).toBe(false);
    expect(unit.connections.has("live")).toBe(false);
    expect(handle.state.disposed).toBe(true);
  });

  it("DELETE 落盘失败保留就绪连接、目录条目与配置", async () => {
    const { manager, store, unit, entry, previous, handle } = await liveServer();
    catalogDirectory.projectWrappedTools({
      root: "@global",
      serverName: "live",
      definitions: [{ name: "probe", description: "probe", parameters: {} }],
    });
    const catalog = catalogDirectory.entryFor("@global", "live");
    expect(catalog?.tools.has("probe")).toBe(true);
    failSnapshot(store, 1);
    const result = await serverRequest(manager)("DELETE", "?name=live&scope=global");
    expect(result).toEqual({ status: 400, payload: { error: "write failed" } });
    expect(store.find("live")).toBe(previous);
    expect(unit.connections.get("live")).toBe(entry);
    expect(handle.state.disposed).toBe(false);
    expect(catalogDirectory.entryFor("@global", "live")).toBe(catalog);
    expect(await store.changedOnDisk()).toBe(false);
  });

  it("新建和删除落盘失败时后续保存不带入失败的改动", async () => {
    const { manager } = managerFixture("mcp-write-error-");
    const [a, b] = workspaceInputs();
    await manager.setSession(b);
    const src = normalizeServer(quietServer("same", { enabled: false }));
    await manager.add(src, "project", a);
    const store = manager.projectStores.get(realpathSync.native(a))!;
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
    expect(manager.projectRoot).toBe(realpathSync.native(b));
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
    const [a, b] = workspaceInputs();
    const root = realpathSync.native(a);
    const store = (await manager.projectStoreFor(root))!;
    const save = store.save.bind(store);
    store.save = async () => {
      await manager.setSession(b);
      await save();
    };
    const request = serverRequest(manager);
    const result = await request("POST", "", { ...quietServer("same"), scope: "project", cwd: a });
    expect(result.status).toBe(201);
    expect(result.payload).toMatchObject({
      summary: { projectRoot: root, servers: [{ name: "same", scope: "project" }] },
    });
    expect(manager.projectRoot).toBe(realpathSync.native(b));
    expect(manager.projectStore!.find("same")).toBeUndefined();
    const disk = new McpStore(store.path);
    await disk.load();
    expect(disk.find("same")!.command).toBe("dsh-noop-cmd");
    await pollUntil(
      "连接属于 A",
      () => manager.middleware!.units.get(root)?.connections.has("same") === true,
    );
    expect(manager.middleware!.units.get(realpathSync.native(b))?.connections.has("same")).not.toBe(
      true,
    );
  });

  it("stdio 目录 C 传给连接器，PATCH 省略保留、显式清空删除，旧 cwd 可更新为 D", async () => {
    const { manager, dir } = managerFixture("mcp-child-");
    manager.userStatePath = join(dir, "user-state.json");
    await manager.initMiddleware();
    const [a, b, c, d] = workspaceInputs();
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
    expect(created.payload).toMatchObject({
      server: { cwd: c },
      summary: { projectRoot: realpathSync.native(a) },
    });
    await pollUntil("连接器收到配置", () => poolLoader!.handles.length === 1);
    expect(poolLoader!.handles[0].config).toMatchObject({ cwd: c, command: "dsh-noop-cmd" });
    expect(manager.middleware!.units.get(realpathSync.native(a))?.connections.has("same")).toBe(
      true,
    );
    expect(manager.middleware!.units.get(realpathSync.native(b))?.connections.has("same")).not.toBe(
      true,
    );
    const store = manager.projectStores.get(realpathSync.native(a))!;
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
    expect(await request("PATCH", query, { cwd: a, serverCwd: null })).toEqual({
      status: 400,
      payload: { error: "ambiguous serverCwd and cwd" },
    });
    expect((await reload()).cwd).toBe(d);
    expect((await request("PATCH", query, { serverCwd: null })).status).toBe(200);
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
    expect(manager.projectRoot).toBe(realpathSync.native(b));
  });

  it.each(["global", "project"])(
    "旧 POST %s 单 cwd 与新请求的缺省、清空分别落盘",
    async (scope) => {
      const { manager } = managerFixture("mcp-legacy-");
      const [a, b, c] = workspaceInputs();
      await manager.setSession(b);
      const request = serverRequest(manager);
      const input = { ...quietServer("old"), scope, enabled: false };
      const cwd = scope === "project" ? a : c;
      const query = scope === "project" ? "?cwd=" + encodeURIComponent(a) : "";
      const locator = scope === "project" ? { cwd } : {};
      expect((await request("POST", "", { ...input, cwd })).status).toBe(201);
      expect((await request("POST", query, { ...input, name: "missing" })).status).toBe(201);
      expect(
        (await request("POST", "", { ...input, name: "null", ...locator, serverCwd: null })).status,
      ).toBe(201);
      expect(
        (await request("POST", "", { ...input, name: "invalid", ...locator, serverCwd: 12 }))
          .status,
      ).toBe(400);
      const disk = new McpStore(
        scope === "project"
          ? manager.projectStores.get(realpathSync.native(a))!.path
          : manager.store.path,
      );
      await disk.load();
      expect(disk.data.servers.map((s) => s.name)).toEqual(["old", "missing", "null"]);
      expect(disk.find("old")!.cwd).toBe(cwd);
      expect(disk.find("missing")).not.toHaveProperty("cwd");
      expect(disk.find("null")).not.toHaveProperty("cwd");
      expect(manager.projectRoot).toBe(realpathSync.native(b));
    },
  );
}
