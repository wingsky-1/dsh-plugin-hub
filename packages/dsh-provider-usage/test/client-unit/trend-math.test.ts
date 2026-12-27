/**
 * dsh-provider-usage — 使用趋势纯函数单测（#503 M2.1）。
 *
 * 覆盖方案 §3.5 要求的客户端判定面：范围档位矩阵（粒度 × retentionDays）、
 * 月键标签、部分桶起点、nice 上界、Y 域口径（#589 桶堆叠合计）、
 * 空桶/部分桶的 SVG 形态断言。
 * 被测对象为 src/client/trend-math.ts 真实源码（client-unit 层直连源码导入；
 * trend.tsx 顶部 import react，node 测试环境不可直载）。i18n 未装配时回落
 * key 本体（shared/client/i18n.js 行为零变化），SVG 断言不依赖文案。
 * provider 名不受信——escHtml 注入面一并覆盖。
 *
 * 结构：原 `test(...)` 块 → 一个 describe，块内每条断言 → 一个 it；循环内的
 * 参数化断言按取值展开为多个 it。
 */
import { beforeEach, describe, expect, it } from "vitest";
import { bindLocale } from "../../../../shared/client/i18n.js";
import {
  fmtCompact,
  trendDelta,
  fmtAxisLabel,
  fmtBucketHuman,
  bucketStartKey,
  trendRangeOptions,
  trendDefaultRange,
  niceTicks,
  trendYTicks,
  seriesColor,
  stackedBarsSvg,
  stackedAreasSvg,
  dirStackId,
  dirDisplayLabel,
  dirNeedsScopeNote,
  trendRequestParams,
  isCaliberAvailable,
  trendRequestParamsFor,
  caliberResetsObject,
  CALIBERS,
  CHART_MIN_W,
  CHART_FALLBACK_W,
  chartGeom,
  donutSvg,
  sumPartsByProvider,
  activeDayCount,
  heatLevel,
  heatCells,
  composeShares,
  isDirMode,
} from "../../src/client/trend-math.ts";

// #633 分片 b2：i18n 未装配时 t() 回落 key 本体（shared/client/i18n.js 约定），
// 本文件所有未识别展示断言均以 key 字面为预期值（运行时装配后即「未识别」译文）。

describe("fmtCompact：紧凑档位与零 usage null 语义", () => {
  it('null → "-"', () => {
    expect(fmtCompact(null)).toBe("-");
  });

  it('NaN → "-"', () => {
    expect(fmtCompact(Number.NaN)).toBe("-");
  });

  it("1234 → 千分位", () => {
    expect(fmtCompact(1234)).toBe("1,234");
  });

  it("12300 → 12.3K", () => {
    expect(fmtCompact(12300)).toBe("12.3K");
  });

  it("4560000 → 4.6M", () => {
    expect(fmtCompact(4_560_000)).toBe("4.6M");
  });

  it("1200000000 → 1.2B", () => {
    expect(fmtCompact(1_200_000_000)).toBe("1.2B");
  });
});

describe("trendDelta：prevComplete=false 时环比不可比（#503 M2.1）", () => {
  it("prevComplete=false → null", () => {
    expect(trendDelta(100, 50, false)).toBeNull();
  });

  it("上升：+100.0%", () => {
    expect(trendDelta(100, 50, true)).toEqual({ text: "+100.0%", up: true, down: false });
  });

  it("下降：-50.0%", () => {
    expect(trendDelta(25, 50, true)).toEqual({ text: "-50.0%", up: false, down: true });
  });

  it("基准 null → null", () => {
    expect(trendDelta(100, null, true)).toBeNull();
  });

  it("基准 0 → null", () => {
    expect(trendDelta(100, 0, true)).toBeNull();
  });
});

describe("fmtAxisLabel：月键 YY-MM（修复 M2 slice(5) 丢年份），日/周 MM-DD", () => {
  it("2026-02 / month → 26-02", () => {
    expect(fmtAxisLabel("2026-02", "month")).toBe("26-02");
  });

  it("2025-12 / month → 25-12", () => {
    expect(fmtAxisLabel("2025-12", "month")).toBe("25-12");
  });

  it("2026-02-03 / day → 02-03", () => {
    expect(fmtAxisLabel("2026-02-03", "day")).toBe("02-03");
  });

  it("2026-02-02 / week → 02-02", () => {
    expect(fmtAxisLabel("2026-02-02", "week")).toBe("02-02");
  });
});

describe("bucketStartKey：桶起点（边缘判定基准）", () => {
  it("day 键即桶起点", () => {
    expect(bucketStartKey("2026-02-03", "day")).toBe("2026-02-03");
  });

  it("week 键即周一首日", () => {
    expect(bucketStartKey("2026-02-02", "week")).toBe("2026-02-02");
  });

  it("month 键 → 当月 1 日", () => {
    expect(bucketStartKey("2026-02", "month")).toBe("2026-02-01");
  });
});

describe("trendRangeOptions：按粒度×留存生成（桶数≠天数口径）", () => {
  // 默认留存 180 天：日档封顶 90；周 ≤⌈180/7⌉=26；月 ≤⌈180/30⌉=6
  it("day / 180 → [7, 30, 90]", () => {
    expect(trendRangeOptions("day", 180)).toEqual([7, 30, 90]);
  });

  it("week / 180 → [4, 13, 26]", () => {
    expect(trendRangeOptions("week", 180)).toEqual([4, 13, 26]);
  });

  it("month / 180 → [3, 6]（月 12 跨度 365 天 > 180 天留存，裁掉）", () => {
    expect(trendRangeOptions("month", 180)).toEqual([3, 6]);
  });

  it("留存 365 天：month → [3, 6, 12]", () => {
    expect(trendRangeOptions("month", 365)).toEqual([3, 6, 12]);
  });

  it("留存 365 天：day 仍封顶 90（可读性）", () => {
    expect(trendRangeOptions("day", 365)).toEqual([7, 30, 90]);
  });

  it("极小留存：day / 5 → 空档回退单档 [5]", () => {
    expect(trendRangeOptions("day", 5)).toEqual([5]);
  });

  it("极小留存：month / 10 → [1]", () => {
    expect(trendRangeOptions("month", 10)).toEqual([1]);
  });
});

describe("trendDefaultRange：默认档被留存裁掉时取最大可得档", () => {
  it("day / 180 → 30", () => {
    expect(trendDefaultRange("day", 180)).toBe(30);
  });

  it("week / 180 → 13", () => {
    expect(trendDefaultRange("week", 180)).toBe(13);
  });

  it("month / 180 → 6", () => {
    expect(trendDefaultRange("month", 180)).toBe(6);
  });

  it("week / 20 → 3（⌈20/7⌉=3，仅 [3] 可得）", () => {
    expect(trendDefaultRange("week", 20)).toBe(3);
  });
});

describe("niceTicks：按数据最大值动态推导步长与刻度序列（#503 M2.1 后续）", () => {
  // 零/异常输入：回退单刻度 [0,1]
  it("零输入 → 回退单刻度 [0,1]", () => {
    expect(niceTicks(0)).toEqual({ ticks: [0, 1], top: 1 });
  });

  // 792K → 步长 200K，顶格 800K 贴合数据（旧实现轴顶 1M，柱视觉只到 79%）
  it("792K → 顶格 800K 贴合数据", () => {
    expect(niceTicks(792_000).top).toBe(800_000);
  });

  it("792K → 刻度 [0, 200K, 400K, 600K, 800K]", () => {
    expect(niceTicks(792_000).ticks).toEqual([0, 200_000, 400_000, 600_000, 800_000]);
  });

  // 1.7M → 步长 500K，顶格 2M（5 条）
  it("1.7M → 顶格 2M", () => {
    expect(niceTicks(1_700_000).top).toBe(2_000_000);
  });

  it("1.7M → 刻度 [0, 500K, 1M, 1.5M, 2M]", () => {
    expect(niceTicks(1_700_000).ticks).toEqual([0, 500_000, 1_000_000, 1_500_000, 2_000_000]);
  });

  // 2.5 步长：12.3K → 2.5K 步长，顶格 12.5K
  it("12.3K → 2.5K 步长，顶格 12.5K", () => {
    expect(niceTicks(12_300).ticks).toEqual([0, 2_500, 5_000, 7_500, 10_000, 12_500]);
  });

  // 小数值：45 → 步长 10，顶格 50
  it("小数值 45 → 步长 10，顶格 50", () => {
    expect(niceTicks(45).ticks).toEqual([0, 10, 20, 30, 40, 50]);
  });

  // 顶格必 ≥ 数据最大值
  for (const v of [7, 999, 123_456, 9_999_999]) {
    it(`top >= maxV ${v}`, () => {
      const { top } = niceTicks(v);
      expect(top >= v).toBeTruthy();
    });

    it(`niceTicks(${v})：末刻度=顶格`, () => {
      const { ticks, top } = niceTicks(v);
      expect(ticks[ticks.length - 1]).toBe(top);
    });

    it(`niceTicks(${v})：首刻度=0`, () => {
      const { ticks } = niceTicks(v);
      expect(ticks[0]).toBe(0);
    });
  }
});

describe("trendYTicks：Y 域口径 = 桶堆叠合计 point.total（#589，#571 遗留）", () => {
  // 多段桶：单段最大 600K、桶合计 1.1M（= 汇总卡「峰值」）——旧单段口径轴顶 600K，
  // 堆叠柱顶溢出绘图区；正确口径轴顶 1.25M ≥ 峰值
  let a: ReturnType<typeof trendYTicks>;
  beforeEach(() => {
    a = trendYTicks([{ total: 1_100_000 }, { total: 600_000 }]);
  });

  it("桶合计 1.1M → 轴顶 1.25M", () => {
    expect(a.top).toBe(1_250_000);
  });

  it("轴顶 ≥ 峰值 1.1M", () => {
    expect(a.top >= 1_100_000).toBeTruthy();
  });

  it("与旧单段口径区分（回归护栏）", () => {
    expect(a.top).not.toBe(niceTicks(600_000).top);
  });

  it("单段桶场景与 niceTicks 直推一致", () => {
    // 单段桶场景与 niceTicks 直推一致（无堆叠时不改变 #571 已修的步长行为）
    expect(trendYTicks([{ total: 792_000 }])).toEqual(niceTicks(792_000));
  });

  it("全 null series → 回退单刻度 [0,1]", () => {
    expect(trendYTicks([{ total: null }, { total: null }])).toEqual({ ticks: [0, 1], top: 1 });
  });

  it("空窗口 → 回退单刻度 [0,1]", () => {
    expect(trendYTicks([])).toEqual({ ticks: [0, 1], top: 1 });
  });

  // 顶格 ≥ 每桶合计（任意数据形状）
  for (const v of [792_000, 1_700_000, 12_300]) {
    it(`top >= 桶合计 ${v}`, () => {
      const { top } = trendYTicks([{ total: v }, { total: v / 2 }, { total: null }]);
      expect(top >= v).toBeTruthy();
    });
  }
});

describe("seriesColor：跨调用稳定", () => {
  it("同名 → 同色（跨调用稳定）", () => {
    expect(seriesColor("deepseek")).toBe(seriesColor("deepseek"));
  });

  it("不同名 → 不同色", () => {
    expect(seriesColor("a")).not.toBe(seriesColor("b"));
  });
});

describe("stackedBarsSvg：空桶虚位 / 部分桶描边 / data-bucket 委托锚点", () => {
  const bars = [
    { key: "2026-02-01", segs: [], visibleTotal: null, none: true, mark: null },
    {
      key: "2026-02-02",
      segs: [{ id: "p1", value: 100 }],
      visibleTotal: 100,
      none: false,
      mark: "edge" as const,
    },
    {
      key: "2026-02-03",
      segs: [
        { id: "p1", value: 60 },
        { id: "p2", value: 40 },
      ],
      visibleTotal: 100,
      none: false,
      mark: "ongoing" as const,
    },
  ];
  let svg = "";
  beforeEach(() => {
    svg = stackedBarsSvg({ bars, gran: "day", ticks: niceTicks(100).ticks, width: 480 });
  });

  it("每桶带 data-bucket 委托锚点", () => {
    expect(svg.includes('data-bucket="0"') && svg.includes('data-bucket="2"')).toBeTruthy();
  });

  it("进行中桶警示虚线", () => {
    expect(svg.includes("stroke-dasharray:3 2")).toBeTruthy();
  });

  it("边缘桶灰点线", () => {
    expect(svg.includes("stroke-dasharray:1.5 2.5")).toBeTruthy();
  });

  it("X 轴日键 MM-DD", () => {
    expect(svg.includes("26-02") || svg.includes("02-0")).toBeTruthy();
  });

  it("空桶虚位渲染", () => {
    // 空桶虚位（fill-opacity .45 的细条）存在
    expect(svg.includes("fill-opacity:.45")).toBeTruthy();
  });
});

describe("stackedAreasSvg：连续段 / null 桶断开 / 命中区同构", () => {
  const bars = [
    { key: "2026-01", segs: [{ id: "p1", value: 30 }], visibleTotal: 30, none: false, mark: null },
    { key: "2026-02", segs: [], visibleTotal: null, none: true, mark: null }, // p1 断开点
    {
      key: "2026-03",
      segs: [
        { id: "p1", value: 50 },
        { id: "p2", value: 20 },
      ],
      visibleTotal: 70,
      none: false,
      mark: null,
    },
  ];
  let svg = "";
  beforeEach(() => {
    svg = stackedAreasSvg({
      bars,
      gran: "month",
      ticks: niceTicks(70).ticks,
      stackOrder: ["p1", "p2"],
      width: 480,
    });
  });

  it("p1 两段 + p1 一段 = 3 条 path（null 桶断开）", () => {
    expect(svg.match(/<path /g)?.length).toBe(3);
  });

  it("面积模式同样有整列命中区", () => {
    expect(svg.includes('data-bucket="1"')).toBeTruthy();
  });

  it("月键 YY-MM 标签", () => {
    expect(svg.includes("26-01") && svg.includes("26-03")).toBeTruthy();
  });
});

describe("A2 峰值桶图上标注（取代原「峰值桶」汇总卡）", () => {
  const bars = [
    {
      key: "2026-02-01",
      segs: [{ id: "p1", value: 10 }],
      visibleTotal: 10,
      none: false,
      mark: null,
    },
    {
      key: "2026-02-02",
      segs: [{ id: "p1", value: 90 }],
      visibleTotal: 90,
      none: false,
      mark: null,
    },
  ];
  let ticks: number[];
  beforeEach(() => {
    ticks = niceTicks(100).ticks;
  });

  it("给定峰值下标时图上出现三角标 + 桶键文字", () => {
    const svg = stackedBarsSvg({
      bars,
      gran: "day",
      ticks,
      width: 480,
      peakIndex: 1,
      peakKey: "2026-02-02",
    });
    expect(svg.includes('<path d="M')).toBe(true);
    expect(svg.includes("02-02")).toBe(true);
  });

  it("峰值标注是装饰（aria-hidden），语义仍由 tooltip / 详情块承担", () => {
    const svg = stackedBarsSvg({
      bars,
      gran: "day",
      ticks,
      width: 480,
      peakIndex: 1,
      peakKey: "2026-02-02",
    });
    expect(svg).toMatch(/<g aria-hidden="true"[^>]*style="pointer-events:none"/);
  });

  it("未给峰值（index < 0）时不画标注", () => {
    const svg = stackedBarsSvg({
      bars,
      gran: "day",
      ticks,
      width: 480,
      peakIndex: -1,
      peakKey: null,
    });
    expect(svg).not.toMatch(/<g aria-hidden="true"/);
  });

  it("面积形态同样支持峰值标注", () => {
    const svg = stackedAreasSvg({
      bars,
      gran: "day",
      ticks,
      stackOrder: ["p1"],
      width: 480,
      peakIndex: 1,
      peakKey: "2026-02-02",
    });
    expect(svg.includes("02-02")).toBe(true);
  });
});

describe("C-1 SVG 外壳：显式 px 宽高（1:1 像素映射，无 height:auto 等比缩放）", () => {
  const bars = [
    {
      key: "2026-02-01",
      segs: [{ id: "p1", value: 10 }],
      visibleTotal: 10,
      none: false,
      mark: null,
    },
  ];
  let ticks: number[];
  beforeEach(() => {
    ticks = niceTicks(10).ticks;
  });

  it("viewBox 宽度 = 实测容器宽", () => {
    const svg = stackedBarsSvg({ bars, gran: "day", ticks, width: 372 });
    expect(svg).toContain('viewBox="0 0 372 190"');
  });

  it("样式带显式 px 宽高（不再依赖 height:auto 等比缩放）", () => {
    const svg = stackedBarsSvg({ bars, gran: "day", ticks, width: 372 });
    expect(svg).toContain("width:372px");
    expect(svg).toContain("height:190px");
  });

  it("样式不再声明 height:auto（等比缩放依赖已移除）", () => {
    const svg = stackedBarsSvg({ bars, gran: "day", ticks, width: 372 });
    expect(svg.includes("height:auto")).toBe(false);
  });

  it("窄容器（如实测 56px）下轴字仍是 10px 真实像素（不被缩到 0.9px）", () => {
    const svg = stackedBarsSvg({ bars, gran: "day", ticks, width: 56 });
    expect(svg).toContain("font-size:10px");
  });
});

describe("SVG 注入面：受信外文本不进 SVG（M2 的 <title> 注入面在 M2.1 已移除）", () => {
  // M2.1 的 SVG 内没有任何段 id/明细文本（id 仅哈希取色；明细走 React tooltip 文本节点自动转义）
  const evil = "<img src=x onerror=alert(1)>";
  const bars = [
    {
      key: "2026-02-01",
      segs: [{ id: evil, value: 10 }],
      visibleTotal: 10,
      none: false,
      mark: null,
    },
  ];
  let svg = "";
  let areaSvg = "";
  beforeEach(() => {
    svg = stackedBarsSvg({ bars, gran: "day", ticks: niceTicks(10).ticks, width: 480 });
    areaSvg = stackedAreasSvg({
      bars,
      gran: "day",
      ticks: niceTicks(10).ticks,
      stackOrder: [evil],
      width: 480,
    });
  });

  it("恶意段 id 不以任何形态进 SVG", () => {
    expect(svg.includes("<img")).toBeFalsy();
  });

  it("事件属性 payload 不存在", () => {
    expect(svg.includes("onerror")).toBeFalsy();
  });

  it("面积图同构", () => {
    expect(!areaSvg.includes("<img") && !areaSvg.includes("onerror")).toBeTruthy();
  });
});

// ---------------------------------------------------------------- #633 分片 b2 B2/B3：目录维度客户端防御（dirStackId / dirDisplayLabel / dirNeedsScopeNote）

describe("#633 B3 dirStackId：异常目录值防御归未识别桶（不渲染空标签）", () => {
  it("未识别桶键原样", () => {
    expect(dirStackId("(unidentified)")).toBe("(unidentified)");
  });

  it("具名目录原样", () => {
    expect(dirStackId("dsh-plugin-hub")).toBe("dsh-plugin-hub");
  });

  it("null 归未识别", () => {
    expect(dirStackId(null)).toBe("(unidentified)");
  });

  it("undefined 归未识别", () => {
    expect(dirStackId(undefined)).toBe("(unidentified)");
  });

  it("非字符串归未识别", () => {
    expect(dirStackId(42)).toBe("(unidentified)");
  });

  it("空串归未识别（杜绝空标签）", () => {
    expect(dirStackId("")).toBe("(unidentified)");
  });

  it("纯空白串键保留（id 唯一性；展示层经 dirDisplayLabel 归未识别）", () => {
    expect(dirStackId("   ")).toBe("   ");
  });
});

describe("#633 B3 dirDisplayLabel：控制字符剥除 + 空值回退未识别展示", () => {
  it("具名目录原样展示", () => {
    expect(dirDisplayLabel("proj")).toBe("proj");
  });

  it("C0 控制字符剥除（DOM 不出现控制字符）", () => {
    expect(dirDisplayLabel("pro\u0007ject")).toBe("project");
  });

  it("C1 控制字符剥除", () => {
    expect(dirDisplayLabel("pro\u009bject")).toBe("project");
  });

  it("多控制字符混合剥除", () => {
    expect(dirDisplayLabel("a\u001fb\u007fc")).toBe("abc");
  });

  it("空串 → 未识别展示（不得渲染空标签）", () => {
    expect(dirDisplayLabel("")).toBe("trendDirUnidentified");
  });

  it("剥后为空 → 未识别展示", () => {
    expect(dirDisplayLabel("\u0007\u001f")).toBe("trendDirUnidentified");
  });

  it("纯空白 → 未识别展示", () => {
    expect(dirDisplayLabel("   ")).toBe("trendDirUnidentified");
  });

  it("null → 未识别展示", () => {
    expect(dirDisplayLabel(null)).toBe("trendDirUnidentified");
  });

  it("undefined → 未识别展示", () => {
    expect(dirDisplayLabel(undefined)).toBe("trendDirUnidentified");
  });
});

describe("#633 B2 dirDisplayLabel：未识别桶恒有标签 + dirNeedsScopeNote 口径注明", () => {
  it("未识别桶 → 「未识别」人话（恒出现为有标签条目，不空串不消失）", () => {
    expect(dirDisplayLabel("(unidentified)")).toBe("trendDirUnidentified");
  });

  it("未识别桶注明口径（title=无目录信息的会话）", () => {
    expect(dirNeedsScopeNote("(unidentified)")).toBe(true);
  });

  it("具名目录不带口径注释", () => {
    expect(dirNeedsScopeNote("dsh-plugin-hub")).toBe(false);
  });

  it("异常空值同归未识别 → 注明口径", () => {
    expect(dirNeedsScopeNote("")).toBe(true);
  });

  it("null 同上", () => {
    expect(dirNeedsScopeNote(null)).toBe(true);
  });
});

describe("#633 B2/B3 展示语义与值语义分离：dirStackId 与 dirDisplayLabel 组合行为", () => {
  // 筛选值/图例 id 用原始键（dirStackId）；展示文本用 dirDisplayLabel——
  // 未识别桶筛选参数仍传 "(unidentified)"（宿主桶键），UI 呈现「未识别」。
  let key: string;
  beforeEach(() => {
    key = dirStackId(null);
  });
  // 超长目录名（B3 >80 字符）：展示层不截断（宿主出口已按 C2 口径 basename+截断；
  // 客户端防御仅剥控制字符与空值回退——不截断不暗中合并目录桶，与宿主数据层一致）
  const long = "d".repeat(120);

  it("值语义：null 归未识别桶键（筛选参数可直达宿主）", () => {
    expect(key).toBe("(unidentified)");
  });

  it("展示语义：同键呈现「未识别」", () => {
    expect(dirDisplayLabel(key)).toBe("trendDirUnidentified");
  });

  it("超长键原样展示（不截断不合并，宿主出口负责口径）", () => {
    expect(dirDisplayLabel(long)).toBe(long);
  });

  it("超长键值语义原样（独立目录桶，不并入未识别）", () => {
    expect(dirStackId(long)).toBe(long);
  });
});

// ---------------------------------------------------------------- #633 复核闸 P0：请求参数三态互斥与两维控件可见性

describe("#633 P0 trendRequestParams：默认面 = byDir=1 且无 dir/provider（B1 入口可达）", () => {
  let p: URLSearchParams;
  beforeEach(() => {
    p = trendRequestParams("day", "total", 30, "", false, "", 30);
  });

  it('默认（provider=""、dirFilter=""）→ byDir=1 全目录拆段面', () => {
    expect(p.get("byDir")).toBe("1");
  });

  it("默认面不带 dir", () => {
    expect(p.get("dir")).toBeNull();
  });

  it("默认面不带 provider", () => {
    expect(p.get("provider")).toBeNull();
  });

  it("默认面不带 byModel", () => {
    expect(p.get("byModel")).toBeNull();
  });

  it("基础参数 granularity 原样", () => {
    expect(p.get("granularity")).toBe("day");
  });

  it("基础参数 metric 原样", () => {
    expect(p.get("metric")).toBe("total");
  });

  it("基础参数 n = 生效档位", () => {
    expect(p.get("n")).toBe("30");
  });
});

describe("#633 P0 trendRequestParams：adapter 过滤面 = 纯 provider 参数（零目录参数）", () => {
  let p: URLSearchParams;
  let pm: URLSearchParams;
  beforeEach(() => {
    p = trendRequestParams("day", "total", 30, "p1", false, "", 30);
    // byModel 细分同属 adapter 面：同样零目录参数
    pm = trendRequestParams("week", "calls", 13, "p1", true, "", 13);
  });

  it("provider=p1 请求带 provider", () => {
    expect(p.get("provider")).toBe("p1");
  });

  it("adapter 面无 byDir（修复前恒带 byDir=1 交叉）", () => {
    expect(p.get("byDir")).toBeNull();
  });

  it("adapter 面无 dir（交叉面必空 → 参数层杜绝）", () => {
    expect(p.get("dir")).toBeNull();
  });

  it("byModel 细分参数正常携带", () => {
    expect(pm.get("byModel")).toBe("1");
  });

  it("byModel 面带 provider", () => {
    expect(pm.get("provider")).toBe("p1");
  });

  it("byModel 面（adapter 过滤）同样无 byDir", () => {
    expect(pm.get("byDir")).toBeNull();
  });

  it("byModel 面同样无 dir", () => {
    expect(pm.get("dir")).toBeNull();
  });
});

describe("#633 P0 trendRequestParams：目录过滤面 = dir=<键>（无 byDir 无 provider）", () => {
  let p: URLSearchParams;
  beforeEach(() => {
    p = trendRequestParams("day", "total", 30, "", false, "proj", 30);
  });

  it("dirFilter=proj → dir=proj 过滤面", () => {
    expect(p.get("dir")).toBe("proj");
  });

  it("过滤面不再发 byDir=1（三态互斥）", () => {
    expect(p.get("byDir")).toBeNull();
  });

  it("目录面无 provider 参数（目录数据无 provider 维度）", () => {
    expect(p.get("provider")).toBeNull();
  });
});

describe("#633 P0 trendRequestParams：未识别桶键同为合法过滤值（B2 口径）", () => {
  let p: URLSearchParams;
  beforeEach(() => {
    p = trendRequestParams("day", "total", 30, "", false, "(unidentified)", 30);
  });

  it("未识别桶键直传 dir（宿主桶键合法过滤值）", () => {
    expect(p.get("dir")).toBe("(unidentified)");
  });

  it("过滤面无 byDir", () => {
    expect(p.get("byDir")).toBeNull();
  });
});

describe("A1 统计口径：目录/适配器可选、模型 disabled（不许画点了就空的格子）", () => {
  it("口径恒为三值，顺序即视觉顺序", () => {
    expect([...CALIBERS]).toEqual(["dir", "provider", "model"]);
  });

  it("目录口径可选", () => {
    expect(isCaliberAvailable("dir")).toBe(true);
  });

  it("适配器口径可选（维护者要求保留提供商选择能力，PR#1059）", () => {
    expect(isCaliberAvailable("provider")).toBe(true);
  });

  it("模型口径恒不可选（宿主 dirStacked 面忽略 byModel）", () => {
    expect(isCaliberAvailable("model")).toBe(false);
  });
});

describe("A1 trendRequestParamsFor：口径到请求面映射（三面互斥）", () => {
  it("目录口径 + 无对象 → byDir=1 全目录拆段面", () => {
    const p = trendRequestParamsFor("dir", "day", "total", 30, "");
    expect(p.get("byDir")).toBe("1");
    expect(p.get("dir")).toBeNull();
    expect(p.get("provider")).toBeNull();
  });

  it("目录口径 + 有对象 → dir=<键> 过滤面（不发 byDir）", () => {
    const p = trendRequestParamsFor("dir", "day", "total", 30, "proj");
    expect(p.get("dir")).toBe("proj");
    expect(p.get("byDir")).toBeNull();
    expect(p.get("provider")).toBeNull();
  });

  it("适配器口径 + 无对象 → 零目录参数（provider 面全集）", () => {
    const p = trendRequestParamsFor("provider", "day", "total", 30, "");
    expect(p.get("byDir")).toBeNull();
    expect(p.get("dir")).toBeNull();
    expect(p.get("provider")).toBeNull();
  });

  it("适配器口径 + 有对象 → provider=<名>（零目录参数）", () => {
    const p = trendRequestParamsFor("provider", "week", "calls", 13, "p1");
    expect(p.get("provider")).toBe("p1");
    expect(p.get("byDir")).toBeNull();
    expect(p.get("dir")).toBeNull();
  });

  it("模型口径（不可选）落到 provider 面，不发 byModel", () => {
    const p = trendRequestParamsFor("model", "day", "total", 30, "");
    expect(p.get("byModel")).toBeNull();
    expect(p.get("byDir")).toBeNull();
  });

  it("任一口径都不发 byModel（唯一用得到它的模型口径不可选）", () => {
    for (const c of ["dir", "provider", "model"] as const) {
      expect(trendRequestParamsFor(c, "day", "total", 30, "x").get("byModel")).toBeNull();
    }
  });

  it("基础参数 granularity / metric / n 原样", () => {
    const p = trendRequestParamsFor("dir", "month", "output", 6, "");
    expect(p.get("granularity")).toBe("month");
    expect(p.get("metric")).toBe("output");
    expect(p.get("n")).toBe("6");
  });
});

describe("A1 caliberResetsObject：切换口径时对象筛选不静默清零（可撤销）", () => {
  it("同口径内不重置", () => {
    expect(caliberResetsObject("dir", "dir", "proj", () => true)).toBe(false);
  });

  it("空对象不重置（无筛选可清）", () => {
    expect(caliberResetsObject("dir", "provider", "", () => false)).toBe(false);
  });

  it("跨口径且目标候选集不含该值 → 需重置（调用点据此给撤销提示）", () => {
    expect(caliberResetsObject("dir", "provider", "proj", () => false)).toBe(true);
  });

  it("跨口径但目标候选集含同名对象 → 保留，不打扰用户", () => {
    expect(caliberResetsObject("dir", "provider", "proj", (v: string) => v === "proj")).toBe(false);
  });
});

describe("C-1 chartGeom：viewBox 1 user unit = 1 CSS px（不再等比缩放）", () => {
  it("宽度取实测容器宽，不写死 560", () => {
    expect(chartGeom(320, [0, 10]).W).toBe(320);
  });

  it("实测宽低于下限时 clamp 到 CHART_MIN_W", () => {
    expect(chartGeom(10, [0, 10]).W).toBe(CHART_MIN_W);
  });

  it("未测量（宽 <= 0）同样 clamp，不产出负绘图区", () => {
    const g = chartGeom(0, [0, 10]);
    expect(g.W).toBe(CHART_MIN_W);
    expect(g.plotW).toBeGreaterThan(0);
  });

  it("左边距随最长 Y 标签自适应（长标签 → 左边距更大）", () => {
    const narrow = chartGeom(480, [0, 10]);
    const wide = chartGeom(480, [0, 1234567]);
    expect(wide.pl).toBeGreaterThan(narrow.pl);
  });

  it("左边距有下限（短标签也不贴死轴线）", () => {
    expect(chartGeom(480, [0, 1]).pl).toBeGreaterThanOrEqual(22);
  });

  it("绘图区宽 = 容器宽 - 左 - 右", () => {
    const g = chartGeom(480, [0, 10]);
    expect(g.plotW).toBe(g.W - g.pl - g.pr);
  });

  it("窄容器降级阈值 240px（实测宿主 375px 弹窗把内容列压到 56px）", () => {
    expect(CHART_FALLBACK_W).toBe(240);
  });
});

// #940 B2-1：用量页纯函数（donut/热力/分担；宿主名不受信，转义一并覆盖）
describe("donutSvg：分段环与空态", () => {
  it("空扇区只画 track", () => {
    const svg = donutSvg([], 120);
    expect(svg.includes("<title>")).toBe(false);
    expect(svg.includes('viewBox="0 0 120 120"')).toBe(true);
  });
  it("全零扇区只画 track", () => {
    const svg = donutSvg([{ label: "a", value: 0, color: "#fff" }], 120);
    expect(svg.includes("<title>")).toBe(false);
  });
  it("两扇占比 3:1 进 title", () => {
    const svg = donutSvg([
      { label: "a", value: 3, color: "#111" },
      { label: "b", value: 1, color: "#222" },
    ]);
    expect(svg.includes("75.0%")).toBe(true);
    expect(svg.includes("25.0%")).toBe(true);
  });
  it("label 进 title 前转义（XSS 面）", () => {
    const svg = donutSvg([{ label: "<img src=x onerror=alert(1)>", value: 1, color: "#111" }]);
    expect(svg.includes("<img")).toBe(false);
    expect(svg.includes("&lt;img")).toBe(true);
  });
  it("负值按零处理（不画弧）", () => {
    const svg = donutSvg([{ label: "a", value: -5, color: "#111" }]);
    expect(svg.includes("<title>")).toBe(false);
  });
});

describe("sumPartsByProvider：窗口分担", () => {
  it("跨桶累加并降序", () => {
    const sums = sumPartsByProvider([
      {
        key: "2026-09-20",
        total: 10,
        parts: [
          { provider: "b", value: 4 },
          { provider: "a", value: 6 },
        ],
      },
      {
        key: "2026-09-21",
        total: 5,
        parts: [
          { provider: "b", value: 5 },
          { provider: "a", value: null },
        ],
      },
    ]);
    expect(sums).toEqual([
      { provider: "b", value: 9 },
      { provider: "a", value: 6 },
    ]);
  });
  it("null/非正/空名跳过", () => {
    const sums = sumPartsByProvider([
      {
        key: "d",
        total: null,
        parts: [
          { provider: "", value: 9 },
          { provider: "a", value: 0 },
          { provider: "b", value: -3 },
        ],
      },
    ]);
    expect(sums).toEqual([]);
  });
});

describe("activeDayCount：有数天", () => {
  it("null 不计", () => {
    expect(
      activeDayCount([
        { key: "a", total: 1, parts: [] },
        { key: "b", total: null, parts: [] },
      ]),
    ).toBe(1);
  });
});

describe("heatLevel：相对五档", () => {
  it("null 与非正 max 全 0", () => {
    expect(heatLevel(null, 100)).toBe(0);
    expect(heatLevel(50, 0)).toBe(0);
    expect(heatLevel(0, 100)).toBe(0);
  });
  it("边界 0.24/0.25/0.5/0.75", () => {
    expect(heatLevel(24, 100)).toBe(1);
    expect(heatLevel(25, 100)).toBe(2);
    expect(heatLevel(50, 100)).toBe(3);
    expect(heatLevel(75, 100)).toBe(4);
    expect(heatLevel(100, 100)).toBe(4);
  });
});

describe("heatCells：尾部截取与归一", () => {
  it("取尾 N 天并按窗口 max 定档", () => {
    const cells = heatCells(
      [
        { key: "d1", total: 10, parts: [] },
        { key: "d2", total: null, parts: [] },
        { key: "d3", total: 40, parts: [] },
      ],
      2,
    );
    type Cell = { key: string; total: number | null; level: number };
    expect(cells.map((c: Cell) => c.key)).toEqual(["d2", "d3"]);
    expect(cells.map((c: Cell) => c.level)).toEqual([0, 4]);
  });
  it("不足 N 全取", () => {
    expect(heatCells([{ key: "d1", total: 5, parts: [] }], 180).length).toBe(1);
  });
});
describe("composeShares：Top3 分担行", () => {
  it("空窗口返回空串", () => {
    expect(composeShares([])).toBe("");
    expect(composeShares([{ key: "d", total: null, parts: [] }])).toBe("");
  });
  it("Top3 占比行", () => {
    const line = composeShares([
      {
        key: "d",
        total: 100,
        parts: [
          { provider: "a", value: 50 },
          { provider: "b", value: 30 },
          { provider: "c", value: 20 },
        ],
      },
    ]);
    expect(line).toBe("a 50% · b 30% · c 20%");
  });
});
describe("isDirMode：目录维度生效判定", () => {
  it("空数据恒假", () => {
    expect(isDirMode(null, "")).toBe(false);
    expect(isDirMode(null, "proj")).toBe(false);
  });
  it("三源任一真即真", () => {
    expect(isDirMode({ byDir: true }, "")).toBe(true);
    expect(isDirMode({}, "proj")).toBe(true);
    expect(isDirMode({ dirs: [{ dir: "a" }] }, "")).toBe(true);
  });
  it("provider 面全空即假", () => {
    expect(isDirMode({}, "")).toBe(false);
    expect(isDirMode({ dirs: [] }, "")).toBe(false);
  });
});

describe("fmtCompact：K/M/B 档位阈值边界与负数/无穷", () => {
  it("1e4 边界：9999 走千分位，10000 进 K 档", () => {
    expect(fmtCompact(9_999)).toBe("9,999");
    expect(fmtCompact(10_000)).toBe("10.0K");
  });

  it("1e6/1e7 边界：999999 仍按 K，1e6 进 M，1e7 去小数", () => {
    expect(fmtCompact(999_999)).toBe("1000.0K");
    expect(fmtCompact(1_000_000)).toBe("1.0M");
    expect(fmtCompact(9_999_999)).toBe("10.0M");
    expect(fmtCompact(10_000_000)).toBe("10M");
  });

  it("1e9/1e10 边界：1e9 进 B 保一位，1e10 去小数", () => {
    expect(fmtCompact(999_999_999)).toBe("1000M");
    expect(fmtCompact(1_000_000_000)).toBe("1.0B");
    expect(fmtCompact(9_999_999_999)).toBe("10.0B");
    expect(fmtCompact(10_000_000_000)).toBe("10B");
    expect(fmtCompact(12_000_000_000)).toBe("12B");
  });

  it("负数按绝对值分档并保留负号", () => {
    expect(fmtCompact(-1_500)).toBe("-1,500");
    expect(fmtCompact(-1_200_000_000)).toBe("-1.2B");
    expect(fmtCompact(-10_000_000_000)).toBe("-10B");
  });

  it("±Infinity 回落占位符（不产生 Infinity 文本）", () => {
    expect(fmtCompact(Number.POSITIVE_INFINITY)).toBe("-");
    expect(fmtCompact(Number.NEGATIVE_INFINITY)).toBe("-");
  });
});

describe("trendDelta：默认基准完整、零变化与负基准", () => {
  it("省略第三参默认可比（prevComplete=true）", () => {
    expect(trendDelta(100, 50)).toEqual({ text: "+100.0%", up: true, down: false });
  });

  it("零变化：+0.0% 且 up/down 皆为 false（不误报涨跌）", () => {
    expect(trendDelta(100, 100)).toEqual({ text: "+0.0%", up: false, down: false });
  });

  it("当期 null 时不给环比", () => {
    expect(trendDelta(null, 50, true)).toBeNull();
  });

  it("负基准用绝对值作分母", () => {
    expect(trendDelta(0, -50, true)).toEqual({ text: "+100.0%", up: true, down: false });
    expect(trendDelta(-25, -50, true)).toEqual({ text: "+50.0%", up: true, down: false });
  });
});

describe("fmtBucketHuman：月/周/日人话化与参数", () => {
  beforeEach(() => {
    bindLocale(
      {
        bind:
          () =>
          (key: string, params?: Record<string, unknown>): string => {
            if (params === undefined) return key;
            const details = Object.entries(params)
              .map(([name, value]) => `${name}=${String(value)}`)
              .join(",");
            return `${key}:${details}`;
          },
      },
      "providerUsage",
    );
  });

  it("月键：年 + 去前导零月份", () => {
    expect(fmtBucketHuman("2026-09", "month")).toBe("trendPeakMonth:y=2026,m=9");
    expect(fmtBucketHuman("2025-12", "month")).toBe("trendPeakMonth:y=2025,m=12");
  });

  it("日键：MM-DD", () => {
    expect(fmtBucketHuman("2026-09-21", "day")).toBe("trendPeakDay:day=09-21");
  });

  it("周键：MM-DD 走周文案", () => {
    expect(fmtBucketHuman("2026-09-21", "week")).toBe("trendPeakWeek:day=09-21");
  });
});

describe("trendRangeOptions / trendDefaultRange：更细的留存裁剪边界", () => {
  it("day 留存 30 含 30；留存 29 裁掉 30；留存 6.9 向下取整回退单档", () => {
    expect(trendRangeOptions("day", 30)).toEqual([7, 30]);
    expect(trendRangeOptions("day", 29)).toEqual([7]);
    expect(trendRangeOptions("day", 6.9)).toEqual([6]);
  });

  it("week 留存不足 4 周回退单档；2 个月起出现 4 周档", () => {
    expect(trendRangeOptions("week", 27)).toEqual([4]);
    expect(trendRangeOptions("week", 20)).toEqual([3]);
    expect(trendRangeOptions("week", 91)).toEqual([4, 13]);
  });

  it("month 档位按 ceil(retention/30) 裁剪", () => {
    expect(trendRangeOptions("month", 89)).toEqual([3]);
    expect(trendRangeOptions("month", 180)).toEqual([3, 6]);
    expect(trendRangeOptions("month", 330)).toEqual([3, 6]);
    expect(trendRangeOptions("month", 359)).toEqual([3, 6, 12]);
  });

  it("留存下限为 1 天（0/负数/小数不产生 0/负档位）", () => {
    expect(trendRangeOptions("day", 0)).toEqual([1]);
    expect(trendRangeOptions("week", -5)).toEqual([1]);
    expect(trendRangeOptions("month", 0.5)).toEqual([1]);
  });

  it("默认档被裁掉时取最大可得档", () => {
    expect(trendDefaultRange("day", 10)).toBe(7);
    expect(trendDefaultRange("month", 100)).toBe(3);
    expect(trendDefaultRange("month", 10)).toBe(1);
  });
});

describe("niceTicks：1/2/2.5/5 步长档位边界与非法输入", () => {
  it("norm=1（50）→ 步长 10", () => {
    expect(niceTicks(50)).toEqual({
      ticks: [0, 10, 20, 30, 40, 50],
      top: 50,
    });
  });

  it("norm=2（100）→ 步长 20", () => {
    expect(niceTicks(100)).toEqual({
      ticks: [0, 20, 40, 60, 80, 100],
      top: 100,
    });
  });

  it("norm=2.5（125）→ 步长 25", () => {
    expect(niceTicks(125)).toEqual({
      ticks: [0, 25, 50, 75, 100, 125],
      top: 125,
    });
  });

  it("norm=5（250）→ 步长 50", () => {
    expect(niceTicks(250)).toEqual({
      ticks: [0, 50, 100, 150, 200, 250],
      top: 250,
    });
  });

  it("norm 落在 2.5~5 之间（150）→ 步长 50", () => {
    expect(niceTicks(150)).toEqual({
      ticks: [0, 50, 100, 150],
      top: 150,
    });
  });

  it("norm > 5（350）→ 步长 100", () => {
    expect(niceTicks(350)).toEqual({
      ticks: [0, 100, 200, 300, 400],
      top: 400,
    });
  });

  it("负值 / Infinity / -Infinity 均回退单档", () => {
    expect(niceTicks(-10)).toEqual({ ticks: [0, 1], top: 1 });
    expect(niceTicks(Number.POSITIVE_INFINITY)).toEqual({ ticks: [0, 1], top: 1 });
    expect(niceTicks(Number.NEGATIVE_INFINITY)).toEqual({ ticks: [0, 1], top: 1 });
  });
});

describe("trendYTicks：负值/零与后出现更大值", () => {
  it("仅负值与 null/零 → 回退单刻度", () => {
    expect(trendYTicks([{ total: -5 }, { total: null }, { total: 0 }])).toEqual({
      ticks: [0, 1],
      top: 1,
    });
  });

  it("最大值在序列后段时更新上界", () => {
    expect(trendYTicks([{ total: 10 }, { total: 50 }])).toEqual({
      ticks: [0, 10, 20, 30, 40, 50],
      top: 50,
    });
  });
});

describe("stackedBarsSvg / stackedAreasSvg：空输入、无数据与轴标签抽稀/峰值标记边界", () => {
  it("空 bars 一律返回空串（两形态）", () => {
    expect(stackedBarsSvg({ bars: [], gran: "day", ticks: [0, 1], width: 480 })).toBe("");
    expect(
      stackedAreasSvg({
        bars: [],
        gran: "day",
        ticks: [0, 1],
        stackOrder: ["p1"],
        width: 480,
      }),
    ).toBe("");
  });

  it("部分桶无任何可见段（acc=0）不画描边", () => {
    const svg = stackedBarsSvg({
      bars: [{ key: "2026-02-01", segs: [], visibleTotal: null, none: false, mark: "ongoing" }],
      gran: "day",
      ticks: [0, 10],
      width: 480,
    });
    expect(svg.includes("stroke-dasharray:3 2")).toBe(false);
  });

  it("12 桶按最大标签数抽稀：首尾必显、中段有 middle 锚点", () => {
    const bars = Array.from({ length: 12 }, (_, i) => ({
      key: `2026-02-${String(i + 1).padStart(2, "0")}`,
      segs: [{ id: "p1", value: i + 1 }],
      visibleTotal: i + 1,
      none: false,
      mark: null,
    }));
    const svg = stackedBarsSvg({
      bars,
      gran: "day",
      ticks: [0, 10],
      width: 480,
    });
    expect((svg.match(/y="182\.0"/g) ?? []).length).toBe(7);
    expect(svg).toMatch(/text-anchor="start"/);
    expect(svg).toMatch(/text-anchor="middle"/);
    expect(svg).toMatch(/text-anchor="end"/);
  });

  it("单桶轴标签用 start 锚点（不落 end）", () => {
    const svg = stackedBarsSvg({
      bars: [
        {
          key: "2026-02-01",
          segs: [{ id: "p1", value: 1 }],
          visibleTotal: 1,
          none: false,
          mark: null,
        },
      ],
      gran: "day",
      ticks: [0, 1],
      width: 480,
    });
    // 轴标签 y=182 的 text-anchor=start；Y 轴刻度亦有 end 锚点，故只看轴标签行
    expect(svg).toMatch(/y="182\.0" text-anchor="start"/);
  });

  it("峰值标注边界：index=0 可标注；空 key 或 index<0 不画", () => {
    const bars = [
      {
        key: "2026-02-01",
        segs: [{ id: "p1", value: 10 }],
        visibleTotal: 10,
        none: false,
        mark: null,
      },
      {
        key: "2026-02-02",
        segs: [{ id: "p1", value: 20 }],
        visibleTotal: 20,
        none: false,
        mark: null,
      },
    ];
    const atZero = stackedBarsSvg({
      bars,
      gran: "day",
      ticks: [0, 10, 20],
      width: 480,
      peakIndex: 0,
      peakKey: "2026-02-01",
    });
    expect(atZero).toMatch(/<g aria-hidden="true"[^>]*style="pointer-events:none"/);
    const emptyKey = stackedBarsSvg({
      bars,
      gran: "day",
      ticks: [0, 10, 20],
      width: 480,
      peakIndex: 0,
      peakKey: "",
    });
    expect(emptyKey.includes('<g aria-hidden="true"')).toBe(false);
    const negIndex = stackedBarsSvg({
      bars,
      gran: "day",
      ticks: [0, 10, 20],
      width: 480,
      peakIndex: -1,
      peakKey: "2026-02-01",
    });
    expect(negIndex.includes('<g aria-hidden="true"')).toBe(false);
  });

  it("面积图无 stackOrder 时只出网格与命中区，不出面积 path", () => {
    const svg = stackedAreasSvg({
      bars: [
        {
          key: "2026-02-01",
          segs: [{ id: "p1", value: 10 }],
          visibleTotal: 10,
          none: false,
          mark: null,
        },
      ],
      gran: "day",
      ticks: [0, 10],
      stackOrder: [],
      width: 480,
    });
    expect(svg.includes("<path")).toBe(false);
    expect(svg.includes('data-bucket="0"')).toBe(true);
  });
});

describe("donutSvg：负值混入正扇区按零计且不污染占比", () => {
  it("负值扇区占比 0.0%，正扇区 100.0%，无 NaN", () => {
    const svg = donutSvg(
      [
        { label: "neg", value: -5, color: "#111" },
        { label: "pos", value: 3, color: "#222" },
      ],
      80,
    );
    expect(svg.includes("neg 0.0%")).toBe(true);
    expect(svg.includes("pos 100.0%")).toBe(true);
    expect(svg.includes("NaN")).toBe(false);
    expect(svg).toContain('viewBox="0 0 80 80"');
  });
});

describe("activeDayCount / heatCells / composeShares 边界", () => {
  it("total=0 视为有记录日（仅 null 不计）", () => {
    expect(
      activeDayCount([
        { key: "a", total: 0, parts: [] },
        { key: "b", total: null, parts: [] },
      ]),
    ).toBe(1);
  });

  it("heatCells days<=0 返回空数组", () => {
    const series = [{ key: "d1", total: 5, parts: [] }];
    expect(heatCells(series, 0)).toEqual([]);
    expect(heatCells(series, -3)).toEqual([]);
  });

  it("composeShares 只列 Top3 但分母含全部 provider", () => {
    const line = composeShares([
      {
        key: "d",
        total: 100,
        parts: [
          { provider: "a", value: 10 },
          { provider: "b", value: 20 },
          { provider: "c", value: 30 },
          { provider: "d", value: 40 },
        ],
      },
    ]);
    expect(line).toBe("d 40% · c 30% · b 20%");
  });
});

describe("A1 口径映射补充边界", () => {
  it("模型口径 + 非空对象：落到 provider 面并携带 provider 参数", () => {
    const p = trendRequestParamsFor("model", "day", "total", 30, "p1");
    expect(p.get("provider")).toBe("p1");
    expect(p.get("byDir")).toBeNull();
    expect(p.get("dir")).toBeNull();
    expect(p.get("byModel")).toBeNull();
  });

  it("同口径即使候选集不含对象也不算重置（from===to 优先）", () => {
    expect(caliberResetsObject("dir", "dir", "proj", () => false)).toBe(false);
  });
});

describe("dirDisplayLabel：非字符串异常值归未识别", () => {
  it("number / boolean / object 归未识别展示", () => {
    expect(dirDisplayLabel(42)).toBe("trendDirUnidentified");
    expect(dirDisplayLabel(false)).toBe("trendDirUnidentified");
    expect(dirDisplayLabel({})).toBe("trendDirUnidentified");
  });
});

// 模块身份验证：bindLocale 必须与 trend-math 的相对 import 解析到同一 i18n 模块实例，
// 否则活绑定不生效（此块置于文件末尾，前面未装配断言均先按 key 回落执行）。
describe("client-unit 模块身份：bindLocale 与 trend-math 共用 shared/client/i18n.js", () => {
  it("绑定假翻译后 trend-math 的 t 即时生效", () => {
    bindLocale(
      {
        bind:
          () =>
          (key: string): string =>
            `i18n:${key}`,
      },
      "providerUsage",
    );
    expect(dirDisplayLabel("")).toBe("i18n:trendDirUnidentified");
  });
});
