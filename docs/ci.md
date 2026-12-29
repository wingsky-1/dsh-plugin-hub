# CI 与质量棘轮（一页说明）

一份清单、一个执行器、一份策略。新体系没有旧门禁脚本目录、豁免台账或第二份阈值表；细节看
[ci/manifest.mjs](../ci/manifest.mjs)、[ci/plan.mjs](../ci/plan.mjs)、[ci/runner.mjs](../ci/runner.mjs)、
[ci/quality.mjs](../ci/quality.mjs) 与 [ci/policy.json](../ci/policy.json)。

## 四个时刻

| 时刻 | 触发 / 入口 | 跑什么 | 挡住什么 |
| --- | --- | --- | --- |
| 本地 | 手动 `pnpm check`（当前工作树改动）、`pnpm check:pr`（以 `origin/main` 为基模拟 PR）、`pnpm check:all`（全仓，发布前/大改动） | 与 CI 同一份计划：受影响包 build/test/typecheck/导出面/产物检查 + 受影响静态检查 | 低级错误；免等 CI |
| PR 必过 | `.github/workflows/ci.yml`（pull_request / push main） | `plan` → Linux `package` 与 Windows `win-package` 矩阵（受影响包 × Node 24/26）∥ `static` 与 `win-static`（Node 24/26）→ `gate` 汇合断言（双 OS 双 Node 版本全过才放行） | 不能合入的改动 |
| 质量棘轮 | `.github/workflows/quality.yml`：夜间 `schedule`（UTC 20:00，cron `0 20 * * *`）、手动 `workflow_dispatch`、`release.yml` 的 `workflow_call` | `measure`（`pnpm quality`：`runner local --all` + `test:contract` + 覆盖率采集）∥ 变异分片（按源码目录自动派生、以源码行数为权重按总权重降序调度，不拆桶、不保存段配置）→ `report` 对照 policy 下限判分 | 质量下滑；发布前质量不达标 |
| 发布 | 推 `v*` tag 触发的 `.github/workflows/release.yml` | 先调用 Quality 流程全量实测；通过后校验版本、构建、发布证据、`pnpm publish` | 带质量退化发布 |

## 本地命令

| 命令 | 用途 |
| --- | --- |
| `pnpm check` | 当前工作树改动 → 受影响包与静态检查（秒级~1m 迭代） |
| `pnpm check:pr` | 以 `origin/main` 为基准的 PR 计划（与 CI 同一计划函数） |
| `pnpm check:all` | 全仓全包检查（发布前或动构建链/包结构时） |
| `pnpm quality` | 质量流程本地入口：全仓检查 + 契约 + 覆盖率采集；不含 PR 必过路径 |
| `pnpm cov` | 只跑覆盖率采集（vitest coverage，产物 `coverage/`） |

## 清单与策略

- **清单**：[ci/manifest.mjs](../ci/manifest.mjs) 是 PR/main 必过检查的唯一清单（每条写明挡什么、
  job、选择器、命令与超时）。[ci/plan.mjs](../ci/plan.mjs) 按 diff 算出受影响质量单元与改动类别；
  [ci/runner.mjs](../ci/runner.mjs) 在本地与 CI 执行同一份计划。新增检查 = 清单加一行 +
  `ci/test/*.test.mjs` 用例，不改 workflow 逻辑。
- **策略**：[ci/policy.json](../ci/policy.json) 是唯一阈值事实源，含 `protectedPaths` 与各质量单元
  的覆盖率/变异得分下限。下限只许升不许降；PR 由 [ci/policy-compare.mjs](../ci/policy-compare.mjs)
  做单调比较，改动 `ci/**`、`.github/**`、`.dsh/skills/**` 或 `packages/*/export-surface.json`
  等受保护路径须带维护者 `approved` 标签。没有 per-file 豁免、pending 名单、soft 开关或 override 参数。
  唯一的一次性迁移是首次全量实测后的初始基线校准：仅当 base 无 `initialCalibrationApplied` 且 head 将其置为
  `true` 时，允许下调包级覆盖率/变异下限并打印 notice；该标记之后不可移除，再次下调仍判削弱。
  测量口径变更（例如开启 related-mode 收窄测试面）后的再校准同样是一次性的：仅当 base 无
  `methodologyCalibrationApplied` 且 head 置为 `true` 时允许下调，之后不可移除。
- **发布物导出面基线**：`packages/<pkg>/export-surface.json` 是已发布 ABI 契约，由
  `node ci/checks/export-surface.mjs --snapshot` 更新，属于受保护路径。

## 变异分片与并行

- 分片由 `deriveShards`（[ci/quality.mjs](../ci/quality.mjs)）从工作区源码实时派生，不保存分片清单或
  派生的 Stryker 配置：先按源码目录分桶，每个桶恰为一个 `<unit>-<bucket>` 分片（不拆分桶），
  文件权重为源码行数（内容换行数，末尾无换行残行计一行）。最终分片按桶总权重降序（同权重按 id）
  排序，最重的桶先启动，作为 LPT 调度顺序。
- 不拆桶的实测依据（run 51753219497，main 038a50fc，含 #1236 拆分方案）：拆成 74 分片后变异
  job 耗时总和从 219.6 升至 259.9 job-min，变异收尾从 23.2m 升至 25.4m（相对 run 起点），
  Quality 总耗时 25.7m（旧 Quality 约 23.4m；旧 Release 含 publish 共 25.7m，亦无改进）；
  原因是单文件主导桶无法靠拆桶提速——`dsh-provider-usage-shared` 含
  `packages/dsh-provider-usage/src/shared/sanitize.ts`（141 个 timeout 变异体）仍需 16.5m，
  且按块行数排序把它推迟到 8.9m 才启动（尾 25.4m），拆分还使 dry-run/启动开销翻倍。按 run
  51736421052 的 50 个未拆桶与原始 job 时长模拟（源码行数权重降序 + max-parallel 16）：四个大桶
  （shared、registry、aggregate、schedule）与 `dsh-mcp-manager-server-connection` 均从 t=0 启动，
  变异尾耗时投影约 16.9m（旧 23.2m、拆分后 25.4m），Release 约 20m。
- `.github/workflows/quality.yml` 的 `mutation` 矩阵 `max-parallel: 16`，在 GitHub 标准 20 并发上限内
  为 `measure` 与 PR CI 留余量；单分片 `timeoutMinutes` 保持 45 分钟。
- Stryker `timeoutMS` 保持 60 秒：30 秒方案在未拆分的 `dsh-mcp-manager-server-shared` 分片实测
  （dry-run 净测试 21.6 秒）时，`compose.ts:283` 的悬挂变异体从 `Killed` 变为 `Timeout`（该分片
  killed 304→303、timeout 0→1、survived 96→96、noCoverage 35→35，得分同为 76.00）；随后在
  `dsh-provider-usage-shared-2`（`sanitize.ts`，583 个变异体）30 秒探针中又发现 2 个
  `Survived → Timeout` 掩盖（killed 250、timeout 145→147、survived 14→12，quality 公式得分
  96.58→97.07 虚增）。按「禁止 Survived/NoCoverage→Timeout 掩盖」判据拒绝 30 秒方案，维持 60 秒；
  后续若再降，须先处理 static-survivor 超时掩盖问题并在多分片基线上验证无任何掩盖。

## 退出码三态

- `0`：通过。
- `1`：判据按设计判红（结论可信：改动确实不达标）。
- `2`：门禁故障（输入缺失、解析失败、子进程起不来、超时、被信号杀死等，不可信）；
  **禁止合并**，原 issue 开 P0 跟踪，不允许以「环境抖动」结案。
- runner 会上收检查的 exit 2 为整体 2；汇合 `gate` job 只断言上游 job 全为 success。
- 结论里逐条粘贴实际 exit code；任一非 0 不得声称完成。

## 质量报告与工单

- 测量结果写入 step summary 与 artifact（覆盖率摘要、各分片变异报告、
  `quality-report.md` 与 `quality-status.json`）。
- 任一指标低于 [ci/policy.json](../ci/policy.json) 下限判红（exit 1）；数据缺失/解析失败判门禁故障
  （exit 2）。绿时不开 issue；判红或故障时按标题 `chore(quality): 质量棘轮未达标` 创建或追加 issue，
  带上 run 链接与各项差距。
- 触发面：夜间定时、`workflow_dispatch`、`release.yml` 的 `workflow_call`；PR 路径不跑变异、
  覆盖率或复杂度统计，不受额外标签开关影响。
