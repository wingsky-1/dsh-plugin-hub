Fixes #<!-- 关联 issue 号；无 issue 留空 -->

## 说明

<!-- 动机/背景，一句话概括 -->

## 改动

<!-- 落点（包名/文件）与关键变化 -->

## 验证

<!-- 门禁结果与实测方式：pnpm check:pr（开 PR 前）或 pnpm check:all（收尾全仓）；说明见 docs/ci.md -->

### 客户端改动截图证据（勾选式）

- [ ] **不涉及客户端改动**（未改动 `src/client/**`、`src/client/style.css`、客户端产物 `lib/client.js`）
- [ ] **涉及客户端改动**，已在隔离环境实测并归档截图
  - 包内路径：`packages/dsh-<name>/docs/archive/<issue号>-<行为>.png`
  - 覆盖场景：双主题 / 窄屏 / 关键交互
  - 仅插件 UI 截图，不含整窗 / 本机环境 / 凭据
  - issue 评论与 PR 双向引用