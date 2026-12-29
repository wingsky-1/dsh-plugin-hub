/**
 * Windows-safe pnpm CLI entrypoint resolution for Node child processes.
 *
 * On Windows, `pnpm` is commonly installed as a `pnpm.cmd` batch shim.
 * `spawnSync("pnpm", ...)` without a shell fails with `ENOENT`, and invoking
 * `pnpm.cmd` directly without `shell: true` fails with `EINVAL` on Node 22+.
 *
 * This module resolves `{ command, prefixArgs }` so callers can always pass an
 * argument array directly to `spawnSync` / `execFileSync` with `shell: false`:
 * - Non-win32 platforms keep `{ command: "pnpm", prefixArgs: [] }`.
 * - On win32, verified `npm_execpath` pointing to an existing absolute `pnpm.{cjs,mjs,js}`
 *   (executed via `process.execPath`) or `pnpm.exe` (executed directly) is used first.
 * - Otherwise, PATH x PATHEXT is scanned for a direct executable (`pnpm.exe`/`.com`),
 *   a Node JS entrypoint, or a `.cmd`/`.bat` shim statically parsed (never executed,
 *   never via a shell) for either a verified absolute `pnpm.{cjs,mjs,js}` entrypoint
 *   launched by `node` (with allowlisted flags) or, when no JS entry matches, a simple
 *   direct forward to an existing absolute `pnpm.exe` whose trailing tokens are empty
 *   or only `%*` (official standalone `pnpm setup` / `install.ps1` layout).
 * - Out of scope (rejected): executables whose basename is not `pnpm.exe` (e.g. `cmd.exe`),
 *   relative or non-existent paths, `pnpm.exe` with extra hardcoded arguments, batch
 *   control flow (`if`/`for`/custom env vars), unquoted `^`, line continuations, or
 *   unclosed quotes.
 */
import { readFileSync, statSync } from "node:fs";
import { win32 as pathWin32 } from "node:path";

const PNPM_JS_ENTRY = /^pnpm\.(?:cjs|mjs|js)$/i;
const PNPM_EXE_ENTRY = /^pnpm\.exe$/i;
const BATCH_COMMENT_RE = /^\s*(?:@?rem(?:\s|$)|::)/i;
const NODE_LAUNCHER_BASENAME_RE = /^node(?:\.exe)?$/i;
const NODE_LAUNCHER_VAR_RE = /^%(?:_prog|node|node_exe)%$/i;
const ALLOWED_NODE_FLAGS = new Set(["--no-deprecation", "--no-warnings", "--enable-source-maps"]);
const DEFAULT_PATHEXT = ".COM;.EXE;.BAT;.CMD";
const FALLBACK_EXTENSIONS = [".com", ".exe", ".bat", ".cmd"];
const DIRECT_PNPM_EXTENSIONS = new Set([".exe", ".com"]);
const NODE_PNPM_EXTENSIONS = new Set([".js", ".mjs", ".cjs"]);
const SHIM_PNPM_EXTENSIONS = new Set([".cmd", ".bat"]);

function hasProvidedNpmExecPath(env) {
  const value = envValue(env, "npm_execpath");
  return typeof value === "string" && value.trim() !== "";
}

function missingPnpmMessage(env) {
  const pathPart =
    "PATH 上没有可直跑的 pnpm.exe/pnpm.com 或可静态解析出受支持入口（pnpm.js/pnpm.cjs/pnpm.mjs 或直接转发的 pnpm.exe）的 pnpm.cmd/pnpm.bat";
  if (hasProvidedNpmExecPath(env)) {
    return (
      "未找到可用的 pnpm CLI：npm_execpath 已提供，但 npm_execpath 指向了非受支持的 pnpm 入口类型、" +
      "非绝对路径或不存在的文件（支持存在的绝对路径 pnpm.js/pnpm.cjs/pnpm.mjs 或 pnpm.exe），且" +
      pathPart
    );
  }
  return (
    "未找到可用的 pnpm CLI：npm_execpath 未提供，且" +
    pathPart +
    "（可用 pnpm run 启动以提供 npm_execpath）"
  );
}

function defaultFileExists(filePath) {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function defaultReadFile(filePath) {
  return readFileSync(filePath, "utf8");
}

function isPnpmJsEntry(file) {
  return (
    typeof file === "string" &&
    pathWin32.isAbsolute(file) &&
    PNPM_JS_ENTRY.test(pathWin32.basename(file))
  );
}

function isPnpmExeEntry(file) {
  return (
    typeof file === "string" &&
    pathWin32.isAbsolute(file) &&
    PNPM_EXE_ENTRY.test(pathWin32.basename(file))
  );
}

function envValue(env, name) {
  if (!env || typeof env !== "object") return undefined;
  const exact = env[name];
  if (exact !== undefined) return exact;
  const target = name.toLowerCase();
  const key = Object.keys(env).find((candidate) => candidate.toLowerCase() === target);
  return key === undefined ? undefined : env[key];
}

function expandShimVars(value, shimDir) {
  return value.replace(/%~dp0/gi, () => `${shimDir}\\`).replace(/%dp0%/gi, () => `${shimDir}\\`);
}

function isBatchSeparator(ch) {
  return ch === "&" || ch === "|";
}

function endsWithUnquotedCaret(line) {
  let inQuotes = false;
  let escaped = false;
  for (const ch of line) {
    const wasEscaped = escaped;
    escaped = !wasEscaped && !inQuotes && ch === "^";
    if (!wasEscaped && ch === '"') inQuotes = !inQuotes;
  }
  return escaped;
}

function splitBatchSegments(line) {
  const segments = [];
  let current = "";
  let inQuotes = false;
  let escaped = false;
  for (const ch of line) {
    const wasEscaped = escaped;
    escaped = !wasEscaped && !inQuotes && ch === "^";
    if (!wasEscaped && !inQuotes && isBatchSeparator(ch)) {
      segments.push(current);
      current = "";
      continue;
    }
    if (!wasEscaped && ch === '"') inQuotes = !inQuotes;
    current += ch;
  }
  segments.push(current);
  return segments;
}

function tokenizeBatchSegment(segment) {
  const tokens = [];
  let current = "";
  let hasToken = false;
  let inQuotes = false;
  for (const ch of segment) {
    if (!inQuotes && ch === "^") return null;
    if (ch === '"') {
      inQuotes = !inQuotes;
      hasToken = true;
    } else if (!inQuotes && /\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = "";
        hasToken = false;
      }
    } else {
      current += ch;
      hasToken = true;
    }
  }
  if (inQuotes) return null;
  if (hasToken) tokens.push(current);
  return tokens;
}

function isNodeLauncher(token) {
  if (!token) return false;
  if (NODE_LAUNCHER_VAR_RE.test(token)) return true;
  return NODE_LAUNCHER_BASENAME_RE.test(pathWin32.basename(token));
}

function isAllowedNodeFlag(token) {
  return ALLOWED_NODE_FLAGS.has(token.toLowerCase());
}

function extractNodeScriptArg(tokens) {
  if (tokens.length < 2) return undefined;
  let index = 0;
  let launcher = tokens[0].replace(/^@+/, "");
  if (launcher.toLowerCase() === "call") {
    index = 1;
    launcher = (tokens[1] ?? "").replace(/^@+/, "");
  }
  if (!isNodeLauncher(launcher)) return undefined;
  index += 1;
  while (index < tokens.length && isAllowedNodeFlag(tokens[index])) {
    index += 1;
  }
  const script = tokens[index];
  if (!script || script.startsWith("-")) return undefined;
  return script;
}

function jsEntryFromSegment(segment, shimDir) {
  const tokens = tokenizeBatchSegment(segment);
  if (!tokens || tokens.length < 2) return undefined;
  const expanded = tokens.map((token) => expandShimVars(token, shimDir));
  const raw = extractNodeScriptArg(expanded);
  if (raw === undefined) return undefined;
  const candidate = pathWin32.normalize(raw.trim());
  return isPnpmJsEntry(candidate) ? candidate : undefined;
}

function exeEntryFromSegment(segment, shimDir, fileExists) {
  const tokens = tokenizeBatchSegment(segment);
  if (!tokens || tokens.length === 0) return undefined;
  const rest = tokens.slice(1);
  if (rest.length > 1 || (rest.length === 1 && rest[0] !== "%*")) return undefined;
  const launcher = expandShimVars(tokens[0].replace(/^@+/, ""), shimDir);
  const candidate = pathWin32.normalize(launcher);
  if (!isPnpmExeEntry(candidate) || !fileExists(candidate)) return undefined;
  return candidate;
}

function collectShimSegments(text) {
  const segments = [];
  let skipContinuation = false;
  for (const line of text.split(/\r?\n/)) {
    if (!skipContinuation && BATCH_COMMENT_RE.test(line)) continue;
    const continuesNext = endsWithUnquotedCaret(line);
    if (skipContinuation || continuesNext) {
      skipContinuation = continuesNext;
      continue;
    }
    for (const segment of splitBatchSegments(line)) {
      const trimmed = segment.trim();
      if (!trimmed || BATCH_COMMENT_RE.test(trimmed) || trimmed.startsWith(":")) continue;
      segments.push(trimmed);
    }
  }
  return segments;
}

function invocationFromShim(shimPath, context) {
  let text;
  try {
    text = context.readFile(shimPath);
  } catch {
    return undefined;
  }
  const shimDir = pathWin32.dirname(shimPath);
  const segments = collectShimSegments(text);
  for (const segment of segments) {
    const entry = jsEntryFromSegment(segment, shimDir);
    if (entry !== undefined && context.fileExists(entry)) {
      return { command: context.execPath, prefixArgs: [entry] };
    }
  }
  for (const segment of segments) {
    const exe = exeEntryFromSegment(segment, shimDir, context.fileExists);
    if (exe !== undefined) return { command: exe, prefixArgs: [] };
  }
  return undefined;
}

function pathExtensions(env) {
  const raw = envValue(env, "PATHEXT") ?? DEFAULT_PATHEXT;
  const extensions = [
    ...new Set(
      String(raw)
        .split(";")
        .map((ext) => ext.trim().toLowerCase())
        .filter((ext) => ext.startsWith(".")),
    ),
  ];
  return extensions.length === 0 ? FALLBACK_EXTENSIONS : extensions;
}

function pathDirectories(env) {
  const raw = envValue(env, "PATH") ?? "";
  return String(raw)
    .split(";")
    .map((rawDir) => rawDir.trim().replace(/^"(.*)"$/, "$1"))
    .filter((dir) => dir !== "" && pathWin32.isAbsolute(dir));
}

function invocationFromNpmExecPath(env, execPath, fileExists) {
  const npmExecPath = envValue(env, "npm_execpath");
  if (typeof npmExecPath !== "string") return undefined;
  const candidate = pathWin32.normalize(npmExecPath);
  if (!fileExists(candidate)) return undefined;
  if (isPnpmExeEntry(candidate)) return { command: candidate, prefixArgs: [] };
  if (isPnpmJsEntry(candidate)) return { command: execPath, prefixArgs: [candidate] };
  return undefined;
}

function invocationForCandidate(candidate, ext, context) {
  if (!context.fileExists(candidate)) return undefined;
  if (DIRECT_PNPM_EXTENSIONS.has(ext)) return { command: candidate, prefixArgs: [] };
  if (NODE_PNPM_EXTENSIONS.has(ext)) {
    return { command: context.execPath, prefixArgs: [candidate] };
  }
  if (!SHIM_PNPM_EXTENSIONS.has(ext)) return undefined;
  return invocationFromShim(candidate, context);
}

function invocationFromPath(env, context) {
  const extensions = pathExtensions(env);
  for (const dir of pathDirectories(env)) {
    for (const ext of extensions) {
      const candidate = pathWin32.join(dir, `pnpm${ext}`);
      const invocation = invocationForCandidate(candidate, ext, context);
      if (invocation !== undefined) return invocation;
    }
  }
  return undefined;
}

/**
 * Resolve `{ command, prefixArgs }` for invoking pnpm without a shell.
 *
 * @param {{
 *   platform?: NodeJS.Platform,
 *   env?: NodeJS.ProcessEnv,
 *   execPath?: string,
 *   fileExists?: (filePath: string) => boolean,
 *   readFile?: (filePath: string) => string,
 * }} [options]
 * @returns {{ command: string, prefixArgs: string[] }}
 */
export function resolvePnpmInvocation(options = {}) {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") return { command: "pnpm", prefixArgs: [] };

  const env = options.env ?? process.env;
  const execPath = options.execPath ?? process.execPath;
  const fileExists = options.fileExists ?? defaultFileExists;

  const fromNpmExecPath = invocationFromNpmExecPath(env, execPath, fileExists);
  if (fromNpmExecPath !== undefined) return fromNpmExecPath;

  const context = {
    execPath,
    fileExists,
    readFile: options.readFile ?? defaultReadFile,
  };
  const fromPath = invocationFromPath(env, context);
  if (fromPath !== undefined) return fromPath;

  throw new Error(missingPnpmMessage(env));
}
