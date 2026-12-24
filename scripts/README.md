# scripts/ — 仓库维护脚本

按职能分目录：`build/` 构建流水线、`derive/` 宿主契约派生、`lib/` 共享库、
`maintenance/` 维护工具、`release/` 发布、`test/` 测试运行器、`data/` 产品数据。
CI/门禁/质量测量不在本目录：唯一入口在 `ci/`（清单 `ci/manifest.mjs`、计划 `ci/plan.mjs`、
执行器 `ci/runner.mjs`、策略 `ci/policy.json`、质量流程 `ci/quality.mjs`、静态检查 `ci/checks/`），
说明见 [docs/ci.md](../docs/ci.md)。

旧门禁脚本目录、根门禁自测、派生 Stryker 配置与旧门禁数据已随 CI 重建删除；
本目录只保留构建/派生/维护/发布/测试实际仍在使用的脚本。

## build/（每个插件包 build 都会跑）

- `build/clean-lib.ts` — 构建前清空插件 `lib/` 与 `tsconfig.tsbuildinfo`。
- `build/build-client.ts` — 客户端契约外壳/唯一注入点，构建 `lib/client.js`。
- `build/bundle-host.ts` — 宿主端发布构建（esbuild 内联 shared + d.ts X1），单包构建编排。
- `build/collect-licenses.ts` — 归集被内联第三方库的 LICENSE 进 `lib/THIRD-PARTY-LICENSES`。

## derive/（宿主契约派生工具，只读打印）

- `derive/host-contract.mjs` — 宿主契约面字面量派生（事件/slot/路由/DOM/常量）。
- `derive/host-service-diff.ts` — 宿主服务面方法级 diff（`--check` 检查方法/事件删除）。
- `derive/host-service-manifest.ts` — `host-service-diff` 的官方包 manifest 入口解析。

## lib/（共享实现）

- `lib/plugins-manifest-lib.ts` — 插件清单（`data/plugins-manifest.json`）加载/校验与目录枚举；
  构建、聚合 patch 与发布脚本共用。
- `lib/catalog-peers-lib.ts` — catalog 与 DSH-facing peer 投影校验/生成，及源码官方引用采集。
- `lib/ts-lex.ts` — TypeScript 词法流解析（供 catalog-peers-lib 采集类型引用）。
- `lib/vendored-binaries-lib.mjs` — vendored 二进制登记读取（`data/vendored-binaries.json`）。
- `lib/client-contract-lib.ts` — 客户端产物执行契约断言（`test/smoke-lib.ts` 复用）。
- `lib/rewrite-dts-paths.ts` / `lib/walk-files.ts` — d.ts X1 路径改写与递归文件枚举。
- `lib/gate-exit.mjs` — 发布/维护脚本的 fail-closed 出口（exit 2）。
- `lib/config-matrix-lib.ts` — 配置矩阵 AST 提取器（仅 `maintenance/equiv-check.ts` 复用 `parseTs`）。
- `lib/export-diagram-svg.py` — 架构图源 HTML 导出 SVG 的文档工具。

## maintenance/（维护工具）

- `maintenance/migrate-plugin-rows.mjs` — profile row identity 一次性迁移（读 `data/plugin-row-migration.json`）。
- `maintenance/repair-mcp-catalog-sessions.mjs` — 修复旧 `mcp-catalog` source 会话。
- `maintenance/sync-catalog-peers.ts` — 从 `pnpm-workspace.yaml` catalog 生成官方 peer 精确版本。
- `maintenance/equiv-check.ts` — 等价重构的机制性等价性检查器（维护者本地工具，不进 CI）。
- `maintenance/upstream-contract-warn.mjs` — 上游契约 warn 工具；其 `.d.ts` 闭包解析器仍被
  `derive/host-service-diff.ts` 复用，故保留。

## release/（发布，`release.yml` 调用）

- `release/verify-version.ts` — 校验全包版本与 `vX.Y.Z` tag 一致。
- `release/collect-tgz-evidence.mjs` — 按发布包集合 `pnpm pack` 并生成 SHA256SUMS/日志证据。
- `release/publish-if-missing.ts` — 幂等发布清单（npm 已存在的版本跳过）。

## test/

- `test/run-vitest.mjs` — 包级 test 脚本的 vitest 包装（`--min <文件数>` fail-closed 下限）。

## data/（产品数据，非门禁登记）

- `data/plugins-manifest.json` — 插件清单（active / standalone / retired 与 `dshPeerContracts`）。
- `data/vendored-binaries.json` — vendored 裸二进制登记（当前为空）。
- `data/plugin-row-migration.json` — profile row identity 一次性迁移映射。

`scripts/tsconfig.json` 是 scripts 下 TS 文件的类型检查工程。
