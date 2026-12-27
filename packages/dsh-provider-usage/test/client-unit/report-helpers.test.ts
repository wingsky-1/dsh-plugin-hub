/**
 * dsh-provider-usage — #940 P0 报告 helpers 单测。
 *
 * 每条判据守护一条可改坏的事实（把对应实现改坏即红）：四段解析/合成往返、
 * 非标准回退、字数预算与约束计数、{stats} 注入点永不丢失、三区脏检查语义
 * （目录按集合比对）。被测对象为 src/client/report-helpers.ts 真实源码
 * （client-unit 层直连源码导入；report.tsx 顶部 import react，
 * node 环境不可直载，故只测纯逻辑层）。
 */
import { describe, expect, it } from "vitest";
import { zh, en } from "../../src/client/locales.ts";
import {
  parsePrompt,
  composePrompt,
  promptSectionStats,
  defaultStructureHeader,
  isScheduleDirty,
  isRoutingDirty,
  withReasoningEffort,
  reportConfigPayload,
  isPromptsDirty,
  groupReportsByPeriod,
  filterReportsByStatus,
  locatePendingRow,
  reportRetryView,
  HISTORY_PAGE_SIZE,
  scheduleSummaryParts,
  routingSummaryData,
} from "../../src/client/report-helpers.ts";

// 第二事实源：手写标准四段模板（不从实现 import，避免同源期望）
const STD_DAILY = [
  "【任务目标】",
  "你是主笔。写一段 80–150 字的中文日报。",
  "",
  "【统计数据】",
  "{stats}",
  "",
  "【撰写结构（按顺序）】",
  "- 开场一句",
  "- 中间一个细节",
  "",
  "【硬性约束（违背将视为严重错误）】",
  "- 数据红线：只依据 JSON。",
  "- 排版白名单：仅 ** 与 - 列表。",
  "- 事实基准：日期以 JSON 为准。",
].join("\n");

const STD_WEEKLY = [
  "【任务目标】",
  "写一份 200–300 字的中文周报。",
  "",
  "【统计数据】",
  "{stats}",
  "",
  "【撰写结构】",
  "## 上周",
  "开场加列表。",
  "",
  "【硬性约束（违背将视为严重错误）】",
  "- 数据红线。",
].join("\n");

describe("parsePrompt：标准四段解析", () => {
  it("日报解析 ok，四块非空", () => {
    const r = parsePrompt(STD_DAILY);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.sections.goal).toBe("你是主笔。写一段 80–150 字的中文日报。");
      expect(r.sections.stats).toBe("{stats}");
      expect(r.sections.structure).toBe("- 开场一句\n- 中间一个细节");
      expect(r.sections.constraints).toContain("数据红线");
    }
  });

  it("日报结构头保留（按顺序）变体", () => {
    const r = parsePrompt(STD_DAILY);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.sections.structureHeader).toBe("【撰写结构（按顺序）】");
  });

  it("周报结构头为 plain 变体", () => {
    const r = parsePrompt(STD_WEEKLY);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.sections.structureHeader).toBe("【撰写结构】");
  });

  it("缺块即 ok:false 且 raw 原样保留", () => {
    const r = parsePrompt("只是普通文本，没有语义块");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.raw).toBe("只是普通文本，没有语义块");
  });

  it("块乱序即 ok:false（约束在目标之前）", () => {
    const bad = [
      "【硬性约束（违背将视为严重错误）】",
      "- 约束",
      "【任务目标】",
      "目标",
      "【统计数据】",
      "{stats}",
      "【撰写结构】",
      "结构",
    ].join("\n");
    expect(parsePrompt(bad).ok).toBe(false);
  });
});

describe("composePrompt：合成往返", () => {
  it("日报往返逐字一致", () => {
    const r = parsePrompt(STD_DAILY);
    expect(r.ok).toBe(true);
    if (r.ok) expect(composePrompt(r.sections, "daily")).toBe(STD_DAILY);
  });

  it("周报往返逐字一致（plain 结构头不漂成日报变体）", () => {
    const r = parsePrompt(STD_WEEKLY);
    expect(r.ok).toBe(true);
    if (r.ok) expect(composePrompt(r.sections, "weekly")).toBe(STD_WEEKLY);
  });

  it("stats 为空回填 {stats}（注入点永不丢失）", () => {
    const r = parsePrompt(STD_DAILY);
    expect(r.ok).toBe(true);
    if (r.ok) {
      const out = composePrompt({ ...r.sections, stats: "   " }, "daily");
      expect(out).toContain("{stats}");
    }
  });

  it("改 goal 后合成只动 goal 块", () => {
    const r = parsePrompt(STD_DAILY);
    expect(r.ok).toBe(true);
    if (r.ok) {
      const out = composePrompt({ ...r.sections, goal: "新目标" }, "daily");
      expect(out).toContain("新目标");
      expect(out).toContain("- 开场一句");
      expect(out).toContain("- 数据红线：只依据 JSON。");
    }
  });
});

describe("defaultStructureHeader", () => {
  it("daily 带（按顺序）", () => {
    expect(defaultStructureHeader("daily")).toBe("【撰写结构（按顺序）】");
  });

  it("weekly 为 plain", () => {
    expect(defaultStructureHeader("weekly")).toBe("【撰写结构】");
  });

  it("monthly 为 plain", () => {
    expect(defaultStructureHeader("monthly")).toBe("【撰写结构】");
  });
});

describe("promptSectionStats：预算与约束计数", () => {
  it("预算抽出 80–150", () => {
    expect(promptSectionStats(STD_DAILY).budget).toBe("80–150");
  });

  it("约束计数 3（只数约束块内 - 行）", () => {
    expect(promptSectionStats(STD_DAILY).constraintCount).toBe(3);
  });

  it("结构块的 - 行不计入约束数（周报约束为 1）", () => {
    expect(promptSectionStats(STD_WEEKLY).constraintCount).toBe(1);
  });

  it("含 {stats} 变量", () => {
    expect(promptSectionStats(STD_DAILY).hasStatsVar).toBe(true);
  });

  it("删掉 {stats} 即 false（改坏变量检测）", () => {
    expect(promptSectionStats("【任务目标】\n目标 80–150 字\n无变量").hasStatsVar).toBe(false);
  });

  it("无字数预算即 null", () => {
    expect(promptSectionStats("【任务目标】\n目标\n【统计数据】\n{stats}").budget).toBeNull();
  });
});

const schedOf = (time: string, weekStartsOn: 0 | 1, dayOfMonth: number) => ({
  daily: { enabled: true, time },
  weekly: { enabled: true, time, weekStartsOn },
  monthly: { enabled: false, time, dayOfMonth },
});

describe("isScheduleDirty", () => {
  it("完全一致即干净", () => {
    expect(isScheduleDirty(schedOf("08:00", 1, 1), schedOf("08:00", 1, 1))).toBe(false);
  });

  it("触发时刻漂移即脏", () => {
    expect(isScheduleDirty(schedOf("08:00", 1, 1), schedOf("09:00", 1, 1))).toBe(true);
  });

  it("周起点漂移即脏", () => {
    expect(isScheduleDirty(schedOf("08:00", 1, 1), schedOf("08:00", 0, 1))).toBe(true);
  });

  it("月内日漂移即脏", () => {
    expect(isScheduleDirty(schedOf("08:00", 1, 1), schedOf("08:00", 1, 2))).toBe(true);
  });
});

const routeOf = (
  provider: string,
  model: string,
  directories: string[],
  push: boolean,
  reasoningEffort?: string,
) => ({
  provider,
  model,
  directories,
  push: { enabled: push },
  ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
});

describe("isRoutingDirty", () => {
  it("完全一致即干净", () => {
    expect(isRoutingDirty(routeOf("a", "m", [], false), routeOf("a", "m", [], false))).toBe(false);
  });

  it("目录顺序漂移不算脏（集合语义）", () => {
    expect(
      isRoutingDirty(routeOf("a", "m", ["x", "y"], false), routeOf("a", "m", ["y", "x"], false)),
    ).toBe(false);
  });

  it("目录增减即脏", () => {
    expect(
      isRoutingDirty(routeOf("a", "m", ["x"], false), routeOf("a", "m", ["x", "y"], false)),
    ).toBe(true);
  });

  it("provider 漂移即脏", () => {
    expect(isRoutingDirty(routeOf("a", "m", [], false), routeOf("b", "m", [], false))).toBe(true);
  });

  it("model 漂移即脏", () => {
    expect(isRoutingDirty(routeOf("a", "m", [], false), routeOf("a", "m2", [], false))).toBe(true);
  });

  it("推送开关漂移即脏", () => {
    expect(isRoutingDirty(routeOf("a", "m", [], false), routeOf("a", "m", [], true))).toBe(true);
  });

  it("reasoning effort 从 unset 变为 opaque ID 即脏", () => {
    expect(
      isRoutingDirty(routeOf("a", "m", [], false), routeOf("a", "m", [], false, "vendor::deep")),
    ).toBe(true);
  });
});

describe("reasoningEffort：清除与保存载荷", () => {
  it("用户清除时删除属性，不写空串", () => {
    const cleared = withReasoningEffort(
      { provider: "a", model: "m", reasoningEffort: "vendor::deep" },
      "",
    );
    expect(Object.hasOwn(cleared, "reasoningEffort")).toBe(false);
    expect(JSON.parse(reportConfigPayload(cleared))).toEqual({ provider: "a", model: "m" });
  });

  it("未设置 effort 时保存整份配置且 JSON 不出现该字段", () => {
    const config: {
      provider: string;
      model: string;
      directories: string[];
      push: { enabled: boolean };
      reasoningEffort?: string;
    } = {
      provider: "vendor",
      model: "vendor::model",
      directories: ["work"],
      push: { enabled: true },
    };
    const body = JSON.parse(reportConfigPayload(config));
    expect(body).toEqual(config);
    expect(Object.hasOwn(body, "reasoningEffort")).toBe(false);
  });

  it("已设置 effort 时保存 opaque ID 原值", () => {
    const config: {
      provider: string;
      model: string;
      reasoningEffort?: string;
    } = { provider: "vendor", model: "m" };
    const body = JSON.parse(reportConfigPayload(withReasoningEffort(config, "vendor::deep")));
    expect(body.reasoningEffort).toBe("vendor::deep");
  });
});

describe("isPromptsDirty", () => {
  it("三周期一致即干净", () => {
    const p = { daily: "d", weekly: "w", monthly: "m" };
    expect(isPromptsDirty(p, { daily: "d", weekly: "w", monthly: "m" })).toBe(false);
  });

  it("任一周期漂移即脏", () => {
    expect(
      isPromptsDirty(
        { daily: "d", weekly: "w", monthly: "m" },
        { daily: "d2", weekly: "w", monthly: "m" },
      ),
    ).toBe(true);
  });
});

// 第二事实源：手写历史行（period/key/ok/noData 四字段，不从实现 import；
// 显式行类型——test/tsconfig noImplicitAny 下泛型约束可推导，删注解即红）。
const HIST_ROWS: Array<{
  period: "daily" | "weekly" | "monthly";
  key: string;
  ok: boolean;
  error?: string;
  noData?: boolean;
}> = [
  { period: "daily", key: "2026-03-12", ok: true },
  { period: "weekly", key: "2026-W10", ok: true },
  { period: "daily", key: "2026-03-11", ok: false, error: "boom" },
  { period: "monthly", key: "2026-02", ok: false, error: "x" },
  { period: "weekly", key: "2026-W09", ok: true, noData: true },
];

describe("HISTORY_PAGE_SIZE：分页步长锚（PM 认可 20/组，改值需同步验收）", () => {
  it("恒为 20", () => {
    expect(HISTORY_PAGE_SIZE).toBe(20);
  });
});

describe("groupReportsByPeriod：period 三组", () => {
  it("分组计数 2/2/1", () => {
    const g = groupReportsByPeriod(HIST_ROWS);
    expect(g.daily.length).toBe(2);
    expect(g.weekly.length).toBe(2);
    expect(g.monthly.length).toBe(1);
  });

  it("组内保持输入顺序（daily 先 03-12 后 03-11）", () => {
    const g = groupReportsByPeriod(HIST_ROWS);
    expect(g.daily.map((r: { key: string }) => r.key)).toEqual(["2026-03-12", "2026-03-11"]);
  });

  it("空输入三组全空（改坏分组键即红）", () => {
    const g = groupReportsByPeriod([]);
    expect([...g.daily, ...g.weekly, ...g.monthly]).toEqual([]);
  });
});

describe("filterReportsByStatus：状态筛选", () => {
  it("all 直通 5 行", () => {
    expect(filterReportsByStatus(HIST_ROWS, "all").length).toBe(5);
  });

  it("ok 排除失败与空窗口（剩 2 行）", () => {
    const out = filterReportsByStatus(HIST_ROWS, "ok");
    expect(out.map((r: { key: string }) => r.key)).toEqual(["2026-03-12", "2026-W10"]);
  });

  it("failed 只取 ok===false（2 行，含月报）", () => {
    const out = filterReportsByStatus(HIST_ROWS, "failed");
    expect(out.map((r: { key: string }) => r.key)).toEqual(["2026-03-11", "2026-02"]);
  });

  it("nodata 只取空窗口（W09 一行）", () => {
    const out = filterReportsByStatus(HIST_ROWS, "nodata");
    expect(out.map((r: { key: string }) => r.key)).toEqual(["2026-W09"]);
  });
});

describe("locatePendingRow：D1 跳转判定点（新窗口重拉后定位）", () => {
  it("stale 快照命中旧行（W10）", () => {
    const stale = HIST_ROWS.slice(0, 2);
    expect(locatePendingRow(stale, "weekly:2026-W10")?.key).toBe("2026-W10");
  });

  it("stale 快照缺新窗口行（改坏查找键即红）", () => {
    const stale = HIST_ROWS.slice(0, 2);
    expect(locatePendingRow(stale, "daily:2026-03-13")).toBeUndefined();
  });

  it("重拉后新行可定位（新窗口跳转路径）", () => {
    const fresh = [
      ...HIST_ROWS,
      { period: "daily", key: "2026-03-13", ok: true },
    ] as typeof HIST_ROWS;
    expect(locatePendingRow(fresh, "daily:2026-03-13")?.key).toBe("2026-03-13");
  });
});

// #1010 A8：retry wire 投影。字面量是第二事实源；把 null 归零、漏字段或
// 把自动 retry 数误当 outer attempt 都会打红。
const RETRY_WIRE = {
  attempts: 2,
  maxAttempts: 5,
  nextRetryAt: 1_800_000_000_000,
  terminal: false,
  terminalReason: null,
  usage: {
    inputTokens: 120,
    outputTokens: 30,
    reasoningTokens: 18,
    totalTokens: 168,
    cacheReadTokens: 40,
    cacheWriteTokens: 7,
    durationMs: 2_750,
  },
} as const;

describe("reportRetryView：#1010 A8 retry body 投影", () => {
  it("保留全部状态与累计成本，并把 retry 数换算为当前 outer attempt", () => {
    expect(reportRetryView(RETRY_WIRE)).toEqual({
      attempts: 2,
      maxAttempts: 5,
      currentAttempt: 3,
      nextRetryAt: 1_800_000_000_000,
      terminal: false,
      terminalReason: null,
      usage: {
        inputTokens: 120,
        outputTokens: 30,
        reasoningTokens: 18,
        totalTokens: 168,
        cacheReadTokens: 40,
        cacheWriteTokens: 7,
        durationMs: 2_750,
      },
    });
  });

  it("逐字段保留 null，缺失观测不伪装为 0", () => {
    const wire = {
      ...RETRY_WIRE,
      attempts: 0,
      nextRetryAt: null,
      terminal: true,
      terminalReason: { code: "empty-output", kind: "empty-output" },
      usage: {
        inputTokens: null,
        outputTokens: null,
        reasoningTokens: null,
        totalTokens: null,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        durationMs: null,
      },
    };

    expect(reportRetryView(wire)).toEqual({
      attempts: 0,
      maxAttempts: 5,
      currentAttempt: 1,
      nextRetryAt: null,
      terminal: true,
      terminalReason: { code: "empty-output", kind: "empty-output" },
      usage: {
        inputTokens: null,
        outputTokens: null,
        reasoningTokens: null,
        totalTokens: null,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        durationMs: null,
      },
    });
  });

  it("旧响应没有 retry 字段时返回 null，不合成零成本状态", () => {
    expect(reportRetryView(undefined)).toBeNull();
    expect(reportRetryView({ status: "running" })).toBeNull();
  });

  it("retry 形状或任一指标畸形时 fail closed", () => {
    expect(reportRetryView({ ...RETRY_WIRE, attempts: -1 })).toBeNull();
    expect(
      reportRetryView({
        ...RETRY_WIRE,
        usage: { ...RETRY_WIRE.usage, reasoningTokens: Number.NaN },
      }),
    ).toBeNull();
    expect(
      reportRetryView({
        ...RETRY_WIRE,
        usage: { ...RETRY_WIRE.usage, durationMs: Number.POSITIVE_INFINITY },
      }),
    ).toBeNull();
  });
});

// ---------------------------------------------------------------- B2-3：locales 中英（单元层禁引 src/client，I8①，故落 client 层）
describe("B2-3 locales：T4 footnote/重试指引/hero 峰值钟点中英齐备", () => {
  it("zh 弱模型 footnote 非空", () => {
    expect(zh.reportWeakModelNote.length > 0).toBe(true);
  });

  it("en 弱模型 footnote 非空", () => {
    expect(en.reportWeakModelNote.length > 0).toBe(true);
  });

  it("zh/en 重试指引非空", () => {
    expect(zh.reportRetryHint.length > 0).toBe(true);
    expect(en.reportRetryHint.length > 0).toBe(true);
  });

  it("zh/en key 集合一致（编译锁的运行时复核：无缺键）", () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort());
  });

  it("hero 峰值钟点文案中英齐备", () => {
    expect(zh.reportHeroPeakHour.length > 0).toBe(true);
    expect(en.reportHeroPeakHour.length > 0).toBe(true);
    expect(zh.reportPeakHourValue.includes("{n}")).toBe(true);
    expect(en.reportPeakHourValue.includes("{n}")).toBe(true);
  });
});

// ---------------------------------------------------------------- 边界与分支补强（#1248）
describe("parsePrompt：块头两侧空白、单块缺失与相邻块顺序", () => {
  it("块头两侧空白/制表符被忽略，块内容与结构头原样保留", () => {
    const padded = [
      "  【任务目标】  ",
      "目标正文",
      "",
      "\t【统计数据】\t",
      "{stats}",
      "",
      " 【撰写结构】 ",
      "结构正文",
      "",
      " 【硬性约束（违背将视为严重错误）】 ",
      "- 约束一",
    ].join("\n");
    const r = parsePrompt(padded);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.sections.goal).toBe("目标正文");
      expect(r.sections.stats).toBe("{stats}");
      expect(r.sections.structure).toBe("结构正文");
      expect(r.sections.structureHeader).toBe("【撰写结构】");
      expect(r.sections.constraints).toBe("- 约束一");
    }
  });

  it.each([["任务目标"], ["统计数据"], ["撰写结构"], ["硬性约束"]] as const)(
    "只缺 %s 一块即 ok:false（单块缺失各自判假）",
    (missing) => {
      const lines: string[] = [];
      if (missing !== "任务目标") lines.push("【任务目标】", "目标");
      if (missing !== "统计数据") lines.push("【统计数据】", "{stats}");
      if (missing !== "撰写结构") lines.push("【撰写结构】", "结构");
      if (missing !== "硬性约束") lines.push("【硬性约束（违背将视为严重错误）】", "- 约束");
      const r = parsePrompt(lines.join("\n"));
      expect(r.ok).toBe(false);
    },
  );

  it.each([
    [
      "任务目标",
      [
        "【统计数据】",
        "{stats}",
        "【任务目标】",
        "目标",
        "【撰写结构】",
        "结构",
        "【硬性约束（违背将视为严重错误）】",
        "- 约束",
      ].join("\n"),
    ],
    [
      "统计数据",
      [
        "【任务目标】",
        "目标",
        "【撰写结构】",
        "结构",
        "【统计数据】",
        "{stats}",
        "【硬性约束（违背将视为严重错误）】",
        "- 约束",
      ].join("\n"),
    ],
    [
      "撰写结构",
      [
        "【任务目标】",
        "目标",
        "【统计数据】",
        "{stats}",
        "【硬性约束（违背将视为严重错误）】",
        "- 约束",
        "【撰写结构】",
        "结构",
      ].join("\n"),
    ],
  ] as const)("任意相邻块逆序（%s 在错误位置）即 ok:false", (_label, text) => {
    expect(parsePrompt(text).ok).toBe(false);
  });

  it("空内容的四段结构仍可解析（边界：相邻块头无正文）", () => {
    const r = parsePrompt(
      ["【任务目标】", "【统计数据】", "【撰写结构】", "【硬性约束（违背将视为严重错误）】"].join(
        "\n",
      ),
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.sections.goal).toBe("");
      expect(r.sections.stats).toBe("");
      expect(r.sections.structure).toBe("");
      expect(r.sections.constraints).toBe("");
    }
  });
});

describe("composePrompt：默认结构头、逐块 trim 与显式空结构头", () => {
  it("省略 structureHeader 时按周期取默认头（日报带按顺序，周/月 plain）", () => {
    const sections = { goal: "G", stats: "", structure: "S", constraints: "C" };
    expect(composePrompt(sections, "daily")).toBe(
      [
        "【任务目标】",
        "G",
        "",
        "【统计数据】",
        "{stats}",
        "",
        "【撰写结构（按顺序）】",
        "S",
        "",
        "【硬性约束（违背将视为严重错误）】",
        "C",
      ].join("\n"),
    );
    expect(composePrompt(sections, "weekly")).toContain("\n【撰写结构】\n");
    expect(composePrompt(sections, "monthly")).toContain("\n【撰写结构】\n");
  });

  it("四块内容两端空白被 trim；stats 空白回填 {stats}", () => {
    expect(
      composePrompt(
        { goal: "  G  ", stats: "   ", structure: "  S  ", constraints: "  C  " },
        "daily",
      ),
    ).toBe(
      [
        "【任务目标】",
        "G",
        "",
        "【统计数据】",
        "{stats}",
        "",
        "【撰写结构（按顺序）】",
        "S",
        "",
        "【硬性约束（违背将视为严重错误）】",
        "C",
      ].join("\n"),
    );
  });

  it("显式 structureHeader 被采用而不是回落默认", () => {
    const out = composePrompt(
      {
        goal: "G",
        stats: "{stats}",
        structure: "S",
        constraints: "C",
        structureHeader: "【自定义结构】",
      },
      "daily",
    );
    expect(out).toContain("【自定义结构】");
    expect(out).not.toContain("【撰写结构（按顺序）】");
  });
});

describe("promptSectionStats：预算分隔符/约束缩进与 {range} 变量", () => {
  it("无空格的 100-200字 可识别（\u201c字\u201d前空白非必需）", () => {
    expect(promptSectionStats("目标 100-200字").budget).toBe("100–200");
  });

  it("em dash / 两侧空格的 100 — 200 字 可识别", () => {
    expect(promptSectionStats("目标 100 — 200 字").budget).toBe("100–200");
  });

  it("数字与分隔符间夹字母不误匹配（负例）", () => {
    expect(promptSectionStats("目标 100abc-200 字").budget).toBeNull();
    expect(promptSectionStats("目标 100-200x字").budget).toBeNull();
  });

  it("未解析为标准结构时约束计数覆盖全文的缩进/尾空格 - 行", () => {
    const text = ["纯文本", "  - 缩进条", "- 尾空格  ", "  - 另一条", "普通行"].join("\n");
    expect(promptSectionStats(text).constraintCount).toBe(3);
  });

  it("hasRangeVar 检测 {range}（有/无）", () => {
    expect(promptSectionStats("模板含 {range}").hasRangeVar).toBe(true);
    expect(promptSectionStats("模板仅含 {stats}").hasRangeVar).toBe(false);
  });
});

describe("reportConfigPayload / withReasoningEffort：空串与缺失字段语义", () => {
  it("reasoningEffort 为空串时 payload 也省略该键", () => {
    const config = { provider: "a", reasoningEffort: "" };
    const body = JSON.parse(reportConfigPayload(config)) as Record<string, unknown>;
    expect(Object.hasOwn(body, "reasoningEffort")).toBe(false);
    expect(body.provider).toBe("a");
  });

  it("reasoningEffort 为显式 undefined 属性时同样省略", () => {
    const config: { reasoningEffort?: string } = { reasoningEffort: undefined };
    const body = JSON.parse(reportConfigPayload(config)) as Record<string, unknown>;
    expect(Object.hasOwn(body, "reasoningEffort")).toBe(false);
  });

  it("withReasoningEffort 写入 non-empty 值并保留其余字段", () => {
    const config = { provider: "a", directories: ["d"] };
    const next = withReasoningEffort(config, "vendor::deep");
    expect(next).toEqual({ provider: "a", directories: ["d"], reasoningEffort: "vendor::deep" });
  });

  it("withReasoningEffort 清除不存在的键不新增属性", () => {
    const config = { provider: "a" };
    const next = withReasoningEffort(config, "");
    expect(Object.hasOwn(next, "reasoningEffort")).toBe(false);
    expect(next).toEqual({ provider: "a" });
  });
});

describe("isScheduleDirty / isRoutingDirty / isPromptsDirty：逐字段独立漂移", () => {
  interface SchedShape {
    daily: { enabled: boolean; time: string };
    weekly: { enabled: boolean; time: string; weekStartsOn: 0 | 1 };
    monthly: { enabled: boolean; time: string; dayOfMonth: number };
  }
  const schedBase: SchedShape = {
    daily: { enabled: true, time: "08:00" },
    weekly: { enabled: true, time: "09:00", weekStartsOn: 1 },
    monthly: { enabled: true, time: "10:00", dayOfMonth: 1 },
  };
  const schedCase = (patch: (s: SchedShape) => void): SchedShape => {
    const next: SchedShape = {
      daily: { ...schedBase.daily },
      weekly: { ...schedBase.weekly },
      monthly: { ...schedBase.monthly },
    };
    patch(next);
    return next;
  };
  const schedPatches: ReadonlyArray<readonly [string, (s: SchedShape) => void]> = [
    [
      "daily.enabled",
      (s) => {
        s.daily.enabled = false;
      },
    ],
    [
      "daily.time",
      (s) => {
        s.daily.time = "08:30";
      },
    ],
    [
      "weekly.enabled",
      (s) => {
        s.weekly.enabled = false;
      },
    ],
    [
      "weekly.time",
      (s) => {
        s.weekly.time = "09:30";
      },
    ],
    [
      "weekly.weekStartsOn",
      (s) => {
        s.weekly.weekStartsOn = 0;
      },
    ],
    [
      "monthly.enabled",
      (s) => {
        s.monthly.enabled = false;
      },
    ],
    [
      "monthly.time",
      (s) => {
        s.monthly.time = "10:30";
      },
    ],
    [
      "monthly.dayOfMonth",
      (s) => {
        s.monthly.dayOfMonth = 2;
      },
    ],
  ];

  it.each(schedPatches)("调度区单字段漂移（%s）即脏", (_label, mutate) => {
    expect(isScheduleDirty(schedCase(mutate), schedBase)).toBe(true);
    expect(isScheduleDirty(schedBase, schedBase)).toBe(false);
  });

  it("路由区：同长度但成员不同即脏；重复值与空目录边界", () => {
    expect(
      isRoutingDirty(routeOf("a", "m", ["x", "y"], false), routeOf("a", "m", ["x", "z"], false)),
    ).toBe(true);
    expect(
      isRoutingDirty(routeOf("a", "m", ["x", "x"], false), routeOf("a", "m", ["x", "y"], false)),
    ).toBe(true);
    expect(isRoutingDirty(routeOf("a", "m", [], false), routeOf("a", "m", [], false))).toBe(false);
  });

  it("reasoningEffort 两值都设置且不同即脏，相同即干净", () => {
    expect(
      isRoutingDirty(
        routeOf("a", "m", [], false, "v::deep"),
        routeOf("a", "m", [], false, "v::deep"),
      ),
    ).toBe(false);
    expect(
      isRoutingDirty(
        routeOf("a", "m", [], false, "v::deep"),
        routeOf("a", "m", [], false, "v::fast"),
      ),
    ).toBe(true);
  });

  it("提示词区周三/月任一漂移即脏", () => {
    const base = { daily: "d", weekly: "w", monthly: "m" };
    expect(isPromptsDirty({ ...base, weekly: "w2" }, base)).toBe(true);
    expect(isPromptsDirty({ ...base, monthly: "m2" }, base)).toBe(true);
  });
});

describe("scheduleSummaryParts / routingSummaryData：摘要数据纯函数", () => {
  it("scheduleSummaryParts 按日/周/月顺序返回 enabled/time", () => {
    const parts = scheduleSummaryParts({
      daily: { enabled: true, time: "08:00" },
      weekly: { enabled: false, time: "09:00" },
      monthly: { enabled: true, time: "10:00" },
    });
    expect(parts).toEqual([
      { enabled: true, time: "08:00" },
      { enabled: false, time: "09:00" },
      { enabled: true, time: "10:00" },
    ]);
  });

  it("routingSummaryData：空目录 scoped=false；非空 scoped=true 且带数量/推送", () => {
    const all = routingSummaryData({
      provider: "",
      model: "",
      directories: [],
      push: { enabled: false },
    });
    expect(all).toEqual({ provider: "", model: "", dirCount: 0, scoped: false, push: false });
    const scoped = routingSummaryData({
      provider: "vendor-a",
      model: "vendor-a::m",
      directories: ["alpha", "beta"],
      push: { enabled: true },
    });
    expect(scoped).toEqual({
      provider: "vendor-a",
      model: "vendor-a::m",
      dirCount: 2,
      scoped: true,
      push: true,
    });
  });
});

describe("reportRetryView：畸形头段/usage/一致性边界的 fail-closed", () => {
  it("非对象输入（null/undefined/数字/字符串/数组）一律 null", () => {
    expect(reportRetryView(null)).toBeNull();
    expect(reportRetryView(42)).toBeNull();
    expect(reportRetryView("retry")).toBeNull();
    expect(reportRetryView([])).toBeNull();
    expect(reportRetryView([RETRY_WIRE])).toBeNull();
  });

  it.each([
    ["attempts 缺失", { ...RETRY_WIRE, attempts: undefined }],
    ["maxAttempts 缺失", { ...RETRY_WIRE, maxAttempts: undefined }],
    ["attempts 超过 maxAttempts", { ...RETRY_WIRE, attempts: 6, maxAttempts: 5 }],
    ["attempts 非整数", { ...RETRY_WIRE, attempts: 1.5 }],
    ["maxAttempts 负数", { ...RETRY_WIRE, maxAttempts: -1 }],
    ["nextRetryAt 非数字", { ...RETRY_WIRE, nextRetryAt: "soon" }],
    ["nextRetryAt 负数", { ...RETRY_WIRE, nextRetryAt: -1 }],
    ["terminal 非布尔", { ...RETRY_WIRE, terminal: "no" }],
    ["terminalReason 非对象", { ...RETRY_WIRE, terminalReason: "x" }],
    ["terminalReason 缺 kind", { ...RETRY_WIRE, terminalReason: { code: "c" } }],
    ["usage 缺失", { ...RETRY_WIRE, usage: undefined }],
    ["usage 为数组", { ...RETRY_WIRE, usage: [] }],
    [
      "usage 缺 durationMs",
      { ...RETRY_WIRE, usage: { ...RETRY_WIRE.usage, durationMs: undefined } },
    ],
    ["usage 指标为负数", { ...RETRY_WIRE, usage: { ...RETRY_WIRE.usage, inputTokens: -1 } }],
    ["usage 指标为字符串", { ...RETRY_WIRE, usage: { ...RETRY_WIRE.usage, outputTokens: "5" } }],
  ] as const)("畸形形状 fail closed：%s", (_label, wire) => {
    expect(reportRetryView(wire)).toBeNull();
  });

  it("终态一致性：终态无 reason / 非终态带 reason / 终态带 nextRetryAt 均 null", () => {
    expect(
      reportRetryView({
        ...RETRY_WIRE,
        terminal: true,
        terminalReason: null,
        nextRetryAt: null,
      }),
    ).toBeNull();
    expect(
      reportRetryView({
        ...RETRY_WIRE,
        terminal: false,
        terminalReason: { code: "c", kind: "k" },
      }),
    ).toBeNull();
    expect(
      reportRetryView({
        ...RETRY_WIRE,
        terminal: true,
        terminalReason: { code: "c", kind: "k" },
        nextRetryAt: 1,
      }),
    ).toBeNull();
  });

  it("非终态且 nextRetryAt=null 合法（不要求必须排期）", () => {
    expect(reportRetryView({ ...RETRY_WIRE, nextRetryAt: null })).toEqual({
      attempts: 2,
      maxAttempts: 5,
      currentAttempt: 3,
      nextRetryAt: null,
      terminal: false,
      terminalReason: null,
      usage: RETRY_WIRE.usage,
    });
  });
});
