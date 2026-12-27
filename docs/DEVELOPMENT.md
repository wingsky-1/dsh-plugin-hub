# DEVELOPMENT — dsh-plugin-hub 开发规范

> 覆盖**宿主端 / 客户端**两类代码的写法与构建契约，以及我们统一后的客户端形态
> （干净模块 + 独立 CSS + `src/client/` 目录 + 第三方内联）。适用于本公开仓库
> `packages/dsh-*` 的开发与维护。构建/契约/发布脚本见 `scripts/`；仓库级硬性规则见根
> [AGENTS.md](../AGENTS.md)，发版执行规程见 [.dsh/skills/dsh-plugin-release/SKILL.md](../.dsh/skills/dsh-plugin-release/SKILL.md)。

<a id="0-构建总览"></a><a id="user-content-0-构建总览"></a>

## 0. 构建总览

每个插件包 = 独立 npm 包（`@wingsky-1/dsh-*`），发布物自包含（第三方依赖构建期内联）。

> **安装依赖**：本仓库是 pnpm workspace（`pnpm-workspace.yaml` + 包间 `workspace:*`
> 协议 + pnpm 严格 node_modules）。动手前必须 `pnpm install`（在仓库根执行）。
> **不要用 `npm install`**——它会因 `workspace:*` 协议与 pnpm 布局而失败，且无法
> 复现 CI 的依赖解析结果。

```sh
pnpm install       # 仓库根，pnpm workspace 依赖安装（必须先于一切构建）
pnpm build         # 全仓构建 = pnpm -r build（各包：clean-lib → tsc → bundle-host）
pnpm test          # 全包测试（Node ^24.22.3 || >=26.13.1 原生 type stripping 直跑；包内为 run-vitest.mjs）
pnpm typecheck     # 全仓类型检查
pnpm check         # 本地迭代：当前工作树改动 → 受影响包与静态检查
pnpm check:pr      # 开 PR 前：以 origin/main 为基模拟 CI PR 计划
pnpm check:all     # 收尾全量：动构建链 / 包结构 / 发布前
pnpm cov           # 覆盖率采集（vitest coverage / istanbul provider，产物 coverage/）
pnpm quality       # 质量流程本地入口：全仓检查 + 契约 + 覆盖率采集
pnpm docs:check    # 文档 README/相对链接校验
```

> Node 版本：目标 DSH `0.4.0-rc.1` 的运行前提是 **`^24.22.3 || >=26.13.1`**；本仓根/包
> `engines.node` 已同步该范围，本地直跑 TS 与测试仍用原生 type stripping；CI 固定 Node 24
>（解析到满足 `^24.22.3` 的最新 24.x）。
> 四个时刻、命令、退出码三态与质量报告的完整说明见 [docs/ci.md](ci.md)。
>
> **唯一策略文件**：阈值与受保护路径只在 [ci/policy.json](../ci/policy.json)：
> `quality.coverage`（`include` / `exclude`，`vitest.config.ts` 直接读取）、
> `quality.mutation`（排除模式与排除算子）、`quality.global`（`lintWarnings` 与
> `complexity` 阈值）以及 `quality.packages` 内每个质量单元的覆盖率/变异得分下限。
> 下限只许升不许降，由 [ci/policy-compare.mjs](../ci/policy-compare.mjs) 对比
> `origin/main` 执行；受保护路径改动须维护者 `approved` 标签。没有 per-file 豁免、
> pending 名单、soft 开关、override 参数或第二份登记表。
>
> **覆盖率口径**：`pnpm cov` = vitest 的 istanbul provider，project 集合由
> `ci/test-layers.mjs` 的 `COVERAGE_PROJECTS`（unit / integration / client-unit /
> client-dom / shared-mutation）决定；测试直连 `src/`，分母按 policy 的
> `quality.coverage.include` 与 `exclude` 计算，未加载的源文件按 0% 计入分母。
> `e2e` 与 `bundle`（contract）不进覆盖率，仍由 `pnpm test` 全量执行。
>
> **质量测量与 CI**：PR 必过路径只跑确定性、分钟级判据（受影响包的
> build/test/typecheck/导出面/产物检查 + 受影响静态检查），不跑覆盖率、变异或复杂度测量。
> 质量流程（`.github/workflows/quality.yml`：夜间定时、`workflow_dispatch`、
> `release.yml` 的 `workflow_call`）全量测量：`pnpm quality` + 按源码目录自动派生的
> 变异分片（`node ci/quality.mjs shard --id <shard>`），`report` 对照 policy 下限判分；
> 判红或门禁故障时按标题 `chore(quality): 质量棘轮未达标` 建/追 issue。没有增量变异基线、
> 孤立分支、overlay 或每日 observe 班次；每次测量都是全量重算。
>
> **测试单份维护**：变异与覆盖率都直连 `packages/*/test/**` 与 `src/**`，不再维护
> 派生段配置或变异拓扑登记；新增/删除测试文件时同步更新该包 `package.json` 的
> `--min`（测试文件数下限）。仓库出现任何遗留 src 副本测试文件（含未跟踪）由
> `ci/checks/source-rules.mjs` 的 `no-src-tests` 判红。

目录结构：

```text
packages/dsh-*/            # 每个插件 = 独立 npm 包（@wingsky-1/dsh-*）
  src/index.ts             # 宿主端入口（cordis service，export ROUTES 作客户端路由单一来源）
  src/client/index.ts      # 客户端干净模块入口（只 export apply/inject，无 load/IIFE 外壳）
  src/client/style.css     # 客户端样式（独立文件，构建期 text-loader 内联进 client.js）
  src/client/*.ts          # 客户端辅助模块（宿主用不到、仅浏览器侧）
  src/*.ts                 # 其余为宿主模块；宿主导出的 profile 依赖另见 cordis.patch.yml
packages/dsh-plugins-all/  # 聚合包（dependencies 引用全部子包，发布用 pnpm publish 替换版本号）
shared/                    # 宿主端共享层（loopback/host-utils/paths/dsh-home/sse-hub/…），构建期内联进各包，不发布
scripts/                   # 仓库维护脚本（*.ts，Node 直跑；按职能分 build/ derive/ lib/ maintenance/ release/ test/ data/）
```

`scripts/build/bundle-host.ts` 编排单包构建：

1. esbuild 内联 `shared/*` 进 `lib/index.js`（宿主端自包含单文件）。
2. 客户端经 `scripts/build/build-client.ts`（唯一契约外壳/注入点）构建 `lib/client.js`。
3. d.ts X1：shared 声明随包机制（见下小节）。
4. 拷贝资源（非代码文件，递归且保持相对路径）+ LICENSE。
5. 第三方 license 归集：扫描产物中 esbuild 的 node_modules 模块注释，把真实被内联
   的第三方库（含传递依赖）license 文本写入 `lib/THIRD-PARTY-LICENSES`
   （`scripts/build/collect-licenses.ts`）。**运行时依赖 = 构建期内联**——内联在法律上
   等于分发该库副本，必须随发布物附其 license 文本与版权声明。

<a id="dts-x1"></a><a id="user-content-dts-x1"></a>

### d.ts X1：shared 声明随包机制（#478）

宿主端共享层（shared/）是 **真 TypeScript 源码 + 原地 emit 的声明**（#1028 后续重构
取代此前的「js + d.ts 双写 / 不可 TS 化」）：`.ts` 实现编译出的 `.js` 经 esbuild 内联进
各包运行时，同一次编译产出的 `.d.ts` 声明经 X1 随包发布。
X1 在 bundle-host 构建宿主产物时对 **tsc 声明产物**做两件事（纯类型层，运行时无关）：

- **2a 路径改写**（`scripts/lib/rewrite-dts-paths.ts`，`rewriteDtsPaths`）：改写
  `lib/**/*.d.ts` 中所有指向**仓库外 shared/** 的相对引用——tsc 从 src/ 原样写入
  声明的 `../../shared/` 等（实际形态 `(?:\\.\\.\\/)+shared/`）→ 指向**包内副本**。
  前缀按当前文件在 lib/ 下的目录深度归一为 `'../'.repeat(depth + 1)`：整体吞掉任意
  深度 `../` 前缀后按文件深度重算——顶层 `lib/x.d.ts`（depth 0）→ `../shared/`，
  子目录 `lib/client/x.d.ts`（depth 1）→ `../../shared/`。引用原深度与文件深度无
  对应关系（归一化语义：一律按**文件**深度）。顺带把相对 `.ts` 后缀 import 回写
  `.js`（rewriteRelativeImportExtensions 的 d.ts 不回写缺口，issue #276；未启用该
  flag 的包无匹配，天然无操作）。发布后 d.ts 不再引用包外路径，类型解析全部落在
  包内副本。
- **2b 声明副本进包**：把仓库根 `shared/` 下全部 `.d.ts`（递归，含子目录如 `client/`）复制进 `packages/<pkg>/shared/`（保留相对目录结构），随包发布。
  复制谓词与遍历实现 = `scripts/lib/walk-files.ts` 的 `walkFiles`（单一事实源）。

**副本清单来源**：不是包内静态清单——每次构建**实时枚举仓库 shared/**（`walkFiles`
谓词 `.d.ts`）。包根 `shared/` 不入 git、属构建产物（.gitignore
`packages/*/shared/`；clean-lib 只清 lib/ 不清包根 shared/），经各包 package.json
`files` 白名单 `shared/**/*.d.ts` 发布。

**与 shared 准入规则的关系**：X1 是 shared 契约的**发布面强制器**——准入规则
（shared/README.md 准入 1-7：≥2 稳定消费者、无包级常量依赖、跨 apply 状态语义明确、
无泄漏、登记消费方与行为契约、独立测试、显式废弃两步走）约束**哪些模块有资格进
shared**；X1 保证**已准入的模块随每个消费包完整发布**（机制保证）。「准入审核 →
进 shared → 自动随包」，使 shared 单点维护而各包发布物自包含不断链。

**发布物检查**：`scripts/build/bundle-host.ts` 每次构建把 `shared/**/*.d.ts` 副本写入
包内 `shared/`；包导出目标与构建产物（`lib/index.js`、`README.md`、`LICENSE`、
`cordis.patch.yml`、`locale/en.json` 等）由 `ci/checks/package-artifacts.mjs` 检查。
旧的 shared-dts 断言链随旧 pack-check 门禁退役。

宿主端类型一律用官方类型层（pnpm-workspace catalog 锁版：`@deepseek-ai/cordis`
的 `Context` + `@deepseek-ai/dsh-host-webserver` 的 `WebRoute`/ctx.webServer 增强 +
`@deepseek-ai/dsh-tools` 的 `ToolDefinition`/ctx.tools 增强等；仅 import type，
`ci/checks/source-rules.mjs` 的 no-runtime-value-import 禁止运行时值导入）。原自建类型层 `types/dsh.d.ts` 已删除（issue #48）。

**版本适配策略（唯一目标 runtime）**：官方类型层 catalog 当前锁定 DSH
`0.4.0-rc.1` / Cordis `4.3.0`（以 `pnpm-workspace.yaml` 的 catalog 为唯一权威版本事实源），
**只适配该唯一 RC，不承诺 `0.4` 线其他 rc 或正式版；其它 runtime 均不在支持范围**。各
active/standalone 包的 DSH 官方 peer **成员集合**登记在 `scripts/data/plugins-manifest.json`
的 `dshPeerContracts`，而成员版本来自 catalog。各包 `peerDependencies` 是 DSH 读取 link
清单时必须看到的**精确 SemVer 投影**，升级 catalog 后运行 `pnpm catalog:sync-peers` 生成；
生成器只更新合同成员的值，拒绝 range、成员增删、并发覆盖和非原子回滚；
`pnpm check` / `pnpm check:all` 的包检查（build/test/typecheck/导出面/产物）验证源清单与
构建产物一致。所有 active/standalone 包的 `engines.dsh` 同样精确钉死为同一目标版本
`0.4.0-rc.1`（精确 SemVer，不是范围），不保留 `0.2`/`0.3` 兼容段，也不接受 `0.4` 线其他
rc 或正式版：DSH 插件管理按 `engines.dsh` 判定不满足需求并阻断安装/激活。聚合包不得声明
DSH 官方 peer。`devDependencies` / `dependencies` 继续使用 `catalog:` 交给 pnpm 解析。Node
要求保持 `^24.22.3 || >=26.13.1`，客户端 React peer 保持 `^19.3.1`。升级 catalog 须先由
维护者确定新的唯一目标、发布与目标 runtime 匹配的插件，再按本文的升级顺序切换 DSH；不要
先把 DSH 升到新 rc、再期待旧 exact-peer 插件继续兼容。随后跑全量门禁并核验受影响的结构
（如 SessionHeader.origin / Agent.session），同步根 README「版本适配」与 release notes
锚定声明。

<a id="1-宿主端srcindexts规范"></a><a id="user-content-1-宿主端srcindexts规范"></a>

## 1. 宿主端（`src/index.ts`）规范

- **单入口**：`src/index.ts` export 一个 cordis service；需要给客户端传路由时
  `export const ROUTES` 作为**单一事实源**——`bundle-host` 经 `__DSH_ROUTES__`
  define 注入给客户端（客户端不引用则零影响）。
- **依赖纪律**：只 import `../../shared/*`（loopback / host-utils / paths / dsh-home，构建期
  内联）与 Node 内置模块；**任何第三方运行时依赖一律由 esbuild `--bundle` 内联**
  （如 mcp-manager 宿主用的 `fast-glob`），发布物不以运行时 npm 依赖形式发布。
- **安全**：路由保留 loopback 快路径；目标 `0.4.0-rc.1` 的 `WebRoute.auth` 默认 `required`，插件自围栏路由须显式声明 `auth: "anonymous"`（目标 connection 仍对 anonymous 做 Host/Origin 源检查）。非回环短请求实时读取 `ctx.connection` 并调用官方 `admit()`，只有返回 admitted Peer（有效 `PeerScope`）时准入，401/403/503/未知结果/异常/伪 Peer 一律 fail-closed，身份通过后才判方法错 405。非回环 SSE 另用官方 `connection.admit` 保留 `PeerScope` 并绑定释放生命周期；`/health` 必项。宿主插件 inject 使用 canonical `connection:authentication`（Cordis 4.3 以 `:` 为规范键），客户端相应服务键 `remote:models` 同口径。RPC/端点做参数校验；密钥/凭据不入包。
- **挂载**：`cordis.patch.yml`，patch **id 用 `dsh-<name>`**；声明 `dsh.client` 时必须有
  `exports["./client"]`（包产物检查与客户端契约测试断言，缺则整包拒载）。**独立包与聚合包
  禁双装**（同 id 双装 loader 报 duplicate）；改独立包 patch 后必须
  `node ci/checks/aggregate.mjs` 重新生成聚合 patch。
- **测试**：`pnpm test` 直跑（包内实现为 `node ../../scripts/test/run-vitest.mjs --min <N>`）。
  运行器由 vitest 承载：根 `vitest.config.ts` 从 `ci/test-layers.mjs` 的
  `PACKAGE_LAYERS` / `ROOT_LAYERS` 派生 project（`test/unit` → `unit`、
  `test/integration` → `integration`、`test/client-unit` → `client-unit`（直连 src 的客户端
  纯逻辑判据）、`test/client-dom` → `client-dom`（happy-dom 环境，直连 src 的 DOM 单测）、
  `test/bundle` → `contract`、`test/e2e` → `e2e`，及根 `shared/test/**/*.mutation.test.ts`
  → `shared-mutation`），每个测试文件独立环境（per-file 隔离），包级调用按 cwd 自动收窄到本包；
  乱序验证用 `--sequence.shuffle` 透传。
  测试文件直跑 TS 源码，但部分文件断言 `lib/` 产物
  （如客户端产物契约），故跑前仍需 `pnpm build`；必含 loopback 快路径、官方认证
  401/403/undefined、405 与长流 Peer 生命周期用例 + 客户端契约断言（`assertClientSourceContract` / `assertClientProductContract`）。
  `--min` 是**测试文件数**下限（vitest json reporter 的 `testResults` 计数），用于封堵
  include 配置漂移导致部分文件漏收集的假绿向量；新增/删除测试文件时同步更新该包
  `package.json` 的 `--min`。

### 测试分层与质量测量单元

测试文件按**机制**分层，目录即分类源（不按文件名判断）；层 glob 与环境/超时唯一定义在
`ci/test-layers.mjs`（根 `vitest.config.ts` 与 `ci/quality.mjs` 共用）：

| 层                    | 判据                                                                                     | 进覆盖/变异测量面 |
| --------------------- | ---------------------------------------------------------------------------------------- | ----------------- |
| `test/unit/**`        | 单模块 / 纯逻辑 / fake 驱动、只做临时目录 I/O（允许为覆盖分支而短暂 bind 一个临时端口） | 是                |
| `test/integration/**` | 以真实 socket/真实组合根为被测对象：真实 http server、真实 cordis Context、真实配置迁移  | 是                |
| `test/client-unit/**` | 直连 `src/client/**` 的**纯逻辑**判据（判定、映射表、状态机），不需要 DOM；环境 `node` | 是                |
| `test/client-dom/**`  | 直连 `src/client/**` 且加载期/运行期真的读写 DOM，必须 `happy-dom`                     | 是                |
| `test/bundle/**`      | 断言对象是客户端**构建产物**形态（`lib/client.js` 等）；project 名为 `contract`        | 否                |
| `test/e2e/**`         | 真实监听端口 / spawn 子进程 / 真机系统调用的大 smoke                                     | 否（单元无 4 层测试时回落作为变异测试选择器，如 `dsh-verify-isolated`） |
| `shared/test/**/*.mutation.test.ts` | 根 shared 层直连 `shared/*.ts` 的变异测试（`ROOT_LAYERS["shared-mutation"]`） | 是（shared 单元） |

- 支撑文件（`test/helpers.ts`、`test/client-helpers.ts`、`test/smoke-lib.ts`、
  `test/*.worker.mjs`）不入任何层、不计 `--min`。
- 质量单元由 `ci/plan.mjs` 的 `qualityUnits` 从工作区图派生：有运行时源码
  （`packages/<pkg>/src` 或 `shared/`）的包/层各为一个单元；聚合包与纯配置包不在其内。
- 变异分片由 `ci/quality.mjs` 的 `deriveShards` 从源码目录实时派生：包内按 `src/` 顶层目录
  分桶（顶层文件归 `entry`），`src/server/<domain>/` 再按 domain 拆为 `server-<domain>`
  （`src/server/` 顶层文件归 `server`），`shared/` 分 `core` / `client`；每个桶恰为一个
  `<unit>-<bucket>` 分片，不拆分桶。文件权重为源码行数，分片按桶总权重降序（同权重按 id）
  输出作为 LPT 调度顺序；不保存派生的 Stryker 配置目录，不维护段清单/拓扑登记表。
  不拆桶的实测依据：拆成 74 分片（#1236）使变异 job 耗时总和从 219.6 升至 259.9 job-min、
  尾耗时从 23.2m 升至 25.4m，单文件主导的 `sanitize.ts`（141 个 timeout 变异体）所在的
  `dsh-provider-usage-shared` 无法被拆开且被行数排序推迟启动；50 个未拆桶按源码行数权重降序
  + max-parallel 16 的投影尾耗时约 16.9m。
  包分片的 `testInclude` 默认是 4 个源码测试层，若该包 4 层均无测试文件则追加 `test/e2e/**`
  回落（如 `dsh-verify-isolated`）。
- 排除面只在 `ci/policy.json`：`quality.mutation.excludedMutations`（典型字面量算子）、
  `quality.mutation.exclude`（类别规则，如声明文件、适配器 .mjs）；覆盖率 include/exclude
  在同一文件 `quality.coverage`。新增/删除测试文件时同步该包 `package.json` 的 `--min`；
  不再有旧的拓扑/段配置同步步骤。

### 测试夹具生命周期：静态求值面不得执行被测生产函数（#1243）

**规则**：被覆盖率/变异测量的模块（上表「进覆盖/变异测量面」为是的层与 `shared/test/**`，
以及这些测试直接 import 的 `test/helpers.ts` / `test/client-helpers.ts`），其测试与 helper
的 **module scope、`describe` / `suite` 注册回调体（收集期）与 `beforeAll`** 不得执行被测
生产函数（`packages/<pkg>/{src,lib}/**`、`shared/**` 非 `test/`、workspace `@wingsky-1/dsh-*`
导出的函数 / 对象方法 / 构造器）。需要夹具时放进 `beforeEach`（每个用例重建）或测试内部
惰性构造；共享 fixture 里只放纯数据 / 常数，不要在模块顶层或 `beforeAll` 调生产工厂。

**为什么**：`@stryker-mutator/vitest-runner` 只在全局 `beforeEach` 记录 `currentTestId`
（`stryker-setup.js`）。module scope、`describe` 收集期与 `beforeAll` 执行的生产代码落在
`currentTestId` 之外，会被记成 **static coverage**：对应变异体成为 static mutant，
`ignoreStatic: false` 时必须重跑整个相关测试集。后果是分片墙钟被放大，且 60s
per-mutant timeout 会把「挂住」翻成「击杀」而虚增分数；#1242/#1250/#1253/#1255 的
provider-usage 夹具迁移即按此口径收口（分片 static 395→34、970→17，墙钟显著下降）。
反例形态：`const x = prodFn()` / `beforeAll(() => prodFn())` / `describe("...", () => { const x = prodFn() })`。

**成本与写法**：`beforeEach` 增加单测试初始化次数，但普通纯函数 / 内存夹具成本很低（provider
全套 73 files / 3798 tests 含 e2e 约 12.85s，仍可接受）；重 I/O 或昂贵的共享夹具优先做
「模块顶层只声明常量，`beforeEach` 只重置必要状态 / 测试内惰性构造」，不要把昂贵装配全量
塞进每个 `beforeEach`。helper 若只服务单条 lane 就近写在 lane 测试旁，不扩大共享面。

**防回归**：`pnpm lint` 的本地 ESLint 规则 `dshTestFixture/no-production-call-in-static-scope`
（实现见 `tools/lint/rules/test-fixture-lifecycle.js`，覆盖层由 `ci/test-layers.mjs` 的
`COVERAGE_PROJECTS` 派生，层定义缺失 fail-closed）对上述静态求值面里的生产函数调用直接判
`error`（预算 0，无豁免通道）；`e2e` / `bundle` 层不进覆盖与变异测量，不在其覆盖面。发现
报错时把调用移入 `beforeEach` 或测试体，不要靠 disable 注释绕过。规则自测见
`tools/lint/test/test-fixture-lifecycle.test.mjs`。

**已知边界（不引入 ignoreStatic）**：生产源码模块顶层的常量 / 正则 / 函数声明在 import 期
求值，会天然产生一批固有 static mutant——当前全仓 active static 约 677（top：provider-shared
109 / notifier-channels 67 / client 58），属既有测量口径的已知边界，不改判分口径。#1236 的
`ignoreStatic` 实验已拒绝：878 个 mutant 被移出测量、scorer 拒绝 `Ignored`、本地分数骤降。
若未来 Stryker/Vitest 升级改变 `currentTestId` 记录时机或 hook 顺序，上述规则与边界需重新
复核。

### 落盘路径必须感知 DSH_HOME（#510）

凡插件自行落盘或读取持久化文件（配置、历史、状态、缓存等），路径 base 一律
`process.env.DSH_HOME ?? join(homedir(), ".dsh")`，**禁止直拼 `join(homedir(), ".dsh", ...)`**：

- **为什么**：官方 dsh 在隔离环境（多实例 / 测试沙箱 / dsh-verify-isolated 临时
  home）下运行时，settings 存储等宿主数据已随 `DSH_HOME` 隔离；插件若仍硬拼
  `~/.dsh`，读写两面都会串到真实 home——#510 即 dsh-notifier 通知历史/投递状态
  落真实 `~/.dsh`，隔离实例的通知记录 tab 读出用户真实数据。
- **写法先例**：`packages/dsh-provider-usage/src/server/registry/path-resolve.ts`（`pluginHome()`，
  内部已改调 `shared/dsh-home.js` 的 `dshHome()` 接缝；该文件是渐进退役 facade，公开签名不变）；
  收敛方向为 `shared/dsh-home.js` 单一事实源（#517 C10 接缝），现阶段各包内聚
  helper 亦可，但不得绕过 env 读取。
- **豁免口径**：读取**非 dsh 生态**的外部凭据/配置（如 provider-usage 读 opencode
  自家目录）不跟随 `DSH_HOME`，属合法例外——豁免须在代码注释说明「为什么不跟随」。
- **测试义务**：新增/改动落盘路径时，路径契约断言必须双锁定——默认形态
  （无 `DSH_HOME`）路径逐字节不变 + 设 `DSH_HOME` 后路径随隔离 home（finally
  恢复 env，防污染同进程其他用例）；写面用 e2e 落盘断言锁定（读函数返回值不足
  以证明写面）。
- **门禁**：`ci/checks/source-rules.mjs` 的 `no-direct-home` 规则以 AST 扫描禁止
  运行时源码直连 HOME 来源 API（`os.homedir` / `os.userInfo` / `process.env.HOME` /
  `untildify`，含 import 别名、`os["homedir"]` 混淆形态与动态 import 命名空间形态；
  解析失败一律 fail-closed 判红）。该规则**没有豁免通道**：需要 home 路径就走
  `shared/dsh-home.js` 的 `dshHome()`。本地由 `pnpm check` / `pnpm check:all` 执行
  （源码改动时选中）。解析链为 esbuild 剥类型 + acorn estree 解析 + node:module
  SourceMap 行映射回 TS 原文。

### 事件订阅与 scope 语义（cordis dispatch 过滤）

cordis `EventsService.dispatch` 对已注册监听器的过滤条件为
`hook.global || !filter || filter.call(thisArg, hook.ctx)`（`hook` = 监听记录，
`thisArg` = 派发载体）：

- **`hook.global` 无条件放行**：注册第三参数 `{ global: true }`（cordis
  `EventOptions.global`，官方语义 = "Receive the event regardless of context
  filter checks"）使该监听器跳过一切 filter 检查；
- **`!filter` 放行**：裸 `ctx.emit(name, ...)` 派发（`thisArg` 无
  `[Context.filter]` 标签）对所有监听器放行；
- **untagged listener ctx 放行**：宿主 dsh-scope 的 `scopeTarget(agent, agent)`
  carrier 派发带 filter（`scopeOf(ctx) === undefined → true`）——**无 scope 标签
  的 listener ctx 直接放行**。第三方 bundle 插件经 `cordis.patch.yml` 平铺
  insert 挂载、ctx 无 `kScope` 标签时，agent 作用域事件默认可达，**无需**
  `{global:true}` 即可收到（该假设已由真实 cordis Context 契约用例固化——
  见 dsh-notifier `test/integration/real-context.test.ts`，宿主若收紧 untagged 放行语义，
  用例先红而非静默漏检）。

**第三方 bundle 插件接收 agent 作用域事件的推荐做法**：

- 默认挂载形态（untagged 平铺）下不加 `{ global: true }` 也能收到事件——它是
  **消费端防御而非必需**：对「事件必须到达」的关键监听（如通知类插件的完成/
  错误事件）建议加 `{ global: true }`，把事件到达与宿主 scope 分发语义解耦，
  即使未来以 private-scoped 形态挂载（listener ctx 带 scope 标签且与事件
  carrier 的 scope 不一致）仍全收（dsh-notifier 全部 `ctx.on` 均如此）；
- **代价**：`global` 会收到**跨 scope** 的事件——消费端必须按「payload 自校验
  - 事件内容过滤」处理（事件载荷跨宿主边界不受信，逐字段运行时校验），仅想靠
    scope 过滤防串扰的监听不应加 `global`。

<a id="2-客户端规范"></a><a id="user-content-2-客户端规范"></a>

## 2. 客户端（`src/client/index.ts`）规范 — 干净模块

**核心：源码只写干净模块，不写任何 loader 痕迹。**

```ts
import STYLE from "./style.css"; // 样式走独立 CSS（见 §3）

// ... 顶部模块体（函数、常量、DOM 渲染）...

export function apply(ctx: any): void {
  // 挂载入口
  // ctx.get("connection"/"sessions"/"workspaces"/"slots") ...
  // 卸载清理必须写在 ctx.effect(() => () => { ... }) 返回的 disposer 里
  ctx.effect(
    () => () => {
      cleanup();
    },
    "dsh-<name>: ui",
  );
}

export const inject: string[] = []; // 声明 apply 用到的 ctx 服务（如 ["slots"]）
```

**禁止在源码里**：`window.__ModuleLoader__.load`、手拼 `__DSH_PLUGIN_ID__`、`require(`、
外层 IIFE `(function(){})()`、`declare var module` / `interface Window.__ModuleLoader__`。
这些（load 注册、IIFE 闭包工厂、`Symbol.toStringTag` 装配、`exports.apply/inject`、
**load id === 包名**）全部由 `scripts/build/build-client.ts` 构建期统一生成——是唯一事实源，
内建「load id === 包名」硬校验（构建即失败）。

### 2.1 三种客户端路径（build-client 自动选择，作者不用配置）

| 路径                | 触发                                      | 说明                                                                                                                                                                                                                             |
| ------------------- | ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 纯净 wrapper        | 干净模块、无 bare import                  | esbuild iife + 生成契约外壳；`apply/inject` 直出                                                                                                                                                                                 |
| wrapper + externals | 干净模块 `import * as React from "react"` | 干净模块 cjs 内联进 `factory(require)`，React 由 loader 的 `require("react")` 注入（dsh web **无全局 React**）。**类型**由仓库根 devDep `@types/react`（`~19.3`）解析（#834 起各包不再自备 `react-shim.d.ts`，那份 ambient 声明已删），运行时仍是 loader 注入，故只声明 `peerDependencies.react` (`^19.3.1`) + `optional`；目标 DSH `0.4.0-rc.1` 按 peer 约束声明 React `^19.3.1`（宿主实际提供版本待验证） |
| 第三方内联          | `dsh.client.inlineBareImports: true`      | 干净模块的 bare import（dompurify/diff2html/marked/highlight…）由 esbuild **内联进 client.js**，产物仍自包含。用于纯浏览器第三方库、无宿主注入 JS 模块的场景                                                                     |

> ⚠️ **互斥**：默认「bare import = 宿主注入 external（React）」；`inlineBareImports: true`
> 则全部内联。按包二选一，不要混用。

### 2.2 目录约定

- 客户端入口统一 `src/client/index.ts`（`src/client.ts` 已停用）。
- **拆 CSS 或带多模块的包**：客户端专属模块（`md/code/renderer` 等）、
  `style.css`、`css.d.ts`、`locales.ts` 都归位 `src/client/`；宿主模块留 `src/` 根
  （React 类型由根 devDep `@types/react` 提供，不再需要包内 shim）。
- **宿主 & 客户端共享**的模块（如双端共用的后缀表 / 契约常量）留 `src/` 根，
  客户端经 `../grouping.js` 引用——不要为"客户端专用"而把共享模块搬走。
- **例外：包内 `src/shared/**`（#769 起）**。双端共享且要求**零 import**（或只做同目录
  `.ts` 相对 import）才能两端各自 inline 的模块（典型是契约常量表与种类表）归位
  `src/shared/`，两端都经 `src/shared/interface.ts` 这一处门面引用（目录头写明约束，
  见 `packages/dsh-notifier/src/shared/interface.ts`）。旧的门面/叶子静态门禁已随新 CI 退役，
  约束仍由 code review 与客户端构建（值引 `node:*` 构建失败、值引 bare 包静默内联）把关。

### 2.2b 两处「locale」的边界：包根 `locale/` vs 客户端 `locales.ts`

本仓有两个都叫 locale 的东西，消费者不同、**不可合并**（合并会同时丢掉两侧各自的保障机制）。
判别口诀：**这句话是给「用户看这插件叫什么」还是给「界面上这按钮叫什么」？**

| | `packages/<pkg>/locale/<lang>.json` | `packages/<pkg>/src/client/locales.ts` |
| --- | --- | --- |
| 消费者 | **dsh 宿主**（`dsh-app-boot` 读包元数据，不经本仓构建链） | 我们自己的客户端 UI |
| 内容 | `meta.{title,description}`，**一语言一文件** | UI key→文案，**一个文件装全部语言** |
| 形态 | 静态 JSON，随 npm 包发布 | TS 字面量，esbuild 编译期内联进 `lib/client.js` |
| 正确性保障 | 上游契约逐项核对（旧门禁已随新 CI 退役） | 编译期 `Record<keyof typeof zh, string>` + 手写字面量镜像单测 |
| 加一门语言的成本 | +1 个文件 | +1 个 key（两侧都要） |

**包根 `locale/` 的路径是上游写死的**，不可改名、不可挪位（`readPluginMeta` 硬编码
`<包名>/locale/en.json`）。由此产生四条**缺一即静默失效**的约束，必须在新增/改包时逐条核对：

1. `exports` 必须含**通配** `"./locale/*": "./locale/*"`（逐字恒等、不带 `types` 条件）。
   只导单个文件比全不导更糟：漏掉的语言文件在上游 `dictionariesOf` 里**硬解析抛错**，
   被吞成 `{ error }` —— 设置页那一行插件会显示「Plugin metadata for …」而非回落到英文。
2. `files` 必须含 `"locale"`，否则 locale/ 根本进不了 tarball。
3. `locale/en.json` 是唯一入口锚，缺则整套机制不运行。
4. 每个文件的键只允许 `meta.title` / `meta.description`；`icon` / `error` 上游静默忽略。
   顶层多塞界面文案键同样静默——那正是**不许合并**的技术原因。

`dsh.catalog.summary.{en,zh}` 是**只读镜像**：应与 `meta.description` 逐字相等。
本仓一个字节都不写 catalog（它是外部插件收录平台的采集面）；这条相等判据只是防两份文案副本各自漂移。
### 2.4 共享三档（端内 / 跨端 / 跨包放哪）

本仓共享分三档，按“消费者集合”判定归属，禁止按“感觉像公共代码”放。判定顺序自下而上：先问能不能留在端内，再问够不够跨端，最后才问配不配跨包。

档 A——端内共享（packages/<pkg>/src/server/shared/ 与 src/client/shared/）：归属判据为消费者同属一端（同为宿主端或同为客户端）且同属一包。端内共享只服务单包；双端同时需要的常量不得放进任一端内面。约束：端内面允许值 import 同包宿主模块；但 client/shared 内禁止值引 node:*（构建硬失败）与 bare 第三方包（静默内联进浏览器产物，最危险）；类型一律 import type。旧的目录导入基线门禁已随新 CI 退役，`interface.ts` 门面与跨模块直引约定由 code review 把关。

档 B——跨端共享（packages/<pkg>/src/shared/）：归属判据三者全满足才进：①两端真实消费同一模块；②模块零 import 或只做同目录 .ts 相对 import；③不含任一端专属依赖（node:fs/schemastery/React 运行时值引用有一即出局）。样板：notifier src/shared/ 文件（capabilities/channels/disposers/interface/kinds/quiet/reason-codes/refusal/sounds/tones/webhooks），两端经 src/shared/interface.ts 一处门面引用。反例：provider-usage src/shared/config.ts、ui-config.ts 含 schemastery/node:fs，故其客户端刻意不走门面（见其 interface.ts 注），该目录不得整体套用本档门面口径——宿主专属模块留档 A 宿主侧。约束：本目录每个文件不得出现值形态 import/export-from；跨目录相对引用即红；export * 整转出禁用（逐个命名导出实际被消费符号）。客户端构建的 browser 平台校验是硬门。

档 C——跨包共享（仓库根 shared/）：归属判据沿用 shared/README.md 准入 1-7（≥2 稳定消费者、无包级常量依赖、跨 apply 状态语义明确、无泄漏、登记行为契约、独立测试、退役一次做完）。旧的共享扇入静态门禁已随新 CI 退役，消费方与行为契约由 code review、包测试与构建检查把关。约束：消费方相对路径 import（构建期 esbuild 内联，发布物不得残留包外运行时引用）；官方类型层在 packages/*/src 下仅 import type。新增跨包模块同 PR 内“代码+声明+测试+扇入≥下限”四齐；退役同 PR 内一次做完。

三档互斥与迁移：同名语义只许存在于一档；notifier 式跨端常量不得再在端内复制第二份；新增双端共享常量进档 B 的 src/shared/（复用门面 + leaf 判据），不得塞进任一端内面；跨包候选由档 B/A 沉淀后经评审升档 C，不空降。

### 2.3 客户端其它要点

- **`inject` 语义：声明 `apply` 运行时用到的 ctx 服务；不需要则 `[]`。**这是运行时的
  服务注入声明**，与宿主的 cordis `inject`（插槽）是两码事，别混。
- **插件设置行**：目标 runtime 使用 `plugins.row.config`。canonical row id 固定为
  `dsh-<包名>`；settings namespace 与 row id 使用同一稳定身份。keyed row 的 key 为
  `<bundle package>#<canonical row id>`。注册由 `configForms.whileServed` 约束到 settings namespace，页面通过
  `slots.inject` / `slots.register` 注入；独立设置页才用
  `settings.section`。
- 生命周期：所有卸载清理写进 `ctx.effect(() => () => {})` 的 disposer。
- 样式：带插件前缀隔离 + `CSS_VERSION`/`dataset.version` 失效（热更新重建 `<style>`）；
  颜色用 `--dsw-alias-*` / `--dsw-hljs-*` 主题变量 + 浅色回退，明暗自适应。
- 挂载失败 `console.warn` 不 throw，绝不让 GUI 启动失败。
- 路由引用用构建期注入的 `__DSH_ROUTES__`（或宿主 ROUTES 字面量），防两端漂移。
- 全局 DOM 副作用（过期标记/事件吞没/层叠抢占）见 [client-dom-contract](./client-dom-contract.md)（#947）：干净模块装配只管自家挂载，跨插件可观测面由该契约束缚。

<a id="3-CSS规范"></a><a id="user-content-3-CSS规范"></a>

## 3. CSS 规范（独立文件，不写进 TS）

- 客户端样式放独立 `src/client/style.css`，源码 `import STYLE from "./style.css"`，
  经共享 helper 注入（issue #477 收敛 `shared/client/ensure-style.js`）：
  `ensureStyle({ id: "dsh-<pkg>-style", cssText: STYLE, version: CSS_VERSION })`——
  按 id 幂等、head 缺失静默 no-op 不抛、version 变化重建 `<style>`（热更新失效）、
  返回 disposer；不要在包内自写 `createElement("style")` 注入段。
- `.css` 经 `build-client` 的 **text-loader** 构建期**原样内联**成字符串打进
  `lib/client.js`——产物仍自包含单文件、无独立网络请求。
- `src/client/css.d.ts` 提供 `declare module "*.css"`（tsc 的 `verbatimModuleSyntax`
  需要类型；仅类型面无运行时）。
- 用**格式化多行**书写（区别于旧的字符串拼接）；前缀硬编码进 CSS 与 JS 常量保持一致。
- 关态残留自查见 [client-dom-contract](./client-dom-contract.md) R7 检查单：提 PR 前逐条回答“关掉后还剩什么”。

## 4. 契约、检查与 lint

当前 PR/main 必过检查以 [ci/manifest.mjs](../ci/manifest.mjs) 为唯一清单，执行入口是
`pnpm check`（工作树改动）/ `pnpm check:pr`（以 `origin/main` 为基）/ `pnpm check:all`（全仓），
CI 由 [.github/workflows/ci.yml](../.github/workflows/ci.yml) 的 plan / package / static / gate 骨架调用同一执行器。
检查分两层：

- **package job（按受影响包展开）**：`pkg-build`（构建含依赖的包）、`pkg-test`（包内测试）、
  `pkg-typecheck`、`pkg-export-surface` 与 `pkg-artifacts`。
- **static job（按改动类别选择）**：`lint`、`format`、`source-rules`、`aggregate`、`docs` 与
  `ci-self-test`（`node --test ci/test/*.test.mjs`）。

具体契约：

- **包测试与客户端契约**：`pnpm test` 逐包跑测试；客户端契约由测试与 `test/smoke-lib.ts` 的
  `assertClientContract`（复用 `scripts/lib/client-contract-lib.ts`）断言 load id === 包名、
  `apply/inject` 装配与产物形态。`exports["./client"]`、`src/client/index.ts` 等联动由
  包构建、产物检查与测试共同覆盖。旧的集中 contract 门禁已退役。
- **导出面基线**：`node ci/checks/export-surface.mjs` 从构建后的 `lib/*.d.ts` 提取每个带
  `types` 的导出子路径顶层导出符号，与 `packages/<pkg>/export-surface.json` 比对；新增/收窄
  导出面须用 `--snapshot` 更新并随 PR 提交。该基线在 `ci/policy.json` 的 `protectedPaths` 内，
  改它须维护者 `approved` 标签。
- **包产物检查**：`node ci/checks/package-artifacts.mjs` 校验 `exports` 目标在磁盘上存在，
  以及有 `build` 脚本的包具备 `lib/index.js`、`README.md`、`LICENSE`、`cordis.patch.yml`
  （有 `./locale/*` 时另要 `locale/en.json`）。
- **源码规则**：`node ci/checks/source-rules.mjs` 执行四条规则——`no-runtime-value-import`
  （host/shared 源码只允许官方/工作区包的类型导入）、`no-direct-home`（走
  `shared/dsh-home.ts` 的 `dshHome()`）、`no-host-module-state`（宿主端包无模块级
  `let/var`）、`no-src-tests`（无遗留 `*.src.test.*`）。退出码三态：0 通过 / 1 违规 /
  2 读取或解析失败。
- **聚合 patch**：`node ci/checks/aggregate.mjs` 从各 active 包 `cordis.patch.yml` 的 insert
  行生成 `packages/dsh-plugins-all/cordis.patch.yml`；`--check` 校验漂移。改独立包 patch 后
  必须重新生成。
- **lint 与复杂度**：`pnpm lint` = `node tools/lint/bin/lint.mjs`。阈值只读
  [ci/policy.json](../ci/policy.json) 的 `quality.global`：`complexity.cyclomatic`、
  `complexity.cognitive` 与 `lintWarnings` 警告预算（当前 0），工具链隔离在 `tools/lint/`
  （自带 TS AST 依赖，与仓根 tsgo 7 共存）。另含本地规则
  `dshTestFixture/no-production-call-in-static-scope`（#1243 静态夹具护栏，细节见
  「测试分层与质量测量单元」）。旧的 shape 规则（`max-lines` /
  `max-lines-per-function` / `max-depth`）、ESLint 存量抑制文件与 CRAP 门禁已退役；
  违规应修代码，不能靠调低预算或加豁免绕过（policy 改动受 `policy-monotonic` 与 `approved`
  约束）。
- **格式**：`pnpm format:check` / `pnpm format`（Prettier）；忽略面见 `.prettierignore`。
  纯格式化提交登记到根 `.git-blame-ignore-revs`。
- **文档检查**：`node ci/checks/docs.mjs` 校验根 README、各包 README、`docs/**`、
  `AGENTS.md`、`agents/**` 与 `.dsh/skills/**` 的相对链接及包描述占位符。
- **插件清单**：某插件是否参与聚合/发布校验的唯一事实源是 `scripts/data/plugins-manifest.json`
  （`active` / `standalone` / `retired`）；`ci/checks/aggregate.mjs` 与各包构建/发布共用
  `scripts/lib/plugins-manifest-lib.ts`。新增插件必须同步登记 active 或 standalone，独立包与
  聚合包禁双装。`dshPeerContracts` 登记每个 active/standalone 包必须声明的官方 peer 成员，
  版本来自 `pnpm-workspace.yaml` catalog；`pnpm catalog:sync-peers` 投影精确版本，生成器
  fail-closed，升级 catalog 后重跑并提交各包 `package.json`。
- **本地提交门禁**：`pnpm install` 经 `prepare` 安装 lefthook；`pre-commit` 只对 staged
  源文件跑 `lint-staged`（Prettier + lint），`commit-msg` 跑 commitlint。钩子不替代
  `pnpm check` / `pnpm check:pr` / `pnpm check:all`，也不跑 build / typecheck / 覆盖率 / 变异。
- **客户端改动后**：`pnpm check:pr` 全绿再提交；改构建链 / 包结构 / 发布前用 `pnpm check:all`。
  完整的四个时刻与退出码语义见 [docs/ci.md](ci.md)。

<a id="equivalence-refactor"></a><a id="user-content-equivalence-refactor"></a>

### 4.1 等价重构类改动的验证三件套（#732 / #839）

改脚本、门禁、构建链这类**只搬不改**的重构（抽函数、拆模块、删死代码），判据不是「测试还是绿的」，
而是**能不能证明行为没变**。实测教训：三层常规手段会**同时**漏掉「控制流等价性」类回归
（如状态没复位、分支顺序变了、统一尾部追加被改成逐分支追加）——字面量/对象键的多重集比对看不见
（注释文本与状态不是字面量）、真实仓库上的端到端行为指纹看不见（本仓语料里没有触发形态）、
既有归属用例也可能只覆盖一半形态。#732 清 `scripts/` 面复杂度时就踩到过一次：
`verify-dir-imports.mjs` 的 `stripComments` 引号态复位写错（拿字符串去比对状态对象，恒假），
进入字符串后状态永不复位，**字符串之后出现的注释不再被剥离**——而既有的 F5 与 F5b 两条用例
在当时**都是绿的**（把 bug 种回去实测：F5 pass、F5b pass，补的 F5c 才 fail）。

所以这类改动验收必须凑齐三件，缺一不可：

1. **探针**：把目标阈值临时压到目标口径，**只对目标面跑**、**用完立刻还原**。
   复杂度探针 = `node tools/lint/bin/lint.mjs '<面 glob>'`（如 `'scripts/**/*.{ts,mjs}'`），
   超阈项数按输出里的 error 行**自己数**——命令本身只打印 `error X，warning Y` 汇总行，
   不会打「超阈 N 项 / M 文件」。按面跑是必须的：不带 glob 会把面外存量一起报出来
   （压到 10/15 实测全仓 error 234，其中 `scripts/**` 面 0 条，其余全在 `packages/**` / `shared/` /
   `tools/`，rc=1 属预期，别误判成自己改坏了）。
   探针不是门禁——它临时改的是策略事实源 `ci/policy.json` 的 `quality.global.complexity`
   （属受保护路径，改它须评审与 `approved` 标签）。留在工作区等于把阈值悄悄降了——该改动
   会由 `ci/policy-compare.mjs` 的单调比较拦住，但仍必须用完立刻还原：
   #839 的做法：临时压到 10/15 → 跑 `scripts/**` 面 → `git checkout --` 该文件，并复核
   `git status` 里该文件已干净。
2. **机制性等价性检查器**：把基线版与改动版各自解析成 AST，抽取**字符串 / 模板 / 数字字面量、
   正则、对象字面量键、`process.exit(n)` / `process.exitCode = n`** 的多重集做差集。
   差异只允许两类：**空**，或抽函数**必然**产生的「结构回声」（返回对象与解构参数使同一键计数 +N）。
   后者逐条登记在对照表里并写明理由，**未登记差异一律报红**。
   两个必补的专项：**数字字面量是否整段消失**（防丢上界/阈值）、**新增函数是否零引用**（防抽了不用）。
   实现是 `scripts/maintenance/equiv-check.ts`（#843 M10 入库；维护者本地工具，不进 CI）。
   **判据：本件 exit 0 不构成行为等价的证明**——0 只说明差集与登记表对上了；控制流等价性回归
   （分支顺序对调、条件取反、状态少复位一次）只要没有增删上述记号，仍照样报 0。本件通过**不替代**
   第 1 件与第 3 件，三件仍须齐备。本节开头 `stripComments` 那次（F5 / F5b 双绿、种回 bug 才由
   F5c 打红）是同型误用：把「已有信号全绿」读成等价证据。
3. **归属自测 + 被改函数的差分对拍**：先跑相关包测试与 `node --test ci/test/*.test.mjs`；
   再对**被改的每个纯函数**做「旧实现（`git show origin/main:<file>` 取原文）vs 新实现、同输入」
   对拍。第 2 件覆盖不到的那一层由这一件兜住——它针对的正是**被改的那个函数**。

适用范围：三件套针对**不在覆盖率 / 变异面内**的代码（`scripts/**`、构建链、门禁脚本）——这类改动
的行为等价性没有任何自动信号兜底。重构 `packages/<pkg>/src` 时，质量流程的全量覆盖率与变异分片
会免费再给一层信号，但它只证明「判据仍被杀」，不证明判据没被改弱，所以替代不了第 3 件；包内重构的证据分级与「实验放探针 worktree」纪律见
[dsh-plugin-hub-refactor skill §8](../.dsh/skills/dsh-plugin-hub-refactor/SKILL.md#user-content-8-重构之后的验收复杂度与等价性)，
本节不复述其口径。

三件都过之后，再让 `pnpm check:pr` 全绿 + CI 绿，并按
[PR 评审 skill](../.dsh/skills/dsh-plugin-hub-pr-review/SKILL.md) 派**上下文独立**的对抗子代理复核一次
（#839 的实践：两个子代理分工不重叠——语义等价性 / 门禁与测试质量；用例规模见 `df68b9b` 提交
信息，本规程不复述它——离了脚本与粒度就不可复跑）。**声称「零行为变更」时，三件的实测输出要
连同 exit code 一起写进 PR 描述**（口径纪律见
[ARCHITECTURE-METHOD.md §10](ARCHITECTURE-METHOD.md#user-content-10-口径与证据纪律)）。

<a id="5-smoke-测试防-flake-纪律"></a><a id="user-content-5-smoke-测试防-flake-纪律"></a>

## 5. Smoke 测试防 flake 纪律

### 5.1 基本要求

- **无网络与零真实凭据**：smoke 测试全部无网络、无真实凭据，本地可直接离线运行。
- **断言全覆盖**：新功能/修复必须带 smoke 断言（含 loopback 快路径、官方认证
  401/403/undefined、405、长流 Peer 生命周期和 client 契约）。
- **CI 稳定性门槛**：新增 / 修改测试文件后，本地在该包目录内连续跑 **≥10 次**确认无 flake
  再提交，如 `cd packages/<pkg> && for i in $(seq 1 10); do node ../../scripts/test/run-vitest.mjs --min <N>; done`
  （`--min` 取值见该包 `package.json` 的 test script）。

### 5.2 防 flake 核心原则

背景：notifier 的 history 路由测试曾因「多个 `apply()` 实例共享同一 `history.jsonl` +
`appendHistory` 为 fire-and-forget 异步写盘 + 固定 `setTimeout(50)` 后断言『最后一条
为 test』」而 CI 偶发失败（issue #17）。根因是**测试多实例共享全局默认持久化路径、且
依赖异步写盘时序**，与产品逻辑无关。以下纪律用于前置拦截此类 flake。

核心原则：**smoke 测试不得依赖「全局默认持久化路径 + 异步写盘的时序」**。

1. **显式隔离文件路径**：每个测试块必须显式传入 `historyFile` / `persistFile` /
   `storePath` 等，指向 `join(work, "<包>-<块名>.jsonl")` 之类的**唯一临时文件**；
   **禁止多个 `apply()` 实例共享同一文件路径**，尤其禁止依赖 `homedir()` / `DSH_HOME`
   下的默认文件（默认路径是全局单文件，多实例各起一条写链会互相 read-modify-write 竞态）。
2. **测试前置设置 `DSH_HOME` 等环境到临时目录**：所有测试开头
   `process.env.DSH_HOME = mkdtempSync(join(tmpdir(), "<pkg>-"))`，结尾还原（delete 或
   复位原值）。这同时杜绝两件事：① 向真实 `~/.dsh` 写测试数据（污染 + 跨运行状态泄漏）；
   ② 多个测试块 / 运行间共享同一默认文件。**mcp-manager 已如此实践，作为强制基准。**
3. **异步落盘用轮询替代固定 sleep**：断言持久化状态前必须 `poll-until` 满足条件再断言，
   严禁 `setTimeout(resolve, 50 / 300)` 这类「等够毫秒」的时序假设。参考 notifier 的
   `waitForHistory(route, predicate)` 辅助（轮询 GET 直到谓词成立，超时兜底返回当前态）。
   **轮询不得设「轮次预算」**：`for (let i = 0; i < 2000 && !hit; i += 1) await new Promise((r) => setImmediate(r))`
   这类**有界轮次上限**是伪装成轮询的墙钟预算——#771 实测 2000 次 `setImmediate` 只值
   7.3ms 墙钟（3.67µs/轮）：无负载时 21 轮 / 2ms 命中，注入 10ms 的 fs 往返延迟即耗尽 2000 轮，
   断言以 `expected false to be true` 假红，并让 Stryker dry run 整段 `ConfigError`
   （#771 当时口径：该用例被 12/32 个变异段共用）。等待异步条件必须等**语义终点**：由被测代码在观测点
   兑现的可注入同步点（deferred / barrier），或被测面提供的可等待句柄（`await flushNow()`）。
   确需防挂死时，兜底只能挂在**失败路径**（如与「被测动作自身完成」竞速：窗口没开而动作
   已结束即判红），且不得把兜底当成功判据，也不得用更大轮数 / 更长墙钟「再赌一次」。
4. **e2e 不得以墙钟观察异步行为，必须驱动或注入**：等待异步动作生效（热更新、定时轮询、
   防抖落盘）时，禁止用「轮询墙钟直到断言成立」代替确定性驱动——那只是把 flake 从
   「窗口太小」换成「窗口随负载漂移」。#722 实证：provider-usage e2e 用 6s 窗口等 2s 热更新
   轮询，单跑必绿、与包内其它文件并行必红，红的条目随负载漂移，窗口放大到 20s 亦然。
   正解是语义下沉 unit 层、用公开驱动面确定性驱动（如 `HotReloadableAdapter.pollOnce()`），
   e2e 只断言路由可见效果；需要越过内部接线拿实例时用原型打桩再驱动。
   **不注入更短间隔**：间隔本身仍是墙钟，只是更快撞上同一问题。
5. **测试文件禁止顶层悬挂 promise**：`node --test` 以「模块求值结束」判定文件测试通过，
   悬挂的 `main().catch(...)` 会让体内断言在文件测试判定之后才跑，被整段吞掉（#690 S2 实测：
   注入必然失败的断言仍得 exit 0）。统一写法是顶层 `await main();`。
   **#690 S2c 切默认 per-file 隔离后复查：本约定仍然必要，故保留**——实测把
   `dsh-lan-proxy/test/e2e/smoke.test.ts` 的顶层 `await main();` 改回悬挂形态，per-file 与
   `--test-isolation=none` 两种模式下都是 `pass 1 / fail 0` + exit 0（假绿）。原因是 per-file
   隔离只封堵「顶层 unsettled await」（模块求值永不完成 → node 判 `not ok`），封不住
   fire-and-forget 的异步体（模块求值立即完成 → node 判通过）。唯一例外是经
   `execFileSync` + 退出码/输出标记双重校验的 worker 脚本
   （`test/*.worker.mjs`，不参与 `test/**/*.test.ts` glob）。
   **#722 起测试载体换为 vitest 的 describe/it，文件级判定不再由「模块求值结束」决定，
   本条前提随之消失**；保留为迁移期的实测记录。
6. **fire-and-forget 写入禁止跨块断言顺序**：若写是 `void flush()` / 防抖定时器
   （如 opencode-usage 的 `schedulePersist`、notifier 的 `appendHistory`），绝不能依赖
   「最后一条是 X」「条数 === N」等顺序敏感断言；必须**隔离文件 + 轮询**。理想情况：
   被测插件暴露 `await flushPersist()` 之类的可等待落盘钩子，测试直接 `await` 比轮询更稳。

反例（notifier #17，已修）：多个 `apply(...)` 都传 `historyFile: join(work, "history.jsonl")`
（共享文件）；`await setTimeout(resolve, 50)` 后 `assert.equal(records.at(-1).kind, "test")`。
正例：路由块改用专属 `history-route.jsonl`；落盘用 `waitForHistory` 轮询。

正例（mcp-manager）：设 `DSH_HOME` 到临时目录、每块显式 `storePath: join(dir, "dsh-mcp.json")`、
写盘为 `await writeFile`（已等待）。

<a id="zero-pollution"></a><a id="user-content-zero-pollution"></a>

### 5.3 测试产物零污染纪律（#218）

- **临时落盘隔离**：测试运行时落盘**必须**落在 `mkdtempSync` 隔离目录（`DSH_HOME` 已隔离），
  **禁止**产生任何含 `undefined` 段的路径（如 `packages/*/undefined/**`）；
- **提交前自查**：`git status` 出现 `packages/*/undefined/`、`*.jsonl` 等运行时产物
  一律视为污染，不得提交；自动收集脚本（基线等）只收白名单路径。

<a id="port-handle-discipline"></a><a id="user-content-port-handle-discipline"></a>

### 5.4 端口与残留句柄纪律（#690 S2c）

- **端口一律动态分配**：测试需要监听端口时用 `server.listen(0, ...)`，再从
  `server.address().port` 读实际端口，**禁止写死端口号**——也包括「固定基数 + 随机区间」
  这类写法，窄区间在并发下仍会碰撞。为什么：写死端口只在「严格串行 + 无残留进程」这一
  脆弱前提下成立；实测同一端口被 8 个文件并发持有时 7 个 `EADDRINUSE`，Stryker 并发下
  亦有 19998 互踩的历史记录（#147 / #217）。
  「端口被占 → 启动失败」的**负向用例仍然保留**：先 `listen(0)` 占位拿到端口，再让被测
  对象去绑同一端口——语义不变，只是不再写死端口号。
- **残留句柄在 `finally` 里回收**：测试自己起的 server / socket / 定时器 / watcher 必须在
  用例结束时关闭。per-file 隔离（每个测试文件独立环境）下，未回收的句柄会让**整个包**挂到
  runner 超时才判红，而不是只红那一个文件。

## 6. 多端兼容（三操作系统 + 三访问形态 + 明暗双主题）

dsh web 部署在 Linux 服务器，经局域网被多种设备 / 系统访问。插件（尤其客户端 UI 与
涉及文件 / 命令的宿主逻辑）必须同时满足以下三端兼容要求：

1. **三操作系统（mac / linux / windows）**：插件在三种 OS 下都能正确工作。
   - 路径 / 分隔符一律用 `node:path`（`join` / `sep`），禁止字符串拼接 `/` 或 `\`；
     行尾、大小写敏感路径按 OS 处理。
   - 不写死 OS 专属命令 / 二进制；若必须（如 notifier 的 Windows `toast.ps1`），按 OS
     分支并提供 mac / linux 等价实现或优雅降级，不抛错阻断。
   - 脚本 / 构建不得依赖 POSIX 专属行为（CI 目前仅 ubuntu-latest 单平台，跨 OS
     兼容由本地验证保障；后续可为 CI 增加三 OS matrix）。

2. **三访问形态（PC / pad / phone）**：界面响应式、触控友好、窄屏可用。
   - 布局用响应式（flex / grid + 媒体查询），不写死宽度；触控目标足够大、间距合理。
   - 窄屏（phone / pad 竖屏）下信息不溢出、可滚动、关键操作可达；pad / phone 经局域网
     访问是主要场景之一。

3. **明暗双主题（light / dark）**：**禁止硬编码单一配色**。
   - 颜色统一走 `--dsw-alias-*` / `--dsw-hljs-*` 等实时主题变量 + 浅色回退
     （见 §2.3 / §3），明暗自适应；不要在 CSS / TS 里写死 `#fff` / `rgb(...)` 固定色。
   - 挂载失败只 `console.warn`，绝不让 GUI 启动失败。

验证：客户端交互改动须真机 / 浏览器在**双主题 + 窄屏（pad / phone）**下实测 DOM
（浏览器 DevTools 或浏览器自动化 MCP 均可）；宿主端逻辑须在三 OS 下可运行。
构造的样例 fixture 放仓库外工作区，不纳入发布物。

## 7. 浮窗移动端适配约定（#128，dsh-mcp-manager / dsh-provider-usage）

带浮窗胶囊的插件共用以下跨包约定；判定与 clamp 逻辑以纯函数形式放在各包
`src/shared/placement-math.ts`（零依赖单一事实源：宿主端 re-export 供 smoke 断言、
客户端直接内联），两包保持同构。两包的默认层级基准与公开函数名已分叉
（`clampZIndexBase` 同名同形，默认值各钉自家样式事实），故**不**上提仓库根 `shared/`——
取舍见 `.agents/notes/rejected/architecture/2026-09-21-placement-math-shared-extraction.md`。

1. **断点档位**：判定基准 = conversationHost 的 rect 宽度（JS 判定 + data 属性
   `data-dm-bp` / `data-dou-bp` 切换样式），**不用窗口 @media**——防桌面窄窗 /
   iPad Slide Over 误触发。阈值：narrow ≤480 < tablet ≤834 < wide。
2. **z-index 基准**：单字段 `zIndexBase`（clamp 1–9000），**胶囊与点击后弹出的
   主面板 computed z-index 均取该配置值**（#128 重开维护者要求，不再派生 +30）；
   面板内子浮层（设置卡片等次级层）允许实现侧派生（不占用 zIndexBase 预算）；
   默认 mcp-manager=10、provider-usage=40 与各自 CSS 默认一致。模态管理类
   overlay 不占用该预算。
3. **终坐标视口 clamp（safe-area 语义）**：对算好的 fixed 坐标统一过
   `clampPointToViewport`；宿主 viewport meta 无 `viewport-fit=cover`，
   `env(safe-area-inset-*)` 恒 0 → safeInset 缺省 0 自然退化为普通 clamp。
   禁止改宿主 viewport meta。
4. **软键盘 / 旋转**：`visualViewport` resize 监听跟随键盘弹出收起；
   `orientationchange` 后 rAF 一帧重算（切换瞬间 rect 未更新）。
5. **触控目标分层**：伪元素外扩热区保 WCAG 2.2 AA ≥24px 底线；narrow 档主操作
   min-height 36px + 外扩命中区 ≈44px。悬停态一律包 `@media(hover:hover)`。
6. **滚动性能**：scroll/resize/vv-resize/orientationchange 统一 rAF 合并调度；
   MutationObserver 回调去抖到帧。面板高度用 dvh 级联回退（先 vh 声明再 dvh 覆写）。
7. **offsetY=48 跨包避让契约（源自 issue #116，不可回退）**：mcp-manager 浮窗
   默认 top-right、距顶 8px、高约 26px；provider-usage 胶囊默认 offsetY=48 在其
   正下方让位。任一侧默认锚点 / 垂直偏移的变更都属跨包行为契约变更，两包 README
   与默认值必须联动评估调整。

---

> **隔离环境浏览器验证**：客户端 UI 改动（`packages/*/src/client/**` 等）的隔离环境
> 搭建、浏览器 MCP 核验方法、证据归档与流程契约，统一走
> [`@wingsky-1/dsh-verify-isolated`](../packages/dsh-verify-isolated/README.md) 插件包
> 注册的 `dsh-verify-isolated` skill（临时 `DSH_HOME` + 独立 `verify_<随机>` profile
> 双重隔离，一键脚本自动构建/挂载/启动/清理；安装：
> `dsh plugin --profile web add @wingsky-1/dsh-verify-isolated`）。
