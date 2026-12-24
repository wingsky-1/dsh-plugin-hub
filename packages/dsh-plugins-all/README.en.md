# @wingsky-1/dsh-plugins-all
[![npm](https://img.shields.io/npm/v/@wingsky-1/dsh-plugins-all)](https://www.npmjs.com/package/@wingsky-1/dsh-plugins-all)
[![GitHub Releases](https://img.shields.io/github/v/release/wingsky-1/dsh-plugin-hub)](https://github.com/wingsky-1/dsh-plugin-hub/releases)

The all-in-one **aggregate package** of DSH plugins: installing this package installs every
functional plugin in one shot.

## Installation

Prerequisite: DeepSeek Harness installed and `dsh web` running normally (for running dsh
without a global install, see "Without a global dsh install" below).

### Install plugins (add)

```sh
dsh plugin --profile web add @wingsky-1/dsh-plugins-all
```

### Uninstall plugins (remove)

```sh
dsh plugin --profile web remove @wingsky-1/dsh-plugins-all
```

### Update plugins (update)

```sh
dsh plugin --profile web update @wingsky-1/dsh-plugins-all
```

> After install / uninstall / update, **restart `dsh web` once** (bundle layers are only
> composed at startup) for changes to take effect.

### Pin a version (@version)

Omitting `@version` installs the default latest (recommended). Only when the registry has
not synced the latest yet, or the latest has issues in your environment, append `@version`
to the package name:

```sh
dsh plugin --profile web add @wingsky-1/dsh-plugins-all@<version>
```

### Without a global dsh install

If there is no global `dsh` command on the machine, use `npx` to run it on the fly
(under the hood it calls `pnpm`, so `pnpm` and `Node.js` must still be installed locally):

```sh
npx @deepseek-ai/dsh plugin --profile web add @wingsky-1/dsh-plugins-all
npx @deepseek-ai/dsh plugin --profile web remove @wingsky-1/dsh-plugins-all
npx @deepseek-ai/dsh plugin --profile web update @wingsky-1/dsh-plugins-all
```

## Included plugins

| Package | Function |
|---|---|
| `@wingsky-1/dsh-notifier` | Task-event notification center (6 event kinds; browser + system toast dual channels + Bark/Webhook push channels) |
| `@wingsky-1/dsh-provider-usage` | Multi-provider usage capsule (v2 adapter framework: DeepSeek official and OpenCode Go built in, plug in any data source with your own mjs) |
| `@wingsky-1/dsh-mcp-manager` | MCP server manager (stdio/HTTP; per-working-directory project/global config tiers, all servers collapsed into 4 atomic tools via the middleware) |
| `@wingsky-1/dsh-verify-isolated` | Isolated-verification skill for plugin development (four-way isolation: DSH_HOME / profile / port / browser instance + bundled browser driver) |

> `@wingsky-1/dsh-gzip` is retired: HTTP response compression was first merged into
> dsh-lan-proxy and is now covered by the official `compression: gzip` config surface,
> so it no longer ships with the bundle. Users who installed dsh-gzip separately should
> run `dsh plugin --profile web remove @wingsky-1/dsh-gzip` to uninstall after upgrading.
>
> `@wingsky-1/dsh-lan-proxy` is retired (#1159) and no longer ships with the bundle. DSH
> `0.3.0-rc.5` provides a concrete LAN bind, TLS, Host/Origin and token/session identity
> admission, but the old proxy rewriting, Brotli, WS bridge/keep-alive and local CA
> management have no equivalence promise. Plugin routes declare `auth: "anonymous"` explicitly to
> keep their own fence (the 0.3 connection service still applies Host/Origin source checks):
> short requests use official `requestRejection`/`admit` identity admission
> (401/403/503/fail-closed), and long streams use an admitted Peer lifecycle; do not treat every
> plugin as LAN-ready before isolated verification. See the
> [migration guide](../../docs/migrations/dsh-lan-proxy.md). Users who installed it should run
> `dsh plugin --profile web remove @wingsky-1/dsh-lan-proxy` to uninstall.
>
> `@wingsky-1/dsh-idle-archive` (idle session reminder & archiving) and
> `@wingsky-1/dsh-subagent-model-inherit` (subagent model inheritance) have both been
> **retired** and no longer ship with the bundle: the former because the community already
> has more mature session lifecycle management/archiving implementations, the latter
> because the official dsh-subagent 0.1.2-alpha.2 natively implements
> `resolveChildAgentOptions`. Users who installed them should run
> `dsh plugin --profile web remove <package>` to uninstall.
>
> `@wingsky-1/dsh-codegraph` (codegraph MCP + worktree development discipline) and
> `@wingsky-1/dsh-mem0` (mem0 long-term memory system) have both been **retired** and no
> longer ship with the bundle: the former because its wrapper tools are tightly coupled to
> the codegraph CLI version so the maintenance cost exceeds the benefit, the latter
> because environment-isolation and related defects were never resolved (#644 / #612).
> Users who installed them should run
> `dsh plugin --profile web remove <package>` to uninstall.
>
> `@wingsky-1/dsh-web-file-preview` (rewrites "open with the default application" into the
> built-in right-Sidebar preview) has been **retired** and no longer ships with the bundle:
> official dsh 0.1.6 already routes delivered-file mention clicks to the built-in Sidebar
> preview, leaving only the card menu's explicit "open in default app" entry, which the
> plugin rewrote against the user's explicit intent (#840). Users who installed it should
> run `dsh plugin --profile web remove @wingsky-1/dsh-web-file-preview` to uninstall; after
> removal that menu entry returns to the official "launch default app" behaviour, while the
> card body button and mention clicks keep opening the built-in Sidebar preview.
>
> dsh-memory (project long-term memory) is not included in this aggregate package.

## Install individually

When you only want one plugin, install it alone (see each plugin's README):

```sh
dsh plugin --profile web add @wingsky-1/dsh-notifier
```

## Security notes

- `mcp-manager` spawns MCP server subprocesses (stdio) and executes their commands;
  only configure trusted servers.
- `notifier` pops system notifications on Windows via PowerShell WinRT.

The bundle no longer contains a LAN forwarder. Native DSH short-request identity checks and
long-stream peer lifecycles still require per-plugin verification; TLS alone does not grant a
plugin API access.
