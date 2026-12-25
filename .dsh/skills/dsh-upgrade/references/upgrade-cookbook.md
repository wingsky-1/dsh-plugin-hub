# dsh-upgrade 命令谱（references）

本文件是 [SKILL.md](../SKILL.md) 各阶段的**可直接复制的命令配方**。所有路径均为本机真实路径；`workdir` 替换为实际目录。

---

## A. 基线与目标发现（S0）

```bash
# 当前 dsh 版本 + 已装依赖
dsh --version
cat ~/.local/node/lib/node_modules/@deepseek-ai/dsh/package.json | node -e "const p=require('/dev/stdin');console.log('version',p.version);console.log('deps',Object.keys(p.dependencies).filter(k=>k.startsWith('@deepseek-ai')||k==='cordis'||k==='schemastery'||k.includes('react')).length)"

# 目标 rc 发现（latest 可能滞后，升级要显式 pin）
npm view @deepseek-ai/dsh versions --json
npm view @deepseek-ai/dsh dist-tags --json

# 目标 rc 的依赖清单（过滤 dsh/cordis/schemastery/react）
npm view @deepseek-ai/dsh@<target> dependencies --json | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const d=JSON.parse(s);for(const[k,v]of Object.entries(d)){if(/^@deepseek-ai\/dsh-|cordis|schemastery|react/.test(k))console.log(k+'@'+v)}})"

# profile 插件清单（区分 link / 版本化 / github-pin）
cat ~/.dsh/profiles/web/package.json | node -e "const p=require('/dev/stdin');console.log('deps',JSON.stringify(p.dependencies,null,2));console.log('bundles',JSON.stringify(p.dsh.profile.bundles,null,2))"
```

---

## B. 编译 lib 比对（S1/S3 的权威兼容性信号）

> 原理：版本号全量升 rc ≠ 破坏性；**比对已装 lib/ 与目标 rc 的 lib/** 才是证据。

```bash
SRC="$(npm root -g)/@deepseek-ai/dsh/node_modules/@deepseek-ai"
mkdir -p /tmp/dsh-rc-check && cd /tmp/dsh-rc-check

# 对插件消费的每个 dsh 包，逐一比对
for pkg in dsh-settings dsh-tools dsh-client-runtime dsh-client-connection dsh-client-ui-slots; do
  npm pack "@deepseek-ai/$pkg@<target>" --silent >/dev/null 2>&1
  rm -rf rcX/$pkg && mkdir -p rcX/$pkg
  tar -xzf deepseek-ai-$pkg-<target>.tgz -C rcX/$pkg 2>/dev/null
  echo "===== $pkg : installed(rc.old) vs <target> ====="
  if [ -d "$SRC/$pkg/lib" ]; then
    diff -rq "$SRC/$pkg/lib" rcX/$pkg/package/lib 2>/dev/null && echo "(lib 完全一致)"
  else echo "(本地无 $pkg)"; fi
done

# 只看导出面（判断是否删除/破坏签名）
grep -oE "export (const|function|class|async function) [A-Za-z0-9_]+|export \{[^}]*\}" "$SRC/<pkg>/lib/index.js"
grep -oE "export (const|function|class|async function) [A-Za-z0-9_]+|export \{[^}]*\}" rcX/<pkg>/package/lib/index.js
```

判定：完全一致 / 仅追加导出 / 仅注释 → 安全；导出面删除或签名破坏 → 破坏性。

---

## B2. 宿主服务面 diff（S1/S3）

> 方法级补充：B 段的 lib diff 能看到导出面删除，但同名文件内方法被删可能被包装变化掩盖；B2 直接比较旧/新官方包树的 `Context` 服务、事件与方法集合。

```bash
# 旧树：当前全局 dsh 安装
OLD="$(npm root -g)/@deepseek-ai/dsh/node_modules"

# 新树：临时安装目标 rc（不改全局）
TMP="$(mktemp -d)"
npm install --prefix "$TMP/new" --no-save --ignore-scripts "@deepseek-ai/dsh@<target>"
NEW="$TMP/new/node_modules"

# 判红模式：有服务/方法/事件删除即 exit 1
node scripts/derive/host-service-diff.ts --from "$OLD" --to "$NEW" --check

# 结构化证据（写入升级计划）
node scripts/derive/host-service-diff.ts --from "$OLD" --to "$NEW" --json \
  > "/tmp/host-service-diff-<target>.json"
```

判定：

- `exit 0`：无删除；
- `exit 1`：有服务/方法/事件删除，逐条打印。`settings` 有任何方法删除即 P0；`credentials/attachments/loader/sessionProjections` 会以 untyped 列出，必须用真实宿主探针或宿主日志补证；
- `exit 2`：旧/新树或声明入口不可解析，属工具故障，禁止继续升级，不得写成“无变化”。

限制：只比成员名集合，不比签名/参数/返回类型；无官方 catalog 类型包的服务不在类型面内。

---

## C. git tag 比对（S1，有 deepseek-harness clone 时）

```bash
cd <deepseek-harness clone>
git fetch --tags origin                                  # 取目标 rc tag
git diff --stat <old-tag> <new-tag>                      # 看规模，区分前端/验证工具 vs 运行时
git diff --stat <old-tag> <new-tag> -- packages/<dir>    # 只看插件消费的包目录
git log --oneline <old-tag>..<new-tag> | grep -iE "breaking|migrat"  # 破坏性说明（常无）
```

---

## D. link 插件消费面映射（S3）

```bash
cd <dsh-plugin-hub clone>
# 每个插件的 client.inject 注入项
for p in dsh-mcp-manager dsh-notifier dsh-provider-usage dsh-verify-isolated; do
  echo "--- $p ---"
  node -e "const p=require('./packages/$p/package.json');console.log(JSON.stringify(p.dsh&&p.dsh.client&&p.dsh.client.inject||[]))"
done
# 全部 src/shared/client 中对 dsh/cordis/schemastery 的 import
grep -rhoE "from ['\"](@deepseek-ai/[a-z0-9-]+|cordis|schemastery|cosmokit)['\"]|import\(['\"](@deepseek-ai/[a-z0-9-]+)['\"]" packages/*/src packages/*/shared packages/*/client 2>/dev/null | sort | uniq -c | sort -rn
```

---

## E. github-pin 插件调查（S2）

```bash
# 从 profile 里定位 github: / 已转 npm 的条目
grep -n '"github:\|"@[^"]*"' ~/.dsh/profiles/web/package.json

# 仍以 github: 形式安装的插件，按 owner/repo#tag 排查：
# 仓库本体 + 是否 fork（parent）
gh repo view <owner>/<repo> --json nameWithOwner,description,isFork,parent,licenseInfo
# 全部 tag / release（看是否有更新）
gh api repos/<owner>/<repo>/tags
gh api repos/<owner>/<repo>/releases
# 目标 tag 的 peerDependencies（校验是否兼容目标 rc）
gh api repos/<owner>/<repo>/contents/package.json?ref=<tag> | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);const p=JSON.parse(Buffer.from(j.content,'base64').toString());console.log('peerDeps',JSON.stringify(p.peerDependencies||{}))})"
```

> 注意：github-pin 插件的 peer 常形如 `@deepseek-ai/dsh-client-*@^<base>`；semver caret+prerelease 的包含关系要按目标 rc 实测（同 base 的 rc 通常包含，但不要假定）。
> 解析仓库本体 / peerDependencies 的方法论与 github-pin 时代一致，仅示例插件的安装形态已从 `github:` 迁移为 npm 版本化。

---

## F. 升级/回滚命令（S4，均交用户执行）

```bash
# Phase 0 备份
cp ~/.dsh/profiles/web/package.json          ~/.dsh/profiles/web/package.json.bak-rcN
cp ~/.dsh/settings.yaml                     ~/.dsh/settings.yaml.bak-rcN
cp ~/.dsh/profiles/web/pnpm-lock.yaml        ~/.dsh/profiles/web/pnpm-lock.yaml.bak-rcN

# Phase 1 升 dsh CLI（显式 pin；latest 仍是旧 rc）
npm i -g @deepseek-ai/dsh@<target>
dsh --version

# Phase 2 改 pin（dsh plugin 转发 pnpm，会改 package.json + 重装；不手编）
dsh plugin --profile web add @dsh-external/dsh-mobile-nav@github:mexiaosqwq/dsh-web-mobile#v1.5.0
dsh plugin --profile web install
dsh plugin --profile web list

# Phase 3 重启 dsh web —— 用户本人执行，Agent 不得 kill/重启

# Phase 4 冒烟
dsh plugin --profile web list
# 浏览器：DevTools Console 无 client-runtime/connection 加载错误；各插件加载；
# 窄屏（iPad/iOS）实测移动端插件（mobile-nav）。

# Phase 5 升版本化插件（dsh 稳定后）
dsh plugin --profile web add <pkg>@<latest>
dsh plugin --profile web install

# 回滚
npm i -g @deepseek-ai/dsh@<prev>
cp ~/.dsh/profiles/web/package.json.bak-rcN   ~/.dsh/profiles/web/package.json
dsh plugin --profile web install
# 然后用户重启 dsh web
```

---

## G. 冒烟检查清单（Phase 4）

- [ ] `dsh --version` 显示目标 rc
- [ ] `dsh plugin --profile web list` 各插件版本/pin 符合预期
- [ ] 浏览器 Console 无 `client-runtime` / `client-connection` 加载错误
- [ ] 各 link 插件均加载（MCP 浮窗、notifier、provider-usage、verify-isolated）
- [ ] 原生 LAN 直连按逐插件隔离矩阵记录：Host/Origin/token/API/WS、路由显式
      `auth: "anonymous"`、官方 `requestRejection`（0.2）/ `admit`（0.3）的
      401/403/503/undefined 与伪 Peer fail-closed、非回环长流 `admit` 的 PeerScope
      生命周期与 405 反例分别给结果；未验证项写 `NOT-RUN`，不得据 TLS 成功推断插件 API 可用
- [ ] 版本化插件仍正常：skill-explorer（@linxin666/dsh-client-ui-skill-explorer）、archify-dsh、dsh-web-mobile（mobile-nav）
- [ ] **窄屏实测（最关键）**：iPad / iOS 访问，验证 mobile-nav 抽屉/侧栏适配
- [ ] 明暗双主题下插件 UI 正常（不硬编码配色）
- [ ] 宿主服务面 diff 已跑：exit 0；exit 1 的删除项逐条处置（适配或回退）
- [ ] provider-usage 真实宿主探针 pass（ok:true 或 error != no-api-key）；skip 时必须写“未验证（无凭据）”
