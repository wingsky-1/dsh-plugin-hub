// @vitest-environment happy-dom
//
// 环境声明必须落在文件里，不能只靠 vitest.config.ts 的 client-dom project：变异面按拓扑派生的是
// 质量变异分片的 vitest 配置是单 project node 环境（见 ci/test-layers.mjs），本层要进变异面就得自带环境。
/**
 * dsh-notifier — apply() 装配/卸载的端到端清理判据（评审 R5 的核心缺口）。
 *
 * 为什么另立这一层：disposers.ts 的单测只断「栈本身会逆序吞错释放」，而「apply 这条装配路径有
 * 没有把 teardown 登记进去、登记点是否晚于资源建立」此前没有任何判据——中途同步抛错时已建立的
 * 资源失去释放点（R5）正是从这个缺口溜过去的。本层在真实 happy-dom document 上驱动客户端入口，
 * 断言的是页面级副作用（<style> / 假 EventSource / document.title / visibilitychange 监听）
 * 在卸载前后的实际存在性，而不是「实现调用过某个方法」。
 *
 * EventSource 是全局构造器（index.tsx 的 createSource 里 new 的是全局名，没有端口可注入），
 * 故按测试纪律的例外用 globalThis 上的手写假类替换：只记录实例、close() 与挂上的 onmessage，
 * 不实现任何重连语义（重连判定归 client-unit 的 notify-session 判据）。
 *
 * 状态纪律：pageOwner / eventsHandle / titleFlasher 都是模块级单例，跨用例共享。每个用例的释放
 * 点在 afterEach 里兜底触发（disposer 释放幂等），并用一枚固定归属令牌把 titleFlasher 的恢复
 * 缓存接盘清空——否则上个用例残留的「闪烁中」状态会串进下一个。
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent } from "@testing-library/react";

import { apply } from "../../src/client/index.tsx";
import { t } from "../../src/client/locale.ts";
import { titleFlasher } from "../../src/client/notify/title.ts";
import {
  advanceStepwiseTo,
  btn,
  clearToasts,
  clickAct,
  ControlledFetch,
  flush,
  items,
  jsonResp,
  mkTest,
  mountSettingsCard,
  ThisSensitiveLocale,
  toasts,
  type RecordedFetch,
} from "../client-helpers.ts";

/** 实现写入的样式幂等键。写字面量而不是从实现 import：同源期望会让常量改成任何值都绿。 */
const STYLE_ID = "dsh-notifier-style";

/** 每例的基线标题：标题闪烁记下的「原文」由它承载。 */
const BASE_TITLE = "DSH 测试页";

/** 清空 titleFlasher 恢复缓存用的归属令牌。 */
const RESET_OWNER: object = {};

/** 假 EventSource：只记录实例与关闭，不模拟重连。 */
class FakeEventSource {
  static instances: FakeEventSource[] = [];

  static reset(): void {
    FakeEventSource.instances = [];
  }

  readonly url: string;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;

  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }

  close(): void {
    this.closed = true;
  }
}

const RealEventSource = globalThis.EventSource;

/** 假 ctx：只承载 apply 真正读到的两个服务名。 */
interface FakeCtx {
  get(name: string): unknown;
  effect(callback: () => () => void): void;
}

/** 一次 apply 的可观测面。 */
interface Boot {
  readonly ctx: FakeCtx;
  /** 捕获到的 effect 释放函数（正常装配路径只登记一处）。 */
  readonly effects: Array<() => void>;
}

/** 本文件里所有 apply 的释放点，供 afterEach 兜底（release 幂等，重复触发无副作用）。 */
const disposers: Array<() => void> = [];

/** 当前 document.visibilityState 的取值来源。 */
let visibility: "visible" | "hidden" = "visible";

/**
 * 建立一次 apply 所需的最小宿主面。
 *
 * @param options.localeThrows 复现「装配中途同步抛错」——locale 在若干资源建立之后才被读取。
 */
function makeCtx(options: { localeThrows?: boolean; localeService?: unknown } = {}): Boot {
  const effects: Array<() => void> = [];
  const ctx: FakeCtx = {
    get(name: string): unknown {
      if (name === "locale" && options.localeThrows === true) {
        throw new Error("locale 服务读取失败（测试注入）");
      }
      if (name === "locale" && options.localeService !== undefined) {
        return options.localeService;
      }
      return undefined;
    },
    effect(callback: () => () => void): void {
      effects.push(callback());
    },
  };
  return { ctx, effects };
}

/**
 * 驱动一次 apply 并把释放点登进兜底清单（apply 抛错时也要登记：finally 里可能已经挂上了）。
 *
 * 本文件驱动的是**客户端** apply（`src/client/index.tsx` 的 `apply(ctx: ClientContext): void`，
 * 同步形态）——不是宿主组合根的那个（`src/index.ts` 的 `apply(ctx, config?): Promise<void>`，
 * 升级链异步跑完）。两者同名不同物，**别把宿主入口的 await 要求套到这里**：本文件全程同步。
 */
function boot(options: { localeThrows?: boolean; localeService?: unknown } = {}): Boot {
  const handle = makeCtx(options);
  try {
    apply(handle.ctx);
  } finally {
    disposers.push(...handle.effects);
  }
  return handle;
}

/** 页面里当前的插件样式节点。 */
function styleNode(): HTMLElement | null {
  return document.getElementById(STYLE_ID);
}

/** 切换页面可见性（document.visibilityState 是本文件挂上去的 getter）。 */
function setVisibility(value: "visible" | "hidden"): void {
  visibility = value;
}

/** 经假连接投递一帧通知：走 session.onmessage → apply 装配的完整展示链路。 */
function deliverNotify(source: FakeEventSource, title: string): void {
  source.onmessage?.({
    data: JSON.stringify({ type: "notify", kind: "done", title, message: "正文" }),
  });
}

/** 派发一次回前台事件。 */
function dispatchVisibilityChange(): void {
  document.dispatchEvent(new Event("visibilitychange"));
}

/** 容错清空 localStorage：Node 26 未指定 --localstorage-file 时全局属性访问即抛错，本文件不依赖其内容。 */
function clearStorageSafely(): void {
  try {
    globalThis.localStorage?.clear?.();
  } catch {
    // 同上：属性读取本身放进 try，避免 Node Web Storage getter 抛错拖垮整套用例。
  }
}

beforeEach(() => {
  globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;
  FakeEventSource.reset();
  disposers.length = 0;
  visibility = "visible";
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => visibility,
  });
  document.title = BASE_TITLE;
  clearStorageSafely();
});

afterEach(() => {
  // 兜底释放：用例中途失败时也不把监听 / 连接 / 样式漏给下一个用例。
  for (const dispose of disposers.splice(0)) dispose();
  styleNode()?.remove();
  clearStorageSafely();
  // titleFlasher 是模块级单例：固定令牌接盘后 restore 只认当前归属者，故这一步能清掉残留闪烁。
  titleFlasher.flash("__reset__", RESET_OWNER);
  titleFlasher.restore(RESET_OWNER);
  document.title = BASE_TITLE;
  Reflect.deleteProperty(document, "visibilityState");
});

afterAll(() => {
  globalThis.EventSource = RealEventSource;
});

describe("apply：正常装配与卸载", () => {
  it("装配注入页面样式并建立 SSE；卸载后样式被摘、连接被关、标题复位", () => {
    const { effects } = boot();

    expect(styleNode()).not.toBeNull();
    expect(FakeEventSource.instances).toHaveLength(1);
    const source = FakeEventSource.instances[0]!;
    expect(source.closed).toBe(false);

    setVisibility("hidden");
    deliverNotify(source, "任务完成");
    expect(document.title).toBe("🔔 任务完成");

    expect(effects).toHaveLength(1);
    effects[0]!();

    expect(styleNode()).toBeNull();
    expect(source.closed).toBe(true);
    expect(document.title).toBe(BASE_TITLE);
  });
});

describe("apply：装配中途同步抛错（R5）", () => {
  it("apply 只 warn 不抛出，抛错前建立的样式仍被登记，释放后从页面摘除", () => {
    const { effects } = boot({ localeThrows: true });

    expect(effects).toHaveLength(1);
    expect(styleNode()).not.toBeNull();

    effects[0]!();

    expect(styleNode()).toBeNull();
  });

  it("apply 中途抛错时不向外抛：宿主不会因一次可降级失败看到异常", () => {
    // 走 boot 而不是裸 apply：这次装配捕获到的释放点同样要进兜底清单，否则它挂上的
    // visibilitychange 监听会漏给后续用例（与文件头的状态纪律自相矛盾）。
    // 客户端 apply 是同步形态（见 boot 的注释），所以这里同步断言成立。
    expect(() => boot({ localeThrows: true })).not.toThrow();
  });
});

describe("apply：visibilitychange 监听的摘除", () => {
  it("装载期回前台会还原标题；卸载后同样的回前台不再还原（监听已摘）", () => {
    const { effects } = boot();
    const source = FakeEventSource.instances[0]!;

    setVisibility("hidden");
    deliverNotify(source, "第一条");
    expect(document.title).toBe("🔔 第一条");

    setVisibility("visible");
    dispatchVisibilityChange();
    expect(document.title).toBe(BASE_TITLE);

    effects[0]!();

    // 假连接的 onmessage 闭包仍在手里：卸载后还能用同一个归属者再闪一次，
    // 于是「回前台会不会还原」就只取决于监听还在不在。
    setVisibility("hidden");
    deliverNotify(source, "第二条");
    expect(document.title).toBe("🔔 第二条");

    setVisibility("visible");
    dispatchVisibilityChange();

    expect(document.title).toBe("🔔 第二条");
  });
});

describe("apply：页面级单例的归属判定", () => {
  it("两次装配后触发先装实例的清理：它的连接被关，但后装实例的样式仍在", () => {
    const first = boot();
    const second = boot();

    expect(styleNode()).not.toBeNull();
    expect(FakeEventSource.instances).toHaveLength(2);

    first.effects[0]!();

    expect(FakeEventSource.instances[0]!.closed).toBe(true);
    expect(FakeEventSource.instances[1]!.closed).toBe(false);
    expect(styleNode()).not.toBeNull();

    second.effects[0]!();

    expect(styleNode()).toBeNull();
  });
});

describe("apply：locale 绑定必须带接收者调用", () => {
  // 宿主 bind 依赖 this：旧代码把方法摘出再调会抛，失败被 catch 吞掉后整面板回落 key 本体。
  // 本用例在旧代码下红在第一条断言（t 回落为 key 本体）。
  it("装配后 t 即返回译文；切语言后订阅重绑跟随", () => {
    const service = new ThisSensitiveLocale();
    boot({ localeService: service });
    expect(t("tabLabel")).toBe("Notification center");
    service.setLocale("zh");
    expect(t("tabLabel")).toBe("通知中心");
  });
});

// ------------------------------------------------------------ 全局发送测试后的历史自动刷新（NTF-BUG-01 / #20 / B2）
// 时间与网络纪律：仅假 setTimeout/clearTimeout/Date；逐个定时器推进并排空微任务。
const advance = advanceStepwiseTo;
async function mountHistoryTab() {
  const view = await mountSettingsCard(apply, disposers);
  await clickAct(view.container, "通知记录");
  return view;
}
function registerBasicRefreshCases(): void {
  it("首读空后归档：仅发一次 POST，有界重试后自动显示并刷新状态后停止", async () => {
    const ctrl = new ControlledFetch();
    ctrl.onPostTest = (req) => {
      req.resolve(jsonResp({ ok: true, sseConnections: 1, testId: "tid-basic-1" }));
    };
    globalThis.fetch = ctrl.impl;
    const view = await mountHistoryTab();
    const baseGets = ctrl.count("GET", "/api/dsh-notifier/history");
    const baseStatus = ctrl.statusReads;
    await clickAct(view.container, "发送测试通知");
    expect(ctrl.count("POST", "/api/dsh-notifier/test")).toBe(1);
    expect(items(view.container)).toEqual([]);
    ctrl.historyAuto = [mkTest(1_700_000_001_000, "R12-NEW-TEST", "ok", "browser", "tid-basic-1")];
    await advance(300);
    expect(items(view.container).join("\n")).toContain("R12-NEW-TEST");
    expect(ctrl.count("POST", "/api/dsh-notifier/test")).toBe(1);
    expect(ctrl.statusReads).toBeGreaterThan(baseStatus);
    const settled = ctrl.count("GET", "/api/dsh-notifier/history");
    expect(settled).toBeGreaterThan(baseGets + 1);
    await advance(20_000);
    expect(ctrl.count("GET", "/api/dsh-notifier/history")).toBe(settled);
  });
  it("首读已有结果（POST 受理时产生新记录）：立即显示且不再继续轮询", async () => {
    const ctrl = new ControlledFetch();
    ctrl.onPostTest = (req) => {
      ctrl.historyAuto = [
        mkTest(1_700_000_002_000, "R12-FAST-TEST", "ok", "browser", "tid-basic-2"),
      ];
      req.resolve(jsonResp({ ok: true, sseConnections: 1, testId: "tid-basic-2" }));
    };
    globalThis.fetch = ctrl.impl;
    const view = await mountHistoryTab();
    await clickAct(view.container, "发送测试通知");
    expect(items(view.container).join("\n")).toContain("R12-FAST-TEST");
    const done = ctrl.count("GET", "/api/dsh-notifier/history");
    await advance(15_000);
    expect(ctrl.count("GET", "/api/dsh-notifier/history")).toBe(done);
  });
  it("已有旧 test 且满 10 条、穿插其他事件且新 test ts 更小时仍精准收敛", async () => {
    const ctrl = new ControlledFetch();
    const initial = Array.from({ length: 10 }, (_, i) =>
      mkTest(1_700_000_000_000 + i * 100, `OLD-${i}`),
    );
    ctrl.historyAuto = initial;
    globalThis.fetch = ctrl.impl;
    const view = await mountHistoryTab();
    expect(items(view.container)).toHaveLength(10);
    await clickAct(view.container, "发送测试通知");
    const withDone = [
      ...initial,
      { ts: 1_700_000_005_000, kind: "done", title: "OTHER-DONE", message: "完成" },
    ];
    ctrl.historyAuto = withDone;
    await advance(300);
    expect(items(view.container).join("\n")).toContain("OTHER-DONE");
    const before = ctrl.count("GET", "/api/dsh-notifier/history");
    ctrl.historyAuto = [...withDone, mkTest(1_700_000_004_500, "SLOW-LOW-TS")];
    await advance(500);
    expect(ctrl.count("GET", "/api/dsh-notifier/history")).toBeGreaterThan(before);
    expect(items(view.container).join("\n")).toContain("SLOW-LOW-TS");
  });
  it("POST /test 失败：不进入发送后历史轮询", async () => {
    const ctrl = new ControlledFetch();
    let getsAtPostFail = 0;
    ctrl.onPostTest = (req) => {
      getsAtPostFail = ctrl.count("GET", "/api/dsh-notifier/history");
      req.resolve(jsonResp({ ok: false, error: "boom" }, 500));
    };
    globalThis.fetch = ctrl.impl;
    const view = await mountHistoryTab();
    const baseGets = ctrl.count("GET", "/api/dsh-notifier/history");
    await clickAct(view.container, "发送测试通知");
    expect(ctrl.count("POST", "/api/dsh-notifier/test")).toBe(1);
    expect(getsAtPostFail).toBeLessThanOrEqual(baseGets + 1);
    await advance(20_000);
    expect(ctrl.count("GET", "/api/dsh-notifier/history")).toBe(getsAtPostFail);
  });
  it("GET 暂时失败保留已显示内容，下一轮成功自动恢复", async () => {
    const ctrl = new ControlledFetch();
    ctrl.historyAuto = [mkTest(1_700_000_000_001, "KEEP-ME")];
    globalThis.fetch = ctrl.impl;
    const view = await mountHistoryTab();
    let postDone = false;
    let postReadCount = 0;
    ctrl.onPostTest = (req) => {
      postDone = true;
      req.resolve(jsonResp({ ok: true, sseConnections: 1 }));
    };
    ctrl.onHistory = (req) => {
      if (!postDone) {
        req.resolve(jsonResp({ ok: true, records: [mkTest(1_700_000_000_001, "KEEP-ME")] }));
        return;
      }
      postReadCount += 1;
      if (postReadCount === 1) req.reject(new Error("transient"));
      else
        req.resolve(
          jsonResp({
            ok: true,
            records: [
              mkTest(1_700_000_000_001, "KEEP-ME"),
              mkTest(1_700_000_000_900, "RECOVERED-TEST"),
            ],
          }),
        );
    };
    await clickAct(view.container, "发送测试通知");
    expect(items(view.container).join("\n")).toContain("KEEP-ME");
    await advance(300);
    expect(items(view.container).join("\n")).toContain("RECOVERED-TEST");
  });
}
function registerLifecycleAndConcurrencyCases(): void {
  it("总时限不依赖 fetch 遵守 abort；超时后下一轮测试重新读取基线", async () => {
    const ctrl = new ControlledFetch();
    const hanging: RecordedFetch[] = [];
    const postReadCounts: number[] = [];
    let historyReads = 0;
    ctrl.onHistory = (req) => {
      historyReads += 1;
      if (historyReads === 3) hanging.push(req);
      else req.resolve(jsonResp({ ok: true, records: [] }));
    };
    ctrl.onPostTest = (req) => {
      postReadCounts.push(historyReads);
      req.resolve(jsonResp({ ok: true, sseConnections: 1 }));
    };
    globalThis.fetch = (input, init) => ctrl.impl(input, { ...init, signal: undefined });
    const view = await mountHistoryTab();

    await clickAct(view.container, "发送测试通知");
    expect(hanging).toHaveLength(1);
    expect(postReadCounts).toEqual([2]);
    await advance(15_000);

    await clickAct(view.container, "发送测试通知");
    expect(postReadCounts).toEqual([2, 4]);
  });
  it("覆盖约 10 秒延迟归档，并在预算耗尽或卸载时停止且中止挂起请求", async () => {
    const ctrl = new ControlledFetch();
    globalThis.fetch = ctrl.impl;
    const view = await mountHistoryTab();
    await clickAct(view.container, "发送测试通知");
    await advance(9_900);
    expect(items(view.container)).toEqual([]);
    ctrl.historyAuto = [mkTest(1_700_000_010_200, "TEN-SECOND-TEST")];
    await advance(2_000);
    expect(items(view.container).join("\n")).toContain("TEN-SECOND-TEST");
    ctrl.onHistory = (req) =>
      req.resolve(jsonResp({ ok: true, records: [mkTest(1_700_000_010_200, "TEN-SECOND-TEST")] }));
    await clickAct(view.container, "发送测试通知");
    await advance(20_000);
    const exhausted = ctrl.count("GET", "/api/dsh-notifier/history");
    await advance(20_000);
    expect(ctrl.count("GET", "/api/dsh-notifier/history")).toBe(exhausted);
    let hung: AbortSignal | undefined;
    ctrl.onHistory = (req) => {
      hung = req.signal;
    };
    await clickAct(view.container, "发送测试通知");
    const preUnmount = ctrl.count("GET", "/api/dsh-notifier/history");
    view.unmount();
    expect(hung?.aborted).toBe(true);
    await advance(20_000);
    expect(ctrl.count("GET", "/api/dsh-notifier/history")).toBe(preUnmount);
  });
  it("重叠点击不并行暴涨且晚到旧响应不覆盖新列表", async () => {
    const ctrl = new ControlledFetch();
    globalThis.fetch = ctrl.impl;
    const view = await mountHistoryTab();
    const pending: RecordedFetch[] = [];
    ctrl.onHistory = (req) => pending.push(req);
    await clickAct(view.container, "发送测试通知");
    await clickAct(view.container, "发送测试通知");
    const active = pending.filter((r) => r.signal?.aborted !== true);
    expect(active.length).toBeLessThanOrEqual(1);
    await act(async () => {
      active[0]!.resolve(
        jsonResp({
          ok: true,
          records: [mkTest(1_700_000_000_500, "FRESH-1"), mkTest(1_700_000_000_600, "FRESH-2")],
        }),
      );
      await flush();
    });
    if (pending[0] && pending[0] !== active[0])
      await act(async () => {
        pending[0]!.resolve(jsonResp({ ok: true, records: [] }));
        await flush();
      });
    expect(items(view.container).join("\n")).toContain("FRESH-2");
  });
  it("手动刷新乱序响应：晚到的旧 GET 不覆盖新结果", async () => {
    const ctrl = new ControlledFetch();
    globalThis.fetch = ctrl.impl;
    const view = await mountHistoryTab();
    const pending: RecordedFetch[] = [];
    ctrl.onHistory = (req) => pending.push(req);
    fireEvent.click(btn(view.container, "刷新"));
    fireEvent.click(btn(view.container, "刷新"));
    await act(async () => {
      pending[1]!.resolve(
        jsonResp({ ok: true, records: [mkTest(1_700_000_001_000, "NEWER-MANUAL")] }),
      );
      await flush();
    });
    await act(async () => {
      pending[0]!.resolve(
        jsonResp({ ok: true, records: [mkTest(1_700_000_000_100, "STALE-MANUAL")] }),
      );
      await flush();
    });
    expect(items(view.container).join("\n")).toContain("NEWER-MANUAL");
    expect(items(view.container).join("\n")).not.toContain("STALE-MANUAL");
  });
  it("确认清空取消在飞轮询且晚到旧响应不回写旧记录", async () => {
    const ctrl = new ControlledFetch();
    ctrl.historyAuto = [mkTest(1_700_000_000_001, "OLD-BEFORE-CLEAR")];
    globalThis.fetch = ctrl.impl;
    const view = await mountHistoryTab();
    const pending: RecordedFetch[] = [];
    ctrl.onHistory = (req) => pending.push(req);
    await clickAct(view.container, "发送测试通知");
    ctrl.onHistory = null;
    await clickAct(view.container, "清理记录");
    await clickAct(view.container, "确认清理记录？");
    expect(pending[0]!.signal?.aborted).toBe(true);
    expect(items(view.container)).toEqual([]);
    await act(async () => {
      pending[0]!.resolve(
        jsonResp({ ok: true, records: [mkTest(1_700_000_000_001, "OLD-BEFORE-CLEAR")] }),
      );
      await flush();
    });
    expect(items(view.container)).toEqual([]);
  });
  it("单频道草稿测试仍走 dry-run，不触发全局历史轮询", async () => {
    const ctrl = new ControlledFetch();
    globalThis.fetch = ctrl.impl;
    const view = await mountHistoryTab();
    await clickAct(view.container, "通知频道");
    const baseGets = ctrl.count("GET", "/api/dsh-notifier/history");
    await clickAct(view.container, "发送测试");
    await advance(15_000);
    const posts = ctrl.callsOf("POST", "/api/dsh-notifier/test");
    expect(posts).toHaveLength(1);
    expect(JSON.parse(posts[0]!.bodyText)).toMatchObject({
      channelId: "browser",
      draft: { channels: expect.any(Array) },
    });
    expect(ctrl.count("GET", "/api/dsh-notifier/history")).toBe(baseGets);
  });
}
function registerB2ReproCases(): void {
  it("B2-H：上一笔 16s 晚归档后，t=17s 再点第 2 次必须自动出现两条（最新在前）", async () => {
    const ctrl = new ControlledFetch();
    globalThis.fetch = ctrl.impl;
    const view = await mountHistoryTab();
    expect(items(view.container)).toEqual([]);
    await clickAct(view.container, "发送测试通知");
    expect(ctrl.count("POST", "/api/dsh-notifier/test")).toBe(1);
    await advance(16_000);
    ctrl.log("archive", "FIRST-LATE");
    ctrl.historyAuto = [mkTest(1_700_000_000_000, "FIRST-LATE", "ok")];
    await advance(1_000);
    await clickAct(view.container, "发送测试通知");
    expect(ctrl.count("POST", "/api/dsh-notifier/test")).toBe(2);
    await advance(2_000);
    ctrl.log("archive", "SECOND-AFTER-LATE");
    ctrl.historyAuto = [
      mkTest(1_700_000_000_000, "FIRST-LATE", "ok"),
      mkTest(1_700_000_017_000, "SECOND-AFTER-LATE", "failed"),
    ];
    await advance(6_000);
    const list = items(view.container);
    console.log(
      "B2-H-TIMELINE=" +
        JSON.stringify({
          list,
          count: list.length,
          posts: ctrl.count("POST", "/api/dsh-notifier/test"),
          gets: ctrl.callsOf("GET", "/api/dsh-notifier/history").map((r) => r.atMs),
        }),
    );
    expect(list).toHaveLength(2);
    expect(list[0]).toContain("SECOND-AFTER-LATE");
    expect(list[0]).toContain("投递失败");
    expect(list[1]).toContain("FIRST-LATE");
    expect(list[1]).toContain("已投递");
    await clickAct(view.container, "刷新");
    expect(items(view.container)).toHaveLength(2);
  });

  it("B2-H 边界：预取失败/超时不吞点击、仍发唯一 POST，且基线不明时不误认旧记录", async () => {
    const ctrl = new ControlledFetch();
    ctrl.historyAuto = [mkTest(1_700_000_000_100, "STALE-OLD")];
    globalThis.fetch = ctrl.impl;
    const view = await mountHistoryTab();
    let failPrefetch = true;
    ctrl.onHistory = (req) => {
      if (failPrefetch) {
        failPrefetch = false;
        req.reject(new Error("prefetch failed"));
        return;
      }
      req.resolve(jsonResp({ ok: true, records: ctrl.historyAuto.slice() }));
    };
    await clickAct(view.container, "发送测试通知");
    expect(ctrl.count("POST", "/api/dsh-notifier/test")).toBe(1);
    const afterStart = ctrl.count("GET", "/api/dsh-notifier/history");
    ctrl.historyAuto = [
      mkTest(1_700_000_000_100, "STALE-OLD"),
      mkTest(1_700_000_000_600, "AFTER-PREFETCH-FAIL"),
    ];
    await advance(300);
    expect(ctrl.count("GET", "/api/dsh-notifier/history")).toBeGreaterThan(afterStart);
    expect(items(view.container).join("\n")).toContain("AFTER-PREFETCH-FAIL");
    expect(ctrl.count("POST", "/api/dsh-notifier/test")).toBe(1);
  });

  it("B2-H 边界：基线预取挂起超时后自动继续发送 POST 且不吞点击", async () => {
    const ctrl = new ControlledFetch();
    globalThis.fetch = ctrl.impl;
    const view = await mountHistoryTab();
    let abortedPrefetch = false;
    ctrl.onHistory = (req) => {
      if (!abortedPrefetch) {
        req.signal?.addEventListener("abort", () => {
          abortedPrefetch = true;
        });
        return;
      }
      req.resolve(jsonResp({ ok: true, records: ctrl.historyAuto.slice() }));
    };
    await clickAct(view.container, "发送测试通知");
    expect(ctrl.count("POST", "/api/dsh-notifier/test")).toBe(0);
    await advance(3_100);
    expect(abortedPrefetch).toBe(true);
    expect(ctrl.count("POST", "/api/dsh-notifier/test")).toBe(1);
  });

  it("B2-H 边界：重叠点击只归档一条不得提前停读，直到第二条出现", async () => {
    const ctrl = new ControlledFetch();
    globalThis.fetch = ctrl.impl;
    const view = await mountHistoryTab();
    await clickAct(view.container, "发送测试通知");
    await clickAct(view.container, "发送测试通知");
    expect(ctrl.count("POST", "/api/dsh-notifier/test")).toBe(2);
    ctrl.historyAuto = [mkTest(1_700_000_000_200, "OVERLAP-1")];
    await advance(500);
    const midGets = ctrl.count("GET", "/api/dsh-notifier/history");
    await advance(1_500);
    expect(ctrl.count("GET", "/api/dsh-notifier/history")).toBeGreaterThan(midGets);
    ctrl.historyAuto = [
      mkTest(1_700_000_000_200, "OVERLAP-1"),
      mkTest(1_700_000_001_200, "OVERLAP-2"),
    ];
    await advance(2_000);
    const list = items(view.container);
    expect(list).toHaveLength(2);
    expect(list[0]).toContain("OVERLAP-2");
    expect(list[1]).toContain("OVERLAP-1");
  });
}

function registerB2HExtraCases(): void {
  it("独立旧记录负例：发送前已存在的旧 test 不得被当作本次新结果提前停读", async () => {
    const ctrl = new ControlledFetch();
    ctrl.historyAuto = [mkTest(1_700_000_000_100, "PRE-EXISTING-OLD")];
    globalThis.fetch = ctrl.impl;
    const view = await mountHistoryTab();
    await clickAct(view.container, "发送测试通知");
    const afterFirst = ctrl.count("GET", "/api/dsh-notifier/history");
    ctrl.historyAuto = [
      mkTest(1_700_000_000_100, "PRE-EXISTING-OLD"),
      mkTest(1_700_000_000_500, "BRAND-NEW-TEST"),
    ];
    await advance(300);
    expect(ctrl.count("GET", "/api/dsh-notifier/history")).toBeGreaterThan(afterFirst);
    expect(items(view.container).join("\n")).toContain("BRAND-NEW-TEST");
  });

  it("B2-H 边界：首次加载 GET /history 尚未返回时点击，挂载旧读不覆盖新结果", async () => {
    const ctrl = new ControlledFetch();
    let mountRead: RecordedFetch | null = null;
    ctrl.onHistory = (req) => {
      if (mountRead === null) mountRead = req;
      else req.resolve(jsonResp({ ok: true, records: ctrl.historyAuto.slice() }));
    };
    globalThis.fetch = ctrl.impl;
    const view = await mountHistoryTab();
    expect(mountRead).not.toBeNull();
    await clickAct(view.container, "发送测试通知");
    ctrl.historyAuto = [mkTest(1_700_000_000_900, "AFTER-PENDING-LOAD")];
    await advance(300);
    expect(items(view.container).join("\n")).toContain("AFTER-PENDING-LOAD");
    await act(async () => {
      mountRead!.resolve(jsonResp({ ok: true, records: [] }));
      await flush();
    });
    expect(items(view.container).join("\n")).toContain("AFTER-PENDING-LOAD");
  });

  it("B2-H 生命周期：POST 在卸载后才返回 200，不得重启轮询或发 GET", async () => {
    const ctrl = new ControlledFetch();
    let heldPost: RecordedFetch | null = null;
    ctrl.onPostTest = (req) => {
      heldPost = req;
    };
    globalThis.fetch = ctrl.impl;
    const view = await mountHistoryTab();
    await clickAct(view.container, "发送测试通知");
    const preUnmountGets = ctrl.count("GET", "/api/dsh-notifier/history");
    view.unmount();
    await act(async () => {
      heldPost!.resolve(jsonResp({ ok: true, sseConnections: 1 }));
      await flush();
    });
    await advance(15_000);
    expect(ctrl.count("GET", "/api/dsh-notifier/history")).toBe(preUnmountGets);
  });

  it("B2-H 乱序基线：较旧预取晚于手动刷新返回，不得把刷新中已见旧记录算作本次归档", async () => {
    const ctrl = new ControlledFetch();
    const unrelated = mkTest(1_700_000_000_100, "VISIBLE-BEFORE-POST");
    const newRecord = mkTest(1_700_000_000_500, "ACTUAL-POST-ARCHIVE");
    let heldPrefetch: RecordedFetch | null = null;
    let historyReads = 0;
    ctrl.onHistory = (req) => {
      historyReads += 1;
      if (historyReads === 1) {
        req.resolve(jsonResp({ ok: true, records: [] }));
      } else if (historyReads === 2) {
        heldPrefetch = req;
      } else if (historyReads === 3) {
        req.resolve(jsonResp({ ok: true, records: [unrelated] }));
      } else {
        req.resolve(jsonResp({ ok: true, records: ctrl.historyAuto.slice() }));
      }
    };
    globalThis.fetch = ctrl.impl;
    const view = await mountHistoryTab();
    await clickAct(view.container, "发送测试通知");
    expect(heldPrefetch).not.toBeNull();
    expect(ctrl.count("POST", "/api/dsh-notifier/test")).toBe(0);

    await clickAct(view.container, "刷新");
    expect(items(view.container).join("\n")).toContain("VISIBLE-BEFORE-POST");
    ctrl.historyAuto = [unrelated];
    await act(async () => {
      heldPrefetch!.resolve(jsonResp({ ok: true, records: [] }));
      await flush();
    });
    expect(ctrl.count("POST", "/api/dsh-notifier/test")).toBe(1);
    expect(historyReads).toBe(4);

    ctrl.historyAuto = [unrelated, newRecord];
    await advance(300);
    expect(historyReads).toBeGreaterThan(4);
    expect(items(view.container).join("\n")).toContain("ACTUAL-POST-ARCHIVE");
  });
}

async function armAndConfirmClear(container: HTMLElement): Promise<void> {
  await clickAct(container, "清理记录");
  await clickAct(container, "确认清理记录？");
}

function registerClearTimingCases(): void {
  it("R1-T01：服务端已清空且 DELETE 响应迟回，后发通知延迟归档后仍自动显示一次并停止轮询", async () => {
    const ctrl = new ControlledFetch();
    ctrl.historyAuto = [mkTest(1_700_000_000_100, "OLD-BEFORE-CLEAR")];
    let heldDelete: RecordedFetch | null = null;
    ctrl.onDeleteHistory = (req) => {
      ctrl.historyAuto = [];
      heldDelete = req;
    };
    globalThis.fetch = ctrl.impl;
    const view = await mountHistoryTab();
    expect(items(view.container).join("\n")).toContain("OLD-BEFORE-CLEAR");

    await armAndConfirmClear(view.container);
    expect(heldDelete).not.toBeNull();
    expect(ctrl.historyAuto).toEqual([]);

    await clickAct(view.container, "发送测试通知");
    expect(ctrl.count("POST", "/api/dsh-notifier/test")).toBe(1);

    await advance(600);
    await act(async () => {
      heldDelete!.resolve(jsonResp({ ok: true, removed: 1 }));
      await flush();
    });

    await advance(3_400);
    ctrl.historyAuto = [mkTest(1_700_000_004_000, "D-NEW-AFTER-CLEAR")];
    await advance(3_000);

    const list = items(view.container);
    expect(list).toHaveLength(1);
    expect(list[0]).toContain("D-NEW-AFTER-CLEAR");
    const settledGets = ctrl.count("GET", "/api/dsh-notifier/history");
    await advance(20_000);
    expect(ctrl.count("GET", "/api/dsh-notifier/history")).toBe(settledGets);
  });

  it("R1-T02：后发通知已归档并显示后旧 DELETE 响应才返回，新记录不被清空且最终仍显示一次", async () => {
    const ctrl = new ControlledFetch();
    ctrl.historyAuto = [mkTest(1_700_000_000_100, "OLD-BEFORE-CLEAR")];
    let heldDelete: RecordedFetch | null = null;
    let holdPostDeleteReload = false;
    let heldReload: RecordedFetch | null = null;
    ctrl.onDeleteHistory = (req) => {
      ctrl.historyAuto = [];
      heldDelete = req;
    };
    ctrl.onPostTest = (req) => {
      ctrl.historyAuto = [mkTest(1_700_000_001_500, "POST-CLEAR-ALREADY-SHOWN")];
      req.resolve(jsonResp({ ok: true, sseConnections: 1 }));
    };
    ctrl.onHistory = (req) => {
      if (holdPostDeleteReload) {
        heldReload = req;
        return;
      }
      req.resolve(jsonResp({ ok: true, records: ctrl.historyAuto.slice() }));
    };
    globalThis.fetch = ctrl.impl;
    const view = await mountHistoryTab();

    await armAndConfirmClear(view.container);
    await clickAct(view.container, "发送测试通知");
    expect(items(view.container)).toHaveLength(1);
    expect(items(view.container)[0]).toContain("POST-CLEAR-ALREADY-SHOWN");

    holdPostDeleteReload = true;
    await act(async () => {
      heldDelete!.resolve(jsonResp({ ok: true, removed: 1 }));
      await flush();
    });
    // 旧 DELETE 响应到达时，已显示的清空后新记录不得被清回空态（即便后续重读暂时挂起或失败）。
    expect(items(view.container)).toHaveLength(1);
    expect(items(view.container)[0]).toContain("POST-CLEAR-ALREADY-SHOWN");

    if (heldReload !== null) {
      await act(async () => {
        heldReload!.resolve(jsonResp({ ok: true, records: ctrl.historyAuto.slice() }));
        await flush();
      });
    }
    expect(items(view.container)).toHaveLength(1);
    expect(items(view.container)[0]).toContain("POST-CLEAR-ALREADY-SHOWN");
  });

  it("R1-T03：清空前在途历史 GET 迟回，不能复活已删除的旧记录", async () => {
    const ctrl = new ControlledFetch();
    const oldRec = mkTest(1_700_000_000_100, "STALE-OLD-RECORD");
    ctrl.historyAuto = [oldRec];
    globalThis.fetch = ctrl.impl;
    const view = await mountHistoryTab();

    let heldPreClearGet: RecordedFetch | null = null;
    ctrl.onHistory = (req) => {
      if (heldPreClearGet === null) {
        heldPreClearGet = req;
        return;
      }
      req.resolve(jsonResp({ ok: true, records: ctrl.historyAuto.slice() }));
    };
    await clickAct(view.container, "刷新");
    expect(heldPreClearGet).not.toBeNull();

    await armAndConfirmClear(view.container);
    expect(items(view.container)).toEqual([]);

    await act(async () => {
      heldPreClearGet!.resolve(jsonResp({ ok: true, records: [oldRec] }));
      await flush();
    });
    expect(items(view.container)).toEqual([]);
  });

  it.each([
    {
      label: "旧清空迟回成功",
      resolveOld: (r: RecordedFetch) => r.resolve(jsonResp({ ok: true, removed: 1 })),
    },
    {
      label: "旧清空迟回失败",
      resolveOld: (r: RecordedFetch) => r.resolve(jsonResp({ ok: false, error: "old-500" }, 500)),
    },
  ])(
    "R1-T09：连续清空响应乱序（$label）不得取消后续有效轮询或产生过期提示",
    async ({ resolveOld }) => {
      const ctrl = new ControlledFetch();
      ctrl.historyAuto = [mkTest(1_700_000_000_100, "OLD-1")];
      const deletes: RecordedFetch[] = [];
      ctrl.onDeleteHistory = (req) => {
        ctrl.historyAuto = [];
        deletes.push(req);
      };
      globalThis.fetch = ctrl.impl;
      const view = await mountHistoryTab();

      await armAndConfirmClear(view.container);
      expect(deletes).toHaveLength(1);

      // 两次清空之间发送一次中间通知并归档
      ctrl.onPostTest = (req) => {
        ctrl.historyAuto = [mkTest(1_700_000_001_000, "MID-ITEM")];
        req.resolve(jsonResp({ ok: true, sseConnections: 1 }));
      };
      await clickAct(view.container, "发送测试通知");
      expect(items(view.container).join("\n")).toContain("MID-ITEM");

      // 发起第二次清空并率先成功
      await armAndConfirmClear(view.container);
      expect(deletes).toHaveLength(2);
      await act(async () => {
        deletes[1]!.resolve(jsonResp({ ok: true, removed: 1 }));
        await flush();
      });
      expect(items(view.container)).toEqual([]);

      // 第二次清空后再发新通知（延迟归档），随后第一次旧清空响应迟回
      ctrl.onPostTest = null;
      await clickAct(view.container, "发送测试通知");
      clearToasts();
      const getsBeforeStaleDelete = ctrl.count("GET", "/api/dsh-notifier/history");
      await act(async () => {
        resolveOld(deletes[0]!);
        await flush();
      });
      expect(toasts()).toEqual([]);
      expect(ctrl.count("GET", "/api/dsh-notifier/history")).toBe(getsBeforeStaleDelete);

      await advance(500);
      ctrl.historyAuto = [mkTest(1_700_000_005_000, "LATEST-AFTER-CLEAR-2")];
      await advance(3_000);
      const list = items(view.container);
      expect(list).toHaveLength(1);
      expect(list[0]).toContain("LATEST-AFTER-CLEAR-2");
    },
  );

  it("R1-T10：清空失败不取消已有轮询；清空在飞期间新发送独立归档且预取与二次确认定时器可控", async () => {
    const ctrl = new ControlledFetch();
    const deletes: RecordedFetch[] = [];
    ctrl.onDeleteHistory = (req) => {
      deletes.push(req);
    };
    globalThis.fetch = ctrl.impl;
    const view = await mountHistoryTab();

    // (a) 已有轮询等待归档期间发起清空但 DELETE 失败 -> 原轮询不被错误取消
    await clickAct(view.container, "发送测试通知");
    await armAndConfirmClear(view.container);
    expect(deletes).toHaveLength(1);
    await act(async () => {
      deletes[0]!.resolve(jsonResp({ ok: false, error: "disk-busy" }, 500));
      await flush();
    });
    expect(toasts().join("\n")).toContain("清空失败");
    ctrl.historyAuto = [mkTest(1_700_000_001_000, "SURVIVED-FAILED-CLEAR")];
    await advance(500);
    expect(items(view.container).join("\n")).toContain("SURVIVED-FAILED-CLEAR");

    // (b) 已有轮询等待旧通知时发起清空（服务端实际清空），清空响应返回前又发起新发送 ->
    // 旧轮询在清空成功后不再干扰，新发送独立完成归档并在预算内停止
    await clickAct(view.container, "发送测试通知");
    await armAndConfirmClear(view.container);
    expect(deletes).toHaveLength(2);
    ctrl.historyAuto = [];
    await clickAct(view.container, "发送测试通知");
    await act(async () => {
      deletes[1]!.resolve(jsonResp({ ok: true, removed: 1 }));
      await flush();
    });
    await advance(400);
    ctrl.historyAuto = [mkTest(1_700_000_005_000, "POST-CLEAR-INDEPENDENT")];
    await advance(2_000);
    const list = items(view.container);
    expect(list).toHaveLength(1);
    expect(list[0]).toContain("POST-CLEAR-INDEPENDENT");
    const settled = ctrl.count("GET", "/api/dsh-notifier/history");
    await advance(20_000);
    expect(ctrl.count("GET", "/api/dsh-notifier/history")).toBe(settled);

    // (c) 清空前已启动的基线预取在清空成功后被中止且不补发 POST；卸载同时清理二次确认定时器
    let heldPrefetch: RecordedFetch | null = null;
    ctrl.onHistory = (req) => {
      if (heldPrefetch === null) {
        heldPrefetch = req;
        return;
      }
      req.resolve(jsonResp({ ok: true, records: ctrl.historyAuto.slice() }));
    };
    const postsBefore = ctrl.count("POST", "/api/dsh-notifier/test");
    await clickAct(view.container, "发送测试通知");
    expect(heldPrefetch).not.toBeNull();
    await armAndConfirmClear(view.container);
    expect(deletes).toHaveLength(3);
    await act(async () => {
      deletes[2]!.resolve(jsonResp({ ok: true, removed: 1 }));
      await flush();
    });
    expect(heldPrefetch!.signal?.aborted).toBe(true);
    expect(ctrl.count("POST", "/api/dsh-notifier/test")).toBe(postsBefore);

    // 仅点击一次“清理记录”进入二次确认态后直接卸载，二次确认定时器应随卸载立即清理
    const timersBeforeArm = vi.getTimerCount();
    await clickAct(view.container, "清理记录");
    expect(btn(view.container, "确认清理记录？")).not.toBeNull();
    expect(vi.getTimerCount()).toBe(timersBeforeArm + 1);
    clearToasts();
    view.unmount();
    expect(vi.getTimerCount()).toBe(timersBeforeArm);
  });
}

function registerClearUnmountCases(): void {
  it("R1-T05：卸载后旧 DELETE 成功响应返回，无新增历史 GET、无成功提示", async () => {
    const ctrl = new ControlledFetch();
    ctrl.historyAuto = [mkTest(1_700_000_000_100, "OLD-ON-UNMOUNT")];
    let heldDelete: RecordedFetch | null = null;
    ctrl.onDeleteHistory = (req) => {
      ctrl.historyAuto = [];
      heldDelete = req;
    };
    globalThis.fetch = ctrl.impl;
    const view = await mountHistoryTab();

    await armAndConfirmClear(view.container);
    expect(heldDelete).not.toBeNull();
    view.unmount();
    clearToasts();
    const getsAfterUnmount = ctrl.count("GET", "/api/dsh-notifier/history");

    await act(async () => {
      heldDelete!.resolve(jsonResp({ ok: true, removed: 1 }));
      await flush();
    });
    expect(ctrl.count("GET", "/api/dsh-notifier/history")).toBe(getsAfterUnmount);
    expect(toasts()).toEqual([]);
  });

  it.each([
    {
      label: "HTTP 500",
      failDelete: (req: RecordedFetch) => req.resolve(jsonResp({ ok: false, error: "boom" }, 500)),
    },
    {
      label: "网络异常",
      failDelete: (req: RecordedFetch) => req.reject(new Error("network-down")),
    },
  ])(
    "R1-T06：卸载后旧 DELETE 失败响应（$label）返回，无新增历史 GET、无错误提示",
    async ({ failDelete }) => {
      const ctrl = new ControlledFetch();
      ctrl.historyAuto = [mkTest(1_700_000_000_100, "OLD-ON-FAIL")];
      let heldDelete: RecordedFetch | null = null;
      ctrl.onDeleteHistory = (req) => {
        heldDelete = req;
      };
      globalThis.fetch = ctrl.impl;
      const view = await mountHistoryTab();

      await armAndConfirmClear(view.container);
      expect(heldDelete).not.toBeNull();
      view.unmount();
      clearToasts();
      const getsAfterUnmount = ctrl.count("GET", "/api/dsh-notifier/history");

      await act(async () => {
        failDelete(heldDelete!);
        await flush();
      });
      expect(ctrl.count("GET", "/api/dsh-notifier/history")).toBe(getsAfterUnmount);
      expect(toasts()).toEqual([]);
    },
  );

  it.each([
    {
      label: "旧清空迟回成功",
      settleOld: (req: RecordedFetch) => req.resolve(jsonResp({ ok: true, removed: 1 })),
    },
    {
      label: "旧清空迟回失败",
      settleOld: (req: RecordedFetch) =>
        req.resolve(jsonResp({ ok: false, error: "late-err" }, 500)),
    },
  ])(
    "R1-T07：卸载后重新挂载，旧实例 DELETE（$label）不影响新实例读取、发送与清空",
    async ({ settleOld }) => {
      const ctrl = new ControlledFetch();
      ctrl.historyAuto = [mkTest(1_700_000_000_100, "INSTANCE-1-OLD")];
      let firstDelete: RecordedFetch | null = null;
      ctrl.onDeleteHistory = (req) => {
        if (firstDelete === null) {
          ctrl.historyAuto = [];
          firstDelete = req;
          return;
        }
        ctrl.historyAuto = [];
        req.resolve(jsonResp({ ok: true, removed: 1 }));
      };
      globalThis.fetch = ctrl.impl;

      const first = await mountHistoryTab();
      await armAndConfirmClear(first.container);
      expect(firstDelete).not.toBeNull();
      first.unmount();
      clearToasts();

      const second = await mountHistoryTab();
      expect(items(second.container)).toEqual([]);
      await clickAct(second.container, "发送测试通知");
      clearToasts();
      const getsBeforeOldResolve = ctrl.count("GET", "/api/dsh-notifier/history");

      await act(async () => {
        settleOld(firstDelete!);
        await flush();
      });
      expect(ctrl.count("GET", "/api/dsh-notifier/history")).toBe(getsBeforeOldResolve);
      expect(toasts()).toEqual([]);

      await advance(500);
      ctrl.historyAuto = [mkTest(1_700_000_002_000, "INSTANCE-2-NEW")];
      await advance(2_000);
      expect(items(second.container)).toHaveLength(1);
      expect(items(second.container)[0]).toContain("INSTANCE-2-NEW");

      // 新实例自身仍可正常清空
      await armAndConfirmClear(second.container);
      expect(items(second.container)).toEqual([]);
      expect(toasts().join("\n")).toContain("已清空 1 条通知记录");
    },
  );

  it("R1-T08：正常挂载期清空成功与失败保持原有用户反馈与列表语义", async () => {
    const ctrl = new ControlledFetch();
    ctrl.historyAuto = [mkTest(1_700_000_000_100, "KEEP-1"), mkTest(1_700_000_000_200, "KEEP-2")];
    let shouldFail = true;
    ctrl.onDeleteHistory = (req) => {
      if (shouldFail) {
        req.resolve(jsonResp({ ok: false, error: "forbidden" }, 500));
        return;
      }
      ctrl.historyAuto = [];
      req.resolve(jsonResp({ ok: true, removed: 2 }));
    };
    globalThis.fetch = ctrl.impl;
    const view = await mountHistoryTab();
    expect(items(view.container)).toHaveLength(2);

    clearToasts();
    await armAndConfirmClear(view.container);
    expect(items(view.container)).toHaveLength(2);
    expect(toasts().join("\n")).toContain("清空失败");

    shouldFail = false;
    clearToasts();
    await armAndConfirmClear(view.container);
    expect(items(view.container)).toEqual([]);
    expect(toasts().join("\n")).toContain("已清空 2 条通知记录");
  });
}

function registerClearF1RegressionCases(): void {
  it("F1-T01：DELETE 在途刷新早回旧快照且清空后首读失败，网络恢复后旧记录不得残留", async () => {
    const ctrl = new ControlledFetch();
    const oldRec = mkTest(1_700_000_000_100, "PREVIOUS-ROW-EARLY");
    ctrl.historyAuto = [oldRec];
    let heldDelete: RecordedFetch | null = null;
    ctrl.onDeleteHistory = (req) => {
      heldDelete = req;
    };
    globalThis.fetch = ctrl.impl;
    const view = await mountHistoryTab();
    expect(items(view.container).join("\n")).toContain("PREVIOUS-ROW-EARLY");

    await armAndConfirmClear(view.container);
    expect(heldDelete).not.toBeNull();

    // 服务端尚未完成删除时点击刷新，旧快照在 DELETE 响应前即返回
    await clickAct(view.container, "刷新");
    expect(items(view.container).join("\n")).toContain("PREVIOUS-ROW-EARLY");

    // 服务端实际清空，清空后首次重读模拟单次网络故障
    ctrl.historyAuto = [];
    let reloadFailed = false;
    ctrl.onHistory = (req) => {
      if (!reloadFailed) {
        reloadFailed = true;
        req.reject(new Error("transient reload error"));
        return;
      }
      req.resolve(jsonResp({ ok: true, records: ctrl.historyAuto.slice() }));
    };
    await act(async () => {
      heldDelete!.resolve(jsonResp({ ok: true, removed: 1 }));
      await flush();
    });

    expect(reloadFailed).toBe(true);
    expect(toasts().join("\n")).toContain("已清空 1 条通知记录");
    expect(items(view.container)).toEqual([]);

    await advance(2_000);
    expect(items(view.container)).toEqual([]);
    const settledGets = ctrl.count("GET", "/api/dsh-notifier/history");
    await advance(15_000);
    expect(ctrl.count("GET", "/api/dsh-notifier/history")).toBe(settledGets);
  });

  it("F1-T02：DELETE 在途刷新迟回旧快照且清空后首读失败，旧记录不得复活且重读有界", async () => {
    const ctrl = new ControlledFetch();
    const oldRec = mkTest(1_700_000_000_200, "PREVIOUS-ROW-LATE");
    ctrl.historyAuto = [oldRec];
    let heldDelete: RecordedFetch | null = null;
    let heldStaleGet: RecordedFetch | null = null;
    ctrl.onDeleteHistory = (req) => {
      heldDelete = req;
    };
    globalThis.fetch = ctrl.impl;
    const view = await mountHistoryTab();

    await armAndConfirmClear(view.container);
    ctrl.onHistory = (req) => {
      heldStaleGet = req;
    };
    await clickAct(view.container, "刷新");
    expect(heldStaleGet).not.toBeNull();

    ctrl.historyAuto = [];
    let reloadFailed = false;
    ctrl.onHistory = (req) => {
      if (!reloadFailed) {
        reloadFailed = true;
        req.reject(new Error("transient reload error"));
        return;
      }
      req.resolve(jsonResp({ ok: true, records: ctrl.historyAuto.slice() }));
    };
    await act(async () => {
      heldDelete!.resolve(jsonResp({ ok: true, removed: 1 }));
      await flush();
    });
    expect(reloadFailed).toBe(true);
    expect(items(view.container)).toEqual([]);

    // 释放清空前捕获的旧快照，不得复活已删除记录
    await act(async () => {
      heldStaleGet!.resolve(jsonResp({ ok: true, records: [oldRec] }));
      await flush();
    });
    expect(items(view.container)).toEqual([]);

    await advance(2_000);
    expect(items(view.container)).toEqual([]);
    const settledGets = ctrl.count("GET", "/api/dsh-notifier/history");
    await advance(15_000);
    expect(ctrl.count("GET", "/api/dsh-notifier/history")).toBe(settledGets);
  });

  it("F1-T03：清空后已显示合法新通知，自动重读短暂失败后仍保留并在恢复后保持一致", async () => {
    const ctrl = new ControlledFetch();
    ctrl.historyAuto = [mkTest(1_700_000_000_100, "OLD-ROW")];
    let heldDelete: RecordedFetch | null = null;
    ctrl.onDeleteHistory = (req) => {
      ctrl.historyAuto = [];
      heldDelete = req;
    };
    ctrl.onPostTest = (req) => {
      ctrl.historyAuto = [mkTest(1_700_000_001_000, "NEW-AFTER-CLEAR")];
      req.resolve(jsonResp({ ok: true, sseConnections: 1 }));
    };
    globalThis.fetch = ctrl.impl;
    const view = await mountHistoryTab();

    await armAndConfirmClear(view.container);
    await clickAct(view.container, "发送测试通知");
    expect(items(view.container)).toHaveLength(1);
    expect(items(view.container)[0]).toContain("NEW-AFTER-CLEAR");

    let reloadFailed = false;
    ctrl.onHistory = (req) => {
      if (!reloadFailed) {
        reloadFailed = true;
        req.reject(new Error("transient reload drop"));
        return;
      }
      req.resolve(jsonResp({ ok: true, records: ctrl.historyAuto.slice() }));
    };
    await act(async () => {
      heldDelete!.resolve(jsonResp({ ok: true, removed: 1 }));
      await flush();
    });

    expect(reloadFailed).toBe(true);
    expect(items(view.container)).toHaveLength(1);
    expect(items(view.container)[0]).toContain("NEW-AFTER-CLEAR");

    await advance(2_000);
    expect(items(view.container)).toHaveLength(1);
    expect(items(view.container)[0]).toContain("NEW-AFTER-CLEAR");
    const settledGets = ctrl.count("GET", "/api/dsh-notifier/history");
    await advance(15_000);
    expect(ctrl.count("GET", "/api/dsh-notifier/history")).toBe(settledGets);
  });

  it("F1-T04：清空后短暂读取失败恢复，归档中的合法新通知最终自动显示一次且轮询停止", async () => {
    const ctrl = new ControlledFetch();
    ctrl.historyAuto = [mkTest(1_700_000_000_100, "OLD-ROW")];
    let heldDelete: RecordedFetch | null = null;
    ctrl.onDeleteHistory = (req) => {
      ctrl.historyAuto = [];
      heldDelete = req;
    };
    globalThis.fetch = ctrl.impl;
    const view = await mountHistoryTab();

    await armAndConfirmClear(view.container);
    await clickAct(view.container, "发送测试通知");
    expect(ctrl.count("POST", "/api/dsh-notifier/test")).toBe(1);

    let failCount = 0;
    ctrl.onHistory = (req) => {
      if (failCount < 2) {
        failCount += 1;
        req.reject(new Error("transient history fail"));
        return;
      }
      req.resolve(jsonResp({ ok: true, records: ctrl.historyAuto.slice() }));
    };
    await act(async () => {
      heldDelete!.resolve(jsonResp({ ok: true, removed: 1 }));
      await flush();
    });

    await advance(1_500);
    expect(failCount).toBe(2);
    ctrl.historyAuto = [mkTest(1_700_000_003_000, "RECOVERED-AFTER-CLEAR")];
    await advance(3_000);

    const list = items(view.container);
    expect(list).toHaveLength(1);
    expect(list[0]).toContain("RECOVERED-AFTER-CLEAR");
    const settledGets = ctrl.count("GET", "/api/dsh-notifier/history");
    await advance(20_000);
    expect(ctrl.count("GET", "/api/dsh-notifier/history")).toBe(settledGets);
  });
}

function registerClearF2RegressionCases(): void {
  it.each([
    { label: "清空先失败、预取后返回", failClearFirst: true },
    { label: "预取先返回、清空后失败", failClearFirst: false },
  ])(
    "F2-T01/F2-T02：首发送等待预取期间发起清空并再次发送，随后清空失败（$label）准确发出两次 POST",
    async ({ failClearFirst }) => {
      const ctrl = new ControlledFetch();
      globalThis.fetch = ctrl.impl;
      const view = await mountHistoryTab();
      let firstPrefetch: RecordedFetch | null = null;
      let heldDelete: RecordedFetch | null = null;
      ctrl.onHistory = (req) => {
        firstPrefetch = req;
        ctrl.onHistory = null;
      };
      ctrl.onDeleteHistory = (req) => {
        heldDelete = req;
      };

      await clickAct(view.container, "发送测试通知");
      expect(firstPrefetch).not.toBeNull();
      expect(ctrl.count("POST", "/api/dsh-notifier/test")).toBe(0);

      await armAndConfirmClear(view.container);
      expect(heldDelete).not.toBeNull();

      await clickAct(view.container, "发送测试通知");
      expect(firstPrefetch!.signal?.aborted).toBe(false);

      if (failClearFirst) {
        await act(async () => {
          heldDelete!.resolve(jsonResp({ ok: false, error: "busy" }, 500));
          await flush();
        });
        await act(async () => {
          firstPrefetch!.resolve(jsonResp({ ok: true, records: [] }));
          await flush();
        });
      } else {
        await act(async () => {
          firstPrefetch!.resolve(jsonResp({ ok: true, records: [] }));
          await flush();
        });
        await act(async () => {
          heldDelete!.resolve(jsonResp({ ok: false, error: "busy" }, 500));
          await flush();
        });
      }

      expect(ctrl.count("POST", "/api/dsh-notifier/test")).toBe(2);
      expect(toasts().join("\n")).toContain("清空失败");

      ctrl.historyAuto = [mkTest(1_700_000_001_000, "SEND-1"), mkTest(1_700_000_002_000, "SEND-2")];
      await advance(2_000);
      expect(items(view.container)).toHaveLength(2);
      const settledGets = ctrl.count("GET", "/api/dsh-notifier/history");
      await advance(20_000);
      expect(ctrl.count("GET", "/api/dsh-notifier/history")).toBe(settledGets);
    },
  );

  it("F2-T03：清空成功时中止旧预取且即便旧预取迟回也不补发，而清空后新发送照常送达并归档", async () => {
    const ctrl = new ControlledFetch();
    globalThis.fetch = ctrl.impl;
    const view = await mountHistoryTab();
    let firstPrefetch: RecordedFetch | null = null;
    let heldDelete: RecordedFetch | null = null;
    ctrl.onHistory = (req) => {
      firstPrefetch = req;
      ctrl.onHistory = null;
    };
    ctrl.onDeleteHistory = (req) => {
      ctrl.historyAuto = [];
      heldDelete = req;
    };

    await clickAct(view.container, "发送测试通知");
    await armAndConfirmClear(view.container);
    await clickAct(view.container, "发送测试通知");
    expect(ctrl.count("POST", "/api/dsh-notifier/test")).toBe(1);

    await act(async () => {
      heldDelete!.resolve(jsonResp({ ok: true, removed: 0 }));
      await flush();
    });
    expect(firstPrefetch!.signal?.aborted).toBe(true);
    // 即使旧预取迟回 resolve，也不得再补发第一次 POST
    await act(async () => {
      firstPrefetch!.resolve(jsonResp({ ok: true, records: [] }));
      await flush();
    });
    expect(ctrl.count("POST", "/api/dsh-notifier/test")).toBe(1);

    ctrl.historyAuto = [mkTest(1_700_000_004_000, "SECOND-POST-SURVIVED")];
    await advance(2_000);
    expect(items(view.container)).toHaveLength(1);
    expect(items(view.container)[0]).toContain("SECOND-POST-SURVIVED");
  });

  it("F2-T04：等待预取与清空在途期间卸载，迟到的预取与清空回调均不触发补发、GET 或提示", async () => {
    const ctrl = new ControlledFetch();
    globalThis.fetch = ctrl.impl;
    const view = await mountHistoryTab();
    let heldPrefetch: RecordedFetch | null = null;
    let heldDelete: RecordedFetch | null = null;
    ctrl.onHistory = (req) => {
      heldPrefetch = req;
      ctrl.onHistory = null;
    };
    ctrl.onDeleteHistory = (req) => {
      heldDelete = req;
    };

    await clickAct(view.container, "发送测试通知");
    await armAndConfirmClear(view.container);
    expect(heldPrefetch).not.toBeNull();
    expect(heldDelete).not.toBeNull();

    view.unmount();
    clearToasts();
    const postsAfterUnmount = ctrl.count("POST", "/api/dsh-notifier/test");
    const getsAfterUnmount = ctrl.count("GET", "/api/dsh-notifier/history");

    await act(async () => {
      heldDelete!.resolve(jsonResp({ ok: false, error: "busy" }, 500));
      heldPrefetch!.resolve(jsonResp({ ok: true, records: [] }));
      await flush();
    });
    await advance(16_000);

    expect(ctrl.count("POST", "/api/dsh-notifier/test")).toBe(postsAfterUnmount);
    expect(ctrl.count("GET", "/api/dsh-notifier/history")).toBe(getsAfterUnmount);
    expect(toasts()).toEqual([]);
  });

  it("F2-T05：已有 POST 发出后清空失败，不得重复提交该次 POST 且原轮询可正常归档", async () => {
    const ctrl = new ControlledFetch();
    let heldDelete: RecordedFetch | null = null;
    ctrl.onDeleteHistory = (req) => {
      heldDelete = req;
    };
    globalThis.fetch = ctrl.impl;
    const view = await mountHistoryTab();

    await clickAct(view.container, "发送测试通知");
    expect(ctrl.count("POST", "/api/dsh-notifier/test")).toBe(1);

    await armAndConfirmClear(view.container);
    await act(async () => {
      heldDelete!.resolve(jsonResp({ ok: false, error: "disk-busy" }, 500));
      await flush();
    });

    expect(ctrl.count("POST", "/api/dsh-notifier/test")).toBe(1);
    expect(toasts().join("\n")).toContain("清空失败");

    ctrl.historyAuto = [mkTest(1_700_000_002_000, "SINGLE-POST-ARCHIVED")];
    await advance(2_000);
    expect(items(view.container)).toHaveLength(1);
    expect(items(view.container)[0]).toContain("SINGLE-POST-ARCHIVED");
    expect(ctrl.count("POST", "/api/dsh-notifier/test")).toBe(1);
  });
}
function registerR04PrefetchIgnoreAbortCases(): void {
  it("R2-R04-T01：预取忽略 AbortSignal 时，多次有效点击在有限时间内各自最多发一次且迟到响应不补发不回写", async () => {
    const ctrl = new ControlledFetch();
    globalThis.fetch = ctrl.impl;
    const view = await mountHistoryTab();

    let releasePrefetch: (() => void) | null = null;
    let prefetchSignal: AbortSignal | undefined;
    let trapped = false;
    globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/dsh-notifier/history" && !trapped) {
        trapped = true;
        prefetchSignal = init?.signal ?? undefined;
        await new Promise<void>((resolve) => {
          releasePrefetch = resolve;
        });
        return jsonResp({ ok: true, records: [] });
      }
      return ctrl.impl(input, init);
    };

    await clickAct(view.container, "发送测试通知");
    await clickAct(view.container, "发送测试通知");
    await clickAct(view.container, "发送测试通知");
    expect(trapped).toBe(true);
    expect(ctrl.count("POST", "/api/dsh-notifier/test")).toBe(0);

    await advance(3_200);
    expect(prefetchSignal?.aborted).toBe(true);
    expect(ctrl.count("POST", "/api/dsh-notifier/test")).toBe(3);

    ctrl.historyAuto = [
      mkTest(1_700_000_004_001, "AFTER-TIMEOUT-1"),
      mkTest(1_700_000_004_002, "AFTER-TIMEOUT-2"),
      mkTest(1_700_000_004_003, "AFTER-TIMEOUT-3"),
    ];
    await advance(2_000);
    expect(items(view.container)).toHaveLength(3);

    await act(async () => {
      releasePrefetch!();
      await flush();
    });
    await advance(5_000);
    expect(ctrl.count("POST", "/api/dsh-notifier/test")).toBe(3);
    expect(items(view.container)).toHaveLength(3);
    expect(items(view.container).join("\n")).toContain("AFTER-TIMEOUT-3");
  });

  it("R2-R04-T02：预取超时且旧请求仍未释放时，后续新点击不被阻塞并立即发出唯一一次 POST", async () => {
    const ctrl = new ControlledFetch();
    globalThis.fetch = ctrl.impl;
    const view = await mountHistoryTab();

    let releasePrefetch: (() => void) | null = null;
    let trapped = false;
    globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/dsh-notifier/history" && !trapped) {
        trapped = true;
        await new Promise<void>((resolve) => {
          releasePrefetch = resolve;
        });
        return jsonResp({ ok: true, records: [] });
      }
      return ctrl.impl(input, init);
    };

    await clickAct(view.container, "发送测试通知");
    await advance(3_200);
    expect(ctrl.count("POST", "/api/dsh-notifier/test")).toBe(1);

    // 挂起预取仍未释放，再次点击应立即发送而不重新卡住
    await clickAct(view.container, "发送测试通知");
    expect(ctrl.count("POST", "/api/dsh-notifier/test")).toBe(2);

    await act(async () => {
      releasePrefetch!();
      await flush();
    });
    expect(ctrl.count("POST", "/api/dsh-notifier/test")).toBe(2);
  });

  it("R2-R04-T03：预取忽略 AbortSignal 期间卸载，超时与迟到响应均零 POST、零 GET、零提示", async () => {
    const ctrl = new ControlledFetch();
    globalThis.fetch = ctrl.impl;
    const view = await mountHistoryTab();

    let releasePrefetch: (() => void) | null = null;
    let prefetchSignal: AbortSignal | undefined;
    let trapped = false;
    globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/dsh-notifier/history" && !trapped) {
        trapped = true;
        prefetchSignal = init?.signal ?? undefined;
        await new Promise<void>((resolve) => {
          releasePrefetch = resolve;
        });
        return jsonResp({ ok: true, records: [] });
      }
      return ctrl.impl(input, init);
    };

    await clickAct(view.container, "发送测试通知");
    await clickAct(view.container, "发送测试通知");
    expect(trapped).toBe(true);

    const postsBefore = ctrl.count("POST", "/api/dsh-notifier/test");
    const getsBefore = ctrl.count("GET", "/api/dsh-notifier/history");
    clearToasts();
    view.unmount();

    expect(prefetchSignal?.aborted).toBe(true);
    await advance(5_000);
    await act(async () => {
      releasePrefetch!();
      await flush();
    });
    await advance(10_000);

    expect(ctrl.count("POST", "/api/dsh-notifier/test")).toBe(postsBefore);
    expect(ctrl.count("GET", "/api/dsh-notifier/history")).toBe(getsBefore);
    expect(toasts()).toEqual([]);
  });

  it("R2-R04-T04：预取忽略 AbortSignal 期间清空成功，旧点击失效不补发，清空后新发送正常送达", async () => {
    const ctrl = new ControlledFetch();
    globalThis.fetch = ctrl.impl;
    const view = await mountHistoryTab();

    let releasePrefetch: (() => void) | null = null;
    let prefetchSignal: AbortSignal | undefined;
    let trapped = false;
    globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/dsh-notifier/history" && !trapped) {
        trapped = true;
        prefetchSignal = init?.signal ?? undefined;
        await new Promise<void>((resolve) => {
          releasePrefetch = resolve;
        });
        return jsonResp({ ok: true, records: [] });
      }
      return ctrl.impl(input, init);
    };

    await clickAct(view.container, "发送测试通知");
    expect(ctrl.count("POST", "/api/dsh-notifier/test")).toBe(0);

    await armAndConfirmClear(view.container);
    expect(prefetchSignal?.aborted).toBe(true);

    await advance(4_000);
    expect(ctrl.count("POST", "/api/dsh-notifier/test")).toBe(0);

    await act(async () => {
      releasePrefetch!();
      await flush();
    });
    expect(ctrl.count("POST", "/api/dsh-notifier/test")).toBe(0);

    await clickAct(view.container, "发送测试通知");
    expect(ctrl.count("POST", "/api/dsh-notifier/test")).toBe(1);
    ctrl.historyAuto = [mkTest(1_700_000_009_000, "POST-CLEAR-FRESH")];
    await advance(1_000);
    expect(items(view.container)).toHaveLength(1);
    expect(items(view.container)[0]).toContain("POST-CLEAR-FRESH");
  });
}

function registerClearF3RegressionCases(): void {
  it.each([
    { label: "清空在途分批归档", holdFirstPrefetch: false },
    { label: "首预取挂起后清空在途分批归档", holdFirstPrefetch: true },
  ])(
    "F3-T01：$label，清空失败后两次有效发送分批落盘均自动显示且同步状态后停止",
    async ({ holdFirstPrefetch }) => {
      const ctrl = new ControlledFetch();
      let heldDelete: RecordedFetch | null = null;
      let heldPrefetch: RecordedFetch | null = null;
      ctrl.onDeleteHistory = (req) => {
        heldDelete = req;
      };
      globalThis.fetch = ctrl.impl;
      const view = await mountHistoryTab();
      const baseStatus = ctrl.statusReads;

      if (holdFirstPrefetch) {
        ctrl.onHistory = (req) => {
          heldPrefetch = req;
          ctrl.onHistory = null;
        };
      }

      await clickAct(view.container, "发送测试通知");
      await armAndConfirmClear(view.container);
      if (heldPrefetch !== null) {
        await act(async () => {
          heldPrefetch!.resolve(jsonResp({ ok: true, records: [] }));
          await flush();
        });
      }
      await clickAct(view.container, "发送测试通知");

      await act(async () => {
        heldDelete!.resolve(jsonResp({ ok: false, error: "busy" }, 500));
        await flush();
      });
      expect(ctrl.count("POST", "/api/dsh-notifier/test")).toBe(2);

      const recA = mkTest(1_700_000_010_000, "F3-SEND-A");
      const recB = mkTest(1_700_000_010_600, "F3-SEND-B");
      ctrl.historyAuto = [recA];
      await advance(600);
      ctrl.historyAuto = [recA, recB];
      await advance(3_000);

      const shown = items(view.container);
      expect(shown).toHaveLength(2);
      expect(shown[0]).toContain("F3-SEND-B");
      expect(shown[1]).toContain("F3-SEND-A");
      expect(ctrl.count("POST", "/api/dsh-notifier/test")).toBe(2);
      expect(ctrl.statusReads).toBeGreaterThan(baseStatus);

      const settledGets = ctrl.count("GET", "/api/dsh-notifier/history");
      await advance(20_000);
      expect(ctrl.count("GET", "/api/dsh-notifier/history")).toBe(settledGets);
    },
  );

  it("F3-T02：清空失败后两条内容完全相同的测试记录分批归档，同一新增记录最多抵扣一次", async () => {
    const ctrl = new ControlledFetch();
    let heldDelete: RecordedFetch | null = null;
    ctrl.onDeleteHistory = (req) => {
      heldDelete = req;
    };
    globalThis.fetch = ctrl.impl;
    const view = await mountHistoryTab();

    await clickAct(view.container, "发送测试通知");
    await armAndConfirmClear(view.container);
    await clickAct(view.container, "发送测试通知");
    await act(async () => {
      heldDelete!.resolve(jsonResp({ ok: false, error: "busy" }, 500));
      await flush();
    });
    expect(ctrl.count("POST", "/api/dsh-notifier/test")).toBe(2);

    const identical = mkTest(1_700_000_020_000, "IDENTICAL-TEST");
    ctrl.historyAuto = [identical];
    await advance(600);
    expect(items(view.container)).toHaveLength(1);

    ctrl.historyAuto = [identical, { ...identical }];
    await advance(3_000);

    expect(items(view.container)).toHaveLength(2);
    expect(ctrl.count("POST", "/api/dsh-notifier/test")).toBe(2);
    const settledGets = ctrl.count("GET", "/api/dsh-notifier/history");
    await advance(20_000);
    expect(ctrl.count("GET", "/api/dsh-notifier/history")).toBe(settledGets);
  });

  it("F3-T03：清空失败后反向归档且穿插无关事件，两条测试记录仍全部显示且请求有界", async () => {
    const ctrl = new ControlledFetch();
    let heldDelete: RecordedFetch | null = null;
    ctrl.onDeleteHistory = (req) => {
      heldDelete = req;
    };
    globalThis.fetch = ctrl.impl;
    const view = await mountHistoryTab();

    await clickAct(view.container, "发送测试通知");
    await armAndConfirmClear(view.container);
    await clickAct(view.container, "发送测试通知");
    await act(async () => {
      heldDelete!.resolve(jsonResp({ ok: false, error: "busy" }, 500));
      await flush();
    });

    const recB = mkTest(1_700_000_030_600, "F3-REVERSE-B");
    const doneEvent = {
      ts: 1_700_000_030_800,
      kind: "done",
      title: "F3-INTERLEAVED-DONE",
      message: "已完成",
    };
    const recA = mkTest(1_700_000_030_100, "F3-REVERSE-A");
    ctrl.historyAuto = [recB];
    await advance(500);
    ctrl.historyAuto = [recB, doneEvent];
    await advance(500);
    ctrl.historyAuto = [recB, doneEvent, recA];
    await advance(3_000);

    const shown = items(view.container);
    expect(shown).toHaveLength(3);
    expect(shown.join("\n")).toContain("F3-REVERSE-B");
    expect(shown.join("\n")).toContain("F3-INTERLEAVED-DONE");
    expect(shown.join("\n")).toContain("F3-REVERSE-A");
    expect(ctrl.count("POST", "/api/dsh-notifier/test")).toBe(2);
    const settledGets = ctrl.count("GET", "/api/dsh-notifier/history");
    await advance(20_000);
    expect(ctrl.count("GET", "/api/dsh-notifier/history")).toBe(settledGets);
  });

  it("F3-T04：每笔发送独立执行 14.5s 预算，后续发送不得延长已到期旧任务的生命周期", async () => {
    const ctrl = new ControlledFetch();
    globalThis.fetch = ctrl.impl;
    const view = await mountHistoryTab();

    // t=0 发送 A（永不归档），预算截止 t=14.5s
    await clickAct(view.container, "发送测试通知");
    expect(ctrl.count("POST", "/api/dsh-notifier/test")).toBe(1);

    // t=8s 发送 B（预算截止 t=22.5s），不得把 A 的生命周期延展到 22.5s
    await advance(8_000);
    await clickAct(view.container, "发送测试通知");
    expect(ctrl.count("POST", "/api/dsh-notifier/test")).toBe(2);

    // 推进至 t=15.5s：A 已独立超时退出，仅剩 B 在等待
    await advance(7_500);
    expect(items(view.container)).toEqual([]);

    // t=15.5s 后 B 归档：B 立即收敛并停轮询，不得继续等到 t=22.5s 去等已过期的 A
    ctrl.historyAuto = [mkTest(1_700_000_040_000, "F3-ONLY-B-ARCHIVED")];
    await advance(2_000);
    expect(items(view.container)).toHaveLength(1);
    expect(items(view.container)[0]).toContain("F3-ONLY-B-ARCHIVED");

    const settledGets = ctrl.count("GET", "/api/dsh-notifier/history");
    await advance(15_000);
    expect(ctrl.count("GET", "/api/dsh-notifier/history")).toBe(settledGets);
  });

  it("F3-T05：轮询请求挂起忽略 AbortSignal 时，双发送各自按 14.5s 独立超时并释放资源", async () => {
    const ctrl = new ControlledFetch();
    const hanging: RecordedFetch[] = [];
    let reads = 0;
    ctrl.onHistory = (req) => {
      reads += 1;
      if (reads === 3) {
        hanging.push(req);
        return;
      }
      req.resolve(jsonResp({ ok: true, records: ctrl.historyAuto.slice() }));
    };
    globalThis.fetch = (input, init) => ctrl.impl(input, { ...init, signal: undefined });
    const view = await mountHistoryTab();

    await clickAct(view.container, "发送测试通知");
    expect(hanging).toHaveLength(1);

    await advance(8_000);
    await clickAct(view.container, "发送测试通知");
    expect(ctrl.count("POST", "/api/dsh-notifier/test")).toBe(2);

    // 推进至 t=23s（超过 B 的 22.5s 预算）：挂起轮询已终止清理
    await advance(15_000);
    const readsAtExpiry = reads;
    await advance(10_000);
    expect(reads).toBe(readsAtExpiry);

    // 后续新发送可正常重新预取并归档
    ctrl.historyAuto = [mkTest(1_700_000_050_000, "F3-AFTER-HUNG-EXPIRY")];
    await clickAct(view.container, "发送测试通知");
    expect(ctrl.count("POST", "/api/dsh-notifier/test")).toBe(3);
    await advance(1_000);
    expect(items(view.container).join("\n")).toContain("F3-AFTER-HUNG-EXPIRY");
  });

  it("F3-T06：清空成功仅裁剪清空边界之前任务，保留后续发送且不重复 POST 或恢复过期轮询", async () => {
    const ctrl = new ControlledFetch();
    let heldDelete: RecordedFetch | null = null;
    ctrl.onDeleteHistory = (req) => {
      ctrl.historyAuto = [];
      heldDelete = req;
    };
    globalThis.fetch = ctrl.impl;
    const view = await mountHistoryTab();

    await clickAct(view.container, "发送测试通知");
    await armAndConfirmClear(view.container);
    await clickAct(view.container, "发送测试通知");
    expect(ctrl.count("POST", "/api/dsh-notifier/test")).toBe(2);

    await act(async () => {
      heldDelete!.resolve(jsonResp({ ok: true, removed: 0 }));
      await flush();
    });

    ctrl.historyAuto = [mkTest(1_700_000_060_000, "F3-POST-CLEAR-ONLY")];
    await advance(2_000);

    expect(items(view.container)).toHaveLength(1);
    expect(items(view.container)[0]).toContain("F3-POST-CLEAR-ONLY");
    expect(ctrl.count("POST", "/api/dsh-notifier/test")).toBe(2);
    const settledGets = ctrl.count("GET", "/api/dsh-notifier/history");
    await advance(20_000);
    expect(ctrl.count("GET", "/api/dsh-notifier/history")).toBe(settledGets);
  });

  it("F3-T07：双发送与清空在途期间卸载，迟到清空失败与历史响应均零副作用", async () => {
    const ctrl = new ControlledFetch();
    let heldDelete: RecordedFetch | null = null;
    ctrl.onDeleteHistory = (req) => {
      heldDelete = req;
    };
    globalThis.fetch = ctrl.impl;
    const view = await mountHistoryTab();

    await clickAct(view.container, "发送测试通知");
    await armAndConfirmClear(view.container);
    await clickAct(view.container, "发送测试通知");
    expect(ctrl.count("POST", "/api/dsh-notifier/test")).toBe(2);

    clearToasts();
    view.unmount();
    const postsBefore = ctrl.count("POST", "/api/dsh-notifier/test");
    const getsBefore = ctrl.count("GET", "/api/dsh-notifier/history");

    await act(async () => {
      heldDelete!.resolve(jsonResp({ ok: false, error: "busy" }, 500));
      await flush();
    });
    await advance(20_000);

    expect(ctrl.count("POST", "/api/dsh-notifier/test")).toBe(postsBefore);
    expect(ctrl.count("GET", "/api/dsh-notifier/history")).toBe(getsBefore);
    expect(toasts()).toEqual([]);
  });

  it.each([
    { variant: "no-clear", withClear: false, holdPrefetch: false, earlyResponse: false },
    { variant: "clear-early-response", withClear: true, holdPrefetch: false, earlyResponse: true },
    { variant: "clear-staggered", withClear: true, holdPrefetch: false, earlyResponse: false },
    { variant: "clear-held-prefetch", withClear: true, holdPrefetch: true, earlyResponse: false },
  ])(
    "F3-T08：$variant 场景下第二次 POST 响应迟到（首次已归档记账），不得重复抵扣旧记录",
    async ({ withClear, holdPrefetch, earlyResponse }) => {
      const ctrl = new ControlledFetch();
      let heldDelete: RecordedFetch | null = null;
      let heldPrefetch: RecordedFetch | null = null;
      let heldSecondPost: RecordedFetch | null = null;
      ctrl.onDeleteHistory = (req) => {
        heldDelete = req;
      };
      globalThis.fetch = ctrl.impl;
      const view = await mountHistoryTab();
      const baseStatus = ctrl.statusReads;

      if (holdPrefetch) {
        ctrl.onHistory = (req) => {
          heldPrefetch = req;
          ctrl.onHistory = null;
        };
      }
      await clickAct(view.container, "发送测试通知");
      if (withClear) await armAndConfirmClear(view.container);
      if (heldPrefetch !== null) {
        await act(async () => {
          heldPrefetch!.resolve(jsonResp({ ok: true, records: [] }));
          await flush();
        });
      }

      ctrl.onPostTest = (req) => {
        heldSecondPost = req;
      };
      await clickAct(view.container, "发送测试通知");
      if (heldDelete !== null) {
        await act(async () => {
          heldDelete!.resolve(jsonResp({ ok: false, error: "busy" }, 500));
          await flush();
        });
      }
      expect(ctrl.count("POST", "/api/dsh-notifier/test")).toBe(2);

      const recA = mkTest(1_700_000_080_000, "LATE-POST-A");
      const recB = mkTest(1_700_000_080_600, "LATE-POST-B");
      ctrl.historyAuto = [recA];
      if (!earlyResponse) {
        await advance(600);
        expect(items(view.container)).toHaveLength(1);
      }

      await act(async () => {
        heldSecondPost!.resolve(jsonResp({ ok: true, sseConnections: 1 }));
        await flush();
      });
      await advance(600);
      ctrl.historyAuto = [recA, recB];
      await advance(3_000);

      const shown = items(view.container);
      expect(shown).toHaveLength(2);
      expect(shown[0]).toContain("LATE-POST-B");
      expect(shown[1]).toContain("LATE-POST-A");
      expect(ctrl.count("POST", "/api/dsh-notifier/test")).toBe(2);
      expect(ctrl.statusReads).toBeGreaterThan(baseStatus);

      const settledGets = ctrl.count("GET", "/api/dsh-notifier/history");
      await advance(20_000);
      expect(ctrl.count("GET", "/api/dsh-notifier/history")).toBe(settledGets);
    },
  );

  it("F3-T09：A/B POST 响应乱序且归档乱序（清空失败），B 先归档记账后迟到的 POST A 仍完整等待 A", async () => {
    const ctrl = new ControlledFetch();
    let heldDelete: RecordedFetch | null = null;
    let heldFirstPost: RecordedFetch | null = null;
    ctrl.onDeleteHistory = (req) => {
      heldDelete = req;
    };
    globalThis.fetch = ctrl.impl;
    const view = await mountHistoryTab();

    ctrl.onPostTest = (req) => {
      heldFirstPost = req;
      ctrl.onPostTest = null;
    };
    await clickAct(view.container, "发送测试通知");
    await armAndConfirmClear(view.container);
    await clickAct(view.container, "发送测试通知");
    await act(async () => {
      heldDelete!.resolve(jsonResp({ ok: false, error: "busy" }, 500));
      await flush();
    });
    expect(ctrl.count("POST", "/api/dsh-notifier/test")).toBe(2);

    const recB = mkTest(1_700_000_090_600, "OUT-OF-ORDER-B");
    const recA = mkTest(1_700_000_090_100, "OUT-OF-ORDER-A");
    ctrl.historyAuto = [recB];
    await advance(600);
    expect(items(view.container)).toHaveLength(1);

    await act(async () => {
      heldFirstPost!.resolve(jsonResp({ ok: true, sseConnections: 1 }));
      await flush();
    });
    await advance(600);
    ctrl.historyAuto = [recB, recA];
    await advance(3_000);

    const shown = items(view.container);
    expect(shown).toHaveLength(2);
    expect(shown.join("\n")).toContain("OUT-OF-ORDER-A");
    expect(shown.join("\n")).toContain("OUT-OF-ORDER-B");
    const settledGets = ctrl.count("GET", "/api/dsh-notifier/history");
    await advance(20_000);
    expect(ctrl.count("GET", "/api/dsh-notifier/history")).toBe(settledGets);
  });

  it("F3-T10：无清空场景下第二次 POST 响应迟到且两条记录内容完全相同，同一记录跨 POST 最多抵扣一次", async () => {
    const ctrl = new ControlledFetch();
    let heldSecondPost: RecordedFetch | null = null;
    globalThis.fetch = ctrl.impl;
    const view = await mountHistoryTab();

    await clickAct(view.container, "发送测试通知");
    ctrl.onPostTest = (req) => {
      heldSecondPost = req;
    };
    await clickAct(view.container, "发送测试通知");
    expect(ctrl.count("POST", "/api/dsh-notifier/test")).toBe(2);

    const identical = mkTest(1_700_000_100_000, "LATE-IDENTICAL");
    ctrl.historyAuto = [identical];
    await advance(600);
    expect(items(view.container)).toHaveLength(1);

    await act(async () => {
      heldSecondPost!.resolve(jsonResp({ ok: true, sseConnections: 1 }));
      await flush();
    });
    await advance(600);
    expect(items(view.container)).toHaveLength(1);

    ctrl.historyAuto = [identical, { ...identical }];
    await advance(3_000);

    expect(items(view.container)).toHaveLength(2);
    const settledGets = ctrl.count("GET", "/api/dsh-notifier/history");
    await advance(20_000);
    expect(ctrl.count("GET", "/api/dsh-notifier/history")).toBe(settledGets);
  });

  it("F3-T11：第二次 POST 返回前两条记录均已归档，首次结算仅消费一条，次发送入账后立即收敛零多余轮询", async () => {
    const ctrl = new ControlledFetch();
    let heldSecondPost: RecordedFetch | null = null;
    let postSeq = 0;
    ctrl.onPostTest = (req) => {
      postSeq += 1;
      if (postSeq === 1) {
        req.resolve(jsonResp({ ok: true, sseConnections: 1, testId: "tid-f3-t11-a" }));
        return;
      }
      heldSecondPost = req;
    };
    globalThis.fetch = ctrl.impl;
    const view = await mountHistoryTab();

    await clickAct(view.container, "发送测试通知");
    await clickAct(view.container, "发送测试通知");
    expect(ctrl.count("POST", "/api/dsh-notifier/test")).toBe(2);

    const recA = mkTest(1_700_000_110_000, "BOTH-EARLY-A", "ok", "browser", "tid-f3-t11-a");
    const recB = mkTest(1_700_000_110_200, "BOTH-EARLY-B", "ok", "browser", "tid-f3-t11-b");
    ctrl.historyAuto = [recA, recB];
    await advance(600);
    expect(items(view.container)).toHaveLength(2);

    await act(async () => {
      heldSecondPost!.resolve(jsonResp({ ok: true, sseConnections: 1, testId: "tid-f3-t11-b" }));
      await flush();
    });
    const settledGets = ctrl.count("GET", "/api/dsh-notifier/history");
    await advance(16_000);
    expect(ctrl.count("GET", "/api/dsh-notifier/history")).toBe(settledGets);
  });

  it("F3-T12：首次已归档记账后清空成功并删盘，迟到的清空后 POST 仍能正常匹配新记录且不复活旧记录", async () => {
    const ctrl = new ControlledFetch();
    let heldDelete: RecordedFetch | null = null;
    let heldSecondPost: RecordedFetch | null = null;
    ctrl.onDeleteHistory = (req) => {
      ctrl.historyAuto = [];
      heldDelete = req;
    };
    globalThis.fetch = ctrl.impl;
    const view = await mountHistoryTab();

    await clickAct(view.container, "发送测试通知");
    await armAndConfirmClear(view.container);
    ctrl.onPostTest = (req) => {
      heldSecondPost = req;
    };
    await clickAct(view.container, "发送测试通知");

    const sameShape = mkTest(1_700_000_120_000, "SAME-AFTER-CLEAR");
    ctrl.historyAuto = [sameShape];
    await advance(600);
    expect(items(view.container)).toHaveLength(1);

    ctrl.historyAuto = [];
    await act(async () => {
      heldDelete!.resolve(jsonResp({ ok: true, removed: 1 }));
      await flush();
    });
    expect(items(view.container)).toEqual([]);

    await act(async () => {
      heldSecondPost!.resolve(jsonResp({ ok: true, sseConnections: 1 }));
      await flush();
    });
    ctrl.historyAuto = [{ ...sameShape }];
    await advance(2_000);

    expect(items(view.container)).toHaveLength(1);
    expect(items(view.container)[0]).toContain("SAME-AFTER-CLEAR");
    const settledGets = ctrl.count("GET", "/api/dsh-notifier/history");
    await advance(20_000);
    expect(ctrl.count("GET", "/api/dsh-notifier/history")).toBe(settledGets);
  });
}

describe("SettingsCard：全局发送测试通知后的历史自动刷新（NTF-BUG-01 / #20）", () => {
  const realFetch = globalThis.fetch;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.setSystemTime(new Date(2026, 0, 1, 10, 0, 0));
  });
  afterEach(() => {
    cleanup();
    clearToasts();
    globalThis.fetch = realFetch;
    vi.useRealTimers();
  });
  registerBasicRefreshCases();
  registerLifecycleAndConcurrencyCases();
  registerB2ReproCases();
  registerB2HExtraCases();
  registerClearTimingCases();
  registerClearUnmountCases();
  registerClearF1RegressionCases();
  registerClearF2RegressionCases();
  registerR04PrefetchIgnoreAbortCases();
  registerClearF3RegressionCases();
  registerR01TestIdExactCases();
  registerR01CompatAndMixedCases();
  registerHistoryReadErrorCases();
});

/** M2 判据：GET /history 500 不得伪装成「暂无通知记录」，恢复后刷新可清除错误并显示记录。 */
function registerHistoryReadErrorCases(): void {
  const alertTexts = (container: HTMLElement): string[] =>
    Array.from(container.querySelectorAll('.dn-set-error[role="alert"]')).map(
      (el) => el.textContent ?? "",
    );
  const respond500 = (ctrl: ControlledFetch): void => {
    ctrl.onHistory = (req) =>
      req.resolve(jsonResp({ ok: false, error: { error: "历史记录读取失败" } }, 500));
  };

  it("M2-a：首载 GET /history 全回 500 时出现读失败与重试提示，且不显示「暂无通知记录」空态", async () => {
    const ctrl = new ControlledFetch();
    respond500(ctrl);
    globalThis.fetch = ctrl.impl;
    const view = await mountHistoryTab();
    await act(async () => {
      await flush();
    });

    expect(ctrl.count("GET", "/api/dsh-notifier/history")).toBeGreaterThanOrEqual(1);
    const alerts = alertTexts(view.container);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain("历史记录读取失败");
    expect(alerts[0]).toContain("重试");
    expect(items(view.container)).toEqual([]);
    expect(view.container.textContent ?? "").not.toContain("暂无通知记录");
  });

  it("M2-b：首载 500 后服务端恢复 200，点「刷新」后记录出现且错误提示消失", async () => {
    const ctrl = new ControlledFetch();
    respond500(ctrl);
    globalThis.fetch = ctrl.impl;
    const view = await mountHistoryTab();
    await act(async () => {
      await flush();
    });
    expect(alertTexts(view.container)).toHaveLength(1);
    expect(view.container.textContent ?? "").not.toContain("暂无通知记录");

    ctrl.historyAuto = [mkTest(1_700_000_401_000, "M2-RECOVERED-RECORD", "ok", "browser")];
    ctrl.onHistory = null;
    await clickAct(view.container, "刷新");

    expect(items(view.container)).toHaveLength(1);
    expect(items(view.container)[0]).toContain("M2-RECOVERED-RECORD");
    expect(alertTexts(view.container)).toEqual([]);
    expect(view.container.textContent ?? "").not.toContain("历史记录读取失败");
    expect(view.container.textContent ?? "").not.toContain("暂无通知记录");
  });

  it("M2-c：已有记录后刷新遇 500 保留旧记录并给非阻断提示，恢复后再刷新提示清除", async () => {
    const ctrl = new ControlledFetch();
    ctrl.historyAuto = [mkTest(1_700_000_402_000, "M2-EXISTING-RECORD", "ok", "browser")];
    globalThis.fetch = ctrl.impl;
    const view = await mountHistoryTab();
    expect(items(view.container)).toHaveLength(1);
    expect(items(view.container)[0]).toContain("M2-EXISTING-RECORD");
    expect(alertTexts(view.container)).toEqual([]);

    respond500(ctrl);
    await clickAct(view.container, "刷新");
    expect(items(view.container)).toHaveLength(1);
    expect(items(view.container)[0]).toContain("M2-EXISTING-RECORD");
    expect(alertTexts(view.container)).toHaveLength(1);
    expect(alertTexts(view.container)[0]).toContain("历史记录读取失败");
    expect(view.container.textContent ?? "").not.toContain("暂无通知记录");

    ctrl.onHistory = null;
    await clickAct(view.container, "刷新");
    expect(alertTexts(view.container)).toEqual([]);
    expect(items(view.container)).toHaveLength(1);
    expect(items(view.container)[0]).toContain("M2-EXISTING-RECORD");
  });
}

function registerR01TestIdExactCases(): void {
  it("R01-T01：精确 testId 模式 LOCAL 先到、FOREIGN 后到，归档即停且零多余历史 GET", async () => {
    const ctrl = new ControlledFetch();
    ctrl.onPostTest = (req) => {
      req.resolve(jsonResp({ ok: true, sseConnections: 1, testId: "tid-local-1" }));
    };
    globalThis.fetch = ctrl.impl;
    const view = await mountHistoryTab();

    await clickAct(view.container, "发送测试通知");
    ctrl.historyAuto = [mkTest(1_700_000_201_000, "LOCAL-FIRST", "ok", "browser", "tid-local-1")];
    await advance(300);

    expect(items(view.container)).toHaveLength(1);
    expect(items(view.container)[0]).toContain("LOCAL-FIRST");
    const settledGets = ctrl.count("GET", "/api/dsh-notifier/history");

    ctrl.historyAuto = [
      ...ctrl.historyAuto,
      mkTest(1_700_000_201_500, "FOREIGN-LATER", "ok", "browser", "tid-foreign-1"),
    ];
    await advance(16_000);
    expect(ctrl.count("GET", "/api/dsh-notifier/history")).toBe(settledGets);
  });

  it("R01-T02：FOREIGN 先归档且 LOCAL 延迟 6.9s，精确 testId 不误停并自动显示全部记录后零多余 GET", async () => {
    const ctrl = new ControlledFetch();
    ctrl.onPostTest = (req) => {
      req.resolve(jsonResp({ ok: true, sseConnections: 1, testId: "tid-local-j10" }));
    };
    globalThis.fetch = ctrl.impl;
    const view = await mountHistoryTab();
    const baseStatus = ctrl.statusReads;

    await clickAct(view.container, "发送测试通知");
    await advance(1_500);
    const foreign = mkTest(1_700_000_202_000, "J10-FOREIGN", "ok", "browser", "tid-foreign-j10");
    ctrl.historyAuto = [foreign];
    await advance(2_000);
    expect(items(view.container)).toHaveLength(1);
    expect(items(view.container)[0]).toContain("J10-FOREIGN");

    await advance(3_400);
    const local = mkTest(1_700_000_208_900, "J10-LOCAL", "ok", "browser", "tid-local-j10");
    ctrl.historyAuto = [foreign, local];
    await advance(2_000);

    const shown = items(view.container);
    expect(shown).toHaveLength(2);
    expect(shown[0]).toContain("J10-LOCAL");
    expect(shown[1]).toContain("J10-FOREIGN");
    expect(ctrl.statusReads).toBeGreaterThan(baseStatus);
    const settledGets = ctrl.count("GET", "/api/dsh-notifier/history");
    await advance(16_000);
    expect(ctrl.count("GET", "/api/dsh-notifier/history")).toBe(settledGets);
  });

  it("R01-T03：多条 FOREIGN 与无关 done 插入后 LOCAL 才归档，仍精确收敛并显示全部合法记录", async () => {
    const ctrl = new ControlledFetch();
    ctrl.onPostTest = (req) => {
      req.resolve(jsonResp({ ok: true, sseConnections: 1, testId: "tid-local-multi" }));
    };
    globalThis.fetch = ctrl.impl;
    const view = await mountHistoryTab();

    await clickAct(view.container, "发送测试通知");
    const f1 = mkTest(1_700_000_203_000, "FOREIGN-1", "ok", "browser", "tid-f-1");
    const f2 = mkTest(1_700_000_203_100, "FOREIGN-2", "ok", "browser", "tid-f-2");
    const doneRow = { ts: 1_700_000_203_200, kind: "done", title: "TASK-DONE", message: "完成" };
    ctrl.historyAuto = [f1, f2, doneRow];
    await advance(2_500);
    expect(items(view.container)).toHaveLength(3);

    const local = mkTest(
      1_700_000_206_000,
      "LOCAL-AFTER-MULTI",
      "ok",
      "browser",
      "tid-local-multi",
    );
    ctrl.historyAuto = [f1, f2, doneRow, local];
    await advance(2_000);

    const shown = items(view.container);
    expect(shown).toHaveLength(4);
    expect(shown[0]).toContain("LOCAL-AFTER-MULTI");
    const settledGets = ctrl.count("GET", "/api/dsh-notifier/history");
    await advance(16_000);
    expect(ctrl.count("GET", "/api/dsh-notifier/history")).toBe(settledGets);
  });

  it("R01-T04：同标题、同正文、同时间戳仅 testId 不同时，仍精确区分外端与本端归档", async () => {
    const ctrl = new ControlledFetch();
    ctrl.onPostTest = (req) => {
      req.resolve(jsonResp({ ok: true, sseConnections: 1, testId: "tid-same-local" }));
    };
    globalThis.fetch = ctrl.impl;
    const view = await mountHistoryTab();

    await clickAct(view.container, "发送测试通知");
    const sameTs = 1_700_000_204_000;
    const foreignSame = mkTest(sameTs, "DSH：测试通知", "ok", "browser", "tid-same-foreign");
    ctrl.historyAuto = [foreignSame];
    await advance(2_000);
    expect(items(view.container)).toHaveLength(1);

    const localSame = mkTest(sameTs, "DSH：测试通知", "ok", "browser", "tid-same-local");
    ctrl.historyAuto = [foreignSame, localSame];
    await advance(2_000);
    expect(items(view.container)).toHaveLength(2);
    const settledGets = ctrl.count("GET", "/api/dsh-notifier/history");
    await advance(16_000);
    expect(ctrl.count("GET", "/api/dsh-notifier/history")).toBe(settledGets);
  });

  it("R01-T05：三次发送 POST 响应乱序且归档顺序颠倒，各按独立 testId 精准收敛并立即停表", async () => {
    const ctrl = new ControlledFetch();
    const posts: RecordedFetch[] = [];
    ctrl.onPostTest = (req) => {
      posts.push(req);
    };
    globalThis.fetch = ctrl.impl;
    const view = await mountHistoryTab();

    await clickAct(view.container, "发送测试通知");
    await clickAct(view.container, "发送测试通知");
    await clickAct(view.container, "发送测试通知");
    expect(posts).toHaveLength(3);

    // 响应顺序：2 -> 0 -> 1；归档顺序：1 -> 2 -> 0
    await act(async () => {
      posts[2]!.resolve(jsonResp({ ok: true, sseConnections: 1, testId: "tid-3-c" }));
      posts[0]!.resolve(jsonResp({ ok: true, sseConnections: 1, testId: "tid-3-a" }));
      posts[1]!.resolve(jsonResp({ ok: true, sseConnections: 1, testId: "tid-3-b" }));
      await flush();
    });

    const rB = mkTest(1_700_000_205_100, "TRIPLE-B", "ok", "browser", "tid-3-b");
    const rC = mkTest(1_700_000_205_200, "TRIPLE-C", "ok", "browser", "tid-3-c");
    const rA = mkTest(1_700_000_205_300, "TRIPLE-A", "ok", "browser", "tid-3-a");
    ctrl.historyAuto = [rB];
    await advance(600);
    ctrl.historyAuto = [rB, rC];
    await advance(600);
    ctrl.historyAuto = [rB, rC, rA];
    await advance(1_500);

    const shown = items(view.container);
    expect(shown).toHaveLength(3);
    expect(shown.join("\n")).toContain("TRIPLE-A");
    expect(shown.join("\n")).toContain("TRIPLE-B");
    expect(shown.join("\n")).toContain("TRIPLE-C");
    const settledGets = ctrl.count("GET", "/api/dsh-notifier/history");
    await advance(16_000);
    expect(ctrl.count("GET", "/api/dsh-notifier/history")).toBe(settledGets);
  });

  it("R01-T06：部分发送归档、部分目标 testId 始终未出现时，在 14.5s 独立预算内有界超时停止", async () => {
    const ctrl = new ControlledFetch();
    let seq = 0;
    ctrl.onPostTest = (req) => {
      seq += 1;
      req.resolve(jsonResp({ ok: true, sseConnections: 1, testId: `tid-partial-${seq}` }));
    };
    globalThis.fetch = ctrl.impl;
    const view = await mountHistoryTab();

    await clickAct(view.container, "发送测试通知");
    await clickAct(view.container, "发送测试通知");
    ctrl.historyAuto = [
      mkTest(1_700_000_206_000, "PARTIAL-1-OK", "ok", "browser", "tid-partial-1"),
    ];
    await advance(16_000);

    expect(items(view.container)).toHaveLength(1);
    expect(items(view.container)[0]).toContain("PARTIAL-1-OK");
    const exhaustedGets = ctrl.count("GET", "/api/dsh-notifier/history");
    await advance(15_000);
    expect(ctrl.count("GET", "/api/dsh-notifier/history")).toBe(exhaustedGets);
  });

  it("R01-T07：带 testId 发送与清空成功/失败/迟回及卸载交错时，边界裁剪与资源清理准确", async () => {
    const ctrl = new ControlledFetch();
    let seq = 0;
    let heldDelete: RecordedFetch | null = null;
    ctrl.onPostTest = (req) => {
      seq += 1;
      req.resolve(jsonResp({ ok: true, sseConnections: 1, testId: `tid-clr-${seq}` }));
    };
    ctrl.onDeleteHistory = (req) => {
      ctrl.historyAuto = [];
      heldDelete = req;
    };
    globalThis.fetch = ctrl.impl;
    const view = await mountHistoryTab();

    await clickAct(view.container, "发送测试通知");
    await armAndConfirmClear(view.container);
    await clickAct(view.container, "发送测试通知");
    await act(async () => {
      heldDelete!.resolve(jsonResp({ ok: true, removed: 0 }));
      await flush();
    });

    // 清空前 tid-clr-1 即使出现也不应抵扣清空后 tid-clr-2
    const oldRow = mkTest(1_700_000_207_000, "OLD-TID-1", "ok", "browser", "tid-clr-1");
    ctrl.historyAuto = [oldRow];
    await advance(1_000);
    const newRow = mkTest(1_700_000_207_500, "NEW-TID-2", "ok", "browser", "tid-clr-2");
    ctrl.historyAuto = [oldRow, newRow];
    await advance(1_500);
    expect(items(view.container).join("\n")).toContain("NEW-TID-2");

    // 卸载时中止挂起轮询且后续不再发 GET
    let hung: AbortSignal | undefined;
    ctrl.onHistory = (req) => {
      hung = req.signal;
    };
    await clickAct(view.container, "发送测试通知");
    const preUnmountGets = ctrl.count("GET", "/api/dsh-notifier/history");
    view.unmount();
    expect(hung?.aborted).toBe(true);
    await advance(16_000);
    expect(ctrl.count("GET", "/api/dsh-notifier/history")).toBe(preUnmountGets);
  });
}

function registerR01CompatAndMixedCases(): void {
  it.each<[string, Record<string, unknown>]>([
    ["缺失 testId", { ok: true, sseConnections: 1 }],
    ["空字符串 testId", { ok: true, sseConnections: 1, testId: "" }],
    ["纯空白 testId", { ok: true, sseConnections: 1, testId: "   " }],
    ["非字符串 testId", { ok: true, sseConnections: 1, testId: 123 }],
  ])(
    "R01-T08：旧服务端或非法响应（%s）安全降级并执行有界延后核对，捕获先 FOREIGN 后 LOCAL",
    async (_label, postBody) => {
      const ctrl = new ControlledFetch();
      ctrl.onPostTest = (req) => {
        ctrl.historyAuto.push(mkTest(Date.now(), "LEGACY-FOREIGN"));
        req.resolve(jsonResp(postBody));
      };
      globalThis.fetch = ctrl.impl;
      const view = await mountHistoryTab();

      await clickAct(view.container, "发送测试通知");
      expect(items(view.container).join("\n")).toContain("LEGACY-FOREIGN");

      await advance(250);
      ctrl.historyAuto.push(mkTest(Date.now(), "LEGACY-LOCAL"));
      await advance(2_000);

      const shown = items(view.container);
      expect(shown).toHaveLength(2);
      expect(shown.join("\n")).toContain("LEGACY-LOCAL");
      const settledGets = ctrl.count("GET", "/api/dsh-notifier/history");
      await advance(16_000);
      expect(ctrl.count("GET", "/api/dsh-notifier/history")).toBe(settledGets);
    },
  );

  it("R01-T09：混合模式（精确 testId 与无标识发送并存、新旧历史混合），精确记录不得被无标识发送重复抵扣", async () => {
    const ctrl = new ControlledFetch();
    ctrl.historyAuto = [mkTest(1_700_000_209_000, "OLD-NO-TID-SEED")];
    let seq = 0;
    ctrl.onPostTest = (req) => {
      seq += 1;
      if (seq === 1) {
        // 第一笔为无标识降级发送
        req.resolve(jsonResp({ ok: true, sseConnections: 1 }));
        return;
      }
      // 第二笔为精确 testId 发送
      req.resolve(jsonResp({ ok: true, sseConnections: 1, testId: "tid-mixed-2" }));
    };
    globalThis.fetch = ctrl.impl;
    const view = await mountHistoryTab();

    await clickAct(view.container, "发送测试通知");
    await clickAct(view.container, "发送测试通知");
    expect(ctrl.count("POST", "/api/dsh-notifier/test")).toBe(2);

    // 带 tid-mixed-2 的精确记录先到达：只应结算第二笔，绝不能抵扣第一笔无标识发送
    const exactRec = mkTest(1_700_000_209_500, "MIXED-EXACT-2", "ok", "browser", "tid-mixed-2");
    ctrl.historyAuto = [...ctrl.historyAuto, exactRec];
    await advance(1_000);
    expect(items(view.container).join("\n")).toContain("MIXED-EXACT-2");

    // 稍后无标识发送对应的记录归档：第一笔仍在等待，能够自动捕获并最终停表
    const legacyRec = mkTest(1_700_000_211_000, "MIXED-LEGACY-1");
    ctrl.historyAuto = [...ctrl.historyAuto, legacyRec];
    await advance(3_000);

    const shown = items(view.container);
    expect(shown).toHaveLength(3);
    expect(shown.join("\n")).toContain("MIXED-LEGACY-1");
    expect(shown.join("\n")).toContain("MIXED-EXACT-2");
    const settledGets = ctrl.count("GET", "/api/dsh-notifier/history");
    await advance(16_000);
    expect(ctrl.count("GET", "/api/dsh-notifier/history")).toBe(settledGets);
  });
}
