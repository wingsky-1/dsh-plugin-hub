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
import { render } from "@testing-library/react";
import * as React from "react";

import type { ClientDiagnosticsView } from "../../src/client/capabilities.ts";
import type { AudioEngine } from "../../src/client/notify/audio.ts";
import { builtinCard } from "../../src/client/settings/channels/builtin-card.tsx";
import { historyPane } from "../../src/client/settings/panes/history.tsx";
import type { HistoryRecordView, SettingsChannelView } from "../../src/client/settings/types.ts";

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
