# AGENTS.md — dsh-notifier 包规则

> 本文件是 `@wingsky-1/dsh-notifier` 的**包级规范**（叠加层）。改动本包
> `src/`、`test/`、`cordis.patch.yml`、`package.json` 前必读。上层规则见仓库根
> `AGENTS.md`（硬性）与 `docs/DEVELOPMENT.md`（权威详细版）。

## 定位

审批 / 提问 / 完成 / 出错事件通知：宿主事件经裁决管线投递到浏览器通知、系统 toast、
Bark / webhook 出站实例三类出口。配置自持于 `<DSH_HOME>/@wingsky-1/dsh-notifier/`，
设置卡片与宿主端读同一份设置形状（见 `src/server/config/impl/model/type.ts`）。

## 目录结构

- `src/index.ts` — 组合根：本地 `FrameBus`（裁决管线 → 浏览器出口的帧旁路）与各域装配。
- `src/server/config/` — 配置域：`impl/model/`（形状与 `DEFAULT_CONFIG` 默认表）、
  `impl/input/`（归一化、`RETIRED_KEYS` 退役键 400 话术）、`impl/redact/`（凭据掩码）。
- `src/server/upgrade/` — 升级链：0.2.3 顶层渠道键搬进 `channels` 内置条目后删除。
- `src/server/channels/` — 渠道出口（system / browser / bark / webhook）与投递管线。
- `src/server/api/` — loopback 快路径与官方身份准入路由（含 `/events` SSE 与
  `/config` 掩码视图）。
- `src/shared/` — 两端共享叶子（`sounds.ts` 音色白名单、`webhooks.ts` 认证与预设）。
- `src/client/notify/` — 客户端通知面：`audio.ts`（节流 `PLAY_THROTTLE_MS`、手势解锁）、
  `session.ts`（EventSource 订阅、`since` 补拉与 seq 去重）。
- `docs/sound-playback-design.md` — 系统提示音语义与回退链的决策沉淀。

## 改动前必守（本包特有）

1. **改 `src/` 必须 build 才生效**：dsh 经 profile 直读 `lib/` 产物，不自动编译。
2. **官方身份与 Peer 生命周期**：路由以显式 `auth: "anonymous"` 挂到 WebServer（DSH 0.4
   默认 `required` 会在 handler 前拒绝；connection 对 anonymous 路由仍做 Host/Origin
   源检查）。`inject` 声明 `webServer` / `settings` / `connection:authentication`（Cordis 4.3
   规范服务键）。插件 handler 内自有围栏：loopback 走快路径；非回环短请求每次现读官方
   connection admission（`connection.admit`，含 503 认证服务不可用），401/403/503 与坏形状
   fail-closed 先于方法判定 405，connection 缺失/卸载/异常一律 403。`/events` 的非回环长流还须经
   `connection.admit` 保留 admitted PeerScope，Peer 释放后停止广播、移出连接表并关闭响应。smoke
   必须覆盖这些反例与生命周期。
3. **凭据红线**：凭据只走请求头与已知 secret 字段（`CHANNEL_SECRET_FIELDS` 单一事实源），
   不拼 URL；`GET /config` 与 PUT 成功响应一律掩码；新实例提交掩码 400；错误 `detail`
   按原文截断、不做凭据替换（见包 README「安全模型」）。
4. **D-Bus 残余信任面**：Linux 通知正文交给 `org.freedesktop.Notifications` 当前 owner
   （同 UID 可抢占）；能力探测只发 `NameHasOwner` 与 `ListActivatableNames` 两个只读查询，
   不触发服务激活。改动探测或通知投递前重读包 README「安全模型」对应条目。
5. **webhook `{{sessionId}}` 外发边界**：会话 ID 是可选通知上下文，只有模板显式写入
   `{{sessionId}}` 才进入该 webhook 出站 body；默认预设不含，JSON-aware 两步法转义且不二次
   展开；SDK `send` 的 `sessionId` 须为字符串且 ≤256 字符。改动模板或会话字段收集时同步
   README「安全模型」与测试。
6. **安全语义变更同步包 README 的「安全模型」节与测试**（仓库硬性要求）。
7. **版本适配**：只适配单一 rc `engines.dsh: 0.4.0-rc.1`（与 catalog 锁步），不为 0.2/0.3
   保留兼容分支；非回环认证走 route `auth: "anonymous"` + `connection.admit`（含 503）。
   宿主服务键使用 Cordis 4.3 规范 `:` 形式（`connection:authentication`），`wingsky.notifier`
   保持逻辑名。

## 文档指针

- 用户面：包 `README.md`（中文）/ `README.en.md`（英文），节标题 1:1 对齐。
- 发声决策：`docs/sound-playback-design.md`；架构总览：`docs/architecture/dsh-notifier.md`。
- 评审样本 `docs/dsh-notifier-uiux-v022-sample.html` 为 v0.2.2 归档 mock，不代表现行设置卡。

## 验证（提交前全跑）

> 完成定义以根 `AGENTS.md` 门禁矩阵为**单一事实源**；下列命令只作提交前自查。

```sh
pnpm --filter @wingsky-1/dsh-notifier build
pnpm --filter @wingsky-1/dsh-notifier test
```

## 提交

Conventional Commits（如 `docs(dsh-notifier): ...`），中文 subject，禁 emoji；
不 commit（由主代理整合提交）。
