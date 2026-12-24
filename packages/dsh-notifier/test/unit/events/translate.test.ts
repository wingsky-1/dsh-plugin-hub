/**
 * dsh-notifier events 域 translate 块 —— 宿主说法 → 通知请求的翻译，以及本域唯一的文案表。
 *
 * 判据面：这是「用户最后看到什么字」的唯一来源。文案改错不会让任何编译失败，只会让通知里的
 * 任务名消失、工具名变成 `mcp__x__y`、耗时显示成「NaN 秒」。故正文按**逐字**断言，而不是
 * 断言「包含某个词」——包含式断言对多余的空行、错位的标点完全无感。
 *
 * 只有**无状态**的翻译在这里测：需要状态机的 `agent/status` 与 `agent/turn-stopping` 走
 * `listen.test.ts` 的装配面（那里才看得到「记账 → 判定」的完整时序）。`translateSessionEvent` 是例外：
 * 它唯一的副作用就是往状态机记账，故这里直接读状态机的那一次判定。
 */
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { SessionEvent } from "@deepseek-ai/dsh-session";
import type { ApprovalRequest } from "@deepseek-ai/dsh-user-approval";
import type { AskUserQuestionRequest } from "@deepseek-ai/dsh-user-questions";
import { afterEach, describe, expect, it } from "vitest";

import type { AgentErrorPayload, NotifyRequest } from "../../../src/server/events/deps.ts";
import { releaseEvents } from "../../../src/server/events/interface.ts";
import { agentStates } from "../../../src/server/events/impl/state/index.ts";
import {
  formatDurationForLocale,
  getNotifyKinds,
  NOTIFY_KINDS,
  formatDuration,
  prettyToolName,
} from "../../../src/server/events/impl/translate/catalog.ts";
import {
  translateAgentDisposed,
  translateAgentError,
  translateApproval,
  translateSessionEvent,
  translateUserQuestion,
} from "../../../src/server/events/impl/translate/index.ts";
import type { Translation } from "../../../src/server/events/impl/translate/type.ts";
import { makeLogger } from "../../helpers.ts";

/**
 * `translateSessionEvent` 会往状态机里记账（这正是它存在的理由），故每个用例后清一次:
 * 记账留在同文件的下一个用例里，会让「推送证据优先」那类判定的起点随机变化。
 */
afterEach(() => {
  releaseEvents();
});

/** 会话日志条目：本块只读 `type` 与 `data`。 */
function titleEvent(title: string): SessionEvent {
  return { type: "session/title", data: { title } } as unknown as SessionEvent;
}

function turnEndEvent(turn: number): SessionEvent {
  return {
    type: "turn/end",
    data: { turn, reason: { kind: "completed" } },
  } as unknown as SessionEvent;
}

/** 假 agent：只露出被读的三处（`id`、`session.header` 与 `session.snapshotEvents()`）。 */
function makeAgent(id: string, title?: string, header: Record<string, unknown> = {}): Agent {
  const events = title === undefined ? [] : [titleEvent(title)];
  return {
    id,
    session: { header, snapshotEvents: () => events },
  } as unknown as Agent;
}

/** 宿主载荷跨边界不受信，故用例按「宿主可能送出的最小形状」构造再收口一次。 */
function approval(
  over: { toolName?: string; reason?: string; agent?: Agent } = {},
): ApprovalRequest {
  return { toolName: "bash", ...over } as unknown as ApprovalRequest;
}

function question(over: {
  questions?: ReadonlyArray<{ id: string; question: string }>;
  agent?: Agent;
}): AskUserQuestionRequest {
  return { questions: [], ...over } as unknown as AskUserQuestionRequest;
}

function agentError(over: {
  agent: Agent;
  turn?: number;
  step?: number;
  error?: string;
}): AgentErrorPayload {
  return { turn: 1, step: 1, error: "出错了", ...over } as AgentErrorPayload;
}

/** 翻译结果非 ok 时取不到请求，用例要先证明 ok 再读——抽出来免得每处都写一遍收窄。 */
function requestOf(translation: Translation): NotifyRequest {
  if (!translation.ok) throw new Error("本用例期望翻译产出通知，实际没有");
  return translation.request;
}

describe("审批与提问：两条 waterfall 的旁路翻译", () => {
  it("审批带上任务名、原始工具 ID 与理由（用户要先看懂「在等什么」才谈得上确认）", () => {
    const request = requestOf(
      translateApproval(
        approval({ toolName: "bash", reason: "要跑测试", agent: makeAgent("a1", "修复登录") }),
      ),
    );
    expect(request.kind).toBe("ask");
    expect(request.title).toBe("DSH：等待审批");
    expect(request.body).toBe(
      "任务「修复登录」等待审批（工具「bash」）\n理由：要跑测试\n请到 DSH 界面确认或拒绝",
    );
  });

  it("没有 agent 与理由时不写空占位行（「任务「undefined」」比不写任务名更糟）", () => {
    const request = requestOf(
      translateApproval(approval({ toolName: "mcp__chrome-devtools__click" })),
    );
    expect(request.body).toBe(
      "工具「mcp__chrome-devtools__click」等待审批\n请到 DSH 界面确认或拒绝",
    );
  });

  it("提问取首个问题作摘要，并带上任务名", () => {
    const request = requestOf(
      translateUserQuestion(
        question({
          questions: [
            { id: "q1", question: "要哪个格式？" },
            { id: "q2", question: "第二个问题" },
          ],
          agent: makeAgent("a2", "写文档"),
        }),
      ),
    );
    expect(request.kind).toBe("question");
    expect(request.title).toBe("DSH：向你提问");
    expect(request.body).toBe("任务「写文档」需要你回答\n问题：要哪个格式？\n请到 DSH 界面回答");
  });

  it("questions 为空时不写「问题：」行：空摘要看起来像内容丢了", () => {
    const request = requestOf(translateUserQuestion(question({ questions: [] })));
    expect(request.body).toBe("有提问需要你回答\n请到 DSH 界面回答");
  });

  // 空串与「没有 question 字段」是两回事，但对用户是同一件事：两条都会渲染出一行没有内容的
  // 「问题：」。只测 `questions: []` 的话，把判据退化成「首个问题存在就行」也全绿。
  it("首个问题的文本是空串时同样不写「问题：」行（判的是摘要非空，不是「有没有首个问题」）", () => {
    const request = requestOf(
      translateUserQuestion(question({ questions: [{ id: "q1", question: "" }] })),
    );
    expect(request.body).toBe("有提问需要你回答\n请到 DSH 界面回答");
  });
});

describe("会话内事件：只记账，不产出", () => {
  it("turn/end 不产出通知（宿主每追加一条日志就发一条通知是灾难），但把证据交给状态机接着用", () => {
    const agent = makeAgent("s1");
    expect(translateSessionEvent("s1", turnEndEvent(4)).ok).toBe(false);

    // 「记账」的唯一可观测出口：idle 判定读的就是这条推送来的证据，没记住就永远判不出完成。
    agentStates.install({ logger: makeLogger() });
    agentStates.observeStatus({ agent, status: "running" });
    expect(agentStates.observeStatus({ agent, status: "idle" })).toMatchObject({
      ok: true,
      kind: "done",
    });
  });

  it("认不出的宿主事件类型也不产出、不抛错（事件链是活的，抛错等于让插件崩在运行中）", () => {
    const unknown = { type: "assistant/message", data: {} } as unknown as SessionEvent;
    expect(translateSessionEvent("s1", unknown).ok).toBe(false);
  });

  // 未装配状态机不能结算 idle 完成：显式装配守卫避免事件路过后悄悄产出错误分类。
  // 守卫在 `settleIdle` 入口（state/index.ts:118），先于归属判定与标题读取；故 header 的三种
  // 形态都必须命中**同一条**消息。只测 parentSession 一种时，把守卫挪到 `isSubagentOf` 之后
  // （子代理走另一条分支）也照样全绿。
  it.each([
    ["parentSession 指向已消失的父会话", { parentSession: "p-gone" }],
    ["origin 为 subagent 且没有 parentSession", { origin: "subagent" }],
    ["header 是空对象", {}],
  ] as const)("未装配时 idle 完成结算当场抛错（header：%s）", (_label, header) => {
    const agent = {
      id: "u-uninstalled",
      session: { header, snapshotEvents: () => [] },
    } as unknown as Agent;

    agentStates.observeStatus({ agent, status: "running" });
    agentStates.rememberTurnEnd(agent.id, { turn: 1, kind: "completed" });
    // idle 结算必须经过状态机的显式装配守卫，而不是依赖某个宿主服务碰巧抛错。
    expect(() => agentStates.observeStatus({ agent, status: "idle" })).toThrow(
      /^dsh-notifier: events 域状态机尚未装配$/u,
    );
  });
});

// rc.5 起子代理判定改读 header 的持久化谱系（origin / delegationDepth），运行时归属探针不再参与。
// 这几形态是用户看得见的 kind 分流的全部判据面：谱系在→子代理完成；谱系不在（含只剩历史 fork
// 残留的 parentSession、空 header）→主任务完成。
describe("子代理归属：header 谱系的三种形态", () => {
  it.each([
    ["origin=subagent", { origin: "subagent" }, "subagent-done"],
    ["delegationDepth=1", { delegationDepth: 1 }, "subagent-done"],
    ["delegationDepth=0（顶层会话）", { delegationDepth: 0 }, "done"],
    ["只有 parentSession（历史 fork 残留）", { parentSession: "p-live" }, "done"],
    ["header 是空对象", {}, "done"],
  ] as const)("running → rememberTurnEnd → idle：%s 判 %s", (_label, header, kind) => {
    const agent = makeAgent("sub-kind", "子任务", header);
    agentStates.install({ logger: makeLogger() });
    agentStates.observeStatus({ agent, status: "running" });
    agentStates.rememberTurnEnd(agent.id, { turn: 1, kind: "completed" });
    expect(agentStates.observeStatus({ agent, status: "idle" })).toMatchObject({ ok: true, kind });
  });
});

describe("agent 生命周期与错误", () => {
  it("agent 被销毁只清账不产出（完成与否已由 idle 判过，再来一条等于重复通知）", () => {
    const translation = translateAgentDisposed({ agent: makeAgent("a3", "任务") });
    expect(translation.ok).toBe(false);
  });

  it("错误通知带任务名、轮次、步数与错误文本", () => {
    const request = requestOf(
      translateAgentError(
        agentError({ agent: makeAgent("a4", "部署"), turn: 2, step: 3, error: "连接超时" }),
      ),
    );
    expect(request.kind).toBe("error");
    expect(request.title).toBe("DSH：任务出错");
    expect(request.body).toBe("任务「部署」执行出错\n第 2 轮第 3 步：连接超时");
  });

  it("没有轮次时退化成纯错误文本，而不是写一行「第 0 轮」", () => {
    const request = requestOf(
      translateAgentError(
        agentError({ agent: makeAgent("a5"), turn: 0, step: 0, error: "连接超时" }),
      ),
    );
    expect(request.body).toBe("任务执行出错\n错误：连接超时");
  });

  it("本域不填 severity：缺省强度由裁决层按 kind 查表补，这里写一份就是同一条映射的第二处事实源", () => {
    const request = requestOf(
      translateAgentError(agentError({ agent: makeAgent("a6"), error: "炸了" })),
    );
    expect("severity" in request).toBe(false);
  });

  it("畸形错误载荷缺 agent 仍产出错误通知，只是不带 sessionId（不因上下文缺失丢掉失败）", () => {
    const request = requestOf(
      translateAgentError({ turn: 1, step: 2, error: "连接超时" } as unknown as AgentErrorPayload),
    );
    expect(request.kind).toBe("error");
    expect(request.body).toBe("任务执行出错\n第 1 轮第 2 步：连接超时");
    expect("sessionId" in request).toBe(false);
  });
});

describe("文案表：本域翻得出来的种类恰好六个", () => {
  it("表里没有 test（它不对应任何宿主事件，文案归 api 域的测试端点唯一产出）", () => {
    expect(Object.keys(NOTIFY_KINDS).sort()).toEqual([
      "ask",
      "done",
      "error",
      "question",
      "subagent-done",
      "turn-end",
    ]);
  });

  it.each(["zh", "en"] as const)("%s 字典包含同构的六个内置种类", (locale) => {
    expect(Object.keys(getNotifyKinds(locale)).sort()).toEqual([
      "ask",
      "done",
      "error",
      "question",
      "subagent-done",
      "turn-end",
    ]);
  });
});

describe("formatDuration：耗时的人类可读形式", () => {
  it.each<[number, string]>([
    [0, "0 秒"],
    [45_000, "45 秒"],
    [135_000, "2 分 15 秒"],
    [3_600_000, "1 小时"],
    [3_661_000, "1 小时 1 分 1 秒"],
  ])("%i 毫秒 → %s", (ms, text) => {
    expect(formatDuration(ms)).toBe(text);
  });

  it("负耗时按 0 处理（时钟回拨不能渲染出「-1 秒」这种通知）", () => {
    expect(formatDuration(-1000)).toBe("0 秒");
  });
});

describe("完整双语产品文案", () => {
  it("英文六类通知的标题、正文与时长", () => {
    const texts = getNotifyKinds("en");
    expect(texts.ask.title).toBe("DSH: Approval needed");
    expect(
      texts.ask.body({
        taskTitle: "Fix login",
        tool: "mcp__browser__click",
        reason: "Need a test",
      }),
    ).toBe(
      'Approval needed for task "Fix login" (tool "mcp__browser__click")\nReason: Need a test\nConfirm or deny in the DSH window',
    );
    expect(texts.question.title).toBe("DSH: Question for you");
    expect(texts.question.body({ taskTitle: "Write docs", question: "Which format?" })).toBe(
      'Task "Write docs" is waiting for your answer\nQuestion: Which format?\nAnswer in the DSH window',
    );
    expect(texts.done.title).toBe("DSH: Task completed");
    expect(texts.done.body({ taskTitle: "Build", durationMs: 135_000 })).toBe(
      'Task "Build" completed\nDuration: 2m 15s',
    );
    expect(texts["subagent-done"].title).toBe("DSH: Subagent task completed");
    expect(texts["subagent-done"].body({ taskTitle: "Review", durationMs: 45_000 })).toBe(
      'Subagent task "Review" completed\nDuration: 45s',
    );
    expect(texts.error.title).toBe("DSH: Task failed");
    expect(texts.error.body({ taskTitle: "Deploy", turn: 1, step: 2, message: "timeout" })).toBe(
      'Task "Deploy" failed\nTurn 1, step 2: timeout',
    );
    expect(texts["turn-end"].title).toBe("DSH: Turn completed");
  });

  it("中文六类通知保留原产品文案，工具 ID 原样进入正文", () => {
    const texts = getNotifyKinds("zh");
    expect(texts.ask.title).toBe("DSH：等待审批");
    expect(texts.ask.body({ tool: "bash", reason: "要跑测试" })).toBe(
      "工具「bash」等待审批\n理由：要跑测试\n请到 DSH 界面确认或拒绝",
    );
    expect(texts.question.title).toBe("DSH：向你提问");
    expect(texts.question.body({ taskTitle: "写文档", question: "要哪个格式？" })).toBe(
      "任务「写文档」需要你回答\n问题：要哪个格式？\n请到 DSH 界面回答",
    );
    expect(texts.done.title).toBe("DSH：任务完成");
    expect(texts.done.body({ taskTitle: "构建", durationMs: 135_000 })).toBe(
      "任务「构建」已完成\n耗时：2 分 15 秒",
    );
    expect(texts["subagent-done"].title).toBe("DSH：子任务完成");
    expect(texts["subagent-done"].body({ taskTitle: "复核", durationMs: 45_000 })).toBe(
      "子任务「复核」已完成\n耗时：45 秒",
    );
    expect(texts.error.title).toBe("DSH：任务出错");
    expect(texts.error.body({ taskTitle: "部署", turn: 1, step: 2, message: "超时" })).toBe(
      "任务「部署」执行出错\n第 1 轮第 2 步：超时",
    );
    expect(texts["turn-end"].title).toBe("DSH：轮次完成");
  });

  it.each([
    [
      "ask 无 task/no reason/缺 tool",
      "ask",
      {},
      'Approval needed for tool "?"\nConfirm or deny in the DSH window',
    ],
    [
      "question 无 task/无 question",
      "question",
      {},
      "There is a question waiting for your answer\nAnswer in the DSH window",
    ],
    ["done 无 task/缺 duration", "done", {}, "Background task completed\nDuration: 0s"],
    [
      "subagent-done 无 task/缺 duration",
      "subagent-done",
      {},
      "Subagent task completed\nDuration: 0s",
    ],
    ["error 无 task/无 turn/有 message", "error", { message: "boom" }, "Task failed\nError: boom"],
    ["error 无 task/无 turn/无 message", "error", {}, "Task failed"],
    ["error 无 task/有 turn 无 step/message", "error", { turn: 2 }, "Task failed\nTurn 2: "],
  ] as const)("英文缺字段：%s", (_label, kind, detail, expected) => {
    expect(getNotifyKinds("en")[kind].body(detail)).toBe(expected);
  });

  it.each([
    [{ taskTitle: "Fix", turn: 3 }, 'Turn 3 of task "Fix" completed'],
    [{ taskTitle: "Fix" }, 'A turn of task "Fix" completed'],
    [{ turn: 3 }, "Turn 3 completed"],
    [{}, "Turn completed"],
  ] as const)("英文 turn-end 的四种完整回退：%o", (detail, expected) => {
    expect(getNotifyKinds("en")["turn-end"].body(detail)).toBe(expected);
  });

  it.each([
    [{ taskTitle: "修复", turn: 3 }, "任务「修复」第 3 轮工作已完成"],
    [{ taskTitle: "修复" }, "任务「修复」工作已完成"],
    [{ turn: 3 }, "第 3 轮工作已完成"],
    [{}, "工作已完成"],
  ] as const)("中文 turn-end 的四种完整组合：%o", (detail, expected) => {
    expect(getNotifyKinds("zh")["turn-end"].body(detail)).toBe(expected);
  });
});

describe("formatDurationForLocale：单位来自 locale 字典", () => {
  it.each<[number, "zh" | "en", string]>([
    [0, "zh", "0 秒"],
    [45_000, "zh", "45 秒"],
    [135_000, "zh", "2 分 15 秒"],
    [3_661_000, "zh", "1 小时 1 分 1 秒"],
    [0, "en", "0s"],
    [45_000, "en", "45s"],
    [135_000, "en", "2m 15s"],
    [3_661_000, "en", "1h 1m 1s"],
  ])("%i 毫秒，%s → %s", (ms, locale, text) => {
    expect(formatDurationForLocale(ms, locale)).toBe(text);
  });

  it("负耗时在两种语言都按零处理", () => {
    expect(formatDurationForLocale(-1000, "zh")).toBe("0 秒");
    expect(formatDurationForLocale(-1000, "en")).toBe("0s");
  });
});

describe("prettyToolName：工具 ID 原样展示", () => {
  it.each<[string | undefined, string]>([
    ["bash", "bash"],
    ["subagent_fork", "subagent_fork"],
    [undefined, "?"],
    ["my_custom_tool", "my_custom_tool"],
    ["mcp__chrome-devtools__click", "mcp__chrome-devtools__click"],
    ["mcp__a__b__c", "mcp__a__b__c"],
    ["mcp__only-two", "mcp__only-two"],
  ])("%s → %s", (name, text) => {
    expect(prettyToolName(name)).toBe(text);
  });
});

describe("sessionId template context", () => {
  it("carries the originating session through approval, question and error translation", () => {
    const agent = makeAgent("session-link", "Task");
    expect(requestOf(translateApproval(approval({ agent }))).sessionId).toBe(agent.id);
    expect(requestOf(translateUserQuestion(question({ agent }))).sessionId).toBe(agent.id);
    expect(requestOf(translateAgentError(agentError({ agent }))).sessionId).toBe(agent.id);
    expect(requestOf(translateApproval(approval()))).not.toHaveProperty("sessionId");
  });
});
