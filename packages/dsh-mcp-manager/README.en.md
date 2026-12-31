# @wingsky-1/dsh-mcp-manager
[![npm](https://img.shields.io/npm/v/@wingsky-1/dsh-mcp-manager)](https://www.npmjs.com/package/@wingsky-1/dsh-mcp-manager)
[![GitHub Releases](https://img.shields.io/github/v/release/wingsky-1/dsh-plugin-hub)](https://github.com/wingsky-1/dsh-plugin-hub/releases)

A **MCP server management plugin** for DSH (DeepSeek Harness): a floating window in the
top-right of the session UI + a tiered panel + quick onboarding (manual form + paste
`mcpServers` JSON import, **no servers preconfigured**). Connection and protocol come from
the official `@deepseek-ai/dsh-mcp-client` (mounted by name through the host cordis loader,
resolved to the copy inside the DSH installation); this plugin keeps only the configuration
surface and the model-visible surface. The official client is not redistributed with this
package, and nothing extra needs to be installed.

The model surface carries exactly four atomic tools (`ws_mcp_list` / `ws_mcp_detail` /
`ws_mcp_search` / `ws_mcp_call`): project-level, global and runtime-injected
wrapped-definition servers **all go through the middleware** (two-level discovery:
`ws_mcp_list` for a full inventory → `ws_mcp_detail` to pull the complete schema on
demand), falling back to the virtual global root `@global` when cwd has no project. The
host still registers tools as `mcp__<id>__<tool>` (`id` is an opaque short string
allocated per (workspace, server) for one plugin assembly and cannot be derived from the
server name), but those names are **removed from the model's tool list** — never call them
directly.
The server lists across both config tiers hot-reload without a restart
(add/remove/toggle/edit).
(The `middleware` / `middlewarePolicy` config keys were removed in #767 batch 2: writing
them has no effect, and this plugin never rewrites your config file.)

**How the project root is resolved (#1137)**: project-level MCP follows the calling
agent's **effective active workingDirectory at the start of the call** — each tool call
takes one directory snapshot when it begins and pins that root for the rest of the call;
only a *new* call after switching directories uses the new root, while an in-flight call
still completes at the old root (or is cancelled under the existing cancellation protocol).
The session's creation directory `header.cwd` is only the initial project identity and is
**no longer** used as an active-directory guess. Without a valid active directory,
project-level operations fail closed ("cannot determine workspace") — no fallback to
`header.cwd` / `process.cwd` / the UI's most recent session / another connected workspace;
explicit `@global` stays reachable (when a global source server exists) and an unknown
project name is **never** silently swapped for a same-named global server.

> **A historical session will not open after upgrading DSH to 0.1.5+**
> (`unclassified message source`)? See
> [Troubleshooting: a historical session will not open after upgrading (#723)](#723-repair),
> one command recovers it.

## Quick install

```sh
dsh plugin --profile web add @wingsky-1/dsh-mcp-manager
```

> After install / uninstall / update, **restart `dsh web` once** (bundle layers are only composed at startup) for changes to take effect.

## Core advantages

- **Context cost under control**: all MCP goes through the middleware — the model surface
  carries only `ws_mcp_list` / `ws_mcp_detail` / `ws_mcp_search` / `ws_mcp_call`, so no
  matter how many servers or tools you connect the system prompt never balloons
  (two-level discovery: `ws_mcp_list` for a full inventory → `ws_mcp_detail` to pull the
  complete schema on demand)
- **Per-working-directory maintenance**: project-level config `<project root>/.dsh/@wingsky-1/dsh-mcp-manager/mcp.json`
  travels with the repo and can be committed to git for team sharing; global config
  `<DSH_HOME>/@wingsky-1/dsh-mcp-manager/mcp.json` stays always connected; switching sessions auto-loads the
  MCP set of the current directory
- **Workspace isolation**: the middleware routes by the calling session's **active-directory
  snapshot** to the matching connection pool (one snapshot per call, pinned for that call),
  with server-full-name consistency checks against cross-workspace crosstalk; same-named
  servers in different directories never clash
- **Secure by default**: configs store only `${ENV}` references, never key material
  (0600 permissions + atomic writes); stdio subprocess environments are sanitized so
  host credential-shaped variables never leak through; directory summaries and error
  paths go through a redactor
- **Low-maintenance operations**: tiered status display (running / connecting / failed…);
  bounded exponential-backoff auto-reconnect on disconnects; a per-server timeout override
  (`toolCallTimeoutMs`), while a middleware call settles at the largest in-use server timeout
  plus a 25s internal tail (15s + 25s = 40s by default)

## Installation

Prerequisite: DeepSeek Harness installed and `dsh web` running normally (for running dsh
without a global install, see "Without a global dsh install" below).

### Install plugins (add)

```sh
dsh plugin --profile web add @wingsky-1/dsh-mcp-manager
```

### Uninstall plugins (remove)

```sh
dsh plugin --profile web remove @wingsky-1/dsh-mcp-manager
```

### Update plugins (update)

```sh
dsh plugin --profile web update @wingsky-1/dsh-mcp-manager
```

> After install / uninstall / update, **restart `dsh web` once** (bundle layers are only
> composed at startup) for changes to take effect.

### Pin a version (@version)

Omitting `@version` installs the default latest (recommended). Only when the registry has not synced the latest yet, or the latest has issues in your environment, append `@version` to the package name:

```sh
dsh plugin --profile web add @wingsky-1/dsh-mcp-manager@<version>
```

### Without a global dsh install

If there is no global `dsh` command on the machine, use `npx` to run it on the fly (`dsh plugin`
calls `pnpm` under the hood, so `pnpm` and `Node.js` must still be installed locally):

```sh
npx @deepseek-ai/dsh plugin --profile web add @wingsky-1/dsh-mcp-manager
npx @deepseek-ai/dsh plugin --profile web remove @wingsky-1/dsh-mcp-manager
npx @deepseek-ai/dsh plugin --profile web update @wingsky-1/dsh-mcp-manager
```

## Capabilities

| Capability | Description |
| --- | --- |
| Top-right floating window | Status dot + count summary (`MCP 2/3`); click to expand the dropdown panel; auto-refreshes on session switch |
| Project-level MCP | Servers are split into "project-level / global" tiers: project-level stored in `<project root>/.dsh/@wingsky-1/dsh-mcp-manager/mcp.json` (travels with the project, can be committed to git); global stored in `<DSH_HOME>/@wingsky-1/dsh-mcp-manager/mcp.json` for persistent connection |
| Tiered display | Running / Connecting / Reconnecting / Disconnected / Disabled / Failed; each server shows transport, endpoint, and tool count |
| Server management | CRUD (project-level/global optional), connect / disconnect / reconnect; versioned JSON config, atomic write |
| Connection requests | UI connect, reconnect, and stop requests are accepted asynchronously: the UI shows connecting while a connection is in progress and failed with an error if it fails. Refreshing the page or switching sessions reads the state from host memory again. A direct host `connect` call still waits for the connection to complete. Stop is a logical stop and does not guarantee that the underlying connection or process has been fully released; these runtime states do not survive a host process restart. HTTP `202 Accepted` means the request was accepted, not that the operation completed; compatible callers should accept any 2xx success response and check the state for the result. |
| Two transports | stdio (local subprocess, env supports `${ENV}` references) and streamable-http (remote, header supports `${ENV}` references, auto-echoes `Mcp-Session-Id`) |
| JSON import | Paste `mcpServers` JSON text to import (JSON format only; does not scan any application config files) |
| Model tools | Every server (project-level / global / runtime-injected) goes through the same four atomic middleware tools: `ws_mcp_list` / `ws_mcp_detail` / `ws_mcp_search` / `ws_mcp_call`, so workspaces never clash; the host registration name `mcp__<id>__<tool>` (`id` allocated at random per (workspace, server), stable within one assembly, opaque; names still obey the 64-char / `[A-Za-z0-9_-]` / hashed-suffix-on-conflict rules) is internal only — it is removed from the model's tool list and must never be called directly |
| Workspace isolation | The middleware routes by the calling session's **active-directory snapshot at the start of the call** to the matching workspace connection pool (in-flight calls keep the old root; new calls take the new root); server full-name consistency checks (`@<root>/<server>`) prevent cross-workspace crosstalk |
| Reconnection | Exponential backoff (starts at 500ms, caps at 30s, gives up after 10 attempts and deregisters the tools) |
| Result size | This package performs **no result truncation**; tool results are returned as-is. The catalog boxing limits (4KB per tool / 256KB total) bound the **catalog**, not execution results — enforce a limit on the MCP server side or via the host compaction policy |
| Timeout fallback | Direct-connect tool call timeout defaults to 60s → 15s (overridable per server via `toolCallTimeoutMs`); a middleware `ws_mcp_call` settles at the largest in-use server timeout plus a 25s internal tail, **not a fixed value** |
| Push self-healing | Triple safeguard on the SSE channel: server sends a data ping heartbeat every 30s; client reconnects (closing the stale EventSource first) after 60s of frame silence (watchdog); when the page becomes visible again the client rebuilds SSE and POSTs resume for a non-forced availability recovery (carrying the current session cwd, the server pins the root for that call; old body-less requests fall back to the existing binding) — half-open connections silently severed by mobile OS backgrounding heal on their own instead of piling up as zombies. Auto recovery reuses the official management mechanism's existing state projection and in-flight dedup and never force-rebuilds healthy/connecting/reconnecting connections; it does **not** claim to detect real health (a healthy connection with tool registrations is indistinguishable from a half-open one in real time) — half-open connections still recover through explicit user reconnect |

## Configuration (floating window position)

Configuration page: **Plugin Manager → dsh-mcp-manager → Configure**. The floating button
(MCP pill) position and offsets (`position` / `offset`) are saved there through the plugin's
own `Config`; no config-file editing is needed.

> Persistent settings presentation from non-loopback origins still follows the official DSH
> page and settings security policy. Whether the Configure control appears does not change
> the API's official identity check. Do not bypass that policy for an untrusted origin; the
> old `dsh-lan-proxy` remote-compatibility path is retired.

| Key | Allowed values | Default |
| --- | --- | --- |
| `position` | `top-right` (top-right, default) / `top-left` (top-left) / `bottom-right` (bottom-right) / `bottom-left` (bottom-left) | `top-right` |
| `offset.x` | Non-negative integer (horizontal offset, px) | `8` |
| `offset.y` | Non-negative integer (vertical offset, px) | `8` |
| `offset.blankY` | Non-negative integer (blank-session vertical offset, px) | `40` |
| `zIndexBase` | Integer, clamped to 1-9000 (floating window z-index base; **the pill and the main panel opened on click both use this same config value**; the modal manager panel is unaffected) | `10` |

#### Settings namespace

The DSH importer consumes the same-id `dsh-mcp-manager` section directly; this plugin does not run a second namespace migration. `settings.yaml.imported` is an audit copy of the consumed document and must not be copied wholesale.

When `position = bottom-right` or `bottom-left`, the dropdown panel expands **above the
pill** (bottom anchor, popping upward), does not overflow the viewport, and content stays
fully visible and clickable; at top anchors it expands downward (historical behavior,
unchanged default).

**Mobile / tablet adaptation** (issue #128): the breakpoint is decided from the
conversation container's viewport width rather than a window media query — on narrow
screens (<=480px, portrait phones / very narrow splits) the panel goes near full-width,
server cards reflow, and action buttons get touch targets of about 44px; the tablet tier
(<=834px) transitions; desktop is unchanged. Final floating coordinates are clamped to
the viewport in JS (safe-area semantics: the host has no `viewport-fit=cover`, so
`env(safe-area-inset-*)` is always 0 and this degrades naturally to a plain clamp);
the on-screen keyboard is followed via `visualViewport` resize, and orientation changes
recompute on the next frame.

**Cross-package avoidance contract (from issue #116, must not be reverted)**: this
plugin's pill defaults to `top-right` at 8px from the top and ~26px tall;
dsh-provider-usage's usage capsule relies on that default position with `offsetY: 48`
to sit right below it (no overlap by default). Changing this plugin's default anchor /
vertical offsets breaks that avoidance — treat it as a cross-package behavioral contract
and adjust provider-usage defaults in lockstep before reverting.

Saving in the settings page takes effect immediately, **without restarting dsh web** and
without manually refreshing the page: the host pushes a frame over the existing SSE events
channel, and the client automatically re-fetches `/api/dsh-mcp/config` and updates the
floating position in place.

## Configuration (middleware)

All MCP goes through the middleware (single pool, **no mode switch**): no server exposes a
model-visible `mcp__` direct-call tool; the model surface carries four atomic tools
(two-level discovery, the standard MCP ecosystem shape) —
`ws_mcp_list` (full inventory of the current workspace's servers and each server's
complete tool list, not truncated by `ws_mcp_search`'s `limit`; supports `server`
full-name/bare-name filtering; `perServerLimit` caps tools per server at 50 by default
/ 500 max, setting `toolsTruncated` when exceeded; empty results carry an explicit
`message`, and when a `server` filter matches nothing the message attributes the miss to
the filter and lists the visible project-level servers) / `ws_mcp_detail` (exact single-tool lookup by `@<root>/<server>` + bare tool
name, returning the complete `inputSchema`; three-way errors: discovery failed with
reason / server not connected or not found / tool does not exist) / `ws_mcp_search` (keyword search, search first then call; returns a `truncated` flag
when results hit the `limit`) / `ws_mcp_call` (invoke by `@<root>/<server>`, verify
argument schema with `ws_mcp_detail`), routed by the calling session's current cwd to
the matching workspace connection pool, so different workspaces inject different MCPs
without name clashes, and falling back to the virtual global root `@global` when cwd has no
project — list/search/detail always merge queries across the "project root unit +
`@global` unit", and call allows the `@global` root (global config is shared across
workspaces, so the semantics hold). The host registration name looks like
`mcp__<id>__<tool>` with an opaque `id` (read it from the tool list); it is internal only
(the model's tool list never shows it), and a wrapped definition entry
(`toolDefinitions`) is reached only through `ws_mcp_call` at `@<root>/<server>`.
Note: global server add/remove/edit refreshes the `@global` unit only after a restart or a
session touch (existing behavior).

**Active-directory snapshot and root resolution (#1137)**:

- **Snapshot point**: the four entries `ws_mcp_list` / `ws_mcp_detail` / `ws_mcp_search` /
  `ws_mcp_call` and the `mcp__` direct-call guard each take one root snapshot on the first
  line of the call; a directory change inside the same call does not re-route it, and only a
  **new** call after switching directories takes the new root.
- **Discovery rules**: from the active directory, walk up to the nearest `.git` (directory
  or a worktree's `.git` **file**) / `.dsh` / `.mcp.json` marker; the nearest hit wins, and
  a markerless active directory is its own root. The search keeps the existing 16-level cap,
  and the DSH global home's `.dsh` never counts as a project marker (both the active `DSH_HOME` and the default `~/.dsh` are excluded, so an isolated run or custom `DSH_HOME` never treats the real `~/.dsh` as a project marker and reads global config into project-level MCP).
- **Path normalization**: the same project reached through a symlink is normalized to its
  real path, so the connection pool never splits on path spelling.
- **Fail closed**: when the active directory is missing / blank / relative / inaccessible /
  deleted / throwing on read / of unknown ownership, all four tools raise a project-level
  "cannot determine workspace" error (no project config read, no connection, no remote
  execution) and **never** fall back to `header.cwd`, `process.cwd`, the UI's most recent
  session or another connected workspace.
- **`@global` rule**: without a valid active directory, the virtual root `@global` is used
  only when an **enabled** global-source server really exists (global config or runtime
  injection); with no global source the denial stands. Explicit `@@global/<name>` and
  `@global/<name>` are equivalently reachable, and an unknown project name is **never**
  silently swapped for a same-named global server.
- **Concurrency and connection ownership**: connections, directory caches, disable states,
  schemas and runtime injection are all isolated by `root + server` identity; two sessions
  sharing the same root and server do not force a second physical connection; one session
  switching away or unloading never closes a call another session still holds on that root;
  a late result from the old root never overwrites the new root's state or writes into the
  new root's directory cache.

### Top-level config keys (Config schema)

Top-level keys of `Config` (`packages/dsh-mcp-manager/src/server/config/config-schema.ts`) with defaults and semantics:

| Key | Default | Semantics |
| --- | --- | --- |
| `enabled` | `true` | Whether the plugin is enabled (plugin-level master switch). |
| `announceToAgent` | `true` | Whether to announce the plugin to the Agent (capability list carried by `<available_mcp_servers>`). |
| `storePath` | empty (defaults to `<DSH_HOME>/@wingsky-1/dsh-mcp-manager/mcp.json`) | Global server config path; empty uses the default path. |
| `announceCatalog` | `true` | Whether to inject the MCP capability catalog (`<available_mcp_servers>`). |
| `catalogMaxEntries` | `6` | Cap on catalog injection entries. |
| `debug.callStats` | `false` | Whether to enable call-stats debugging and persistence (off by default, config-file only; see "Call stats and debug mode" below). |
| `debug.statsFile` | empty (defaults to `<DSH_HOME>/@wingsky-1/dsh-mcp-manager/stats.json`) | Stats persistence path; empty uses the default path. |
| `ui` | see "Configuration (floating window position)" (`position` defaults to `top-right`; `offset.x` / `offset.y` default to `8`, `blankY` to `40`; `zIndexBase` defaults to `10`, clamped to 1-9000) | Floating window position and z-index; see "Configuration (floating window position)". |

**Removed config keys** (#767 batch 2): `middleware` (`off` / `project` / `all`) and
`middlewarePolicy` (`allowTools` / `denyTools`). The settings-page mode dropdown is gone;
writing either key **neither errors nor takes effect** (the keys are passed through with no
consumer), and this plugin never rewrites your config file. Per-tool disable is the only
admission gate.

**Retired implementations**: S1-5c retired the self-built connection stack (four files including `runtime/supervisor.ts` and `runtime/reconnect.ts`, removed as a whole; connections now go through the official engine); W11b2a removed `src/types` and `src/integration` (no migration).

### Per-tool disable (floating window)

- Expand "Tools (N)" on a server card to see a **checkbox list**. Toggling a tool sends
  `PATCH /api/dsh-mcp/tool-disable`. The change takes effect once saved under `disabledTools`
  in `user-state.json` and survives restarts. If saving fails, the checkbox reverts.
- Semantics: **both project-level and global servers' tools can be disabled** (after the
  single-pool change both go through the middleware; global records are keyed by `@global`
  and shared across workspaces); everything is enabled by default;
- Per-tool disable is **independent of the server-level `enabled` switch** (re-enabling a
  server does not clear its tool-level state);
- It **applies to all mcp-manager-managed MCP tools** (`mcp__`-prefixed direct calls and
  middleware `ws_mcp_*` calls consistently; runtime wrapped tools are covered too);
  plugins' own declared discipline bare-name tools are not affected;
- Overlong tool names (>64 chars, hashed suffix) are irreversible → treated as unknown
  server, neither disabled nor mistakenly denied;
- **Both** the "project-level" and "global" groups in the floating window render tool
  switches (after the single-pool change both groups go through the middleware, so a global
  switch takes effect just the same);
- Both the floating window and the management panel group servers by
  "project-level / global" (each group further ordered by connection status).

## Routes (loopback fast path + official identity admission)

| Route | Description |
| --- | --- |
| `/api/dsh-mcp/health` | Health check (note: differs from the directory name) |
| `/api/dsh-mcp/tool-disable` | Per-tool disable toggle (PATCH; loopback or successful official identity admission) |
| `/api/dsh-mcp/*` | Server management / connection control / tool listing / SSE events, etc. |

> Starting in DSH 0.3 (and still true in DSH 0.4), WebServer routes default to `auth: "required"`. Every `/api/dsh-mcp/*`
> route here explicitly declares `auth: "anonymous"` and keeps this package's own fence
> (`routeFenceRejection` / `guardLoopbackMethod`) plus the official connection Host/Origin source
> checks; admission is not delegated to the WebServer trailing peer argument.

## Runtime registration (registerServer.toolDefinitions)

Other plugins can register MCP servers at runtime via `ctx.wsMcpManager.registerServer`
(in-memory only, not persisted; idempotent for same names). The registration input
supports an optional `toolDefinitions` field (caller-provided wrapped tool definitions,
`ToolDefinition[]`; tool names are **bare names**):

The service name is `wsMcpManager` only; this plugin **does not provide** an `mcpManager`
alias. If the official client or another plugin already owns `ctx.mcpManager`, both sides
keep their own service names with no conflict and no error. When coexisting, do not configure
the same server both in the official client and in this plugin's `mcp.json` — that produces
two sets of same-named `mcp__` registrations, and this plugin only hides instances it mounted
itself; official `mcp__*` names stay model-visible.

- **With `toolDefinitions`**: all tools of that server are registered **from the wrapped
  definitions** — `execute` comes from the caller (which may preprocess first and then
  forward to the underlying command internally), skipping the
  remote schema projection and the generic `callTool`; the underlying real implementation
  is never exposed;
- **Without**: current behavior is preserved (remote schema + generic `callTool`), zero
  impact on other servers;
- **Direct calls are denied by this package's own pre-execute guard, not by convention (#1014)**: `mcp__<id>__<tool>` is
  an internal registration name; the pre-execute guard **denies by default** every `mcp__`
  direct call that is not this package's own forwarding — it no longer relies on the model
  obeying a prompt, nor on declaration-surface masking (which necessarily leaks during connection
  flips). The single allow-path is the host-issued **in-flight** token: inside
  `ws_mcp_call`, the plugin loads the public `ToolExecutionPipeline` through the host loader
  and runs the exact registered dependency with `agent` / `toolStep` / `rootCallId` /
  `signal` and the outer `parent` (`{ token, host }`). The source proves outer admission
  with the caller's `exec.definition` plus `ToolStep.declares` and resolves the inner target
  from this package's ledger/fixture lookup by live definition identity (never relying on
  `ctx.tools.getAll`, which only lists `run_code` under a PTC root). The token is
  deregistered on settlement; replaying the same token, or a removed/replaced dependency
  definition, is denied. The denial text points at `ws_mcp_call` and says not to retry the
  same call.
- **No model-visible `mcp__` direct-call tool: calls only go through `ws_mcp_call` with bare
  names** (`@<root>/<server>` + bare name; a wrapped `execute` is caller JS, so there is
  no remote implementation to call directly). The call name is still derived via
  `publicToolName` (64-char / hash-suffix rules unchanged), but only as the name the
  middleware forwards when calling;
- **Per-tool disable / visibility / capability catalog still apply to wrapped tools**
  (judged by server + tool name, same as `mcp__`-prefixed tools);
- Consumed only by the runtime registration surface (runtimeRegistry) — never persisted
  to the store, never passed through mcpServers imports.

```ts
await ctx.wsMcpManager.registerServer({
  name: "my-mcp",
  transport: "stdio",
  command: "my-mcp-server",
  args: ["serve", "--mcp"],
  toolDefinitions: [
    {
      name: "my_tool",                    // bare name
      description: "Caller-provided wrapped tool",
      parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
      output: { schema: { ... }, render(args, value) { ... } },
      execute: async (args) => { await prepare(); return forwarded; }, // internal forwarding, never exposed
    },
  ],
});
```

## Data and Security

### Editing and moving one server

Quick Add records the original project and server name when editing begins. After switching sessions, refresh and reopen the editor. Renaming or moving creates the destination before deleting the source. Switching sessions, editing a draft or cancelling the editor does not cancel a submitted save. If deletion fails, Quick Add keeps the draft and refreshes the list if the session is unchanged. Check both locations and remove duplicates manually after verifying the new configuration. For servers with credentials, create a new entry manually, supply the credentials and verify it before removing the original.

For project writes to `/api/dsh-mcp/servers`, send `scope: "project"` and the project directory `cwd` in the POST body. PATCH and DELETE take `scope`, `name` and `cwd` in the query. Missing or invalid project directories return 400. The stdio form sends the child process directory as `serverCwd`, using `null` to clear it. The server trims surrounding whitespace from `serverCwd` and rejects blank strings with HTTP 400. Omitting both directory fields from a PATCH body keeps the existing value. HTTP servers never store a child process directory.

A project POST can include both `cwd` and `serverCwd` in the body. The query parameter `cwd` can also locate the project. If both locations are given, they must resolve to the same directory. The resolved project root must exclude the user home and avoid collisions with global configuration. Even if `.dsh` does not yet exist, the check resolves directory links and Windows short names in its existing ancestors. On global POST and all PATCH requests, `cwd` and `serverCwd` in the body both denote the child process directory. Sending both returns 400.

Legacy stdio POST bodies with only `cwd` use it for the child process and, for project writes, to locate the project. Global writes leave the session unchanged. A POST query with only `cwd` can locate the project without setting a child directory. Legacy PATCH bodies use `cwd` only for the child process. Refresh after upgrading the host. Old pages that omit the project directory on deletion will receive an error.

A PATCH that enables a server saves its configuration before updating the user’s disable settings. If the second write fails, the request returns 400. The saved configuration remains in place and the request starts no new connection. Check both settings and resolve the storage error before retrying the connection.

### Storing configuration and disable settings

- Server and tool disable settings share `user-state.json`. A missing file means an empty initial state.
  A read error, malformed JSON, invalid structure or unsupported version stops initialization.
  The file may omit `version` or set it to `1`. The plugin remains unavailable and does not recover
  automatically because `fiber.restart()` does not rerun `apply`. First fix disk or permission issues.
  If the file is damaged, back up `<DSH_HOME>/@wingsky-1/dsh-mcp-manager/user-state.json` before
  repairing or moving it aside. Then **reload the plugin or restart `dsh web`**. Check both server
  and tool settings and disable items again as needed.
- If reading, validating or writing the disable settings fails during a save, the plugin keeps the original
  file and in-memory settings, logs a sanitized warning and returns an error. Connect requests return 202
  only after saving succeeds. The connection itself proceeds in the background.
  On Windows, the shared `file-io` module makes up to nine attempts, including the first, when a short-lived
  lock blocks a read or replacement of files such as `user-state.json`. `McpStore` uses separate retry
  and conflict checks for `mcp.json` as described below.

- Server config: `<DSH_HOME>/@wingsky-1/dsh-mcp-manager/mcp.json` (stores only `${ENV}` references, **never the
  secrets themselves**); on-disk 0600 permissions + same-directory temporary-file atomic replacement.
  On Windows, `EPERM` / `EBUSY` replacement errors receive bounded asynchronous retries; an external
  change detected during the wait aborts the save and preserves the external contents.
- Every `/api/dsh-mcp/*` route explicitly declares `auth: "anonymous"` (DSH 0.3+ WebServer
  defaults to `required`) and keeps the loopback fast path. A non-loopback short request must
  pass official `connection.admit` (0.4) Host/Origin, cross-site, and cookie/API peer checks:
  401 stays `unauthorized`, 403 `forbidden: loopback-only`, 503 `authentication unavailable`;
  errors, unknown results, or a pseudo Peer missing `ctx.effect` fail closed. Only an admitted
  request reaches the 405 method check. A non-loopback SSE stream also retains the admitted
  PeerScope from `connection.admit`; peer release stops broadcasts, removes it and closes the
  response
- **Tool registration and visibility ledger**: 0.3 removed
  `ToolsService.schemas()/executable()/definitions()` (still absent in 0.4), and under a PTC root
  `ctx.tools.get/getAll` only returns `run_code`. This package therefore records registrations
  through an isolated `tools` facade: `mcp__<id>__*` registered by official `McpClientHost`
  instances and the middleware tools share one live ledger read by catalog projection,
  six-state projection and model-visibility hiding (no host enumeration)
- **Tool loading mode**: DSH 0.3+ `toolLoading` accepts only `eager` here (the default, passed
  explicitly to the official config). `on-demand`, which produces `mcp__<id>__load_tools`, is
  rejected during config normalization instead of silently degraded; prefix matching and
  hiding/erasure still handle `mcp__<id>__*` including `load_tools`
- **Connection status source (0.3 and 0.4)**: subscribe through the connection-status handle returned
  by `McpClientHost.mount()` (`current` / `onChange`). `waiting-authorization` (`reason` is
  `missing`/`expired`/`binding`/`rejected`/`scope` plus `lastError`), `waiting-credentials` and
  `failed` map to the local failed state; `connected` reads `toolCount`/`connectedAt`;
  `reconnecting` reads `attempt`/`maxAttempts`/`nextRetryAtMs`/`lastError`; `closed` maps to
  stopped; error text is redacted before it enters status fields
- **PTC `tools:sdk` erasure backstop**: assembly-side declaration erasure covers 0.3 and 0.4
  `renderToolsSdk` `ToolArgsMap` / `ToolOutputMap` members, bare keys and `renderKey`
  double-quoted/escaped keys, multi-line object/union types, and attached JSDoc; legacy
  `unknown;` / block shapes remain compatible
- **stdio subprocess environment sanitization (official dsh-mcp-client semantics)**: sanitization
  applies to the **inherited parent environment** only — credential-shaped names (`KEY` /
  `PASSWORD` / `SECRET` / `TOKEN`) and every `DSH_*` variable are stripped from the parent
  environment so host secrets never leak into the MCP subprocess implicitly; **an `env` entry you
  declare explicitly is passed to the child verbatim** (explicit layers merge after the scrub), so
  `env` is not a redaction boundary — do not put credentials there if you want them isolated
- **stdio subprocess inherits host privileges**: MCP server commands run under the host
  process's permissions; only configure trusted servers. Trust boundary: in-process plugin
  injection (`ctx.wsMcpManager.registerServer`) shares this plugin's privileges and is not a
  privilege escalation; **the project-level `mcp.json` that ships inside a repository is the
  side you should scrutinize**
- **Stats carry metadata only**: debug stats (`debug.callStats`) record call counts / durations /
  outcomes plus the progressive-disclosure funnel; **search terms are persisted only as SHA-256
  hash buckets** (`h:<12 hex>`, empty queries as `<empty>`), and plaintext keys written by older
  versions are dropped on read (the drop happens **at read time**; the next flush stops writing them
  back — until then an inactive stats file still holds them). Hashing is **pseudonymization, not
  anonymization**: search terms have low entropy and remain dictionary-attackable. The funnel's
  other two dimensions are still plaintext: the `ws_mcp_list` server filter and the
  `ws_mcp_detail` server/tool — those are server and tool names, already part of the config and
  catalog surfaces, not free text
- **MCP tools execute on the real server — confirm before acting**; tool results are returned
  as-is and may contain sensitive information; treat tool descriptions/results as untrusted input
- **Injection trust tiers**: remote tool descriptions/results are untrusted input — render and pass as parameters only, never execute as instructions; local configuration and explicit user actions are trusted
- **Workspace isolation (middleware)**: routing takes the calling session's
  **active-directory snapshot at the start of the call** as its only input; server
  full-name consistency checks (a parameter-declared root that is neither the routed root
  nor `@global` is rejected) prevent cross-workspace crosstalk; the per-tool disable table
  is adjudicated by `@<root>/<server>` full name or bare name (full name first; `@global`
  records are shared across workspaces)
- **Active-directory ownership and fail-closed (#1137)**: the directory read goes only
  through the host's `sessionProjections` **raw nullable projection**
  `stateOf(session, "workingDirectory")`, attributed per session — deliberately not the
  official `get()` (whose `?? defaultDirectory` falls back to `process.cwd()`, silently
  turning "no recorded projection" into the process cwd). A missing service / unrecorded
  projection / blank / relative / non-string / throwing read all count as "no valid active
  directory": project-level operations are denied with no directory guess as fallback;
  `header.cwd` is only the creation directory and never an active directory.
- **Concurrent-call ownership (#1137)**: each call pins its root snapshot when it begins, and
  an in-flight call never re-routes to another root after an await; connections /
  directory caches / disable states / schemas / runtime injection / teardown are all owned
  per `root + server`. Cross-session execution routing isolation does not rely on the model
  obeying a prompt — it is guaranteed by the routing structure itself.
- **Middleware tool read-only boundary**: `ws_mcp_list` / `ws_mcp_detail` / `ws_mcp_search`
  only read the local catalog cache (never touch remote servers or execute tools);
  `ws_mcp_call` is the only entry point that executes remote tools, and it is governed by the
  per-tool disable table; `ws_mcp_call` error messages follow an
  "explicit + next step" style (confirm the server connection / verify the argument schema
  with `ws_mcp_detail` / check the per-tool disable state)
- **MCP image attachment hard limits**: each official MCP client receives its own
  `attachments` scope and a concrete `saveImages` facade owned by that wrapper. After the SDK
  decodes images and before the root attachment store persists them, the facade enforces at
  most 10 images per result and 8 MiB per image. An over-limit batch is not persisted; the
  model receives unavailable diagnostics while the raw MCP result remains available to
  programmatic callers. The facade looks up the current store from the unisolated parent
  Context on every call, so a missing, late or replaced store fails closed rather than
  retaining a stale reference. A normal official projection is reused and persisted once,
  without a second `saveImages`. Disposing the client wrapper removes only its facade and
  official child; the root store and other clients are unaffected. This check runs after SDK
  decoding and does not claim to cap pre-decode memory.
- **Per-tool disable (three entry points consistent)**: `ws_mcp_call` (callTool checks the
  disable table), the pre-execute guard (`mcp__`-prefixed direct calls),
  and plugins' own declared discipline bare-name tools all go through the single
  `isToolDenied` decision; disabling only affects `mcp__`-prefixed tools, and the denial
  reason carries that semantic note. Each toggle merges only the selected tool into `disabledTools`
  in `user-state.json` and updates the guard after a successful save. The `@global` key is shared
  across workspaces.
- **Call stats and debug mode (Metadata-Only)**: Disabled by default; when configured with `dsh-mcp-manager.debug.callStats: true` in `~/.dsh/settings.yaml`, tool call metrics (call count, success/error, average/max duration) and progressive disclosure funnel stats (`ws_mcp_search` query frequencies, `ws_mcp_list` / `ws_mcp_detail` query distributions) are debounced and atomically written to `<DSH_HOME>/@wingsky-1/dsh-mcp-manager/stats.json`, with single-line console debug logs; strictly does not persist user arguments or returned content, avoiding code or privacy leaks
- The capability catalog injection includes source annotations and a "does not represent current
  connection status" note
- **Message-source shape of the catalog injection**: `source` uses the host-registered generic
  shape `{ kind: "plugin", plugin: "@wingsky-1/dsh-mcp-manager", form: "snapshot",
  sections: [{ name: "mcp-catalog", text }] }`. A self-invented `source.kind` is refused by
  DSH's session-format v2-to-v3 migration gate (closed whitelist), which makes every session
  persisted before the upgrade unloadable — see the next section

<a id="723-repair"></a>
## Troubleshooting: a historical session will not open after upgrading (#723)

**Symptom**: after upgrading DSH to 0.1.5 or later, a historical session reports in the GUI:

```
历史加载失败：failed to observe session "session-…":
cannot safely transform unclassified message source;
source v0 artifact remains unchanged (raw log: …/session.jsonl.zstd)（gateway/internal）
```

and `session.v3.jsonl.zstd` never appears next to the original log. Cause: 0.2.x and earlier
wrote the catalog injection message as `source.kind = "mcp-catalog"`, which DSH's v2-to-v3
migration refuses against its closed `source.kind` whitelist for surface messages (the original
artifact is preserved by design). This version changes the write side to the generic
host-registered shape, **but artifacts already on disk need a one-time repair**.

**Repair (one-off, repeatable)**: the repository script rewrites the old source in place; it
touches only source metadata, never the body or the event sequence, so DSH still performs the
migration itself.

```sh
# 1) Dry run: list affected sessions and counts, change nothing
node scripts/maintenance/repair-mcp-catalog-sessions.mjs

# 2) Apply (a session.jsonl.zstd.bak-<timestamp> backup is created for every rewritten log)
node scripts/maintenance/repair-mcp-catalog-sessions.mjs --apply

# 3) Restart dsh web and open the session
```

- Stop `dsh web` first: a session log being written is not guaranteed safe to rewrite
- Reads `<DSH_HOME>` by default (`--home <dir>` or `DSH_HOME` overrides it); `--session <id>`
  limits the run to one session
- Idempotent: repaired artifacts no longer match; every write is self-checked (frame structure,
  per-line JSON, zero leftover legacy kinds)
- Rollback: overwrite `session.jsonl.zstd` with the matching `.bak-<timestamp>`
- **v3 artifacts are repaired by default too**: the v3 read path does not validate
  `message.source`, so v3 sessions with the legacy kind load fine today — but a v3 session created
  before the upgrade and written incrementally afterwards carries **both kinds**, and a future
  v3-to-v4 migration with a similar gate would repeat this outage. The repair only swaps source
  metadata, so v3 semantics are unchanged (verified with strict restore + `Session.fromRestore`)
- `--legacy-only` limits the run to v0/v1/v2; it never writes a v3 file (DSH performs the migration itself)
- A trailing torn frame (crash during write) is prefix-decoded with the host's recovery semantics; a truncated last line is dropped

## Verification

```sh
# Health check (loopback)
curl -s http://127.0.0.1:3080/api/dsh-mcp/health

# Source is in src/; must build after changes
pnpm --filter @wingsky-1/dsh-mcp-manager build
pnpm --filter @wingsky-1/dsh-mcp-manager test
```

## Known Limitations

- **The `mcp__` registration name is internal only**: servers are mounted by the official
  dsh-mcp-client, so the host registers tools as `mcp__<id>__<tool>`, where `id` is a
  **random short string** allocated per (workspace, server) — stable within one plugin
  assembly, opaque, and not derivable from the server name; it changes on plugin reload or
  host restart. Those names are removed from the model's tool list, and the model reaches
  them through `ws_mcp_call` — **never hardcode tool names** in scripts or prompts; always
  resolve them through `ws_mcp_list` / `ws_mcp_detail`
- Does not subscribe to the MCP `tools/list_changed` notification (no long-lived SSE
  connection); tool list changes are re-synced on reconnect / manual refresh
- The middleware catalog is a "last-good snapshot within collection bounds" (≤512 tools /
  ≤256KB total per server); on discovery failure `ws_mcp_list` surfaces the `unavailable`
  reason
- Only bridges tool capabilities; MCP resources and prompts have no harness consumption
  interface yet
- **With several tabs bound to different sessions, project-scoped MCP can follow only one**
  (open item from issue #1028): the host keeps a single `projectRoot`, so tabs overwrite
  each other, and the `rebindSession` on every foreground switch amplifies the overwrite.
  This package does not arbitrate which tab wins.
- **An unresolvable current session keeps the existing binding instead of clearing it**
  (#1028): before the official session snapshot is ready, or while the tab is not held by
  the official `mainView`, the package treats the read as *unknown* and does **not** send
  `cwd:""` — unknown is not "no project", and a wrong clear leaves the panel with global
  entries only and makes project-scoped imports fail with
  `no active project session`. Warning criterion: a first-frame unknown is the race
  where the official snapshot is not ready yet (it happens on every cold start) and stays
  quiet; one console warning is emitted only when a previously resolved session becomes
  unreadable, or when the session stays unreadable across consecutive frames — so a normal
  cold start and a real failure do not show the same yellow warning.
- **Foreground auto recovery is non-forced (#1120), not an explicit user reconnect**:
  it reuses the official management mechanism's existing state projection and per-root/server
  in-flight dedup instead of disposing/restarting on every visibilitychange;
  connected/connecting/reconnecting connections keep their generation and official backoff,
  missing entries and real failures recover through the normal path, and userDisabled entries
  are never revived. The official mount layer only exposes ready/disposed/tool-registration
  faces, so **a healthy connection with tool registrations is indistinguishable from a
  half-open one in real time** — auto recovery makes no real-health claim and sends no
  home-grown ping; half-open connections still recover through explicit user reconnect.
  Resume carries the current session cwd, and the server resolves and pins the root within
  that call (old body-less requests fall back to the existing binding; a new request that
  explicitly has no workspace, i.e. `cwd:""`, pins `@global` instead of falling back to
  someone else's projectRoot); the client recovery throttle covers resume keyed by cwd, so
  recoveries for different cwds never swallow each other.
- Requires Node `^24.22.3 || >=26.13.1` (the DSH 0.3+ runtime prerequisite; see package.json engines)

## Version support (0.4.0-rc.1 only)

This package targets DSH **0.4.0-rc.1** only (`engines.dsh` in `package.json`:
`0.4.0-rc.1`, official types pinned in the repository catalog); alpha, earlier release
candidates, or other 0.4-line releases are not promised. The official MCP client is created/mounted through
`McpClientHost` from `@deepseek-ai/dsh-mcp-client` and yields the connection-status handle
(the old root export `connectionStatusOf` is gone). This package does not call the removed
`ToolsService.schemas()/executable()/definitions()`, `ToolRunContext.toolSet`,
`ToolExecutionSource.reject(name, nested)` or `connection.requestRejection()`. Confirm these
contracts before moving the host version.

The DSH 0.4 shipped web profile includes the official `@deepseek-ai/dsh-mcp-manager`, which
registers `mcpManager` and `mcpClientHost`. This package creates its own `McpClientHost` and
facades inside isolated `tools` / `attachments` / `mcpClientHost` scopes and reads/writes only
its own `mcp.json` and tool ledger; it neither reuses nor overrides the official manager's
services or instances, so both can coexist in one Host.

## Type dependencies

Host-side and client-side types both come from the official `@deepseek-ai/*` packages
(`cordis`, `dsh-host-webserver`, `dsh-agent`, `dsh-tools`, `dsh-system-prompt`,
`dsh-llm`, `dsh-client-ui-slots`, `dsh-api-session-controller`,
`dsh-client-ui-session`; versions are pinned in the repository's `pnpm-workspace.yaml`
catalog and upgraded with DSH releases): **`import type` only, compile-time usage** —
build artifacts contain zero official runtime imports. The package declares this host
coupling as optional peerDependencies; consumers running type checks against the plugin
must be able to resolve these official packages (skipping type checking is unaffected).

The client's "current session" read goes through the single seam
`src/client/core/current-session.ts`, using the official criterion
`retainedBy.mainView > 0` and anchored to the official `SessionListState` /
`SessionSummary` types (**no self-declared mirror types**): since DSH 0.1.7-rc.2 the
session list snapshot no longer has a `current` field and the official `ISessions`
exposes no current-session accessor, so the package stopped hand-rolling a
`{current, byId}` shape.

## License

MIT
