import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import policy from "./ci/policy.json" with { type: "json" };
import { LAYER_RUNTIME, PACKAGE_LAYERS, ROOT_LAYERS } from "./ci/test-layers.mjs";
import { resolveSharedSource } from "./scripts/test/shared-source-resolve.mjs";

/**
 * Repository test and coverage configuration.
 *
 * Layer globs, environments and timeouts live in ci/test-layers.mjs; coverage
 * scope lives in ci/policy.json. Per-unit quality floors are enforced by
 * ci/quality.mjs, so this file declares no thresholds.
 */

/** Layer name -> project name: `--project contract` is an existing CLI contract. */
const PROJECT_NAME: Record<string, string> = { bundle: "contract" };

function runtimeFor(layer: string): Record<string, unknown> {
  const runtime = (LAYER_RUNTIME as Record<string, Record<string, unknown> | undefined>)[layer];
  if (runtime === undefined) {
    throw new Error(
      `LAYER_RUNTIME has no entry for layer "${layer}" — declare its environment and timeouts in ci/test-layers.mjs`,
    );
  }
  return runtime;
}

for (const alias of Object.keys(PROJECT_NAME)) {
  if (!Object.prototype.hasOwnProperty.call(LAYER_RUNTIME, alias)) {
    throw new Error(`PROJECT_NAME alias "${alias}" is not a declared layer in ci/test-layers.mjs`);
  }
}

const REPO_ROOT = dirname(fileURLToPath(import.meta.url));

/**
 * shared/*.ts 原地 emit 到 shared/*.js（tsc outDir "."），各包源码/测试用相对说明符
 * import 这些 .js 产物。istanbul 只插桩被 import 且命中 coverage include（shared/*.ts）
 * 的文件，因此必须把仓库内指向 shared/ 的相对 .js 说明符映射回 .ts/.tsx 源，否则
 * 测试全跑通而 shared/*.ts 覆盖率恒 0%。
 *
 * Stryker 分片配置（ci/quality.mjs 生成）故意不用本插件：变异测试直连 shared/*.ts
 * （shared/test/**\/*.mutation.test.ts），无需别名。
 */
const sharedSourceAliasPlugin = {
  name: "dsh-shared-source-alias",
  enforce: "pre" as const,
  resolveId(source: string, importer?: string) {
    if (importer === undefined) return null;
    return resolveSharedSource(source, importer, REPO_ROOT);
  },
};

export default defineConfig({
  plugins: [sharedSourceAliasPlugin],
  test: {
    // Keep per-file isolation: several tests set DSH_HOME at module scope so
    // singleton state cannot leak between files or touch the real home dir.
    isolate: true,
    projects: [
      ...Object.entries(PACKAGE_LAYERS).map(([layer, glob]) => ({
        test: {
          name: PROJECT_NAME[layer] ?? layer,
          include: [`packages/*/${glob}`],
          ...runtimeFor(layer),
        },
      })),
      ...Object.entries(ROOT_LAYERS).map(([layer, glob]) => ({
        test: {
          name: PROJECT_NAME[layer] ?? layer,
          include: [glob],
          ...runtimeFor(layer),
        },
      })),
    ],
    coverage: {
      provider: "istanbul",
      include: policy.quality.coverage.include,
      exclude: policy.quality.coverage.exclude,
      reporter: ["text", "json-summary", "json", "lcov"],
      reportsDirectory: "coverage",
    },
  },
});
