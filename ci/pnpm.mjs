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
 * - On win32, verified `npm_execpath` pointing to an existing `pnpm.{cjs,mjs,js}`
 *   is executed via `process.execPath`.
 * - Otherwise, PATH x PATHEXT is scanned for a direct executable (`pnpm.exe`/`.com`),
 *   a Node JS entrypoint, or a `.cmd`/`.bat` shim statically parsed (never executed)
 *   for a verified absolute `pnpm.{cjs,mjs,js}` entrypoint.
 */
import { readFileSync, statSync } from "node:fs";
import { win32 as pathWin32 } from "node:path";

const PNPM_JS_ENTRY = /^pnpm\.(?:cjs|mjs|js)$/i;
const DEFAULT_PATHEXT = ".COM;.EXE;.BAT;.CMD";
const FALLBACK_EXTENSIONS = [".com", ".exe", ".bat", ".cmd"];
const DIRECT_PNPM_EXTENSIONS = new Set([".exe", ".com"]);
const NODE_PNPM_EXTENSIONS = new Set([".js", ".mjs", ".cjs"]);
const SHIM_PNPM_EXTENSIONS = new Set([".cmd", ".bat"]);
const MISSING_PNPM_MESSAGE =
  "未找到可用的 pnpm CLI：npm_execpath 未指向存在的 pnpm JS 入口（绝对路径，basename 须为 pnpm.js/pnpm.cjs/pnpm.mjs），且 PATH 上没有可解析出有效 JS 入口的 pnpm.cmd/pnpm.bat 或可直跑的 pnpm.exe/pnpm.com（可用 pnpm run 启动以提供 npm_execpath）";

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

function envValue(env, name) {
  if (!env || typeof env !== "object") return undefined;
  const exact = env[name];
  if (exact !== undefined) return exact;
  const target = name.toLowerCase();
  const key = Object.keys(env).find((candidate) => candidate.toLowerCase() === target);
  return key === undefined ? undefined : env[key];
}

function stripBatchComments(text) {
  return text
    .split(/\r?\n/)
    .filter((line) => !/^\s*(?:@?rem(?:\s|$)|::)/i.test(line))
    .join("\n");
}

function collectShimCandidates(activeText) {
  const candidates = [];
  for (const match of activeText.matchAll(/"([^"\r\n]*pnpm\.[cm]?js)"/gi)) {
    candidates.push(match[1]);
  }
  for (const match of activeText.matchAll(
    /(?:^|\s)([A-Za-z]:[\\/][^\s"']*?pnpm\.[cm]?js)(?=[\s"']|$)/gim,
  )) {
    candidates.push(match[1]);
  }
  return candidates;
}

function pnpmEntryFromShim(shimPath, readFile, fileExists) {
  let text;
  try {
    text = readFile(shimPath);
  } catch {
    return undefined;
  }
  const shimDir = pathWin32.dirname(shimPath);
  const expanded = text
    .replace(/%~dp0/gi, () => `${shimDir}\\`)
    .replace(/%dp0%/gi, () => `${shimDir}\\`);
  const active = stripBatchComments(expanded);
  for (const raw of collectShimCandidates(active)) {
    const candidate = pathWin32.normalize(raw.trim());
    if (isPnpmJsEntry(candidate) && fileExists(candidate)) return candidate;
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
  if (!isPnpmJsEntry(npmExecPath)) return undefined;
  const candidate = pathWin32.normalize(npmExecPath);
  if (!fileExists(candidate)) return undefined;
  return { command: execPath, prefixArgs: [candidate] };
}

function invocationForCandidate(candidate, ext, context) {
  if (!context.fileExists(candidate)) return undefined;
  if (DIRECT_PNPM_EXTENSIONS.has(ext)) return { command: candidate, prefixArgs: [] };
  if (NODE_PNPM_EXTENSIONS.has(ext)) {
    return { command: context.execPath, prefixArgs: [candidate] };
  }
  if (!SHIM_PNPM_EXTENSIONS.has(ext)) return undefined;
  const entry = pnpmEntryFromShim(candidate, context.readFile, context.fileExists);
  return entry === undefined ? undefined : { command: context.execPath, prefixArgs: [entry] };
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

  throw new Error(MISSING_PNPM_MESSAGE);
}
