// @vitest-environment happy-dom
//
// 环境声明必须落在文件里，不能只靠 vitest.config.ts 的 client-dom project。
/**
 * dsh-notifier — 状态原子渲染判据（#769 .tsx 面第三个增量，parts/status.tsx）。
 *
 * 守的事实：一句话——把任一状态映射/类名/按钮接线改坏，对应用例必须红。
 * 假 t 只做可预测回声，中括号包 key 再拼竖线参数，不实现任何真实文案；
 * 时间字面量来自本地 Date 构造（构造与实现同走本地时区，故确定）。
 *
 * 时间纪律：本文件无定时器、无异步等待、无落盘。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import * as React from "react";

import { apply } from "../../src/client/index.tsx";
import {
  advanceStepwiseTo,
  clearToasts,
  clickAct,
  ControlledFetch,
  flush,
  items,
  jsonResp,
  mkTest,
  mountSettingsCard,
  type RecordedFetch,
} from "../client-helpers.ts";

import {
  failBadge,
  padTime,
  statusDot,
  statusTone,
  statusText,
  testBtn,
} from "../../src/client/settings/parts/status.tsx";

/** 假翻译：可预测回声，不实现任何真实文案。只提供原始事实与记录。 */
function fakeT(key: string, params?: Record<string, unknown>): string {
  let out = "[" + key + "]";
  const entries = Object.entries(params ?? {});
  for (let i = 0; i < entries.length; i++) {
    const kv = entries[i]!;
    out += "|" + kv[0] + "=" + String(kv[1]);
  }
  return out;
}

function htmlOf(node: React.ReactNode): string {
  const result = render(React.createElement(() => node));
  return result.container.innerHTML;
}

/** 本地 03:04:05 的时间戳：构造与实现同走本地时区，字面量确定。 */
function ts030405(): number {
  return new Date(2024, 0, 2, 3, 4, 5).getTime();
}

function ts123045(): number {
  return new Date(2024, 0, 2, 12, 30, 45).getTime();
}

describe("padTime 零填充", () => {
  it("个位数补零：03:04:05", () => {
    expect(padTime(ts030405())).toBe("03:04:05");
  });

  it("两位数不补零：12:30:45", () => {
    expect(padTime(ts123045())).toBe("12:30:45");
  });
});

describe("statusText 状态摘要", () => {
  it("空表回落 chNeverSent", () => {
    expect(statusText("browser", {}, fakeT)).toBe("[chNeverSent]");
  });

  it("有记录但无 lastTs 回落 chNeverSent", () => {
    expect(statusText("browser", { browser: { lastStatus: "ok" } }, fakeT)).toBe("[chNeverSent]");
  });

  it("ok 拼接 chLastOk 与时间", () => {
    expect(
      statusText("browser", { browser: { lastTs: ts030405(), lastStatus: "ok" } }, fakeT),
    ).toBe("[chLastOk] · 03:04:05");
  });

  it("failed 对象理由穿透 params", () => {
    expect(
      statusText(
        "bark",
        {
          bark: {
            lastTs: ts030405(),
            lastStatus: "failed",
            lastError: { code: "reasonBarkHttp", params: { status: 503 } },
          },
        },
        fakeT,
      ),
    ).toBe("[chLastFail] · 03:04:05：[reasonBarkHttp]|status=503");
  });

  it("failed 散文理由原样拼接", () => {
    expect(
      statusText(
        "bark",
        { bark: { lastTs: ts030405(), lastStatus: "failed", lastError: "网关超时" } },
        fakeT,
      ),
    ).toBe("[chLastFail] · 03:04:05：网关超时");
  });

  it("failed 无可读理由回落 reasonUnknown", () => {
    expect(statusText("bark", { bark: { lastTs: ts030405(), lastStatus: "failed" } }, fakeT)).toBe(
      "[chLastFail] · 03:04:05：[reasonUnknown]",
    );
  });
});

// R2：状态点本体上提到跨包原语 <Status>，本包原子层由返回**领域类名**
// （""/ "ok" / "fail"）改为返回**原语语义档 Tone**。下面 5 条断言与迁移前逐条一一对应
// （"" → "off"、"fail" → "err"），映射逻辑本身没有被放松。
describe("statusTone 状态点色调档", () => {
  it("空表返回 off", () => {
    expect(statusTone("browser", {})).toBe("off");
  });

  it("无 lastTs 返回 off", () => {
    expect(statusTone("browser", { browser: { lastStatus: "ok" } })).toBe("off");
  });

  it("ok 映射 ok", () => {
    expect(statusTone("browser", { browser: { lastTs: ts030405(), lastStatus: "ok" } })).toBe("ok");
  });

  it("failed 映射 err", () => {
    expect(statusTone("bark", { bark: { lastTs: ts030405(), lastStatus: "failed" } })).toBe("err");
  });

  it("非 ok 非 failed 仍映射 err", () => {
    expect(statusTone("system", { system: { lastTs: ts030405(), lastStatus: "skipped" } })).toBe(
      "err",
    );
  });

  it("ok + 合法警告映射 warn（lastStatus 与计数不动，只是色调如实）", () => {
    expect(
      statusTone("system", {
        system: {
          lastTs: ts030405(),
          lastStatus: "ok",
          lastSoundWarning: { code: "reasonSkipEnvironment" },
        },
      }),
    ).toBe("warn");
  });

  it("ok + 非法警告仍映射 ok（坏字段不污染状态点）", () => {
    expect(
      statusTone("system", {
        system: {
          lastTs: ts030405(),
          lastStatus: "ok",
          lastSoundWarning: { code: "reasonChannelThrew" },
        },
      }),
    ).toBe("ok");
    expect(
      statusTone("system", {
        system: { lastTs: ts030405(), lastStatus: "ok", lastSoundWarning: "旧散文" },
      }),
    ).toBe("ok");
  });

  it("failed + 警告仍映射 err（警告只属于成功支）", () => {
    expect(
      statusTone("system", {
        system: {
          lastTs: ts030405(),
          lastStatus: "failed",
          lastSoundWarning: { code: "reasonSkipEnvironment" },
        },
      }),
    ).toBe("err");
  });
});

// 这条判据是「迁移后的调用点确实落到原语上」的证据，且顺带把原语的装饰点语义
// （无 label → aria-hidden、不注入 role）从本包的消费面钉住：把 statusDot 换回
// 自造 <span>、或给状态点加上 role，都会打红。
describe("statusDot 状态点元素", () => {
  it("渲染成原语装饰点：带 aria-hidden 与色调档，且不注入任何 role", () => {
    const html = htmlOf(statusDot("bark", { bark: { lastTs: ts030405(), lastStatus: "failed" } }));
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain('data-dsu-tone="err"');
    expect(html).not.toContain("role=");
  });

  it("无终态条目渲染 off 档装饰点", () => {
    const html = htmlOf(statusDot("browser", {}));
    expect(html).toContain('data-dsu-tone="off"');
  });

  it("ok + 合法警告渲染 warn 档装饰点（真实 DOM，非仅映射值）", () => {
    const html = htmlOf(
      statusDot("system", {
        system: {
          lastTs: ts030405(),
          lastStatus: "ok",
          lastSoundWarning: { code: "reasonSystemSoundFailed" },
        },
      }),
    );
    expect(html).toContain('data-dsu-tone="warn"');
    expect(html).toContain('aria-hidden="true"');
  });

  it("ok + 非法警告仍渲染 ok 档（坏字段不污染 DOM）", () => {
    const html = htmlOf(
      statusDot("system", {
        system: {
          lastTs: ts030405(),
          lastStatus: "ok",
          lastSoundWarning: { code: "reasonChannelThrew" },
        },
      }),
    );
    expect(html).toContain('data-dsu-tone="ok"');
    expect(html).not.toContain('data-dsu-tone="warn"');
  });
});

describe("testBtn 测试按钮", () => {
  it("渲染 type 与类名与文案", () => {
    const html = htmlOf(testBtn("browser", () => {}, fakeT));
    expect(html).toContain('type="button"');
    expect(html).toContain('class="dn-set-btn dn-set-btnSmall"');
    expect(html).toContain("[chTest]");
  });

  it("点击透传 channelId", () => {
    const received: Array<string | undefined> = [];
    function sendTest(id?: string): void {
      received.push(id);
    }
    const result = render(React.createElement(() => testBtn("browser", sendTest, fakeT)));
    const btn = result.container.querySelector("button");
    expect(btn).not.toBeNull();
    fireEvent.click(btn!);
    expect(received).toEqual(["browser"]);
  });

  it("dirty 时切文案 + 脏徽标 + title（B-S1-3）", () => {
    const html = htmlOf(testBtn("browser", () => {}, fakeT, true));
    expect(html).toContain("[chTestDraft]");
    expect(html).toContain("dn-test-dirty");
    expect(html).toContain("[chTestDraftBadge]");
    expect(html).toContain("[chTestDraftTitle]");
  });

  it("无脏时无徽标无 title（旧渲染逐字一致）", () => {
    const html = htmlOf(testBtn("browser", () => {}, fakeT, false));
    expect(html).not.toContain("dn-test-dirty");
    expect(html).not.toContain("[chTestDraft]");
  });

  it("点击透传 undefined", () => {
    const received: Array<string | undefined> = [];
    function sendTest(id?: string): void {
      received.push(id);
    }
    const result = render(React.createElement(() => testBtn(undefined, sendTest, fakeT)));
    const btn = result.container.querySelector("button");
    expect(btn).not.toBeNull();
    fireEvent.click(btn!);
    expect(received).toEqual([undefined]);
  });
});

describe("failBadge 失败徽标", () => {
  it("无记录返回 null", () => {
    expect(failBadge("browser", {}, fakeT)).toBeNull();
  });

  it("ok 返回 null", () => {
    expect(
      failBadge("browser", { browser: { lastTs: ts030405(), lastStatus: "ok" } }, fakeT),
    ).toBeNull();
  });

  it("failed 但无时间返回 null", () => {
    expect(failBadge("bark", { bark: { lastStatus: "failed" } }, fakeT)).toBeNull();
  });

  it("failed 有时间渲染徽标类名与文案", () => {
    const html = htmlOf(
      failBadge("bark", { bark: { lastTs: ts030405(), lastStatus: "failed" } }, fakeT),
    );
    expect(html).toContain('class="dn-ch-failBadge"');
    expect(html).toContain("[chLastFail] · 03:04:05");
  });
});

// ---- B2-S：真实 SettingsCard 频道状态请求顺序与生命周期保护 ----
// 时间与网络纪律：仅假 setTimeout/clearTimeout/Date；手写可控 fetch；不强求 POST 后发双 GET /status。
class StubEventSource {
  onmessage: ((ev: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  close(): void {}
}

function registerB2SOrderCases(disposers: Array<() => void>): void {
  it("挂载期旧 ok 晚于归档后 failed 返回：状态文字、圆点 tone、徽标与记录一致保持失败", async () => {
    const ctrl = new ControlledFetch();
    const okTs = new Date(2026, 0, 1, 10, 0, 0).getTime();
    const failTs = new Date(2026, 0, 1, 10, 0, 5).getTime();
    const held: RecordedFetch[] = [];
    ctrl.onStatus = (req) => {
      if (held.length === 0) held.push(req);
      else
        req.resolve(
          jsonResp({
            ok: true,
            channels: {
              browser: {
                lastTs: failTs,
                lastStatus: "failed",
                lastError: { code: "reasonWebhookHttp", params: { status: 500 } },
              },
            },
          }),
        );
    };
    globalThis.fetch = ctrl.impl;
    const view = await mountSettingsCard(apply, disposers);
    expect(held).toHaveLength(1);
    await clickAct(view.container, "通知记录");
    await clickAct(view.container, "发送测试通知");
    ctrl.historyAuto = [mkTest(failTs, "B2S-FAIL-RECORD", "failed")];
    await advanceStepwiseTo(300);
    expect(items(view.container).join("\n")).toContain("B2S-FAIL-RECORD");
    expect(items(view.container).join("\n")).toContain("投递失败");
    await clickAct(view.container, "通知频道");
    expect(view.container.textContent ?? "").toContain("最近投递失败");
    expect(view.container.querySelector(".dn-ch-failBadge")).not.toBeNull();
    expect(view.container.querySelector(".dsu-status")?.getAttribute("data-dsu-tone")).toBe("err");
    await act(async () => {
      held[0]!.resolve(
        jsonResp({ ok: true, channels: { browser: { lastTs: okTs, lastStatus: "ok" } } }),
      );
      await flush();
    });
    const after = view.container.textContent ?? "";
    expect(after).toContain("最近投递失败");
    expect(after).not.toContain("最近投递成功");
    expect(view.container.querySelector(".dn-ch-failBadge")).not.toBeNull();
    expect(view.container.querySelector(".dsu-status")?.getAttribute("data-dsu-tone")).toBe("err");
  });

  it("反向：挂载期旧 failed 晚于归档后 ok 返回：不得覆盖新成功终态", async () => {
    const ctrl = new ControlledFetch();
    const failTs = new Date(2026, 0, 1, 10, 0, 0).getTime();
    const okTs = new Date(2026, 0, 1, 10, 0, 5).getTime();
    const held: RecordedFetch[] = [];
    ctrl.onStatus = (req) => {
      if (held.length === 0) held.push(req);
      else
        req.resolve(
          jsonResp({ ok: true, channels: { browser: { lastTs: okTs, lastStatus: "ok" } } }),
        );
    };
    globalThis.fetch = ctrl.impl;
    const view = await mountSettingsCard(apply, disposers);
    await clickAct(view.container, "通知记录");
    await clickAct(view.container, "发送测试通知");
    ctrl.historyAuto = [mkTest(okTs, "B2S-OK-RECORD", "ok")];
    await advanceStepwiseTo(300);
    await clickAct(view.container, "通知频道");
    expect(view.container.textContent ?? "").toContain("最近投递成功");
    expect(view.container.querySelector(".dn-ch-failBadge")).toBeNull();
    expect(view.container.querySelector(".dsu-status")?.getAttribute("data-dsu-tone")).toBe("ok");
    await act(async () => {
      held[0]!.resolve(
        jsonResp({
          ok: true,
          channels: {
            browser: {
              lastTs: failTs,
              lastStatus: "failed",
              lastError: { code: "reasonWebhookHttp", params: { status: 500 } },
            },
          },
        }),
      );
      await flush();
    });
    const after = view.container.textContent ?? "";
    expect(after).toContain("最近投递成功");
    expect(after).not.toContain("最近投递失败");
    expect(view.container.querySelector(".dn-ch-failBadge")).toBeNull();
    expect(view.container.querySelector(".dsu-status")?.getAttribute("data-dsu-tone")).toBe("ok");
  });
}

function registerB2SLifecycleCases(disposers: Array<() => void>): void {
  it("状态读取暂时失败保留旧态；skipped 沿用历史直达解释", async () => {
    const ctrl = new ControlledFetch();
    const okTs = new Date(2026, 0, 1, 10, 0, 0).getTime();
    ctrl.statusAuto = { browser: { lastTs: okTs, lastStatus: "ok" } };
    globalThis.fetch = ctrl.impl;
    const view = await mountSettingsCard(apply, disposers);
    await clickAct(view.container, "通知频道");
    expect(view.container.textContent ?? "").toContain("最近投递成功");
    ctrl.onStatus = (req) => req.reject(new Error("status network down"));
    await clickAct(view.container, "通知记录");
    await clickAct(view.container, "发送测试通知");
    ctrl.historyAuto = [mkTest(okTs + 1000, "B2S-FAIL-KEEP", "failed")];
    await advanceStepwiseTo(300);
    await clickAct(view.container, "通知频道");
    expect(view.container.textContent ?? "").toContain("最近投递成功");
    view.unmount();

    const ctrlSkip = new ControlledFetch();
    ctrlSkip.statusAuto = {};
    ctrlSkip.historyAuto = [
      {
        ts: okTs + 2000,
        kind: "test",
        title: "B2S-SKIP",
        message: "跳过",
        channels: [
          { channelId: "browser", status: "skipped", reason: { code: "reasonQuietHours" } },
        ],
      },
    ];
    globalThis.fetch = ctrlSkip.impl;
    const viewSkip = await mountSettingsCard(apply, disposers);
    await clickAct(viewSkip.container, "通知频道");
    expect(viewSkip.container.textContent ?? "").toContain("尚未投递");
    expect(viewSkip.container.textContent ?? "").toContain("通知记录");
  });

  it("卸载重开后，旧卡片挂起的 GET /status 返回不得污染新卡片", async () => {
    const ctrl = new ControlledFetch();
    const oldFailTs = new Date(2026, 0, 1, 9, 0, 0).getTime();
    const newOkTs = new Date(2026, 0, 1, 10, 0, 0).getTime();
    let firstReq: RecordedFetch | null = null;
    ctrl.onStatus = (req) => {
      if (firstReq === null) firstReq = req;
      else
        req.resolve(
          jsonResp({ ok: true, channels: { browser: { lastTs: newOkTs, lastStatus: "ok" } } }),
        );
    };
    globalThis.fetch = ctrl.impl;
    const first = await mountSettingsCard(apply, disposers);
    expect(firstReq).not.toBeNull();
    first.unmount();
    const second = await mountSettingsCard(apply, disposers);
    await clickAct(second.container, "通知频道");
    expect(second.container.textContent ?? "").toContain("最近投递成功");
    await act(async () => {
      firstReq!.resolve(
        jsonResp({
          ok: true,
          channels: {
            browser: {
              lastTs: oldFailTs,
              lastStatus: "failed",
              lastError: { code: "reasonWebhookHttp", params: { status: 500 } },
            },
          },
        }),
      );
      await flush();
    });
    expect(second.container.textContent ?? "").toContain("最近投递成功");
    expect(second.container.textContent ?? "").not.toContain("最近投递失败");
  });
}

describe("SettingsCard：频道状态乱序与生命周期保护（B2-S）", () => {
  const realFetch = globalThis.fetch;
  const realEventSource = globalThis.EventSource;
  const disposers: Array<() => void> = [];

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.setSystemTime(new Date(2026, 0, 1, 10, 0, 0));
    globalThis.EventSource = StubEventSource as unknown as typeof EventSource;
  });

  afterEach(() => {
    cleanup();
    for (const d of disposers.splice(0)) d();
    globalThis.fetch = realFetch;
    globalThis.EventSource = realEventSource;
    vi.useRealTimers();
  });

  registerB2SOrderCases(disposers);
  registerB2SLifecycleCases(disposers);
});

interface B3Scenario {
  readonly name: string;
  readonly clicks: readonly number[];
  readonly archive: readonly number[];
  readonly timeoutSec: number;
  readonly failPrefetch?: boolean;
  readonly failFirstRead?: boolean;
}

const B3_CHANNEL = "webhook:wh-slow";
const B3_REASON = { code: "reasonWebhookHttp", params: { status: 500 }, detail: "synthetic-500" };
const B3_EPOCH = new Date(2026, 0, 1, 10, 0, 0).getTime();

function b3Row(ts: number, status: "ok" | "failed") {
  const delivery =
    status === "failed"
      ? { channelId: B3_CHANNEL, status, reason: B3_REASON }
      : { channelId: B3_CHANNEL, status };
  return {
    ts,
    kind: "test",
    title: "DSH：测试通知",
    message: "通知链路工作正常（此通知来自测试按钮）",
    channels: [delivery],
  };
}

function setupB3Ctrl(s: B3Scenario) {
  const ctrl = new ControlledFetch();
  const posts: number[] = [];
  const reads: number[] = [];
  let prefetchFailed = false;
  const archived = () =>
    posts.flatMap((t, i) => {
      const at = s.archive[i] ?? Number.POSITIVE_INFINITY;
      return at <= Date.now() - B3_EPOCH
        ? [b3Row(B3_EPOCH + t, i === s.clicks.length - 1 ? "failed" : "ok")]
        : [];
    });
  ctrl.channelsConfig = [
    {
      id: "wh-slow",
      type: "webhook",
      name: "SlowHook",
      url: "http://127.0.0.1:1/slow/2000",
      preset: "custom",
      auth: "none",
      enabled: true,
      timeoutSec: s.timeoutSec,
    },
  ];
  ctrl.onPostTest = (req) => {
    posts.push(Date.now() - B3_EPOCH);
    req.resolve(jsonResp({ ok: true, sseConnections: 1 }));
  };
  ctrl.onHistory = (req) => {
    reads.push(Date.now() - B3_EPOCH);
    if (s.failPrefetch && reads.length === 2 && posts.length === 0) {
      prefetchFailed = true;
      req.reject(new Error("simulated prefetch failure"));
      return;
    }
    if (s.failFirstRead && reads.length === 3 && posts.length === 1) {
      req.reject(new Error("simulated read failure"));
      return;
    }
    req.resolve(jsonResp({ ok: true, records: archived() }));
  };
  ctrl.onStatus = (req) => {
    const done = archived();
    const lastStatus = done.length === s.clicks.length ? "failed" : "ok";
    const lastTs = B3_EPOCH + (done.length > 0 ? s.archive[done.length - 1]! : -10_000);
    const entry =
      lastStatus === "failed"
        ? { lastTs, lastStatus, failStreak: 1, lastError: B3_REASON }
        : { lastTs, lastStatus, failStreak: 0 };
    req.resolve(jsonResp({ ok: true, channels: { [B3_CHANNEL]: entry } }));
  };
  return { ctrl, posts, reads, didFailPrefetch: () => prefetchFailed };
}

async function runB3Case(s: B3Scenario, disposers: Array<() => void>): Promise<void> {
  const { ctrl, posts, reads, didFailPrefetch } = setupB3Ctrl(s);
  globalThis.fetch = ctrl.impl;
  const view = await mountSettingsCard(apply, disposers);
  await clickAct(view.container, "通知记录");
  for (const t of s.clicks) {
    const delta = t - (Date.now() - B3_EPOCH);
    if (delta > 0) await advanceStepwiseTo(delta);
    await clickAct(view.container, "发送测试通知");
  }
  const observeEnd = s.clicks[s.clicks.length - 1]! + 18_000;
  await advanceStepwiseTo(observeEnd - (Date.now() - B3_EPOCH));
  const auto = items(view.container);
  const lastGet = reads[reads.length - 1] ?? -1;
  await clickAct(view.container, "通知频道");
  const tone = view.container.querySelector(".dsu-status")?.getAttribute("data-dsu-tone");
  const badge = view.container.querySelector(".dn-ch-failBadge");
  const statusTxt = view.container.querySelector(".dn-ch-statusTxt")?.textContent ?? "";
  await clickAct(view.container, "通知记录");
  await clickAct(view.container, "刷新");
  const manual = items(view.container);

  expect(posts).toEqual(s.clicks);
  if (s.failPrefetch) expect(didFailPrefetch()).toBe(true);
  expect(lastGet).toBeLessThanOrEqual(observeEnd);
  expect(auto, JSON.stringify({ posts, reads, observeEnd, auto, manual }, null, 2)).toEqual(manual);
  expect(manual).toHaveLength(s.clicks.length);
  expect(manual[0]).toContain(B3_CHANNEL);
  expect(manual[0]).toContain("投递失败");
  expect(manual[0]).toContain("HTTP 500");
  if (s.clicks.length === 2) expect(manual[1]).toContain("已投递");
  expect(tone).toBe("err");
  expect(badge).not.toBeNull();
  expect(statusTxt).toContain("最近投递失败");
}

describe("SettingsCard：B3 刷新预算、跨周期晚归档与预取失败状态同步", () => {
  const realFetch = globalThis.fetch;
  const realEventSource = globalThis.EventSource;
  const disposers: Array<() => void> = [];

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.setSystemTime(new Date(2026, 0, 1, 10, 0, 0));
    globalThis.EventSource = StubEventSource as unknown as typeof EventSource;
  });

  afterEach(() => {
    cleanup();
    clearToasts();
    for (const d of disposers.splice(0)) d();
    globalThis.fetch = realFetch;
    globalThis.EventSource = realEventSource;
    vi.useRealTimers();
  });

  it("R1-T04：清空响应迟回与新通知延迟归档交叉后，渠道状态同步更新且轮询停止", async () => {
    const oldTs = new Date(2026, 0, 1, 10, 0, 0).getTime();
    const newTs = new Date(2026, 0, 1, 10, 0, 5).getTime();
    const ctrl = new ControlledFetch();
    ctrl.historyAuto = [mkTest(oldTs, "OLD-BEFORE-CLEAR", "ok")];
    ctrl.statusAuto = { browser: { lastTs: oldTs, lastStatus: "ok" } };
    let heldDelete: RecordedFetch | null = null;
    ctrl.onDeleteHistory = (req) => {
      ctrl.historyAuto = [];
      heldDelete = req;
    };
    globalThis.fetch = ctrl.impl;
    const view = await mountSettingsCard(apply, disposers);
    await clickAct(view.container, "通知频道");
    expect(view.container.textContent ?? "").toContain("10:00:00");

    await clickAct(view.container, "通知记录");
    await clickAct(view.container, "清理记录");
    await clickAct(view.container, "确认清理记录？");
    expect(heldDelete).not.toBeNull();

    await clickAct(view.container, "发送测试通知");
    ctrl.statusAuto = { browser: { lastTs: newTs, lastStatus: "ok" } };
    await advanceStepwiseTo(600);
    await act(async () => {
      heldDelete!.resolve(jsonResp({ ok: true, removed: 1 }));
      await flush();
    });

    await advanceStepwiseTo(3_400);
    ctrl.historyAuto = [mkTest(newTs, "D-NEW-STATUS-SYNC", "ok")];
    await advanceStepwiseTo(3_000);

    expect(items(view.container)).toHaveLength(1);
    expect(items(view.container)[0]).toContain("D-NEW-STATUS-SYNC");
    const settledGets = ctrl.count("GET", "/api/dsh-notifier/history");
    await advanceStepwiseTo(20_000);
    expect(ctrl.count("GET", "/api/dsh-notifier/history")).toBe(settledGets);

    await clickAct(view.container, "通知频道");
    expect(view.container.textContent ?? "").toContain("10:00:05");
  });

  it.each<B3Scenario>([
    { name: "B3-1 overlap-9s-each", clicks: [0, 8_000], archive: [9_000, 17_000], timeoutSec: 10 },
    { name: "B3-2 H-16-15-17", clicks: [0, 15_000], archive: [16_000, 17_000], timeoutSec: 20 },
    {
      name: "B3-3 prefetch-failed-fast",
      clicks: [0],
      archive: [0],
      timeoutSec: 10,
      failPrefetch: true,
    },
    {
      name: "B3-3 prefetch-and-first-read-failed",
      clicks: [0],
      archive: [100],
      timeoutSec: 10,
      failPrefetch: true,
      failFirstRead: true,
    },
  ])("$name", async (scenario) => {
    await runB3Case(scenario, disposers);
  });
});

function registerR03StatusRecoveryCases(disposers: Array<() => void>): void {
  it("R2-R03-T01：历史持续不可读（EIO/500）时渠道状态仍独立刷新，不虚构历史且请求有界", async () => {
    const oldTs = new Date(2026, 0, 1, 10, 0, 0).getTime();
    const newTs = new Date(2026, 0, 1, 10, 0, 5).getTime();
    const ctrl = new ControlledFetch();
    ctrl.historyAuto = [mkTest(oldTs, "OLD-BEFORE-EIO", "ok")];
    ctrl.statusAuto = { browser: { lastTs: oldTs, lastStatus: "ok" } };
    globalThis.fetch = ctrl.impl;

    const view = await mountSettingsCard(apply, disposers);
    await clickAct(view.container, "通知频道");
    expect(view.container.textContent ?? "").toContain("10:00:00");

    await clickAct(view.container, "通知记录");
    ctrl.onHistory = (req) =>
      req.resolve(jsonResp({ ok: false, error: { error: "历史记录读取失败" } }, 500));
    ctrl.onPostTest = (req) => {
      ctrl.statusAuto = { browser: { lastTs: newTs, lastStatus: "ok" } };
      req.resolve(jsonResp({ ok: true, sseConnections: 1 }));
    };

    await clickAct(view.container, "发送测试通知");
    expect(ctrl.count("POST", "/api/dsh-notifier/test")).toBe(1);
    await advanceStepwiseTo(18_000);

    expect(items(view.container)).toHaveLength(1);
    expect(items(view.container)[0]).toContain("OLD-BEFORE-EIO");

    await clickAct(view.container, "通知频道");
    expect(view.container.textContent ?? "").toContain("最近投递成功 · 10:00:05");

    const settledStatus = ctrl.statusReads;
    const settledHistory = ctrl.count("GET", "/api/dsh-notifier/history");
    await advanceStepwiseTo(20_000);
    expect(ctrl.statusReads).toBe(settledStatus);
    expect(ctrl.count("GET", "/api/dsh-notifier/history")).toBe(settledHistory);
  });

  it("R2-R03-T02：历史归档失败（始终返回旧记录）且慢渠道延后更新状态，耗尽后仍独立同步并停止", async () => {
    const oldTs = new Date(2026, 0, 1, 10, 0, 0).getTime();
    const newTs = new Date(2026, 0, 1, 10, 0, 5).getTime();
    const ctrl = new ControlledFetch();
    ctrl.historyAuto = [mkTest(oldTs, "OLD-STATIC-ROW", "ok")];
    ctrl.statusAuto = { browser: { lastTs: oldTs, lastStatus: "ok" } };
    globalThis.fetch = ctrl.impl;

    const view = await mountSettingsCard(apply, disposers);
    await clickAct(view.container, "通知记录");
    await clickAct(view.container, "发送测试通知");
    expect(ctrl.count("POST", "/api/dsh-notifier/test")).toBe(1);

    await advanceStepwiseTo(5_000);
    ctrl.statusAuto = {
      browser: {
        lastTs: newTs,
        lastStatus: "failed",
        lastError: { code: "reasonWebhookHttp", params: { status: 503 } },
      },
    };
    await advanceStepwiseTo(13_000);

    expect(items(view.container)).toHaveLength(1);
    expect(items(view.container)[0]).toContain("OLD-STATIC-ROW");

    await clickAct(view.container, "通知频道");
    expect(view.container.textContent ?? "").toContain("最近投递失败 · 10:00:05");
    expect(view.container.querySelector(".dn-ch-failBadge")).not.toBeNull();

    const settledStatus = ctrl.statusReads;
    await advanceStepwiseTo(20_000);
    expect(ctrl.statusReads).toBe(settledStatus);
  });

  it.each([
    { label: "单次网络断连", failures: ["net"] as const },
    { label: "连续两次失败（断连+500）", failures: ["net", "500"] as const },
  ])("R2-R03-T03：状态请求短暂故障（$label）后有界重试恢复并停止", async ({ failures }) => {
    const oldTs = new Date(2026, 0, 1, 10, 0, 0).getTime();
    const newTs = new Date(2026, 0, 1, 10, 0, 5).getTime();
    const ctrl = new ControlledFetch();
    ctrl.statusAuto = { browser: { lastTs: oldTs, lastStatus: "ok" } };
    globalThis.fetch = ctrl.impl;

    const view = await mountSettingsCard(apply, disposers);
    await clickAct(view.container, "通知频道");
    expect(view.container.textContent ?? "").toContain("10:00:00");

    let failed = 0;
    ctrl.onPostTest = (req) => {
      ctrl.historyAuto = [mkTest(newTs, "STATUS-DROP-TEST", "failed")];
      ctrl.statusAuto = {
        browser: {
          lastTs: newTs,
          lastStatus: "failed",
          lastError: { code: "reasonWebhookHttp", params: { status: 502 } },
        },
      };
      req.resolve(jsonResp({ ok: true, sseConnections: 1 }));
    };
    ctrl.onStatus = (req) => {
      if (failed < failures.length) {
        const kind = failures[failed]!;
        failed += 1;
        if (kind === "net") req.reject(new Error("status network drop"));
        else req.resolve(jsonResp({ ok: false, error: "status 500" }, 500));
        return;
      }
      req.resolve(jsonResp({ ok: true, channels: { ...ctrl.statusAuto } }));
    };

    const startReads = ctrl.statusReads;
    await clickAct(view.container, "通知记录");
    await clickAct(view.container, "发送测试通知");
    await advanceStepwiseTo(6_000);

    expect(failed).toBe(failures.length);
    expect(ctrl.statusReads - startReads).toBeGreaterThanOrEqual(failures.length + 1);

    await clickAct(view.container, "通知频道");
    expect(view.container.textContent ?? "").toContain("最近投递失败 · 10:00:05");

    const settledStatus = ctrl.statusReads;
    await advanceStepwiseTo(20_000);
    expect(ctrl.statusReads).toBe(settledStatus);
  });

  it("R2-R03-T04：重试恢复后迟到旧状态响应不得回退，持续失败时重试有界且保留旧态", async () => {
    const t0 = new Date(2026, 0, 1, 10, 0, 0).getTime();
    const t1 = new Date(2026, 0, 1, 10, 0, 1).getTime();
    const t2 = new Date(2026, 0, 1, 10, 0, 5).getTime();
    const ctrl = new ControlledFetch();
    ctrl.statusAuto = { browser: { lastTs: t0, lastStatus: "ok" } };
    let releaseOldStatus: (() => void) | null = null;
    let holdNextStatus = false;
    globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/dsh-notifier/status" && holdNextStatus) {
        holdNextStatus = false;
        // 模拟类似真实宿主 window.after：已收到旧响应但延迟交付（忽略 abort）
        await new Promise<void>((resolve) => {
          releaseOldStatus = resolve;
        });
        return jsonResp({ ok: true, channels: { browser: { lastTs: t1, lastStatus: "ok" } } });
      }
      return ctrl.impl(input, init);
    };

    const view = await mountSettingsCard(apply, disposers);
    await clickAct(view.container, "通知记录");

    ctrl.onPostTest = (req) => {
      ctrl.historyAuto = [mkTest(t1, "SEND-1", "ok")];
      req.resolve(jsonResp({ ok: true, sseConnections: 1 }));
    };
    holdNextStatus = true;
    await clickAct(view.container, "发送测试通知");
    expect(releaseOldStatus).not.toBeNull();

    let droppedOnce = false;
    ctrl.onPostTest = (req) => {
      ctrl.historyAuto = [mkTest(t1, "SEND-1", "ok"), mkTest(t2, "SEND-2", "failed")];
      ctrl.statusAuto = {
        browser: {
          lastTs: t2,
          lastStatus: "failed",
          lastError: { code: "reasonWebhookHttp", params: { status: 500 } },
        },
      };
      req.resolve(jsonResp({ ok: true, sseConnections: 1 }));
    };
    ctrl.onStatus = (req) => {
      if (!droppedOnce) {
        droppedOnce = true;
        req.reject(new Error("transient drop"));
        return;
      }
      req.resolve(jsonResp({ ok: true, channels: { ...ctrl.statusAuto } }));
    };

    await clickAct(view.container, "发送测试通知");
    await advanceStepwiseTo(2_000);
    expect(droppedOnce).toBe(true);

    await clickAct(view.container, "通知频道");
    expect(view.container.textContent ?? "").toContain("最近投递失败 · 10:00:05");

    // 释放第一次发送挂起的旧状态响应，不得回退到 10:00:01 ok
    await act(async () => {
      releaseOldStatus!();
      await flush();
    });
    expect(view.container.textContent ?? "").toContain("最近投递失败 · 10:00:05");
    expect(view.container.textContent ?? "").not.toContain("最近投递成功");

    // 持续失败时必须有界停止并保留旧态
    const beforePermaFail = ctrl.statusReads;
    ctrl.onPostTest = (req) => {
      ctrl.historyAuto = [
        mkTest(t1, "SEND-1", "ok"),
        mkTest(t2, "SEND-2", "failed"),
        mkTest(t2 + 1000, "SEND-3", "ok"),
      ];
      req.resolve(jsonResp({ ok: true, sseConnections: 1 }));
    };
    ctrl.onStatus = (req) => req.reject(new Error("persistent status down"));
    await clickAct(view.container, "通知记录");
    await clickAct(view.container, "发送测试通知");
    await advanceStepwiseTo(10_000);
    const afterBounded = ctrl.statusReads;
    expect(afterBounded - beforePermaFail).toBeGreaterThan(1);
    expect(afterBounded - beforePermaFail).toBeLessThanOrEqual(6);

    await advanceStepwiseTo(20_000);
    expect(ctrl.statusReads).toBe(afterBounded);

    await clickAct(view.container, "通知频道");
    expect(view.container.textContent ?? "").toContain("最近投递失败 · 10:00:05");
  });

  it("R2-R03-T05：状态重试等待或请求在途期间卸载，立即清理定时器与请求且卸载后零副作用", async () => {
    const t0 = new Date(2026, 0, 1, 10, 0, 0).getTime();
    const t1 = new Date(2026, 0, 1, 10, 0, 5).getTime();
    const ctrl = new ControlledFetch();
    ctrl.statusAuto = { browser: { lastTs: t0, lastStatus: "ok" } };
    globalThis.fetch = ctrl.impl;

    // 场景 A：状态请求失败进入退避等待期间卸载，退避定时器被立即清理且不再发起重试
    const view1 = await mountSettingsCard(apply, disposers);
    await clickAct(view1.container, "通知记录");
    ctrl.onPostTest = (req) => {
      ctrl.historyAuto = [mkTest(t1, "UNMOUNT-DURING-RETRY", "ok", "browser", "tid-r03-t05-a")];
      req.resolve(jsonResp({ ok: true, sseConnections: 1, testId: "tid-r03-t05-a" }));
    };
    ctrl.onStatus = (req) => req.reject(new Error("drop before unmount"));

    await clickAct(view1.container, "发送测试通知");
    const timersWithRetry = vi.getTimerCount();
    const readsBeforeUnmount = ctrl.statusReads;
    view1.unmount();

    expect(vi.getTimerCount()).toBe(timersWithRetry - 1);
    await advanceStepwiseTo(20_000);
    expect(ctrl.statusReads).toBe(readsBeforeUnmount);

    // 场景 B：状态请求在途挂起期间卸载，立即中止 signal 并清理超时定时器
    const ctrl2 = new ControlledFetch();
    ctrl2.statusAuto = { browser: { lastTs: t0, lastStatus: "ok" } };
    globalThis.fetch = ctrl2.impl;
    const view2 = await mountSettingsCard(apply, disposers);
    await clickAct(view2.container, "通知记录");

    let heldInFlightStatus: RecordedFetch | null = null;
    ctrl2.onPostTest = (req) => {
      ctrl2.historyAuto = [
        mkTest(t1, "UNMOUNT-IN-FLIGHT-STATUS", "ok", "browser", "tid-r03-t05-b"),
      ];
      req.resolve(jsonResp({ ok: true, sseConnections: 1, testId: "tid-r03-t05-b" }));
    };
    ctrl2.onStatus = (req) => {
      heldInFlightStatus = req;
    };

    await clickAct(view2.container, "发送测试通知");
    expect(heldInFlightStatus).not.toBeNull();
    const timersWithInFlight = vi.getTimerCount();
    const reads2BeforeUnmount = ctrl2.statusReads;
    view2.unmount();

    expect(heldInFlightStatus!.signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(timersWithInFlight - 1);
    await advanceStepwiseTo(20_000);
    expect(ctrl2.statusReads).toBe(reads2BeforeUnmount);
  });
}

describe("SettingsCard：S1-R03 渠道状态独立刷新与断连有界恢复", () => {
  const realFetch = globalThis.fetch;
  const realEventSource = globalThis.EventSource;
  const disposers: Array<() => void> = [];

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.setSystemTime(new Date(2026, 0, 1, 10, 0, 0));
    globalThis.EventSource = StubEventSource as unknown as typeof EventSource;
  });

  afterEach(() => {
    cleanup();
    clearToasts();
    for (const d of disposers.splice(0)) d();
    globalThis.fetch = realFetch;
    globalThis.EventSource = realEventSource;
    vi.useRealTimers();
  });

  registerR03StatusRecoveryCases(disposers);
});
