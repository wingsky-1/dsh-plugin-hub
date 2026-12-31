/**
 * dsh-mcp-manager — 路由控制器工厂（#592 阶段二 Batch A：makeRoutes 消峰）。
 *
 * 每个控制器是「buildXxxRoute(manager, helpers) → WebRoute」形态的纯工厂：
 * 拆分前 makeRoutes 单函数圈复杂度 84（全仓第一），复杂度全部来自内联在各
 * 路由 handler 闭包中的方法分流与字段校验分支；拆分后 makeRoutes 退化为
 * 数组装配（comp <= 15），每个控制器的分支彼此独立、可独立理解与测试。
 *
 * 行为约束（与拆分前逐字节等价）：
 * - 路由路径与围栏（方法白名单 / loopback 豁免）取自 shared/routes.ts 单点；
 * - loopback 走快路径；非回环先经官方 admission，认证通过后才判 405；
 * - JSON body 字节上限沿用 readJsonBody 的默认行为（历史上那个显式上限
 *   常量 MAX_JSON_BODY_BYTES 已不存在）。
 *
 * 跨域取数一律经 apiPorts（见 deps.ts 与 impl/service），值为模块求值期绑定：
 * installApi 在包入口顶层完成，handler 内的 get() 取到的一定是装配后的能力。
 */

import {
  writeJson,
  readJsonBody,
  readJsonBodyOutcome,
  guardLoopbackMethod,
} from "../../../../../shared/host-utils.js";
import type { WebRoute } from "@deepseek-ai/dsh-host-webserver";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute, resolve, join } from "node:path";
import { dshHome, userHome } from "../../../../../shared/dsh-home.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { RoutesManager } from "../connection/interface.ts";
import type { ServerConfig } from "../config/interface.ts";
import type { McpStore } from "../store/interface.ts";
// 跨端契约常量取自共享层门面（物理定义在 shared/constants.ts），不再经 workspace 门面转出。
import {
  MIDDLEWARE_GLOBAL_ROOT,
  SCOPE_PROJECT,
  ROUTES,
  ROUTE_FENCE,
} from "../../shared/interface.ts";
import type { RouteName } from "../../shared/interface.ts";
import { apiPorts } from "./impl/service/index.ts";
import { queryParam } from "./routes-helpers.ts";

/** 路由组合根注入的官方短请求 admission；类型从已使用的公开值入口推导。 */
export interface RouteAccess {
  readonly remoteAdmission?: NonNullable<
    Parameters<typeof guardLoopbackMethod>[3]
  >["remoteAdmission"];
}

/** 控制器共享 helpers（原 makeRoutes 闭包三件套，提升为显式参数）。 */
export interface RouteHelpers extends RouteAccess {
  handleError(res: ServerResponse, error: unknown): void;
  scopeParam(url: URL): string;
  maybeSession(url: URL): Promise<void>;
}

type Req = IncomingMessage;
type Res = ServerResponse;

/** 所有 raw route 共用的准入与方法守卫；认证失败先于 405。 */
function guardRouteAccess(req: Req, res: Res, methods: string[], helpers: RouteHelpers): boolean {
  return guardLoopbackMethod(req, res, methods, {
    remoteAdmission: helpers.remoteAdmission,
  });
}

/** 提取 name 查询参数；缺失时写 400 并返回 undefined。 */
function requireNameParam(url: URL, res: Res): string | undefined {
  const name = queryParam(url, "name");
  if (name === undefined || name === "") {
    writeJson(res, 400, { error: "name query parameter is required" });
    return undefined;
  }
  return name;
}

// ------------------------------------------------------------ /config

/**
 * POST /config 接受的顶层键（M7 白名单）：客户端扁平 UI 形态，与
 * `normalizeUiConfig` 的**扁平**读键集同源（`ui`/`offset` 嵌套形态今天没有仓内调用方，
 * 不接受——否则白名单会退化成第三份形状定义）。
 */
const UI_CONFIG_KEYS: readonly string[] = [
  "position",
  "offsetX",
  "offsetY",
  "blankY",
  "zIndexBase",
];

/** UI 配置读写（loopback 快路径；非回环先经官方 admission，之后才分方法和校体）。 */
export function buildConfigRoute(manager: RoutesManager, helpers: RouteHelpers): WebRoute {
  return {
    kind: "exact",
    path: ROUTES.config,
    auth: "anonymous",
    handler: async (req: Req, res: Res) => {
      const method = String(req.method);
      const methods = [...ROUTE_FENCE.config.loopbackExempt, ...ROUTE_FENCE.config.guarded];
      // GET 的读取面、POST 的写入面和未知方法的 405 都排在认证之后。非回环 GET
      // 不再因历史只读豁免绕过官方 Host/Origin/credential admission。
      if (!guardRouteAccess(req, res, methods, helpers)) return;
      if (ROUTE_FENCE.config.loopbackExempt.includes(method)) {
        try {
          writeJson(res, 200, manager.uiConfig());
        } catch (error) {
          helpers.handleError(res, error);
        }
        return;
      }
      // POST：写入浮窗 UI 配置（position / offsetX / offsetY / blankY / zIndexBase）。
      // 写操作须为 loopback 或通过官方 admission；经设置命名空间落盘（Config.ui），触发
      // scope.watch → onChange → SSE 广播一帧，客户端收到后重新 GET /config 就地更新
      // 浮窗位置，无需重启/轮询。
      //
      // M7：**未知顶层键一律 400 且不落盘**（校验在任何 uiUpdate 之前）。静默丢键会让
      // 调用方以为写入生效——错就要说错，不能把「没生效」写成 200。
      if (ROUTE_FENCE.config.guarded.includes(method)) {
        let body: unknown;
        try {
          body = await readJsonBody(req);
        } catch {
          writeJson(res, 400, { error: "invalid JSON body" });
          return;
        }
        if (typeof body !== "object" || body === null) {
          writeJson(res, 400, { error: "invalid JSON body" });
          return;
        }
        try {
          const rec = body as Record<string, unknown>;
          const unknownKeys = Object.keys(rec).filter((key) => !UI_CONFIG_KEYS.includes(key));
          if (unknownKeys.length > 0) {
            writeJson(res, 400, { error: `unknown config key(s): ${unknownKeys.join(", ")}` });
            return;
          }
          writeJson(res, 200, await manager.updateUiConfig(body));
        } catch (error) {
          helpers.handleError(res, error);
        }
        return;
      }
      // guardRouteAccess 已对白名单外方法写 405；保留兜底与共享守卫文案同形。
      writeJson(res, 405, { error: `method not allowed: ${req.method}` });
    },
  };
}

// ------------------------------------------------------------ /servers

/** 服务器集合变更（POST 添加 / PATCH 更新 / DELETE 删除）：写操作面，与 GET 快照分离。
 *
 * 回答「如何变更集合？」——读快照（GET）留在 handler 内，方法分流后写操作整体下沉。
 * 返回 true 表示已处理并应答；false 表示方法不在写集合内（调用方继续 405）。 */
async function handleServersMutation(
  method: string,
  url: URL,
  req: Req,
  res: Res,
  manager: RoutesManager,
  helpers: RouteHelpers,
): Promise<boolean> {
  if (method === "POST") {
    await createServer(url, req, res, manager, helpers);
    return true;
  }
  if (method !== "PATCH" && method !== "DELETE") return false;
  const name = requireNameParam(url, res);
  if (name === undefined) return true;
  await changeServer(method, name, url, req, res, manager, helpers);
  return true;
}

/** 单台项目写入不能借用上一次会话。路由、连接和结果必须共用同一个根。 */
async function writeRoot(
  manager: RoutesManager,
  scope: string,
  url: URL,
  bodyCwd?: unknown,
): Promise<string> {
  if (scope !== SCOPE_PROJECT) return MIDDLEWARE_GLOBAL_ROOT;
  const cwd = await requestDirectory(url, bodyCwd);
  const root = await manager.rootForRequest(scope, cwd);
  if (!isAbsolute(root)) throw new Error("invalid project cwd");
  const realRoot = await realpath(root);
  await assertProjectRoot(realRoot, cwd);
  return realRoot;
}

async function requestDirectory(url: URL, bodyCwd: unknown) {
  const params = url.searchParams.getAll("cwd");
  if (params.length > 1) throw new Error("ambiguous project cwd");
  const cwd = await requireDirectory(params[0] ?? bodyCwd);
  if (
    params.length &&
    bodyCwd !== undefined &&
    pathForComparison(cwd) !== pathForComparison(await requireDirectory(bodyCwd))
  )
    throw new Error("ambiguous project cwd");
  return cwd;
}

function pathForComparison(path: string): string {
  const absolute = resolve(path);
  return process.platform === "win32" ? absolute.toLowerCase() : absolute;
}

// 新项目可能还没有 .dsh；已有目录（包括目录联接）按物理路径比较。
async function comparableDirectory(path: string): Promise<string> {
  const canonical = await realpath(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return resolve(path);
  });
  return pathForComparison(canonical);
}

async function assertProjectRoot(root: string, cwd: string): Promise<void> {
  const [home, globalDir, projectDir] = await Promise.all([
    comparableDirectory(userHome()),
    comparableDirectory(dshHome()),
    comparableDirectory(join(root, ".dsh")),
  ]);
  // 根发现会跳过 home 的标记并继续查父目录，不能因此接受直接指向 home 的请求。
  if (
    pathForComparison(cwd) === home ||
    pathForComparison(root) === home ||
    projectDir === globalDir
  )
    throw new Error("invalid project cwd");
}

async function requireDirectory(cwd: unknown): Promise<string> {
  if (typeof cwd === "string" && isAbsolute(cwd)) {
    const info = await stat(cwd).catch(() => undefined);
    if (info?.isDirectory()) return realpath(cwd);
  }
  throw new Error("project cwd must be an explicit absolute directory");
}

/** 请求定位仅供路由使用。旧单字段请求的 body.cwd 仍兼作 stdio 目录。
 * PATCH 的 null 覆盖 existing.cwd，再由 normalizeServer 移除该键。 */
function serverFields(body: Record<string, unknown>, projectPost = false): Record<string, unknown> {
  const { serverCwd, ...fields } = body;
  if (serverCwd === undefined) return fields;
  // 只有项目 POST 的 cwd 表示项目定位，可与独立的子进程目录并存。
  if (!projectPost && Object.hasOwn(fields, "cwd")) throw new Error("ambiguous serverCwd and cwd");
  if (serverCwd !== null && (typeof serverCwd !== "string" || serverCwd.trim() === ""))
    throw new Error("serverCwd must be a non-empty string or null");
  fields.cwd = serverCwd === null ? null : serverCwd.trim();
  return fields;
}

/** POST /servers：新增单台（201 + 投影 + 快照）。 */
async function createServer(
  url: URL,
  req: Req,
  res: Res,
  manager: RoutesManager,
  helpers: RouteHelpers,
): Promise<void> {
  const body = await readJsonBody(req);
  if (body === undefined) {
    writeJson(res, 400, { error: "invalid JSON body" });
    return;
  }
  const { workspace } = apiPorts.get();
  try {
    const rec = body as Record<string, unknown>;
    const scope = workspace.normalizeScope(rec.scope as string);
    const root = await writeRoot(manager, scope, url, rec.cwd);
    const created = await manager.add(serverFields(rec, scope === SCOPE_PROJECT), scope, { root });
    const server = manager.summarizeForRoot(created, scope, root);
    writeJson(res, 201, { server, summary: manager.summaryForRoot(root) });
  } catch (error) {
    helpers.handleError(res, error);
  }
}

/** PATCH /servers（更新）/ DELETE /servers（移除）：按请求固定目标项目根。 */
async function changeServer(
  method: string,
  name: string,
  url: URL,
  req: Req,
  res: Res,
  manager: RoutesManager,
  helpers: RouteHelpers,
): Promise<void> {
  try {
    const scope = helpers.scopeParam(url);
    const root = await writeRoot(manager, scope, url);
    if (method === "DELETE") {
      await manager.remove(name, scope, { root });
      writeJson(res, 200, { ok: true, summary: manager.summaryForRoot(root) });
      return;
    }
    const body = await readJsonBody(req);
    if (body === undefined) {
      writeJson(res, 400, { error: "invalid JSON body" });
      return;
    }
    const updated = await manager.update(
      name,
      serverFields(body as Record<string, unknown>),
      scope,
      { root },
    );
    // #770-L3 只读投影：同 POST 分支（与 A3 同一红线伞；缺省回落原文口径同上）。
    const server = manager.summarizeForRoot(updated, scope, root);
    const status = typeof (body as Record<string, unknown>).enabled === "boolean" ? 202 : 200;
    writeJson(res, status, { server, summary: manager.summaryForRoot(root) });
  } catch (error) {
    helpers.handleError(res, error);
  }
}

/** 服务器集合 CRUD：GET 快照（纯读）/ POST 添加 / PATCH 更新 / DELETE 删除。 */
export function buildServersRoute(manager: RoutesManager, helpers: RouteHelpers): WebRoute {
  return {
    kind: "exact",
    path: ROUTES.servers,
    auth: "anonymous",
    handler: async (req: Req, res: Res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      const method = req.method ?? "GET";
      if (!guardRouteAccess(req, res, ROUTE_FENCE.servers.guarded, helpers)) return;
      if (method === "GET") {
        try {
          // 按请求 cwd 读取对应项目，不切会话或广播 SSE，避免多页面互相切换。
          const cwd = queryParam(url, "cwd");
          const summary = cwd === undefined ? manager.summary() : await manager.summaryForCwd(cwd);
          writeJson(res, 200, summary);
        } catch (error) {
          helpers.handleError(res, error);
        }
        return;
      }
      if (await handleServersMutation(method, url, req, res, manager, helpers)) return;
      writeJson(res, 405, { error: `method not allowed: ${method}` });
    },
  };
}

// ------------------------------------------------------------ /session 与 /resume

/** 会话切换（跟随会话的项目级 MCP）。 */
export function buildSessionRoute(manager: RoutesManager, helpers: RouteHelpers): WebRoute {
  return {
    kind: "exact",
    path: ROUTES.session,
    auth: "anonymous",
    handler: async (req: Req, res: Res) => {
      if (!guardRouteAccess(req, res, ROUTE_FENCE.session.guarded, helpers)) return;
      const body = await readJsonBody(req);
      if (body === undefined || typeof (body as Record<string, unknown>).cwd !== "string") {
        writeJson(res, 400, { error: "body must include a cwd string" });
        return;
      }
      try {
        await manager.setSession((body as Record<string, unknown>).cwd as string);
        writeJson(res, 200, { ok: true, summary: manager.summary() });
      } catch (error) {
        helpers.handleError(res, error);
      }
    },
  };
}

/** 解析 resume 可选请求体：回答「本次要固定哪个 root？」——形状与必填校验。
 *
 * 返回携带 cwd 的成功体（缺 cwd 即回落既有绑定），或写 400 用的错误文案；
 * 数组是合法 JSON 但不是请求体对象，同样拒绝且不触发恢复。 */
function parseResumeCwd(value: object): { ok: true; cwd?: string } | { ok: false; error: string } {
  if (Array.isArray(value)) return { ok: false, error: "invalid JSON body" };
  const rec = value as Record<string, unknown>;
  if (!("cwd" in rec)) return { ok: true };
  if (typeof rec.cwd !== "string") return { ok: false, error: "body cwd must be a string" };
  return { ok: true, cwd: rec.cwd };
}

/** 切回前台可用性恢复（非强制，#1120）：body 可选 { cwd?: string }。
 * - 无 body（旧客户端）：回落既有绑定，manager.resumeReconnect() 无参；
 * - 有 cwd（含 "")：本次固定 root（""=明确无工作区→@global，不回落他人绑定）；
 * - 非对象（含数组，readJsonBodyOutcome 把数组归 json 需此处拒）/ cwd 非字符串 → 400
 *   且不触发恢复。路径/围栏/方法分流不动。 */
export function buildResumeRoute(manager: RoutesManager, helpers: RouteHelpers): WebRoute {
  return {
    kind: "exact",
    path: ROUTES.resume,
    auth: "anonymous",
    handler: async (req: Req, res: Res) => {
      if (!guardRouteAccess(req, res, ROUTE_FENCE.resume.guarded, helpers)) return;
      try {
        if (typeof manager.resumeReconnect !== "function")
          throw new Error("resumeReconnect unavailable");
        const outcome = await readJsonBodyOutcome(req);
        if (outcome.kind === "invalid") {
          writeJson(res, 400, { error: "invalid JSON body" });
          return;
        }
        if (outcome.kind === "absent") {
          await manager.resumeReconnect();
          writeJson(res, 200, { ok: true, summary: manager.summary() });
          return;
        }
        const parsed = parseResumeCwd(outcome.value);
        if (!parsed.ok) {
          writeJson(res, 400, { error: parsed.error });
          return;
        }
        if (parsed.cwd === undefined) {
          await manager.resumeReconnect();
        } else {
          await manager.resumeReconnect(parsed.cwd);
        }
        writeJson(res, 200, { ok: true, summary: manager.summary() });
      } catch (error) {
        helpers.handleError(res, error);
      }
    },
  };
}

// ------------------------------------------------------------ connect / disconnect / reconnect

/** 单服务器连接/断开/重连路由：按请求固定目标项目根。 */
function buildNameActionRoute(
  route: RouteName,
  action: (name: string, scope: string, cwd: string | undefined) => Promise<string>,
  manager: RoutesManager,
  helpers: RouteHelpers,
): WebRoute {
  return {
    kind: "exact",
    path: ROUTES[route],
    auth: "anonymous",
    handler: async (req: Req, res: Res) => {
      if (!guardRouteAccess(req, res, ROUTE_FENCE[route].guarded, helpers)) return;
      const url = new URL(req.url ?? "/", "http://localhost");
      const name = requireNameParam(url, res);
      if (name === undefined) return;
      try {
        const root = await action(name, helpers.scopeParam(url), queryParam(url, "cwd"));
        writeJson(res, 202, { ok: true, summary: manager.summaryForRoot(root) });
      } catch (error) {
        helpers.handleError(res, error);
      }
    },
  };
}

/** POST /servers/connect：连接单服务器。 */
export function buildConnectRoute(manager: RoutesManager, helpers: RouteHelpers): WebRoute {
  return buildNameActionRoute(
    "connect",
    (name, scope, cwd) => manager.acceptConnection(name, scope, cwd),
    manager,
    helpers,
  );
}

/** POST /servers/disconnect：断开单服务器。 */
export function buildDisconnectRoute(manager: RoutesManager, helpers: RouteHelpers): WebRoute {
  return buildNameActionRoute(
    "disconnect",
    (name, scope, cwd) => manager.disconnectForRequest(name, scope, cwd),
    manager,
    helpers,
  );
}

/** POST /servers/reconnect：重连单服务器。 */
export function buildReconnectRoute(manager: RoutesManager, helpers: RouteHelpers): WebRoute {
  return buildNameActionRoute(
    "reconnect",
    (name, scope, cwd) => manager.acceptConnection(name, scope, cwd),
    manager,
    helpers,
  );
}

// ------------------------------------------------------------ /import/json

/** 单台服务器的导入落点：在册且未开 overwrite → 记 skipped；在册开 overwrite → update；否则 add。 */
export async function importOneServer(
  server: ServerConfig,
  store: McpStore,
  scope: string,
  overwrite: boolean,
  manager: RoutesManager,
  imported: string[],
  skipped: string[],
): Promise<void> {
  if (store.find(server.name) === undefined) {
    await manager.add(server, scope);
    imported.push(server.name);
    return;
  }
  if (!overwrite) {
    skipped.push(server.name);
    return;
  }
  await manager.update(server.name, server, scope);
  imported.push(server.name);
}

/** 导入 mcpServers JSON（同名 skip，overwrite=true 时更新）。 */
export function buildImportJsonRoute(manager: RoutesManager, helpers: RouteHelpers): WebRoute {
  return {
    kind: "exact",
    path: ROUTES.importJson,
    auth: "anonymous",
    handler: async (req: Req, res: Res) => {
      const { workspace, configModel } = apiPorts.get();
      if (!guardRouteAccess(req, res, ROUTE_FENCE.importJson.guarded, helpers)) return;
      const body = await readJsonBody(req);
      if (body === undefined || typeof (body as Record<string, unknown>).json !== "string") {
        writeJson(res, 400, { error: "body must include a json string" });
        return;
      }
      const imported: string[] = [];
      const skipped: string[] = [];
      try {
        const rec = body as Record<string, unknown>;
        const scope = workspace.normalizeScope(rec.scope as string);
        if (typeof rec.cwd === "string" && rec.cwd !== "") await manager.setSession(rec.cwd);
        const store = scope === SCOPE_PROJECT ? await manager.projectStoreOrThrow() : manager.store;
        const servers = configModel.parseClaudeJson(rec.json as string);
        for (const server of servers) {
          await importOneServer(
            server,
            store,
            scope,
            rec.overwrite === true,
            manager,
            imported,
            skipped,
          );
        }
      } catch (error) {
        helpers.handleError(res, error);
        return;
      }
      writeJson(res, 200, { imported, skipped, summary: manager.summary() });
    },
  };
}

// ------------------------------------------------------------ /tool-disable

/** 解析 tool-disable 请求体：回答「调用方要禁哪把工具？」——形状与必填校验。
 *
 * 返回携带 server/tool/disabled 的成功体，或写 400 用的错误文案；路由一致性
 * （全名 root 是否属于当前工作空间）与执行留在 handler 内（不同问题）。 */
function parseToolDisableBody(
  body: unknown,
): { ok: true; server: string; tool: string; disabled: boolean } | { ok: false; error: string } {
  if (body === undefined || typeof body !== "object" || body === null) {
    return { ok: false, error: "invalid JSON body" };
  }
  const rec = body as Record<string, unknown>;
  const server = typeof rec.server === "string" ? rec.server : "";
  const tool = typeof rec.tool === "string" ? rec.tool : "";
  const disabled = rec.disabled === true;
  if (server === "" || tool === "") {
    return { ok: false, error: "server 与 tool 均为必填" };
  }
  return { ok: true, server, tool, disabled };
}

/** 路由一致性校验：@global 或当前会话项目 root 才可写（防跨空间串台）。放行返回 null。 */
export function workspaceMismatchError(
  root: string,
  sessionRoot: string | undefined,
  server: string,
): string | null {
  if (root === MIDDLEWARE_GLOBAL_ROOT || root === sessionRoot) return null;
  return `server ${JSON.stringify(server)} 不属于当前工作空间；路由一致性校验失败（防跨空间串台）`;
}

/** 工具级禁用开关（PATCH；root 路由一致性校验防跨空间串台）。 */
export function buildToolDisableRoute(manager: RoutesManager, helpers: RouteHelpers): WebRoute {
  return {
    kind: "exact",
    path: ROUTES.toolDisable,
    auth: "anonymous",
    handler: async (req: Req, res: Res) => {
      const { workspace } = apiPorts.get();
      if (!guardRouteAccess(req, res, ROUTE_FENCE.toolDisable.guarded, helpers)) return;
      const url = new URL(req.url ?? "/", "http://localhost");
      const body = await readJsonBody(req);
      const parsedBody = parseToolDisableBody(body);
      if (!parsedBody.ok) {
        writeJson(res, 400, { error: parsedBody.error });
        return;
      }
      const { server, tool, disabled } = parsedBody;
      // 路由一致性：server 全名 root 必须属于当前工作空间（或 @global）。
      const parsed = workspace.parseFullServerName(server);
      if (parsed === undefined) {
        writeJson(res, 400, { error: "server 格式非法，应为 @<root>/<server>" });
        return;
      }
      const root = parsed.root;
      const cwdParam = queryParam(url, "cwd");
      if (cwdParam !== undefined && cwdParam !== "") await manager.setSession(cwdParam);
      const mismatch = workspaceMismatchError(root, manager.projectRoot, server);
      if (mismatch !== null) {
        writeJson(res, 400, { error: mismatch });
        return;
      }
      if (typeof manager.setToolDisabled !== "function") {
        writeJson(res, 400, { error: "tool-disable not writable: middleware unavailable" });
        return;
      }
      try {
        // #392 遗留④：tool 参数先归一化（剥 mcp__<id>__ 直呼前缀）再入禁用表——
        // 旧客户端/手工 API 可能提交带前缀名，此前原样存键导致 guard 层查裸名不命中、
        // 禁用静默无效。跨 server 前缀（剥后仍 mcp__ 开头）由 normalizeToolName 抛错。
        const toolName = workspace.normalizeToolName(parsed.server, tool, "tool-disable");
        await manager.setToolDisabled(root, parsed.server, toolName, disabled);
        writeJson(res, 200, { ok: true, summary: manager.summary() });
      } catch (error) {
        helpers.handleError(res, error);
      }
    },
  };
}
