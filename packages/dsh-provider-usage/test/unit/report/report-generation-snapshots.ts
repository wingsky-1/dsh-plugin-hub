/**
 * dsh-provider-usage report generation suites by natural responsibility.
 *
 * Assertion bodies, suite titles, tables, hooks, and fixtures are moved from the
 * single report runner. The runner imports these modules in original suite order.
 */
import { beforeEach, describe, expect, it } from "vitest";
import {
  TREND_ROW_VERSION,
  buildStatsSnapshot,
  type StatsSnapshot,
  type TrendCell,
  type TrendDirRow,
  type TrendHourRow,
} from "./report-generation-support.ts";

/** 新用例的逐条行夹具：每次调用新建对象，避免共享可变行。 */
const rowCell = (overrides: Partial<TrendCell> = {}): TrendCell => ({
  input: null,
  output: null,
  cacheRead: null,
  cacheWrite: null,
  calls: 0,
  turns: 0,
  toolCalls: 0,
  ...overrides,
});

const rowHour = (
  day: string,
  hour: number,
  overrides: Partial<TrendHourRow> = {},
): TrendHourRow => ({
  v: TREND_ROW_VERSION,
  kind: "hour",
  day,
  hour,
  input: null,
  output: null,
  cacheRead: null,
  cacheWrite: null,
  calls: 0,
  turns: 0,
  toolCalls: 0,
  ...overrides,
});

const rowDir = (day: string, dir: string, overrides: Partial<TrendDirRow> = {}): TrendDirRow => ({
  v: TREND_ROW_VERSION,
  kind: "dir",
  day,
  dir,
  input: null,
  output: null,
  cacheRead: null,
  cacheWrite: null,
  calls: 0,
  turns: 0,
  toolCalls: 0,
  ...overrides,
});

describe("buildStatsSnapshot：窗口过滤 / totals 聚合 / byProvider 降序 / 环比基准", () => {
  let s: StatsSnapshot;
  beforeEach(() => {
    const cell = (calls: number, input: number | null): TrendCell => ({
      input,
      output: null,
      cacheRead: null,
      cacheWrite: null,
      calls,
      turns: calls,
      toolCalls: 0,
    });
    const buckets = [
      { day: "2026-09-02", providers: [{ provider: "p1", model: "m1", cell: cell(2, 100) }] },
      {
        day: "2026-09-03",
        providers: [
          { provider: "p1", model: "m1", cell: cell(1, 50) },
          { provider: "p2", model: null, cell: cell(3, 30) },
        ],
      },
      { day: "2026-09-10", providers: [{ provider: "p1", model: "m1", cell: cell(9, 999) }] }, // 窗口外
    ];
    s = buildStatsSnapshot({
      period: "daily",
      startDay: "2026-09-02",
      endDay: "2026-09-03",
      buckets,
      prevTotal: 120,
    });
  });

  it("窗口内 calls 聚合（2+1+3）", () => {
    expect(s.totals.calls).toBe(6);
  });

  it("token null-aware 聚合（100+50+30）", () => {
    expect(s.totals.input).toBe(180);
  });

  it("逐日总量（窗口外不计）", () => {
    expect(s.byDay).toEqual([
      { day: "2026-09-02", total: 100 },
      { day: "2026-09-03", total: 80 },
    ]);
  });

  it("byProvider calls 降序（p1:3）", () => {
    expect(s.byProvider[0].provider).toBe("p1");
  });

  it("p2 次之", () => {
    expect(s.byProvider[1].calls).toBe(3);
  });

  it("环比基准透传", () => {
    expect(s.prevTotal).toBe(120);
  });

  it("total=四项之和", () => {
    expect(s.totals.total).toBe(180);
  });

  // #532 年报派生维度
  it("峰值日=byDay 最大（并列取最早）", () => {
    expect(s.peakDay).toEqual({ day: "2026-09-02", total: 100 });
  });

  it("活跃天数=窗口内有数据天数", () => {
    expect(s.activeDays).toBe(2);
  });

  it("窗口天数（含无数据日）", () => {
    expect(s.windowDays).toBe(2);
  });

  it("活跃日均=total/activeDays", () => {
    expect(s.avgPerActiveDay).toBe(90);
  });

  it("最长连续=日历日差1 连续（09-02/09-03）", () => {
    expect(s.longestStreak).toBe(2);
  });

  it("环比比值=total/prevTotal（180/120）", () => {
    expect(s.wowRatio).toBe(1.5);
  });

  // 星期分布：2026-09-02=周三(idx2)、09-03=周四(idx3)
  it("byWeekday 周三桶", () => {
    expect(s.byWeekday[2]).toBe(100);
  });

  it("byWeekday 周四桶", () => {
    expect(s.byWeekday[3]).toBe(80);
  });

  it("byWeekday 总和=total", () => {
    expect(s.byWeekday.reduce((a, b) => a + b, 0)).toBe(180);
  });
});

describe("#532 派生维度：空窗口 / 除零 / 跨月连续 / 名称防御", () => {
  let empty: StatsSnapshot;
  let zeroPrev: StatsSnapshot;
  let crossMonth: StatsSnapshot;
  let hostile: StatsSnapshot;

  beforeEach(() => {
    const cell = (calls: number, input: number | null): TrendCell => ({
      input,
      output: null,
      cacheRead: null,
      cacheWrite: null,
      calls,
      turns: calls,
      toolCalls: 0,
    });
    // 空窗口：全 null/0，wowRatio null（防 Infinity），不抛
    empty = buildStatsSnapshot({
      period: "weekly",
      startDay: "2026-09-01",
      endDay: "2026-09-07",
      buckets: [],
      prevTotal: null,
    });
    // 除零：prevTotal=0 → null（防 Infinity 被 JSON.stringify 静默转 null 的语义错误）
    zeroPrev = buildStatsSnapshot({
      period: "daily",
      startDay: "2026-09-02",
      endDay: "2026-09-02",
      buckets: [
        { day: "2026-09-02", providers: [{ provider: "p1", model: "m1", cell: cell(1, 50) }] },
      ],
      prevTotal: 0,
    });
    // 跨月连续：01-31 → 02-01 日历日差=1（streak=2，非字典序判断）
    crossMonth = buildStatsSnapshot({
      period: "weekly",
      startDay: "2026-01-31",
      endDay: "2026-02-01",
      buckets: [
        { day: "2026-01-31", providers: [{ provider: "p1", model: "m1", cell: cell(1, 10) }] },
        { day: "2026-02-01", providers: [{ provider: "p1", model: "m1", cell: cell(1, 20) }] },
      ],
      prevTotal: null,
    });
    // provider/model 名防御：控制字符剥离（C0 + DEL + C1）+ 80 字符截断
    const longName = "x".repeat(100);
    hostile = buildStatsSnapshot({
      period: "daily",
      startDay: "2026-09-02",
      endDay: "2026-09-02",
      buckets: [
        {
          day: "2026-09-02",
          providers: [
            { provider: `a\u0000b${longName}`, model: `m\nevil\u009b`, cell: cell(1, 10) },
          ],
        },
      ],
      prevTotal: null,
    });
  });

  it("空窗口 peakDay=null", () => {
    expect(empty.peakDay).toBeNull();
  });

  it("空窗口 activeDays=0", () => {
    expect(empty.activeDays).toBe(0);
  });

  it("空窗口 windowDays=7", () => {
    expect(empty.windowDays).toBe(7);
  });

  it("空窗口 avgPerActiveDay=null", () => {
    expect(empty.avgPerActiveDay).toBeNull();
  });

  it("空窗口 streak=0", () => {
    expect(empty.longestStreak).toBe(0);
  });

  it("prevTotal=null → wowRatio=null", () => {
    expect(empty.wowRatio).toBeNull();
  });

  it("空窗口 byWeekday 全 0", () => {
    expect(empty.byWeekday).toEqual([0, 0, 0, 0, 0, 0, 0]);
  });

  it("prevTotal=0 → wowRatio=null（不做对比）", () => {
    expect(zeroPrev.wowRatio).toBeNull();
  });

  it("跨月 01-31→02-01 按日历日判定连续", () => {
    expect(crossMonth.longestStreak).toBe(2);
  });

  it("provider 控制字符已剥离", () => {
    expect(hostile.byProvider[0].provider.includes("\u0000")).toBeFalsy();
  });

  it("provider 截断至 80 字符", () => {
    expect(hostile.byProvider[0].provider.length).toBe(80);
  });

  it("model 控制字符已剥离", () => {
    expect(hostile.byProvider[0].model!.includes("\n")).toBeFalsy();
  });

  it("model C1 控制字符已剥离（复核 P1-2）", () => {
    expect(hostile.byProvider[0].model!.includes("\u009b")).toBeFalsy();
  });
});

describe("#662 时段维度：全量覆盖 → 时段字段注入", () => {
  let full: ReturnType<typeof buildStatsSnapshot>;
  beforeEach(() => {
    const hourRow = (
      day: string,
      hour: number,
      calls: number,
      input: number | null,
      output: number | null = null,
    ): TrendHourRow => ({
      v: TREND_ROW_VERSION,
      kind: "hour",
      day,
      hour,
      input,
      output,
      cacheRead: null,
      cacheWrite: null,
      calls,
      turns: calls,
      toolCalls: 0,
    });
    full = buildStatsSnapshot({
      period: "daily",
      startDay: "2026-09-02",
      endDay: "2026-09-03",
      buckets: [],
      hourRows: [
        hourRow("2026-09-02", 9, 2, 100),
        hourRow("2026-09-02", 21, 1, 80),
        hourRow("2026-09-03", 9, 3, 60),
        hourRow("2026-09-10", 9, 9, 999), // 窗口外
      ],
      prevTotal: null,
    });
  });

  it("coveredDays=窗口内有 hour 事实的天数（窗口外不计）", () => {
    expect(full.coveredDays).toBe(2);
  });

  it("覆盖充足 → byHour 注入", () => {
    expect(full.byHour).not.toBeNull();
  });

  it("byHour 24 项全量（hour 0..23）", () => {
    expect(full.byHour!.length).toBe(24);
  });

  it("byHour 同钟点跨日合并 calls（2+3）", () => {
    expect(full.byHour![9].calls).toBe(5);
  });

  it("byHour 同钟点跨日合并 total（100+60）", () => {
    expect(full.byHour![9].total).toBe(160);
  });

  it("晚间钟点 calls 独立", () => {
    expect(full.byHour![21].calls).toBe(1);
  });

  it("无数据钟点 calls=0（零 usage 语义）", () => {
    expect(full.byHour![0].calls).toBe(0);
  });

  it("无数据钟点 total=null", () => {
    expect(full.byHour![0].total).toBeNull();
  });

  it("byPeriod 四档（凌晨0-5/上午6-11/下午12-17/晚间18-23）", () => {
    expect(full.byPeriod).toEqual([
      { period: "凌晨", calls: 0, total: null },
      { period: "上午", calls: 5, total: 160 },
      { period: "下午", calls: 0, total: null },
      { period: "晚间", calls: 1, total: 80 },
    ]);
  });

  it("peakHour=total 判峰（并列取最早）", () => {
    expect(full.peakHour).toEqual({ hour: 9, calls: 5, total: 160 });
  });
});

describe("#662 时段维度：覆盖不足 → 整段降级 null（防「1/7 天代表整周」误导）", () => {
  let partial: ReturnType<typeof buildStatsSnapshot>;
  let none: ReturnType<typeof buildStatsSnapshot>;
  beforeEach(() => {
    const hourRow = (
      day: string,
      hour: number,
      calls: number,
      input: number | null,
      output: number | null = null,
    ): TrendHourRow => ({
      v: TREND_ROW_VERSION,
      kind: "hour",
      day,
      hour,
      input,
      output,
      cacheRead: null,
      cacheWrite: null,
      calls,
      turns: calls,
      toolCalls: 0,
    });
    partial = buildStatsSnapshot({
      period: "weekly",
      startDay: "2026-09-01",
      endDay: "2026-09-07",
      buckets: [],
      hourRows: [hourRow("2026-09-01", 9, 2, 100)],
      prevTotal: null,
    });
    // 无 hour 事实（旧数据物理缺失）：全 null、coveredDays=0
    none = buildStatsSnapshot({
      period: "daily",
      startDay: "2026-09-02",
      endDay: "2026-09-02",
      buckets: [],
      prevTotal: null,
    });
  });

  it("部分覆盖 coveredDays=1", () => {
    expect(partial.coveredDays).toBe(1);
  });

  it("coveredDays < windowDays → byHour 整体 null", () => {
    expect(partial.byHour).toBeNull();
  });

  it("coveredDays < windowDays → byPeriod 整体 null", () => {
    expect(partial.byPeriod).toBeNull();
  });

  it("coveredDays < windowDays → peakHour 整体 null", () => {
    expect(partial.peakHour).toBeNull();
  });

  it("无 hourRows → coveredDays=0", () => {
    expect(none.coveredDays).toBe(0);
  });

  it("无 hour 事实 → byHour null", () => {
    expect(none.byHour).toBeNull();
  });

  it("无 hour 事实 → byPeriod null", () => {
    expect(none.byPeriod).toBeNull();
  });

  it("无 hour 事实 → peakHour null", () => {
    expect(none.peakHour).toBeNull();
  });
});

describe("#1248 统计快照：窗口闭区间 / 全字段聚合 / 同日多模型与排序", () => {
  let snap: StatsSnapshot;

  beforeEach(() => {
    snap = buildStatsSnapshot({
      period: "weekly",
      startDay: "2026-09-02",
      endDay: "2026-09-03",
      buckets: [
        {
          day: "2026-09-01",
          providers: [
            { provider: "out-before", model: "m", cell: rowCell({ calls: 9, input: 999 }) },
          ],
        },
        {
          day: "2026-09-02",
          providers: [
            {
              provider: "p-sort",
              model: "m2",
              cell: rowCell({
                calls: 1,
                turns: 2,
                toolCalls: 3,
                input: 10,
                output: 1,
                cacheRead: 2,
                cacheWrite: 3,
              }),
            },
            {
              provider: "p-multi",
              model: "m1",
              cell: rowCell({
                calls: 2,
                turns: 4,
                toolCalls: 5,
                input: 20,
                output: 2,
                cacheRead: 4,
                cacheWrite: 6,
              }),
            },
          ],
        },
        {
          day: "2026-09-03",
          providers: [
            {
              provider: "p-size",
              model: "model-x",
              cell: rowCell({
                calls: 7,
                turns: 8,
                toolCalls: 9,
                input: 30,
                output: 3,
                cacheRead: 6,
                cacheWrite: 9,
              }),
            },
            {
              provider: "p-multi",
              model: "m1",
              cell: rowCell({
                calls: 3,
                turns: 1,
                toolCalls: 2,
                input: 40,
                output: 4,
                cacheRead: 8,
                cacheWrite: 12,
              }),
            },
            {
              provider: "p-multi",
              model: "m2",
              cell: rowCell({
                calls: 2,
                toolCalls: 0,
                input: 50,
                output: 5,
                cacheRead: 10,
                cacheWrite: 15,
              }),
            },
          ],
        },
        {
          day: "2026-09-04",
          providers: [
            { provider: "out-after", model: "m", cell: rowCell({ calls: 11, input: 888 }) },
          ],
        },
      ],
      prevTotal: null,
    });
  });

  it("窗口为闭区间：起止日计入、窗口外两天均排除", () => {
    expect(snap.byDay).toEqual([
      { day: "2026-09-02", total: 48 },
      { day: "2026-09-03", total: 192 },
    ]);
  });

  it("totals 逐字段累加 calls/turns/toolCalls 与四项 token", () => {
    expect(snap.totals).toEqual({
      calls: 15,
      turns: 15,
      toolCalls: 19,
      input: 150,
      output: 15,
      cacheRead: 30,
      cacheWrite: 45,
      total: 240,
    });
  });

  it("byProvider 按 calls 降序（插入序非单调）且同日多模型分别聚合", () => {
    expect(snap.byProvider).toEqual([
      { provider: "p-size", model: "model-x", calls: 7, total: 48 },
      { provider: "p-multi", model: "m1", calls: 5, total: 96 },
      { provider: "p-multi", model: "m2", calls: 2, total: 80 },
      { provider: "p-sort", model: "m2", calls: 1, total: 16 },
    ]);
  });

  it("provider/model 分组键：null 与空串模型归同键合并", () => {
    const snapNullEmpty = buildStatsSnapshot({
      period: "daily",
      startDay: "2026-09-02",
      endDay: "2026-09-02",
      buckets: [
        {
          day: "2026-09-02",
          providers: [
            { provider: "p", model: null, cell: rowCell({ calls: 2, input: 20 }) },
            { provider: "p", model: "", cell: rowCell({ calls: 3, input: 30 }) },
          ],
        },
      ],
      prevTotal: null,
    });

    expect(snapNullEmpty.byProvider).toEqual([{ provider: "p", model: null, calls: 5, total: 50 }]);
  });
});

describe("#1248 统计快照：峰日 / 连续天 / 星期分布 / 环比空值", () => {
  const bucket = (day: string, total: number) => ({
    day,
    providers: [{ provider: "p", model: "m", cell: rowCell({ calls: 1, input: total }) }],
  });

  it("峰日取后出现且更大的那天", () => {
    const snap = buildStatsSnapshot({
      period: "weekly",
      startDay: "2026-09-02",
      endDay: "2026-09-03",
      buckets: [bucket("2026-09-02", 10), bucket("2026-09-03", 30)],
      prevTotal: null,
    });
    expect(snap.peakDay).toEqual({ day: "2026-09-03", total: 30 });
  });

  it("峰日并列取最早一天", () => {
    const snap = buildStatsSnapshot({
      period: "weekly",
      startDay: "2026-09-02",
      endDay: "2026-09-03",
      buckets: [bucket("2026-09-02", 20), bucket("2026-09-03", 20)],
      prevTotal: null,
    });
    expect(snap.peakDay).toEqual({ day: "2026-09-02", total: 20 });
  });

  it("非连续活跃日不累计 streak（相隔一天）", () => {
    const snap = buildStatsSnapshot({
      period: "weekly",
      startDay: "2026-09-02",
      endDay: "2026-09-04",
      buckets: [bucket("2026-09-02", 10), bucket("2026-09-04", 20)],
      prevTotal: null,
    });
    expect(snap.longestStreak).toBe(1);
  });

  it("最长连续段出现在中间时不被末尾较短段覆盖", () => {
    const snap = buildStatsSnapshot({
      period: "weekly",
      startDay: "2026-09-02",
      endDay: "2026-09-05",
      buckets: [bucket("2026-09-02", 10), bucket("2026-09-03", 10), bucket("2026-09-05", 10)],
      prevTotal: null,
    });
    expect(snap.longestStreak).toBe(2);
  });

  it("周日归 index 6、周一归 index 0", () => {
    const snap = buildStatsSnapshot({
      period: "weekly",
      startDay: "2026-09-06",
      endDay: "2026-09-07",
      buckets: [bucket("2026-09-06", 7), bucket("2026-09-07", 3)],
      prevTotal: null,
    });
    expect(snap.byWeekday).toEqual([3, 0, 0, 0, 0, 0, 7]);
  });

  it("空窗口但 prevTotal>0 时 wowRatio=null（不产出 0/NaN）", () => {
    const snap = buildStatsSnapshot({
      period: "daily",
      startDay: "2026-09-02",
      endDay: "2026-09-02",
      buckets: [],
      prevTotal: 120,
    });
    expect(snap.wowRatio).toBeNull();
  });
});

describe("#1248 统计快照：目录 basename 净化 / 合并 / 排序 / 截断边界", () => {
  let snap: StatsSnapshot;

  beforeEach(() => {
    snap = buildStatsSnapshot({
      period: "weekly",
      startDay: "2026-09-02",
      endDay: "2026-09-03",
      buckets: [],
      dirRows: [
        rowDir("2026-09-01", "/x/outside", { calls: 9, input: 999 }),
        rowDir("2026-09-02", "/x/proj", { calls: 2, input: 20 }),
        rowDir("2026-09-02", "C:\\w\\repo", { calls: 1, input: 10 }),
        rowDir("2026-09-02", "/alpha", { calls: 3, input: 30 }),
        rowDir("2026-09-03", "/x/proj", { calls: 4, input: 40 }),
        rowDir("2026-09-03", "trailing/", { calls: 5, input: 50 }),
        rowDir("2026-09-03", "", { calls: 4, input: 40 }),
      ],
      prevTotal: null,
    });
  });

  it("窗口外忽略、同目录跨日合并、空 basename 归未识别桶且按 calls 降序", () => {
    expect(snap.byDirectory).toEqual([
      { dir: "proj", calls: 6, total: 60 },
      { dir: "(unidentified)", calls: 5, total: 50 },
      { dir: "(unidentified)", calls: 4, total: 40 },
      { dir: "alpha", calls: 3, total: 30 },
      { dir: "repo", calls: 1, total: 10 },
    ]);
  });

  it("目录名 80 字符原样、81 字符截断至 80", () => {
    const snapNames = buildStatsSnapshot({
      period: "daily",
      startDay: "2026-09-02",
      endDay: "2026-09-02",
      buckets: [],
      dirRows: [
        rowDir("2026-09-02", "a".repeat(80), { calls: 1, input: 1 }),
        rowDir("2026-09-02", "b".repeat(81), { calls: 2, input: 2 }),
      ],
      prevTotal: null,
    });
    expect(snapNames.byDirectory).toEqual([
      { dir: "b".repeat(80), calls: 2, total: 2 },
      { dir: "a".repeat(80), calls: 1, total: 1 },
    ]);
  });
});

describe("#1248 统计快照：小时覆盖度三字段判据 / 时段边界 / 峰值平局与全 null", () => {
  it("calls/turns/toolCalls 任一 >0 均计入覆盖日（三日覆盖含结构字段）", () => {
    const snap = buildStatsSnapshot({
      period: "daily",
      startDay: "2026-09-02",
      endDay: "2026-09-04",
      buckets: [],
      hourRows: [
        rowHour("2026-09-02", 0, { calls: 1, input: 10 }),
        rowHour("2026-09-03", 5, { turns: 1, input: 20 }),
        rowHour("2026-09-04", 23, { toolCalls: 1, input: 30 }),
        rowHour("2026-09-08", 12, { calls: 9, input: 999 }),
      ],
      prevTotal: null,
    });

    expect(snap.coveredDays).toBe(3);
    expect(snap.byHour).not.toBeNull();
    expect(snap.byHour?.[0]).toEqual({ hour: 0, calls: 1, total: 10 });
    expect(snap.byHour?.[5]).toEqual({ hour: 5, calls: 0, total: 20 });
    expect(snap.byHour?.[23]).toEqual({ hour: 23, calls: 0, total: 30 });
    expect(snap.byHour?.[1]).toEqual({ hour: 1, calls: 0, total: null });
    expect(snap.byPeriod).toEqual([
      { period: "凌晨", calls: 1, total: 30 },
      { period: "上午", calls: 0, total: null },
      { period: "下午", calls: 0, total: null },
      { period: "晚间", calls: 0, total: 30 },
    ]);
    expect(snap.peakHour).toEqual({ hour: 23, calls: 0, total: 30 });
  });

  it("覆盖日全零行不计入覆盖度：部分覆盖整段降级 null", () => {
    const snap = buildStatsSnapshot({
      period: "daily",
      startDay: "2026-09-02",
      endDay: "2026-09-03",
      buckets: [],
      hourRows: [
        rowHour("2026-09-02", 9, { calls: 1, input: 10 }),
        rowHour("2026-09-03", 9, { input: 5 }),
      ],
      prevTotal: null,
    });

    expect(snap.coveredDays).toBe(1);
    expect(snap.byHour).toBeNull();
    expect(snap.byPeriod).toBeNull();
    expect(snap.peakHour).toBeNull();
  });

  it("峰值小时 total 平局取最早钟点", () => {
    const snap = buildStatsSnapshot({
      period: "daily",
      startDay: "2026-09-02",
      endDay: "2026-09-02",
      buckets: [],
      hourRows: [
        rowHour("2026-09-02", 2, { calls: 1, input: 40 }),
        rowHour("2026-09-02", 4, { calls: 1, input: 40 }),
        rowHour("2026-09-02", 6, { calls: 1, input: 30 }),
      ],
      prevTotal: null,
    });

    expect(snap.peakHour).toEqual({ hour: 2, calls: 1, total: 40 });
  });

  it("所有钟点 total 为 null 时 peakHour 为 null", () => {
    const snap = buildStatsSnapshot({
      period: "daily",
      startDay: "2026-09-02",
      endDay: "2026-09-02",
      buckets: [],
      hourRows: [rowHour("2026-09-02", 3, { calls: 2 })],
      prevTotal: null,
    });

    expect(snap.coveredDays).toBe(1);
    expect(snap.byHour?.[3]).toEqual({ hour: 3, calls: 2, total: null });
    expect(snap.peakHour).toBeNull();
  });
});
