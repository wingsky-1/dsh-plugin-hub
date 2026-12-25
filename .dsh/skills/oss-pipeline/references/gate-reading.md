# 门禁落点辨析（当前 CI 架构的阅读版）

权威口径以根 `AGENTS.md` 门禁与 `docs/ci.md` 为准，本文件只做执行期阅读版，不另立口径。

## 四个时刻

| 时刻 | 入口 | 跑什么 |
| --- | --- | --- |
| 本地 | `pnpm check` / `pnpm check:pr` / `pnpm check:all` | 与 CI 同一份清单/计划/执行器，按工作树或 `origin/main` 基计算受影响单元 |
| PR 必过 | `ci.yml` 的 plan → package 矩阵 ∥ static → gate 汇合 | 受影响包 build/test/typecheck/导出面/产物 + 受影响静态检查（lint/format/source-rules/aggregate/docs/ci-self-test） |
| 质量棘轮 | `quality.yml`（夜间 UTC 20:00 / `workflow_dispatch` / `workflow_call`） | `pnpm quality` 全仓检查 + 契约 + 覆盖率采集；按源码目录派生的变异分片；report 对照 `ci/policy.json` 下限判分 |
| 发布 | `release.yml`（推 `v*` tag） | 先 `workflow_call` Quality 全量实测，通过后校验版本、构建、发布证据、`pnpm publish` |

## 关键事实

- PR 必过检查的唯一清单是 `ci/manifest.mjs`；计划是纯函数 `ci/plan.mjs`；执行器是 `ci/runner.mjs`，
  本地与 CI 同源。新增/删除检查改清单 + 补 `ci/test/*.test.mjs`，不改 workflow 逻辑。
- PR 路径**不跑**覆盖率、变异或复杂度统计，也不再有全量标签开关——高风险改动需要更深的
  本地验证时跑 `pnpm check:all` 或 `pnpm quality`。
- 分支保护的 required check 是聚合闸 `CI Gate`（`ci.yml` 的 gate job），它只断言上游 job 全 success；
  判红与门禁故障（exit 2）都由上游日志与 runner 摘要给出。完成定义不读作「CI 已验全仓 test」。
- 质量下限、测量面与受保护路径唯一事实源是 `ci/policy.json`；下限只许升，降低由
  `ci/policy-compare.mjs` 在 PR/push 计划中判红。报告判红或门禁故障时按固定标题
  `chore(quality): 质量棘轮未达标` 建/追 issue。
- 没有豁免台账、per-file 豁免、pending 名单、soft 模式、override 参数或每日 observe 基线；
  旧门禁脚本、登记表、派生 Stryker 配置与增量基线均已删除。

## 旧称映射

- 旧三层门禁命令（changed / pr / full）分别对应 `pnpm check` / `pnpm check:pr` / `pnpm check:all`
  （质量测量另由 `pnpm quality` / Quality workflow 承担）
- 旧全仓集中门禁（contract / pack:check / verify:npmlayout / stryker:check 等）已退役；
  当前对应项并入 `ci/manifest.mjs` 与 Quality 流程。
