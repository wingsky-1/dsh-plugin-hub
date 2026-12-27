/**
 * dsh-provider-usage — unit：schedule 状态协调器与调度器运行期契约（#1248）。
 *
 * 覆盖 scheduler.ts 中端口级状态机：ReportScheduler 启动/计时/重入闸门、coordinator 根锁、
 * 半提交围栏补完与 storage-terminal 围栏、reconcile/reconcileIndex 事实门与单调推进、
 * commitSuccess 的 cycle 围栏与 fence 清理。
 *
 * 纪律：落盘只进 mkdtempSync 隔离目录（afterEach 清理）；假 ledger 是手写窄端口——只返回
 * 预设事实并记录调用，不实现被测状态机逻辑；假定时器显式声明 toFake 面，仅伪装
 * setInterval/clearInterval（不钉 Date/墙钟）；异步等待只盯可观测事件（promise/pollUntil）。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pollUntil } from "../../helpers.ts";
import { normalizeReportConfig } from "../../../src/server/config/interface.ts";
import type { ReportConfig, ReportPeriod } from "../../../src/server/config/interface.ts";
import {
  ReportScheduler,
  createInitialEntry,
  createReportStateCoordinator,
  emptyRetryAttemptTokens,
  emptyRetryUsage,
  retryFenceFile,
  type RetryAttemptInput,
  type RetryAttemptObservation,
  type RetryClaim,
  type RetryEntry,
  type RetryFailure,
  type RetryIndexKey,
  type RetryLedgerPort,
  type RetrySeed,
} from "../../../src/server/schedule/interface.ts";

const NOW = Date.UTC(2026, 8, 24, 12, 0, 0);
const QUIET_WARN = (): void => undefined;

type LastRunMap = Partial<Record<ReportPeriod, string>>;
type LastRunPatch = (previous: LastRunMap) => LastRunMap | Promise<LastRunMap>;
type FenceMarker = { period: string; key: string; cycleId: string };
type FenceDocument = { schema: number; commits: FenceMarker[]; storageTerminals: FenceMarker[] };

const SEED: RetrySeed = {
  period: "daily",
  key: "2026-09-06",
  startDay: "2026-09-06",
  endDay: "2026-09-06",
  route: { provider: "deepseek-official", model: "deepseek-chat" },
};

const TRACKED_ROOTS: string[] = [];

function makeRoot(label: string): string {
  const root = mkdtempSync(join(tmpdir(), `dsh-sched-${label}-`));
  TRACKED_ROOTS.push(root);
  return root;
}

afterEach(() => {
  vi.useRealTimers();
  for (const root of TRACKED_ROOTS.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function reportConfig(
  enabled: { daily?: boolean; weekly?: boolean; monthly?: boolean } = {},
): ReportConfig {
  return normalizeReportConfig({
    daily: { enabled: enabled.daily ?? false, time: "00:00" },
    weekly: { enabled: enabled.weekly ?? false, time: "09:00", weekStartsOn: 1 },
    monthly: { enabled: enabled.monthly ?? false, time: "09:00", dayOfMonth: 1 },
  });
}

function warningSink(): { warnings: string[]; warn: (message: string) => void } {
  const warnings: string[] = [];
  return {
    warnings,
    warn: (message: string) => {
      warnings.push(message);
    },
  };
}

function baseEntry(over: Partial<RetryEntry> = {}): RetryEntry {
  return { ...createInitialEntry(SEED, NOW, "c1"), ...over };
}

function baseClaim(over: Partial<RetryEntry> = {}): RetryClaim {
  const entry = baseEntry(over);
  return { cycleId: entry.cycleId, entry };
}

function sampleObservation(): RetryAttemptObservation {
  return {
    attempt: 1,
    result: "failure",
    code: "upstream-500",
    status: "retry",
    durationMs: 120,
    tokens: { ...emptyRetryAttemptTokens(), inputTokens: 10, totalTokens: 10 },
  };
}

function writeFenceFile(root: string, content: FenceDocument | string): void {
  mkdirSync(join(root, "reports"), { recursive: true });
  writeFileSync(
    retryFenceFile(root),
    typeof content === "string" ? content : JSON.stringify(content),
  );
}

function readFenceFile(root: string): FenceDocument {
  return JSON.parse(readFileSync(retryFenceFile(root), "utf8")) as FenceDocument;
}

async function settleMicrotasks(): Promise<void> {
  for (let index = 0; index < 12; index += 1) await Promise.resolve();
}

function memoryStore(initial: LastRunMap = {}): {
  readonly state: LastRunMap;
  readonly writes: number;
  readLastRun: () => Promise<LastRunMap>;
  updateLastRun: (root: string, patch: LastRunPatch) => Promise<void>;
} {
  let state: LastRunMap = { ...initial };
  let writes = 0;
  return {
    get state() {
      return state;
    },
    get writes() {
      return writes;
    },
    readLastRun: async () => state,
    updateLastRun: async (_root, patch) => {
      writes += 1;
      state = await patch(state);
    },
  };
}

/** 手写窄 ledger 端口：只回放预设事实并记录调用（不重算状态机）。 */
class FakeLedger implements RetryLedgerPort {
  listResult: RetryEntry[] = [];
  dueResult: RetryEntry[] = [];
  getResult: RetryEntry | undefined = undefined;
  recoverResult: RetryEntry[] = [];
  reconcileResult: RetryEntry[] = [];
  beginAttemptResult: RetryClaim | null = null;
  beginForceResult: RetryEntry = baseEntry();
  recordAttemptResult: RetryClaim | null = null;
  recordFailureResult: RetryEntry | null = null;
  clearResult = true;
  recordFailureError: unknown = undefined;
  recoverError: unknown = undefined;
  recoverGate: Promise<void> | null = null;
  readonly calls = {
    list: 0,
    listDue: [] as Array<{ now: number; lastRun: LastRunMap }>,
    get: [] as Array<{ period: ReportPeriod; key: string }>,
    beginAttempt: [] as Array<{ input: RetryAttemptInput; now: number | undefined }>,
    beginForce: [] as Array<{ input: RetrySeed; now: number | undefined }>,
    recordAttempt: [] as Array<{
      claim: RetryClaim;
      observation: RetryAttemptObservation;
      now: number | undefined;
    }>,
    recordFailure: [] as Array<{
      claim: RetryClaim;
      failure: RetryFailure;
      now: number | undefined;
    }>,
    recover: [] as Array<{ now: number | undefined; keep: readonly RetryIndexKey[] | undefined }>,
    clear: [] as RetryClaim[],
    reconcile: [] as Array<{ lastRun: LastRunMap; indexed: readonly RetryIndexKey[] }>,
  };

  async list(): Promise<RetryEntry[]> {
    this.calls.list += 1;
    return this.listResult;
  }

  async listDue(now: number, lastRun: LastRunMap): Promise<RetryEntry[]> {
    this.calls.listDue.push({ now, lastRun });
    return this.dueResult;
  }

  async get(period: ReportPeriod, key: string): Promise<RetryEntry | undefined> {
    this.calls.get.push({ period, key });
    return this.getResult;
  }

  async beginAttempt(input: RetryAttemptInput, now?: number): Promise<RetryClaim | null> {
    this.calls.beginAttempt.push({ input, now });
    return this.beginAttemptResult;
  }

  async beginForce(input: RetrySeed, now?: number): Promise<RetryEntry> {
    this.calls.beginForce.push({ input, now });
    return this.beginForceResult;
  }

  async recordAttempt(
    claim: RetryClaim,
    observation: RetryAttemptObservation,
    now?: number,
  ): Promise<RetryClaim | null> {
    this.calls.recordAttempt.push({ claim, observation, now });
    return this.recordAttemptResult;
  }

  async recordFailure(
    claim: RetryClaim,
    failure: RetryFailure,
    now?: number,
  ): Promise<RetryEntry | null> {
    this.calls.recordFailure.push({ claim, failure, now });
    if (this.recordFailureError !== undefined) throw this.recordFailureError;
    return this.recordFailureResult;
  }

  async recover(now?: number, keep?: readonly RetryIndexKey[]): Promise<RetryEntry[]> {
    this.calls.recover.push({ now, keep });
    if (this.recoverGate !== null) await this.recoverGate;
    if (this.recoverError !== undefined) throw this.recoverError;
    return this.recoverResult;
  }

  async clear(claim: RetryClaim): Promise<boolean> {
    this.calls.clear.push(claim);
    return this.clearResult;
  }

  async reconcile(lastRun: LastRunMap, indexed: readonly RetryIndexKey[]): Promise<RetryEntry[]> {
    this.calls.reconcile.push({ lastRun, indexed });
    return this.reconcileResult;
  }
}

function commitResult(key: string): { meta: { period: ReportPeriod; key: string } } {
  return { meta: { period: "daily", key } };
}

describe("scheduler 运行期：ReportScheduler 启动与闸门", () => {
  it("legacy 启动同步武装 timer；dispose 清定时器且后续 tick 被 disposed 拦下", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const root = makeRoot("legacy-timer");
    const seen: string[] = [];
    const scheduler = ReportScheduler.start({
      root,
      config: reportConfig({ daily: true }),
      onDue: async (due) => {
        seen.push(due.key);
      },
      tickMs: 60_000,
      now: () => NOW,
      warn: QUIET_WARN,
    });
    expect(vi.getTimerCount()).toBe(1);
    scheduler.dispose();
    expect(vi.getTimerCount()).toBe(0);
    await scheduler.ready;
    await scheduler.tick();
    expect(seen).toEqual([]);
  });

  it("legacy 启动首轮 tick 由 initialize finally 触发，不依赖 interval", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const root = makeRoot("legacy-first-tick");
    const seen: string[] = [];
    const { warnings, warn } = warningSink();
    const scheduler = ReportScheduler.start({
      root,
      config: reportConfig({ daily: true }),
      onDue: async (due) => {
        seen.push(due.key);
      },
      tickMs: 60_000,
      now: () => NOW,
      warn,
    });
    try {
      await scheduler.ready;
      expect(await pollUntil(() => seen.length >= 1, 2000)).toBe(true);
      expect(seen).toEqual(["2026-09-23"]);
      expect(warnings).toEqual([]);
    } finally {
      scheduler.dispose();
    }
  });

  it("coordinator 启动与首轮 tick 均经 listIndexed 端口取事实并推进 lastRun", async () => {
    const root = makeRoot("coord-indexed");
    const ledger = new FakeLedger();
    const store = memoryStore();
    const { warnings, warn } = warningSink();
    const indexed: RetryIndexKey[] = [{ period: "daily", key: "2026-09-23" }];
    let indexedCalls = 0;
    const coordinator = createReportStateCoordinator({
      root,
      ledger,
      now: () => NOW,
      readLastRun: store.readLastRun,
      updateLastRun: store.updateLastRun,
    });
    const seen: string[] = [];
    const scheduler = ReportScheduler.start({
      root,
      config: reportConfig({ daily: true }),
      coordinator,
      listIndexed: async () => {
        indexedCalls += 1;
        return indexed;
      },
      now: () => NOW,
      onDue: async (due) => {
        seen.push(due.key);
      },
      tickMs: 60_000,
      warn,
    });
    try {
      await scheduler.ready;
      expect(indexedCalls).toBe(2);
      expect(warnings).toEqual([]);
      expect(store.state.daily).toBe("2026-09-23");
      expect(seen).toEqual([]);
    } finally {
      scheduler.dispose();
    }
  });

  it("coordinator 恢复完成前 tick 被 ready 闸门拦下", async () => {
    const root = makeRoot("recover-gate");
    const ledger = new FakeLedger();
    let releaseRecover: () => void = () => undefined;
    ledger.recoverGate = new Promise<void>((resolve) => {
      releaseRecover = resolve;
    });
    let reads = 0;
    const coordinator = createReportStateCoordinator({
      root,
      ledger,
      now: () => NOW,
      readLastRun: async () => {
        reads += 1;
        return {};
      },
      updateLastRun: async () => undefined,
    });
    const seen: string[] = [];
    const scheduler = ReportScheduler.start({
      root,
      config: reportConfig({ daily: true }),
      coordinator,
      listIndexed: async () => [],
      now: () => NOW,
      onDue: async (due) => {
        seen.push(due.key);
      },
      tickMs: 60_000,
      warn: QUIET_WARN,
    });
    try {
      expect(await pollUntil(() => ledger.calls.recover.length === 1, 2000)).toBe(true);
      await scheduler.tick();
      expect(reads).toBe(0);
      expect(seen).toEqual([]);
      releaseRecover();
      await scheduler.ready;
    } finally {
      releaseRecover();
      scheduler.dispose();
    }
  });

  it("coordinator 恢复失败：warn 稳定错误码，tick 保持阻断且不提交", async () => {
    const root = makeRoot("recover-fail");
    const ledger = new FakeLedger();
    ledger.recoverError = Object.assign(new Error("raw-secret-detail"), {
      code: "recovery-failed",
    });
    const store = memoryStore({ daily: "2099-01-01" });
    const { warnings, warn } = warningSink();
    const seen: string[] = [];
    const coordinator = createReportStateCoordinator({
      root,
      ledger,
      now: () => NOW,
      readLastRun: store.readLastRun,
      updateLastRun: store.updateLastRun,
    });
    const scheduler = ReportScheduler.start({
      root,
      config: reportConfig({ daily: true }),
      coordinator,
      listIndexed: async () => [],
      now: () => NOW,
      onDue: async (due) => {
        seen.push(due.key);
      },
      tickMs: 60_000,
      warn,
    });
    try {
      await scheduler.ready;
      expect(warnings).toEqual(["报告调度恢复失败（recovery-failed）"]);
      await scheduler.tick();
      expect(seen).toEqual([]);
    } finally {
      scheduler.dispose();
    }
  });

  it("tick 重入被 ticking 闸门拦下：并发 tick 不重复提交同一候选", async () => {
    const root = makeRoot("ticking");
    const ledger = new FakeLedger();
    let state: LastRunMap = { daily: "2099-01-01" };
    const coordinator = createReportStateCoordinator({
      root,
      ledger,
      now: () => NOW,
      readLastRun: async () => state,
      updateLastRun: async (_root, patch) => {
        state = await patch(state);
      },
    });
    let releaseDue: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseDue = resolve;
    });
    let firstStarted: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });
    let dueCalls = 0;
    const scheduler = ReportScheduler.start({
      root,
      config: reportConfig({ daily: true }),
      coordinator,
      listIndexed: async () => [],
      now: () => NOW,
      onDue: async () => {
        dueCalls += 1;
        firstStarted();
        await gate;
      },
      tickMs: 60_000,
      warn: QUIET_WARN,
    });
    try {
      await scheduler.ready;
      state = {};
      const first = scheduler.tick();
      await started;
      const second = scheduler.tick();
      releaseDue();
      await Promise.all([first, second]);
      expect(dueCalls).toBe(1);
    } finally {
      releaseDue();
      scheduler.dispose();
    }
  });

  it("legacy tick 的 onDue 抛错走任务级 warn（保留上下文，不吞候选）且后续候选仍执行", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const root = makeRoot("legacy-warn");
    const { warnings, warn } = warningSink();
    const seen: string[] = [];
    const scheduler = ReportScheduler.start({
      root,
      config: reportConfig({ daily: true }),
      onDue: async (due) => {
        seen.push(due.key);
        if (seen.length === 1) throw new Error("due-boom");
      },
      tickMs: 60_000,
      now: () => NOW,
      warn,
    });
    try {
      await scheduler.ready;
      expect(await pollUntil(() => warnings.length >= 1, 2000)).toBe(true);
      expect(warnings).toEqual(["daily 2026-09-23 提交失败：due-boom"]);
      expect(seen).toEqual(["2026-09-23"]);
    } finally {
      scheduler.dispose();
    }
  });

  it("coordinator tick 异常只输出稳定错误码（不外泄原文）", async () => {
    const root = makeRoot("coord-warn");
    const ledger = new FakeLedger();
    const { warnings, warn } = warningSink();
    let reads = 0;
    const coordinator = createReportStateCoordinator({
      root,
      ledger,
      now: () => NOW,
      readLastRun: async () => {
        reads += 1;
        if (reads <= 2) return {};
        throw new Error("raw-secret-detail");
      },
      updateLastRun: async () => undefined,
    });
    const seen: string[] = [];
    const scheduler = ReportScheduler.start({
      root,
      config: reportConfig({ daily: true }),
      coordinator,
      listIndexed: async () => [],
      now: () => NOW,
      onDue: async (due) => {
        seen.push(due.key);
      },
      tickMs: 60_000,
      warn,
    });
    try {
      await scheduler.ready;
      expect(warnings).toEqual(["tick 异常（storage）"]);
      expect(seen).toEqual([]);
    } finally {
      scheduler.dispose();
    }
  });
});

describe("scheduler 运行期：coordinator 根锁与端口传透", () => {
  it("createReportStateCoordinator：空 root 立即拒绝", () => {
    expect(() =>
      createReportStateCoordinator({
        root: "",
        ledger: new FakeLedger(),
      }),
    ).toThrow("report state coordinator root must not be empty");
  });

  it("显式 at 透传给 ledger；缺省时回退注入时钟（含 0 值原样透传）", async () => {
    const root = makeRoot("forward-at");
    const ledger = new FakeLedger();
    const store = memoryStore();
    const coordinator = createReportStateCoordinator({
      root,
      ledger,
      now: () => 777,
      readLastRun: store.readLastRun,
      updateLastRun: store.updateLastRun,
    });
    const attemptInput: RetryAttemptInput = { ...SEED, cycleId: "c1" };
    const claim = baseClaim();
    const observation = sampleObservation();

    ledger.beginAttemptResult = claim;
    expect(await coordinator.beginAttempt(attemptInput, 123)).toBe(claim);
    await coordinator.beginAttempt(attemptInput);
    expect(ledger.calls.beginAttempt).toEqual([
      { input: attemptInput, now: 123 },
      { input: attemptInput, now: 777 },
    ]);

    ledger.beginForceResult = claim.entry;
    expect(await coordinator.beginForce(SEED, 124)).toBe(claim.entry);
    await coordinator.beginForce(SEED);
    expect(ledger.calls.beginForce).toEqual([
      { input: SEED, now: 124 },
      { input: SEED, now: 777 },
    ]);

    ledger.recordAttemptResult = claim;
    expect(await coordinator.recordAttempt(claim, observation, 126)).toBe(claim);
    await coordinator.recordAttempt(claim, observation);
    expect(ledger.calls.recordAttempt).toEqual([
      { claim, observation, now: 126 },
      { claim, observation, now: 777 },
    ]);

    ledger.recordFailureResult = claim.entry;
    expect(
      await coordinator.recordFailure(claim, { code: "transient", kind: "transient" }, 125),
    ).toBe(claim.entry);
    await coordinator.recordFailure(claim, { code: "transient", kind: "transient" });
    expect(ledger.calls.recordFailure).toEqual([
      { claim, failure: { code: "transient", kind: "transient" }, now: 125 },
      { claim, failure: { code: "transient", kind: "transient" }, now: 777 },
    ]);

    ledger.recoverResult = [claim.entry];
    expect(await coordinator.recover(127)).toEqual([claim.entry]);
    await coordinator.recover();
    expect(ledger.calls.recover).toEqual([
      { now: 127, keep: [] },
      { now: 777, keep: [] },
    ]);

    ledger.clearResult = false;
    expect(await coordinator.clear(claim)).toBe(false);
    expect(ledger.calls.clear).toEqual([claim]);

    await coordinator.updateLastRun((previous) => ({ ...previous, daily: "2026-09-06" }));
    expect(store.state).toEqual({ daily: "2026-09-06" });
    expect(await coordinator.readLastRun()).toEqual({ daily: "2026-09-06" });
  });

  it("root 锁：同 root 的 updateLastRun 按提交序串行落盘", async () => {
    const root = makeRoot("root-lock-serial");
    const ledger = new FakeLedger();
    const store = memoryStore();
    const events: string[] = [];
    let releaseFirst: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const coordinator = createReportStateCoordinator({
      root,
      ledger,
      now: () => NOW,
      readLastRun: store.readLastRun,
      updateLastRun: async (targetRoot, patch) => {
        events.push("write-start");
        await store.updateLastRun(targetRoot, async (previous) => {
          const next = await patch(previous);
          events.push("write-end");
          return next;
        });
      },
    });
    const p1 = coordinator.updateLastRun(async (previous) => {
      events.push("p1-start");
      await gate;
      events.push("p1-end");
      return { ...previous, daily: "A" };
    });
    await settleMicrotasks();
    expect(events).toEqual(["write-start", "p1-start"]);
    const p2 = coordinator.updateLastRun((previous) => {
      events.push("p2-start");
      return { ...previous, weekly: "B" };
    });
    await settleMicrotasks();
    expect(events).toEqual(["write-start", "p1-start"]);
    releaseFirst();
    await Promise.all([p1, p2]);
    expect(events).toEqual([
      "write-start",
      "p1-start",
      "p1-end",
      "write-end",
      "write-start",
      "p2-start",
      "write-end",
    ]);
    expect(store.state).toEqual({ daily: "A", weekly: "B" });
  });

  it("root 锁：先完成者不清掉后来者的链尾（p3 仍排在 p2 之后）", async () => {
    const root = makeRoot("root-lock-tail");
    const ledger = new FakeLedger();
    const store = memoryStore();
    const events: string[] = [];
    let releaseP1: () => void = () => undefined;
    const gate1 = new Promise<void>((resolve) => {
      releaseP1 = resolve;
    });
    let releaseP2: () => void = () => undefined;
    const gate2 = new Promise<void>((resolve) => {
      releaseP2 = resolve;
    });
    const coordinator = createReportStateCoordinator({
      root,
      ledger,
      now: () => NOW,
      readLastRun: store.readLastRun,
      updateLastRun: store.updateLastRun,
    });
    const p1 = coordinator.updateLastRun(async (previous) => {
      events.push("p1-start");
      await gate1;
      events.push("p1-end");
      return { ...previous, daily: "A" };
    });
    await settleMicrotasks();
    expect(events).toEqual(["p1-start"]);
    const p2 = coordinator.updateLastRun(async (previous) => {
      events.push("p2-start");
      await gate2;
      events.push("p2-end");
      return { ...previous, weekly: "B" };
    });
    await settleMicrotasks();
    expect(events).toEqual(["p1-start"]);
    releaseP1();
    await p1;
    await settleMicrotasks();
    expect(events).toEqual(["p1-start", "p1-end", "p2-start"]);
    const p3 = coordinator.updateLastRun((previous) => {
      events.push("p3-start");
      events.push("p3-end");
      return { ...previous, monthly: "2026-09" };
    });
    await settleMicrotasks();
    expect(events).toEqual(["p1-start", "p1-end", "p2-start"]);
    releaseP2();
    await Promise.all([p2, p3]);
    expect(events).toEqual(["p1-start", "p1-end", "p2-start", "p2-end", "p3-start", "p3-end"]);
    expect(store.state).toEqual({ daily: "A", weekly: "B", monthly: "2026-09" });
  });
});

describe("scheduler 运行期：reconcile / reconcileIndex 事实门", () => {
  it("reconcile：无 live 条目仅接受无 cycleId 的 legacy index 事实", async () => {
    const root = makeRoot("reconcile-legacy");
    const ledger = new FakeLedger();
    const store = memoryStore();
    const coordinator = createReportStateCoordinator({
      root,
      ledger,
      now: () => NOW,
      readLastRun: store.readLastRun,
      updateLastRun: store.updateLastRun,
    });
    const legacy: RetryIndexKey = { period: "daily", key: "2026-09-23" };
    await coordinator.reconcile({}, [legacy]);
    expect(store.state).toEqual({ daily: "2026-09-23" });
    expect(store.writes).toBe(1);
    expect(ledger.calls.reconcile.at(-1)).toEqual({
      lastRun: { daily: "2026-09-23" },
      indexed: [legacy],
    });

    const tokenRoot = makeRoot("reconcile-token");
    const tokenLedger = new FakeLedger();
    const tokenStore = memoryStore();
    const tokenCoordinator = createReportStateCoordinator({
      root: tokenRoot,
      ledger: tokenLedger,
      now: () => NOW,
      readLastRun: tokenStore.readLastRun,
      updateLastRun: tokenStore.updateLastRun,
    });
    const tokenItem: RetryIndexKey = { period: "daily", key: "2026-09-23", cycleId: "c1" };
    await tokenCoordinator.reconcile({}, [tokenItem]);
    expect(tokenStore.state).toEqual({});
    expect(tokenStore.writes).toBe(0);
    expect(tokenLedger.calls.reconcile.at(-1)).toEqual({
      lastRun: {},
      indexed: [],
    });
  });

  it.each([
    [
      "同 cycle waiting 接受",
      { phase: "waiting" as const, attempts: 1, terminal: false, nextRetryAt: NOW },
      { cycleId: "c1" as string | undefined },
      true,
    ],
    [
      "同 cycle in-flight 接受",
      { phase: "in-flight" as const, nextRetryAt: null },
      { cycleId: "c1" as string | undefined },
      true,
    ],
    ["indexed 缺 cycleId 拒绝", {}, { cycleId: undefined }, false],
    ["cycleId 不同拒绝", {}, { cycleId: "c2" }, false],
    [
      "current terminal 拒绝",
      {
        terminal: true,
        phase: "terminal" as const,
        nextRetryAt: null,
        reason: { code: "permanent", kind: "permanent" as const },
      },
      { cycleId: "c1" as string | undefined },
      false,
    ],
    [
      "current phase initial 拒绝",
      { phase: "initial" as const },
      { cycleId: "c1" as string | undefined },
      false,
    ],
    [
      "current phase terminal 但 terminal=false 拒绝",
      { phase: "terminal" as const, terminal: false, nextRetryAt: null },
      { cycleId: "c1" as string | undefined },
      false,
    ],
  ])(
    "reconcile：current 事实门（%s）",
    async (
      _label,
      over: Partial<RetryEntry>,
      indexedOver: { cycleId: string | undefined },
      accepted,
    ) => {
      const root = makeRoot("reconcile-gate");
      const ledger = new FakeLedger();
      const current = baseEntry(over);
      ledger.listResult = [current];
      const store = memoryStore({ daily: "2026-09-05" });
      const coordinator = createReportStateCoordinator({
        root,
        ledger,
        now: () => NOW,
        readLastRun: store.readLastRun,
        updateLastRun: store.updateLastRun,
      });
      const item: RetryIndexKey = {
        period: "daily",
        key: current.key,
        ...(indexedOver.cycleId === undefined ? {} : { cycleId: indexedOver.cycleId }),
      };
      await coordinator.reconcile({ daily: "2026-09-05" }, [item]);
      expect(ledger.calls.reconcile.at(-1)?.indexed).toEqual(accepted ? [item] : []);
      expect(store.state).toEqual({ daily: accepted ? current.key : "2026-09-05" });
      expect(store.writes).toBe(accepted ? 1 : 0);
    },
  );

  it("reconcile：旧 key 不回退 lastRun，但仍把成功事实回报 ledger", async () => {
    const root = makeRoot("reconcile-monotonic");
    const ledger = new FakeLedger();
    const store = memoryStore({ daily: "2026-09-24" });
    const coordinator = createReportStateCoordinator({
      root,
      ledger,
      now: () => NOW,
      readLastRun: store.readLastRun,
      updateLastRun: store.updateLastRun,
    });
    const legacy: RetryIndexKey = { period: "daily", key: "2026-09-23" };
    await coordinator.reconcile({}, [legacy]);
    expect(store.state).toEqual({ daily: "2026-09-24" });
    expect(store.writes).toBe(0);
    expect(ledger.calls.reconcile.at(-1)?.indexed).toEqual([legacy]);
  });

  it("reconcileIndex：legacy 无 live 条目推进 lastRun 返回 true 且不清账", async () => {
    const root = makeRoot("index-legacy");
    const ledger = new FakeLedger();
    const store = memoryStore({ daily: "2026-09-05" });
    const coordinator = createReportStateCoordinator({
      root,
      ledger,
      now: () => NOW,
      readLastRun: store.readLastRun,
      updateLastRun: store.updateLastRun,
    });
    const ok = await coordinator.reconcileIndex({
      period: "daily",
      key: "2026-09-06",
      indexed: true,
    });
    expect(ok).toBe(true);
    expect(store.state).toEqual({ daily: "2026-09-06" });
    expect(store.writes).toBe(1);
    expect(ledger.calls.clear).toEqual([]);
  });

  it("reconcileIndex：无 live 条目但带 cycleId 的 index 事实不推进且返回 false", async () => {
    const root = makeRoot("index-token");
    const ledger = new FakeLedger();
    const store = memoryStore({ daily: "2026-09-05" });
    const coordinator = createReportStateCoordinator({
      root,
      ledger,
      now: () => NOW,
      readLastRun: store.readLastRun,
      updateLastRun: store.updateLastRun,
    });
    const ok = await coordinator.reconcileIndex({
      period: "daily",
      key: "2026-09-06",
      indexed: true,
      cycleId: "c1",
    });
    expect(ok).toBe(false);
    expect(store.state).toEqual({ daily: "2026-09-05" });
    expect(store.writes).toBe(0);
    expect(ledger.calls.clear).toEqual([]);
  });

  it.each([
    [
      "同 cycle waiting 接受",
      { phase: "waiting" as const, attempts: 1, terminal: false, nextRetryAt: NOW },
      { indexed: true, cycleId: "c1" as string | undefined },
      true,
    ],
    [
      "同 cycle in-flight 接受",
      { phase: "in-flight" as const, nextRetryAt: null },
      { indexed: true, cycleId: "c1" as string | undefined },
      true,
    ],
    [
      "indexed=false 拒绝",
      { phase: "waiting" as const, attempts: 1, terminal: false, nextRetryAt: NOW },
      { indexed: false, cycleId: "c1" as string | undefined },
      false,
    ],
    [
      "cycleId 不同拒绝",
      { phase: "waiting" as const, attempts: 1, terminal: false, nextRetryAt: NOW },
      { indexed: true, cycleId: "c2" },
      false,
    ],
    [
      "current terminal 拒绝",
      {
        terminal: true,
        phase: "terminal" as const,
        nextRetryAt: null,
        reason: { code: "permanent", kind: "permanent" as const },
      },
      { indexed: true, cycleId: "c1" as string | undefined },
      false,
    ],
    [
      "current phase initial 拒绝",
      { phase: "initial" as const },
      { indexed: true, cycleId: "c1" as string | undefined },
      false,
    ],
    [
      "current phase terminal 但 terminal=false 拒绝",
      { phase: "terminal" as const, terminal: false, nextRetryAt: null },
      { indexed: true, cycleId: "c1" as string | undefined },
      false,
    ],
  ])(
    "reconcileIndex：current 事实门（%s）",
    async (
      _label,
      over: Partial<RetryEntry>,
      input: { indexed: boolean; cycleId?: string },
      accepted,
    ) => {
      const root = makeRoot("index-gate");
      const ledger = new FakeLedger();
      const current = baseEntry({ ...over, key: "2026-09-06" });
      ledger.getResult = current;
      ledger.clearResult = true;
      const store = memoryStore({ daily: "2026-09-05" });
      const coordinator = createReportStateCoordinator({
        root,
        ledger,
        now: () => NOW,
        readLastRun: store.readLastRun,
        updateLastRun: store.updateLastRun,
      });
      const ok = await coordinator.reconcileIndex({
        period: "daily",
        key: current.key,
        ...input,
      });
      expect(ok).toBe(accepted);
      expect(store.state).toEqual({ daily: accepted ? current.key : "2026-09-05" });
      expect(store.writes).toBe(accepted ? 1 : 0);
      expect(ledger.calls.clear).toEqual(
        accepted ? [{ cycleId: current.cycleId, entry: current }] : [],
      );
    },
  );

  it.each([
    ["previous 缺失", {}, 1],
    ["input key 更新", { daily: "2026-09-05" }, 1],
    ["input key 相等", { daily: "2026-09-06" }, 0],
    ["previous 更新", { daily: "2026-09-07" }, 0],
  ])(
    "reconcileIndex：%s 时按单调写 lastRun（写 %s 次）",
    async (_label, previous: LastRunMap, expectedWrites: number) => {
      const root = makeRoot("index-monotonic");
      const ledger = new FakeLedger();
      ledger.getResult = baseEntry({
        phase: "waiting",
        attempts: 1,
        terminal: false,
        nextRetryAt: NOW,
      });
      ledger.clearResult = true;
      const store = memoryStore(previous);
      const coordinator = createReportStateCoordinator({
        root,
        ledger,
        now: () => NOW,
        readLastRun: store.readLastRun,
        updateLastRun: store.updateLastRun,
      });
      const ok = await coordinator.reconcileIndex({
        period: "daily",
        key: "2026-09-06",
        indexed: true,
        cycleId: "c1",
      });
      expect(ok).toBe(true);
      expect(store.writes).toBe(expectedWrites);
      expect(store.state).toEqual(
        expectedWrites === 1 ? { ...previous, daily: "2026-09-06" } : previous,
      );
      expect(ledger.calls.clear).toHaveLength(1);
    },
  );
});

describe("scheduler 运行期：围栏补完、storage-terminal 与错误边界", () => {
  it("recoverFence：围栏缺失视为空围栏且不读台账/不落盘", async () => {
    const root = makeRoot("fence-empty");
    const ledger = new FakeLedger();
    const store = memoryStore();
    const coordinator = createReportStateCoordinator({
      root,
      ledger,
      now: () => NOW,
      readLastRun: store.readLastRun,
      updateLastRun: store.updateLastRun,
    });
    const result = await coordinator.recoverFence();
    expect(result).toEqual({ schema: 1, commits: [], storageTerminals: [] });
    expect(ledger.calls.list).toBe(0);
    expect(store.writes).toBe(0);
    expect(existsSync(retryFenceFile(root))).toBe(false);
  });

  it("recoverFence：半提交 marker 补写 lastRun 并清账，围栏清空", async () => {
    const root = makeRoot("fence-complete");
    const ledger = new FakeLedger();
    const live = baseEntry({ phase: "waiting", attempts: 1, nextRetryAt: NOW });
    ledger.listResult = [live];
    const store = memoryStore({ daily: "2026-09-05" });
    const marker: FenceMarker = { period: "daily", key: live.key, cycleId: live.cycleId };
    writeFenceFile(root, { schema: 1, commits: [marker], storageTerminals: [] });
    const coordinator = createReportStateCoordinator({
      root,
      ledger,
      now: () => NOW,
      readLastRun: store.readLastRun,
      updateLastRun: store.updateLastRun,
    });
    const result = await coordinator.recoverFence();
    expect(store.state).toEqual({ daily: live.key });
    expect(store.writes).toBe(1);
    expect(ledger.calls.clear).toEqual([{ cycleId: marker.cycleId, entry: live }]);
    expect(result).toEqual({ schema: 1, commits: [], storageTerminals: [] });
    expect(readFenceFile(root)).toEqual({ schema: 1, commits: [], storageTerminals: [] });
  });

  it("recoverFence：lastRun 已推进的半提交不重复写（单调身份判等）", async () => {
    const root = makeRoot("fence-already");
    const ledger = new FakeLedger();
    const live = baseEntry({ phase: "waiting", attempts: 1, nextRetryAt: NOW });
    ledger.listResult = [live];
    const store = memoryStore({ daily: live.key });
    const marker: FenceMarker = { period: "daily", key: live.key, cycleId: live.cycleId };
    writeFenceFile(root, { schema: 1, commits: [marker], storageTerminals: [] });
    const coordinator = createReportStateCoordinator({
      root,
      ledger,
      now: () => NOW,
      readLastRun: store.readLastRun,
      updateLastRun: store.updateLastRun,
    });
    const result = await coordinator.recoverFence();
    expect(store.writes).toBe(0);
    expect(ledger.calls.clear).toHaveLength(1);
    expect(result).toEqual({ schema: 1, commits: [], storageTerminals: [] });
  });

  it.each([
    ["无匹配 live 条目", [] as RetryEntry[]],
    [
      "live 条目已 terminal",
      [
        baseEntry({
          phase: "terminal",
          terminal: true,
          nextRetryAt: null,
          reason: { code: "permanent", kind: "permanent" },
        }),
      ],
    ],
    ["live 条目 cycleId 不同", [baseEntry({ cycleId: "c2" })]],
    [
      "live 条目 key 不同",
      [baseEntry({ key: "2026-09-07", startDay: "2026-09-07", endDay: "2026-09-07" })],
    ],
    ["live 条目 period 不同", [baseEntry({ period: "weekly" })]],
  ])("recoverFence：半提交 marker 遇 %s 时跳过（不推进不清账）", async (_label, liveEntries) => {
    const root = makeRoot("fence-skip");
    const ledger = new FakeLedger();
    ledger.listResult = liveEntries;
    const store = memoryStore({ daily: "2026-09-05" });
    const marker: FenceMarker = { period: "daily", key: "2026-09-06", cycleId: "c1" };
    writeFenceFile(root, { schema: 1, commits: [marker], storageTerminals: [] });
    const coordinator = createReportStateCoordinator({
      root,
      ledger,
      now: () => NOW,
      readLastRun: store.readLastRun,
      updateLastRun: store.updateLastRun,
    });
    await coordinator.recoverFence();
    expect(store.writes).toBe(0);
    expect(ledger.calls.clear).toEqual([]);
    expect(store.state).toEqual({ daily: "2026-09-05" });
  });

  it.each([
    ["匹配 live 条目保留", [baseEntry()], true],
    [
      "匹配条目混入无关条目仍保留",
      [baseEntry(), baseEntry({ period: "weekly", key: "2026-09-07", cycleId: "c9" })],
      true,
    ],
    ["period 不同即剔除", [baseEntry({ period: "weekly" })], false],
    [
      "key 不同即剔除",
      [baseEntry({ key: "2026-09-07", startDay: "2026-09-07", endDay: "2026-09-07" })],
      false,
    ],
    ["cycleId 不同即剔除", [baseEntry({ cycleId: "c2" })], false],
  ])(
    "recoverFence：storage-terminal marker 过滤（%s）",
    async (_label, liveEntries: RetryEntry[], retained: boolean) => {
      const root = makeRoot("fence-terminal-filter");
      const ledger = new FakeLedger();
      ledger.listResult = liveEntries;
      const store = memoryStore();
      const marker: FenceMarker = { period: "daily", key: "2026-09-06", cycleId: "c1" };
      writeFenceFile(root, { schema: 1, commits: [], storageTerminals: [marker] });
      const coordinator = createReportStateCoordinator({
        root,
        ledger,
        now: () => NOW,
        readLastRun: store.readLastRun,
        updateLastRun: store.updateLastRun,
      });
      const result = await coordinator.recoverFence();
      expect(result).toEqual({
        schema: 1,
        commits: [],
        storageTerminals: retained ? [marker] : [],
      });
      expect(readFenceFile(root).storageTerminals).toEqual(retained ? [marker] : []);
    },
  );

  it("commitSuccess：claim 与当前条目全等才落盘、推进 lastRun、清账并清 fence marker", async () => {
    const root = makeRoot("commit-ok");
    const ledger = new FakeLedger();
    const current = baseEntry();
    ledger.getResult = current;
    ledger.clearResult = true;
    const store = memoryStore();
    const claim = baseClaim();
    const marker: FenceMarker = { period: "daily", key: claim.entry.key, cycleId: claim.cycleId };
    const samePeriodDifferentKey: FenceMarker = { ...marker, key: "2026-09-07" };
    const differentCycle: FenceMarker = { ...marker, cycleId: "c2" };
    const differentPeriod: FenceMarker = { ...marker, period: "weekly" };
    const other: FenceMarker = { period: "daily", key: "2026-09-08", cycleId: "c3" };
    const storageMarker: FenceMarker = { period: "monthly", key: "2026-08", cycleId: "c9" };
    writeFenceFile(root, {
      schema: 1,
      commits: [differentPeriod, samePeriodDifferentKey, differentCycle, other, marker],
      storageTerminals: [storageMarker],
    });
    const coordinator = createReportStateCoordinator({
      root,
      ledger,
      now: () => NOW,
      readLastRun: store.readLastRun,
      updateLastRun: store.updateLastRun,
    });
    let persists = 0;
    const ok = await coordinator.commitSuccess({
      claim,
      result: commitResult(claim.entry.key),
      persist: async () => {
        persists += 1;
      },
    });
    expect(ok).toBe(true);
    expect(persists).toBe(1);
    expect(ledger.calls.clear).toEqual([claim]);
    expect(store.state).toEqual({ daily: claim.entry.key });
    expect(store.writes).toBe(1);
    const fence = readFenceFile(root);
    expect(fence.commits).toEqual([differentPeriod, samePeriodDifferentKey, differentCycle, other]);
    expect(fence.storageTerminals).toEqual([storageMarker]);
  });

  it.each([
    ["无当前条目", () => undefined],
    ["cycleId 不同", () => ({ ...baseEntry(), cycleId: "c2" })],
    ["period 不同", () => ({ ...baseEntry(), period: "weekly" as const })],
    ["key 不同", () => ({ ...baseEntry(), key: "2026-09-07" })],
    ["startDay 不同", () => ({ ...baseEntry(), startDay: "2026-09-07" })],
    ["endDay 不同", () => ({ ...baseEntry(), endDay: "2026-09-07" })],
    ["phase 不同", () => ({ ...baseEntry(), phase: "waiting" as const })],
    ["attempts 不同", () => ({ ...baseEntry(), attempts: 1 })],
    ["terminal 不同", () => ({ ...baseEntry(), terminal: true })],
    ["nextRetryAt 不同", () => ({ ...baseEntry(), nextRetryAt: NOW + 1 })],
    [
      "attemptObservations 不同",
      () => ({ ...baseEntry(), attemptObservations: [sampleObservation()] }),
    ],
    ["usage 不同", () => ({ ...baseEntry(), usage: { ...emptyRetryUsage(), durationMs: 5 } })],
  ] as Array<[string, () => RetryEntry | undefined]>)(
    "commitSuccess：claim 与当前条目不一致（%s）时拒绝且无副作用",
    async (_label, makeCurrent) => {
      const current = makeCurrent();
      const root = makeRoot("commit-deny");
      const ledger = new FakeLedger();
      ledger.getResult = current;
      const store = memoryStore();
      const coordinator = createReportStateCoordinator({
        root,
        ledger,
        now: () => NOW,
        readLastRun: store.readLastRun,
        updateLastRun: store.updateLastRun,
      });
      let persists = 0;
      const claim = baseClaim();
      const ok = await coordinator.commitSuccess({
        claim,
        result: commitResult(claim.entry.key),
        persist: async () => {
          persists += 1;
        },
      });
      expect(ok).toBe(false);
      expect(persists).toBe(0);
      expect(ledger.calls.clear).toEqual([]);
      expect(store.writes).toBe(0);
      expect(existsSync(retryFenceFile(root))).toBe(false);
    },
  );

  it("commitSuccess：persist 失败且 ledger terminal 写入成功时只记账、不落 storage-terminal 围栏", async () => {
    const root = makeRoot("terminalize-ok");
    const ledger = new FakeLedger();
    const current = baseEntry();
    ledger.getResult = current;
    ledger.recordFailureResult = baseEntry({ phase: "terminal", terminal: true });
    const store = memoryStore();
    const claim = baseClaim();
    const coordinator = createReportStateCoordinator({
      root,
      ledger,
      now: () => NOW,
      readLastRun: store.readLastRun,
      updateLastRun: store.updateLastRun,
    });
    await expect(
      coordinator.commitSuccess({
        claim,
        result: commitResult(claim.entry.key),
        persist: async () => {
          throw new Error("persist-boom");
        },
      }),
    ).rejects.toThrow("报告持久化失败");
    expect(ledger.calls.recordFailure).toEqual([
      {
        claim,
        failure: { kind: "storage", code: "report-persist-failed" },
        now: NOW,
      },
    ]);
    expect(existsSync(retryFenceFile(root))).toBe(false);
    expect(store.writes).toBe(0);
  });

  it("commitSuccess：持久化失败且 terminal 写失败、围栏损坏时按空围栏落标记仍报持久化失败", async () => {
    const root = makeRoot("terminalize-corrupt-fence");
    const ledger = new FakeLedger();
    ledger.getResult = baseEntry();
    ledger.recordFailureError = new Error("ledger-I/O");
    const store = memoryStore();
    const claim = baseClaim();
    writeFenceFile(root, "{broken");
    const coordinator = createReportStateCoordinator({
      root,
      ledger,
      now: () => NOW,
      readLastRun: store.readLastRun,
      updateLastRun: store.updateLastRun,
    });
    await expect(
      coordinator.commitSuccess({
        claim,
        result: commitResult(claim.entry.key),
        persist: async () => {
          throw new Error("persist-boom");
        },
      }),
    ).rejects.toThrow("报告持久化失败");
    expect(readFenceFile(root)).toEqual({
      schema: 1,
      commits: [],
      storageTerminals: [
        { period: claim.entry.period, key: claim.entry.key, cycleId: claim.cycleId },
      ],
    });
  });

  it("terminalize：重复同一 marker 只更新不追加，已存在其它 marker 顺序保持", async () => {
    const root = makeRoot("terminalize-upsert");
    const ledger = new FakeLedger();
    ledger.getResult = baseEntry();
    ledger.recordFailureError = new Error("ledger-I/O");
    const store = memoryStore();
    const claim = baseClaim();
    const same: FenceMarker = {
      period: claim.entry.period,
      key: claim.entry.key,
      cycleId: claim.cycleId,
    };
    const other: FenceMarker = { period: "daily", key: "2026-09-07", cycleId: "c2" };
    writeFenceFile(root, { schema: 1, commits: [], storageTerminals: [same, other] });
    const coordinator = createReportStateCoordinator({
      root,
      ledger,
      now: () => NOW,
      readLastRun: store.readLastRun,
      updateLastRun: store.updateLastRun,
    });
    await expect(
      coordinator.commitSuccess({
        claim,
        result: commitResult(claim.entry.key),
        persist: async () => {
          throw new Error("persist-boom");
        },
      }),
    ).rejects.toThrow("报告持久化失败");
    expect(readFenceFile(root).storageTerminals).toEqual([same, other]);
  });

  it.each([
    ["损坏 JSON", "{"],
    ["schema 非 1", JSON.stringify({ schema: 2, commits: [], storageTerminals: [] })],
    ["commits 非数组", JSON.stringify({ schema: 1, commits: "x", storageTerminals: [] })],
    ["marker 非对象", JSON.stringify({ schema: 1, commits: ["x"], storageTerminals: [] })],
    [
      "marker period 非字符串",
      JSON.stringify({
        schema: 1,
        commits: [{ period: 1, key: "k", cycleId: "c" }],
        storageTerminals: [],
      }),
    ],
    [
      "marker key 非字符串",
      JSON.stringify({
        schema: 1,
        commits: [{ period: "daily", key: 1, cycleId: "c" }],
        storageTerminals: [],
      }),
    ],
    [
      "marker cycleId 非字符串",
      JSON.stringify({
        schema: 1,
        commits: [{ period: "daily", key: "k", cycleId: 1 }],
        storageTerminals: [],
      }),
    ],
  ])("recoverFence：围栏 %s 时 fail-closed 报稳定存储错误", async (_label, raw) => {
    const root = makeRoot("fence-invalid");
    const ledger = new FakeLedger();
    const store = memoryStore();
    writeFenceFile(root, raw);
    const coordinator = createReportStateCoordinator({
      root,
      ledger,
      now: () => NOW,
      readLastRun: store.readLastRun,
      updateLastRun: store.updateLastRun,
    });
    await expect(coordinator.recoverFence()).rejects.toThrow(
      "report state storage operation failed",
    );
  });

  it("recoverFence：读围栏发生非 ENOENT 错误时 fail-closed（不当作空围栏）", async () => {
    const root = makeRoot("fence-eisdir");
    mkdirSync(retryFenceFile(root), { recursive: true });
    const ledger = new FakeLedger();
    const store = memoryStore();
    const coordinator = createReportStateCoordinator({
      root,
      ledger,
      now: () => NOW,
      readLastRun: store.readLastRun,
      updateLastRun: store.updateLastRun,
    });
    await expect(coordinator.recoverFence()).rejects.toThrow(
      "report state storage operation failed",
    );
    expect(ledger.calls.list).toBe(0);
  });
});
