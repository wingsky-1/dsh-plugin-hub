/**
 * dsh-provider-usage — unit：StatsService 缓存面（D7）
 *
 * L1 层内 + L2 契约（refactor-implementation-plan.md §2）：
 * - getPanelResult 四段语义：key 归一（panelCacheKey）→ isPanelCacheStale 命中判定
 *   → miss 删除 → runV2PanelPipeline → 失败不写缓存
 * - per-key 单飞：同 key 并发 miss 共享 in-flight，不双跑 formatPanel
 * - purgeAllCaches：清 cache+panelCache，generation 失效防在途旧结果污染（评审 M1）
 * - cacheSize()：只读观测口（响应字段名 cacheSize 不变，smoke:498-502 依赖）
 * 行为等价：不改变 /stats /history 响应形状（smoke 既有断言归位）
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { beforeEach, describe, expect, it } from "vitest";
import { pollUntil } from "../../helpers.ts";
import { normalizeConfig } from "../../../src/shared/config.ts";
import { makeAdapterRegistry } from "../../../src/server/registry/registry.ts";
import { HistoryStore } from "../../../src/server/history/history.ts";
import { panelCacheKey } from "../../../src/server/pipeline/v2.ts";
import { StatsService } from "../../../src/server/pipeline/stats-service.ts";
import type { Context } from "@deepseek-ai/cordis";

/** 探针适配器可变状态（门控 promise 用于单飞/世代 determinism）。 */
interface SpyState {
  fetchCalls: number;
  panelCalls: number;
  failPanel: boolean;
  failFetch: boolean;
  fetchGate: Promise<unknown> | null;
  panelGate: Promise<unknown> | null;
  fetchEntered: boolean;
}
type PanelOutcome = Awaited<ReturnType<StatsService["getPanelResult"]>>;
type TestRegistry = ReturnType<typeof makeAdapterRegistry>;
type RegistryEntry = NonNullable<ReturnType<TestRegistry["getEntry"]>>;
function makeService(overrides: { spy?: Partial<SpyState> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "u-usage-stats-"));
  const config = normalizeConfig({
    apiKey: "sk-test",
    apiEndpoint: "http://127.0.0.1:9",
  });
  const registry = makeAdapterRegistry();
  const spy = {
    fetchCalls: 0,
    panelCalls: 0,
    failPanel: false,
    failFetch: false,
    fetchGate: null,
    panelGate: null,
    fetchEntered: false,
    ...(overrides.spy ?? {}),
  };
  registry.register(
    {
      version: 2,
      name: "spy",
      providers: ["pv"],
      async fetchData() {
        spy.fetchCalls += 1;
        spy.fetchEntered = true;
        if (spy.fetchGate !== null) await spy.fetchGate;
        if (spy.failFetch) throw new Error("fetch-boom");
        return { v: 1 };
      },
      formatCapsule() {
        return "<b>1</b>";
      },
      async formatPanel() {
        spy.panelCalls += 1;
        if (spy.panelGate !== null) await spy.panelGate;
        if (spy.failPanel) throw new Error("panel-boom");
        return "<table/>";
      },
    },
    "builtin",
  );
  const history = new HistoryStore({
    root: dir,
    maxAgeMs: 30 * 86400000,
    maxSizeBytes: 20 * 1024 * 1024,
  });
  const service = new StatsService({
    ctx: {} as Context,
    config,
    historyRoot: dir,
    registry,
    history,
    sanitizeDiagnostic: (s) => s,
    recordAdapterStateDiagnostic: () => {},
  });
  return { service, registry, history, spy, dir, config };
}

describe("provider 状态写入净化", () => {
  it("混合覆盖只跳过保留键，合法覆盖仍落盘", async () => {
    const { service, dir } = makeService();
    const file = join(dir, "adapter-state.json");
    const raw = '{"pv":"spy","__proto__":"legacy"}';
    writeFileSync(file, raw);
    service.scheduleWriteAdapterState({ pv: null, ["__proto__"]: null });
    await service["stateChain"];
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ pv: null });
  });

  it("旧脏键在新增、热替换和删除保存后自愈清除", async () => {
    const { service, registry, dir } = makeService();
    const file = join(dir, "adapter-state.json");
    const saved = { offline: "other", disabled: null };
    const legacy = { ["__proto__"]: "old", constructor: null, valueOf: "old" };
    async function checkWrite(prototype: string | null) {
      writeFileSync(file, JSON.stringify({ ...saved, ...legacy, prototype: "old" }));
      service.scheduleWriteAdapterState(prototype === null ? { prototype: null } : undefined);
      await service["stateChain"];
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ ...saved, pv: "spy", prototype });
    }
    const adapter = { ...registry.get("pv")!, name: "local", providers: ["prototype"] };
    expect(registry.register(adapter, "user-file", "local.mjs")).toBe(true);
    await checkWrite("local");
    expect(registry.replaceByFile("local.mjs", { ...adapter, name: "updated" }).ok).toBe(true);
    await checkWrite("updated");
    expect(registry.removeByFile("local.mjs")).toBe(1);
    expect(registry.getEntry("prototype")).toBeUndefined();
    await checkWrite(null);
  });
});

const range = { start: 0, end: Date.now() };
const entryOf = (registry: TestRegistry): RegistryEntry => registry.getEntry("pv")!;

// 说明：各 describe 的 beforeAll 复现原脚本块的动作序列，并把「每条断言当时读到的
// 观测值」快照下来；每个 it 只负责核对其中一个快照——断言强度与原脚本逐条一致。

describe("getPanelResult：命中 / miss / 失败不写（L2 契约四段语义）", () => {
  let service: StatsService;
  let spy: SpyState;
  let key: string;
  let first: PanelOutcome;
  let second: PanelOutcome;
  let panelCallsAfterFirst: number;
  let cacheHasKeyAfterFirst: boolean;

  beforeEach(async () => {
    const h = makeService();
    service = h.service;
    spy = h.spy;
    const entry = entryOf(h.registry);
    key = panelCacheKey("pv", entry.name, range);

    first = await service.getPanelResult("pv", entry, range);
    panelCallsAfterFirst = spy.panelCalls;
    cacheHasKeyAfterFirst = service.panelCache.has(key);
    second = await service.getPanelResult("pv", entry, range);
  });

  it("首次 miss：管道产出无 error", () => {
    expect(first.error).toBe(undefined);
  });

  it("首次 miss 执行 formatPanel 一次", () => {
    expect(panelCallsAfterFirst).toBe(1);
  });

  it("成功结果写缓存", () => {
    expect(cacheHasKeyAfterFirst).toBeTruthy();
  });

  it("命中返回缓存结果", () => {
    expect(second.panelHtml).toBe("<table/>");
  });

  it("命中不再执行 formatPanel", () => {
    expect(spy.panelCalls).toBe(1);
  });
});

describe("getPanelResult：失败不写缓存（下次仍 miss 重跑）", () => {
  let service: StatsService;
  let spy: SpyState;
  let key: string;
  let f1: PanelOutcome;
  let cacheHasKeyAfterFirstFail: boolean;

  beforeEach(async () => {
    const h = makeService({ spy: { failPanel: true } });
    service = h.service;
    spy = h.spy;
    const entry = entryOf(h.registry);
    key = panelCacheKey("pv", entry.name, range);

    f1 = await service.getPanelResult("pv", entry, range);
    cacheHasKeyAfterFirstFail = service.panelCache.has(key);
    await service.getPanelResult("pv", entry, range);
  });

  it("formatPanel 抛错透传 error", () => {
    expect(f1.error !== undefined && f1.error.includes("panel-boom")).toBeTruthy();
  });

  it("失败结果不写缓存（AC 语义）", () => {
    expect(cacheHasKeyAfterFirstFail).toBe(false);
  });

  it("失败后同 key 仍 miss，formatPanel 再执行", () => {
    expect(spy.panelCalls).toBe(2);
  });
});

// ---- getPanelResult：跨自然日不同 key、同日漂移同 key（S0 归一语义走服务方法）
describe("getPanelResult：跨自然日不同 key、同日漂移同 key（S0 归一语义走服务方法）", () => {
  let spy: SpyState;
  let callsAfterFirst: number;
  let inDayError: string | undefined;
  let callsAfterInDay: number;
  let callsAfterNextDay: number;

  beforeEach(async () => {
    const h = makeService();
    spy = h.spy;
    const entry = entryOf(h.registry);
    const t1 = new Date(2026, 1, 10, 9, 0).getTime();
    const t2 = new Date(2026, 1, 10, 21, 0).getTime();
    const nextDay = new Date(2026, 1, 11, 0, 0).getTime();

    await h.service.getPanelResult("pv", entry, { start: t1, end: t2 });
    callsAfterFirst = spy.panelCalls;

    const inDay = await h.service.getPanelResult("pv", entry, { start: t1 + 5000, end: t2 + 1500 });
    inDayError = inDay.error;
    callsAfterInDay = spy.panelCalls;

    await h.service.getPanelResult("pv", entry, { start: t1, end: nextDay });
    callsAfterNextDay = spy.panelCalls;
  });

  it("首次执行", () => {
    expect(callsAfterFirst).toBe(1);
  });

  it("同日漂移命中缓存", () => {
    expect(inDayError).toBe(undefined);
  });

  it("同日漂移不重跑", () => {
    expect(callsAfterInDay).toBe(1);
  });

  it("跨自然日不同 key 重跑", () => {
    expect(callsAfterNextDay).toBe(2);
  });
});

describe("per-key 单飞：同 key 并发 miss 不双跑 formatPanel（评审 M2）", () => {
  let spy: SpyState;
  let r1: PanelOutcome;
  let r2: PanelOutcome;

  beforeEach(async () => {
    let release!: (value?: unknown) => void;
    const gate = new Promise((res) => {
      release = res;
    });
    const h = makeService({ spy: { panelGate: gate } });
    spy = h.spy;
    const entry = entryOf(h.registry);

    const p1 = h.service.getPanelResult("pv", entry, range);
    const p2 = h.service.getPanelResult("pv", entry, range);
    release();
    const both = await Promise.all([p1, p2]);
    r1 = both[0];
    r2 = both[1];
  });

  it("并发共享同一结果", () => {
    expect(r1.panelHtml).toBe("<table/>");
  });

  it("并发共享同一结果", () => {
    expect(r2.panelHtml).toBe("<table/>");
  });

  it("同 key 并发 miss 只执行一次 formatPanel（in-flight 去重）", () => {
    expect(spy.panelCalls).toBe(1);
  });
});

describe("purgeAllCaches：清 cache+panelCache，后续重新 miss（评审 M1 收口面）", () => {
  let spy: SpyState;
  let callsBeforePurge: number;
  let cacheSizeAfterStats: number;
  let panelCacheSizeAfterPanel: number;
  let cacheSizeAfterPurge: number;
  let panelCacheSizeAfterPurge: number;
  let panelCallsAfterPurge: number;

  beforeEach(async () => {
    const h = makeService();
    spy = h.spy;
    const entry = entryOf(h.registry);

    await h.service.getStats("pv");
    cacheSizeAfterStats = h.service.cacheSize();

    await h.service.getPanelResult("pv", entry, range);
    panelCacheSizeAfterPanel = h.service.panelCache.size;
    callsBeforePurge = spy.panelCalls;

    h.service.purgeAllCaches();
    cacheSizeAfterPurge = h.service.cacheSize();
    panelCacheSizeAfterPurge = h.service.panelCache.size;

    await h.service.getPanelResult("pv", entry, range);
    panelCallsAfterPurge = spy.panelCalls;
  });

  it("getStats 写 cache", () => {
    expect(cacheSizeAfterStats).toBe(1);
  });

  it("getPanelResult 写 panelCache", () => {
    expect(panelCacheSizeAfterPanel >= 1).toBeTruthy();
  });

  it("purgeAllCaches 清空 cache", () => {
    expect(cacheSizeAfterPurge).toBe(0);
  });

  it("purgeAllCaches 清空 panelCache", () => {
    expect(panelCacheSizeAfterPurge).toBe(0);
  });

  it("purge 后再次 miss 重跑", () => {
    expect(panelCallsAfterPurge).toBe(callsBeforePurge + 1);
  });
});

describe("fetchErrors：取数失败登记 / 成功清除（#1163 health 观测面）", () => {
  it("失败取数登记 provider + 错误码 + 时刻；成功后清除", async () => {
    const h = makeService({ spy: { failFetch: true } });
    const failed = await h.service.getStats("pv");
    expect(failed.ok).toBe(false);

    const errors = h.service.fetchErrors();
    expect(errors).toHaveLength(1);
    expect(errors[0].provider).toBe("pv");
    expect(errors[0].error).toBe("fetch-boom");
    expect(typeof errors[0].at).toBe("number");

    h.spy.failFetch = false;
    h.service.purgeAllCaches();
    expect((await h.service.getStats("pv")).ok).toBe(true);
    expect(h.service.fetchErrors()).toEqual([]);
  });

  it("dispose 后观测面清空", async () => {
    const h = makeService({ spy: { failFetch: true } });
    await h.service.getStats("pv");
    expect(h.service.fetchErrors()).toHaveLength(1);
    h.service.dispose();
    expect(h.service.fetchErrors()).toEqual([]);
  });

  it("purge 后观测面不残留：全清清空，按 provider 只清命中项", async () => {
    const h = makeService({ spy: { failFetch: true } });
    h.registry.register(
      {
        version: 2,
        name: "spy2",
        providers: ["pv2"],
        async fetchData() {
          throw new Error("fetch-boom-2");
        },
        formatCapsule() {
          return "";
        },
        formatPanel() {
          return "";
        },
      },
      "builtin",
    );
    await h.service.getStats("pv");
    await h.service.getStats("pv2");
    expect(h.service.fetchErrors()).toHaveLength(2);
    h.service.purgeCachesForProviders(["other"]);
    expect(h.service.fetchErrors()).toHaveLength(2);
    h.service.purgeCachesForProviders(["pv"]);
    expect(h.service.fetchErrors().map((e) => e.provider)).toEqual(["pv2"]);
    h.service.purgeAllCaches();
    expect(h.service.fetchErrors()).toEqual([]);
  });
});

describe("generation 失效：在途 getStats 期间 purgeAllCaches → 旧结果不污染新缓存（评审 M1）", () => {
  let spy: SpyState;
  let resultOk: boolean;
  let fetchCallsAfterInflight: number;
  let cacheSizeAfterInflight: number;
  let fetchCallsAfterRefetch: number;
  let cacheSizeAfterRefetch: number;

  beforeEach(async () => {
    let release!: (value?: unknown) => void;
    const gate = new Promise((res) => {
      release = res;
    });
    const h = makeService({ spy: { fetchGate: gate } });
    spy = h.spy;

    const inflight = h.service.getStats("pv");
    await pollUntil(() => spy.fetchEntered); // 等待 fetchData 进入挂起（gen 快照已取）
    h.service.purgeAllCaches(); // 在途取数挂起期间清缓存 + 递增 generation
    release();
    const result = await inflight;
    resultOk = result.ok;
    fetchCallsAfterInflight = spy.fetchCalls;
    cacheSizeAfterInflight = h.service.cacheSize();

    await h.service.getStats("pv");
    fetchCallsAfterRefetch = spy.fetchCalls;
    cacheSizeAfterRefetch = h.service.cacheSize();
  });

  it("在途取数完成不失败", () => {
    expect(resultOk).toBe(true);
  });

  it("取数执行一次", () => {
    expect(fetchCallsAfterInflight).toBe(1);
  });

  it("generation 失效：在途旧结果不写回新缓存", () => {
    expect(cacheSizeAfterInflight).toBe(0);
  });

  it("重新取数", () => {
    expect(fetchCallsAfterRefetch).toBe(2);
  });

  it("新取数结果正常入缓存", () => {
    expect(cacheSizeAfterRefetch).toBe(1);
  });
});
