// @vitest-environment happy-dom
//
// 环境声明必须落在文件里，不能只靠 vitest.config.ts 的 client-dom project。
/**
 * dsh-notifier — 设置卡渲染接线（从 bundle 源码字符串断言迁移到真实 DOM 渲染）。
 *
 * 原来 test/bundle/capabilities.test.ts 与 test/bundle/reason-text.test.ts 通过读
 * `builtin-card.tsx` / `rows.tsx` / `history.tsx` 的源码文本，断言「诊断行挂进了卡体」「历史
 * 条目挂上了 deliveryLines」「渲染体输出明细类名」。字符串匹配对换行/重构敏感，却没有真正
 * 驱动渲染。本文件在 happy-dom 上直接调用导出的纯渲染函数，断言最终 DOM：
 * - 浏览器卡与系统卡按 type 分派诊断行，且卡头 summary 不混入诊断块；
 * - 历史记录条目真的渲染出逐出口投递明细，且状态类名区分 ok / failed。
 *
 * 假件只提供原始事实：假 t 可预测回声、诊断视图手写字面量、音频出口全 no-op。
 * 时间纪律：本文件无定时器、无异步等待、无落盘。
 */
import { describe, expect, it } from "vitest";
import { fireEvent, render } from "@testing-library/react";
import * as React from "react";

import type { ClientDiagnosticsView } from "../../src/client/capabilities.ts";
import type { AudioEngine } from "../../src/client/notify/audio.ts";
import { builtinCard } from "../../src/client/settings/channels/builtin-card.tsx";
import { historyPane } from "../../src/client/settings/panes/history.tsx";
import type { HistoryRecordView, SettingsChannelView } from "../../src/client/settings/types.ts";
import { iconEl } from "../../src/client/settings/channels/channel-icon.tsx";
import { soundRow } from "../../src/client/settings/channels/sound-row.tsx";
import { kindIcon, sevIcon } from "../../src/client/settings/parts/kind-icons.tsx";
import { chRow, deliveryLines } from "../../src/client/settings/parts/rows.tsx";
import { KIND_KEYS } from "../../src/client/locales.ts";

/** 假翻译：可预测回声，不实现任何真实文案。 */
function fakeT(key: string, params?: Record<string, unknown>): string {
  let out = "[" + key + "]";
  const entries = Object.entries(params ?? {});
  for (let i = 0; i < entries.length; i++) {
    const kv = entries[i]!;
    out += "|" + kv[0] + "=" + String(kv[1]);
  }
  return out;
}

/** 音频出口全 no-op：本文件不验证音频行为，只为满足显式传参。 */
const fakeAudio: AudioEngine = {
  unlock() {},
  gate() {
    return true;
  },
  playTone() {},
  playPreview() {},
  facts() {
    return { supported: false, state: null, hasEverRun: false, resumeRejected: false };
  },
};

const noop = (): void => {};

function renderCard(type: "browser" | "system", diag: ClientDiagnosticsView): HTMLElement {
  const ch: SettingsChannelView = {
    type,
    id: type,
    name: type,
    enabled: true,
    popup: true,
    sound: false,
  };
  const result = render(
    React.createElement(() =>
      builtinCard(
        0,
        ch,
        type,
        {},
        "win32",
        diag,
        noop,
        noop,
        () => false,
        noop,
        fakeAudio,
        fakeT,
        null,
      ),
    ),
  );
  return result.container;
}

const browserDiagnostics: ClientDiagnosticsView = {
  browser: {
    verdict: "ok",
    tone: "ok",
    line: "BROWSER-DIAG-LINE",
    sourceLabel: "BROWSER-DIAG-SRC",
  },
};

const hostDiagnostics: ClientDiagnosticsView = {
  browser: {
    verdict: "ok",
    tone: "ok",
    line: "BROWSER-DIAG-LINE",
    sourceLabel: "BROWSER-DIAG-SRC",
  },
  host: {
    verdict: "degraded",
    tone: "warn",
    line: "HOST-DIAG-LINE",
    unknownLine: "HOST-UNKNOWN-LINE",
    remediationTitle: "HOST-REMEDIATION-TITLE",
    remediationLines: ["HOST-REMEDIATION-LINE"],
    detailsLabel: "HOST-DETAILS-LABEL",
    sourceLabel: "HOST-DIAG-SRC",
    details: [{ label: "HOST-DETAIL-KEY", value: "HOST-DETAIL-VALUE" }],
  },
};

describe("设置卡渲染接线：诊断行按卡类型进卡体、不进卡头", () => {
  it("浏览器卡在卡体渲染浏览器自检行（browserDiagnosticsLine 真被挂上）", () => {
    const container = renderCard("browser", browserDiagnostics);
    const card = container.querySelector("details.dn-ch-card");
    expect(card).not.toBeNull();
    const body = card?.querySelector(".dn-ch-body");
    expect(body).not.toBeNull();
    expect(body?.querySelector(".dn-ch-diag")?.textContent).toContain("BROWSER-DIAG-LINE");
    expect(body?.textContent).toContain("BROWSER-DIAG-SRC");
    expect(body?.textContent).not.toContain("HOST-DIAG-LINE");
  });

  it("浏览器卡的 summary 不含诊断块（诊断结论只落在卡体）", () => {
    const container = renderCard("browser", hostDiagnostics);
    const summary = container.querySelector("details.dn-ch-card > summary");
    expect(summary).not.toBeNull();
    expect(summary?.querySelector(".dn-ch-diag")).toBeNull();
    expect(summary?.textContent).not.toContain("BROWSER-DIAG-LINE");
    expect(summary?.textContent).not.toContain("HOST-DIAG-LINE");
  });

  it("系统卡在卡体渲染宿主自检块与平台提示（hostDiagnosticsBlock 真被挂上）", () => {
    const container = renderCard("system", hostDiagnostics);
    const body = container.querySelector("details.dn-ch-card .dn-ch-body");
    expect(body).not.toBeNull();
    expect(body?.querySelector(".dn-ch-diag")?.textContent).toContain("HOST-DIAG-LINE");
    expect(body?.textContent).toContain("HOST-REMEDIATION-LINE");
    expect(body?.textContent).toContain("HOST-DIAG-SRC");
    expect(body?.textContent).toContain("[sysPlatformWin]");
    expect(body?.textContent).not.toContain("BROWSER-DIAG-LINE");
  });

  it("系统卡的 summary 不含宿主诊断块", () => {
    const container = renderCard("system", hostDiagnostics);
    const summary = container.querySelector("details.dn-ch-card > summary");
    expect(summary).not.toBeNull();
    expect(summary?.querySelector(".dn-ch-diag")).toBeNull();
    expect(summary?.textContent).not.toContain("HOST-DIAG-LINE");
  });
});

describe("历史条目渲染接线：deliveryLines 真被挂上且明细类名按状态区分", () => {
  it("historyPane 渲染投递明细（删调用或改类名即红）", () => {
    const record: HistoryRecordView = {
      ts: new Date(2024, 0, 2, 3, 4, 5).getTime(),
      kind: "done",
      title: "任务完成",
      message: "全部通过",
      channels: [
        { channelId: "browser", status: "ok" },
        {
          channelId: "system",
          status: "failed",
          reason: { code: "reasonSystemPopupFailed", params: { bin: "notify-send" } },
        },
      ],
    };
    const result = render(
      React.createElement(() =>
        historyPane([record], false, noop, noop, noop, () => "info", fakeT),
      ),
    );
    const container = result.container;
    expect(container.querySelector(".dn-set-historyChannels")).not.toBeNull();
    const rows = container.querySelectorAll(".dn-ch-delivery");
    expect(rows).toHaveLength(2);
    expect(rows[0]?.className).toBe("dn-ch-delivery dn-ch-delivery-ok");
    expect(rows[1]?.className).toBe("dn-ch-delivery dn-ch-delivery-failed");
    expect(rows[0]?.querySelector(".dn-ch-deliveryName")?.textContent).toBe("browser");
    expect(rows[1]?.querySelector(".dn-ch-deliveryName")?.textContent).toBe("system");
    expect(rows[1]?.querySelector(".dn-ch-deliveryReason")?.textContent).toContain("notify-send");
  });
});

function q(root: ParentNode, selector: string): HTMLElement {
  const node = root.querySelector(selector);
  if (node === null) throw new Error("missing element: " + selector);
  return node as HTMLElement;
}

/** 直调普通渲染函数并挂载到容器（用于纯渲染原子/列表片的行为断言）。 */
function renderNode(fn: () => React.ReactNode): HTMLElement {
  const result = render(React.createElement(React.Fragment, null, fn()));
  return result.container;
}

function renderBuiltin(
  options: {
    ch?: Partial<SettingsChannelView>;
    label?: string;
    diag?: ClientDiagnosticsView;
    hostPlatform?: string | null;
    testDirty?: boolean;
    secure?: boolean;
  } = {},
) {
  const patches: Array<[number, Record<string, unknown>]> = [];
  const tests: Array<string | undefined> = [];
  const permissions: number[] = [];
  const audioCalls: string[] = [];
  const audio: AudioEngine = {
    ...fakeAudio,
    unlock() {
      audioCalls.push("unlock");
    },
    playTone(tone) {
      audioCalls.push("tone:" + String(tone));
    },
    playPreview(tone) {
      audioCalls.push("preview:" + String(tone));
    },
  };
  const ch: SettingsChannelView = {
    type: "browser",
    id: "browser",
    name: "浏览器",
    enabled: true,
    popup: true,
    sound: false,
    whenVisible: false,
    ...options.ch,
  };
  const rendered = render(
    React.createElement(() =>
      builtinCard(
        0,
        ch,
        options.label ?? "L",
        {},
        options.hostPlatform === undefined ? "win32" : options.hostPlatform,
        options.diag ?? browserDiagnostics,
        (index, part) => {
          patches.push([index, part]);
        },
        (id) => {
          tests.push(id);
        },
        () => options.secure ?? true,
        () => {
          permissions.push(1);
        },
        audio,
        fakeT,
        null,
        options.testDirty ?? false,
      ),
    ),
  );
  return { container: rendered.container, patches, tests, permissions, audioCalls };
}

describe("内置频道卡：停用/仅声音/弹窗三态与交互回调", () => {
  it("停用态：off 摘要/默认收起，summary 与卡体三开关、声音开关和测试按钮均可驱动", () => {
    const f = renderBuiltin({
      label: "频道",
      ch: { enabled: false, popup: false, sound: false, whenVisible: false },
    });
    const details = q(f.container, "details.dn-ch-card") as HTMLDetailsElement;
    expect(details.className).toBe("dn-ch-card dn-ch-off");
    expect(details.open).toBe(false);
    expect(q(f.container, ".dn-ch-stateTxt").textContent).toBe("[chStateOff]");
    expect(f.container.querySelector(".dn-soundOnly")).toBeNull();
    expect(f.container.querySelector(".dn-set-select")).toBeNull();

    fireEvent.click(q(f.container, '.dn-ch-summaryRight input[type="checkbox"]'));
    expect(f.patches.at(-1)).toEqual([0, { enabled: true }]);

    fireEvent.click(q(f.container, 'input[aria-label="[chPopup] 频道"]'));
    expect(f.patches.at(-1)).toEqual([0, { popup: true }]);

    fireEvent.click(q(f.container, 'input[aria-label="[chWhenVisible] 频道"]'));
    expect(f.patches.at(-1)).toEqual([0, { whenVisible: true }]);

    fireEvent.click(q(f.container, 'input[aria-label="[chSound] 频道"]'));
    expect(f.patches.at(-1)).toEqual([0, { sound: true }]);
    expect(f.audioCalls).toEqual(["unlock"]);

    fireEvent.click(q(f.container, ".dn-ch-actions button"));
    expect(f.tests).toEqual(["browser"]);
  });

  it("启用+仅声音+sound:true：声音摘要/提示、音色下拉、试听与切回默认/切换开关", () => {
    const f = renderBuiltin({
      label: "L",
      ch: { enabled: true, popup: false, sound: true, whenVisible: true },
    });
    const details = q(f.container, "details.dn-ch-card") as HTMLDetailsElement;
    expect(details.className).toBe("dn-ch-card dn-ch-sound");
    expect(details.open).toBe(true);
    expect(q(f.container, ".dn-ch-stateTxt").textContent).toBe("[chStateSound]");
    expect(q(f.container, ".dn-soundOnly").textContent).toBe("[chSoundOnlyNote]");

    const visible = q(f.container, 'input[aria-label="[chWhenVisible] L"]') as HTMLInputElement;
    expect(visible.checked).toBe(true);
    fireEvent.click(visible);
    expect(f.patches.at(-1)).toEqual([0, { whenVisible: false }]);

    const select = q(f.container, ".dn-set-select") as HTMLSelectElement;
    expect(select.value).toBe("");
    expect(Array.from(select.options, (o) => o.value)).toEqual([
      "",
      "ding",
      "bell",
      "chime",
      "pop",
    ]);
    expect(Array.from(select.options, (o) => o.textContent)).toEqual([
      "[chSoundFollow]",
      "[toneDing]",
      "[toneBell]",
      "[toneChime]",
      "[tonePop]",
    ]);
    expect(q(f.container, ".dn-ch-hint").textContent).toBe("[chSoundFollowHint]");

    fireEvent.click(q(f.container, ".dn-tonePreview"));
    expect(f.audioCalls).toEqual(["preview:undefined"]);

    fireEvent.change(select, { target: { value: "ding" } });
    expect(f.patches.at(-1)).toEqual([0, { sound: "ding" }]);
    expect(f.audioCalls.at(-1)).toBe("unlock");

    const soundSwitch = q(f.container, 'input[aria-label="[chSound] L"]') as HTMLInputElement;
    expect(soundSwitch.checked).toBe(true);
    fireEvent.click(soundSwitch);
    expect(f.patches.at(-1)).toEqual([0, { sound: false }]);
    expect(f.audioCalls.at(-1)).toBe("unlock");
  });

  it("弹窗关且无声/弹窗开且有声：分别显示 popupSoundOff 与不显示仅声音提示", () => {
    const off = renderBuiltin({ ch: { enabled: true, popup: false, sound: false } });
    expect(q(off.container, ".dn-ch-stateTxt").textContent).toBe("[chStateOn]");
    expect(q(off.container, ".dn-soundOnly").textContent).toBe("[chPopupSoundOffNote]");

    const popup = renderBuiltin({ ch: { enabled: true, popup: true, sound: true } });
    expect(q(popup.container, ".dn-ch-stateTxt").textContent).toBe("[chStateOn]");
    expect(popup.container.querySelector(".dn-soundOnly")).toBeNull();
    expect(popup.container.querySelector(".dn-set-select")).not.toBeNull();
  });

  it("sound 为显式音色 id 时下拉选中该音色、无跟随提示、试听带该音色", () => {
    const f = renderBuiltin({ ch: { enabled: true, popup: true, sound: "ding" } });
    const select = q(f.container, ".dn-set-select") as HTMLSelectElement;
    expect(select.value).toBe("ding");
    expect(f.container.querySelector(".dn-ch-hint")).toBeNull();
    fireEvent.click(q(f.container, ".dn-tonePreview"));
    expect(f.audioCalls).toEqual(["preview:ding"]);
  });

  it("未知 type 与脏 sound：不渲染类型诊断行/音色下拉，testDirty 走草稿文案与发送参数", () => {
    const f = renderBuiltin({
      label: "B",
      testDirty: true,
      ch: { type: "bark", id: "bark", enabled: true, popup: true, sound: "bogus" },
    });
    expect(q(f.container, ".dn-ch-icon svg")).toBeTruthy();
    expect(f.container.querySelector(".dn-ch-diag")).toBeNull();
    expect(f.container.querySelector(".dn-ch-perm")).toBeNull();
    expect(f.container.querySelector(".dn-set-select")).toBeNull();
    expect(f.container.querySelector('input[aria-label="[chWhenVisible] B"]')).toBeNull();
    const button = q(f.container, ".dn-ch-actions button");
    expect(button.className).toContain("dn-test-dirty");
    expect(button.getAttribute("title")).toBe("[chTestDraftTitle]");
    expect(button.textContent).toBe("[chTestDraft][chTestDraftBadge]");
    fireEvent.click(button);
    expect(f.tests).toEqual(["bark:bark"]);
  });

  it("系统卡平台提示随 hostPlatform 变化（darwin/linux/未知）", () => {
    for (const [platform, label] of [
      ["darwin", "[sysPlatformMac]"],
      ["linux", "[sysPlatformLinux]"],
      [null, "[sysPlatformOther]"],
    ] as const) {
      const f = renderBuiltin({
        hostPlatform: platform,
        ch: { type: "system", id: "system", enabled: true, popup: true, sound: false },
        diag: hostDiagnostics,
      });
      expect(q(f.container, ".dn-set-note-inline").textContent).toBe(label);
    }
  });
});

describe("图标原子：channel icon / severity icon 全分支", () => {
  it("iconEl 对 browser/system/webhook/其他类型产出不同 SVG 结构与路径", () => {
    const cases: Array<[string, string[]]> = [
      ["browser", ["circle", "path", "M3 12h18"]],
      ["system", ["rect", "path", "M8 20h8M12 16v4"]],
      ["webhook", ["path", "path", "M13 2 4.5 13.5"]],
      ["bark", ["path", "path", "M18 8a6 6 0 0 0-12 0"]],
    ];
    for (const [type, [firstTag, secondTag, fragment]] of cases) {
      const c = renderNode(() => iconEl(type));
      expect(q(c, ".dn-ch-icon").className).toBe("dn-ch-icon");
      const svg = q(c, "svg");
      expect(svg.children.length).toBe(type === "webhook" ? 1 : 2);
      expect(svg.children[0]?.tagName.toLowerCase()).toBe(firstTag);
      if (type !== "webhook") expect(svg.children[1]?.tagName.toLowerCase()).toBe(secondTag);
      expect(svg.innerHTML).toContain(fragment);
    }
  });

  it("sevIcon 覆盖 failure/error/warning/success/未知分支，wrap 的 title/aria-hidden/extraCls 正确", () => {
    const cases: Array<[string, number, string]> = [
      ["failure", 2, "M12 8v5M12 16h.01"],
      ["error", 2, "M12 8v5M12 16h.01"],
      ["warning", 2, "M12 4l9 16H3"],
      ["success", 1, "M5 12l4 4L19 6"],
      ["info", 2, "M12 11v5M12 8h.01"],
      ["future", 2, "M12 11v5M12 8h.01"],
    ];
    for (const [sev, childCount, fragment] of cases) {
      const c = renderNode(() => sevIcon(sev));
      const icon = q(c, ".dn-ico");
      expect(icon.className).toBe("dn-ico");
      expect(icon.getAttribute("title")).toBe("severity: " + sev);
      expect(icon.getAttribute("aria-hidden")).toBeNull();
      const svg = q(c, "svg");
      expect(svg.children.length).toBe(childCount);
      expect(svg.innerHTML).toContain(fragment);
    }
    const extra = renderNode(() => sevIcon("warning", "dn-sev-warning"));
    expect(q(extra, ".dn-ico").className).toBe("dn-ico dn-sev-warning");
    const kind = renderNode(() => kindIcon("done", "kind-done"));
    expect(q(kind, ".dn-ico").className).toBe("dn-ico kind-done");
    expect(q(kind, ".dn-ico").getAttribute("aria-hidden")).toBe("true");
    expect(q(kind, ".dn-ico").getAttribute("title")).toBeNull();
  });
});

describe("声音行与行原子：soundRow/chRow/deliveryLines 分支", () => {
  it("soundRow 关闭态不渲染下拉/试听/提示，切换开关 unlock 并写 sound:true", () => {
    const patches: Array<[number, Record<string, unknown>]> = [];
    const audioCalls: string[] = [];
    const audio: AudioEngine = {
      ...fakeAudio,
      unlock: () => audioCalls.push("unlock"),
      playPreview: (tone) => audioCalls.push("preview:" + String(tone)),
    };
    const c = renderNode(() =>
      soundRow(
        0,
        { type: "browser", id: "browser", sound: false },
        "L",
        false,
        fakeT,
        (i, p) => patches.push([i, p]),
        audio,
      ),
    );
    expect(c.querySelector(".dn-set-select")).toBeNull();
    expect(c.querySelector(".dn-tonePreview")).toBeNull();
    expect(c.querySelector(".dn-ch-hint")).toBeNull();
    fireEvent.click(q(c, 'input[aria-label="[chSound] L"]'));
    expect(audioCalls).toEqual(["unlock"]);
    expect(patches).toEqual([[0, { sound: true }]]);
  });

  it("chRow 可选 hint 与 deliveryLines 无效输入/警告详情/同文案抑制", () => {
    const plain = renderNode(() => chRow("CAP", React.createElement("span", null, "CTRL")));
    expect(q(plain, ".dn-ch-cap").textContent).toBe("CAP");
    expect(q(plain, ".dn-ch-ctl").textContent).toBe("CTRL");
    expect(plain.querySelector(".dn-ch-hint")).toBeNull();
    const hinted = renderNode(() => chRow("C", "X", "HINT"));
    expect(q(hinted, ".dn-ch-hint").textContent).toBe("HINT");

    expect(renderNode(() => deliveryLines({}, fakeT)).innerHTML).toBe("");
    expect(renderNode(() => deliveryLines({ channels: "bad" }, fakeT)).innerHTML).toBe("");
    expect(renderNode(() => deliveryLines({ channels: [] }, fakeT)).innerHTML).toBe("");

    const c = renderNode(() =>
      deliveryLines(
        {
          channels: [
            {
              channelId: "c1",
              status: "ok",
              soundWarning: { code: "reasonSystemSoundFailed", detail: "RAW-SOUND" },
            },
            {
              channelId: "c2",
              status: "ok",
              soundWarning: {
                code: "reasonSystemSoundFailed",
                detail: "[soundWarnPlaybackFailed]",
              },
            },
            {
              channelId: "c3",
              status: "failed",
              reason: { code: "reasonSystemSoundFailed", params: { bin: "notify-send" } },
            },
            null,
            "not-a-delivery",
          ],
        },
        fakeT,
      ),
    );
    const deliveries = c.querySelectorAll(".dn-ch-delivery");
    expect(deliveries).toHaveLength(3);
    expect(q(deliveries[0]!, ".dn-ch-deliveryName").textContent).toBe("c1");
    expect(q(deliveries[0]!, ".dn-ch-deliveryReason").textContent).toBe(
      "[soundWarnPlaybackFailed]",
    );
    expect(deliveries[0]!.querySelectorAll(".dn-ch-reasonRaw")).toHaveLength(1);
    expect(q(deliveries[0]!, ".dn-ch-reasonRawText").textContent).toBe("RAW-SOUND");
    expect(q(deliveries[1]!, ".dn-ch-deliveryName").textContent).toBe("c2");
    expect(deliveries[1]!.querySelectorAll(".dn-ch-reasonRaw")).toHaveLength(0);
    expect(q(deliveries[2]!, ".dn-ch-deliveryStatus").textContent).toBe("[chStatusFailed]");
    expect(q(deliveries[2]!, ".dn-ch-deliveryReason").textContent).toContain("bin=notify-send");
  });
});

describe("历史片：空态、工具行回调、kind/时间/抑制/severity 全分支", () => {
  it("null/空数组都显示空态；clearArmed 切换危险文案；清空/测试/刷新回调参数正确", () => {
    for (const history of [null, [] as HistoryRecordView[]]) {
      const confirm: number[] = [];
      const tests: Array<string | undefined> = [];
      const loads: Array<{ value: boolean }> = [];
      const c = renderNode(() =>
        historyPane(
          history,
          true,
          () => confirm.push(1),
          (id) => tests.push(id),
          (alive) => loads.push(alive),
          () => "info",
          fakeT,
        ),
      );
      expect(c.querySelector(".dn-set-historyItem")).toBeNull();
      expect(q(c, ".dn-set-note").textContent).toBe("[historyEmpty]");
      const buttons = Array.from(c.querySelectorAll(".dn-set-historyTools button"));
      expect(buttons).toHaveLength(3);
      expect(buttons[0]?.textContent).toBe("[clearConfirm]");
      expect(buttons[0]?.className).toContain("dn-set-btnDanger");
      expect(buttons[1]?.textContent).toBe("[sendTest]");
      expect(buttons[2]?.textContent).toBe("[refresh]");
      fireEvent.click(buttons[0]!);
      fireEvent.click(buttons[1]!);
      fireEvent.click(buttons[2]!);
      expect(confirm).toEqual([1]);
      expect(tests).toEqual([undefined]);
      expect(loads).toEqual([{ value: true }]);
    }
  });

  it("多记录渲染：内置/未知 kind、<10 与 10 的补零、quiet 抑制、severity 类名与明细", () => {
    const records: HistoryRecordView[] = [
      { ts: new Date(2024, 0, 2, 3, 4, 5).getTime(), kind: "done", title: "T1", message: "M1" },
      {
        ts: new Date(2024, 0, 2, 10, 10, 10).getTime(),
        kind: "future-kind",
        title: "T2",
        message: "M2",
        suppressed: "quiet",
        channels: [{ channelId: "browser", status: "ok" }],
      },
      {
        ts: new Date(2024, 0, 2, 9, 8, 7).getTime(),
        kind: "error",
        title: "T3",
        message: "M3",
        suppressed: "other",
      },
    ];
    const severities: Record<string, string> = {
      done: "info",
      "future-kind": "failure",
      error: "error",
    };
    const c = renderNode(() =>
      historyPane(records, false, noop, noop, noop, (kind) => severities[kind] ?? "info", fakeT),
    );
    const items = c.querySelectorAll(".dn-set-historyItem");
    expect(items).toHaveLength(3);
    const first = items[0] as HTMLElement;
    expect(q(first, ".dn-set-historyKind").textContent).toBe(fakeT(KIND_KEYS.done!));
    expect(q(first, ".dn-set-historyTime").textContent).toBe("03:04:05");
    expect(q(first, ".dn-set-historyText").textContent).toBe("T1：M1");
    expect(first.querySelector(".dn-set-historySuppressed")).toBeNull();
    expect(q(first, ".dn-ico").className).toBe("dn-ico");
    expect(q(first, ".dn-ico").getAttribute("title")).toBe("severity: info");

    const second = items[1] as HTMLElement;
    expect(q(second, ".dn-set-historyKind").textContent).toBe("future-kind");
    expect(q(second, ".dn-set-historyTime").textContent).toBe("10:10:10");
    expect(q(second, ".dn-set-historySuppressed").textContent).toBe("[historySuppressed]");
    expect(q(second, ".dn-ico").className).toBe("dn-ico dn-sev-failure");
    expect(q(second, ".dn-set-historyChannels")).toBeTruthy();

    const third = items[2] as HTMLElement;
    expect(q(third, ".dn-set-historyTime").textContent).toBe("09:08:07");
    expect(third.querySelector(".dn-set-historySuppressed")).toBeNull();
    expect(q(third, ".dn-ico").className).toBe("dn-ico dn-sev-error");
  });
});
