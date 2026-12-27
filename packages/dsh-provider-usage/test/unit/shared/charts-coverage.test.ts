/**
 * dsh-provider-usage — unit：src/shared/charts.ts 纯函数行为覆盖（#1248）。
 *
 * 直连 shared/interface.ts 门面消费真实源码；全部同步纯函数，无 mock、无假钟、
 * 无落盘。时间断言一律用本地 Date 构造器（dayKey 系）或 epoch 对齐常量
 * （miniAreaSvg 刻度坐标），避免依赖宿主机时区把格式差异误判成实现回归。
 */
import { describe, expect, it } from "vitest";
import {
  ADAPTER_UTILS,
  axisLabelWidthPx,
  dayKey,
  downsample,
  escAttr,
  escHtml,
  fin,
  fmtAxisTime,
  fmtPctTick,
  lastNDayKeys,
  miniAreaSvg,
  niceDomain,
  niceStep,
  resetTicks,
  smoothPath,
  timeTickStep,
  timeTicks,
  toEpochMs,
  trendOf,
} from "../../../src/shared/interface.ts";

const MIN = 60000;
const HOUR = 3600000;
const DAY = 86400000;
/** epoch 对齐到 10 分钟整点，任何时区下 timeTicks 的首刻度都等于 t0。 */
const T0 = Date.UTC(2026, 5, 15, 10, 0, 0);

function areaSvg(overrides: Partial<Parameters<typeof miniAreaSvg>[0]> = {}): string {
  return miniAreaSvg({
    samples: [
      { x: T0, y: 10 },
      { x: T0 + 30 * MIN, y: 20 },
    ],
    color: "#abc",
    lo: 0,
    hi: 100,
    resetsAt: undefined,
    resetPeriodMs: 0,
    dateOnly: false,
    ...overrides,
  });
}

// ---------------------------------------------------------------- fin

describe("fin：非有限剔除与区间夹取", () => {
  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    "非有限值 %s → null",
    (value) => {
      expect(fin(value)).toBeNull();
    },
  );

  it.each(["42", null, true, {}])("运行时非 number 输入 %s → null", (value) => {
    expect(fin(value as unknown as number)).toBeNull();
  });

  it("默认域内有限值原样返回", () => {
    expect(fin(42.5)).toBe(42.5);
  });

  it("默认域下限不夹取 -Number.MAX_VALUE", () => {
    expect(fin(-Number.MAX_VALUE)).toBe(-Number.MAX_VALUE);
  });

  it("默认域上限不夹取 Number.MAX_VALUE", () => {
    expect(fin(Number.MAX_VALUE)).toBe(Number.MAX_VALUE);
  });

  it.each([
    [5, 0, 100, 5],
    [-5, 0, 100, 0],
    [150, 0, 100, 100],
    [100, 0, 100, 100],
    [0, 0, 100, 0],
    [-0.5, -1, 1, -0.5],
  ])("fin(%s, %s, %s) → %s", (value, min, max, expected) => {
    expect(fin(value, min, max)).toBe(expected);
  });
});

// ---------------------------------------------------------------- 日界

describe("dayKey：本地时区日期 key", () => {
  it("单位数月与日补零", () => {
    expect(dayKey(new Date(2026, 0, 5, 0, 0, 0).getTime())).toBe("2026-01-05");
  });

  it("两位月与单位日", () => {
    expect(dayKey(new Date(2026, 10, 20, 15, 4, 0).getTime())).toBe("2026-11-20");
  });

  it("闰日按本地日期归组", () => {
    expect(dayKey(new Date(2028, 1, 29, 23, 59, 59).getTime())).toBe("2028-02-29");
  });

  it("日界前一天 23:59:59 仍归当日", () => {
    expect(dayKey(new Date(2026, 2, 9, 23, 59, 59).getTime())).toBe("2026-03-09");
  });

  it("日界次日 00:00:00 归次日", () => {
    expect(dayKey(new Date(2026, 2, 10, 0, 0, 0).getTime())).toBe("2026-03-10");
  });
});

describe("lastNDayKeys：含今日的近 n 个自然日", () => {
  it("n=0 返回空数组", () => {
    expect(lastNDayKeys(0, new Date(2026, 2, 10, 12, 0, 0).getTime())).toEqual([]);
  });

  it("n=1 只含今日", () => {
    expect(lastNDayKeys(1, new Date(2026, 2, 10, 12, 0, 0).getTime())).toEqual(["2026-03-10"]);
  });

  it("跨月末（非闰年 2 月）按自然日回退", () => {
    expect(lastNDayKeys(3, new Date(2026, 2, 1, 0, 0, 0).getTime())).toEqual([
      "2026-02-27",
      "2026-02-28",
      "2026-03-01",
    ]);
  });

  it("跨 31 天月份逐个 setDate 回退", () => {
    expect(lastNDayKeys(5, new Date(2026, 3, 2, 23, 59, 0).getTime())).toEqual([
      "2026-03-29",
      "2026-03-30",
      "2026-03-31",
      "2026-04-01",
      "2026-04-02",
    ]);
  });

  it("跨年回退", () => {
    expect(lastNDayKeys(3, new Date(2026, 0, 1, 12, 0, 0).getTime())).toEqual([
      "2025-12-30",
      "2025-12-31",
      "2026-01-01",
    ]);
  });

  it("长窗口长度等于 n", () => {
    expect(lastNDayKeys(32, new Date(2026, 2, 2, 12, 0, 0).getTime())).toHaveLength(32);
  });

  it("长窗口首尾日期正确", () => {
    const keys = lastNDayKeys(32, new Date(2026, 2, 2, 12, 0, 0).getTime());
    expect([keys[0], keys[keys.length - 1]]).toEqual(["2026-01-30", "2026-03-02"]);
  });

  it("午夜采样与当日 12:00 归同一今日 key", () => {
    expect(lastNDayKeys(2, new Date(2026, 2, 10, 0, 0, 0).getTime())).toEqual([
      "2026-03-09",
      "2026-03-10",
    ]);
  });
});

// ---------------------------------------------------------------- HTML 转义

describe("escHtml：元素内容上下文转义", () => {
  it("五类特殊字符全部转义", () => {
    expect(escHtml(`<a href="x" title='y'>&</a>`)).toBe(
      "&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;",
    );
  });

  it("已有实体中的 & 再次转义（不做幂等透传）", () => {
    expect(escHtml("&amp;")).toBe("&amp;amp;");
  });

  it.each([
    [null, ""],
    [undefined, ""],
    [0, "0"],
    [false, "false"],
    ["", ""],
  ])("非字符串/空值 %s → %j", (value, expected) => {
    expect(escHtml(value)).toBe(expected);
  });
});

describe("escAttr：属性上下文转义", () => {
  it("双引号与单引号一并转义", () => {
    expect(escAttr(`a"b'c<d>&`)).toBe("a&quot;b&#39;c&lt;d&gt;&amp;");
  });

  it.each([
    [null, ""],
    [undefined, ""],
    [0, "0"],
  ])("非字符串/空值 %s → %j", (value, expected) => {
    expect(escAttr(value)).toBe(expected);
  });
});

// ---------------------------------------------------------------- toEpochMs / resetTicks

describe("toEpochMs：ISO 字符串与 epoch 毫秒归一化", () => {
  it("undefined → undefined", () => {
    expect(toEpochMs(undefined)).toBeUndefined();
  });

  it("null → undefined", () => {
    expect(toEpochMs(null)).toBeUndefined();
  });

  it.each([0, -5, 1000])("有限数值 %s 原样返回", (value) => {
    expect(toEpochMs(value)).toBe(value);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    "非有限数值 %s → undefined",
    (value) => {
      expect(toEpochMs(value)).toBeUndefined();
    },
  );

  it.each([
    ["1970-01-01T00:00:00.000Z", 0],
    ["1970-01-01T00:00:01.000Z", 1000],
    ["1970-01-01T00:00:01Z", 1000],
    ["1970-01-01T08:00:01+08:00", 1000],
  ])("ISO 字符串 %s → %d", (value, expected) => {
    expect(toEpochMs(value)).toBe(expected);
  });

  it.each(["", "not-a-date"])("非法字符串 %j → undefined", (value) => {
    expect(toEpochMs(value)).toBeUndefined();
  });
});

describe("resetTicks：重置点归一化与周期回溯", () => {
  it.each([undefined, null, "", "not-a-date", Number.NaN])("非法 resetsAt %s → []", (resetsAt) => {
    expect(resetTicks(resetsAt, 1000, 0, 10000)).toEqual([]);
  });

  it.each([0, -1, Number.NaN])("非正周期 %s → []", (periodMs) => {
    expect(resetTicks(5000, periodMs, 0, 10000)).toEqual([]);
  });

  it("重置点早于窗口且回溯不进窗口 → []", () => {
    expect(resetTicks(100, 1000, 1000, 2000)).toEqual([]);
  });

  it("ISO 字符串重置点 + 历史周期点按升序返回", () => {
    expect(resetTicks("1970-01-01T00:00:10.000Z", 5000, 0, 20000)).toEqual([0, 5000, 10000]);
  });

  it("重置点恰在窗口下界 t0 只产自身", () => {
    expect(resetTicks(1000, 400, 1000, 5000)).toEqual([1000]);
  });

  it("重置点恰在窗口上界 t1 含历史回溯", () => {
    expect(resetTicks(1000, 400, 0, 1000)).toEqual([200, 600, 1000]);
  });

  it("重置点晚于窗口一个周期时回溯点仍在窗口内", () => {
    expect(resetTicks(1400, 400, 0, 1000)).toEqual([200, 600, 1000]);
  });

  it("回溯守卫上限 40 个历史点（加自身共 41 点）", () => {
    expect(resetTicks(1000, 10, 0, 1000)).toHaveLength(41);
  });

  it("守卫截断后的首尾点", () => {
    const ticks = resetTicks(1000, 10, 0, 1000);
    expect([ticks[0], ticks[ticks.length - 1]]).toEqual([600, 1000]);
  });

  it("返回值严格升序且相邻间隔等于周期", () => {
    const ticks = resetTicks(1000, 10, 0, 1000);
    expect(ticks.every((v, i) => i === 0 || v - ticks[i - 1] === 10)).toBe(true);
  });
});

// ---------------------------------------------------------------- 时间轴格式与刻度

describe("fmtAxisTime：x 轴标签粒度", () => {
  const ts = new Date(2026, 0, 5, 9, 7, 0).getTime();

  it.each([
    [0, true, "1-05"],
    [2 * DAY, true, "1-05"],
    [0, false, "09:07"],
    [DAY - 1, false, "09:07"],
    [DAY, false, "1-05 09:07"],
    [2 * DAY, false, "1-05 09:07"],
    [7 * DAY - 1, false, "1-05 09:07"],
    [7 * DAY, false, "1-05"],
  ])("ts 固定 span=%s dateOnly=%s → %j", (spanMs, dateOnly, expected) => {
    expect(fmtAxisTime(ts, spanMs, dateOnly)).toBe(expected);
  });

  it("两位月与补零时间", () => {
    expect(fmtAxisTime(new Date(2026, 10, 20, 15, 4, 0).getTime(), 2 * DAY, false)).toBe(
      "11-20 15:04",
    );
  });

  it("午夜小时补零为 00", () => {
    expect(fmtAxisTime(new Date(2026, 0, 5, 0, 5, 0).getTime(), 0, false)).toBe("00:05");
  });
});

describe("axisLabelWidthPx：标签宽度分档", () => {
  it.each([
    [0, 10, true, 35],
    [0, 10, false, 35],
    [2 * DAY, 10, false, 73],
    [8 * DAY, 10, false, 35],
    [2 * DAY, 10, true, 35],
    [0, 9.5, false, 34],
    [2 * DAY, 9.5, false, 69],
  ])("span=%s fontSize=%s dateOnly=%s → %d", (spanMs, fontSize, dateOnly, expected) => {
    expect(axisLabelWidthPx(spanMs, fontSize, dateOnly)).toBe(expected);
  });
});

describe("niceStep：1/2/5×10^k 好看步长", () => {
  it.each([
    [0, 1],
    [-5, 1],
    [Number.NaN, 1],
    [1, 1],
    [1.4, 1],
    [1.5, 2],
    [3.4, 2],
    [3.5, 5],
    [7.4, 5],
    [7.5, 10],
    [10, 10],
    [12, 10],
    [0.07, 0.05],
    [0.5, 0.5],
    [250, 200],
    [0.015, 0.02],
  ])("niceStep(%s) → %s", (raw, expected) => {
    expect(niceStep(raw)).toBe(expected);
  });
});

describe("niceDomain：百分比域自适应", () => {
  it.each([
    [[], [0, 100]],
    [
      [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY],
      [0, 100],
    ],
    [
      [25, 50],
      [20, 50],
    ],
    [
      [Number.NaN, 25, Number.POSITIVE_INFINITY, 50],
      [20, 50],
    ],
    [[42], [40, 44]],
    [
      [0, 0, 0],
      [0, 3],
    ],
    [
      [0, 10],
      [0, 10],
    ],
    [
      [0, 100],
      [0, 100],
    ],
    [
      [0, 95],
      [0, 100],
    ],
    [
      [0, 85],
      [0, 100],
    ],
    [
      [0, 50],
      [0, 60],
    ],
    [
      [0, 70],
      [0, 80],
    ],
    [
      [90, 92],
      [90, 100],
    ],
    [
      [89.5, 89.5],
      [88, 91],
    ],
    [
      [90, 90],
      [88, 100],
    ],
    [
      [0, 150],
      [0, 100],
    ],
    [
      [120, 130],
      [95, 100],
    ],
    [
      [-20, -5],
      [0, 15],
    ],
    [
      [99, 99],
      [97, 100],
    ],
    [
      [50, 50],
      [48, 52],
    ],
    [
      [50, 51.5],
      [49.5, 52],
    ],
    [
      [10, 20],
      [10, 20],
    ],
  ])("niceDomain(%j) → %j", (pcts, expected) => {
    expect(niceDomain(pcts as number[])).toEqual(expected);
  });

  it("运行时混入非 number 序列项时剔除后再算域", () => {
    const dirty: unknown[] = [10, "20", null, 30];
    expect(niceDomain(dirty as number[])).toEqual([10, 30]);
  });
});

describe("fmtPctTick：y 轴刻度文案", () => {
  it.each([
    [0, "0%"],
    [1, "1%"],
    [100, "100%"],
    [-5, "-5%"],
    [1.5, "1.5%"],
    [0.25, "0.3%"],
    [2.34, "2.3%"],
    [2.36, "2.4%"],
    [-1.5, "-1.5%"],
  ])("fmtPctTick(%s) → %j", (value, expected) => {
    expect(fmtPctTick(value)).toBe(expected);
  });
});

describe("timeTickStep：观察跨度分档", () => {
  it.each([
    [0, 2 * MIN],
    [10 * MIN, 2 * MIN],
    [10 * MIN + 1, 5 * MIN],
    [45 * MIN, 5 * MIN],
    [45 * MIN + 1, 15 * MIN],
    [3 * HOUR, 15 * MIN],
    [3 * HOUR + 1, HOUR],
    [12 * HOUR, HOUR],
    [12 * HOUR + 1, 3 * HOUR],
    [3 * DAY, 3 * HOUR],
    [3 * DAY + 1, 6 * HOUR],
    [7 * DAY, 6 * HOUR],
    [7 * DAY + 1, DAY],
    [30 * DAY, DAY],
    [30 * DAY + 1, 7 * DAY],
  ])("span=%d → %d", (spanMs, expected) => {
    expect(timeTickStep(spanMs)).toBe(expected);
  });
});

describe("timeTicks：刻度数上限与最小间距", () => {
  it.each([
    [0, 10 * MIN, 0, [0, 120000, 240000, 360000, 480000, 600000]],
    [30000, 30000 + 10 * MIN, 0, [120000, 240000, 360000, 480000, 600000]],
    [0, 45 * MIN, 0, [0, 600000, 1200000, 1800000, 2400000]],
    [0, 20 * MIN, 0, [0, 300000, 600000, 900000, 1200000]],
    [0, 20 * MIN, -1, [0, 300000, 600000, 900000, 1200000]],
    [0, 20 * MIN, 5 * MIN, [0, 300000, 600000, 900000, 1200000]],
    [0, 20 * MIN, 6 * MIN, [0, 600000, 1200000]],
    [1, 1, 0, [1, 1]],
    [1, 2, 0, [1, 2]],
    [1, 4 * MIN - 1, 0, [120000, 240000]],
  ])("timeTicks(%d, %d, %d) → %j", (t0, t1, minGapMs, expected) => {
    expect(timeTicks(t0, t1, minGapMs)).toEqual(expected);
  });
});

// ---------------------------------------------------------------- 趋势 / 降采样 / 平滑路径

describe("trendOf：首末有效点差值与死区", () => {
  it("空数组 → null", () => {
    expect(trendOf([])).toBeNull();
  });

  it("全 null → null", () => {
    expect(trendOf([null, null])).toBeNull();
  });

  it("跳过两端 null 取首末有效点", () => {
    expect(trendOf([null, 10, 15, 20, null])).toEqual({ delta: 10, up: true, down: false });
  });

  it("单值平坦", () => {
    expect(trendOf([5])).toEqual({ delta: 0, up: false, down: false });
  });

  it("差值四舍五入到一位小数", () => {
    expect(trendOf([10, 12.34])).toEqual({ delta: 2.3, up: true, down: false });
  });

  it("正阈值边界 +0.05 不触发 up", () => {
    expect(trendOf([0, 0.05])).toEqual({ delta: 0.1, up: false, down: false });
  });

  it("正阈值内侧 +0.04 平坦", () => {
    expect(trendOf([0, 0.04])).toEqual({ delta: 0, up: false, down: false });
  });

  it("正阈值外侧 +0.06 触发 up", () => {
    expect(trendOf([0, 0.06])).toEqual({ delta: 0.1, up: true, down: false });
  });

  it("负阈值边界 -0.05 不触发 down", () => {
    const trend = trendOf([0, -0.05]);
    expect([trend?.up, trend?.down]).toEqual([false, false]);
  });

  it("负阈值边界 -0.05 的 delta 数值等于 0", () => {
    const trend = trendOf([0, -0.05]);
    expect(trend?.delta === 0).toBe(true);
  });

  it("负阈值外侧 -0.06 触发 down", () => {
    expect(trendOf([0, -0.06])).toEqual({ delta: -0.1, up: false, down: true });
  });

  it("下降序列 down 且不 up", () => {
    expect(trendOf([20, null, 10])).toEqual({ delta: -10, up: false, down: true });
  });
});

describe("downsample：区间峰值与末点保留", () => {
  it("点数不超过 maxPoints 原样返回", () => {
    expect(
      downsample(
        [
          { x: 1, y: 2 },
          { x: 2, y: 1 },
        ],
        5,
      ),
    ).toEqual([
      { x: 1, y: 2 },
      { x: 2, y: 1 },
    ]);
  });

  it("点数恰等于 maxPoints 不裁剪", () => {
    expect(
      downsample(
        [
          { x: 0, y: 1 },
          { x: 1, y: 2 },
          { x: 2, y: 3 },
        ],
        3,
      ),
    ).toEqual([
      { x: 0, y: 1 },
      { x: 1, y: 2 },
      { x: 2, y: 3 },
    ]);
  });

  it("空数组合法返回空数组", () => {
    expect(downsample([], 3)).toEqual([]);
  });

  it("每桶取 y 峰值并保留末点", () => {
    expect(
      downsample(
        [
          { x: 0, y: 10 },
          { x: 1, y: 20 },
          { x: 2, y: 5 },
          { x: 3, y: 30 },
          { x: 4, y: 1 },
        ],
        2,
      ),
    ).toEqual([
      { x: 1, y: 20 },
      { x: 3, y: 30 },
      { x: 4, y: 1 },
    ]);
  });

  it("末点已是末桶峰值时不重复追加", () => {
    expect(
      downsample(
        [
          { x: 0, y: 1 },
          { x: 1, y: 2 },
          { x: 2, y: 3 },
          { x: 3, y: 4 },
          { x: 4, y: 99 },
        ],
        2,
      ),
    ).toEqual([
      { x: 2, y: 3 },
      { x: 4, y: 99 },
    ]);
  });

  it("同桶同峰取较早点", () => {
    expect(
      downsample(
        [
          { x: 0, y: 5 },
          { x: 1, y: 5 },
          { x: 2, y: 1 },
          { x: 3, y: 5 },
        ],
        2,
      ),
    ).toEqual([
      { x: 0, y: 5 },
      { x: 3, y: 5 },
    ]);
  });

  it("不修改输入数组", () => {
    const input = [
      { x: 0, y: 1 },
      { x: 1, y: 2 },
      { x: 2, y: 3 },
    ];
    downsample(input, 2);
    expect(input).toEqual([
      { x: 0, y: 1 },
      { x: 1, y: 2 },
      { x: 2, y: 3 },
    ]);
  });
});

describe("smoothPath：Catmull-Rom 转三次贝塞尔", () => {
  it("空数组 → 空串", () => {
    expect(smoothPath([])).toBe("");
  });

  it("单点 → 空串", () => {
    expect(smoothPath([{ x: 1, y: 2 }])).toBe("");
  });

  it.each([
    [
      [
        { x: 0, y: 0 },
        { x: 6, y: 6 },
      ],
      "M 0.0 0.0 C 1.0 1.0, 5.0 5.0, 6.0 6.0",
    ],
    [
      [
        { x: 0, y: 0 },
        { x: 3, y: 6 },
        { x: 9, y: 0 },
      ],
      "M 0.0 0.0 C 0.5 1.0, 1.5 6.0, 3.0 6.0 C 4.5 6.0, 8.0 1.0, 9.0 0.0",
    ],
    [
      [
        { x: 0, y: 0 },
        { x: 2, y: 4 },
        { x: 6, y: 8 },
        { x: 10, y: 2 },
      ],
      "M 0.0 0.0 C 0.3 0.7, 1.0 2.7, 2.0 4.0 C 3.0 5.3, 4.7 8.3, 6.0 8.0 C 7.3 7.7, 9.3 3.0, 10.0 2.0",
    ],
  ])("路径点 %j → 预期贝塞尔串", (points, expected) => {
    expect(smoothPath(points)).toBe(expected);
  });
});

// ---------------------------------------------------------------- miniAreaSvg

describe("miniAreaSvg：迷你面积图分层与坐标映射", () => {
  it("空采样 → 空串", () => {
    expect(areaSvg({ samples: [] })).toBe("");
  });

  it("单采样 → 空串", () => {
    expect(areaSvg({ samples: [{ x: T0, y: 10 }] })).toBe("");
  });

  it("SVG 根标签固定视口 320x100", () => {
    expect(
      areaSvg().startsWith('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 100">'),
    ).toBe(true);
  });

  it("SVG 以闭合标签收尾", () => {
    expect(areaSvg().endsWith("</svg>")).toBe(true);
  });

  it("网格线按 lo / 中值 / hi 三条带文案", () => {
    const gridLines = [
      ...areaSvg().matchAll(
        /<line x1="34" y1="[^"]+" x2="314" y2="[^"]+" style="stroke:var\(--dsw-alias-border-l2,#e8eaf0\);stroke-width:1;stroke-dasharray:3 3"\/>/g,
      ),
    ].map((m) => m[0]);
    expect(gridLines).toEqual([
      '<line x1="34" y1="84.0" x2="314" y2="84.0" style="stroke:var(--dsw-alias-border-l2,#e8eaf0);stroke-width:1;stroke-dasharray:3 3"/>',
      '<line x1="34" y1="49.0" x2="314" y2="49.0" style="stroke:var(--dsw-alias-border-l2,#e8eaf0);stroke-width:1;stroke-dasharray:3 3"/>',
      '<line x1="34" y1="14.0" x2="314" y2="14.0" style="stroke:var(--dsw-alias-border-l2,#e8eaf0);stroke-width:1;stroke-dasharray:3 3"/>',
    ]);
  });

  it("网格文案与 y 坐标对应", () => {
    const labels = [...areaSvg().matchAll(/<text x="30" y="[^"]+"[^>]*>([^<]*)<\/text>/g)].map(
      (m) => m[1],
    );
    expect(labels).toEqual(["0%", "50%", "100%"]);
  });

  it("网格文案 y 坐标按绘制区映射", () => {
    const ys = [...areaSvg().matchAll(/<text x="30" y="([^"]+)"[^>]*>[^<]*<\/text>/g)].map(
      (m) => m[1],
    );
    expect(ys).toEqual(["87.0", "52.0", "17.0"]);
  });

  it("100% 参考线跨越域时绘制错误色虚线", () => {
    expect(areaSvg()).toContain(
      '<line x1="34" y1="14.0" x2="314" y2="14.0" style="stroke:var(--dsw-alias-state-error-primary,#d64545);stroke-width:1;stroke-dasharray:4 3;stroke-opacity:.65"/>',
    );
  });

  it("100% 参考线文案使用 9px 字号", () => {
    expect(areaSvg()).toContain(
      '<text x="312" y="11.0" text-anchor="end" style="fill:var(--dsw-alias-state-error-primary,#d64545);font-size:9px">100%</text>',
    );
  });

  it("面积路径在域内点映射到 84/14 基线", () => {
    expect(areaSvg()).toContain(
      '<path d="M 34.0 77.0 C 80.7 75.8, 267.3 71.2, 314.0 70.0 L 314.0 84 L 34.0 84 Z" style="fill:#abc;fill-opacity:.13"/>',
    );
  });

  it("描边路径复用同一条平滑曲线", () => {
    expect(areaSvg()).toContain(
      '<path d="M 34.0 77.0 C 80.7 75.8, 267.3 71.2, 314.0 70.0" style="fill:none;stroke:#abc;stroke-width:1.6;stroke-linecap:round;stroke-linejoin:round"/>',
    );
  });

  it("末点圆标记落在最后一个采样点像素坐标", () => {
    expect(areaSvg()).toContain(
      '<circle cx="314.0" cy="70.0" r="2.6" style="fill:#abc;stroke:var(--dsw-alias-bg-base,#fdfdfd);stroke-width:1.2"/>',
    );
  });

  it("非 0-100 域也按 lo/hi 线性映射网格文案", () => {
    const svg = areaSvg({
      samples: [
        { x: T0, y: 0 },
        { x: T0 + 30 * MIN, y: 100 },
      ],
      lo: 20,
      hi: 80,
    });
    const labels = [...svg.matchAll(/<text x="30" y="[^"]+"[^>]*>([^<]*)<\/text>/g)].map(
      (m) => m[1],
    );
    expect(labels).toEqual(["20%", "50%", "80%"]);
  });

  it("采样值超域时按 lo/hi clamp 后再映射", () => {
    const svg = areaSvg({
      samples: [
        { x: T0, y: 0 },
        { x: T0 + 30 * MIN, y: 100 },
      ],
      lo: 20,
      hi: 80,
    });
    expect(svg).toContain(
      '<path d="M 34.0 84.0 C 80.7 72.3, 267.3 25.7, 314.0 14.0 L 314.0 84 L 34.0 84 Z" style="fill:#abc;fill-opacity:.13"/>',
    );
  });

  it("hi<100 不画 100% 参考线", () => {
    const svg = areaSvg({
      samples: [
        { x: T0, y: 0 },
        { x: T0 + 30 * MIN, y: 99 },
      ],
      lo: 0,
      hi: 99,
    });
    expect(svg).not.toContain("--dsw-alias-state-error-primary");
  });

  it("lo>100 不画 100% 参考线", () => {
    const svg = areaSvg({
      samples: [
        { x: T0, y: 105 },
        { x: T0 + 30 * MIN, y: 200 },
      ],
      lo: 105,
      hi: 200,
    });
    expect(svg).not.toContain("--dsw-alias-state-error-primary");
  });

  it("域紧贴 100 且跨度 <=0.01 不画参考线", () => {
    const svg = areaSvg({
      samples: [
        { x: T0, y: 100 },
        { x: T0 + 30 * MIN, y: 100.005 },
      ],
      lo: 100,
      hi: 100.005,
    });
    expect(svg).not.toContain("--dsw-alias-state-error-primary");
  });

  it("lo=100 且 hi>100 时仍画 100% 参考线", () => {
    const svg = areaSvg({
      samples: [
        { x: T0, y: 100 },
        { x: T0 + 30 * MIN, y: 100.5 },
      ],
      lo: 100,
      hi: 100.5,
    });
    expect(svg).toContain("stroke:var(--dsw-alias-state-error-primary");
  });

  it("重置层按周期回溯绘制竖虚线与三角标", () => {
    const svg = areaSvg({
      resetsAt: new Date(T0 + 10 * MIN).toISOString(),
      resetPeriodMs: 5 * MIN,
    });
    const resetXs = [
      ...svg.matchAll(
        /<line x1="([\d.]+)" y1="14" x2="[\d.]+" y2="84\.0" style="stroke:var\(--dsw-alias-label-tertiary,#9aa0ab\);stroke-width:1;stroke-dasharray:2 3;stroke-opacity:\.55"><title>窗口重置点<\/title><\/line>/g,
      ),
    ].map((m) => m[1]);
    expect(resetXs).toEqual(["34.0", "80.7", "127.3"]);
  });

  it("重置层竖线带顶部三角标记", () => {
    const svg = areaSvg({
      resetsAt: new Date(T0 + 10 * MIN).toISOString(),
      resetPeriodMs: 5 * MIN,
    });
    expect(svg).toContain(
      '<path d="M 34.0 14 l 3.5 3.5 l -7 0 z" style="fill:var(--dsw-alias-label-tertiary,#9aa0ab);fill-opacity:.55"/>',
    );
  });

  it.each([
    ["重置周期为 0", { resetsAt: new Date(T0 + 10 * MIN).toISOString(), resetPeriodMs: 0 }],
    [
      "重置点远早于窗口",
      { resetsAt: new Date(T0 - 60 * MIN).toISOString(), resetPeriodMs: 5 * MIN },
    ],
  ])("%s 不画重置层", (_name, overrides) => {
    expect(areaSvg(overrides)).not.toContain("窗口重置点");
  });

  it("层序：重置 -> 网格 -> 参考线 -> 面积 -> 描边 -> 末点 -> x 轴刻度", () => {
    const svg = areaSvg({
      resetsAt: new Date(T0 + 10 * MIN).toISOString(),
      resetPeriodMs: 5 * MIN,
    });
    const markers = [
      "stroke-dasharray:2 3",
      "--dsw-alias-border-l2",
      "stroke-dasharray:4 3",
      "fill-opacity:.13",
      "stroke-linecap:round",
      "<circle",
      'y="96"',
    ];
    const indexes = markers.map((marker) => svg.indexOf(marker));
    expect(indexes.filter((index) => index < 0)).toEqual([]);
    expect(indexes).toEqual([...indexes].sort((a, b) => a - b));
  });

  it("x 轴刻度首末贴边、中间居中且坐标按跨度映射", () => {
    const svg = areaSvg();
    const ticks = [
      ...svg.matchAll(
        /<text x="([\d.]+)" y="96" text-anchor="([a-z]+)" style="font-size:9\.5px">([^<]*)<\/text>/g,
      ),
    ].map((m) => [m[1], m[2]]);
    expect(ticks).toEqual([
      ["34.0", "start"],
      ["127.3", "middle"],
      ["220.7", "middle"],
      ["314.0", "end"],
    ]);
  });

  it("短跨度 x 轴刻度为 HH:mm", () => {
    const svg = areaSvg();
    const labels = [
      ...svg.matchAll(
        /<text x="[\d.]+" y="96" text-anchor="[a-z]+" style="font-size:9\.5px">([^<]*)<\/text>/g,
      ),
    ].map((m) => m[1]);
    expect(labels.every((label) => /^\d{2}:\d{2}$/.test(label))).toBe(true);
  });

  it.each([true, false])("dateOnly=%s 时两日跨度标签按对应粒度渲染", (dateOnly) => {
    const svg = areaSvg({
      samples: [
        { x: T0, y: 1 },
        { x: T0 + 2 * DAY, y: 2 },
      ],
      lo: 0,
      hi: 10,
      dateOnly,
    });
    const labels = [
      ...svg.matchAll(
        /<text x="[\d.]+" y="96" text-anchor="[a-z]+" style="font-size:9\.5px">([^<]*)<\/text>/g,
      ),
    ].map((m) => m[1]);
    const pattern = dateOnly ? /^\d{1,2}-\d{2}$/ : /^\d{1,2}-\d{2} \d{2}:\d{2}$/;
    expect(labels.length >= 2 && labels.every((label) => pattern.test(label))).toBe(true);
  });

  it("t1===t0 时跨度回落 60s 且 x 坐标重合", () => {
    const svg = areaSvg({
      samples: [
        { x: T0, y: 10 },
        { x: T0, y: 20 },
      ],
    });
    expect(svg).toContain(
      '<path d="M 34.0 77.0 C 34.0 75.8, 34.0 71.2, 34.0 70.0 L 34.0 84 L 34.0 84 Z" style="fill:#abc;fill-opacity:.13"/>',
    );
  });

  it("超过 300 点时降采样到 301 点路径并保留末点", () => {
    const samples = Array.from({ length: 350 }, (_, i) => ({
      x: T0 + i * MIN,
      y: i % 100,
    }));
    const svg = areaSvg({ samples });
    const strokePath = [...svg.matchAll(/<path d="([^"]*)" style="fill:none;/g)][0]?.[1] ?? "";
    expect((strokePath.match(/ C /g) ?? []).length).toBe(300);
    expect(svg).toContain('<circle cx="314.0" cy="49.7"');
  });
});

// ---------------------------------------------------------------- ADAPTER_UTILS

describe("ADAPTER_UTILS：适配器注入面接线", () => {
  it("字段集合完整且无多余键", () => {
    expect(Object.keys(ADAPTER_UTILS).sort()).toEqual([
      "dayKey",
      "downsample",
      "escAttr",
      "escHtml",
      "fin",
      "lastNDayKeys",
      "miniAreaSvg",
      "niceDomain",
      "resetTicks",
      "smoothPath",
      "timeTicks",
      "trendOf",
    ]);
  });

  it.each([
    ["miniAreaSvg", miniAreaSvg],
    ["fin", fin],
    ["dayKey", dayKey],
    ["lastNDayKeys", lastNDayKeys],
    ["escHtml", escHtml],
    ["escAttr", escAttr],
    ["niceDomain", niceDomain],
    ["trendOf", trendOf],
    ["timeTicks", timeTicks],
    ["resetTicks", resetTicks],
    ["downsample", downsample],
    ["smoothPath", smoothPath],
  ] as const)("ADAPTER_UTILS.%s 绑定同名实现", (field, impl) => {
    expect(ADAPTER_UTILS[field]).toBe(impl);
  });
});
