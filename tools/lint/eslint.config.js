/**
 * 仓库 ESLint 扁平配置（#722 阶段五立；规则集扩充见 #733 后续）。
 *
 * 本文件与整个 lint 工具链一起放在 tools/lint 隔离包内：typescript-eslint 需要 TypeScript 的
 * compiler API，而仓根 typescript 是 tsgo 7.x（无 API，且根 tsc 由它提供、不可替换）。
 * 隔离带来两个约束，配置与入口都必须遵守：
 *   1. 本文件只能 import 本包声明的依赖（pnpm 严格布局下父目录解析不到子包依赖）；
 *   2. files 模式相对 basePath 解析，而 basePath 由入口的 cwd 决定——入口固定以仓库根为 cwd，
 *      故此处模式一律写成仓库根相对形式。
 *
 * 规则分三段，越靠后越具体：
 *   1. typescript-eslint 的 recommended —— **非 type-checked**：不建 program，全仓秒级完成；
 *      类型感知的规则集（strictTypeChecked）要 program、慢一个量级，留待单独评估；
 *   2. 复杂度阈值（唯一事实源是 ci/policy.json 的 quality.global.complexity）；
 *   3. eslint-config-prettier 收尾：关掉与 Prettier 重叠的格式规则。格式只由 Prettier 定，
 *      两处都能改格式的代价不是多改一次，而是「lint 说对、编辑器保存后又变回去」。
 *
 * 历史：曾有分面降级把两条规则降为 warn；P3-b/B7 起 8 处清零后两条已回 error，
 * R1 零命中，降级机制已摘除（见 git 历史）。
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import tseslint from "typescript-eslint";
import sonarjs from "eslint-plugin-sonarjs";
import prettierConfig from "eslint-config-prettier/flat";
import { COVERAGE_PROJECTS, PACKAGE_LAYERS, ROOT_LAYERS } from "../../ci/test-layers.mjs";
import testFixtureLifecycle from "./rules/test-fixture-lifecycle.js";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));

let policy;
try {
  policy = JSON.parse(readFileSync(new URL("../../ci/policy.json", import.meta.url), "utf8"));
} catch (err) {
  throw new Error(
    `ci/policy.json 读取或解析失败：${err instanceof Error ? err.message : String(err)} —— 阈值事实源不可读，fail-closed`,
    { cause: err },
  );
}

function positiveInteger(path, label) {
  const value = path.split(".").reduce((node, key) => node?.[key], policy?.quality?.global ?? {});
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new Error(
      `ci/policy.json 的 ${label} 必须是正整数（实际 ${String(value)}）—— 阈值事实源非法，fail-closed`,
    );
  }
  return value;
}

const cyclomatic = positiveInteger("complexity.cyclomatic", "quality.global.complexity.cyclomatic");
const cognitive = positiveInteger("complexity.cognitive", "quality.global.complexity.cognitive");

// 手写源码面：逐扩展名显式列出，花括号写法匹配不到 .d.mts 一类的多段后缀。
const TS_SOURCES = ["**/*.ts", "**/*.tsx", "**/*.mts", "**/*.cts"];
const JS_SOURCES = ["**/*.js", "**/*.mjs", "**/*.cjs"];

/**
 * 覆盖率/变异测量层（#1243）：唯一事实源是 `ci/test-layers.mjs` 的 COVERAGE_PROJECTS；
 * 层目录从层 glob 的前缀派生，缺失定义直接抛错（fail-closed，不允许静默漏扫）。
 * 另含各包 test 根下的共享 helper（支撑模块，被测量层测试直接 import）。
 *
 * e2e / bundle 层不进覆盖率与变异（见 docs/DEVELOPMENT.md 测试分层表），故不在此面。
 */
const TEST_FIXTURE_PLUGIN = "dshTestFixture";
const TEST_FIXTURE_RULE = `${TEST_FIXTURE_PLUGIN}/no-production-call-in-static-scope`;
const MEASURED_TEST_FILE_EXTS = "{ts,tsx,mts,cts,js,mjs,cjs}";

function measuredTestFilePatterns() {
  const patterns = [];
  for (const name of COVERAGE_PROJECTS) {
    const packageGlob = PACKAGE_LAYERS[name];
    const rootGlob = packageGlob === undefined ? ROOT_LAYERS[name] : undefined;
    const glob = packageGlob ?? rootGlob;
    if (typeof glob !== "string") {
      throw new Error(
        `测量层 ${String(name)} 在 ci/test-layers.mjs 中缺少层 glob —— 静态夹具规则覆盖面不可确定，fail-closed`,
      );
    }
    const dir = glob.split("/**/")[0];
    patterns.push(`${packageGlob ? "packages/*/" : ""}${dir}/**/*.${MEASURED_TEST_FILE_EXTS}`);
  }
  patterns.push(`packages/*/test/helpers.${MEASURED_TEST_FILE_EXTS}`);
  patterns.push(`packages/*/test/client-helpers.${MEASURED_TEST_FILE_EXTS}`);
  return patterns;
}

// 构建产物、依赖与本地草稿不参与 lint；声明文件没有实现体，复杂度门禁对其无意义。
//
// 构建产物按**具体位置**排除（`packages/*/lib/**`）而不是写成 `**/lib/**`：后者会把
// `scripts/lib/**`（15 文件 / 2600 余行门禁共享实现，是源码不是产物）一并吞掉，且吞得
// 无声——那些文件不受复杂度门禁、不受 no-var、不受任何规则约束，命中数为 0 看起来像
// 「很干净」。lint 工具链的隔离由 tools/lint 包结构与评审把关。
const IGNORES = [
  "**/node_modules/**",
  "packages/*/lib/**",
  "coverage/**",
  ".maintenance-drafts/**",
  "**/*.d.ts",
  "**/*.d.mts",
  "**/*.d.cts",
  // shared/ 的 JS 是 **tsc 原地 emit 的构建产物**，与 .ts 源码同目录（#1028 起 shared 已
  // TS 化，版本库里只允许有 .ts 源码）。
  // 忽略理由与上面 `packages/*/lib/**` 同源——重复检查一份 emit 产物，而不是消化源码存量：
  // 不加这三条时，`pnpm build` 之后 shared/*.js 会重新进入 lint 面并按形状规则判红
  // （实测 sse-hub.js 的 134 行），而同一份逻辑的 .ts 源码仍会被正常检查。
  //
  // 三条 pattern 与 .gitignore:18/21/25 **逐位置对应**，且只覆盖 gitignore 已列的层级：
  // 不写 `shared/**`（那会把 shared 下的 TS 源码整体踢出 lint 面），也不碰 scripts/lib
  //（它是门禁源码而非产物，见本文件上方「**/lib/** 吞掉 scripts/lib」的说明）。
  "shared/*.js",
  "shared/client/*.js",
  "shared/client/ui/*.js",
];

const complexityRules = {
  complexity: ["error", cyclomatic],
  "sonarjs/cognitive-complexity": ["error", cognitive],
};

/**
 * 死代码的两条 ESLint **核心**规则（#875 批次 1.3）：`no-unreachable` + `no-constant-condition`。
 *
 * 为什么显式点名而不 spread `js.configs.recommended`：本配置只 spread 了
 * `tseslint.configs.recommended`（见 export default），ESLint 核心 recommended 规则集从未进入配置。
 * 实跑反例：往 `.mjs` 与 `.ts` 同一段 `if (false) { return 2; }`，`pnpm lint` 两种扩展名都
 * exit 0 / error 0。缺口不限于 JS 面，故这两条同时铺在 TS_SOURCES 与 JS_SOURCES 两个块
 * （只铺 JS_SOURCES 会让 .ts 继续漏，而验收反例本身就有 .ts 一份）。
 *
 * 存量实测 **0 命中**：量的是「全仓任一可 lint 文件」的**更宽面**（`lintFiles(["."])`，
 * 1013 个文件），比 `pnpm lint` 默认面的 941 个多出根级配置、各包随包的 skills 目录、
 * 旧派生配置目录等约 72 个（默认面清单见 bin/lint.mjs 的 DEFAULT_PATTERNS）。方向保守：
 * 更宽面 0 命中蕴含默认面 0 命中。据此按 #764 A5「只收实测零误报的 correctness 规则」零成本准入
 * （官方基线抑制机制已随 lint 工具链清理摘除）。
 *
 * **覆盖边界（勿读成「不可达代码已被完全覆盖」）**：这两条只覆盖**语法层可判**的死代码——
 * 常量条件（`if (false)`、`while (0)`）与 `return` / `throw` / `break` / `continue` 之后的语句。
 * 它们**不覆盖跨函数数据流不可达**（「这个分支永不成立，因为上游恒返回某值」要类型与全仓数据流
 * 才答得出，核心规则没有 program）。
 *
 * 两条实测细节，都别读反：
 *   1. **循环条件默认被豁免**：未配 options，`checkLoops` 取默认 `allExceptWhileTrue`——
 *      `while (true)` 与 `for (;;)` 仍合法（`while (0)`、`do...while (false)` 照报）。默认面上真正
 *      **被这条豁免兜住的只有一处**：provider-usage 的流式消费循环
 *      （src/server/execute/generate.ts:840 的 `while (true)`）。别把 test/helpers.ts:105 的
 *      `for (;;)` 也算进来——它没有 test 表达式，`no-constant-condition` 对它直接跳过，属**规则层
 *      免疫**，配任何 options 都不报。故把 `checkLoops` 配成 `"all"` 的真实爆炸半径是**新增 1 个
 *      error**（generate.ts:840 那处；预算 0，故 exit 由 0 变 1），不是「红一片」——那时该看到的信号
 *      是「有人改了豁免」，不是「仓库突然多了死代码」。
 *   2. **常量条件的分支体归 `no-constant-condition`**：`no-unreachable` 走 code path 分析，
 *      不把 `if (false) { ... }` 的分支体**本身**判成不可达；但分支体**内部**由
 *      `return`/`throw`/`break`/`continue` 造成的不可达照报——`if (false) { return 2; return 3; }`
 *      两条规则各报一次（前者报常量条件那一行，后者报第二个 return）。
 */
const deadCodeRules = {
  "no-unreachable": "error",
  "no-constant-condition": "error",
};

// 存量面降级清单：这几条在本次重写之外的代码里有 340+ 处，且都**不可自动修**。
// 降为 warn 让新规则先「可见」——它立刻挡得住新写的代码，而不把落地阻塞在存量清理上。
// 全量清理与关闭这条清单见 #762。
//
// 为什么 `no-var` 不在本清单（#765 第 6 项）：它在全仓命中数为 **0**（唯一的 var 面是下面
// 两个客户端文件，走豁免关闭）。留在降级集里等于「把一条零命中的规则记成技术债」——既虚增
// 存量清单，又让新写的 `var` 只拿到 warn。现改为在常规规则面按 **error** 生效：命中数不变
// （0），但守卫从「warn + 吃预算」变成「直接红」。
// #765 批次摘除五条已清零的规则（prefer-const / no-unused-vars / no-wrapper-object-types /
// no-this-alias / no-require-imports）：命中为 0 的规则留在降级集里等于把不存在的债记成技术债，
// 还让新写的违规只拿 warn（与 no-var 同理由）。它们回到常规规则面按 error 生效。

/**
 * `_` 前缀是社区约定的「显式声明本意就是不使用」：编译期契约断言（如
 * `type _SvcStatus = Assert<Equal<...>>` —— 类型不兼容时才红，名字本身从不被读）与刻意保留的
 * 形参靠它表达意图。这不是豁免通道：去掉前缀一样判红。
 */
const UNUSED_VARS_RULE = [
  "error",
  { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" },
];

// 客户端 `var` 的豁免面（#765 第 2 项「收窄」）已于 #769 阶段 3 清零：lan-proxy 在 #765 清完，
// notifier 客户端入口的 210 处 var 在 #769 转换完（8 处 let、其余 const），故清单为空、下面的
// 规则块一并删除。留这段说明是为了让下一个人看到「这里曾有一份豁免」，以及它是**靠代码清零**
// 移除的，而不是靠通配或留着腐烂。

export default [
  { ignores: IGNORES },
  {
    // 失效的 `eslint-disable` 注释按 error 报（#764 落地项 A1）。flat config 默认只到 warn，
    // 于是一条规则被关掉/改名后，遗留的抑制注释会永久沉默——它看起来仍在保护代码，实则早已
    // 不生效。存量唯一一处（provider-usage smoke 里的 no-control-regex，该规则本仓从未开启）
    // 已随本次清理删除，故升级零成本。
    linterOptions: { reportUnusedDisableDirectives: "error" },
  },
  ...tseslint.configs.recommended,
  {
    files: TS_SOURCES,
    languageOptions: { parser: tseslint.parser, ecmaVersion: "latest", sourceType: "module" },
    plugins: { sonarjs },
    rules: {
      ...complexityRules,
      ...deadCodeRules,
      "no-var": "error",
      "@typescript-eslint/no-unused-vars": UNUSED_VARS_RULE,
    },
  },
  {
    files: JS_SOURCES,
    plugins: { sonarjs },
    rules: {
      ...complexityRules,
      ...deadCodeRules,
      "no-var": "error",
      "@typescript-eslint/no-unused-vars": UNUSED_VARS_RULE,
    },
  },
  {
    // #764 落地项 A3：**类型感知分阶段**的第一步。只开三条「能抓 bug 且存量已清零」的规则：
    // no-floating-promises / no-misused-promises / await-thenable。它们都属 type-checked 集合，
    // 非类型感知的 recommended 里没有——本仓此前从未跑过，9 处异步正确性问题正是这样漏掉的
    // （其中一处是 await 一个非 Promise 的「签名撒谎」，已连同其余 8 处一并修掉）。
    //
    // 为什么面先只到 packages/*/src：类型感知要建 program，成本随文件数走（本面实测 7.6s）。
    // test / scripts / shared 面留待后续按同一路径扩，届时如出现存量，用 A4 的官方基线抑制
    // 承接而不是把规则降级。
    //
    // 为什么 projectService 能直接用：tools/lint 里是真 TypeScript 6（带 compiler API），
    // 根 typescript 是 tsgo（无 API）——这正是 lint 工具链放在独立包里的原因。
    files: ["packages/*/src/**/*.ts", "packages/*/src/**/*.tsx"],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: REPO_ROOT },
    },
    rules: {
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": "error",
      "@typescript-eslint/await-thenable": "error",
      // sonarjs/deprecation（S1874，#764 A5 决议）：报「调用了被 @deprecated 标注的内部符号」。
      // 这是本仓此前完全没有的信号——TypeScript 的 @deprecated 只让编辑器画删除线，不进构建，
      // 于是一次 v1→v2 迁移可以在 CI 全绿的情况下长期留着几十处旧调用（实测 52 处）。
      //
      // 为什么放这一块而不是自己的块：它 requiresTypeChecking，必须和 projectService 同面。
      // 更要紧的是 sonarjs 的 typed 规则**缺 program 时是静默 `return {}`**（不像 typescript-eslint
      // 的 getParserServices 会抛错），所以「给它一个没有 program 的面」等于让它假装通过——
      // 要扩面必须先给那个面配 projectService，否则是假绿。
      //
      // 基线抑制机制已摘除，规则保留 error 级；不进 warn：warn 级会撞穿零余量的警告预算
      // （实测 warn 会 exit 2）。
      "sonarjs/deprecation": "error",
    },
  },

  {
    // CommonJS 文件里 `require` 是唯一可用的加载方式（.cjs 不能写 ESM import），该规则在此
    // 属误报而非债——它拦的是 ESM 文件里的 require，不是「这个文件本该用 import」。
    files: ["**/*.cjs"],
    rules: { "@typescript-eslint/no-require-imports": "off" },
  },
  {
    // #1243：测量层测试/helper 的静态求值面（module scope / describe 注册体 / beforeAll）
    // 不得调用被测生产函数。static coverage 会把对应变异体记成 static mutant，
    // ignoreStatic: false 下要重跑整个相关测试集（墙钟放大 + 60s timeout 分数翻转）。
    // 规则本身是 fail-closed 的纯 AST 检查（不依赖 Stryker 运行期），详见
    // tools/lint/rules/test-fixture-lifecycle.js 与 docs/DEVELOPMENT.md。
    files: measuredTestFilePatterns(),
    plugins: { [TEST_FIXTURE_PLUGIN]: testFixtureLifecycle },
    rules: { [TEST_FIXTURE_RULE]: "error" },
  },
  prettierConfig,
];
