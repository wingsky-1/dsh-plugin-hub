// 仓库根 shared/ 源码解析（Vitest 本地/覆盖率面专用）。
//
// 背景：shared/*.ts 由 tsc 原地 emit 到同目录的 .js（outDir "."），各包 src 与
// 测试用相对说明符 import `../../shared/<name>.js`。istanbul 只插桩「被 import 且
// 落在覆盖率 include 面」的文件，而 include 面只收 .ts；于是测试加载 emit 产物
// .js 时，shared/*.ts 源码恒显示 0%。本模块把这类相对说明符映射回同名的 .ts/.tsx
// 源文件。
//
// 只处理：仓库内文件的相对说明符、目标位于 <repoRoot>/shared/、且源 sibling 存在。
// 非相对说明符、node_modules、包内 `src/shared/*`、缺失源 sibling 一律返回 null，
// 由 Vite 正常解析继续处理，不改变既有行为。
//
// 注意：Stryker 分片配置（ci/quality.mjs 生成的 coverage/stryker/*.vitest.config.ts）
// 故意不引用本插件——变异测试直接 import shared/*.ts（shared/test/**/*.mutation.test.ts），
// 不依赖该别名。

import { existsSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

/** target 是否严格位于 root 内（root 自身不算）。 */
function isInside(root, target) {
  const rel = relative(root, target);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** 路径是否含 node_modules 段（按仓库根相对路径判定，跨平台分隔符均识别）。 */
function hasNodeModulesSegment(root, target) {
  return relative(root, target).split(/[\\/]/).includes("node_modules");
}

/** 仓库内且非 node_modules 的文件路径。 */
function isRepoFilePath(root, target) {
  return isInside(root, target) && !hasNodeModulesSegment(root, target);
}

/** 仅接受 `.js` 结尾的相对说明符。 */
function isRelativeJsSpecifier(specifier) {
  if (typeof specifier !== "string" || !specifier.endsWith(".js")) return false;
  return specifier.startsWith("./") || specifier.startsWith("../");
}

/** 找 target（.js）的同名 .ts / .tsx 源 sibling（.ts 优先）。 */
function sourceSiblingOf(target, fileExists) {
  const stem = target.slice(0, -".js".length);
  for (const extension of [".ts", ".tsx"]) {
    const candidate = `${stem}${extension}`;
    if (fileExists(candidate)) return candidate;
  }
  return null;
}

/**
 * 把相对 `shared/**\/*.js` 说明符解析为同目录 `.ts` / `.tsx` 源文件。
 *
 * @param {string} specifier 导入说明符（仅相对路径且以 .js 结尾才参与）。
 * @param {string} importer 发起导入的绝对文件路径。
 * @param {string} repoRoot 仓库根绝对路径。
 * @param {(path: string) => boolean} [fileExists] 文件存在判定（测试注入用）。
 * @returns {string | null} 存在的源文件绝对路径；不适用/缺失时 null。
 */
export function resolveSharedSource(specifier, importer, repoRoot, fileExists = existsSync) {
  if (typeof importer !== "string" || importer.length === 0) return null;
  if (!isRelativeJsSpecifier(specifier)) return null;

  const root = resolve(repoRoot);
  const importerPath = resolve(importer);
  if (!isRepoFilePath(root, importerPath)) return null;

  const target = resolve(dirname(importerPath), specifier);
  if (!isInside(resolve(root, "shared"), target) || !isRepoFilePath(root, target)) return null;
  return sourceSiblingOf(target, fileExists);
}
