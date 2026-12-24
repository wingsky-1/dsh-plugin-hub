# @wingsky-1/dsh-plugins-all
[![npm](https://img.shields.io/npm/v/@wingsky-1/dsh-plugins-all)](https://www.npmjs.com/package/@wingsky-1/dsh-plugins-all)
[![GitHub Releases](https://img.shields.io/github/v/release/wingsky-1/dsh-plugin-hub)](https://github.com/wingsky-1/dsh-plugin-hub/releases)

DSH 插件全家桶**聚合包**：安装本包 = 一键装齐全部功能插件。

## 安装

前提：已安装 DeepSeek Harness 且 `dsh web` 可正常启动（未全局安装 dsh 见下方「未全局安装 dsh」）。

### 安装插件（add）

```sh
dsh plugin --profile web add @wingsky-1/dsh-plugins-all
```

### 卸载插件（remove）

```sh
dsh plugin --profile web remove @wingsky-1/dsh-plugins-all
```

### 更新插件（update）

```sh
dsh plugin --profile web update @wingsky-1/dsh-plugins-all
```

> 安装 / 卸载 / 更新后都需**重启一次** `dsh web`（bundle 层只在启动时组合）生效。

### 指定版本号（@version）

省略 `@版本号` 即安装默认 latest（推荐）。仅当 registry 尚未同步到最新、或最新版在你的环境有问题时，在包名后追加 `@版本号`：

```sh
dsh plugin --profile web add @wingsky-1/dsh-plugins-all@<版本号>
```

### 未全局安装 dsh

若本机没有全局 `dsh` 命令，用 `npx` 临时拉起（底层调用 `pnpm`，仍需本机装好 `pnpm` 与 `Node.js`）：

```sh
npx @deepseek-ai/dsh plugin --profile web add @wingsky-1/dsh-plugins-all
npx @deepseek-ai/dsh plugin --profile web remove @wingsky-1/dsh-plugins-all
npx @deepseek-ai/dsh plugin --profile web update @wingsky-1/dsh-plugins-all
```

## 包含的插件

| 包 | 功能 |
|---|---|
| `@wingsky-1/dsh-notifier` | 任务事件通知中心（6 类事件；浏览器 + 系统 toast 双通道 + Bark/Webhook 推送频道） |
| `@wingsky-1/dsh-provider-usage` | 多 provider 用量统计胶囊（v2 适配器框架：内置 DeepSeek 官方与 OpenCode Go，自写 mjs 接入任意数据源） |
| `@wingsky-1/dsh-mcp-manager` | MCP 服务器管理器（stdio/HTTP；项目级/全局两级配置，全部服务器经中间层收敛为 4 个原子工具） |
| `@wingsky-1/dsh-verify-isolated` | 插件开发隔离验证 skill（DSH_HOME / profile / 端口 / 浏览器实例四重隔离 + 自带浏览器驱动） |

<details>
<summary><b>历史退役说明</b>——dsh-gzip / dsh-lan-proxy / dsh-idle-archive / dsh-subagent-model-inherit / dsh-codegraph / dsh-mem0 / dsh-web-file-preview（已退役）</summary>

`@wingsky-1/dsh-gzip` 已退役：HTTP 响应压缩先合并进 dsh-lan-proxy、后由官方
`compression: gzip` 配置面覆盖，不再随全家桶分发。此前单独安装过 dsh-gzip 的用户
升级后请执行 `dsh plugin --profile web remove @wingsky-1/dsh-gzip` 卸载。

`@wingsky-1/dsh-lan-proxy` 已退役（#1159），不再随全家桶分发：DSH `0.3.0-rc.5`
原生入口提供具体 LAN 地址 bind、TLS、Host/Origin 与 token/session 身份准入，但旧包的
代理层改写、Brotli、WS 桥接/保活和本地 CA 管理没有等价承诺。插件路由显式 `auth: "anonymous"`
保留自有围栏（0.3 connection 仍做 Host/Origin 源检查）：短请求经官方 `requestRejection`/`admit`
身份准入（401/403/503/fail-closed），新增长流经 admitted Peer 生命周期；逐插件隔离验证完成前
不应视为全部可用。迁移说明见[文档](../../docs/migrations/dsh-lan-proxy.md)。此前安装过的用户请执行
`dsh plugin --profile web remove @wingsky-1/dsh-lan-proxy` 卸载。

`@wingsky-1/dsh-idle-archive`（会话闲置提醒归档）与
`@wingsky-1/dsh-subagent-model-inherit`（子 Agent 模型继承）均已**退役**，不再随
全家桶分发：前者因社区已有更成熟的会话生命周期管理/归档实现，后者因官方
dsh-subagent 0.1.2-alpha.2 已原生实现 `resolveChildAgentOptions`。此前安装过的用户
请执行 `dsh plugin --profile web remove <包名>` 卸载。

`@wingsky-1/dsh-codegraph`（codegraph MCP + worktree 开发纪律）与
`@wingsky-1/dsh-mem0`（mem0 长期记忆系统）均已**退役**，不再随全家桶分发：前者
封装工具与 codegraph CLI 版本强耦合、维护成本高于收益，后者环境隔离等缺陷未收敛
（#644 / #612）。此前安装过的用户请执行
`dsh plugin --profile web remove <包名>` 卸载。

`@wingsky-1/dsh-web-file-preview`（把对话内「用默认应用打开」改写为官方右侧栏预览）
已**退役**，不再随全家桶分发：官方 dsh 0.1.6 起交付物提及点击已改走官方侧栏预览，
仅剩卡片菜单「用默认应用打开」这一显式外开入口，改写它与用户显式意图相反（#840）。
此前安装过的用户请执行
`dsh plugin --profile web remove @wingsky-1/dsh-web-file-preview` 卸载；卸载后点击该
菜单项恢复官方的「拉起默认应用」行为，卡片主体按钮与正文提及仍由官方打开右侧栏预览。

</details>

> dsh-memory（项目长期记忆）未包含在本聚合包内。

## 单独安装

只想用某个插件时单独安装（见各插件 README）：

```sh
dsh plugin --profile web add @wingsky-1/dsh-notifier
```

## 安全提示

- `mcp-manager` 会启动 MCP 服务器子进程（stdio）并执行其命令，仅配置可信服务器。
- `notifier` 在 Windows 通过 PowerShell WinRT 弹系统通知。

聚合包不再包含 LAN 转发器。DSH 原生 LAN/TLS 的短请求身份校验与长流 Peer 生命周期
仍在逐插件验证；TLS 成功本身不等于插件 API 已获准访问。
