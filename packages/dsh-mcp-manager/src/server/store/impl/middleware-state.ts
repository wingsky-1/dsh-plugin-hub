/**
 * dsh-mcp-manager — 中间层用户状态与目录缓存持久化（单一事实源）。
 */

import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { ProjectUnit } from "../../connection/interface.ts";
import {
  catalogFile,
  fileMode,
  readJsonFile,
  readTextFileStrict,
  replaceFile,
  userStatePath,
  writeFileAtomic,
} from "../../shared/interface.ts";

/** 用户已禁用的工具集合（root → server → tool 列表）。root 为 @global 时跨工作空间共享。 */
export type DisabledToolsMap = Map<string, Map<string, Set<string>>>;

/** 同一文件的两类状态共享读、合并、写事务队列。 */
const stateTransactions = new Map<string, Promise<void>>();

function enqueueStateTransaction(file: string, task: () => Promise<void>): Promise<void> {
  const key = resolve(file);
  const previous = stateTransactions.get(key) ?? Promise.resolve();
  const current = previous.then(task, task);
  stateTransactions.set(key, current);
  return current.finally(() => {
    if (stateTransactions.get(key) === current) stateTransactions.delete(key);
  });
}

/** 登记路径走写队列；自定义路径沿用默认权限，共享同一替换和清理逻辑。 */
async function writeStateFile(file: string, data: string): Promise<void> {
  try {
    fileMode(file);
  } catch {
    await mkdir(dirname(file), { recursive: true });
    return replaceFile(file, data, null);
  }
  return writeFileAtomic(file, data);
}

/** userDisabled 持久化文件路径（名字与权限的物理定义在 server/shared/paths.ts，I7 单源）。 */
export function userStateFile() {
  return userStatePath();
}

type Names = Record<string, string[]>;
interface UserState {
  version?: 1;
  disabled?: Names;
  disabledTools?: Record<string, Names>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNames(value: unknown): value is Names {
  return (
    isRecord(value) &&
    Object.values(value).every(
      (names) => Array.isArray(names) && names.every((name) => typeof name === "string"),
    )
  );
}

function parseState(text: string): UserState {
  const data: unknown = JSON.parse(text);
  if (
    !isRecord(data) ||
    (data.version !== undefined && data.version !== 1) ||
    (data.disabled !== undefined && !isNames(data.disabled)) ||
    (data.disabledTools !== undefined &&
      (!isRecord(data.disabledTools) || !Object.values(data.disabledTools).every(isNames)))
  ) {
    throw new SyntaxError("invalid user state");
  }
  return data;
}

/** 仅加载时容忍损坏 JSON。真实 I/O 错误必须穿透至 initMiddleware。 */
async function loadState(file: string): Promise<Record<string, unknown>> {
  const text = await readTextFileStrict(file);
  if (text === null) return {};
  try {
    const data: unknown = JSON.parse(text);
    return isRecord(data) ? data : {};
  } catch {
    return {};
  }
}

export async function loadUserState(file: string): Promise<Map<string, Set<string>>> {
  const { disabled } = await loadState(file);
  const out = new Map<string, Set<string>>();
  if (isRecord(disabled)) {
    for (const [root, names] of Object.entries(disabled)) {
      if (Array.isArray(names))
        out.set(root, new Set(names.filter((name) => typeof name === "string")));
    }
  }
  return out;
}

type Warn = (message: string) => void;

/** 两类状态共用一个事务和磁盘快照。失败告警不携带路径、文件片段或错误原文。 */
function updateState(
  file: string,
  apply: (state: UserState) => void,
  warn: Warn = (message) => process.emitWarning(message),
): Promise<void> {
  return enqueueStateTransaction(file, async () => {
    try {
      const text = await readTextFileStrict(file);
      const state = text === null ? {} : parseState(text);
      apply(state);
      await writeStateFile(file, JSON.stringify({ ...state, version: 1 }, null, 2));
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException | null)?.code;
      const reason =
        cause instanceof SyntaxError
          ? "invalid JSON or state"
          : typeof code === "string" && /^E[A-Z0-9]{1,20}$/.test(code)
            ? code
            : "I/O error";
      warn(`dsh-mcp-manager: user state save failed (${reason})`);
    }
  });
}

/** 只替换已载入的 root；显式空集合表示解除该 root 的禁用。 */
export function saveUserState(
  file: string,
  units: Map<string, ProjectUnit>,
  warn?: Warn,
): Promise<void> {
  const snapshot = new Map([...units].map(([root, unit]) => [root, [...unit.userDisabled].sort()]));
  return updateState(
    file,
    (state) => {
      const merged = new Map(Object.entries(state.disabled ?? {}));
      for (const [root, names] of snapshot) {
        if (names.length) merged.set(root, names);
        else merged.delete(root);
      }
      state.disabled = Object.fromEntries(merged);
    },
    warn,
  );
}

/** 目录缓存文件路径（每工作空间一份；root 哈希防路径注入；落点单源在 server/shared/paths.ts）。 */
export function catalogCacheFileFor(root: string) {
  const hash = createHash("sha256").update(root).digest("hex").slice(0, 16);
  return catalogFile(hash);
}

/** 磁盘 last-good 目录文件中的单服务器条目（与 middleware persistCatalog
 * 落盘结构一致；读取端单一解析源）。 */
export interface PersistedCatalogServer {
  discoveredAt: number;
  tools: Array<{ name: string; description: string }>;
}

/** 清洗磁盘条目中的工具清单：回答「哪些工具条目可用？」——逐条校验 name 为字符串、
 * description 缺失置空串；非数组输入视为空清单。文件可读性与服务器定位在
 * readCatalogServerFromDisk 内（不同问题）。 */
function cleanPersistedTools(tools: unknown): Array<{ name: string; description: string }> {
  const out: Array<{ name: string; description: string }> = [];
  if (!Array.isArray(tools)) return out;
  for (const tool of tools) {
    const toolRec = tool as { name?: unknown; description?: unknown } | undefined;
    if (typeof toolRec !== "object" || toolRec === null || typeof toolRec.name !== "string")
      continue;
    out.push({
      name: toolRec.name,
      description: typeof toolRec.description === "string" ? toolRec.description : "",
    });
  }
  return out;
}

/**
 * 读取 root 的磁盘 last-good 目录缓存中**单个服务器**的工具目录。
 * 缺失 / 损坏 / 无该服务器 → undefined（容错不抛）。
 * 用途：能力目录注入端（manager.catalogViewFor）在中间层单元尚未创建时兜底
 * 读盘，避免 pre-step 触发连接副作用；与 middleware.loadCatalogCache 同源解析。
 */
export async function readCatalogServerFromDisk(
  file: string,
  serverName: string,
): Promise<PersistedCatalogServer | undefined> {
  try {
    const parsed = await readJsonFile<{ entries?: Record<string, unknown> } | null>(file);
    const entry = locatePersistedEntry(parsed, serverName);
    if (!isPersistedRecord(entry)) return undefined;
    const rec: { discoveredAt?: unknown; tools?: unknown } = entry;
    return {
      discoveredAt: typeof rec.discoveredAt === "number" ? rec.discoveredAt : 0,
      tools: cleanPersistedTools(rec.tools),
    };
  } catch {
    // 损坏缓存忽略
    return undefined;
  }
}

/** 落盘载荷收窄：非空对象才有可按键读取的形态，其余一律视作「没有这一项」。 */
function isPersistedRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** 从落盘载荷里定位**单个服务器**的原始条目：回答「这一项在哪？」——载荷缺失/异形、
 *  entries 缺失/异形、以及未命中该名字，一律 undefined（与原守卫逐项同口径，未改判定顺序）。
 *  条目自身的形状清洗在 cleanPersistedTools / readCatalogServerFromDisk 内（不同问题）。 */
function locatePersistedEntry(parsed: unknown, serverName: string): unknown {
  if (!isPersistedRecord(parsed)) return undefined;
  const entries: unknown = parsed.entries;
  if (!isPersistedRecord(entries)) return undefined;
  return entries[serverName];
}

/** 从持久化载荷解析 disabledTools 三层结构（损坏/缺失 → 空；容错不抛）。
 *  阶段 6 自 middleware-utils.ts 并入（状态域归属；loadDisabledTools 同文件引用）。 */
export function parseDisabledTools(raw: unknown): DisabledToolsMap {
  const out: DisabledToolsMap = new Map();
  if (typeof raw !== "object" || raw === null) return out;
  for (const [root, servers] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof servers !== "object" || servers === null) continue;
    const serverMap = new Map<string, Set<string>>();
    for (const [server, tools] of Object.entries(servers as Record<string, unknown>)) {
      if (!Array.isArray(tools)) continue;
      const set = new Set<string>(
        tools.filter((tool): tool is string => typeof tool === "string" && tool !== ""),
      );
      if (set.size > 0) serverMap.set(server, set);
    }
    if (serverMap.size > 0) out.set(root, serverMap);
  }
  return out;
}

/** 加载工具级禁用，读取错误交给装配层处理。 */
export async function loadDisabledTools(file: string): Promise<DisabledToolsMap> {
  return parseDisabledTools((await loadState(file)).disabledTools);
}

interface ToolChange {
  root: string;
  server: string;
  tool: string;
  disabled: boolean;
}

/** 只改指定工具。内存视图可能早于磁盘，不能用它覆盖同名服务上的其它变更。 */
function changeTool(
  merged: Map<string, Names>,
  { root, server, tool, disabled }: ToolChange,
): void {
  const servers = new Map(Object.entries(merged.get(root) ?? {}));
  const tools = new Set(servers.get(server));
  if (disabled) tools.add(tool);
  else tools.delete(tool);
  if (tools.size) servers.set(server, [...tools].sort());
  else servers.delete(server);
  if (servers.size) merged.set(root, Object.fromEntries(servers));
  else merged.delete(root);
}

/** 直接调用按传入 root 替换（空表为显式清除），管理器只提交单个工具的变更。 */
export function saveDisabledTools(
  file: string,
  changes: DisabledToolsMap | ToolChange,
  warn?: Warn,
): Promise<void> {
  const snapshot =
    changes instanceof Map
      ? new Map(
          [...changes].map(([root, servers]) => [
            root,
            Object.fromEntries(
              [...servers]
                .filter(([, tools]) => tools.size > 0)
                .map(([server, tools]) => [server, [...tools].sort()]),
            ),
          ]),
        )
      : { ...changes };
  return updateState(
    file,
    (state) => {
      const merged = new Map(Object.entries(state.disabledTools ?? {}));
      if (snapshot instanceof Map) {
        for (const [root, servers] of snapshot) {
          if (Object.keys(servers).length) merged.set(root, servers);
          else merged.delete(root);
        }
      } else {
        changeTool(merged, snapshot);
      }
      state.disabledTools = Object.fromEntries(merged);
    },
    warn,
  );
}
