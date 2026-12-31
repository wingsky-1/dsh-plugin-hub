// @vitest-environment happy-dom
/**
 * dsh-mcp-manager — client-dom：float/quick-add.ts 的直接判据（表单读写 + 保存三种落点 + 页面构建）。
 *
 * 环境声明必须落在文件里（变异面按拓扑派生的是单 project node 环境配置）。
 *
 * 守的事实（每条一句话，括号内是「改坏它必须红」的那句话）：
 * - parseKV：KEY=VALUE 与 KEY: VALUE 两种分隔、空行跳过、空值落空串、非法行跳过。
 * - readStdioFormFields / readHttpFormFields：command 与 url 恒写入，args/env/headers/cwd
 *   为空不落键（缺省形态与历史一致）。
 * - fillKvField / fillForm：投影省略 env/headers 时**清零**（防旧值被 readForm 原样读回落盘）。
 * - isMigratedEdit / performSaveRequest：改名或改归属才走 POST+DELETE；原条目有凭据时
 *   **无条件中止**（M7 大声失败，不得半迁移）。
 * - saveForm：投影 URL 含占位符且无既有可保时中止并提示重填；成功后 resetForm + refresh；
 *   失败一律 alert。
 * - buildQuickAdd：10 个表单控件都建出来、scope 缺省按 projectRoot、transport change 切换
 *   显隐、JSON 导入成功/跳过/失败三态各自的结果文案。
 *
 * 假件说明（testing SKILL §3 例外清单）：
 * - fetch：globalThis 上的**手写**替身，只回放脚本给的响应并记录 (url, method, body)，
 *   不实现任何服务端语义；不用 vi.mock/vi.fn/vi.spyOn。
 * - actions：手写记录对象（满足 UiActions 全部成员），只记调用名。
 * - window.alert：手写记录函数，afterEach 还原。
 * - 表单控件一律经 buildQuickAdd 真实构建（不手搓假控件）——夹具不得替被测代码做决定。
 * - 无时钟依赖、不落盘、无真实 sleep。
 */
import {
  beginEdit,
  isEditing,
  buildQuickAdd,
  jsonWriteInit,
  performSaveRequest,
  saveSnapshot,
  resetForm,
  saveForm,
} from "../../src/client/float/quick-add.ts";
import type { McpState, UiActions } from "../../src/client/core/state.ts";
import {
  createState,
  builtState,
  entry,
  FAKE_ZH,
  FetchFake,
  makeActions,
  settle,
} from "./client-shape-quick-add.js";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { bindLocale } from "../../../../shared/client/i18n.js";
let fetchFake: FetchFake;
let alerts: string[];
const realAlert = window.alert;

beforeEach(() => {
  document.body.textContent = "";
  alerts = [];
  fetchFake = new FetchFake();
  bindLocale(
    {
      bind:
        () =>
        (key: string, params?: Record<string, unknown>): string => {
          const template = FAKE_ZH[key];
          if (template === undefined) return key;
          let out = template;
          for (const [name, value] of Object.entries(params ?? {})) {
            out = out.split(`{${name}}`).join(String(value));
          }
          return out;
        },
    },
    "mcpManager",
  );
  window.alert = (msg?: string): void => {
    alerts.push(String(msg));
  };
});

afterEach(() => {
  fetchFake.restore();
  window.alert = realAlert;
  document.body.textContent = "";
  bindLocale({ bind: () => (key: string) => key }, "mcpManager");
});

describe("quick-add：保存三种落点", () => {
  it("jsonWriteInit：POST + content-type + JSON body", () => {
    expect(jsonWriteInit({ a: 1 })).toEqual({
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"a":1}',
    });
  });

  it("新建：单发 POST 到 servers 端点", async () => {
    const s = builtState();
    const ok = await performSaveRequest(
      saveSnapshot(s, { name: "a", transport: "stdio" }, { name: "a" }),
    );
    expect(ok).toBe(true);
    expect(fetchFake.calls).toEqual([
      { url: "/api/dsh-mcp/servers", method: "POST", body: '{"name":"a"}' },
    ]);
  });

  it("编辑（同名同 scope）：PATCH 按 (scope,name) 定位", async () => {
    const s = builtState({ editing: entry({ name: "a", scope: "global" }) });
    s.formScope!.value = "global";
    const ok = await performSaveRequest(
      saveSnapshot(s, { name: "a", transport: "stdio" }, { name: "a", scope: "global" }),
    );
    expect(ok).toBe(true);
    expect(fetchFake.calls).toEqual([
      {
        url: "/api/dsh-mcp/servers?name=a&scope=global",
        method: "PATCH",
        body: '{"name":"a","scope":"global"}',
      },
    ]);
  });

  it("编辑：名称与 scope 都被 URL 编码", async () => {
    const s = builtState({ editing: entry({ name: "a b", scope: "global" }) });
    s.formScope!.value = "global";
    await performSaveRequest(
      saveSnapshot(s, { name: "a b", transport: "stdio" }, { name: "a b", scope: "global" }),
    );
    expect(fetchFake.calls[0]!.url).toBe("/api/dsh-mcp/servers?name=a%20b&scope=global");
  });

  it("迁移（改名）：先 POST 新条目再 DELETE 旧条目，顺序不可颠倒", async () => {
    const s = builtState({ editing: entry({ name: "a", scope: "global" }) });
    const ok = await performSaveRequest(
      saveSnapshot(s, { name: "b", transport: "stdio" }, { name: "b", scope: "global" }),
    );
    expect(ok).toBe(true);
    expect(fetchFake.calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "POST /api/dsh-mcp/servers",
      "DELETE /api/dsh-mcp/servers?name=a&scope=global",
    ]);
  });

  it("迁移且原条目有凭据：**无条件中止**，零请求且大声失败（M7）", async () => {
    const s = builtState({
      editing: entry({ name: "a", scope: "global", hasSecrets: true }),
    });
    const ok = await performSaveRequest(
      saveSnapshot(s, { name: "b", transport: "stdio" }, { name: "b", scope: "global" }),
    );
    expect(ok).toBe(false);
    expect(fetchFake.calls).toHaveLength(0);
    expect(alerts).toHaveLength(1);
    // 文案须指引手动路径，不得承诺「重填后保存」——该后续路径在无条件拦截下不存在。
    expect(alerts[0]).toContain("新建同名条目");
  });

  it("迁移且原条目无凭据：放行", async () => {
    const s = builtState({
      editing: entry({ name: "a", scope: "global", hasSecrets: false }),
    });
    const ok = await performSaveRequest(
      saveSnapshot(s, { name: "b", transport: "stdio" }, { name: "b", scope: "global" }),
    );
    expect(ok).toBe(true);
    expect(fetchFake.calls).toHaveLength(2);
  });

  it("迁移时 DELETE 用**原归属**而非新归属（旧条目就位在原 scope 上）", async () => {
    const s = builtState({
      editing: entry({ name: "a", scope: "project" }),
      currentCwd: "/A",
      projectRoot: "/A",
      sessionResolved: true,
    });
    await performSaveRequest(
      saveSnapshot(s, { name: "a", transport: "stdio" }, { name: "a", scope: "global" }),
    );
    expect(fetchFake.calls[1]!.url).toBe("/api/dsh-mcp/servers?name=a&scope=project&cwd=%2FA");
  });
});

describe("quick-add：saveForm 全链路", () => {
  it("新建成功：发请求 → resetForm → refresh", async () => {
    const s = builtState();
    s.formName!.value = "a";
    s.formCommand!.value = "npx";
    const { actions, calls } = makeActions();
    await saveForm(s, actions);
    expect(fetchFake.calls).toHaveLength(1);
    expect(calls).toEqual(["refresh"]);
    // resetForm 已把编辑态与表单清空
    expect(s.editingSource?.name).toBeUndefined();
    expect(s.formName!.value).toBe("");
    expect(s.formCommand!.value).toBe("");
  });

  it("请求失败：alert 且不 refresh（半迁移脏数据不得留在盘上）", async () => {
    fetchFake.failOnce();
    const s = builtState();
    s.formName!.value = "a";
    s.formCommand!.value = "npx";
    const { actions, calls } = makeActions();
    await saveForm(s, actions);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain("boom");
    expect(calls).toEqual([]);
  });

  it("投影 URL 含占位符且无既有可保：中止、零请求、提示重填", async () => {
    const s = builtState();
    s.formName!.value = "a";
    s.formTransport!.value = "streamable-http";
    s.formUrl!.value = "https://x/[REDACTED]";
    const { actions, calls } = makeActions();
    await saveForm(s, actions);
    expect(fetchFake.calls).toHaveLength(0);
    expect(calls).toEqual([]);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain("重填");
  });

  it("投影 URL 含占位符但走 PATCH（既有可沿用）：省略 url 字段后放行", async () => {
    const s = builtState({
      editing: entry({ name: "a", scope: "global" }),
    });
    s.formScope!.value = "global";
    s.formName!.value = "a";
    s.formTransport!.value = "streamable-http";
    s.formUrl!.value = "https://x/[REDACTED]";
    const { actions } = makeActions();
    await saveForm(s, actions);
    expect(fetchFake.calls).toHaveLength(1);
    const body = JSON.parse(String(fetchFake.calls[0]!.body)) as Record<string, unknown>;
    expect(Object.hasOwn(body, "url")).toBe(false);
  });

  it("env/headers 里的占位符整表清空即删键，逐键命中即剔除该键", async () => {
    const s = builtState();
    s.formName!.value = "a";
    s.formCommand!.value = "npx";
    s.formEnv!.value = "REAL=1\nSECRET=[REDACTED]";
    const { actions } = makeActions();
    await saveForm(s, actions);
    const body = JSON.parse(String(fetchFake.calls[0]!.body)) as Record<string, unknown>;
    expect(body.env).toEqual({ REAL: "1" });
  });

  it("env 全是占位符 → 整个 env 键被删（不是留一张空表）", async () => {
    const s = builtState();
    s.formName!.value = "a";
    s.formCommand!.value = "npx";
    s.formEnv!.value = "SECRET=[REDACTED]";
    const { actions } = makeActions();
    await saveForm(s, actions);
    const body = JSON.parse(String(fetchFake.calls[0]!.body)) as Record<string, unknown>;
    expect(Object.hasOwn(body, "env")).toBe(false);
  });

  it("项目新建 payload 带 cwd 固定项目", async () => {
    const s = builtState({ currentCwd: "/w", sessionResolved: true, projectRoot: "/w" });
    s.formName!.value = "a";
    s.formCommand!.value = "npx";
    const { actions } = makeActions();
    await saveForm(s, actions);
    const body = JSON.parse(String(fetchFake.calls[0]!.body)) as Record<string, unknown>;
    expect(body.cwd).toBe("/w");
  });

  it("scope 由表单决定并进 payload", async () => {
    const s = builtState({ currentCwd: "/w", sessionResolved: true, projectRoot: "/w" });
    s.formName!.value = "a";
    s.formCommand!.value = "npx";
    s.formScope!.value = "project";
    const { actions } = makeActions();
    await saveForm(s, actions);
    const body = JSON.parse(String(fetchFake.calls[0]!.body)) as Record<string, unknown>;
    expect(body.scope).toBe("project");
  });
});

describe("quick-add：resetForm 与 beginEdit", () => {
  it("resetForm：清编辑态 + 清空全部字段 + transport 回落 stdio + enabled 回勾", () => {
    const s = builtState({ editing: entry({ name: "a" }), projectRoot: "/p" });
    s.formName!.value = "a";
    s.formCommand!.value = "npx";
    s.formArgs!.value = "-y";
    s.formEnv!.value = "A=1";
    s.formCwd!.value = "/w";
    s.formUrl!.value = "https://x/mcp";
    s.formHeaders!.value = "A: 1";
    s.formTransport!.value = "streamable-http";
    s.formEnabled!.checked = false;

    resetForm(s);

    expect(isEditing(s)).toBe(false);
    expect(s.editingSource).toBeUndefined();
    expect(s.formName!.value).toBe("");
    expect(s.formCommand!.value).toBe("");
    expect(s.formArgs!.value).toBe("");
    expect(s.formEnv!.value).toBe("");
    expect(s.formCwd!.value).toBe("");
    expect(s.formUrl!.value).toBe("");
    expect(s.formHeaders!.value).toBe("");
    expect(s.formTransport!.value).toBe("stdio");
    expect(s.formEnabled!.checked).toBe(true);
    // 有 projectRoot 时 scope 回落 project
    expect(s.formScope!.value).toBe("project");
  });

  it("resetForm：派发 transport change（驱动字段显隐回到 stdio 侧）", () => {
    const s = builtState();
    let hits = 0;
    s.formTransport!.addEventListener("change", () => {
      hits += 1;
    });
    resetForm(s);
    expect(hits).toBe(1);
  });

  it("resetForm：把标题改回「添加服务器」并禁用取消按钮", () => {
    const s = builtState();
    buildQuickAdd(s, makeActions().actions);
    const title = document.getElementById("dm-form-title");
    const cancel = document.querySelector<HTMLButtonElement>("[data-dm-cancel]");
    if (title !== null) title.textContent = "编辑服务器：x";
    if (cancel !== null) cancel.disabled = false;
    resetForm(s);
    // 断言译后文案（不是 key 形态）：顺带钉住 {name} 之外的重置文案不带插值残留。
    expect(title?.textContent).toBe("添加服务器");
    expect(cancel?.disabled).toBe(true);
  });

  it("resetForm：表单未构建时只清编辑态，不抛", () => {
    const s = createState();
    s.editingSource = { name: "a", scope: "global", sessionGeneration: 0, hasSecrets: false };
    expect(() => {
      resetForm(s);
    }).not.toThrow();
    expect(s.editingSource?.name).toBeUndefined();
  });

  it("beginEdit：设编辑态、切 quick tab、回填字段、改 scope、启用取消按钮", () => {
    const s = builtState({ currentCwd: "/w", sessionResolved: true, projectRoot: "/w" });
    const { actions, calls } = makeActions();
    beginEdit(s, actions, entry({ name: "ctx7", scope: "project", command: "npx" }));
    expect(isEditing(s)).toBe(true);
    expect(s.editingSource?.name).toBe("ctx7");
    expect(Object.isFrozen(s.editingSource)).toBe(true);
    expect(s.editingSource).toEqual({
      name: "ctx7",
      scope: "project",
      cwd: "/w",
      sessionGeneration: 0,
      hasSecrets: false,
    });
    expect(calls).toContain("switchTab:quick");
    expect(s.formName!.value).toBe("ctx7");
    expect(s.formCommand!.value).toBe("npx");
    expect(s.formScope!.value).toBe("project");
    expect(document.querySelector<HTMLButtonElement>("[data-dm-cancel]")?.disabled).toBe(false);
  });

  it("beginEdit：标题改成「编辑服务器：<name>」", () => {
    const s = builtState();
    buildQuickAdd(s, makeActions().actions);
    beginEdit(s, makeActions().actions, entry({ name: "ctx7" }));
    // 译后文案且 {name} 已插值——只断 key 形态的话，插值写错也看不出来。
    expect(document.getElementById("dm-form-title")?.textContent).toBe("编辑服务器：ctx7");
  });

  it("beginEdit：scope 非 project/global 时不动表单 scope（不写入非法值）", () => {
    const s = builtState({ projectRoot: "/p" });
    s.formScope!.value = "project";
    beginEdit(s, makeActions().actions, entry({ name: "a", scope: "weird" }));
    expect(s.formScope!.value).toBe("project");
  });

  it("beginEdit 之后 saveForm 走 PATCH 而非 POST（编辑态没被 resetForm 冲掉）", async () => {
    const s = builtState();
    const { actions, calls } = makeActions();
    beginEdit(s, actions, entry({ name: "ctx7", scope: "global" }));
    await saveForm(s, actions);
    expect(fetchFake.calls[0]!.method).toBe("PATCH");
    // 同一个 actions 记录器：beginEdit 的 switchTab 也在里面
    expect(calls).toEqual(["switchTab:quick", "refresh"]);
  });
});

describe("quick-add：buildQuickAdd 页面构建", () => {
  it("10 个表单控件全部建出来（少一个就会静默读到 undefined）", () => {
    const s = builtState();
    for (const key of [
      "formName",
      "formScope",
      "formTransport",
      "formCommand",
      "formArgs",
      "formEnv",
      "formCwd",
      "formUrl",
      "formHeaders",
      "formEnabled",
    ] as const) {
      expect(s[key], key + " 未构建").toBeDefined();
    }
  });

  it("scope 缺省：有 projectRoot 取 project、无根取 global", () => {
    expect(builtState({ projectRoot: "/p" }).formScope!.value).toBe("project");
    expect(builtState().formScope!.value).toBe("global");
  });

  it("编辑态下构建：name 与 scope 预填（buildQuickAdd 按 state.editingSource 预填）", () => {
    const s = builtState({ editing: entry({ name: "ctx7", scope: "project" }) });
    expect(s.formName!.value).toBe("ctx7");
    expect(s.formScope!.value).toBe("project");
  });

  it("enabled 默认勾上（新建即启用）", () => {
    expect(builtState().formEnabled!.checked).toBe(true);
  });

  it("transport 切到 http：stdio 侧字段隐藏、http 侧显示", () => {
    const s = builtState();
    s.formTransport!.value = "streamable-http";
    s.formTransport!.dispatchEvent(new Event("change"));
    const stdioField = s.formCommand!.closest(".dm-field") as HTMLElement;
    const httpField = s.formUrl!.closest(".dm-field") as HTMLElement;
    expect(stdioField.style.display).toBe("none");
    expect(httpField.style.display).toBe("flex");
  });

  it("transport 切回 stdio：显隐反向", () => {
    const s = builtState();
    s.formTransport!.value = "stdio";
    s.formTransport!.dispatchEvent(new Event("change"));
    expect((s.formCommand!.closest(".dm-field") as HTMLElement).style.display).toBe("flex");
    expect((s.formUrl!.closest(".dm-field") as HTMLElement).style.display).toBe("none");
  });

  it("点「保存」按钮真的走 saveForm（按钮 onclick 接线不是装饰）", async () => {
    // 钉的是**按钮接线**本身：此前只直接调 saveForm，页面里 save 按钮的 onclick 箭头函数
    // 从未被执行，pnpm cov 里那两条未覆盖语句就是它俩。改接线（onclick 指错函数 / 摘掉
    // onclick）本条必须红。
    const state = builtState();
    state.formName!.value = "a";
    state.formCommand!.value = "npx";
    const saveBtn = [
      ...document.querySelectorAll<HTMLButtonElement>(".dm-form-actions button"),
    ].find((b) => !b.hasAttribute("data-dm-cancel"))!;
    saveBtn.dispatchEvent(new Event("click"));
    await settle();
    expect(fetchFake.calls).toHaveLength(1);
    expect(fetchFake.calls[0]!.url).toBe("/api/dsh-mcp/servers");
  });

  it("点「取消编辑」按钮真的走 resetForm（表单被清空）", () => {
    const state = builtState();
    state.formName!.value = "a";
    state.formCommand!.value = "npx";
    const cancelBtn = document.querySelector<HTMLButtonElement>("[data-dm-cancel]")!;
    expect(cancelBtn.disabled).toBe(true);
    // 取消按钮初始 disabled=true（不在编辑态不提供退出），但它的 onclick 仍须是 resetForm。
    cancelBtn.dispatchEvent(new Event("click"));
    expect(state.formName!.value).toBe("");
    expect(state.formCommand!.value).toBe("");
  });

  it("页面含粘贴导入区与结果容器", () => {
    const s = builtState();
    const page = buildQuickAdd(s, makeActions().actions);
    expect(page.querySelector(".dm-result")).not.toBeNull();
    expect(page.querySelector(".dm-paste-box textarea")).not.toBeNull();
  });
});

describe("quick-add：粘贴 JSON 导入", () => {
  /** 建页面并返回结果节点与导入按钮。 */
  function importSetup(
    payload: unknown,
    raw: Partial<McpState> = {},
  ): {
    state: McpState;
    result: HTMLElement;
    button: HTMLButtonElement;
    textarea: HTMLTextAreaElement;
    calls: string[];
    actions: UiActions;
  } {
    const { actions, calls } = makeActions();
    const state = createState();
    Object.assign(state, raw);
    const page = buildQuickAdd(state, actions);
    document.body.appendChild(page);
    const result = page.querySelector<HTMLElement>(".dm-result")!;
    const button = page.querySelector<HTMLButtonElement>(".dm-actions button")!;
    const textarea = page.querySelector<HTMLTextAreaElement>(".dm-paste-box textarea")!;
    textarea.value = '{"a":{"command":"npx"}}';
    fetchFake.payload = payload;
    return { state, result, button, textarea, calls, actions };
  }

  it("导入成功：写「已导入」文案，带 scope 与 cwd 进请求体", async () => {
    const { result, button, state } = importSetup(
      { imported: ["a", "b"], skipped: [] },
      { currentCwd: "/w" },
    );
    state.formScope!.value = "project";
    button.dispatchEvent(new Event("click"));
    await settle();
    const body = JSON.parse(String(fetchFake.calls[0]!.body)) as Record<string, unknown>;
    expect(body.scope).toBe("project");
    expect(body.cwd).toBe("/w");
    // 原始 JSON 文本**原样**透传给宿主（客户端不解析、不改写它）
    expect(String(body.json)).toBe('{"a":{"command":"npx"}}');
    expect(result.textContent).toBe("已导入：a, b");
  });

  it("导入成功但列表为空：落「（无）」而不是空文案", async () => {
    const { result, button } = importSetup({ imported: [], skipped: [] });
    button.dispatchEvent(new Event("click"));
    await settle();
    expect(result.textContent).toBe("已导入：（无）");
  });

  it("有跳过项：额外挂一段跳过清单（不与已导入文案混成一段）", async () => {
    const { result, button } = importSetup({ imported: ["a"], skipped: ["b"] });
    button.dispatchEvent(new Event("click"));
    await settle();
    expect(result.querySelector(".dm-skip")?.textContent).toBe("跳过（已存在）：b");
  });

  it("无跳过项：不产生 .dm-skip 节点", async () => {
    const { result, button } = importSetup({ imported: ["a"], skipped: [] });
    button.dispatchEvent(new Event("click"));
    await settle();
    expect(result.querySelectorAll(".dm-skip")).toHaveLength(0);
  });

  it("导入失败：写「导入失败」文案（带 msg），不抛", async () => {
    fetchFake.failOnce();
    const { actions, calls } = makeActions();
    const state = createState();
    const page = buildQuickAdd(state, actions);
    document.body.appendChild(page);
    const result = page.querySelector(".dm-result")!;
    const button = page.querySelector<HTMLButtonElement>(".dm-actions button")!;
    button.dispatchEvent(new Event("click"));
    await settle();
    expect(result.textContent).toContain("boom");
    expect(calls).toEqual([]);
  });

  it("导入成功后 refresh（列表需重取）", async () => {
    const { button, calls } = importSetup({ imported: ["a"], skipped: [] });
    button.dispatchEvent(new Event("click"));
    await settle();
    expect(calls).toEqual(["refresh"]);
  });
});

describe("编辑迁移快照", () => {
  function editing() {
    const s = builtState({ currentCwd: "/A/sub", sessionResolved: true, projectRoot: "/A" });
    const { actions, calls } = makeActions();
    beginEdit(s, actions, entry({ name: "same", scope: "project", command: "node", cwd: "/C" }));
    s.formScope!.value = "global";
    return { s, actions, calls };
  }

  it.each(["unknown", "changed", "empty", "missingRoot"])(
    "源项目 %s 首写前拒绝",
    async (reason) => {
      const { s, actions } = editing();
      if (reason === "unknown") s.sessionResolved = false;
      if (reason === "changed") {
        s.sessionGeneration++;
        s.currentCwd = "/B";
        s.projectRoot = "/B";
      }
      if (reason === "empty") s.currentCwd = " ";
      if (reason === "missingRoot") s.projectRoot = undefined;
      await saveForm(s, actions);
      expect(fetchFake.calls).toEqual([]);
      expect(alerts).toEqual(["保存失败：当前项目会话已变化或不可用，请刷新后重试"]);
      expect(s.editingSource?.name).toBe("same");
    },
  );

  it.each(["create", "edit"])("目标项目未知时 %s 零请求", async (mode) => {
    const s = builtState();
    const { actions } = makeActions();
    if (mode === "edit") beginEdit(s, actions, entry());
    s.formScope!.value = "project";
    await saveForm(s, actions);
    expect(fetchFake.calls).toEqual([]);
    expect(alerts).toHaveLength(1);
  });

  it.each(["other", "cancel", "session", "input"])(
    "POST 等待时 %s 不改变删除对象或清空新草稿",
    async (action) => {
      const { s, actions, calls } = editing();
      const pending = saveForm(s, actions);
      expect(fetchFake.calls.map((c) => c.method)).toEqual(["POST"]);
      if (action === "other") beginEdit(s, actions, entry({ name: "other", scope: "project" }));
      if (action === "cancel") resetForm(s);
      if (action === "session") {
        s.sessionGeneration++;
        s.currentCwd = "/B";
        s.projectRoot = "/B";
      }
      s.formName!.value = "draft";
      if (action === "input") s.formName!.dispatchEvent(new Event("input", { bubbles: true }));
      await pending;
      expect(fetchFake.calls.map((c) => [c.method, c.url])).toEqual([
        ["POST", "/api/dsh-mcp/servers"],
        ["DELETE", "/api/dsh-mcp/servers?name=same&scope=project&cwd=%2FA"],
      ]);
      expect(JSON.parse(String(fetchFake.calls[0].body)).name).toBe("same");
      expect(s.formName!.value).toBe("draft");
      if (action === "other") {
        expect(s.editingSource?.name).toBe("other");
        expect(s.formCwd!.value).toBe("");
      }
      if (action === "session") expect(calls).toEqual(["switchTab:quick"]);
      expect(alerts).toEqual([]);
    },
  );

  it("重复提交和重建表单共享同一把锁", async () => {
    const { s, actions } = editing();
    const save = saveForm(s, actions);
    const button = document.querySelector<HTMLButtonElement>(".dm-form-actions button")!;
    expect(button.disabled).toBe(true);
    const page = buildQuickAdd(s, actions);
    const next = page.querySelector<HTMLButtonElement>(".dm-form-actions button")!;
    expect(next.disabled).toBe(true);
    await Promise.all([save, saveForm(s, actions)]);
    expect(fetchFake.calls.map((c) => c.method)).toEqual(["POST", "DELETE"]);
    expect(next.disabled).toBe(false);
  });

  it("POST 失败保留旧服务并解锁；DELETE 失败说明部分成功与清理方式", async () => {
    const { s, actions, calls } = editing();
    const refreshes: Array<boolean | undefined> = [];
    actions.refresh = async (fresh) => {
      refreshes.push(fresh);
      return true;
    };
    s.formName!.value = "draft";
    fetchFake.failOnce();
    await saveForm(s, actions);
    expect(fetchFake.calls.map((c) => c.method)).toEqual(["POST"]);
    expect(refreshes).toEqual([]);
    const pending = saveForm(s, actions);
    fetchFake.failOnce();
    await pending;
    expect(fetchFake.calls.map((c) => c.method)).toEqual(["POST", "POST", "DELETE"]);
    expect(alerts).toEqual([
      "保存失败：boom",
      "新配置已创建，但旧配置删除失败（boom）。请检查目标与原位置并手动清理重复项。",
    ]);
    expect(s.editingSource?.name).toBe("same");
    expect(s.formName!.value).toBe("draft");
    expect(s.formCwd!.value).toBe("/C");
    expect(calls).toEqual(["switchTab:quick"]);
    expect(refreshes).toEqual([true]);
    expect(s.saving).toBe(false);
    expect(document.querySelector<HTMLButtonElement>(".dm-form-actions button")!.disabled).toBe(
      false,
    );
  });

  it("迁移期间切换会话后 DELETE 失败仍提示部分成功，保留草稿且不刷新", async () => {
    const { s, actions, calls } = editing();
    const pending = saveForm(s, actions);
    fetchFake.failOnce();
    s.sessionGeneration++;
    s.currentCwd = s.projectRoot = "/B";
    s.formName!.value = "new draft";
    await pending;
    expect(fetchFake.calls.map((c) => c.method)).toEqual(["POST", "DELETE"]);
    expect(alerts).toEqual([
      "新配置已创建，但旧配置删除失败（boom）。请检查目标与原位置并手动清理重复项。",
    ]);
    expect(s.editingSource?.name).toBe("same");
    expect(s.formName!.value).toBe("new draft");
    expect(calls).toEqual(["switchTab:quick"]);
    expect(s.saving).toBe(false);
    expect(s.saveButton!.disabled).toBe(false);
  });

  it("编辑源冻结凭据标记，列表条目后续变化不能放行迁移", async () => {
    const s = builtState();
    const { actions } = makeActions();
    const original = entry({ name: "source", command: "node", hasSecrets: true });
    beginEdit(s, actions, original);
    original.hasSecrets = false;
    original.name = "changed";
    s.formName!.value = "renamed";
    await saveForm(s, actions);
    expect(fetchFake.calls).toHaveLength(0);
    expect(s.editingSource?.name).toBe("source");
    expect(alerts[0]).toContain("新建同名条目");
  });

  it("M7 有凭据迁移只提示手工路径，不请求、不重置、不刷新", async () => {
    const s = builtState();
    const { actions, calls } = makeActions();
    beginEdit(
      s,
      actions,
      entry({ name: "same", scope: "global", hasSecrets: true, command: "node" }),
    );
    s.formName!.value = "draft";
    await saveForm(s, actions);
    expect(fetchFake.calls).toEqual([]);
    expect(alerts).toEqual([expect.stringContaining("新建同名条目")]);
    expect(s.editingSource?.name).toBe("same");
    expect(s.formName!.value).toBe("draft");
    expect(calls).toEqual(["switchTab:quick"]);
    expect(s.saving).toBe(false);
    expect(s.saveButton!.disabled).toBe(false);
  });
});

describe("子进程目录与项目定位", () => {
  it.each(["/C", ""])("stdio 创建、更新与改名分别表达目录 %j", async (cwd) => {
    const s = builtState({ currentCwd: "/A/sub", sessionResolved: true, projectRoot: "/A" });
    const { actions } = makeActions();
    s.formName!.value = "same";
    s.formCommand!.value = "node";
    s.formCwd!.value = cwd;
    await saveForm(s, actions);
    for (const name of ["same", "new"]) {
      beginEdit(s, actions, entry({ name: "same", scope: "project", command: "node", cwd: "/D" }));
      s.formName!.value = name;
      s.formCwd!.value = cwd;
      await saveForm(s, actions);
    }
    const bodies = fetchFake.calls.slice(0, 3).map((c) => JSON.parse(String(c.body)));
    expect(bodies.map((b) => b.serverCwd)).toEqual([cwd || null, cwd || null, cwd || null]);
    expect(bodies.map((b) => b.cwd)).toEqual(["/A", undefined, "/A"]);
    expect(fetchFake.calls[1].url).toBe("/api/dsh-mcp/servers?name=same&scope=project&cwd=%2FA");
  });
});
