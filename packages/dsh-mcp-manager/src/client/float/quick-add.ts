/**
 * dsh-mcp-manager — 客户端「快速接入」页：表单与 mcpServers JSON 导入。
 *
 * 表单构建、读写、编辑、保存、重置；跨模块动作（refresh / switchTab）经
 * actions 注入，不直接引用 panel 模块，避免循环依赖。
 */

import { el } from "../core/dom.ts";
import { api, assertActionSession } from "../core/api.ts";
import { t } from "../../../../../shared/client/i18n.js";
import type { McpState, UiActions } from "../core/state.ts";
import type { McpManagerServerInput, McpServerListEntry } from "../../shared/interface.ts";

/** 解析 "KEY: VALUE" / "KEY=VALUE" 多行文本为对象。 */
export function parseKV(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "") continue;
    const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*[:=]\s*(.*)$/);
    if (match === null) continue;
    const value = match[2].trim();
    if (value !== "") out[match[1]] = value;
    else out[match[1]] = "";
  }
  return out;
}

/**
 * #770-A3 只读投影回写 guard：投影值永不进入写路径。
 * - env/headers 在投影中整体省略（无占位符），表单空白即省略、宿主沿用既有；
 * - url 投影含 B8 脱敏占位符 "[REDACTED]"（或其 URL 序列化形态）时视为未改动，
 *   保存时省略该字段（PATCH 沿用既有；迁移 POST 缺 url 则中止并提示重填）。
 */
export function isProjectionValue(value: unknown): boolean {
  return (
    typeof value === "string" && (value.includes("[REDACTED]") || value.includes("%5BREDACTED%5D"))
  );
}

/** 当前表单选择的归属（project/global）。 */
export function formScopeValue(state: McpState): string {
  if (
    state.formScope !== undefined &&
    (state.formScope.value === "project" || state.formScope.value === "global")
  ) {
    return state.formScope.value;
  }
  return state.projectRoot !== undefined && state.projectRoot !== "" ? "project" : "global";
}

/** 当前会话 cwd（POST body 携带，宿主据此切换项目级 MCP）。 */
export function currentCwdBody(state: McpState): Record<string, string> {
  return typeof state.currentCwd === "string" && state.currentCwd !== ""
    ? { cwd: state.currentCwd }
    : {};
}

/** transport 收窄谓词：只认 McpManagerServerInput 联合内的两个字面量。 */
export function isServerTransport(value: string): value is McpManagerServerInput["transport"] {
  return value === "stdio" || value === "streamable-http";
}

/** 表单 transport 取值：越界值（手改 DOM）判 stdio，收窄免断言。 */
export function formTransportValue(state: McpState): McpManagerServerInput["transport"] {
  const value = state.formTransport?.value ?? "stdio";
  return isServerTransport(value) ? value : "stdio";
}

/** stdio 表单字段：command 恒写入；args / env / cwd 为空不落键（缺省形态与历史一致）。 */
export function readStdioFormFields(
  state: McpState,
): Pick<McpManagerServerInput, "command" | "args" | "env" | "cwd"> {
  const fields: Pick<McpManagerServerInput, "command" | "args" | "env" | "cwd"> = {
    command: controlText(state.formCommand).trim(),
  };
  const args = controlText(state.formArgs)
    .split(",")
    .map((part: string) => part.trim())
    .filter(Boolean);
  if (args.length > 0) fields.args = args;
  const env = parseKV(controlText(state.formEnv));
  if (Object.keys(env).length > 0) fields.env = env;
  const cwd = controlText(state.formCwd).trim();
  if (cwd !== "") fields.cwd = cwd;
  return fields;
}

/** 表单控件的当前文本（未构建的控件回落空串；输入框与文本域同形）。 */
export function controlText(control: { value: string } | undefined): string {
  return control?.value ?? "";
}

/** streamable-http 表单字段：url 恒写入；headers 空表不落键。 */
export function readHttpFormFields(
  state: McpState,
): Pick<McpManagerServerInput, "url" | "headers"> {
  const fields: Pick<McpManagerServerInput, "url" | "headers"> = {
    url: controlText(state.formUrl).trim(),
  };
  const headers = parseKV(controlText(state.formHeaders));
  if (Object.keys(headers).length > 0) fields.headers = headers;
  return fields;
}

/** 表单数据 → 服务器配置对象（scope 由 formScope 决定）。 */
export function readForm(state: McpState): McpManagerServerInput {
  const server: McpManagerServerInput = {
    name: state.formName?.value.trim() ?? "",
    transport: formTransportValue(state),
    enabled: state.formEnabled?.checked ?? true,
  };
  // transport 是 McpManagerServerInput 的判别位：两侧字段各自成函数，母体只做分流。
  if (server.transport === "stdio") Object.assign(server, readStdioFormFields(state));
  else Object.assign(server, readHttpFormFields(state));
  return server;
}

/** 重置表单为默认值。 */
export function resetForm(state: McpState): void {
  state.draftGeneration++;
  state.editingName = undefined;
  state.editingScope = undefined;
  state.editingSourceCwd = undefined;
  state.editingGeneration = undefined;
  state.editing = undefined;
  if (state.formName === undefined) return;
  state.formName.value = "";
  state.formScope!.value =
    state.projectRoot !== undefined && state.projectRoot !== "" ? "project" : "global";
  state.formTransport!.value = "stdio";
  state.formCommand!.value = "";
  state.formArgs!.value = "";
  state.formEnv!.value = "";
  state.formCwd!.value = "";
  state.formUrl!.value = "";
  state.formHeaders!.value = "";
  state.formEnabled!.checked = true;
  state.formTransport!.dispatchEvent(new Event("change"));
  const title = document.getElementById("dm-form-title");
  if (title !== null) title.textContent = t("addServer");
  const cancel = document.querySelector<HTMLButtonElement>("[data-dm-cancel]");
  if (cancel !== null) cancel.disabled = true;
}

/** KV 表单字段回填：缺键（投影省略）清零，防旧值被 readForm 原样读回落盘。 */
export function fillKvField(
  input: HTMLTextAreaElement | undefined,
  table: Record<string, string> | undefined,
  separator: "=" | ": ",
): void {
  if (input === undefined) return;
  input.value =
    table === undefined
      ? ""
      : Object.entries(table)
          .map(([key, value]) => `${key}${separator}${value}`)
          .join("\n");
}

/** 用服务器数据填充表单（编辑模式）。 */
export function fillForm(state: McpState, fill: McpServerListEntry): void {
  // C1 链路修复：不再调 resetForm()——resetForm 会清空 editingName，导致
  // beginEdit 设置的编辑态丢失、saveForm 恒走 POST → 宿主抛 already exists
  // （编辑保存整体坏死）。表单元素由 buildQuickAdd 按 state.editing 构建，
  // 此处仅覆盖字段值，编辑态（editingName）保持 beginEdit 设定。
  if (fill.name !== undefined) state.formName!.value = fill.name;
  state.formTransport!.value = fill.transport ?? "stdio";
  state.formCommand!.value = fill.command ?? "";
  state.formArgs!.value = fill.args?.join(", ") ?? "";
  // #770-A3：投影省略 env/headers（缺键）时表单清零——残留旧值会被 readForm
  // 原样读回并 PATCH 落盘（占位符同理）；缺键在宿主即「沿用既有」。
  fillKvField(state.formEnv, fill.env, "=");
  state.formCwd!.value = fill.cwd ?? "";
  // url 投影为 B8 脱敏展示值（含占位符时仅展示用，保存时由 saveForm 省略，见上）。
  state.formUrl!.value = fill.url ?? "";
  fillKvField(state.formHeaders, fill.headers, ": ");
  // C1 enabled 回填：resetForm 强制 checked=true，编辑 enabled:false 的服务器
  // 必须回填，否则保存时被静默重新启用并自动连接（宿主 update 分支）。
  if (state.formEnabled !== undefined) state.formEnabled.checked = fill.enabled !== false;
  state.formTransport!.dispatchEvent(new Event("change"));
}

/** 迁移式保存判据：正在编辑，且（改名 或 改归属）。宿主 PATCH 按 (scope,name) 定位且
 * 强制沿用定位名，故这两类改动必须走 POST+DELETE（见 performSaveRequest）。 */
export function isMigratedEdit(
  state: McpState,
  server: McpManagerServerInput,
  payload: Record<string, unknown>,
): boolean {
  const editingName = state.editingName;
  if (editingName === undefined) return false;
  const serverName = typeof server.name === "string" ? server.name : "";
  if (editingName !== serverName) return true;
  const editScope = state.editingScope ?? state.editing?.scope;
  return editScope !== undefined && editScope !== payload.scope;
}

/** 投影 URL 含占位符时是否必须中止保存：迁移 POST 与新建都无既有可沿用 → 中止提示重填。 */
export function urlPlaceholderBlocks(
  state: McpState,
  server: McpManagerServerInput,
  payload: Record<string, unknown>,
): boolean {
  return !isEditing(state) || isMigratedEdit(state, server, payload);
}

/** 写路径 env/headers 占位符清扫：整表清空即删键，否则逐键剔除（防手工粘贴/直调污染）。 */
function stripProjectionTables(payload: Record<string, unknown>): void {
  for (const key of PROJECTION_TABLES) {
    const table = payload[key];
    if (!isPlainRecord(table)) continue;
    const kept = Object.entries(table).filter(([, value]) => !isProjectionValue(value));
    if (kept.length === 0) delete payload[key];
    else payload[key] = Object.fromEntries(kept);
  }
}

/** 纯对象表判定（env/headers 表；null 与数组都不算表）。类型谓词，收窄后免断言。 */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 整表可能被投影省略的两张凭据表（清扫面）。 */
const PROJECTION_TABLES: readonly ("env" | "headers")[] = ["env", "headers"];

/** 是否处于编辑态（editingName 已设）。 */
export function isEditing(state: McpState): boolean {
  return state.editingName !== undefined;
}

/** 只有会话和对应列表都已解析才可使用项目根。 */
function projectCwd(state: McpState): string | undefined {
  if (!state.sessionResolved || !state.currentCwd?.trim() || !state.projectRoot?.trim())
    return undefined;
  return state.projectRoot;
}

type SaveSnapshot = Readonly<{
  mode: "create" | "patch" | "migrate";
  endpoint: string;
  scope: string;
  cwd: string | undefined;
  source:
    | Readonly<{
        name: string;
        scope: string;
        cwd: string | undefined;
        generation: number;
        hasSecrets: boolean;
      }>
    | undefined;
  sessionGeneration: number;
  draftGeneration: number;
  body: string;
}>;

function sourceOf(state: McpState): SaveSnapshot["source"] {
  if (state.editingName === undefined) return undefined;
  const scope = state.editingScope;
  if ((scope !== "project" && scope !== "global") || state.editingGeneration === undefined)
    throw new Error(t("sessionUnavailable"));
  return Object.freeze({
    name: state.editingName,
    scope,
    cwd: state.editingSourceCwd,
    generation: state.editingGeneration,
    hasSecrets: state.editing?.hasSecrets === true,
  });
}

function validateSave(state: McpState, scope: string, source: SaveSnapshot["source"]): void {
  assertActionSession(state, scope, source?.generation ?? state.sessionGeneration);
  const root = projectCwd(state);
  if (scope === "project" && root === undefined) throw new Error(t("sessionUnavailable"));
  if (source?.scope === "project" && (root === undefined || source.cwd !== root))
    throw new Error(t("sessionUnavailable"));
}

/** 同步捕获请求。表单值序列化后不再持有控件、对象或凭据表的引用。 */
export function saveSnapshot(
  state: McpState,
  server: McpManagerServerInput,
  payload: Record<string, unknown>,
): SaveSnapshot {
  const source = sourceOf(state);
  const scope = typeof payload.scope === "string" ? payload.scope : formScopeValue(state);
  const mode = isMigratedEdit(state, server, payload) ? "migrate" : source ? "patch" : "create";
  const cwd = scope === "project" ? projectCwd(state) : undefined;
  // 有凭据的迁移在执行面统一给出 M7 手工迁移指引。
  if (mode !== "migrate" || !source?.hasSecrets) validateSave(state, scope, source);
  const body = mode !== "patch" && cwd !== undefined ? { ...payload, cwd } : payload;
  return Object.freeze({
    mode,
    source,
    scope,
    cwd,
    sessionGeneration: state.sessionGeneration,
    draftGeneration: state.draftGeneration,
    endpoint: state.API.servers,
    body: JSON.stringify(body),
  });
}

function formSnapshot(state: McpState): SaveSnapshot {
  const server = readForm(state);
  const { cwd, ...fields } = server;
  const scope = formScopeValue(state);
  const payload: Record<string, unknown> = { ...fields, scope };
  if (server.transport === "stdio") payload.serverCwd = cwd ?? null;
  if (isProjectionValue(payload.url)) {
    if (
      urlPlaceholderBlocks(state, server, payload) &&
      !(isEditing(state) && state.editing?.hasSecrets)
    )
      throw new Error("URL 含脱敏占位符，请重填真实 URL 后再保存");
    delete payload.url;
  }
  stripProjectionTables(payload);
  return saveSnapshot(state, server, payload);
}

function setSaving(state: McpState, saving: boolean): void {
  state.saving = saving;
  if (state.saveButton) state.saveButton.disabled = saving;
}

export async function saveForm(state: McpState, actions: UiActions): Promise<void> {
  if (state.saving) return;
  setSaving(state, true);
  try {
    const snapshot = formSnapshot(state);
    const result = await performSaveRequest(snapshot);
    if (result === false || state.sessionGeneration !== snapshot.sessionGeneration) return;
    if (result === true && state.draftGeneration === snapshot.draftGeneration) resetForm(state);
    await actions.refresh(true);
  } catch (error) {
    window.alert(t("saveFail", { msg: error instanceof Error ? error.message : String(error) }));
  } finally {
    setSaving(state, false);
  }
}

/** JSON 写请求的公共 init（PATCH / POST 共用）。 */
export function jsonWriteInit(payload: Record<string, unknown> | string): {
  method: "POST" | "PATCH";
  headers: Record<string, string>;
  body: string;
} {
  return {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof payload === "string" ? payload : JSON.stringify(payload),
  };
}

function sourceUrl(endpoint: string, source: NonNullable<SaveSnapshot["source"]>): string {
  const cwd = source.cwd === undefined ? "" : "&cwd=" + encodeURIComponent(source.cwd);
  return endpoint + "?name=" + encodeURIComponent(source.name) + "&scope=" + source.scope + cwd;
}

/** false 表示写入前中止，partial 表示目标已创建、删除源失败。 */
export async function performSaveRequest(snapshot: SaveSnapshot): Promise<boolean | "partial"> {
  const { mode, source, endpoint, body } = snapshot;
  if (mode === "patch") {
    await api(sourceUrl(endpoint, source!), { ...jsonWriteInit(body), method: "PATCH" });
    return true;
  }
  // M7：迁移无法还原投影省略的凭据，即使重填也不放行。
  if (source?.hasSecrets) {
    window.alert(
      t("saveFail", {
        msg: "改名/改归属迁移不会带入原有凭据，请新建同名条目并填写真实凭据，确认可用后再删除旧条目",
      }),
    );
    return false;
  }
  await api(endpoint, jsonWriteInit(body));
  if (mode === "migrate") {
    try {
      await api(sourceUrl(endpoint, source!), { method: "DELETE" });
    } catch {
      window.alert(t("migrationPartial"));
      return "partial";
    }
  }
  return true;
}

/** 进入编辑模式：填充表单，切换到快速接入 tab。 */
export function beginEdit(state: McpState, actions: UiActions, server: McpServerListEntry): void {
  state.draftGeneration++;
  state.editingScope = server.scope;
  state.editingSourceCwd = server.scope === "project" ? projectCwd(state) : undefined;
  state.editingName = server.name;
  state.editingGeneration = state.sessionGeneration;
  state.editing = server;
  actions.switchTab("quick");
  fillForm(state, server);
  if (state.formScope !== undefined && (server.scope === "project" || server.scope === "global")) {
    state.formScope.value = server.scope;
  }
  const title = document.getElementById("dm-form-title");
  if (title !== null) title.textContent = t("editServer", { name: server.name });
  const cancel = document.querySelector<HTMLButtonElement>("[data-dm-cancel]");
  if (cancel !== null) cancel.disabled = false;
}

/** 构建「快速接入」页面（表单 + JSON 导入）。 */
export function buildQuickAdd(state: McpState, actions: UiActions): HTMLElement {
  const page = el("div");

  // 表单
  const form = el("section", { class: "dm-section" });
  const markDraft = () => {
    state.draftGeneration++;
  };
  markDraft();
  form.addEventListener("input", markDraft);
  form.addEventListener("change", markDraft);
  form.appendChild(el("h3", { id: "dm-form-title", text: t("addServer") }));
  state.formName = el("input", {
    id: "dm-f-name",
    placeholder: "context7",
    value: state.editing?.name ?? "",
  });
  state.formScope = el("select", { id: "dm-f-scope" });
  state.formScope!.appendChild(el("option", { value: "project", text: t("scopeProjectOpt") }));
  state.formScope!.appendChild(el("option", { value: "global", text: t("scopeGlobalOpt") }));
  state.formScope!.value =
    state.editing?.scope ??
    (state.projectRoot !== undefined && state.projectRoot !== "" ? "project" : "global");
  state.formTransport = el("select", { id: "dm-f-transport" });
  state.formTransport!.appendChild(el("option", { value: "stdio", text: t("transportStdioOpt") }));
  state.formTransport!.appendChild(
    el("option", { value: "streamable-http", text: t("transportHttpOpt") }),
  );
  state.formCommand = el("input", { id: "dm-f-command", placeholder: "npx" });
  state.formArgs = el("input", { id: "dm-f-args", placeholder: "-y, @context7/mcp-server" });
  state.formEnv = el("textarea", { id: "dm-f-env", placeholder: t("envPlaceholder") });
  state.formCwd = el("input", { id: "dm-f-cwd", placeholder: t("cwdPlaceholder") });
  state.formUrl = el("input", { id: "dm-f-url", placeholder: "https://mcp.context7.com/mcp" });
  state.formHeaders = el("textarea", { id: "dm-f-headers", placeholder: t("headersPlaceholder") });
  state.formEnabled = el("input", { id: "dm-f-enabled", type: "checkbox", checked: true });

  const grid = el("div", { class: "dm-form" });
  grid.appendChild(
    el("div", {
      class: "dm-field",
      children: [el("label", { text: t("nameLabel") }), state.formName],
    }),
  );
  grid.appendChild(
    el("div", {
      class: "dm-field",
      children: [el("label", { text: t("ownershipLabel") }), state.formScope],
    }),
  );
  grid.appendChild(
    el("div", {
      class: "dm-field",
      children: [el("label", { text: t("transportLabel") }), state.formTransport],
    }),
  );
  grid.appendChild(
    el("div", {
      class: "dm-field dm-full",
      children: [el("label", { text: t("commandLabel") }), state.formCommand],
    }),
  );
  grid.appendChild(
    el("div", {
      class: "dm-field dm-full",
      children: [el("label", { text: t("argsLabel") }), state.formArgs],
    }),
  );
  grid.appendChild(
    el("div", {
      class: "dm-field dm-full",
      children: [el("label", { text: t("envLabel") }), state.formEnv],
    }),
  );
  grid.appendChild(
    el("div", {
      class: "dm-field dm-full",
      children: [el("label", { text: t("cwdLabel") }), state.formCwd],
    }),
  );
  grid.appendChild(
    el("div", {
      class: "dm-field dm-full",
      children: [el("label", { text: t("urlLabel") }), state.formUrl],
    }),
  );
  grid.appendChild(
    el("div", {
      class: "dm-field dm-full",
      children: [el("label", { text: t("headersLabel") }), state.formHeaders],
    }),
  );
  grid.appendChild(
    el("div", {
      class: "dm-check dm-field dm-full",
      children: [state.formEnabled, el("label", { text: t("enabledLabel") })],
    }),
  );
  const actionsEl = el("div", { class: "dm-form-actions" });
  const save = el("button", {
    class: "dm-primary",
    text: t("save"),
    onclick: () => void saveForm(state, actions),
  });
  state.saveButton = save;
  save.disabled = state.saving;
  const cancel = el("button", {
    text: t("cancelEdit"),
    onclick: () => resetForm(state),
    disabled: true,
  });
  cancel.dataset.dmCancel = "";
  actionsEl.appendChild(save);
  actionsEl.appendChild(cancel);
  grid.appendChild(actionsEl);
  form.appendChild(grid);
  page.appendChild(form);

  // 传输类型切换显示/隐藏
  const syncTransport = () => {
    const isHttp = state.formTransport!.value === "streamable-http";
    for (const field of [state.formCommand, state.formArgs, state.formEnv, state.formCwd]) {
      (field!.closest(".dm-field") as HTMLElement).style.display = isHttp ? "none" : "flex";
    }
    for (const field of [state.formUrl, state.formHeaders]) {
      (field!.closest(".dm-field") as HTMLElement).style.display = isHttp ? "flex" : "none";
    }
  };
  state.formTransport!.addEventListener("change", syncTransport);

  // 粘贴 JSON 导入
  const paste = el("section", { class: "dm-section" });
  paste.appendChild(el("h3", { text: t("pasteTitle") }));
  const pasteBox = el("div", { class: "dm-paste-box" });
  const textarea = el("textarea", {
    class: "dm-full",
    placeholder:
      '{"my-server":{"command":"npx","args":["-y","pkg"],"env":{"KEY":"value"}},"remote":{"url":"https://...","headers":{}}}',
    style:
      "width:100%;min-height:90px;border:1px solid #d7dae0;border-radius:6px;padding:6px 8px;font-size:12px;font-family:ui-monospace,Consolas,monospace;box-sizing:border-box",
  });
  pasteBox.appendChild(textarea);
  pasteBox.appendChild(
    el("div", {
      class: "dm-actions",
      children: [
        el("button", {
          class: "dm-primary",
          text: t("importJson"),
          onclick: async () => {
            const result = pasteBox.querySelector(".dm-result")!;
            try {
              const payload = await api<{ imported: string[]; skipped: string[] }>(
                state.API.importJson,
                {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({
                    json: textarea.value,
                    scope: formScopeValue(state),
                    ...currentCwdBody(state),
                  }),
                },
              );
              result.textContent = t("importedOk", {
                names: payload.imported.join(", ") || t("importedNone"),
              });
              if (payload.skipped.length > 0) {
                result.appendChild(
                  el("div", {
                    class: "dm-skip",
                    text: t("importSkipped", { names: payload.skipped.join(", ") }),
                  }),
                );
              }
              await actions.refresh();
            } catch (error) {
              result.textContent = t("importFail", {
                msg: error instanceof Error ? error.message : String(error),
              });
            }
          },
        }),
      ],
    }),
  );
  pasteBox.appendChild(el("div", { class: "dm-result" }));
  paste.appendChild(pasteBox);
  page.appendChild(paste);

  return page;
}
