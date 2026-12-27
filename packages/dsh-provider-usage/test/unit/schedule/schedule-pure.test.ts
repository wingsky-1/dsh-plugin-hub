/**
 * dsh-provider-usage — unit：#732 抽出的 schedule 域纯函数直接打面。
 *
 * 本文件只打「决策面」纯函数（每条用例直打一个被抽出的函数，断言其自身契约）：
 * - store.ts：校准决策 / schema 版本判读 / 校准事实判别
 * - tasks.ts：已结算判定
 * - retry-policy.ts：result⇔status 自洽 / 观测落位 / 落位应用
 * - retry-ledger.ts：观测序列 / 观测一致性 / 条目解析 / 文档解析 / 观测与条目等价
 * - scheduler.ts：到期键 / 到期项 / 到期集合合并 / claim 窗口与周期等价
 *
 * 纪律：零墙钟、零 I/O、零网络；入参全为显式构造。
 */
import { beforeEach, describe, expect, it } from "vitest";
import {
  calibrateLastRun,
  schemaVersionOf,
  isLastRunCalibrationInput,
} from "../../../src/server/schedule/store.ts";
import { isSettled } from "../../../src/server/schedule/tasks.ts";
import {
  statusAgreesWithResult,
  observationSlot,
  applyObservation,
  addRetryObservation,
  beginAttempt,
  beginForce,
  createInitialEntry,
  emptyRetryAttemptTokens,
  emptyRetryUsage,
  recover,
  recordFailure,
  RETRY_MAX_ATTEMPTS,
  shouldReconcileRetry,
  type RetryAttemptObservation,
  type RetryAttemptTokens,
  type RetryClaim,
  type RetryEntry,
  type RetryFailure,
  type RetrySeed,
  type RetryUsageTotals,
} from "../../../src/server/schedule/retry-policy.ts";
import {
  assertKnownPeriodsOnly,
  buildRetryEntry,
  claimMatchesCurrent,
  collectSequentialObservations,
  hasConsistentObservationOutcome,
  hasExpectedDocumentKeys,
  hasExpectedEntryKeys,
  isEntryCoherent,
  isWellFormedLiveState,
  isWellFormedTerminalState,
  narrowEntryFields,
  narrowObservationScalars,
  parseDocument,
  parseEntry,
  parseEntryIdentity,
  parseEntryPayload,
  parseEntryState,
  parseObservation,
  parseRetryPeriodBucket,
  parseRetryRecords,
  RETRY_LEDGER_SCHEMA,
  sameEntryCycle,
  sameEntryWindow,
  sameObservations,
  usageMatchesObservations,
} from "../../../src/server/schedule/retry-ledger.ts";
import {
  isFiniteTimestamp,
  sameTokens,
  sameUsage,
} from "../../../src/server/schedule/retry-ledger-schema.ts";
import {
  mergeDueReports,
  dueReportKey,
  dueReportOf,
  sameClaimWindow,
  sameClaimCycle,
} from "../../../src/server/schedule/scheduler.ts";
import { LAST_RUN_SCHEMA, type LastRunRecord } from "../../../src/server/shared/interface.ts";
import type { DueReport } from "../../../src/server/schedule/due.ts";

let ZERO_TOKENS: ReturnType<typeof emptyRetryAttemptTokens>;

beforeEach(() => {
  ZERO_TOKENS = emptyRetryAttemptTokens();
});

/** 合法观测（override 只覆盖显式给的字段）。 */
function obs(over: Partial<RetryAttemptObservation> = {}): RetryAttemptObservation {
  return {
    attempt: 1,
    result: "failure",
    code: "upstream-500",
    status: "retry",
    durationMs: 120,
    tokens: { ...ZERO_TOKENS, inputTokens: 10, totalTokens: 10 },
    ...over,
  };
}

/** 合法账本条目（默认 daily/2026-09-06 非终态 waiting）。 */
function entry(over: Partial<RetryEntry> = {}): RetryEntry {
  return {
    period: "daily",
    key: "2026-09-06",
    startDay: "2026-09-06",
    endDay: "2026-09-06",
    route: { provider: "deepseek-official", model: "deepseek-chat" },
    attempts: 1,
    maxAttempts: RETRY_MAX_ATTEMPTS,
    nextRetryAt: 1757180000000,
    terminal: false,
    reason: null,
    cycleId: "c1",
    phase: "waiting",
    attemptObservations: [obs()],
    usage: { ...ZERO_TOKENS, inputTokens: 10, totalTokens: 10, durationMs: 120 },
    ...over,
  };
}

/** 合法 tokens 六元组（覆盖默认全 null）。 */
function tokenSet(over: Partial<RetryAttemptTokens> = {}): RetryAttemptTokens {
  return { ...ZERO_TOKENS, ...over };
}

/** 合法 usage 合计（默认全 null）。 */
function usageTotals(over: Partial<RetryUsageTotals> = {}): RetryUsageTotals {
  return { ...ZERO_TOKENS, durationMs: null, ...over };
}

/** 账本条目原始记录（含观测与 usage 两键）。 */
function entryRecord(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...entry(), ...over };
}

/** 历史条目原始记录（不含观测与 usage 两键）。 */
function legacyEntryRecord(over: Record<string, unknown> = {}): Record<string, unknown> {
  const record: Record<string, unknown> = { ...entry() };
  delete record.attemptObservations;
  delete record.usage;
  return { ...record, ...over };
}

/** 第 1..count 次连续观测；超出最大自动重试次数的末次用 terminal 保持单条自洽。 */
function sequentialObservations(count: number): RetryAttemptObservation[] {
  return Array.from({ length: count }, (_, index) =>
    obs({
      attempt: index + 1,
      status: index + 1 <= RETRY_MAX_ATTEMPTS ? "retry" : "terminal",
    }),
  );
}

/** 手算连续观测的 usage 合计（与 sequentialObservations 一一对应，第二份事实源）。 */
function usageForObservations(count: number): RetryUsageTotals {
  if (count === 0) return usageTotals();
  return usageTotals({
    inputTokens: 10 * count,
    totalTokens: 10 * count,
    durationMs: 120 * count,
  });
}

/** 带观测载荷的账本原始记录（相位/状态按给定 shape 构造）。 */
function observationEntry(
  count: number,
  phase: RetryEntry["phase"],
  attempts: number,
  over: Record<string, unknown> = {},
): Record<string, unknown> {
  const state =
    phase === "terminal"
      ? { terminal: true, reason: { code: "permanent", kind: "permanent" }, nextRetryAt: null }
      : phase === "in-flight"
        ? { terminal: false, reason: null, nextRetryAt: null }
        : { terminal: false, reason: null, nextRetryAt: 1757180000000 };
  return {
    ...entry(),
    phase,
    attempts,
    ...state,
    attemptObservations: sequentialObservations(count),
    usage: usageForObservations(count),
    ...over,
  };
}

describe("store 校准纯面", () => {
  it("calibrateLastRun：schema 旧全量重算，changed 为 true", () => {
    // generatedAt 所在**本地日** > endDay → 该窗口已闭环，deriveLastRun 收下。
    // dayKey 按本地时区构造（见 shared/charts.ts：禁用 toISOString 是为免东八区 00:00–08:00
    // 划入前一天），故时间戳必须对**所有时区**都成立：取 2025-09-08T12:00:00Z，
    // 任何时区（UTC-12..UTC+14）本地日都落在 09-07/09-08，均 > 09-06。
    // 原取值 1757180000000（2025-09-06）在 UTC 下 dayKey 恰为 09-06 → 不闭环，
    // 本地（UTC+8）绿而 CI（UTC）红——本条断言改为时区无关取值并加下方回归守卫。
    const records: LastRunRecord[] = [
      {
        period: "daily",
        key: "2025-09-06",
        endDay: "2025-09-06",
        generatedAt: 1757332800000, // 2025-09-08T12:00:00Z
        ok: true,
      },
    ];
    const out = calibrateLastRun(LAST_RUN_SCHEMA - 1, {}, records);
    expect(out.changed).toBe(true);
    expect(out.after.daily).toBe("2025-09-06");
  });

  // 时区回归守卫（#732 CI 教训）：闭环判定走 dayKey（本地时区），取值必须对所有时区成立。
  // 本条在本地即��把「只在 UTC+8 通过」的时间戳揪出来，不必等 CI。
  it.each([
    "UTC",
    "Asia/Shanghai",
    "America/Los_Angeles",
    "America/New_York",
    "Europe/London",
    "Pacific/Auckland",
    "Pacific/Honolulu",
  ])("闭环判定在 TZ=%s 下与时区无关", (tz) => {
    const previous = process.env.TZ;
    process.env.TZ = tz;
    try {
      // dayKey 读 Date 构造时的本地时区，改 TZ 后需重置缓存
      const out = calibrateLastRun(LAST_RUN_SCHEMA - 1, {}, [
        {
          period: "daily",
          key: "2025-09-06",
          endDay: "2025-09-06",
          generatedAt: 1757332800000,
          ok: true,
        },
      ]);
      expect(out.changed).toBe(true);
      expect(out.after.daily).toBe("2025-09-06");
    } finally {
      if (previous === undefined) delete process.env.TZ;
      else process.env.TZ = previous;
    }
  });

  it("calibrateLastRun：schema 新且对齐后无变化 → changed=false", () => {
    const out = calibrateLastRun(LAST_RUN_SCHEMA, { daily: "2026-09-06" }, []);
    expect(out).toEqual({ after: { daily: "2026-09-06" }, changed: false });
  });

  it("schemaVersionOf：缺 schema 视作 1，非对象亦视作 1", () => {
    expect(schemaVersionOf({ schema: 3 })).toBe(3);
    expect(schemaVersionOf({})).toBe(1);
    expect(schemaVersionOf(null)).toBe(1);
    expect(schemaVersionOf("x")).toBe(1);
  });

  it("isLastRunCalibrationInput：带 records 才是完整校准事实", () => {
    expect(isLastRunCalibrationInput({ schema: 1, before: {}, records: [] })).toBe(true);
    expect(isLastRunCalibrationInput({ before: {} })).toBe(false);
  });
});

describe("tasks 已结算判定", () => {
  it("isSettled：done / failed 为已结算，queued / running 不是", () => {
    expect(isSettled({ status: "done" })).toBe(true);
    expect(isSettled({ status: "failed" })).toBe(true);
    expect(isSettled({ status: "running" })).toBe(false);
    expect(isSettled({ status: "queued" })).toBe(false);
  });
});

describe("retry-policy 观测纯面", () => {
  it("statusAgreesWithResult：success⇔status=success，失败不得为 success", () => {
    expect(statusAgreesWithResult(obs({ result: "success", code: null, status: "success" }))).toBe(
      true,
    );
    expect(statusAgreesWithResult(obs({ result: "success", code: null, status: "retry" }))).toBe(
      false,
    );
    expect(statusAgreesWithResult(obs({ result: "failure", status: "terminal" }))).toBe(true);
    expect(statusAgreesWithResult(obs({ result: "failure", status: "success" }))).toBe(false);
  });

  it("observationSlot：新观测落位为 -1（追加）", () => {
    const claim = { cycleId: "c1", entry: entry({ attempts: 1 }) };
    expect(observationSlot(claim, obs({ attempt: 2, code: "upstream-502" }))).toBe(-1);
  });

  it("observationSlot：跳号追加抛 attempt 不匹配", () => {
    const claim = { cycleId: "c1", entry: entry({ attempts: 1 }) };
    expect(() => observationSlot(claim, obs({ attempt: 4 }))).toThrow(
      "retry observation attempt does not match claim",
    );
  });

  it("observationSlot：覆盖非末次 attempt 抛 latest 错", () => {
    const first = obs({ attempt: 1, result: "success", code: null, status: "success" });
    const second = obs({ attempt: 2, result: "failure" });
    const claim = {
      cycleId: "c1",
      entry: entry({ attempts: 2, attemptObservations: [first, second] }),
    };
    expect(() =>
      observationSlot(claim, obs({ attempt: 1, result: "failure", code: "upstream-500" })),
    ).toThrow("retry observation replacement is not the latest attempt");
  });

  it("observationSlot：末次 success 改判 failure 合法，返回该槽位下标", () => {
    const first = obs({ attempt: 1, result: "success", code: null, status: "success" });
    const claim = {
      cycleId: "c1",
      entry: entry({ attempts: 1, attemptObservations: [first] }),
    };
    expect(observationSlot(claim, obs({ attempt: 1 }))).toBe(0);
  });

  it("applyObservation：index<0 追加，index>=0 覆盖且不改原数组", () => {
    const base = [obs({ attempt: 1 })];
    const appended = applyObservation(base, obs({ attempt: 2 }), -1);
    expect(appended).toHaveLength(2);
    expect(appended[1].attempt).toBe(2);
    const replaced = applyObservation(base, obs({ attempt: 1, code: "upstream-503" }), 0);
    expect(replaced).toHaveLength(1);
    expect(replaced[0].code).toBe("upstream-503");
    expect(base[0].code).toBe("upstream-500");
  });
});

describe("retry-ledger 观测序列纯面", () => {
  it("collectSequentialObservations：attempt 连续时整体收下", () => {
    const out = collectSequentialObservations([
      obs({ attempt: 1, result: "success", code: null, status: "success" }),
      obs({ attempt: 2 }),
    ]);
    expect(out).not.toBeNull();
    expect(out?.map((o) => o.attempt)).toEqual([1, 2]);
  });

  it("collectSequentialObservations：跳号即整体拒（null）", () => {
    expect(collectSequentialObservations([obs({ attempt: 2 })])).toBeNull();
  });

  it("hasConsistentObservationOutcome：失败必带码且 status 不得为 success", () => {
    expect(hasConsistentObservationOutcome(obs())).toBe(true);
    expect(hasConsistentObservationOutcome(obs({ code: null }))).toBe(false);
    expect(hasConsistentObservationOutcome(obs({ status: "success" }))).toBe(false);
  });

  it("hasConsistentObservationOutcome：retry 超出最大尝试数判不一致", () => {
    expect(hasConsistentObservationOutcome(obs({ attempt: RETRY_MAX_ATTEMPTS + 1 }))).toBe(false);
  });

  it("usageMatchesObservations：落盘 usage 须等于按观测重算的结果", () => {
    const observations = [obs()];
    expect(usageMatchesObservations(observations[0].tokens as never, observations)).toBe(false);
    expect(
      usageMatchesObservations(
        {
          inputTokens: 10,
          outputTokens: null,
          reasoningTokens: null,
          totalTokens: 10,
          cacheReadTokens: null,
          cacheWriteTokens: null,
          durationMs: 120,
        },
        observations,
      ),
    ).toBe(true);
  });
});

describe("retry-ledger 条目解析纯面", () => {
  it("parseEntry：合法条目原样解出（含标量与载荷）", () => {
    const out = parseEntry("daily", "2026-09-06", entry());
    expect(out?.attempts).toBe(1);
    expect(out?.cycleId).toBe("c1");
    expect(out?.attemptObservations).toHaveLength(1);
  });

  it("parseEntry：键集多一个即拒（半写账本防线）", () => {
    expect(parseEntry("daily", "2026-09-06", { ...entry(), extra: 1 })).toBeNull();
  });

  it("parseEntry：period/key 不对位即拒", () => {
    expect(parseEntry("daily", "2026-09-05", entry())).toBeNull();
  });

  it("parseEntry：maxAttempts 与常量不符即拒", () => {
    expect(parseEntry("daily", "2026-09-06", { ...entry(), maxAttempts: 99 })).toBeNull();
  });

  it("parseEntryState：终态须 terminal=true + reason 非空 + 不排期", () => {
    expect(
      parseEntryState(
        { terminal: true, nextRetryAt: null },
        { code: "permanent", kind: "permanent" },
        "terminal",
        1,
      ),
    ).toBe(true);
    expect(
      parseEntryState(
        { terminal: true, nextRetryAt: 5 },
        { code: "permanent", kind: "permanent" },
        "terminal",
        1,
      ),
    ).toBe(false);
  });

  it("parseEntryState：非终态带 reason 即拒", () => {
    expect(
      parseEntryState(
        { terminal: false, nextRetryAt: 1 },
        { code: "permanent", kind: "permanent" },
        "waiting",
        1,
      ),
    ).toBe(false);
  });

  it("parseEntryState：initial 相位必须零尝试", () => {
    expect(parseEntryState({ terminal: false, nextRetryAt: 1 }, null, "initial", 1)).toBe(false);
    expect(parseEntryState({ terminal: false, nextRetryAt: 1 }, null, "initial", 0)).toBe(true);
  });
});

describe("retry-ledger 文档解析纯面", () => {
  it("parseDocument：schema 正确 + 合法条目 → 解出 records", () => {
    const doc = parseDocument({
      schema: RETRY_LEDGER_SCHEMA,
      records: { daily: { "2026-09-06": entry() } },
    });
    expect(Object.keys(doc.records.daily ?? {})).toEqual(["2026-09-06"]);
  });

  it("parseDocument：schema 版本不符抛 schema 错（与键集错区分）", () => {
    expect(() => parseDocument({ schema: 99, records: {} })).toThrow("invalid retry ledger schema");
    expect(() => parseDocument({ schema: RETRY_LEDGER_SCHEMA, records: {}, extra: 1 })).toThrow(
      "invalid retry ledger document",
    );
  });

  it("parseDocument：未知 period 在条目校验之后才判（错误优先级固定）", () => {
    expect(() =>
      parseDocument({
        schema: RETRY_LEDGER_SCHEMA,
        records: { daily: { bad: entry() }, yearly: {} },
      }),
    ).toThrow("invalid retry ledger entry");
  });
});

describe("retry-ledger 等价判定纯面", () => {
  it("sameObservations：逐字段等价，右侧缺席即不等价", () => {
    const a = [obs()];
    expect(sameObservations(a, [obs()])).toBe(true);
    expect(sameObservations(a, [obs({ code: "upstream-501" })])).toBe(false);
    expect(sameObservations(a, [])).toBe(false);
  });

  it("sameEntryWindow：窗口四元组全等才算等价", () => {
    expect(sameEntryWindow(entry(), entry())).toBe(true);
    expect(sameEntryWindow(entry(), entry({ endDay: "2026-09-07" }))).toBe(false);
  });

  it("sameEntryCycle：尝试/排期/终态/相位全等才算等价", () => {
    expect(sameEntryCycle(entry(), entry())).toBe(true);
    expect(sameEntryCycle(entry(), entry({ phase: "in-flight" }))).toBe(false);
  });

  it("claimMatchesCurrent：cycleId 不符即不等价（围栏生效）", () => {
    const claim: RetryClaim = { cycleId: "c1", entry: entry() };
    expect(claimMatchesCurrent(claim, entry())).toBe(true);
    expect(claimMatchesCurrent({ ...claim, cycleId: "c2" }, entry())).toBe(false);
  });
});

describe("scheduler 到期集合纯面", () => {
  const due: DueReport = {
    period: "daily",
    key: "2026-09-06",
    startDay: "2026-09-06",
    endDay: "2026-09-06",
  };

  it("dueReportKey：period:key 复合键", () => {
    expect(dueReportKey(due)).toBe("daily:2026-09-06");
  });

  it("dueReportOf：账本条目降为到期项（保留窗口）", () => {
    expect(dueReportOf(entry())).toEqual(due);
  });

  it("mergeDueReports：账本已有条目且未到期 → 不重复提交", () => {
    const out = mergeDueReports([due], [entry()], []);
    expect(out).toEqual([]);
  });

  it("mergeDueReports：账本已有条目但已到期 → 补提候选", () => {
    const out = mergeDueReports([due], [entry()], [entry()]);
    expect(out).toEqual([due]);
  });

  it("mergeDueReports：账本无对应条目 → 首次窗口直接提交", () => {
    expect(mergeDueReports([due], [], [])).toEqual([due]);
  });

  it("mergeDueReports：终态到期项不补提", () => {
    const terminal = entry({ terminal: true, reason: { code: "permanent", kind: "permanent" } });
    expect(mergeDueReports([], [], [terminal])).toEqual([]);
  });

  it("sameClaimWindow / sameClaimCycle：claim 窗口与周期分别判等", () => {
    const claim: RetryClaim = { cycleId: "c1", entry: entry() };
    expect(sameClaimWindow(claim, entry())).toBe(true);
    expect(
      sameClaimWindow(
        claim,
        entry({ key: "2026-09-05", startDay: "2026-09-05", endDay: "2026-09-05" }),
      ),
    ).toBe(false);
    expect(sameClaimCycle(claim, entry())).toBe(true);
    expect(sameClaimCycle(claim, entry({ attempts: 2 }))).toBe(false);
  });
});

describe("retry-ledger-schema 标量收窄纯面", () => {
  it("isFiniteTimestamp：只接受非负安全整数", () => {
    expect(isFiniteTimestamp(0)).toBe(true);
    expect(isFiniteTimestamp(1757180000000)).toBe(true);
    expect(isFiniteTimestamp(Number.MAX_SAFE_INTEGER)).toBe(true);
    expect(isFiniteTimestamp(-1)).toBe(false);
    expect(isFiniteTimestamp(1.5)).toBe(false);
    expect(isFiniteTimestamp("1757180000000")).toBe(false);
    expect(isFiniteTimestamp(null)).toBe(false);
    expect(isFiniteTimestamp(Number.NaN)).toBe(false);
    expect(isFiniteTimestamp(Number.POSITIVE_INFINITY)).toBe(false);
    expect(isFiniteTimestamp(Number.MAX_SAFE_INTEGER + 1)).toBe(false);
  });

  it("narrowObservationScalars：合法标量四元组原样返回", () => {
    expect(
      narrowObservationScalars({
        attempt: 2,
        result: "success",
        status: "success",
        code: null,
      }),
    ).toStrictEqual({ attempt: 2, result: "success", status: "success", code: null });
  });

  it.each([
    ["attempt=0", { attempt: 0 }],
    ["attempt=-1", { attempt: -1 }],
    ["attempt=1.5", { attempt: 1.5 }],
    ["attempt 非数字", { attempt: "1" }],
    ["result 非法", { result: "ok" }],
    ["result 非字符串", { result: 1 }],
    ["status 非法", { status: "done" }],
    ["status 非字符串", { status: null }],
    ["code 非 null 非字符串", { code: 5 }],
    ["code 空串", { code: "" }],
    ["code 非法前缀", { code: "!abc" }],
    ["code 非法尾随", { code: "abc!" }],
  ])("narrowObservationScalars：%s 返回 null", (_label, over) => {
    expect(
      narrowObservationScalars({
        attempt: 1,
        result: "success",
        code: null,
        status: "success",
        ...over,
      }),
    ).toBeNull();
  });

  it("narrowObservationScalars：code 长度边界 64 通过、65 拒绝", () => {
    const base = { attempt: 1, result: "failure", status: "retry" };
    expect(narrowObservationScalars({ ...base, code: "a".repeat(64) })?.code).toBe("a".repeat(64));
    expect(narrowObservationScalars({ ...base, code: "a".repeat(65) })).toBeNull();
  });

  it("parseObservation：合法观测原样解出（含全 null 度量）", () => {
    const observation = obs({
      attempt: 2,
      result: "success",
      code: null,
      status: "success",
      durationMs: null,
      tokens: tokenSet(),
    });
    expect(parseObservation(observation)).toStrictEqual(observation);
  });

  it.each([
    ["null", null],
    ["数组", []],
    ["字符串", "observation"],
    [
      "缺 code 键",
      (() => {
        const r = { ...obs() } as Record<string, unknown>;
        delete r.code;
        return r;
      })(),
    ],
    ["多一个键", entryRecord()],
    [
      "键名替换同长度",
      (() => {
        const record: Record<string, unknown> = { ...obs() };
        delete record.code;
        record.msg = "x";
        return record;
      })(),
    ],
  ])("parseObservation：%s 返回 null", (_label, value) => {
    expect(parseObservation(value)).toBeNull();
  });

  it("parseObservation：durationMs 只接受 null 或非负有限数", () => {
    const nullTokens = tokenSet();
    const withDuration = (durationMs: unknown) => ({ ...obs({ tokens: nullTokens }), durationMs });
    expect(parseObservation(withDuration(0))).not.toBeNull();
    expect(parseObservation(withDuration(12.5))).not.toBeNull();
    expect(parseObservation(withDuration(null))).not.toBeNull();
    expect(parseObservation(withDuration(-1))).toBeNull();
    expect(parseObservation(withDuration(Number.NaN))).toBeNull();
    expect(parseObservation(withDuration(Number.POSITIVE_INFINITY))).toBeNull();
    expect(parseObservation(withDuration("120"))).toBeNull();
  });

  it.each([
    ["tokens=null", null],
    ["tokens=数组", []],
    [
      "tokens 缺键",
      {
        inputTokens: null,
        outputTokens: null,
        reasoningTokens: null,
        totalTokens: null,
        cacheReadTokens: null,
      },
    ],
    ["tokens 多键", { ...tokenSet(), extra: 1 }],
    ["inputTokens=-1", { ...tokenSet(), inputTokens: -1 }],
    ["outputTokens=NaN", { ...tokenSet(), outputTokens: Number.NaN }],
    ["reasoningTokens=Infinity", { ...tokenSet(), reasoningTokens: Number.POSITIVE_INFINITY }],
    ['totalTokens="1"', { ...tokenSet(), totalTokens: "1" }],
    ["cacheReadTokens=undefined", { ...tokenSet(), cacheReadTokens: undefined }],
    ["cacheWriteTokens={}", { ...tokenSet(), cacheWriteTokens: {} }],
  ])("parseObservation：tokens %s 时返回 null", (_label, tokens) => {
    expect(parseObservation({ ...obs(), tokens })).toBeNull();
  });

  it("parseObservation：成功观测带失败码 / 失败观测无码 / 状态不一致整条拒", () => {
    expect(
      parseObservation(obs({ result: "success", code: "upstream-500", status: "success" })),
    ).toBeNull();
    expect(parseObservation(obs({ result: "failure", code: null, status: "retry" }))).toBeNull();
    expect(parseObservation(obs({ result: "failure", status: "success" }))).toBeNull();
    expect(parseObservation(obs({ result: "success", code: null, status: "retry" }))).toBeNull();
    expect(
      parseObservation(obs({ result: "success", code: null, status: "success" })),
    ).not.toBeNull();
  });

  it("hasConsistentObservationOutcome：retry 上限边界 attempts=5 通过、6 拒绝", () => {
    expect(hasConsistentObservationOutcome(obs({ attempt: RETRY_MAX_ATTEMPTS }))).toBe(true);
    expect(hasConsistentObservationOutcome(obs({ attempt: RETRY_MAX_ATTEMPTS + 1 }))).toBe(false);
    expect(hasConsistentObservationOutcome(obs({ status: "terminal", attempt: 9 }))).toBe(true);
    expect(hasConsistentObservationOutcome(obs({ status: "aborted", attempt: 2 }))).toBe(true);
    expect(
      hasConsistentObservationOutcome(
        obs({ result: "success", code: "upstream-500", status: "success" }),
      ),
    ).toBe(false);
    expect(hasConsistentObservationOutcome(obs({ result: "failure", code: null }))).toBe(false);
    expect(hasConsistentObservationOutcome(obs({ status: "success" }))).toBe(false);
  });
});

describe("retry-ledger-schema 观测序列与条目守卫纯面", () => {
  it("collectSequentialObservations：空序列返回空数组", () => {
    expect(collectSequentialObservations([])).toStrictEqual([]);
  });

  it("collectSequentialObservations：中间出现非法观测或重复号整序列拒", () => {
    expect(collectSequentialObservations([obs({ attempt: 1 }), null])).toBeNull();
    expect(collectSequentialObservations([obs({ attempt: 1, code: null })])).toBeNull();
    expect(collectSequentialObservations([obs({ attempt: 1 }), obs({ attempt: 3 })])).toBeNull();
    expect(collectSequentialObservations([obs({ attempt: 1 }), obs({ attempt: 1 })])).toBeNull();
  });

  it("hasExpectedEntryKeys：观测与 usage 必须同在同缺", () => {
    expect(hasExpectedEntryKeys(entryRecord())).toBe(true);
    expect(hasExpectedEntryKeys(legacyEntryRecord())).toBe(true);
    expect(
      hasExpectedEntryKeys(
        (() => {
          const record = legacyEntryRecord();
          record.attemptObservations = [];
          return record;
        })(),
      ),
    ).toBe(false);
    expect(
      hasExpectedEntryKeys(
        (() => {
          const record = legacyEntryRecord();
          record.usage = usageTotals();
          return record;
        })(),
      ),
    ).toBe(false);
    expect(hasExpectedEntryKeys(entryRecord({ extra: 1 }))).toBe(false);
    expect(hasExpectedEntryKeys(legacyEntryRecord({ extra: 1 }))).toBe(false);
    expect(
      hasExpectedEntryKeys(
        (() => {
          const record = legacyEntryRecord();
          delete record.period;
          record.extra = "x";
          return record;
        })(),
      ),
    ).toBe(false);
  });

  it("parseEntryIdentity：合法身份返回窗口与路由快照", () => {
    expect(parseEntryIdentity(entryRecord(), "daily", "2026-09-06")).toStrictEqual({
      startDay: "2026-09-06",
      endDay: "2026-09-06",
      route: { provider: "deepseek-official", model: "deepseek-chat" },
    });
    expect(
      parseEntryIdentity(
        entryRecord({
          route: {
            provider: "deepseek-official",
            model: "deepseek-reasoner",
            reasoningEffort: "high",
          },
        }),
        "daily",
        "2026-09-06",
      )?.route,
    ).toStrictEqual({
      provider: "deepseek-official",
      model: "deepseek-reasoner",
      reasoningEffort: "high",
    });
  });

  it.each<[string, Record<string, unknown>, "daily" | "weekly", string]>([
    ["period 不对位", entryRecord(), "weekly", "2026-09-06"],
    ["key 不对位", entryRecord(), "daily", "2026-09-05"],
    ["startDay 非法日期", entryRecord({ startDay: "2026-9-6" }), "daily", "2026-09-06"],
    ["endDay 非法日期", entryRecord({ endDay: "2026-02-30" }), "daily", "2026-09-06"],
    ["startDay 晚于 endDay", entryRecord({ startDay: "2026-09-07" }), "daily", "2026-09-06"],
    ["route 为 null", entryRecord({ route: null }), "daily", "2026-09-06"],
    ["route 为数组", entryRecord({ route: [] }), "daily", "2026-09-06"],
    ["route 缺 model", entryRecord({ route: { provider: "p" } }), "daily", "2026-09-06"],
    [
      "route 多键",
      entryRecord({ route: { provider: "p", model: "m", extra: 1 } }),
      "daily",
      "2026-09-06",
    ],
    [
      "route provider 非字符串",
      entryRecord({ route: { provider: 1, model: "m" } }),
      "daily",
      "2026-09-06",
    ],
    [
      "route model 非字符串",
      entryRecord({ route: { provider: "p", model: 1 } }),
      "daily",
      "2026-09-06",
    ],
    [
      "route reasoningEffort 非字符串",
      entryRecord({ route: { provider: "p", model: "m", reasoningEffort: 1 } }),
      "daily",
      "2026-09-06",
    ],
  ])("parseEntryIdentity：%s 返回 null", (_label, value, period, key) => {
    expect(parseEntryIdentity(value, period, key)).toBeNull();
  });

  it.each([
    ["单数字月", { startDay: "2026-9-6", endDay: "2026-09-06" }],
    ["五位年", { startDay: "12026-09-06", endDay: "12026-09-06" }],
    ["尾随段", { startDay: "2026-09-06-07", endDay: "2026-09-06-07" }],
    ["2 月 30 日", { startDay: "2026-02-30", endDay: "2026-02-30" }],
    ["13 月", { startDay: "2026-13-01", endDay: "2026-13-01" }],
    ["0 月", { startDay: "2026-00-10", endDay: "2026-00-10" }],
    ["1 月 32 日", { startDay: "2026-01-32", endDay: "2026-01-32" }],
    ["非闰年 2 月 29 日", { startDay: "2025-02-29", endDay: "2025-02-29" }],
    ["startDay 非字符串", { startDay: 20260906, endDay: "2026-09-06" }],
  ])("窗口校验：%s 判非法", (_label, window) => {
    expect(parseEntry("daily", "2026-09-06", entryRecord({ ...window }))).toBeNull();
  });

  it("窗口校验：闰年 2 月 29 日合法", () => {
    const entryValue = entry({
      key: "2024-02-29",
      startDay: "2024-02-29",
      endDay: "2024-02-29",
    });
    expect(parseEntry("daily", "2024-02-29", entryValue)).not.toBeNull();
  });

  it.each([
    ["daily key 非日期", { key: "2026-09" }],
    ["daily key 与 startDay 不一致", { key: "2026-09-05" }],
  ])("窗口校验：%s 判非法", (_label, over) => {
    expect(parseEntry("daily", String(over.key), entryRecord(over))).toBeNull();
  });

  it("窗口校验：monthly 合法 key 与窗口月份一致", () => {
    const monthly = entryRecord({
      period: "monthly",
      key: "2026-09",
      startDay: "2026-09-01",
      endDay: "2026-09-30",
    });
    expect(parseEntry("monthly", "2026-09", monthly)).not.toBeNull();
  });

  it.each([
    ["monthly key 月份 0", { key: "2026-00" }],
    ["monthly key 月份 13", { key: "2026-13" }],
    ["monthly key 单数字月", { key: "2026-9" }],
    ["monthly key 尾随字符", { key: "2026-09x" }],
    ["monthly key 非法前缀", { key: "x2026-09" }],
  ])("窗口校验：%s 判非法", (_label, over) => {
    const monthly = entryRecord({
      period: "monthly",
      startDay: "2026-09-01",
      endDay: "2026-09-30",
      ...over,
    });
    expect(parseEntry("monthly", String(over.key), monthly)).toBeNull();
  });

  it("窗口校验：monthly startDay 月份与 key 不一致判非法", () => {
    const monthly = entryRecord({
      period: "monthly",
      key: "2026-09",
      startDay: "2026-08-31",
      endDay: "2026-09-30",
    });
    expect(parseEntry("monthly", "2026-09", monthly)).toBeNull();
  });

  it("narrowEntryFields：合法字段原样收窄，terminal 带 reason", () => {
    expect(narrowEntryFields(entryRecord())).toStrictEqual({
      attempts: 1,
      terminal: false,
      nextRetryAt: 1757180000000,
      cycleId: "c1",
      phase: "waiting",
      reason: null,
    });
    expect(
      narrowEntryFields(
        entryRecord({
          terminal: true,
          nextRetryAt: null,
          phase: "terminal",
          reason: { code: "permanent", kind: "permanent" },
        }),
      ),
    ).toStrictEqual({
      attempts: 1,
      terminal: true,
      nextRetryAt: null,
      cycleId: "c1",
      phase: "terminal",
      reason: { code: "permanent", kind: "permanent" },
    });
  });

  it.each(["initial", "waiting", "in-flight", "terminal"] as const)(
    "narrowEntryFields：相位 %s 可收窄",
    (phase) => {
      expect(narrowEntryFields(entryRecord({ phase }))?.phase).toBe(phase);
    },
  );

  it.each([
    ["attempts=-1", { attempts: -1 }],
    ["attempts=1.5", { attempts: 1.5 }],
    ["attempts 超上限", { attempts: RETRY_MAX_ATTEMPTS + 1 }],
    ["attempts 非数字", { attempts: "1" }],
    ["terminal 非布尔", { terminal: "true" }],
    ["cycleId 非字符串", { cycleId: 1 }],
    ["cycleId 空串", { cycleId: "" }],
    ["cycleId 非法首字符", { cycleId: "-abc" }],
    ["cycleId 非法斜杠", { cycleId: "abc/def" }],
    ["cycleId 非法尾随", { cycleId: "abc!" }],
    ["cycleId 超长", { cycleId: "a".repeat(129) }],
    ["phase 非字符串", { phase: 1 }],
    ["phase 未知值", { phase: "paused" }],
    ["nextRetryAt=-1", { nextRetryAt: -1 }],
    ["nextRetryAt=1.5", { nextRetryAt: 1.5 }],
    ["nextRetryAt 非数字", { nextRetryAt: "1" }],
    ["nextRetryAt 超安全整数", { nextRetryAt: Number.MAX_SAFE_INTEGER + 1 }],
    ["reason 非法对象", { reason: { code: "BAD", kind: "transient" } }],
    ["reason 缺 kind", { reason: { code: "transient" } }],
    ["reason 未知 kind", { reason: { code: "transient", kind: "bogus" } }],
    ["reason 非对象", { reason: "transient" }],
  ])("narrowEntryFields：%s 返回 null", (_label, over) => {
    expect(narrowEntryFields(entryRecord(over))).toBeNull();
  });

  it("narrowEntryFields：attempts 边界 0 与上限 5 通过，cycleId 128 字符通过", () => {
    expect(narrowEntryFields(entryRecord({ attempts: 0 }))?.attempts).toBe(0);
    expect(narrowEntryFields(entryRecord({ attempts: RETRY_MAX_ATTEMPTS }))?.attempts).toBe(
      RETRY_MAX_ATTEMPTS,
    );
    const maxCycleId = "a".repeat(128);
    expect(narrowEntryFields(entryRecord({ cycleId: maxCycleId }))?.cycleId).toBe(maxCycleId);
    expect(narrowEntryFields(entryRecord({ nextRetryAt: null }))?.nextRetryAt).toBeNull();
  });

  it("parseEntryPayload：历史条目缺 payload 两键视为零观测空载荷", () => {
    expect(parseEntryPayload({})).toStrictEqual({ attemptObservations: [], usage: usageTotals() });
  });

  it("parseEntryPayload：6 条观测为上限收下，7 条整载拒", () => {
    const six = {
      attemptObservations: sequentialObservations(6),
      usage: usageForObservations(6),
    };
    expect(parseEntryPayload(six)).toStrictEqual({
      attemptObservations: sequentialObservations(6),
      usage: usageForObservations(6),
    });
    expect(
      parseEntryPayload({
        attemptObservations: sequentialObservations(7),
        usage: usageForObservations(7),
      }),
    ).toBeNull();
  });

  it.each([
    ["attemptObservations 非数组", { attemptObservations: {}, usage: usageTotals() }],
    ["attemptObservations 缺 usage", { attemptObservations: sequentialObservations(1) }],
    ["观测跳号", { attemptObservations: [obs({ attempt: 2 })], usage: usageForObservations(1) }],
    ["观测非法", { attemptObservations: [obs({ code: null })], usage: usageForObservations(1) }],
    ["usage 非对象", { attemptObservations: sequentialObservations(1), usage: "x" }],
    [
      "usage 缺 durationMs",
      {
        attemptObservations: sequentialObservations(1),
        usage: { ...usageForObservations(1), durationMs: undefined },
      },
    ],
    [
      "usage 多键",
      {
        attemptObservations: sequentialObservations(1),
        usage: { ...usageForObservations(1), extra: 1 },
      },
    ],
    [
      "usage 与观测不一致",
      { attemptObservations: sequentialObservations(1), usage: usageForObservations(2) },
    ],
  ])("parseEntryPayload：%s 返回 null", (_label, value) => {
    expect(parseEntryPayload(value)).toBeNull();
  });
});

describe("retry-ledger-schema 状态机与条目解析纯面", () => {
  it("isWellFormedTerminalState：三个条件缺一不可", () => {
    const reason = { code: "permanent", kind: "permanent" as const };
    expect(isWellFormedTerminalState({ terminal: true, nextRetryAt: null }, reason)).toBe(true);
    expect(isWellFormedTerminalState({ terminal: false, nextRetryAt: null }, reason)).toBe(false);
    expect(isWellFormedTerminalState({ terminal: true, nextRetryAt: null }, null)).toBe(false);
    expect(isWellFormedTerminalState({ terminal: true, nextRetryAt: 0 }, reason)).toBe(false);
  });

  it("isWellFormedLiveState：相位不变量逐条约束", () => {
    expect(isWellFormedLiveState({ terminal: false, nextRetryAt: 1 }, null, "waiting", 1)).toBe(
      true,
    );
    expect(isWellFormedLiveState({ terminal: false, nextRetryAt: 1 }, null, "initial", 0)).toBe(
      true,
    );
    expect(isWellFormedLiveState({ terminal: false, nextRetryAt: 1 }, null, "initial", 1)).toBe(
      false,
    );
    expect(
      isWellFormedLiveState({ terminal: false, nextRetryAt: null }, null, "in-flight", 0),
    ).toBe(true);
    expect(isWellFormedLiveState({ terminal: false, nextRetryAt: 1 }, null, "in-flight", 0)).toBe(
      false,
    );
    expect(isWellFormedLiveState({ terminal: true, nextRetryAt: 1 }, null, "waiting", 1)).toBe(
      false,
    );
    expect(
      isWellFormedLiveState(
        { terminal: false, nextRetryAt: 1 },
        { code: "permanent", kind: "permanent" },
        "waiting",
        1,
      ),
    ).toBe(false);
    expect(isWellFormedLiveState({ terminal: false, nextRetryAt: null }, null, "waiting", 1)).toBe(
      false,
    );
    expect(isWellFormedLiveState({ terminal: false, nextRetryAt: "1" }, null, "waiting", 1)).toBe(
      false,
    );
    expect(isWellFormedLiveState({ terminal: false, nextRetryAt: null }, null, "initial", 0)).toBe(
      false,
    );
  });

  it("parseEntryState：phase=terminal 走终态分支，非终态相位走 live 分支", () => {
    expect(parseEntryState({ terminal: false, nextRetryAt: null }, null, "terminal", 1)).toBe(
      false,
    );
    expect(parseEntryState({ terminal: true, nextRetryAt: null }, null, "waiting", 1)).toBe(false);
  });

  it("isEntryCoherent：观测条数须与相位和自动重试计数对应", () => {
    const waitingState = { terminal: false, nextRetryAt: 1, reason: null };
    const fields = (
      phase: RetryEntry["phase"],
      attempts: number,
      over: Record<string, unknown> = {},
    ) => {
      const out = narrowEntryFields(entryRecord({ phase, attempts, ...over }));
      if (out === null) throw new Error("expected fields");
      return out;
    };
    expect(isEntryCoherent(waitingState, fields("waiting", 1), 1)).toBe(true);
    expect(isEntryCoherent(waitingState, fields("waiting", 1), 2)).toBe(false);
    expect(isEntryCoherent(waitingState, fields("waiting", 3), 1)).toBe(false);
    expect(isEntryCoherent(waitingState, fields("waiting", 5), 0)).toBe(true);
    expect(
      isEntryCoherent({ terminal: false, nextRetryAt: 1, reason: null }, fields("initial", 0), 1),
    ).toBe(false);
    expect(
      isEntryCoherent(
        { terminal: false, nextRetryAt: null, reason: null },
        fields("in-flight", 0),
        0,
      ),
    ).toBe(true);
    expect(
      isEntryCoherent(
        { terminal: false, nextRetryAt: null, reason: null },
        fields("in-flight", 0),
        1,
      ),
    ).toBe(true);
    expect(
      isEntryCoherent(
        { terminal: false, nextRetryAt: null, reason: null },
        fields("in-flight", 0),
        2,
      ),
    ).toBe(false);
    expect(
      isEntryCoherent(
        { terminal: false, nextRetryAt: null, reason: null },
        fields("in-flight", 1),
        1,
      ),
    ).toBe(true);
    expect(
      isEntryCoherent(
        { terminal: false, nextRetryAt: null, reason: null },
        fields("in-flight", 1),
        2,
      ),
    ).toBe(true);
    expect(
      isEntryCoherent(
        { terminal: false, nextRetryAt: null, reason: null },
        fields("in-flight", 1),
        3,
      ),
    ).toBe(false);
    const terminalState = { terminal: true, nextRetryAt: null };
    const terminalReason = { code: "permanent", kind: "permanent" };
    expect(
      isEntryCoherent(terminalState, fields("terminal", 1, { reason: terminalReason }), 2),
    ).toBe(true);
    expect(
      isEntryCoherent(terminalState, fields("terminal", 1, { reason: terminalReason }), 1),
    ).toBe(false);
    expect(
      isEntryCoherent(terminalState, fields("terminal", 2, { reason: terminalReason }), 2),
    ).toBe(false);
    expect(
      isEntryCoherent(
        { terminal: false, nextRetryAt: null, reason: null },
        fields("waiting", 1),
        1,
      ),
    ).toBe(false);
  });

  it("parseEntry：合法条目（含观测与 usage）完整解出", () => {
    expect(parseEntry("daily", "2026-09-06", entry())).toStrictEqual(entry());
  });

  it("parseEntry：历史条目缺 payload 两键按零观测空载荷解出", () => {
    const parsed = parseEntry(
      "daily",
      "2026-09-06",
      legacyEntryRecord({ attempts: 0, phase: "initial", nextRetryAt: 1757180000000 }),
    );
    expect(parsed).toStrictEqual({
      ...entry(),
      attempts: 0,
      phase: "initial",
      attemptObservations: [],
      usage: usageTotals(),
    });
  });

  it.each([
    ["非对象 null", null],
    ["数组", []],
    ["字符串", "entry"],
    ["多键", entryRecord({ extra: 1 })],
    [
      "少键",
      (() => {
        const r = entryRecord();
        delete r.cycleId;
        return r;
      })(),
    ],
    ["路由非法", entryRecord({ route: { provider: "p" } })],
    ["观测序列非法", entryRecord({ attemptObservations: [obs({ attempt: 2 })] })],
    ["观测 usage 不一致", entryRecord({ usage: usageForObservations(2) })],
    ["相位 initial 带观测", observationEntry(1, "initial", 0)],
    ["waiting 观测数与 attempts 不一致", observationEntry(2, "waiting", 1)],
    ["terminal 缺 reason", observationEntry(2, "terminal", 1, { reason: null })],
    ["in-flight 非法排期", observationEntry(1, "in-flight", 0, { nextRetryAt: 1 })],
  ])("parseEntry：%s 返回 null", (_label, value) => {
    expect(parseEntry("daily", "2026-09-06", value)).toBeNull();
  });

  it("buildRetryEntry：装配字段与入参一致", () => {
    const fields = narrowEntryFields(entryRecord());
    const identity = parseEntryIdentity(entryRecord(), "daily", "2026-09-06");
    const payload = parseEntryPayload(entryRecord());
    if (fields === null || identity === null || payload === null)
      throw new Error("expected valid parts");
    expect(buildRetryEntry("daily", "2026-09-06", identity, fields, payload)).toStrictEqual(
      entry(),
    );
  });

  it("parseRetryPeriodBucket：合法桶解析为 map，路径分隔符与空键即拒", () => {
    expect(parseRetryPeriodBucket("daily", { "2026-09-06": entry() })).toStrictEqual({
      "2026-09-06": entry(),
    });
    expect(() => parseRetryPeriodBucket("daily", null)).toThrow("invalid retry ledger period");
    expect(() => parseRetryPeriodBucket("daily", [])).toThrow("invalid retry ledger period");
    expect(() => parseRetryPeriodBucket("daily", "x")).toThrow("invalid retry ledger period");
    expect(() => parseRetryPeriodBucket("daily", { "": entry() })).toThrow(
      "invalid retry ledger key",
    );
    expect(() => parseRetryPeriodBucket("daily", { "a/b": entry() })).toThrow(
      "invalid retry ledger key",
    );
    expect(() => parseRetryPeriodBucket("daily", { "a\\b": entry() })).toThrow(
      "invalid retry ledger key",
    );
    expect(() =>
      parseRetryPeriodBucket("daily", { "2026-09-06": entryRecord({ attempts: -1 }) }),
    ).toThrow("invalid retry ledger entry");
  });

  it("parseRetryRecords / assertKnownPeriodsOnly：合法周期收下，未知周期拒绝", () => {
    const weekly = entryRecord({
      period: "weekly",
      key: "2026-09-06",
      startDay: "2026-09-06",
      endDay: "2026-09-12",
    });
    const monthly = entryRecord({
      period: "monthly",
      key: "2026-09",
      startDay: "2026-09-01",
      endDay: "2026-09-30",
    });
    const records = parseRetryRecords({
      daily: { "2026-09-06": entry() },
      weekly: { "2026-09-06": weekly },
      monthly: { "2026-09": monthly },
    });
    expect(Object.keys(records)).toEqual(["daily", "weekly", "monthly"]);
    expect(records.daily?.["2026-09-06"]).toStrictEqual(entry());
    expect(records.weekly?.["2026-09-06"]).toStrictEqual(weekly);
    expect(records.monthly?.["2026-09"]).toStrictEqual(monthly);
    expect(parseRetryRecords({})).toStrictEqual({});
    expect(() => parseRetryRecords({ yearly: {} })).toThrow("unknown retry ledger period");
    expect(() => assertKnownPeriodsOnly({ daily: {}, weekly: {}, monthly: {} })).not.toThrow();
    expect(() => assertKnownPeriodsOnly({ daily: {}, yearly: {} })).toThrow(
      "unknown retry ledger period",
    );
  });

  it("hasExpectedDocumentKeys：有无 terminalKeys 两种精确键集", () => {
    expect(hasExpectedDocumentKeys({ schema: 1, records: {} })).toBe(true);
    expect(hasExpectedDocumentKeys({ schema: 1, records: {}, terminalKeys: {} })).toBe(true);
    expect(hasExpectedDocumentKeys({ schema: 1, records: {}, extra: 1 })).toBe(false);
    expect(hasExpectedDocumentKeys({ schema: 1, records: {}, terminalKeys: {}, extra: 1 })).toBe(
      false,
    );
    expect(hasExpectedDocumentKeys({ schema: 1 })).toBe(false);
    expect(hasExpectedDocumentKeys({ schema: 1, terminalKeys: {} })).toBe(false);
    expect(hasExpectedDocumentKeys({ schema: 1, extra: {} })).toBe(false);
    expect(hasExpectedDocumentKeys({ schema: 1, terminalKeys: {}, record: {} })).toBe(false);
  });

  it("parseDocument：合法文档按 terminalKeys 有无返回精确形态", () => {
    const plain = parseDocument({ schema: RETRY_LEDGER_SCHEMA, records: {} });
    expect(plain).toStrictEqual({ schema: RETRY_LEDGER_SCHEMA, records: {} });
    expect(Object.hasOwn(plain, "terminalKeys")).toBe(false);

    const withTerminal = parseDocument({
      schema: RETRY_LEDGER_SCHEMA,
      records: { daily: { "2026-09-06": entry() } },
      terminalKeys: {
        daily: { "2026-09-05": "auth-failed", "2026-09-04": "transient" },
        weekly: { "2026-09-01": "permanent" },
      },
    });
    expect(withTerminal).toStrictEqual({
      schema: RETRY_LEDGER_SCHEMA,
      records: { daily: { "2026-09-06": entry() } },
      terminalKeys: {
        daily: { "2026-09-05": "auth-failed", "2026-09-04": "transient" },
        weekly: { "2026-09-01": "permanent" },
      },
    });
  });

  it.each([
    ["文档非对象 null", null, "invalid retry ledger document"],
    ["文档为数组", [], "invalid retry ledger document"],
    ["文档为字符串", "doc", "invalid retry ledger document"],
    ["schema 版本不符", { schema: 2, records: {} }, "invalid retry ledger schema"],
    ["schema 非数字", { schema: "1", records: {} }, "invalid retry ledger schema"],
    ["records 非对象", { schema: RETRY_LEDGER_SCHEMA, records: [] }, "invalid retry ledger schema"],
    [
      "records 为 null",
      { schema: RETRY_LEDGER_SCHEMA, records: null },
      "invalid retry ledger schema",
    ],
    [
      "未知 period 无已知桶",
      { schema: RETRY_LEDGER_SCHEMA, records: { yearly: {} } },
      "unknown retry ledger period",
    ],
    [
      "terminalKeys 非对象",
      { schema: RETRY_LEDGER_SCHEMA, records: {}, terminalKeys: [] },
      "invalid retry ledger terminal keys",
    ],
    [
      "terminalKeys period 未知",
      { schema: RETRY_LEDGER_SCHEMA, records: {}, terminalKeys: { yearly: {} } },
      "invalid retry ledger terminal key period",
    ],
    [
      "terminalKeys 桶非对象",
      { schema: RETRY_LEDGER_SCHEMA, records: {}, terminalKeys: { daily: [] } },
      "invalid retry ledger terminal key period",
    ],
    [
      "terminalKeys key 为空串",
      { schema: RETRY_LEDGER_SCHEMA, records: {}, terminalKeys: { daily: { "": "auth-failed" } } },
      "invalid retry ledger terminal key",
    ],
    [
      "terminalKeys code 非法",
      {
        schema: RETRY_LEDGER_SCHEMA,
        records: {},
        terminalKeys: { daily: { "2026-09-06": "BAD" } },
      },
      "invalid retry ledger terminal key",
    ],
    [
      "terminalKeys code 空串",
      { schema: RETRY_LEDGER_SCHEMA, records: {}, terminalKeys: { daily: { "2026-09-06": "" } } },
      "invalid retry ledger terminal key",
    ],
    [
      "terminalKeys code 非字符串",
      { schema: RETRY_LEDGER_SCHEMA, records: {}, terminalKeys: { daily: { "2026-09-06": 1 } } },
      "invalid retry ledger terminal key",
    ],
  ])("parseDocument：%s 抛出对应判词", (_label, value, message) => {
    expect(() => parseDocument(value)).toThrow(message);
  });

  it("parseDocument：terminalKeys 先于 records 校验（错误优先级固定）", () => {
    expect(() =>
      parseDocument({
        schema: RETRY_LEDGER_SCHEMA,
        records: { daily: { bad: entry() } },
        terminalKeys: { yearly: {} },
      }),
    ).toThrow("invalid retry ledger terminal key period");
  });
});

describe("retry-ledger-schema usage 等价纯面", () => {
  const baseTokens = tokenSet({
    inputTokens: 1,
    outputTokens: 2,
    reasoningTokens: 3,
    totalTokens: 6,
    cacheReadTokens: 4,
    cacheWriteTokens: 5,
  });

  it("sameTokens：逐字段全等为真", () => {
    expect(sameTokens(baseTokens, tokenSet({ ...baseTokens }))).toBe(true);
    expect(sameTokens(tokenSet(), tokenSet())).toBe(true);
  });

  it.each([
    ["inputTokens", { inputTokens: 99 }],
    ["outputTokens", { outputTokens: 99 }],
    ["reasoningTokens", { reasoningTokens: 99 }],
    ["totalTokens", { totalTokens: 99 }],
    ["cacheReadTokens", { cacheReadTokens: 99 }],
    ["cacheWriteTokens", { cacheWriteTokens: 99 }],
  ])("sameTokens：仅 %s 不同即不等价", (_label, over) => {
    expect(sameTokens(baseTokens, tokenSet({ ...baseTokens, ...over }))).toBe(false);
  });

  it("sameTokens：null 与 0 不等价", () => {
    expect(sameTokens(tokenSet(), tokenSet({ inputTokens: 0 }))).toBe(false);
  });

  it("sameUsage：tokens 与 durationMs 两者全等才等价", () => {
    const left = usageTotals({ ...baseTokens, durationMs: 250 });
    const right = usageTotals({ ...baseTokens, durationMs: 250 });
    expect(sameUsage(left, right)).toBe(true);
    expect(sameUsage(left, usageTotals({ ...baseTokens, durationMs: 251 }))).toBe(false);
    expect(sameUsage(left, usageTotals({ ...baseTokens, inputTokens: 9, durationMs: 250 }))).toBe(
      false,
    );
  });
});

describe("scheduler 等价判定与到期合并补充纯面", () => {
  const baseClaim: RetryClaim = { cycleId: "c1", entry: entry() };

  it.each([
    ["period", entry({ period: "weekly" })],
    ["key", entry({ key: "2026-09-05" })],
    ["startDay", entry({ startDay: "2026-09-05" })],
    ["endDay", entry({ endDay: "2026-09-07" })],
  ])("sameClaimWindow：仅 %s 不同即不等价", (_label, right) => {
    expect(sameClaimWindow(baseClaim, right)).toBe(false);
  });

  it("sameClaimWindow：窗口四字段全同才等价", () => {
    expect(sameClaimWindow(baseClaim, entry())).toBe(true);
  });

  it.each([
    ["phase", entry({ phase: "in-flight" })],
    ["attempts", entry({ attempts: 2 })],
    ["terminal", entry({ terminal: true })],
    ["nextRetryAt", entry({ nextRetryAt: 1757180000001 })],
  ])("sameClaimCycle：仅 %s 不同即不等价", (_label, right) => {
    expect(sameClaimCycle(baseClaim, right)).toBe(false);
  });

  it("sameClaimCycle：周期四字段全同才等价", () => {
    expect(sameClaimCycle(baseClaim, entry())).toBe(true);
  });

  it("mergeDueReports：多候选保持插入序且已到期同键不改变候选先后", () => {
    const dueA: DueReport = {
      period: "daily",
      key: "2026-09-06",
      startDay: "2026-09-06",
      endDay: "2026-09-06",
    };
    const dueB: DueReport = {
      period: "weekly",
      key: "2026-08-31",
      startDay: "2026-08-31",
      endDay: "2026-09-06",
    };
    const ledgerA = entry({ key: dueA.key, startDay: dueA.startDay, endDay: dueA.endDay });
    expect(mergeDueReports([dueA, dueB], [ledgerA], [ledgerA])).toEqual([dueA, dueB]);
  });
});

describe("retry-policy 纯状态机补充", () => {
  const seed: RetrySeed = {
    period: "daily",
    key: "2026-09-06",
    startDay: "2026-09-06",
    endDay: "2026-09-06",
    route: { provider: "deepseek-official", model: "deepseek-chat" },
  };

  function inFlightClaim(over: Partial<RetryEntry> = {}): RetryClaim {
    return {
      cycleId: "c1",
      entry: {
        ...createInitialEntry(seed, 1_000, "c1"),
        phase: "in-flight",
        nextRetryAt: null,
        ...over,
      },
    };
  }

  function obsWith(over: Record<string, unknown>): RetryAttemptObservation {
    return Object.assign(obs(), over);
  }

  function failureWith(over: Record<string, unknown>): RetryFailure {
    return Object.assign({ code: "transient", kind: "transient" } as RetryFailure, over);
  }

  it("createInitialEntry：字段完整且 route 快照保留/省略 reasoningEffort", () => {
    const initial = createInitialEntry(seed, 1_000, "c1");
    expect(initial).toStrictEqual({
      period: "daily",
      key: "2026-09-06",
      startDay: "2026-09-06",
      endDay: "2026-09-06",
      route: { provider: "deepseek-official", model: "deepseek-chat" },
      attempts: 0,
      maxAttempts: 5,
      nextRetryAt: 1_000,
      terminal: false,
      reason: null,
      cycleId: "c1",
      phase: "initial",
      attemptObservations: [],
      usage: emptyRetryUsage(),
    });
    expect(Object.hasOwn(initial.route, "reasoningEffort")).toBe(false);
    const withEffort = createInitialEntry(
      { ...seed, route: { provider: "p", model: "m", reasoningEffort: "high" } },
      1_000,
      "c2",
    );
    expect(withEffort.route).toStrictEqual({
      provider: "p",
      model: "m",
      reasoningEffort: "high",
    });
  });

  it("requireCycleId：createInitialEntry / beginForce 拒绝空 cycleId", () => {
    expect(() => createInitialEntry(seed, 1_000, "")).toThrow("retry cycleId must not be empty");
    expect(() => beginForce(seed, 1_000, "")).toThrow("retry cycleId must not be empty");
  });

  it("beginAttempt：仅非终态、非 in-flight 且周期/时间窗门通过才发 claim", () => {
    const initial = createInitialEntry(seed, 1_000, "c1");
    const claim = beginAttempt(initial, 1_000);
    expect(claim).toStrictEqual({
      cycleId: "c1",
      entry: { ...initial, phase: "in-flight", nextRetryAt: null },
    });
    expect(beginAttempt(initial, 1_000, "other")).toBeNull();
    expect(beginAttempt({ ...initial, terminal: true }, 1_000)).toBeNull();
    expect(beginAttempt({ ...initial, phase: "in-flight" }, 1_000)).toBeNull();
    const waiting = { ...initial, phase: "waiting" as const, nextRetryAt: 5_000 };
    expect(beginAttempt(waiting, 4_999)).toBeNull();
    expect(beginAttempt(waiting, 5_000)?.entry.phase).toBe("in-flight");
    expect(beginAttempt({ ...waiting, nextRetryAt: null }, 4_999)?.entry.phase).toBe("in-flight");
    // initial 相位即使 nextRetryAt 在未来也不受 waiting 时间窗约束
    expect(beginAttempt({ ...initial, nextRetryAt: 9_999 }, 1_000)?.entry.phase).toBe("in-flight");
  });

  it("beginForce：显式强制 cycle 从 waiting 开始，attempts=0、nextRetryAt=now", () => {
    const forced = beginForce(seed, 5_000, "cycle-force");
    expect(forced).toStrictEqual({
      ...createInitialEntry(seed, 5_000, "cycle-force"),
      phase: "waiting",
    });
  });

  it("recover：initial/in-flight 回落 waiting，waiting/terminal 原样返回", () => {
    const initial = createInitialEntry(seed, 1_000, "c1");
    const recovered = recover(initial, 2_000);
    expect(recovered).toStrictEqual({
      ...initial,
      nextRetryAt: 2_000,
      terminal: false,
      reason: null,
      phase: "waiting",
    });
    expect(initial.phase).toBe("initial");
    const inFlight = { ...initial, phase: "in-flight" as const, nextRetryAt: null };
    expect(recover(inFlight, 2_000).phase).toBe("waiting");
    const waiting = { ...initial, phase: "waiting" as const };
    expect(recover(waiting, 2_000)).toBe(waiting);
    const terminal = {
      ...initial,
      phase: "terminal" as const,
      terminal: true,
      nextRetryAt: null,
      reason: { code: "permanent", kind: "permanent" as const },
    };
    expect(recover(terminal, 2_000)).toBe(terminal);
  });

  it.each([
    ["失败码非法大写", { code: "BAD" }, "retry failure code must be a stable identifier"],
    ["失败码尾随非法字符", { code: "abc!" }, "retry failure code must be a stable identifier"],
    ["失败码非法前缀", { code: "!abc" }, "retry failure code must be a stable identifier"],
    ["失败码为空串", { code: "" }, "retry failure code must be a stable identifier"],
    ["失败种类未知", { kind: "bogus" }, "retry failure kind is invalid"],
  ])("recordFailure：%s 抛错", (_label, over, message) => {
    expect(() => recordFailure(inFlightClaim(), failureWith(over), 5_000)).toThrow(message);
  });

  it("recordFailure：cycleId 不符或非 in-flight 返回 null", () => {
    const claim = inFlightClaim();
    expect(recordFailure({ cycleId: "c2", entry: claim.entry }, failureWith({}), 5_000)).toBeNull();
    expect(
      recordFailure(
        { cycleId: "c1", entry: { ...claim.entry, phase: "waiting" } },
        failureWith({}),
        5_000,
      ),
    ).toBeNull();
  });

  it.each([
    ["transient", true],
    ["empty-output", true],
    ["permanent", false],
    ["aborted", false],
    ["unknown", false],
    ["storage", false],
  ] as const)("recordFailure：%s 分类决定重试或终态", (kind, retryable) => {
    const claim = inFlightClaim();
    const result = recordFailure(claim, { code: "upstream-500", kind }, 5_000);
    if (retryable) {
      expect(result).toStrictEqual({
        ...claim.entry,
        attempts: 1,
        nextRetryAt: 5_000 + 60_000,
        terminal: false,
        reason: null,
        phase: "waiting",
      });
    } else {
      expect(result).toStrictEqual({
        ...claim.entry,
        nextRetryAt: null,
        terminal: true,
        reason: { code: "upstream-500", kind },
        phase: "terminal",
      });
    }
  });

  it("recordFailure：跃迁退避按 attempts 档位取，达上限即终态", () => {
    const fourth = inFlightClaim({ attempts: 4 });
    expect(recordFailure(fourth, failureWith({}), 5_000)?.nextRetryAt).toBe(5_000 + 960_000);
    const maxed = inFlightClaim({ attempts: 5 });
    expect(recordFailure(maxed, failureWith({}), 5_000)).toStrictEqual({
      ...maxed.entry,
      nextRetryAt: null,
      terminal: true,
      reason: { code: "transient", kind: "transient" },
      phase: "terminal",
    });
  });

  it.each([
    ["有记录且 key 不大于已完成键", { daily: "2026-09-06" }, [], true],
    ["有记录且已完成键更晚", { daily: "2026-09-07" }, [], true],
    ["有记录但 key 更新、无命中索引", { daily: "2026-09-05" }, [], false],
    [
      "有记录但 key 更新、命中同周期索引",
      { daily: "2026-09-05" },
      [{ period: "daily" as const, key: "2026-09-06" }],
      true,
    ],
    [
      "命中异周期索引不算",
      { daily: "2026-09-05" },
      [{ period: "weekly" as const, key: "2026-09-06" }],
      false,
    ],
    ["无记录但命中索引", {}, [{ period: "daily" as const, key: "2026-09-06" }], true],
    ["无记录且无索引", {}, [], false],
  ])("shouldReconcileRetry：%s", (_label, lastRun, indexed, expected) => {
    expect(shouldReconcileRetry(entry(), lastRun, indexed)).toBe(expected);
  });

  it.each([
    ["attempt 为 0", { attempt: 0 }, "retry observation attempt must be a positive integer"],
    ["attempt 为负", { attempt: -1 }, "retry observation attempt must be a positive integer"],
    ["attempt 非整数", { attempt: 1.5 }, "retry observation attempt must be a positive integer"],
    ["result 非法", { result: "bogus" }, "retry observation result is invalid"],
    ["status 非法", { status: "bogus" }, "retry observation status is invalid"],
    ["code 为空串", { code: "" }, "retry observation code must be stable"],
    ["code 大写", { code: "BAD" }, "retry observation code must be stable"],
    ["code 尾随非法", { code: "abc!" }, "retry observation code must be stable"],
    ["code 非法前缀", { code: "!abc" }, "retry observation code must be stable"],
    [
      "success 带失败码",
      { result: "success", status: "success", code: "upstream-500" },
      "successful retry observation must not have a failure code",
    ],
    [
      "failure 无失败码",
      { result: "failure", status: "retry", code: null },
      "failed retry observation must have a failure code",
    ],
    [
      "result 与 status 不一致",
      { result: "failure", status: "success", code: "upstream-500" },
      "retry observation result and status are inconsistent",
    ],
    [
      "retry attempt 超上限",
      { attempt: RETRY_MAX_ATTEMPTS + 1 },
      "retry observation status and attempt are inconsistent",
    ],
    ["tokens 为 null", { tokens: null }, "retry observation tokens are invalid"],
    ["tokens 为数组", { tokens: [] }, "retry observation tokens are invalid"],
    ["tokens 为字符串", { tokens: "x" }, "retry observation tokens are invalid"],
    [
      "tokens 缺键",
      {
        tokens: (() => {
          const partial: Record<string, unknown> = { ...ZERO_TOKENS };
          delete partial.inputTokens;
          return partial;
        })(),
      },
      "retry observation tokens are invalid",
    ],
    [
      "tokens 多键",
      { tokens: { ...ZERO_TOKENS, extra: 1 } },
      "retry observation tokens are invalid",
    ],
    [
      "tokens 负值",
      { tokens: { ...ZERO_TOKENS, inputTokens: -1 } },
      "retry observation tokens are invalid",
    ],
    [
      "tokens NaN",
      { tokens: { ...ZERO_TOKENS, outputTokens: Number.NaN } },
      "retry observation tokens are invalid",
    ],
    [
      "tokens Infinity",
      { tokens: { ...ZERO_TOKENS, totalTokens: Number.POSITIVE_INFINITY } },
      "retry observation tokens are invalid",
    ],
    [
      "tokens 非数字",
      { tokens: { ...ZERO_TOKENS, inputTokens: "1" } },
      "retry observation tokens are invalid",
    ],
    ["durationMs 负值", { durationMs: -1 }, "retry observation duration is invalid"],
    ["durationMs NaN", { durationMs: Number.NaN }, "retry observation duration is invalid"],
    [
      "durationMs Infinity",
      { durationMs: Number.POSITIVE_INFINITY },
      "retry observation duration is invalid",
    ],
    ["durationMs 非数字", { durationMs: "120" }, "retry observation duration is invalid"],
  ])("addRetryObservation：观测非法（%s）按判词拒绝", (_label, over, message) => {
    const claim = inFlightClaim({ attempts: 0, attemptObservations: [] });
    expect(() => addRetryObservation(claim, obsWith(over))).toThrow(message);
  });

  it("addRetryObservation：合法观测追加并重算 usage 合计", () => {
    const claim = inFlightClaim({
      attempts: 0,
      attemptObservations: [],
      usage: emptyRetryUsage(),
    });
    const observation = obs({
      attempt: 1,
      tokens: { ...ZERO_TOKENS, inputTokens: 10, totalTokens: 10 },
    });
    const next = addRetryObservation(claim, observation);
    expect(next.cycleId).toBe("c1");
    expect(next.entry.attemptObservations).toStrictEqual([observation]);
    expect(next.entry.usage).toStrictEqual({
      ...ZERO_TOKENS,
      inputTokens: 10,
      totalTokens: 10,
      durationMs: 120,
    });
    expect(claim.entry.attemptObservations).toEqual([]);
  });

  it("addRetryObservation：cycleId 不符或非 in-flight 拒绝", () => {
    const claim = inFlightClaim();
    const observation = obs();
    expect(() => addRetryObservation({ cycleId: "c2", entry: claim.entry }, observation)).toThrow(
      "retry observation claim is not in-flight",
    );
    expect(() =>
      addRetryObservation(
        { cycleId: "c1", entry: { ...claim.entry, phase: "waiting" } },
        observation,
      ),
    ).toThrow("retry observation claim is not in-flight");
  });

  it("observationSlot：仅允许末次 success 改判 failure，其余覆盖一律拒绝", () => {
    const success = obs({ attempt: 1, result: "success", code: null, status: "success" });
    const failure = obs({ attempt: 1, result: "failure", code: "upstream-500", status: "retry" });
    const successClaim = inFlightClaim({ attempts: 1, attemptObservations: [success] });
    expect(observationSlot(successClaim, failure)).toBe(0);
    expect(() => observationSlot(successClaim, success)).toThrow(
      "retry observation replacement must change a success attempt to failure",
    );
    const failedClaim = inFlightClaim({ attempts: 1, attemptObservations: [failure] });
    expect(() => observationSlot(failedClaim, failure)).toThrow(
      "retry observation replacement must change a success attempt to failure",
    );
    const twoAttempts = inFlightClaim({
      attempts: 2,
      attemptObservations: [success, { ...failure, attempt: 2 }],
    });
    expect(() => observationSlot(twoAttempts, { ...failure, attempt: 1 })).toThrow(
      "retry observation replacement is not the latest attempt",
    );
  });
});
