# DSH 0.4.0-rc.1 升级适配执行计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 将 dsh-plugin-hub 从 DSH `0.3.0-rc.5` / Cordis `4.2.1` 基线升级到 DSH `0.4.0-rc.1` / Cordis `4.3.0`，只适配唯一指定 RC `0.4.0-rc.1`，不做 0.2/0.3 向后兼容，也不放开 0.4 线其他 rc 或正式版；完成全部兼容适配与本地隔离真实宿主验证后，再讨论发版。

**Architecture:** 先由单写者完成 catalog / peers / engines 基座（L0），再由 4 个包级 lane 并行适配（mcp-manager、notifier、provider-usage、verify-isolated），根文档 lane 并行处理非重叠文档，最后合并、做全量静态/单测/真实 DSH 0.4.0-rc.1 宿主与浏览器验证；真机验收全部通过后统一提交 PR 供维护者审批。包版本、升级链、release notes、tag 均不在本计划内。

**Tech Stack:** pnpm workspace + TypeScript 7.0.2 + esbuild + Vitest 4.1.11 + Cordis 4.3.0 + DSH 0.4.0-rc.1；本地 Node `v24.24.0`。

**Spec:** 本次升级证据来自上游 `dsh-v0.4.0-rc.1` release notes 与 `docs/upgrade-guide/v0.4.0-alpha.{1,2,3}/` 共 28 篇升级指南、`host-service-diff --check` 结果以及临时 0.4.0-rc.1 依赖 dry-run；本计划不复制上游长文，实施时按目录核对。

## Global Constraints

- 只适配唯一指定 RC：DSH `0.4.0-rc.1` / Cordis `4.3.0`；五个包 `engines.dsh` 统一精确钉死为 `0.4.0-rc.1`（精确 SemVer，不用范围），不保留 0.2/0.3 兼容段，也不接受 `0.4.0-rc.2`/`0.4.0` 等 0.4 线其他版本，避免上游后续破坏性变更时用户装上并启动插件却无法使用。已核对 0.4.0-rc.1 `@deepseek-ai/dsh-app-boot` 的 `unmetRequirements`：存在 `engines.dsh` 时只按它判定（忽略 peerDependencies），`semver.satisfies(runtimeVersion, "0.4.0-rc.1", { includePrerelease: true })` 仅匹配 `0.4.0-rc.1`。
- 关联服务键按 canonical `:` 迁移：`connection.authentication` → `connection:authentication`、`remote.models` → `remote:models`；自有服务名 `wingsky.notifier` 保持逻辑名不变（Cordis 4.3 内部规范化，不改对外插件服务契约）。
- 本阶段不改任何包 `version`（保持 0.2.14）、不新增 upgrade chain 空步、不改 `docs/release-notes/**`、不创建/推送 `v*` tag、不发布。
- 主 checkout `/home/tangyi/workspace/dsh-plugin-hub` 禁止写入；所有改动只在基于 `origin/main` 的独立 worktree 内进行；禁止 kill/重启用户正在运行的 `dsh web`。
- 受保护路径 `.github/**`、`.dsh/skills/**`、`ci/**`、`packages/*/export-surface.json` 默认不修改；确需改动时停下说明冲突并等待维护者 `approved`，agent 不代打 `approved`。
- 子代理先读 `AGENTS.md`、`agents/_protocol.md` 与相关包 `AGENTS.md`；被委派者不得再向下委派；每个任务回传实际命令、exit code、修改文件绝对路径；失败或未运行项如实回报，不得编造。
- 实际门禁命令以当前 `package.json` / `docs/ci.md` 为准（根 AGENTS 中的旧 `gate:*` 命令已不存在）：`pnpm check:all`、`pnpm aggregate:check`、`pnpm test:contract`、`pnpm lint`、`pnpm format:check`、`pnpm quality`、`pnpm cov`。
- 真实宿主验证只用临时 `DSH_HOME` + 临时 profile + 独立端口/进程，不碰用户真实 `~/.dsh/profiles/web`，不碰运行中的 `dsh web` pid；无凭据项写“未验证（无凭据）”，无浏览器/环境项写 `NOT-RUN` 及原因。

## Baseline and Decisions

- 基线：`origin/main` 当前 head `6e7a4280`（0.2.14 已发布；catalog 仍为 0.3.0-rc.5 / cordis 4.2.1）。
- 已确认事实：
  - 临时把依赖换到 0.4.0-rc.1 / cordis 4.3.0 后，`pnpm build`、各包 `typecheck`、`pnpm test` 全部 exit 0；客户端已用槽/主题变量与 API 未删改；真实宿主/浏览器行为尚未验证。
  - `dsh-plugin-manager` 0.4 会按 `engines.dsh` 或 DSH peerDependencies 阻断不满足的插件安装/激活；当前所有包 `engines.dsh` 为 `<0.4.0-0`，必须更新。
  - `dsh-verify-isolated` 的 `TARGET_DSH_VERSION` 硬编码 `0.3.0-rc.5`，对非该版本 fail-closed；必须全量改到 `0.4.0-rc.1`。
  - Cordis 4.3 的 `normalizeServiceName` 把 `.` 规范化为 `:`，rc.1 对旧点号有过渡兼容；本计划按“唯一目标 0.4.0-rc.1”直接迁移 canonical `:`，不保留旧键兼容分支。
  - 用户裁决（2026-12-27）：适配范围收紧到唯一指定 RC `0.4.0-rc.1`；不使用 `>=0.4.0-rc.1 <0.5.0-0` 范围，避免上游后续 rc/正式版发生破坏性变更时用户装上并启动插件却不可用。
  - 上游 `dsh-llm/types` 成为 `MessageSourceMap` 合并目标；mcp-manager 当前 `declare module "@deepseek-ai/dsh-llm"` 需迁移。
  - 0.4 客户端 `api-session-controller/client` 删除 `ISessions.search()`/`origin:'side'`/`./client/directories` 子路径；`ui-plugin-manager` 移除 `PluginHeaderLayoutFace`；本仓库均未使用。
  - 0.4 仍保留 `plugins.row.config`、`settings.section`、`ConfigForms.whileServed`、`PluginConfigViewProps`、locale API、`--dsw-*` 主题变量全集（467 个，无增删）。
- 已知验证边界：
  - `host-service-diff --check` 为 exit 1（4 个服务 key 改名/删除、28 个服务成员变化），属于升级证据而非直接阻断；需在真实宿主验证阶段确认无遗漏。
  - `credentials`、`attachments`、`loader`、`sessionProjections` 不在官方类型面内，必须用真实宿主探针观察。
  - 本次不执行真实 0.4 长跑与浏览器实测，这些必须在 L6 补证。

## Lane Map

| Lane | 工作范围（独占写范围） | 依赖 | 主要产出 | 验收 |
|---|---|---|---|---|
| L0 基座/元数据 | `pnpm-workspace.yaml`、`pnpm-lock.yaml`、根 `package.json`、`scripts/data/plugins-manifest.json`、五个 `packages/*/package.json`（仅 peers/engines）、生成的聚合 `cordis.patch.yml` | 无，必须先完成 | catalog/peers/engines 基座提交 | 干净安装；`pnpm aggregate:check`、构建/类型检查基线通过 |
| L1 mcp-manager | `packages/dsh-mcp-manager/**`（除 `package.json`） | L0 | 服务键/类型声明适配、测试与包文档 | 单包 build/test/typecheck/export-surface/package-artifacts 通过 |
| L2 notifier | `packages/dsh-notifier/**`（除 `package.json`） | L0 | 服务键/事件测试适配、包文档 | 同上 |
| L3 provider-usage | `packages/dsh-provider-usage/**`（除 `package.json`） | L0 | 宿主/客户端服务键、`remote:models`、模型/会话适配、包文档 | 同上 |
| L4 verify-isolated | `packages/dsh-verify-isolated/**`（除 `package.json`） | L0 | 目标版本常量全量更新、skill/脚本/测试/文档 | 单包 build/test/typecheck；目标版本拒绝旧版、接受 0.4 |
| L5 根文档/契约 | `README.md`、`README.en.md`、`SECURITY.md`、`docs/DEVELOPMENT.md`、`docs/host-contract.md`、`docs/architecture/**` | L0 可并行；`host-contract` 在 L1-L4 合并后复核 | 版本基线/安全/契约文档更新 | `pnpm docs:check`、`pnpm format:check`、无残留 0.3-only 声明 |
| L6 集成/真实验证 | 集成分支；不修改 lane 独占文件（发现缺陷退回对应 lane） | L0-L5 | 合并、全量检查、真实隔离 DSH 0.4 宿主/浏览器证据 | 见下方 L6 验收清单 |

## Task 0 — L0 基座/元数据（串行先行）

**Files:**
- Modify: `pnpm-workspace.yaml`、`pnpm-lock.yaml`
- Modify: `packages/dsh-mcp-manager/package.json`、`packages/dsh-notifier/package.json`、`packages/dsh-provider-usage/package.json`、`packages/dsh-verify-isolated/package.json`、`packages/dsh-plugins-all/package.json`
- Check/Modify (only if required): `scripts/data/plugins-manifest.json`、`packages/dsh-plugins-all/cordis.patch.yml`（仅生成器写）
- Verify: 不改任何 `src/**` / `test/**`；不写包版本。

- [ ] **Step 1: 更新 catalog 与排除清单**
  - `pnpm-workspace.yaml` 中 catalog 的全部 `@deepseek-ai/dsh-*` `0.3.0-rc.5` → `0.4.0-rc.1`；`@deepseek-ai/cordis` `4.2.1` → `4.3.0`（保持精确锁版风格）；同步 `@deepseek-ai/cordis-plugin-loader`/`include` `1.3.0`、`cordis-plugin-timer` `1.4.0`、`cosmokit` `1.11.0` 等新增/变更条目（`schemastery` 若纳入则 `3.21.0`）。
  - 同步 `minimumReleaseAgeExclude`：所有 `@deepseek-ai/dsh-*@0.3.0-rc.5` 改 `@0.4.0-rc.1`，`@deepseek-ai/cordis@4.2.1` 改 `4.3.0`，补齐安装器新增的 `cordis@4.3.0`、`cordis-plugin-loader@1.3.0`、`cosmokit@1.11.0`、`schemastery@3.21.0` 等；不保留旧版本条目。
  - `@typesafe-ai/sdk@0.6.0` 在源码无引用的现状记录在 PR 说明，非本次阻塞项，不随意删除。

- [ ] **Step 2: 对齐 peerDependencies / engines / 聚合包**
  - 运行 `pnpm catalog:sync-peers`；核对五个 `package.json` 的 `peerDependencies` 均为 catalog 投影：`@deepseek-ai/dsh-*` `0.4.0-rc.1`、`@deepseek-ai/cordis` `4.3.0`、verify-isolated 的 `@deepseek-ai/dsh-skill-filesystem` 为 `0.4.0-rc.1`。
  - 五个包 `engines.dsh` 均改为精确 `0.4.0-rc.1`（不是范围 `>=0.4.0-rc.1 <0.5.0-0`）；notifier 删除 `>=0.2.2-rc.5 <0.2.3-0 ||` 与 `>=0.3.0-rc.5 <0.4.0-0` 旧段。用 `node -e` 以工作区 semver 断言：`0.4.0-rc.1` 满足 `0.4.0-rc.1`，而 `0.4.0-rc.2`、`0.4.0`、`0.3.0-rc.5` 均不满足。
  - 运行 `node ci/checks/aggregate.mjs` 并检查 `packages/dsh-plugins-all/cordis.patch.yml` 无意外 diff；再跑 `pnpm aggregate:check`。
  - 确认 `scripts/data/plugins-manifest.json` 的 peer contract 没有缺项（新增第三方/官方类型引用时才改动；当前预计无变化）。

- [ ] **Step 3: 更新锁文件并建立基线**
  - 运行 `pnpm install --no-frozen-lockfile` 生成 `pnpm-lock.yaml`；确认锁文件中 `@deepseek-ai/dsh-*@0.4.0-rc.1` 与 `@deepseek-ai/cordis@4.3.0` 生效，无 0.3.0-rc.5 残留。
  - 运行 `pnpm install --frozen-lockfile`（验证锁可复现）、`pnpm build`、`pnpm --filter @wingsky-1/dsh-verify-isolated typecheck` 作为基线。
  - 提交本 lane 单一基线 commit（例：`chore(deps): align DSH 0.4.0-rc.1 catalog baseline`）；严禁将后续包源码改动混入此 commit。

**L0 接口（交给 L1-L4）：** 所有 lane 从 L0 commit 分叉；不要修改 `package.json` peer/engines 或 `pnpm-lock.yaml`。若发现需要新增官方包 peer，先回到 L0 追加提交再继续。

## Task 1 — L1 dsh-mcp-manager（与 L2/L3/L4 并行）

**Files:**
- Modify: `packages/dsh-mcp-manager/src/index.ts`、`packages/dsh-mcp-manager/src/server/catalog/impl/entries/index.ts`、相关 `src/**`（仅实际需要）
- Modify tests: `packages/dsh-mcp-manager/test/integration/real-context.test.ts`、`test/e2e/smoke-client-shape.test.ts`，以及搜索到的旧键/旧声明测试
- Modify package docs: `packages/dsh-mcp-manager/README.md`、`README.en.md`、`AGENTS.md`（如有 0.3-only 声明）

- [ ] **Step 1: 服务键 canonical 迁移**
  - `src/index.ts` 的 `inject`：`"connection.authentication"` → `"connection:authentication"`；注释同步说明 Cordis 4.3 canonical key。
  - 同步 `real-context.test.ts` 的 `root.provide`/`inject` 预期、`smoke-client-shape.test.ts` 的精确数组断言；`rg 'connection\\.authentication|remote\\.models' packages/dsh-mcp-manager` 清零。

- [ ] **Step 2: LLM 类型声明迁移**
  - `src/server/catalog/impl/entries/index.ts` 的 `declare module "@deepseek-ai/dsh-llm"` → `declare module "@deepseek-ai/dsh-llm/types"`；不要双写两处；保持 `ContextFormed` 等既有类型导入正确。
  - 搜索 mcp-manager 内其他 `declare module "@deepseek-ai/dsh-llm"` 子路径/旧键，按上游指南迁移；不改 `shared/**`。

- [ ] **Step 3: 运行时适配与测试**
  - 复核 `src/server/shared/host-faces.ts`/`compose.ts`/`index.ts` 的 `tools.register/restricted`、`agent/pre-step`、`system-prompt/assemble`、`agents.list`、`sessionProjections.stateOf("workingDirectory")`、`loader.import` 与 `ctx.isolate("attachments").isolate("tools")` 在 0.4 类型与测试替身下的行为；本 lane 不改 mcp manager 既有功能语义，仅修适配性断言/必要兼容。
  - 如 0.4 类型导致某测试夹具需要对齐（如 `tools.registered` 私有方法改名/`getRegistration`），只改测试夹具与必要公开面，不放宽 fail-closed 断言。

- [ ] **Step 4: 验证与提交**
  - 运行：
    - `pnpm --filter @wingsky-1/dsh-mcp-manager build`
    - `pnpm --filter @wingsky-1/dsh-mcp-manager typecheck`
    - `pnpm --filter @wingsky-1/dsh-mcp-manager test`
    - `node ci/checks/export-surface.mjs --unit packages/dsh-mcp-manager`
    - `node ci/checks/package-artifacts.mjs --unit packages/dsh-mcp-manager`
  - 提交独立 commit；回报实际 exit code 与测试文件数下限。

## Task 2 — L2 dsh-notifier（与 L1/L3/L4 并行）

**Files:**
- Modify: `packages/dsh-notifier/src/index.ts`、必要 `src/**`
- Modify tests: `test/integration/consumer-types.test.ts`、`test/integration/real-context-assembly.test.ts`、`test/integration/real-context-lifecycle.test.ts`、`test/integration/real-context-events.test.ts`、`test/integration/real-context-support.ts`、`test/e2e/smoke-support.ts`、`test/unit/**`（搜索旧键）
- Modify package docs: `packages/dsh-notifier/README.md`、`README.en.md`、`AGENTS.md`

- [ ] **Step 1: 服务键迁移**
  - `src/index.ts` `inject` 的 `"connection.authentication"` → `"connection:authentication"`，注释更新为 Cordis 4.3；`wingsky.notifier` 保持逻辑名不变（Cordis 4.3 自行规范化）。
  - 更新全部测试 `root.provide("connection:authentication", {})`、`inject` 断言与注释；`rg '0\\.3\\.0-rc\\.5|connection\\.authentication' packages/dsh-notifier` 检查只保留合理历史 upgrade 注释（如保留，需在回报说明）。

- [ ] **Step 2: 事件/载荷回归**
  - 复核 notifier 订阅的 `approval/request`、`user-questions/request`、`session/event`、`agent/status`、`agent/disposed`、`agent/turn-stopping`、`agent/error` 在 0.4 `dsh-session`/`dsh-agent` 事件声明下仍通过类型检查；`ctx.on` 已全部传 `EventOptions` 对象，无需布尔兼容改写。
  - 不改 notifier 对外服务 API；不新增旧版兼容分支；确保 `agent/request-error` 等被移除事件未被新代码引入。

- [ ] **Step 3: 验证与提交**
  - 运行：
    - `pnpm --filter @wingsky-1/dsh-notifier build`
    - `pnpm --filter @wingsky-1/dsh-notifier typecheck`
    - `pnpm --filter @wingsky-1/dsh-notifier test`
    - `node ci/checks/export-surface.mjs --unit packages/dsh-notifier`
    - `node ci/checks/package-artifacts.mjs --unit packages/dsh-notifier`
  - 提交独立 commit，保留既有实时事件/安全断言强度。

## Task 3 — L3 dsh-provider-usage（与 L1/L2/L4 并行）

**Files:**
- Modify: `packages/dsh-provider-usage/src/apply/index.ts`、`src/client/index.tsx`、必要 `src/**`
- Modify tests: `test/client-dom/client-entry.test.ts`、`test/e2e/smoke.test.ts`、`test/client-revalidate.worker.mjs`、其他旧键测试
- Modify package docs: `packages/dsh-provider-usage/README.md`、`README.en.md`、`AGENTS.md`、`docs/layer-architecture.md`（包内文档）

- [ ] **Step 1: 宿主服务键迁移**
  - `src/apply/index.ts` `inject`：`"connection.authentication"` → `"connection:authentication"`，注释同步 Cordis 4.3。
  - 搜索并更新测试中相关 `inject` 断言/桩（`test/e2e/smoke.test.ts:1744,1755` 等）；不改变路由 admission 的 401/403/503/405 与 Peer 生命周期语义。

- [ ] **Step 2: 客户端 `remote:models` 迁移**
  - `src/client/index.tsx` `export const inject`：`"remote.models"` → `"remote:models"`；相关注释改为 canonical `remote:models`；保留 `ctx.remote.models.catalog()` 访问方式（Cordis 4.3 关联属性访问不变）。
  - 更新 `test/client-dom/client-entry.test.ts` 的 inject 精确数组与 `test/e2e/smoke.test.ts` 的字符串断言；`rg 'remote\\.models' packages/dsh-provider-usage` 清零（历史文档说明如改为 0.4 语义一并更新）。
  - 保留 `wingsky.notifier` 服务名及其事件监听逻辑不变；不改 provider 适配器业务逻辑。

- [ ] **Step 3: LLM/会话语义复核（只分析，必要才改）**
  - 确认 `ctx.llm` 方法、`settings.describe/mutate`、`sessions.list`、`SessionSummary`、`modelSelection` 投影在 0.4 类型/测试下通过。
  - 记录 `sessions.get(id)?.header.cwd` 在 0.4 多目录 workspace 下的语义风险；除非发现真实回归，不在本 lane 擅自改分组口径，交 L6 真实验证结论再决定。

- [ ] **Step 4: 验证与提交**
  - 运行：
    - `pnpm --filter @wingsky-1/dsh-provider-usage build`
    - `pnpm --filter @wingsky-1/dsh-provider-usage typecheck`
    - `pnpm --filter @wingsky-1/dsh-provider-usage test`
    - `node ci/checks/export-surface.mjs --unit packages/dsh-provider-usage`
    - `node ci/checks/package-artifacts.mjs --unit packages/dsh-provider-usage`
  - 提交独立 commit，附测试文件数下限与 exit code。

## Task 4 — L4 dsh-verify-isolated（与 L1/L2/L3 并行）

**Files:**
- Modify: `packages/dsh-verify-isolated/skills/dsh-verify-isolated/scripts/verify-isolated.mjs`、`scripts/lib/cli.mjs`、`scripts/lib/provider-usage-probe.mjs`、`scripts/lib/onboarding.mjs`（仅验证不改提取逻辑，除非真实 0.4 产物证明失效）
- Modify docs: `packages/dsh-verify-isolated/skills/dsh-verify-isolated/SKILL.md`、`references/script-contracts.md`、包 `README.md`、`README.en.md`、`AGENTS.md`
- Modify tests: `test/e2e/smoke-support.ts`、`test/e2e/smoke-resources.ts`、`test/e2e/smoke-core.ts`、`smoke-onboarding-*` 及任何 `0.3.0-rc.5` 断言

- [ ] **Step 1: 目标版本常量全量更新**
  - `verify-isolated.mjs`：`TARGET_DSH_VERSION = "0.4.0-rc.1"`；更新注释、错误文案中的版本；保持单版 fail-closed 校验（只认 0.4.0-rc.1，不接受其它版本）。
  - `scripts/lib/cli.mjs` 的 usage 文案、Node 要求说明（Node engines 未变）同步；`provider-usage-probe.mjs` 诊断中的“目标 dsh 版本”更新；`SKILL.md`/`script-contracts.md`/README/AGENTS 中 0.3 版本声明改 0.4.0-rc.1。
  - 在包内执行 `rg '0\\.3\\.0-rc\\.5' packages/dsh-verify-isolated`，逐条清理当前版本断言/说明；历史 release 说明不属于本包则不改。

- [ ] **Step 2: 测试夹具与 onboarding 探测**
  - 更新 `smoke-support.ts` 的 `TARGET_DSH_VERSION`；更新所有假 dsh 输出、`expect(...).toContain(TARGET_DSH_VERSION)`、`smoke-resources.ts` 版本预期。
  - 验证 `onboarding.mjs` 对 0.4.0-rc.1 目标树仍能提取 `WELCOME_NOTICE_VERSION`/`WELCOME_NOTICE_SETTINGS_NAMESPACE`（在临时安装的 `@deepseek-ai/dsh@0.4.0-rc.1` 上运行纯函数探测，预期 `2026-09-28.1` / `ui-settings-general`；若 0.4.0-rc.1 实际值不同，按提取结果适配并补测试）。
  - 确认 `cordis.patch.yml` 的官方 `@deepseek-ai/dsh-skill-filesystem` 配置字段（`providerName`/`includeDefaultRoots`/`bundledSkillDir`）在 0.4 类型中未变；不改动 provider 逻辑。

- [ ] **Step 3: 单包验证**
  - 运行：
    - `pnpm --filter @wingsky-1/dsh-verify-isolated build`
    - `pnpm --filter @wingsky-1/dsh-verify-isolated typecheck`
    - `pnpm --filter @wingsky-1/dsh-verify-isolated test`
    - `node ci/checks/export-surface.mjs --unit packages/dsh-verify-isolated`
    - `node ci/checks/package-artifacts.mjs --unit packages/dsh-verify-isolated`
  - 检查 `node packages/dsh-verify-isolated/skills/dsh-verify-isolated/scripts/verify-isolated.mjs --help` 显示目标 0.4.0-rc.1 且不把旧版本当目标；提交独立 commit。

## Task 5 — L5 根文档/宿主契约（可与 L1-L4 并行，不写包目录）

**Files:**
- Modify: `README.md`、`README.en.md`、`SECURITY.md`、`docs/DEVELOPMENT.md`、`docs/host-contract.md`、相关 `docs/architecture/*.md`（仅版本/基线/安全模型已确认变化处）
- Read-only evidence: `node scripts/derive/host-contract.mjs`、`docs/client-dom-contract.md`
- 不修改 `.dsh/skills/**`、`.github/**`、`ci/**`、`packages/*/export-surface.json`

- [ ] **Step 1: 版本与安全表述同步**
  - 全局检索 `0.3.0-rc.5`、`4.2.1`、`dsh 0.3` 等基线声明，更新根文档到 `0.4.0-rc.1` / Cordis `4.3.0`；声明口径必须是“唯一适配 DSH 0.4.0-rc.1，不承诺 0.4 线其他 rc 或正式版”，不得写成 `0.4` 全范围/宽范围；保持 Node `^24.22.3 || >=26.13.1`、React `^19.3.1`。
  - `SECURITY.md` 的非回环 admission 一节同步 canonical `connection:authentication` 写法与 0.4 基线；不写“兼容 0.3”。
  - `docs/host-contract.md` 用 `node scripts/derive/host-contract.mjs` 输出核对源码事实，手动更新表 2/5/6/7/8 的版本锚、注入服务、路由/验证状态；不得伪造“已验证”状态；未跑的探针标 `NOT-RUN` 或“未验证”。

- [ ] **Step 2: 文档检查**
  - 运行 `pnpm docs:check`、`pnpm format:check`（如全仓格式受其他 lane 占用，可先对本 lane 文件跑 prettier/prettier --check，最终由 L6 统一验证）。
  - 提交文档 commit；若必须修改 `.dsh/skills/**` 等受保护路径，停止并交主控向维护者申请审批，不自行修改。

## Task 6 — L6 集成、全量门禁与本地真实宿主验证（所有 lane 合并后，串行）

**Files:** 不新增源文件范围；只做合并、验证、证据归档。发现缺陷退回对应 lane 修复，不在 L6 直接跨包乱改。

- [ ] **Step 1: 合并与静态/单测门禁**
  - 按 L0 → L1/L2/L3/L4 → L5 合并到集成分支；如出现锁文件/生成物冲突，由 L0/主控单写者解决；确认无 `0.3.0-rc.5` / `4.2.1` 的当前基线残留（历史记录除外）。
  - 运行并记录实际 exit code：
    - `pnpm install --frozen-lockfile`
    - `pnpm check:all`
    - `pnpm aggregate:check`
    - `pnpm test:contract`
    - `pnpm lint`
    - `pnpm format:check`
    - `node --test ci/test/*.test.mjs`
  - 需要时运行 `pnpm quality`（本地度量和覆盖率；如分数/阈值触发问题，停下报告给维护者，不静默改 `ci/policy.json`）。
  - 检查 `git status --porcelain` 仅包含预期修改；无临时产物/未跟踪文件；主 checkout 未写入。

- [ ] **Step 2: 准备真实 DSH 0.4.0-rc.1 隔离环境**
  - 用临时前缀安装目标 CLI（不改全局）：
    - `rm -rf /tmp/opencode/dsh-040-verify && npm install --prefix /tmp/opencode/dsh-040-verify --no-save --ignore-scripts @deepseek-ai/dsh@0.4.0-rc.1`
    - `/tmp/opencode/dsh-040-verify/node_modules/.bin/dsh --version` 必须输出 `0.4.0-rc.1`
  - 在集成 worktree `pnpm build`；将五个包打包到 `/tmp/opencode/dsh-040-tarballs/`（按包 `pnpm pack --pack-destination ...` 或等价方式），记录 tarball 列表。
  - 建立隔离 `DSH_HOME=/tmp/opencode/dsh-040-home`、隔离 profile 名（例 `verify_040`），全程设置 `DSH_HOME` 与目标 dsh PATH；严禁触碰 `/home/tangyi/.dsh/profiles/web` 和当前运行中的 `dsh web` pid。

- [ ] **Step 3: 真实宿主/插件安装与 CLI 验证**
  - 用隔离环境中的目标 `dsh plugin --profile <tmp> add <tarball>` 安装 4 个独立包（或 `dsh-plugins-all` + 对应子包，按仓库既有单装/聚合约束二选一），`dsh plugin --profile <tmp> list` 确认版本与 `engines.dsh` 校验通过。
  - 启动隔离 `dsh web`（目标 CLI + 同一隔离 `DSH_HOME`/profile，随机/独立端口）；记录日志路径与 pid，验证期间不杀用户真实服务；验证完成后只停止该隔离进程。
  - 运行 `dsh-verify-isolated` 更新后的 skill/脚本 `--audit`（PATH 指向目标 dsh）或等价隔离 audit；验证其版本门禁接受 0.4.0-rc.1、拒绝其它版本。
  - 运行 `provider-usage` 相关真实宿主探针（若环境存在 `dsh-verify-isolated --probe-provider-usage` 路径则用其验证；无凭据写“未验证（无凭据）”，不伪造 pass）。

- [ ] **Step 4: 浏览器/API/交互验证**
  - 用浏览器自动化或官方验证工具打开隔离实例；检查：
    - Console 无插件加载错误/未捕获异常；四个插件在 Plugins 页可识别并加载；
    - mcp-manager：插件页 `plugins.row.config` 配置入口、MCP 服务器/工具列表 UI；
    - notifier：Notification center（Events/Channels/History）、设置 section、通知测试事件；
    - provider-usage：胶囊/详情面板、usage statistics 设置 section、模型/provider 检测、刷新数据；
    - verify-isolated：skill 列表/脚本可发现；
    - 明暗主题、窄屏；DOM 兜底（`[data-conversation-scroll]`、`.pI_x6G_centerCol`、`[data-pane="conversation"]` 是否实际存在）；
    - API：未认证 401、带该实例凭据 200、三个插件只读 API 正常、三路 SSE、非回环 admission 403/401/503 行为与 405；只做只读/测试性请求，不写用户真实数据。
  - 输出证据清单（日志、URL、命令 exit code、截图/文本摘录路径），未跑项写 `NOT-RUN` 与原因；不得用模拟测试结果替代真实宿主证据。

- [ ] **Step 5: 收口汇报**
  - 整理每个 lane 的 commit、集成 diff 统计、全部门禁 exit code、真实宿主/浏览器验证结论与未验证项。
  - 此时不创建 tag、不改包版本、不做发布；等待维护者审核后再讨论版本号、upgrade chain 空步、release notes、PR 合并与发版。

- [ ] **Step 6: 统一提交 PR（仅在真机验收全部通过后）**
  - 确认 L6 全部门禁与真实宿主/浏览器验收全部通过、无未跟踪产物、主 checkout 未写入后，将集成分支 `task/040-rc1-adaptation` 推送到 `origin` 并以 `origin/main` 为 base 创建一个 PR（不 push tag、不发布、不改包版本）。
  - PR 正文必须包含：基线/范围声明（唯一适配 DSH `0.4.0-rc.1`，精确 `engines.dsh`，不做 0.2/0.3 兼容）、完整提案说明（兼容适配与验证范围）、各 lane 变更摘要、逐条实际命令与 exit code、真实隔离宿主/浏览器验证证据、未验证项（含原因）。
  - 创建 PR 后不合并、不自动打 `approved`；把 PR 链接与验收摘要交给维护者（用户）审批，等待用户决定是否合并及后续发版。

## Review Focus

- 0.4 `dsh-plugin-manager` 因 `engines.dsh` 或 peer 不满足而阻断安装/激活：L0 必须把五个包 `engines.dsh` 精确改为 `0.4.0-rc.1` 并把 peer 一次改对；真实 `dsh plugin add/list` 验证（目标 0.4.0-rc.1 通过）；同时核对精确 pin 不接受其他 0.4 版本（`0.4.0-rc.2`/`0.4.0`）。
- `dsh-verify-isolated` 的精确版本门禁：只改某个测试常量而漏改脚本/文档会导致真实 0.4 运行 fail-closed；必须全仓该包搜索并真实 `--audit` 验证。
- canonical `:` 服务键：旧点号在 rc.1 因 normalize 仍能跑，容易掩盖漏改；必须源码、测试夹具、e2e 字符串和文档全部按 canonical 检查，且不得依赖过渡兼容层。
- 客户端真实 UI：单元测试无法证明 0.4 双栏插件管理、`settings.section` 入口归属、浮窗/暗色主题和 DOM 锚点；L6 必须真实浏览器验证。
- 无类型宿主服务（credentials/attachments/loader/sessionProjections）与多目录 workspace 语义：静态 diff 覆盖不到；L6 真实探针/日志记录结论，缺失时明确写未验证。
