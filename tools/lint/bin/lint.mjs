#!/usr/bin/env node
/**
 * 仓库 lint 入口（#722 阶段五）。
 *
 * 为什么包一层而不直接跑 eslint：ESLint 的 basePath 由 cwd 决定，而 `eslint` 可执行文件位于
 * tools/lint/node_modules —— 直接在子包目录里跑会让配置文件中的 `files` 模式、以及 lint-staged
 * 传入的仓库根相对路径双双错位。这里把 cwd 恒定在仓库根，使两条路径口径统一。
 *
 * #764 落地项 A2：本入口同时是**警告预算**的执行点。ESLint 自带的 `--max-warnings` 在这里
 * 无效——参数会被下方的 `argv.filter` 静默丢弃，照抄 CLI 用法等于没有预算（实测）。故预算在
 * 此处对 errorCount + warningCount 求和判定，阈值取 ci/policy.json 的
 * `quality.global.lintWarnings`；预算只许降，上调由 CI 阈值棘轮判红。
 */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { ESLint } from "eslint";

const LINT_PKG = dirname(dirname(fileURLToPath(import.meta.url)));
const REPO_ROOT = join(LINT_PKG, "..", "..");
const POLICY = join(REPO_ROOT, "ci", "policy.json");

/**
 * 判定失败的出口。为什么用 `process.exitCode` 而不是 `process.exit()`：后者会在**管道**下截断
 * 尚未冲刷的异步 stdout（实测：`| grep` 时汇总行整行丢失，重定向到文件则正常）——CI 日志正是
 * 走管道，判据结论本身被吞掉就等于没有结论。自然退出会让 Node 冲完缓冲。
 *
 * 取值只升不降：多个判据同时失败时保留最严的那个（2 = 环境/配置故障，高于 1 = 判红）。
 */
function fail(code) {
  process.exitCode = Math.max(process.exitCode ?? 0, code);
}

/**
 * 默认 lint 面：手写源码与其配置，不含构建产物（忽略规则见 eslint.config.js）。
 *
 * 为什么写成文件级 glob 而非目录：ESLint 的 lintFiles 对裸目录模式（形如「包目录 + src」）
 * 报 file-not-found，必须展开到文件；且扩展名要逐个列出，花括号写法匹配不到 .d.mts 一类多段后缀。
 */
const SOURCE_EXT = "{ts,tsx,mts,cts,js,mjs,cjs}";
const DEFAULT_PATTERNS = [
  `packages/*/src/**/*.${SOURCE_EXT}`,
  `packages/*/test/**/*.${SOURCE_EXT}`,
  `shared/**/*.${SOURCE_EXT}`,
  `scripts/**/*.${SOURCE_EXT}`,
  "tools/lint/eslint.config.js",
  "tools/lint/bin/*.mjs",
  "tools/lint/rules/*.js",
  "tools/lint/test/*.mjs",
  `vitest.config.${SOURCE_EXT}`,
];

/**
 * 读取并校验 lint / complexity 阈值。失败一律 fail-closed（exit 2）：配置被摘除或写坏时若
 * 静默放行，等于让既有规则自行消失。ESLint 配置也会独立校验；此处先校验是为了给入口保留明确
 * 的 exit 2 故障分类，而不是让配置加载异常落成普通 lint error。
 */
function integerAtLeast(value, minimum) {
  return typeof value === "number" && Number.isInteger(value) && value >= minimum;
}

function policyConfigProblem(policy) {
  const quality = policy?.quality?.global;
  const { cyclomatic, cognitive } = quality?.complexity ?? {};
  if (!integerAtLeast(cyclomatic, 1) || !integerAtLeast(cognitive, 1)) {
    return `lint: ci/policy.json 的 quality.global.complexity.cyclomatic / cognitive 必须是正整数（实际 cyclomatic=${String(cyclomatic)}，cognitive=${String(cognitive)}）—— 复杂度阈值非法，fail-closed`;
  }
  if (!integerAtLeast(quality?.lintWarnings, 0)) {
    return `lint: ci/policy.json 的 quality.global.lintWarnings 必须是非负整数（实际 ${String(quality?.lintWarnings)}）—— 警告预算非法，fail-closed`;
  }
  return null;
}

function readLintConfig() {
  let policy;
  try {
    policy = JSON.parse(readFileSync(POLICY, "utf8"));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`lint: 读取或解析 ${POLICY} 失败：${message} —— 阈值事实源不可读，fail-closed`);
    process.exit(2);
  }
  const budget = policy?.quality?.global?.lintWarnings;
  const problem = policyConfigProblem(policy);
  if (problem !== null) {
    console.error(problem);
    process.exit(2);
  }
  return budget;
}

const argv = process.argv.slice(2);
const fix = argv.includes("--fix");
// 显式覆盖只服务于本地排查与用例（CI 与提交钩子一律走默认值，防绕过）
const budgetArg = argv.find((a) => a.startsWith("--max-warnings="));
const configuredBudget = readLintConfig();
const budget = budgetArg === undefined ? configuredBudget : Number(budgetArg.split("=")[1]);
if (!Number.isInteger(budget) || budget < 0) {
  console.error(`lint: --max-warnings= 需要一个非负整数（实际 ${budgetArg}）`);
  process.exit(2);
}
const patterns = argv.filter((a) => !a.startsWith("-"));
const lintedPatterns = patterns.length > 0 ? patterns : DEFAULT_PATTERNS;

const eslint = new ESLint({
  cwd: REPO_ROOT,
  overrideConfigFile: join(LINT_PKG, "eslint.config.js"),
  fix,
  // 钩子误报修复（预算 0）：lint-staged 把被忽略的 css.d.ts 显式传入时，ESLint 默认按 warning 报
  // "File ignored ..." 并计入预算，导致 staged 仅含 d.ts 即超预算。恒等 --no-warn-ignored（官方开关），
  // 被忽略文件静默跳过（0 结果），不计预算。三选一中改动最小者：无需改 lint-staged
  // glob（extglob 难全覆盖 *.d.ts/*.d.mts/*.d.cts）与 lefthook 接线，单点生效全路径（含直接调用）。
  warnIgnored: false,
});

const results = await eslint.lintFiles(lintedPatterns);
if (fix) await ESLint.outputFixes(results);

const formatter = await eslint.loadFormatter("stylish");
const output = formatter.format(results);
if (output.trim() !== "") console.log(output);

// 被抑制的消息挂在每个 result 上（ESLint 10 的 Node API 没有 getSuppressedMessages 方法）
const suppressedCount = results.reduce((n, r) => n + (r.suppressedMessages?.length ?? 0), 0);
const errorCount = results.reduce((n, r) => n + r.errorCount, 0);
const warningCount = results.reduce((n, r) => n + r.warningCount, 0);
const fileCount = results.length;
const problems = errorCount + warningCount;
console.log(
  `lint: 检查 ${fileCount} 个文件，error ${errorCount}，warning ${warningCount}（合计 ${problems} / 预算 ${budget}，来源 ci/policy.json 的 quality.global.lintWarnings）；已抑制 ${suppressedCount} 处（inline directive）`,
);
if (errorCount > 0) fail(1);

if (errorCount === 0 && problems > budget) {
  console.error(
    `lint: 问题总数 ${problems} 超出预算 ${budget}（超出 ${problems - budget}）—— 警告预算只许降不许升：` +
      "要么修掉新增问题，要么在原 issue 内取得 approved 后下调 ci/policy.json 的 quality.global.lintWarnings",
  );
  fail(1);
}
