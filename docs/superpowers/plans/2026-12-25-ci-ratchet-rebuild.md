# CI 与质量棘轮重建 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the old CI/ratchet machinery with one manifest, one plan function, one runner, one policy file and one reusable quality workflow, so PR feedback is minute-level and all exemptions are gone.

**Architecture:** A pure `plan(diff, files)` function selects checks from a single human-readable manifest; `runner.mjs` executes the same plan locally and in GitHub Actions; `policy.json` is the only threshold/protected-path source; `quality.mjs` measures coverage/mutation/other quality signals only on schedule and before release, never on PR; thin workflows wire four PR jobs (`plan`, `package` matrix, `static`, `gate`) and a reusable quality workflow.

**Tech Stack:** Node 24 (native ESM, `node:test`, `fs.globSync`, `path.matchesGlob`), pnpm 11, vitest 4, Stryker 10, ESLint 10 (tools/lint), Prettier 3, GitHub Actions, existing acorn/esbuild/yaml dependencies.

**Spec:** `docs/superpowers/specs/2026-12-24-ci-ratchet-rebuild-design.md`

## Global Constraints

- All work happens in this worktree (`/mnt/ssd/worktree/dsh-plugin-hub-task-ci-ratchet-rebuild`, branch `task/ci-ratchet-rebuild`), never in the main checkout.
- Do not add runtime npm dependencies or new third-party devDependencies; use the installed Node 24/pnpm/vitest/Stryker/acorn/esbuild/yaml/prettier/ESLint stack.
- Exit code contract everywhere: `0` pass, `1` judged red, `2` gate fault (missing input, spawn error, signal, timeout, unreadable config). Exit `2` must not be flattened to `1`.
- No emoji in files, docs, or commit messages. Conventional Commits format.
- Tests are offline; fixtures use `mkdtempSync`/`os.tmpdir()` and clean up. No repo litter (only `coverage/` which is gitignored).
- PR required gate never runs mutation/coverage/CRP/quality measurements. No per-file waiver lists, no `--soft`, no `SKIP_*`/override flags, no `continue-on-error` allowing gate red.
- `ci/policy.json` is in `protectedPaths`; changing `ci/**` or `.github/**` requires the maintainer `approved` label at PR time. Approval is PR-level per the spec.
- No duplicated scope/threshold tables: `ci/manifest.mjs` is the only gate list, `ci/policy.json` the only threshold/policy source, `ci/plan.mjs` the only path→scope mapping.
- Workflow YAML must contain no path rules or per-check logic; `ci.yml` + `quality.yml` target ≤ 250 lines total.

## Review Focus

These are the input classes / failure modes the spec implies that a planner is most likely to get wrong; each has a test pinned in the named task.

1. Invalid or missing diff base (`event.before` all-zero / unreachable merge-base): must be exit `2` (or full-plan notice, never a silent empty green) — Task 3.
2. `labeled` event with `pull_request.labels` serialized as JSON or `null`, including adding `approved` after a red run: protected-path change without `approved` must fail (exit 1), with `approved` must pass, push events must not evaluate approval — Task 1 + Task 3.
3. Policy deletion / schema bump / unknown schema: must be exit `1` (deletion) or exit `2` (unparseable/unknown schema), never green — Task 1.
4. Missing or partial quality artifacts (coverage summary absent, a shard report missing, upstream job failure): quality report must exit `2`, still write a diagnostic report, and the issue-publish step must run — Task 8 + Task 9.
5. Empty affected units (docs-only or policy-only diff): matrix must use the `__noop__` sentinel and succeed; policy-only must still run policy comparison and (PR) red-line approval; docs-only must run only the docs check — Task 2 + Task 3.

---

### Task 1: Policy file, monotonic comparator, red-line rules

**Files:**
- Create: `ci/policy.json`
- Create: `ci/policy-compare.mjs`
- Test: `ci/test/policy.test.mjs`

**Interfaces:**
- Consumes: nothing (first task).
- Produces:
  - `export const POLICY_SCHEMA = 1`
  - `export function comparePolicy(basePolicy, headPolicy, unitNames)` → `{ code: 0 | 1 | 2, problems: string[], notices: string[] }`; `unitNames` are quality units (`shared` plus package directory names that have `src`).
  - `export function redLineProblems(changedFiles, labels, protectedPaths)` → `string[]`; uses `path.matchesGlob(file, pattern)`; `labels` is string[]; an exact `approved` label suppress­es all protected-path problems.
- `ci/policy.json` contents: `schema: 1`; `protectedPaths: [".github/**", ".dsh/skills/**", "ci/**", "packages/*/export-surface.json"]`; `quality.global: { lintWarnings: 0, complexity: { cyclomatic: 10, cognitive: 15 } }`; `quality.coverage.include: ["packages/*/src/**/*.{ts,tsx,mjs}", "shared/*.ts", "shared/client/*.ts", "shared/client/**/*.{ts,tsx}"]`; `quality.coverage.exclude` structural entries: `**/*.d.ts` (type-only), `**/*.d.mts` (type-only), `**/*.ps1` (not-source), `**/*.md` (not-source), `**/*.css` (not-source), `shared/**/*.js` (not-source, tsc emit), `shared/*.tsbuildinfo` (not-source), `shared/package.json` (not-source); `quality.mutation.excludedMutations: ["StringLiteral","ArrayLiteral","ObjectLiteral","TemplateLiteral"]`; `quality.mutation.exclude` structural entries: `**/interface.ts` (facade), `**/deps.ts` (type-only), `**/*.d.ts` (type-only), `**/*.d.mts` (type-only), `**/*.ps1` (not-source), `packages/dsh-provider-usage/src/server/adapters/*.mjs` (not-mutated); `quality.packages` with one entry per quality unit: `shared`, `dsh-mcp-manager`, `dsh-notifier`, `dsh-provider-usage`, `dsh-verify-isolated`; every coverage metric starts at `0`; `mutation.score` starts `0` for `shared` and `dsh-verify-isolated`, `92` for `dsh-notifier`, `74` for `dsh-mcp-manager`, `71` for `dsh-provider-usage` (existing documented anchors, verified in Task 11 bootstrap).

- [ ] **Step 1: Write failing tests in `ci/test/policy.test.mjs`**

Use `node:test` + `node:assert/strict`. Build small policy fixtures with the schema above. Assertions:
- valid equal policies → `comparePolicy(base, head, ["shared","dsh-notifier"]).code === 0`.
- each numeric decrease in any `quality.packages[unit].coverage.{lines,branches,functions,statements}` or `mutation.score` → `code === 1` with the metric path in `problems`.
- weakening global thresholds: increasing `quality.global.lintWarnings`, `complexity.cyclomatic`, or `complexity.cognitive` → `code === 1`; tighter values → `code === 0`.
- deleting `quality.packages["dsh-notifier"]` when `unitNames` still contains it → `code === 1`.
- deleting the same entry when `unitNames` no longer contains it → `code === 0` with a notice.
- deleting any `protectedPaths` entry → `code === 1`; adding one → `code === 0`.
- base has `branches` and head deletes that key → `code === 1`; a unit entry malformed/missing a required key that base did not provide, or non-number/negative value → `code === 2` (invalid head shape).
- `basePolicy === null` and valid head → `code === 0` with notice `base policy missing` (bootstrap).
- `headPolicy === null` with base present → `code === 1`; both `null` → `code === 2`.
- head with `schema: 99` or base with `schema: 99` → `code === 2`.
- `redLineProblems(["ci/runner.mjs","src.ts"], ["approved"], [".github/**","ci/**"])` → `[]`; `["ci/runner.mjs"]` with no labels → length 1 mentioning the file; `[".github/workflows/ci.yml"]` with `["zone:auto"]` → length 1; `["README.md"]` → `[]`; a nested `ci/sub/dir/file.mjs` matches `ci/**`.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test ci/test/policy.test.mjs`
Expected: FAIL with `ERR_MODULE_NOT_FOUND` for `../policy-compare.mjs`.

- [ ] **Step 3: Create `ci/policy.json` and `ci/policy-compare.mjs`**

Implement `comparePolicy` exactly per the table in spec §5.6 and the assertions above:
- `base === null` → validate head shape, return code 0 notice if valid else 2.
- `head === null || base === null` → code 2.
- `schema !== POLICY_SCHEMA` either side → code 2.
- Required shape: `quality.global` object (`lintWarnings`, `complexity.cyclomatic`, `complexity.cognitive` non-negative finite numbers), `quality.coverage.include/exclude`, `quality.mutation.exclude/excludedMutations`, `quality.packages` object; unit entries each have `coverage.{lines,branches,functions,statements}` and `mutation.score` as non-negative finite numbers; missing/malformed in head → code 2 unless it is a deletion of something present in base (then code 1). `quality.packages` keys missing for a `unitNames` entry → code 1.
- Weakening comparisons (code 1): decreases at coverage/mutation paths; increases at `lintWarnings`/`complexity.cyclomatic`/`complexity.cognitive`; missing metric key or unit entry that existed in base and is still in `unitNames`; deleted `protectedPaths` entry. Additions (and stricter global thresholds) are allowed (code 0).
- `redLineProblems`: use `path.matchesGlob` for each file against `protectedPaths`; return one message per matching file when `approved` is absent.

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test ci/test/policy.test.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add ci/policy.json ci/policy-compare.mjs ci/test/policy.test.mjs
git commit -m "feat(ci): add policy and red-line comparator"
```

---

### Task 2: Gate manifest and pure plan function

**Files:**
- Create: `ci/manifest.mjs`
- Create: `ci/plan.mjs`
- Test: `ci/test/plan.test.mjs`

**Interfaces:**
- Consumes: nothing from Task 1 except the quality-unit names defined in `ci/policy.json`.
- Produces:
  - `export const CHECKS` (array of check rows) from `ci/manifest.mjs`.
  - `export function discoverUnits(root)` → array of `{ unit, path, name, deps }`: workspace roots are `packages/*` with `package.json` plus `shared`; `unit` is `"shared"` or the directory basename (`dsh-notifier`, ...); `path` is `"./shared"` or `"./packages/<dir>"`; `name` is package.json `name`; `deps` are workspace dependency names from `dependencies`, `devDependencies`, `peerDependencies` matching `@wingsky-1/*`.
  - `export function qualityUnits(root)` → sorted unit names that are `shared` or have a `packages/<unit>/src` directory.
  - `export function computePlan({ event, files, units })` → `{ event, units: string[], categories: { code, docs, ci, policy }, jobs: { package: Check[], static: Check[] } }`. `files` are repo-relative POSIX paths; `units` is `discoverUnits(root)` output; `event` is `"pr"` or `"push"` (local uses `"pr"`).

`ci/manifest.mjs` entries (all `lanes: ["pr","main"]`):
1. `pkg-build`: job `package`, select `units`, command `["pnpm","--filter","{name}...","build"]`, timeout 180, why `改动包（含依赖）构建失败`.
2. `pkg-test`: `package`, `units`, `["pnpm","--filter","{path}","--if-present","test"]`, 480, `改动包行为测试失败`.
3. `pkg-typecheck`: `package`, `units`, `["pnpm","--filter","{path}","--if-present","typecheck"]`, 180, `改动包类型检查失败`.
4. `pkg-export-surface`: `package`, `units`, `["node","ci/checks/export-surface.mjs","--unit","{path}"]`, 120, `已发布包导出面漂移`.
5. `pkg-artifacts`: `package`, `units`, `["node","ci/checks/package-artifacts.mjs","--unit","{path}"]`, 60, `构建产物与包声明不一致`.
6. `lint`: `static`, select `code`, `["pnpm","lint"]`, 120, `lint 错误或复杂度超阈`.
7. `format`: `static`, `code`, `["pnpm","format:check"]`, 120, `代码形态不合`.
8. `source-rules`: `static`, `code`, `["node","ci/checks/source-rules.mjs"]`, 120, `源码隔离/状态/导入边界违规`.
9. `aggregate`: `static`, `code`, `["node","ci/checks/aggregate.mjs","--check"]`, 60, `聚合包 patch 漂移`.
10. `docs`: `static`, select `docs`, `["node","ci/checks/docs.mjs"]`, 120, `文档链接/占位符断裂`.
11. `ci-self-test`: `static`, select `ci`, `["node","--test","ci/test/*.test.mjs"]`, 120, `CI 清单/计划/比较器失效`.

**Plan mapping rules (exact):**
- `isDocFile` = path starts `docs/`, `agents/`, `.dsh/skills/`, or ends `.md`.
- `ci/policy.json` → `policy: true` only.
- `ci/**` (non-policy) → `ci: true, code: true`; `.github/**` → `ci: true` only.
- `packages/<pkg>/**`: doc file → `docs: true` only; otherwise unit `<pkg>`, `code: true`.
- `shared/**`: doc file → `docs: true`; otherwise unit `shared` plus every unit whose `deps` include `@wingsky-1/dsh-shared` (transitive closure over `deps`), `code: true`.
- Root toolchain (`package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `tsconfig*.json`, `vitest.config.ts`, `lefthook.yml`, `.prettierignore`, `LICENSE`, any path starting `scripts/`, `tools/`, `test/`) → all units, `code: true`.
- Any other/unmatched path → all units + categories `code: true` (fail-safe fallback).
- If a doc file is mixed with other paths, both categories are true.
- Selector matching: `units` → `plan.units.length > 0`; `code` → `categories.code`; `docs` → `categories.docs`; `ci` → `categories.ci`; `policy` → `categories.policy`; `always` → true. Manifest order is preserved within each job.

- [ ] **Step 1: Write failing tests in `ci/test/plan.test.mjs`**

Load real units via `discoverUnits(process.cwd())` (repo root). Assert:
- units include `shared`, `dsh-mcp-manager`, `dsh-notifier`, `dsh-plugins-all`, `dsh-provider-usage`, `dsh-verify-isolated`; `qualityUnits(root)` is exactly `["shared","dsh-mcp-manager","dsh-notifier","dsh-provider-usage","dsh-verify-isolated"]` sorted.
- `computePlan({event:"pr", files:["packages/dsh-notifier/src/index.ts"], units})` → `units:["dsh-notifier"]`, `code:true`, `docs/ci/policy:false`, `jobs.package` ids exactly `["pkg-build","pkg-test","pkg-typecheck","pkg-export-surface","pkg-artifacts"]`, `jobs.static` ids `["lint","format","source-rules","aggregate"]`.
- files `["packages/dsh-notifier/README.md"]` → `units:[]`, `docs:true`, `code:false`, both package list empty, static ids `["docs"]`.
- files `["shared/host-utils.ts"]` → units include `shared` and all 5 packages (all depend on shared via direct/transitive deps), `code:true`, static includes lint/format/source-rules/aggregate.
- files `["README.md","docs/foo.md"]` → docs only, no units.
- files `["ci/runner.mjs"]` → `ci:true, code:true`, units [], static includes `lint`,`format`,`source-rules`,`aggregate`,`ci-self-test`.
- files `[".github/workflows/ci.yml"]` → `ci:true, code:false`, static ids `["ci-self-test"]`.
- files `["ci/policy.json"]` → `policy:true` only; package/static lists empty.
- files `["pnpm-lock.yaml"]` → all units affected, `code:true`.
- files `["weird/unmatched.bin"]` → all units + `code:true`.
- manifest integrity: ids unique, command first element is `pnpm` or `node`, timeoutSeconds positive, lanes includes both `pr` and `main`, every select in the allowed set.
- `qualityUnits(root)` excludes `dsh-plugins-all` (no `src` dir).

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test ci/test/plan.test.mjs`
Expected: FAIL with module-not-found for `../manifest.mjs` / `../plan.mjs`.

- [ ] **Step 3: Implement `ci/manifest.mjs` and `ci/plan.mjs`**

Use `readFileSync`/`readdirSync`/`existsSync`; no dependencies beyond Node built-ins. Keep functions pure (root passed as argument). `discoverUnits` reads `package.json` from `shared` and every `packages/*` with a `package.json`; do not include dirs without package.json. Dependency closure for shared uses `deps` arrays parsed from package.json; build a set starting with `shared` and repeatedly add units whose deps intersect the set.

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test ci/test/plan.test.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add ci/manifest.mjs ci/plan.mjs ci/test/plan.test.mjs
git commit -m "feat(ci): add gate manifest and plan function"
```

---

### Task 3: Runner CLI, exit semantics, local commands

**Files:**
- Create: `ci/runner.mjs`
- Test: `ci/test/runner.test.mjs`
- Modify: `package.json` scripts (add `check`, `check:pr`, `check:all`; keep existing scripts until Task 10 cleanup)

**Interfaces:**
- Consumes: `comparePolicy`, `redLineProblems` from Task 1; `CHECKS`, `computePlan`, `discoverUnits`, `qualityUnits` from Task 2.
- Produces:
  - `export function classifyResult(res)` → `{ code: 0|1|2, verdict: "PASS"|"FAIL"|"GATE-FAULT", detail: string }`; rules: `status === 0` pass; `status === 1` fail; `status === 2` fault (`子门禁 exit 2`); `status === null` with `error`/`signal` fault with actual `error.code`/`error.message`/`signal` in detail; unknown null fault.
  - `export function expandCommand(command, unit)` → array with `{path}` → `unit.path`, `{name}` → `unit.name` replaced.
  - `export function githubUnitsOutput(units)` → compact JSON string; returns `["__noop__"]` when `units` is empty.
  - CLI subcommands:
    - `node ci/runner.mjs plan --event pr|push --base <ref> [--labels <json>] [--github-output] [--json]`
    - `node ci/runner.mjs run --job package --unit <unit> --event ... --base ...`
    - `node ci/runner.mjs run --job static --event ... --base ...`
    - `node ci/runner.mjs local [--scope worktree|pr] [--all]`
  - `run`/`local` execute manifest commands with `spawnSync`, inherited stdio, `timeout` from manifest seconds×1000, env with `NODE_USE_ENV_PROXY` deleted; print each task line, duration and final `RESULT: PASS|FAIL|GATE-FAULT`; append a markdown summary to `GITHUB_STEP_SUMMARY` if set; exit with aggregated code (first nonzero stops that job, later tasks printed skipped in summary).

**Plan-job behavior (inside `plan` subcommand):**
- Resolve changed files:
  - `--event pr`: base ref as given; run `git merge-base <base> HEAD`; if it fails → exit 2 (`无法解析 diff 基准`); `git diff --name-only --diff-filter=ACMRDT <mergeBase>`; on push use base as given and `git diff --name-only --diff-filter=ACMRDT <base>`; if `git rev-parse <base>^{commit}` fails → exit 2. Local scopes in `local` subcommand add untracked files via `git ls-files --others --exclude-standard`.
- Build plan with `computePlan` (event `"pr"` for pull_request, `"push"` for push).
- Policy compare: if event is `pr` or `push`, read base policy via `git show <base>:ci/policy.json` (check `git cat-file -e <base>:ci/policy.json`; absent → `null`; any other git error → exit 2) and head policy from disk; parse errors → exit 2; call `comparePolicy(base, head, qualityUnits(root))`; merge codes: any 2 → exit 2, else any 1 → exit 1.
- Red-line: only for `event === "pr"`: parse labels from `--labels <json>` or env `PR_LABELS` (JSON array; `null`/empty → `[]`); call `redLineProblems(files, labels, policy.protectedPaths)`; problems → exit 1. On `push`, skip entirely and print `notice: push event skips red-line approval`.
- `--github-output`: if `GITHUB_OUTPUT` env is set, append `units=<githubUnitsOutput(plan.units)>` single line (the value is compact JSON so no newlines). `--json` prints the plan JSON instead of the human summary.
- `run` subcommand recomputes only scope (does not re-run policy compare/red-line); package job requires `--unit`; if unit is `__noop__` or has no matching tasks, print notice and exit 0; static job executes `plan.jobs.static`. `--event`/`--base` for `run` use the same resolution as plan but base failure is exit 2; no labels needed.
- `local` subcommand:
  - default scope `worktree`: changed files = `git diff --name-only HEAD` + untracked; base `HEAD`; plan event `"pr"`.
  - `--scope pr`: base `origin/main`, merge-base diff + untracked.
  - runs policy compare against base (skip if `--all`), skips red-line (print notice when protected paths changed: `protected paths changed: PR requires approved label`), then runs package tasks for each unit in plan (sequentially) and static tasks; exit code aggregation as above.
  - `--all`: all units from `discoverUnits`, all manifest checks; skip policy compare and red-line; used by `pnpm check:all` and quality measure.
- Root scripts:
  - `"check": "node ci/runner.mjs local"`
  - `"check:pr": "node ci/runner.mjs local --scope pr"`
  - `"check:all": "node ci/runner.mjs local --all"`

- [ ] **Step 1: Write failing tests in `ci/test/runner.test.mjs`**

Tests for exported pure helpers:
- `classifyResult({status:0})` → `{code:0, verdict:"PASS"}`; `{status:1}` → code 1 FAIL; `{status:2}` → code 2 GATE-FAULT; `{status:null,error:{code:"ENOENT",message:"spawn pnpm ENOENT"}}` → code 2 GATE-FAULT with `ENOENT`/`spawn pnpm ENOENT` in detail; `{status:null,signal:"SIGKILL"}` → code 2 with `SIGKILL`; `{status:null}` → code 2.
- `expandCommand(["pnpm","--filter","{path}","--if-present","test"], {path:"./packages/dsh-notifier", name:"@wingsky-1/dsh-notifier"})` → `["pnpm","--filter","./packages/dsh-notifier","--if-present","test"]`; `["pnpm","--filter","{name}...","build"]` → name with `...`.
- `githubUnitsOutput([])` → `'["__noop__"]'`; `githubUnitsOutput(["dsh-notifier"])` → `'["dsh-notifier"]'`.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test ci/test/runner.test.mjs`
Expected: FAIL module-not-found for `../runner.mjs`.

- [ ] **Step 3: Implement `ci/runner.mjs` and add root scripts**

Organize as exported pure helpers + a `main(argv)` entry guarded by `if (import.meta.url === pathToFileURL(process.argv[1]).href)`. Use `spawnSync` with `stdio:"inherit"`, `env` minus `NODE_USE_ENV_PROXY`, and per-task `timeout`. Print `[ci] ▶ <id> ...` and duration; on first nonzero stop and list remaining tasks as `skip`. Write summary lines to stdout and, if `GITHUB_STEP_SUMMARY` exists, append a markdown table with columns task, duration, exit, verdict.

- [ ] **Step 4: Run unit tests and dry-run the real plan**

Run: `node --test ci/test/runner.test.mjs`
Expected: PASS.
Run: `node ci/runner.mjs plan --event pr --base origin/main --json`
Expected: JSON with `units`, `categories`, `jobs`; exit 0 (on this branch the doc diff is docs-only, so units `[]`).

- [ ] **Step 5: Commit**

```bash
git add ci/runner.mjs ci/test/runner.test.mjs package.json
git commit -m "feat(ci): add manifest runner and local check commands"
```

---

### Task 4: Source rules check (`source-rules.mjs`)

**Files:**
- Create: `ci/checks/source-rules.mjs`
- Test: `ci/test/source-rules.test.mjs`

**Interfaces:**
- Produces `export function scanSourceRules(root)` → `{ violations: { rule, file, line, detail }[], filesScanned: number }`; CLI scans repo root (or `--root <dir>` for tests) and exits 0 if no violations, 1 if violations, 2 on read/parse failure.
- Rules (exact):
  1. `no-runtime-value-import`: in `packages/*/src/**/*.ts|tsx|mts|cts|mjs` and `shared/**/*.ts|tsx` and `shared/client/**/*.ts|tsx` (excluding `.d.ts`/`.d.mts`/`.css`/`.ps1`/`.md`), flag static `import`/`export ... from` of modules starting `@deepseek-ai/` or `@wingsky-1/` that import any value binding. `import type ...`, `import { type A } from ...`, `export type ...` pass; comments/strings are ignored. Use esbuild transform + acorn (already available) or equivalent AST handling.
  2. `no-direct-home`: in `packages/*/src/**` and `shared/**` runtime source except `shared/dsh-home.ts`, flag calls to `homedir()` (from `node:os`), member access `process.env.HOME`, and calls to `untildify(...)`. Comments/strings/locals named HOME are not calls; the seam file `shared/dsh-home.ts` is the only exempt path by structural rule (no ledger).
  3. `no-host-module-state`: in `packages/*/src/**` excluding paths containing `/src/client/`, flag top-level (`Program`) `let`/`var` declarations, including indented module-scope declarations; function-body locals, `const`, `declare let`, comments/strings pass. Does not scan `shared`.
  4. `no-src-tests`: recursive tree scan (excluding `node_modules`, `.git`, `coverage`, `.maintenance-drafts`, `.stryker-tmp`, `packages/*/lib`) flags any file whose basename matches `*.src.test.ts|tsx|js|mjs|cjs`.

- [ ] **Step 1: Write failing tests in `ci/test/source-rules.test.mjs`**

Create temp fixture trees with `mkdtempSync`; call `scanSourceRules(tmp)`. Cases:
- `packages/dsh-x/src/server/a.ts` with `import { value } from "@deepseek-ai/dsh-agent";` → one `no-runtime-value-import`; `import type { X } from "@deepseek-ai/dsh-agent";` → none; `import { type X } from "@deepseek-ai/dsh-agent";` → none; `import { type X, value } from "@wingsky-1/dsh-shared";` → one; string containing `import { x } from "@deepseek-ai/dsh-agent"` → none.
- home rule: `src/server/x.ts` with `import { homedir } from "node:os"; export const h = homedir();` → one `no-direct-home`; `process.env.HOME` and `untildify("~")` → one each; comments referencing `homedir(` → none; `shared/dsh-home.ts` containing `homedir()` → none; `packages/dsh-x/src/client/x.tsx` with `process.env.HOME` → one.
- module-state: `src/server/a.ts` with top-level `let count = 0;` → one; indented top-level `  let hidden = 0;` → one; `const x = 1` → none; `function f(){ let local = 1; }` → none; `declare let env: string;` → none; `src/client/a.ts` with `let x = 0;` → none.
- src tests: `packages/dsh-x/test/foo.src.test.ts` → one `no-src-tests`; `packages/dsh-x/test/foo.test.ts` → none.
- CLI: spawn `node ci/checks/source-rules.mjs --root <fixture>` and assert exit 1 on violation, 0 on clean fixture.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test ci/test/source-rules.test.mjs`
Expected: FAIL module-not-found.

- [ ] **Step 3: Implement `ci/checks/source-rules.mjs`**

Use `esbuild.transformSync` with `loader: "tsx"`/`"ts"` and `acorn.parse(..., {ecmaVersion:"latest",sourceType:"module"})`, or a small tokenizer; keep helper functions exported for tests (`isDocPath`, etc. optional). Return exit 2 on parse/IO failure. CLI accepts `--root <dir>`.

- [ ] **Step 4: Run tests and scan the repo**

Run: `node --test ci/test/source-rules.test.mjs`
Expected: PASS.
Run: `node ci/checks/source-rules.mjs`
Expected: exit 1 listing exactly the two module-level `let` counters in `packages/dsh-provider-usage/src/server/execute/runner.ts` (to be fixed in Task 10); no other violations. If other existing violations appear, do not add waivers—record them and fix only trivial ones; any large product change requires stopping and reporting.

- [ ] **Step 5: Commit**

```bash
git add ci/checks/source-rules.mjs ci/test/source-rules.test.mjs
git commit -m "feat(ci): add source rules check"
```

---

### Task 5: Docs check (`docs.mjs`)

**Files:**
- Create: `ci/checks/docs.mjs`
- Test: `ci/test/docs.test.mjs`

**Interfaces:**
- Produces `export function checkDocs(root)` → `string[]` problems; CLI exits 0 clean, 1 problems, 2 read failure. Accepts `--root <dir>` for tests.
- Checks (exact):
  1. Root `README.md` exists; for every `packages/<dir>` containing `package.json`, `README.md` exists.
  2. Markdown files in `docs/**/*.md`, root `*.md`, `packages/*/README*.md`, `AGENTS.md`, `packages/*/AGENTS.md`, `agents/**/*.md`, `.dsh/skills/**/*.md`: extract Markdown links `[...](target)` and images; ignore targets starting `http://`, `https://`, `mailto:`, `#`; strip `#fragment` and `?query`; resolve relative to the file's directory; if target path does not exist → problem. Skip fenced code blocks (``` fences) and inline code spans; handle URL-decoding (`%20` → space).
  3. Any `package.json` under root/packages/shared whose `description` contains `__NAME__` (placeholder) → problem.

- [ ] **Step 1: Write failing tests in `ci/test/docs.test.mjs`**

Temp fixture root tests:
- valid structure (README, package README, link to existing file, link with `#anchor`, http link, fenced block containing bad link) → `[]`.
- broken relative link in `docs/a.md` pointing `../missing.md` → one problem containing file and target.
- missing package README → one problem.
- placeholder description in package.json → one problem.
- link in `packages/dsh-x/README.md` to `../../docs/ok.md` resolves relative to package dir (fixture creates target) → no problem.
- CLI spawn exit codes 0/1.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test ci/test/docs.test.mjs`
Expected: FAIL module-not-found.

- [ ] **Step 3: Implement `ci/checks/docs.mjs`**

Node built-ins only. Read Markdown line-by-line tracking triple-backtick fences; strip inline code spans via backtick regex; extract links with `/!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g`. Resolve with `resolve(dirname(file), decodeURIComponent(target))`; reject paths escaping? Allow existing paths only.

- [ ] **Step 4: Run tests and real repo check**

Run: `node --test ci/test/docs.test.mjs` → PASS.
Run: `node ci/checks/docs.mjs` → currently exit 0 (old docs links valid); if it reports pre-existing broken links, fix them in Task 10/11 before final verification.

- [ ] **Step 5: Commit**

```bash
git add ci/checks/docs.mjs ci/test/docs.test.mjs
git commit -m "feat(ci): add docs link and README check"
```

---

### Task 6: Export surface check and new baselines

**Files:**
- Create: `ci/checks/export-surface.mjs`
- Create: `packages/dsh-mcp-manager/export-surface.json`
- Create: `packages/dsh-notifier/export-surface.json`
- Create: `packages/dsh-provider-usage/export-surface.json`
- Create: `packages/dsh-verify-isolated/export-surface.json`
- Modify: `packages/dsh-notifier/test/integration/consumer-types.test.ts` (read new baseline path/shape)
- Test: `ci/test/export-surface.test.mjs`

**Interfaces:**
- Produces:
  - `export function extractExportSurface(dtsText)` → `{ name: string, isType: boolean }[]` sorted by name; handles `export declare function/const/class/interface/type/enum`, `export { A, B as C }` (including `type` keyword), `export type { ... }`, ignoring comments; same name keeps the value (`isType:false`) entry if present, else type.
  - Baseline format: `{"package":"<pkg>","entries":{".":[{"name":"apply","isType":false},...],"./client":[...]}}`; entries are only export subpaths whose `package.json.exports[subpath]` is an object with `types` (e.g. `"."`, `"./client"`); skip `./package.json`, `./locale/*` and string exports.
  - CLI: `node ci/checks/export-surface.mjs [--unit <path>] [--snapshot]`; `--unit ./packages/<pkg>` checks that unit (for non-library units such as `shared`/`dsh-plugins-all` with no `types` exports: print skip and exit 0); without `--unit` checks all packages with `types` exports; `--snapshot` writes baseline files from current built `lib/*.d.ts`; missing baseline for an applicable package → exit 2 (`先跑 --snapshot`); mismatch → exit 1 listing subpath + added/removed/type-changed names.
- `extractExportSurface` reads built `packages/<pkg>/lib/index.d.ts` / `lib/client/index.d.ts` paths from `exports[subpath].types` stripped leading `./`.

- [ ] **Step 1: Write failing tests in `ci/test/export-surface.test.mjs`**

Test `extractExportSurface` with string fixtures:
- `export declare function apply(...): void; export interface Foo {} export type Bar = string;` → names `apply` (value), `Foo` (type), `Bar` (type).
- `export { A, B as C }; export type { D };` → A, C value; D type.
- duplicate name as type and value → one entry `isType:false`.
- comments containing `export declare` ignored.

CLI verification:
- `--unit ./packages/dsh-notifier` after build and baseline present exits 0.
- conflict test via fixture? Add a pure exported `compareSurfaces(expected, actual, subpath)` returning problems; test added/removed/type-changed cases.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test ci/test/export-surface.test.mjs`
Expected: FAIL module-not-found.

- [ ] **Step 3: Implement `ci/checks/export-surface.mjs`**

Read package.json exports; for each subpath with `.types` string read that file under package root; extract; compare sorted `name` + `isType`. Snapshot writes JSON with `JSON.stringify(obj, null, 2) + "\n"`; ensure Prettier ignores `packages/*/export-surface.json` (add to `.prettierignore` later in Task 11 or now).

- [ ] **Step 4: Build packages, generate baselines, update consumer-types test, run tests**

Run:
```bash
pnpm install --frozen-lockfile
pnpm build
node ci/checks/export-surface.mjs --snapshot
node ci/checks/export-surface.mjs
node --test ci/test/export-surface.test.mjs
```
Expected: snapshot writes 4 files; check exits 0; tests PASS.
Update `packages/dsh-notifier/test/integration/consumer-types.test.ts`: read `new URL("../../export-surface.json", import.meta.url)` (adjust relative path to repo file), filter `baseline.entries["."].filter(e => !e.isType).map(e => e.name).sort()` and compare to runtime entry keys. Delete old baseline read; test must still pass (run `pnpm --filter ./packages/dsh-notifier test` later in Task 10/11).

- [ ] **Step 5: Commit**

```bash
git add ci/checks/export-surface.mjs ci/test/export-surface.test.mjs packages/*/export-surface.json packages/dsh-notifier/test/integration/consumer-types.test.ts
git commit -m "feat(ci): add export surface check and package baselines"
```

---

### Task 7: Package artifacts and aggregate checks

**Files:**
- Create: `ci/checks/package-artifacts.mjs`
- Create: `ci/checks/aggregate.mjs`
- Test: `ci/test/package-artifacts.test.mjs`
- Test: `ci/test/aggregate.test.mjs`

**Interfaces:**
- `package-artifacts.mjs`: `export function checkPackageArtifacts(packageDir)` → `string[]`; CLI `--unit <path>` (or no arg = all packages) exits 0/1/2. Rules:
  - If the unit's package.json has no `exports` field (the `shared` workspace unit) → print skip and return `[]`.
  - Every `exports[subpath]` target object: string values (`default`, `types`) that do not contain `*` resolve to existing files (paths start `./`, resolved under package dir); `./locale/*` wildcard skipped.
  - If the package has a `build` script: `lib/index.js` exists; `README.md`, `LICENSE`, `cordis.patch.yml` exist; if `exports` contains `./locale/*`, `locale/en.json` exists.
  - `dsh-plugins-all` has exports string `./lib/index.js`, README/LICENSE/patch; build creates lib/index.js; it has no `types` export so only default path check.
  - No read of old gate data; missing package.json/IO → throw Error mapped to exit 2 by CLI.
- `aggregate.mjs`: adapt the existing `scripts/gate/aggregate.ts` behavior into `ci/checks/aggregate.mjs`: import `../../scripts/lib/plugins-manifest-lib.ts` (kept for build/release); support `--check` (default) and regenerate mode; exit 1 on drift, 2 on read failure. Export `parsePatchRows` for the test.
- Both commands are dependency-light and use Node built-ins plus existing `scripts/lib/plugins-manifest-lib.ts`.

- [ ] **Step 1: Write failing tests**

`ci/test/package-artifacts.test.mjs`: temp fixture package with `package.json` (`build` script, exports `{".": {types:"./lib/index.d.ts", default:"./lib/index.js"}, "./locale/*":"./locale/*"}`, files list), `lib/index.js`, `lib/index.d.ts`, `README.md`, `LICENSE`, `cordis.patch.yml`, `locale/en.json` → `[]`. Remove each required file or add a missing export target → problem containing file path. Missing package.json → throws.
`ci/test/aggregate.test.mjs`: test `parsePatchRows` on valid and malformed YAML snippets (use existing `yaml` package); run `spawnSync(node, ["ci/checks/aggregate.mjs","--check"])` on repo → exit 0.

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test ci/test/package-artifacts.test.mjs ci/test/aggregate.test.mjs`
Expected: FAIL module-not-found.

- [ ] **Step 3: Implement both checks**

`package-artifacts.mjs`: use `existsSync`, `readFileSync`, `resolve`; for each string target without `*`, check `existsSync(join(packageDir, target))`; print `PASS <unit> artifacts` or `FAIL <unit>: ...`; exit codes accordingly.
`aggregate.mjs`: move logic from `scripts/gate/aggregate.ts` (import path adjusted to `../../scripts/lib/plugins-manifest-lib.ts`), keep `AUTO-GENERATED` header text updated to `ci/checks/aggregate.mjs`; remove imports of old gate libs; keep behavior of generating aggregate `cordis.patch.yml` from active package patch rows including the existing special skill-filesystem row logic from old file.

- [ ] **Step 4: Run tests and real check**

Run: `node --test ci/test/package-artifacts.test.mjs ci/test/aggregate.test.mjs` → PASS.
Run: `node ci/checks/package-artifacts.mjs` → after build (Task 6) exit 0; `node ci/checks/aggregate.mjs --check` → exit 0. Note: aggregate check currently compares existing file with text containing old generator path; regenerate once with `node ci/checks/aggregate.mjs` to update header, then commit the regenerated file.

- [ ] **Step 5: Commit**

```bash
git add ci/checks/package-artifacts.mjs ci/checks/aggregate.mjs ci/test/package-artifacts.test.mjs ci/test/aggregate.test.mjs packages/dsh-plugins-all/cordis.patch.yml
git commit -m "feat(ci): add package artifact and aggregate checks"
```

---

### Task 8: Quality measurement, scoring and reporting (`ci/quality.mjs`)

**Files:**
- Create: `ci/test-layers.mjs`
- Create: `ci/quality.mjs`
- Test: `ci/test/quality.test.mjs`
- Modify: `vitest.config.ts` (remove imports of `scripts/data/coverage.config.json` and `mutation-topology.json`; use `ci/test-layers.mjs` + `ci/policy.json`)

**Interfaces:**
- Consumes: `qualityUnits(root)` and `discoverUnits(root)` from Task 2 (`plan.mjs`); `policy.quality` shape from Task 1.
- `ci/test-layers.mjs` exports:
  - `PACKAGE_LAYERS` = `{ unit: "test/unit/**/*.test.ts", integration: "test/integration/**/*.test.ts", "client-unit": "test/client-unit/**/*.test.ts", "client-dom": "test/client-dom/**/*.test.ts", bundle: "test/bundle/**/*.test.ts", e2e: "test/e2e/**/*.test.ts" }`
  - `ROOT_LAYERS` = `{ "shared-mutation": "shared/test/**/*.mutation.test.ts" }`
  - `LAYER_RUNTIME` (same environments/timeouts as current vitest config: node/60s for unit/integration/shared-mutation/client-unit; happy-dom/30s for client-dom; node/600s for e2e; node default for bundle/contract; e2e 600s; contract alias for bundle)
  - `COVERAGE_PROJECTS = ["unit","integration","client-unit","client-dom","shared-mutation"]`
- `ci/quality.mjs` exports pure helpers and CLI:
  - `export function deriveShards(root, units, policy)` → `Shard[]`, `Shard = { id, unit, mutateFiles: string[], testInclude: string[], timeoutMinutes: number }`; deterministic alphabetical by id; `id` = `<unit>-<bucket>` where package bucket is first directory segment under `src/server/` (or `client`, `shared`, `apply`, etc.; top-level src files → `entry`), shared bucket `core` for `shared/*.ts` and `client` for `shared/client/**`; files filtered by `quality.mutation.exclude` patterns via `path.matchesGlob` and extensions `.ts/.tsx` only (exclude `.d.ts/.d.mts` by policy; `.mjs` adapters excluded by policy pattern); skip buckets with no remaining files; `timeoutMinutes` fixed 45; `testInclude` for package shards = the 4 non-e2e package layer globs (`packages/<unit>/test/{unit,integration,client-unit,client-dom}/...` as concrete glob strings); for shared shards = `[ROOT_LAYERS["shared-mutation"]]` plus all package unit/integration/client globs (so shared code exercised by package tests too).
  - `export function scoreCoverage(summary, units, root)` → `Record<unit, {lines,branches,functions,statements}>` percentages rounded to 2 decimals; aggregate files under `packages/<unit>/src/` or `shared/` from istanbul `coverage-summary.json` format (sum `covered`/`total` per metric); throw on missing file/summary; unit with zero total files → throws.
  - `export function scoreMutationReports(reportByPath, shards)` → `Record<unit, {score, killed, timeout, survived, noCoverage}>`; for each shard, read Stryker JSON `files` entries and tally statuses; map shard id → unit; missing report for any shard → throws; `covered = killed+timeout+survived`; `score = covered ? round((killed+timeout)/covered*10000)/100 : 0`.
  - `export function evaluateQuality(policy, coverage, mutation)` → `{ code: 0|1|2, rows, problems }`; rows per unit: coverage metrics current/floor, mutation current/floor; below floor → code 1 with problem text; missing data → code 2.
  - `export function buildStrykerConfig(shard, policy, jsonReportPath, vitestConfigPath)` → config object with `mutate` = shard files + policy exclude patterns prefixed `!`; `mutator.excludedMutations` from policy; `plugins`, `testRunner`, `concurrency`, `timeoutMS`, `dryRunTimeoutMinutes`, `reporters`, `coverageAnalysis`, `tempDirName`, `cleanTempDir`, `vitest:{related:false,configFile}`, `jsonReporter:{fileName}`; must NOT contain `incremental`, `thresholds`, or `incrementalFile` keys.
  - `export function buildReport(rows, problems, meta)` → markdown string with heading, table (unit, coverage lines/branches/functions/statements, mutation score), floor comparison and problems; no emoji.
  - CLI:
    - `plan [--github-output]`: prints shard ids; if `GITHUB_OUTPUT` set append `shards=<compact JSON of [{id, unit, timeoutMinutes}]>`.
    - `shard --id <id>`: derive shard; write temp Stryker config `coverage/stryker/<id>.json` and vitest config `coverage/stryker/<id>.vitest.config.ts`; config: `mutate` = mutateFiles + `!`-prefixed policy patterns; `mutator.excludedMutations` from policy; `plugins:["@stryker-mutator/vitest-runner"]`; `testRunner:"vitest"`; `concurrency:16`; `timeoutMS:60000`; `dryRunTimeoutMinutes:5`; `reporters:["progress","clear-text","json"]`; `coverageAnalysis:"perTest"`; `tempDirName:".stryker-tmp"`; `cleanTempDir:true`; `vitest:{related:false,configFile:...}`; `jsonReporter:{fileName:"coverage/mutation/<id>.json"}`; no thresholds/incremental. Run `pnpm exec stryker run <configPath>`; exit propagation: nonzero spawn/signal/exit2 → exit 2, other nonzero → exit 1.
    - `coverage`: run vitest via `spawnSync(pnpm, ["exec","vitest","run","--coverage","--project","unit","--project","integration","--project","client-unit","--project","client-dom","--project","shared-mutation"])`; exit its result/exit2 on missing summary; ensure `coverage/coverage-summary.json` exists.
    - `measure`: run `node ci/runner.mjs local --all` (exit 2 on spawn/signal; exit 1 if a check failed), then `pnpm test:contract` (bundle tests in the root contract project; package tests do not reliably cover it), then `coverage`; abort on first failure and return its code. Print summary. This command is used inside quality workflow measure job.
    - `report --coverage <path> --mutation-dir <dir> --measure-result <result> --mutation-result <result> [--report-file quality-report.md] [--status-file quality-status.json]`: read policy; if upstream results not `"success"` add fault problems; if coverage summary missing add fault problem; recursively find `*.json` under mutation-dir, use basename as shard id; if any expected shard report missing add fault problem; if no faults and upstream success → evaluate floors (code 0/1); always write report file (with problems/fault diagnostics) and status JSON `{code, problems}`; append report to `GITHUB_STEP_SUMMARY` if set; print report; exit code. Missing coverage or shard reports → exit 2.
    - `publish-issue --body-file <file>`: if `gh` env `GH_TOKEN` present, find open issue with title `chore(quality): 质量棘轮未达标` (`gh issue list --state open --search "in:title \"...\"" --json number`) then comment with body, else create issue; log warning on gh failure; exit 0.
- `vitest.config.ts` rewrite: import `PACKAGE_LAYERS`, `ROOT_LAYERS`, `LAYER_RUNTIME` from `./ci/test-layers.mjs` and `quality` from `./ci/policy.json` with `{ type: "json" }`; projects = package layers with include `packages/*/${glob}`, root layers with include glob directly, environment/timeouts from runtime map, project alias `bundle → contract`; coverage = provider istanbul, include/exclude from `policy.quality.coverage`, reporters as before, reportsDirectory `coverage`; **no thresholds** (per-unit floors enforced by quality.mjs); remove old comments/logic referencing mutation topology/coverage config.

- [ ] **Step 1: Write failing tests in `ci/test/quality.test.mjs`**

- `deriveShards` on real repo:
  - returns ≥ 8 shards; ids unique; every shard has ≥1 mutateFiles; every non-excluded `src` file of each quality package appears in exactly one shard; files matching `**/interface.ts`, `**/deps.ts`, `packages/dsh-provider-usage/src/server/adapters/*.mjs` appear in none; `shared-client` or shared buckets exist; `dsh-plugins-all` absent.
  - each package shard testInclude includes its 4 layer globs; shared shards include `shared/test/**/*.mutation.test.ts`.
- `scoreCoverage` with fixture summary JSON (two files in `packages/dsh-notifier/src`, one in `shared/`): exact percentages; throws if a unit has no files/summary missing.
- `scoreMutationReports` with fixture Stryker reports `{files:{"a.ts":{mutants:[{status:"Killed"},...]}}}`: killed=2, timeout=1, survived=1, noCoverage=3 → score `(2+1)/(2+1+1)*100 = 75.00`; missing shard report throws.
- `evaluateQuality`: rows equal floors → code 0; lower mutation or coverage → code 1 with unit/metric in problems; missing data → code 2.
- `buildStrykerConfig`: fields per interface; mutate list contains shard files followed by policy exclude patterns with `!`; no `incremental`/`thresholds` fields.
- `buildReport` includes header, each unit name, floor values, and no emoji; problems section present when non-empty.
- `publish-issue` not unit tested (spawns gh); test `buildReport` only.
- CLI `plan`: spawn `node ci/quality.mjs plan` exit 0, stdout lists shard ids; with temp `GITHUB_OUTPUT` file writes `shards=...` valid JSON.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test ci/test/quality.test.mjs`
Expected: FAIL module-not-found.

- [ ] **Step 3: Implement `ci/test-layers.mjs`, `ci/quality.mjs`, and rewrite `vitest.config.ts`**

Use existing `readFileSync`/`globSync`/`matchesGlob`; call `qualityUnits(root)` from `plan.mjs` for the unit list. Generated Stryker/vitest configs written under `coverage/stryker/` created with `mkdirSync(...,{recursive:true})`. Keep `quality.mjs` helper functions exported; CLI guarded by direct-execution check. Exit-code mapping uses same 0/1/2 rules as runner (exit 2 on spawn error/signal/missing output).

- [ ] **Step 4: Run unit tests and planning command**

Run: `node --test ci/test/quality.test.mjs` → PASS.
Run: `node ci/quality.mjs plan` → exit 0, prints shard list; `node ci/quality.mjs plan --github-output` with `GITHUB_OUTPUT=/tmp/opencode/gi-out` writes one `shards=` line.
Do not run full mutation locally yet.

- [ ] **Step 5: Commit**

```bash
git add ci/test-layers.mjs ci/quality.mjs ci/test/quality.test.mjs vitest.config.ts
git commit -m "feat(ci): add quality sharding, scoring and reporting"
```

---

### Task 9: Thin workflows (`ci.yml`, `quality.yml`, `release.yml`)

**Files:**
- Modify: `.github/workflows/ci.yml` (full rewrite)
- Create: `.github/workflows/quality.yml`
- Modify: `.github/workflows/release.yml` (remove observe precheck/override; call quality; drop old gate steps)
- Delete: `.github/workflows/observe.yml`, `.github/workflows/baseline-overlay.yml`, `.github/workflows/health-report.yml`

**Interfaces:**
- Consumes: CLI commands from Task 3 (`runner plan/run`), Task 8 (`quality plan/shard/measure/report/publish-issue`).
- Produces: required status check job name `CI Gate`; reusable workflow `quality.yml` with triggers `schedule` (`cron: "0 20 * * *"`), `workflow_dispatch`, `workflow_call`.

**`ci.yml` structure:**
- `on`: `pull_request` types `[opened, synchronize, reopened, labeled, unlabeled]`; `push` branches `[main]`; `permissions: {contents: read}`; `concurrency: {group: "ci-${{ github.event.pull_request.number || github.ref }}", cancel-in-progress: true}`.
- `plan` job (timeout 5m): checkout fetch-depth 0; setup-node node 24 with `package-manager-cache: false`; step `base` (id `base`) shell:
  ```bash
  if [ "$EVENT" = "pull_request" ]; then base="origin/$PR_BASE"; else base="$PUSH_BEFORE"; fi
  echo "base=$base" >> "$GITHUB_OUTPUT"
  ```
  step `plan` (id `plan`): env `EVENT: ${{ github.event_name }}`, `PR_BASE: ${{ github.base_ref }}`, `PUSH_BEFORE: ${{ github.event.before }}`, `PR_LABELS: ${{ toJson(github.event.pull_request.labels.*.name) }}`; run `node ci/runner.mjs plan --event "${{ github.event_name == 'pull_request' && 'pr' || 'push' }}" --base "${{ steps.base.outputs.base }}" --github-output` (labels come from `PR_LABELS`; `--labels` is optional and only needed for tests/manual runs). Outputs: `units: ${{ steps.plan.outputs.units }}`, `base: ${{ steps.base.outputs.base }}`.
- `package` job (needs plan, matrix unit fromJSON, max-parallel not needed; fail-fast false; timeout 10m): checkout/setup pnpm/setup node cache pnpm/install/`node ci/runner.mjs run --job package --unit "${{ matrix.unit }}" --event ... --base "${{ needs.plan.outputs.base }}"`; every setup/run step guarded `if: matrix.unit != '__noop__'`; job succeed for sentinel.
- `static` job (needs plan, timeout 10m): checkout/setup pnpm/setup node cache pnpm/install/`node ci/runner.mjs run --job static --event ... --base "${{ needs.plan.outputs.base }}"`.
- `gate` job: name `CI Gate`, needs `[plan, package, static]`, `if: always()`, timeout 5m, no checkout: env results; bash checks each equals `success` else prints `::error::` with results and exits 1.
- Use pinned actions IDs from current workflows (checkout `fbc6f399...`, setup-node `a0853c24...`, pnpm/action-setup `a8198c4b...`).
- `quality.yml`:
  - top-level `permissions: {contents: read, issues: write}`; `concurrency: {group: "quality-${{ github.ref }}", cancel-in-progress: false}`.
  - `plan` job: checkout; setup-node node24 `package-manager-cache:false`; run `node ci/quality.mjs plan --github-output` id `shards`; output `shards`.
  - `measure` job (needs plan, timeout 45m): checkout; setup pnpm/node cache; install; run `node ci/quality.mjs measure`; upload artifact `coverage-summary` path `coverage/coverage-summary.json` with `if: always()` and `if-no-files-found: warn`.
  - `mutation` job (needs plan, matrix `shard: fromJSON(needs.plan.outputs.shards)`, max-parallel 8, fail-fast false, timeout `${{ matrix.shard.timeoutMinutes }}`): checkout; setup pnpm/node cache; install; run `node ci/quality.mjs shard --id "${{ matrix.shard.id }}"`; upload artifact `mutation-${{ matrix.shard.id }}` path `coverage/mutation/${{ matrix.shard.id }}.json`, `if: always()`, `if-no-files-found: error`.
  - `report` job (needs `[plan, measure, mutation]`, `if: always()`, timeout 10m): checkout; setup-node node24 cache false; download artifact `coverage-summary` path `coverage/` `continue-on-error: true`; download artifacts pattern `mutation-*` path `coverage/mutation-artifacts` `continue-on-error: true`; run `node ci/quality.mjs report --coverage coverage/coverage-summary.json --mutation-dir coverage/mutation-artifacts --measure-result "${{ needs.measure.result }}" --mutation-result "${{ needs.mutation.result }}" --report-file quality-report.md --status-file quality-status.json`; step `if: always()` publish issue: only when `quality-status.json` exists and its `.code != 0` run `node ci/quality.mjs publish-issue --body-file quality-report.md` with `GH_TOKEN: ${{ github.token }}` (use node to read status; no jq dependency assumption).
  - `quality.yml` must be callable (`workflow_call`); its jobs use only standard actions and repo scripts.
- **`release.yml` changes:**
  - keep `on.push.tags: ['v*']` and `workflow_dispatch` with only `allow_auto_notes` input (delete `skip_observe_check`).
  - top-level permissions: `{contents: write, issues: write}` (remove `actions: read`; add issues write for quality issue).
  - delete `observe-precheck` job entirely and references.
  - add `ref-guard` job (runs-on ubuntu-latest, timeout 5m): step fails with `::error::` when `!startsWith(github.ref, 'refs/tags/v')`; this replaces the removed precheck's ref guard so a branch dispatch cannot be green.
  - add before publish:
    ```yaml
    quality:
      uses: ./.github/workflows/quality.yml
      permissions:
        contents: read
        issues: write
    ```
  - publish job: `needs: [ref-guard, quality]`; keep tag guard; keep checkout/setup pnpm/setup node/install; keep `Verify versions`; keep `Build`; delete `Contract`, all `Verify dir imports`, `Export surface snapshot`, `Verify shared fan-in`, `Tests`, `Client contract tests`, `Pack check`, `Npm layout`, `Aggregate check`, `Docs check`, `Baseline evidence` steps (quality workflow's measure job runs gate checks + tests; publish job rebuilds after verify-version); keep `Collect release evidence`, `Require release notes`, `Publish to npm`, release-notes steps, Upload evidence. Update comments to remove observe/override wording.
- Delete old workflow files listed in Files.
- Verify YAML parses: `node -e "import('yaml').then(({parse})=>...)"` for all `.github/workflows/*.yml`; verify no `skip_observe_check`, `--soft`, `gate:full`, old scripts paths remain in workflows (`grep`).

- [ ] **Step 1: Write workflow YAML (no unit tests required; verify by parse + grep + dry-run plan command)**

- [ ] **Step 2: Parse all workflow files**

Run: `node -e 'import("yaml").then(({parse})=>{const fs=require("node:fs");for(const f of fs.readdirSync(".github/workflows")){parse(fs.readFileSync(".github/workflows/"+f,"utf8"));console.log("ok",f)}})'`
Expected: all parse, only `ci.yml`, `quality.yml`, `release.yml` remain.

- [ ] **Step 3: Verify commands referenced by workflows exist**

Run: `node ci/runner.mjs plan --event push --base "$(git rev-parse HEAD~1)" --github-output` with `GITHUB_OUTPUT` temp file; expect exit 0 and `units=` line. Run `node ci/quality.mjs plan`; expect exit 0. Grep for removed paths: `git grep -nE 'skip_observe_check|--soft|gate:full|scripts/gate/|scripts/ci/|observe-precheck' -- .github/workflows` → no output.

- [ ] **Step 4: Commit**

```bash
git add .github/workflows
git commit -m "ci: replace legacy workflows with thin gate and quality workflows"
```

---

### Task 10: Clean up lint tooling and existing exemptions

**Files:**
- Modify: `tools/lint/eslint.config.js`, `tools/lint/bin/lint.mjs`
- Delete: `eslint-suppressions.json`, `tools/lint/fixtures/**`, `scripts/data/gauntlet.config.json`
- Modify: `packages/dsh-provider-usage/src/server/execute/runner.ts` (fold 2 module-level `let` counters into an object)
- Modify: tests referencing retired gate data: `packages/dsh-provider-usage/test/integration/{aggregate,collect,data-routes,history,report-routes,ui-routes,registry,adapters}/composition-root.test.ts` (remove reads/assertions of `scripts/data/mutation-topology.json` and `stryker.conf.d/*`; keep product/source assertions)
- Optional comments-only updates where they mislead (e.g., `packages/dsh-mcp-manager/test/client-unit/core-i18n.test.ts`, provider-usage `deps.ts` comments) — not required for tests.
- Test: existing lint/build/tests verification (no new test file; Task 4 source-rules + existing package tests validate).

**Interfaces:**
- `tools/lint/eslint.config.js` reads `ci/policy.json` with `readFileSync`/`JSON.parse` or JSON import; reads `quality.global.complexity.cyclomatic/cognitive` for complexity rules, validates they are positive integers (throw/fail-closed if missing); remove `shapeRules` (`max-lines`, `max-lines-per-function`, `max-depth`) from config and remove their constants; keep `sonarjs/deprecation` rule; keep existing ignores.
- `tools/lint/bin/lint.mjs`: read `quality.global.lintWarnings` from `ci/policy.json` as the warning budget (0); remove all suppression-file handling (`--suppressions`, `applySuppressions`, `suppressionsLocation`, `loadSuppressionBaseline`, pruning messages); keep Node API invocation and error/warning exit logic; cwd root; fail-closed if policy unreadable.
- `runner.ts`: replace module-level `let indexCacheHits = 0; let indexCacheMisses = 0;` with fields on `indexCache` (e.g. `{ entries: new Map<string, IndexCacheEntry>(), hits: 0, misses: 0 }`), update all reads/writes and `__clearReportIndexCacheForTests` to reset counts/entries; no behavior change; package tests must pass.

- [ ] **Step 1: Run existing checks to record baseline failures before edits**

Run: `pnpm lint` (expected currently passes with old config); run `node ci/checks/source-rules.mjs` (expected shows 2 runner.ts violations per Task 4).

- [ ] **Step 2: Implement lint config/tool changes and delete suppression artifacts**

Remove shape/legacy suppression code; delete `eslint-suppressions.json`, `tools/lint/fixtures/`, `scripts/data/gauntlet.config.json`. Ensure no references remain in `tools/lint` or scripts (`grep -rn 'gauntlet.config\|eslint-suppressions\|shapeRules' tools/lint .github package.json scripts/gate` — scripts/gate deleted later; at least tools/lint clean).

- [ ] **Step 3: Fix `runner.ts` module state and update obsolete provider tests**

Edit `runner.ts` lines ~55-65 and usages; run `node ci/checks/source-rules.mjs` → expect exit 0. In each listed composition-root test, delete the `topologySrc`/`strykerRoutesSrc`/`strykerConfSrc` reads and the assertions that compare against them; keep all behavioral assertions (the files' `containsAny`, assembly, etc.). Remove unused helper imports if TypeScript/lint complains.

- [ ] **Step 4: Run lint, format check, package tests for affected packages, and source rules**

Run:
```bash
pnpm lint
pnpm format:check
pnpm typecheck
pnpm --filter ./packages/dsh-provider-usage test
pnpm --filter ./packages/dsh-notifier test
node ci/checks/source-rules.mjs
```
Expected: all exit 0. (If `products` tests fail due to other references to deleted data, fix them in Task 11 cleanup and rerun.)

- [ ] **Step 5: Commit**

```bash
git add tools/lint eslint-suppressions.json tools/lint/fixtures scripts/data/gauntlet.config.json packages/dsh-provider-usage/src/server/execute/runner.ts packages/dsh-provider-usage/test/integration packages/dsh-notifier/test/integration/consumer-types.test.ts
git commit -m "chore(ci): remove lint suppressions and obsolete gate data references"
```

---

### Task 11: Delete legacy gate infrastructure; rewrite docs and scripts

**Files:**
- Delete: `scripts/gate/**`, `scripts/ci/**`, all `scripts/test/*` except `scripts/test/run-vitest.mjs`
- Delete: `stryker.conf.d/**`, `vitest.stryker.d/**`
- Delete old gate data in `scripts/data/`: `ci-face-registry.json`, `ci-ism-samples.json`, `coverage.config.json`, `dir-imports-baseline.json`, `dsh-*-export-faces.json`, `dsh-*-export-surface.json` (moved), `export-entry-alias.json`, `gate-exemptions.json`, `gate-scope-registry.json`, `gate-wiring-exceptions.json`, `mutation-segment-ledger.json`, `mutation-topology.json`, `threshold-registry.json`; keep product data `plugins-manifest.json`, `vendored-binaries.json`, `plugin-row-migration.json` only if still referenced (`grep`).
- Delete `scripts/release/observe-precheck.mjs`, `scripts/release/baseline-staleness.mjs`, `scripts/release/health-report-body.mjs`; keep `verify-version.ts`, `publish-if-missing.ts`, `collect-tgz-evidence.mjs`.
- Delete `scripts/maintenance/upstream-contract-warn.mjs`, `scripts/maintenance/scan-actions-concurrency.mjs` if unreferenced; keep `migrate-plugin-rows.mjs`, `repair-mcp-catalog-sessions.mjs`, `sync-catalog-peers.ts` and their libs.
- Delete `docs/GATE.md`, `docs/mutation-speedup-methodology.md`, `docs/mutation-testing-optimization-guide.md`; create `docs/ci.md`; update `AGENTS.md` gate section and any links/commands in README/docs/skills that point to deleted paths/commands (not historical release notes).
- Modify root `package.json` scripts to final set:
  ```json
  {
    "aggregate:check": "node ci/checks/aggregate.mjs --check",
    "build": "pnpm -r --filter !dsh-plugin-hub build",
    "catalog:sync-peers": "node scripts/maintenance/sync-catalog-peers.ts",
    "check": "node ci/runner.mjs local",
    "check:all": "node ci/runner.mjs local --all",
    "check:pr": "node ci/runner.mjs local --scope pr",
    "cov": "node ci/quality.mjs coverage",
    "docs:check": "node ci/checks/docs.mjs",
    "format": "prettier --write .",
    "format:check": "prettier --check .",
    "lint": "node tools/lint/bin/lint.mjs",
    "migrate:plugin-rows": "node scripts/maintenance/migrate-plugin-rows.mjs",
    "prepare": "lefthook install",
    "quality": "node ci/quality.mjs measure",
    "repair:mcp-catalog": "node scripts/maintenance/repair-mcp-catalog-sessions.mjs",
    "test": "pnpm -r --filter !dsh-plugin-hub test",
    "test:contract": "vitest run --project contract",
    "typecheck": "pnpm -r --if-present run typecheck"
  }
  ```
  Keep lint-staged config; delete old gate:* / contract / pack:check / stryker:* / test:scripts / test:src-tests / typecheck:scripts / verify:* scripts.
- Delete `scripts/lib` files only imported by deleted code; verify with a grep loop after deletion and remove orphan gate-lib files (`exemption-gate.ts`, `exemption-kind.ts`, `exemption-ratchet.ts`, `gate-baseline.mjs`, `gate-endpoints.mjs`, `gate-scope-registry.ts`, `export-faces-lib.ts`, `threshold-registry.mjs`, `mutation-ledger-lib.mjs`, `mutation-report-lib.mjs`, `gate-exit.mjs` if no remaining importer, etc.). Use `rg`/`grep -R` to identify importers; do not delete libs used by `scripts/build/**`, `scripts/release/**`, `scripts/maintenance/**`, or `packages/**` tests.
- `docs/ci.md` (≤ 80 lines): four moments table (local/PR/quality/release), commands (`pnpm check`, `check:pr`, `check:all`, `quality`), manifest/policy explanation, exit-code tri-state semantics, quality nightly/dispatch/release triggers and report issue title; relative links only to existing files.
- Update `AGENTS.md` gate section to point to `docs/ci.md` and list commands; remove references to old `gate:changed/gate:pr/gate:full`, GATE.md, mutation baseline, exemption ledger, prose counts, `threshold-registry`; keep repo non-goal/test discipline/version rules untouched unless referencing deleted files; update README/docs/skills broken links and removed command references found by `node ci/checks/docs.mjs` and `git grep -nE 'gate:changed|gate:pr|gate:full|scripts/gate|scripts/ci|stryker.conf.d|vitest.stryker.d|eslint-suppressions|coverage.config.json|gauntlet.config.json|mutation-topology' -- . ':!docs/release-notes/**' ':!docs/archive/**'` to new equivalents where active.
- `.prettierignore`: remove `stryker.conf.d/` and `vitest.stryker.d/` entries (deleted); keep `scripts/data/*-export-surface.json` replaced with `packages/*/export-surface.json`; remove docs ignore? keep docs/md ignore existing. Update comment.
- `.gitignore`: ensure `coverage/` etc unchanged; add `coverage/stryker/` is under coverage already ignored.

- [ ] **Step 1: One-time protection reconciliation, then delete old files/directories and prune orphan libs**

Before deleting, record (in the PR body, not a committed ledger) how each old `scripts/gate/**` family is disposed: mapped to the new manifest/quality (`docs`, `source-rules`, `export-surface`, `package-artifacts`, `aggregate`, package build/test/typecheck, quality coverage/mutation), or intentionally retired because the project no longer does large refactors (`verify-dir-imports`, `verify-host-seams`, `verify-provider-usage-shape`, `verify-shared-fanin`, `plugin-locale`, vendored-binaries(empty), contract/pack/npm-layout superseded by build/test/typecheck/artifacts + publish, CRAP, mutation baseline/observe/overlay helpers, threshold/wiring/prose/scope/face registries).
Then use `rm -rf` only on exact paths listed; for `scripts/lib` list files and grep importers before deleting each; keep any file still imported by remaining repo code.

- [ ] **Step 2: Rewrite package scripts, `.prettierignore`, docs, AGENTS**

Edit `package.json` scripts to final set; write `docs/ci.md`; update AGENTS section; remove old docs; run `node ci/checks/docs.mjs` and fix any newly reported broken links (only active docs) or update links to new paths.

- [ ] **Step 3: Verify no dangling references to retired infrastructure in active code/workflows**

Run:
```bash
git grep -nE 'scripts/gate/|scripts/ci/|stryker\.conf\.d|vitest\.stryker\.d|eslint-suppressions|coverage\.config\.json|gauntlet\.config\.json|mutation-topology|threshold-registry|gate-exemptions|gate:changed|gate:full|scripts/test/' -- . ':!docs/release-notes/**' ':!docs/archive/**' ':!packages/*/docs/**'
```
Expected: only historical docs/archive/release-notes entries or comments intentionally left (report any active references found and update them).
Run: `git status --porcelain` → only expected deletions/mods/new files (no stray coverage files).

- [ ] **Step 4: Run docs check and YAML parse**

Run: `node ci/checks/docs.mjs` → exit 0; `node -e 'import("yaml").then(...parse workflows...)'` → all 3 workflow files parse.

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "chore(ci): delete legacy gate infrastructure and document new CI"
```

---

### Task 12: Bootstrap floors and full verification

**Files:**
- Modify: `ci/policy.json` (fill coverage floors from local coverage measurement; verify mutation anchors)
- Test: all `ci/test/*.test.mjs` + repo checks

- [ ] **Step 1: Reinstall/build if needed and run CI unit tests**

Run:
```bash
pnpm install --frozen-lockfile
node --test ci/test/*.test.mjs
```
Expected: all tests PASS.

- [ ] **Step 2: Run the full local gate, static checks, and coverage measurement**

Run:
```bash
node ci/runner.mjs local --all
pnpm cov
```
Expected: `local --all` exits 0 (package build/test/typecheck/export-surface/artifacts + lint/format/source-rules/aggregate/docs/ci-self-test). `pnpm cov` exits 0 and writes `coverage/coverage-summary.json`.

- [ ] **Step 3: Compute per-unit coverage percentages and update `ci/policy.json` floors**

Run a one-off Node command using `scoreCoverage` from `ci/quality.mjs` (or read `coverage/coverage-summary.json`) to print per-unit lines/branches/functions/statements percentages. Set each package unit's coverage floors in `ci/policy.json` to the integer floor of the measured percentage (e.g., 79.7 → 79) while keeping mutation floors as initialized (anchors 92/74/71 for existing packages, 0 for shared/verify-isolated pending first full nightly; if the first nightly run reports a lower score for an existing package, adjust that floor to the measured value once in a documented bootstrap PR). Run `node --test ci/test/policy.test.mjs` and `node ci/runner.mjs plan --event pr --base origin/main --labels '["approved"]' --json` (should exit 0; the approved label only stands in for the maintenance PR approval that will exist on the real PR).

- [ ] **Step 4: Verify quality planning, report paths, and clean status**

Run:
```bash
node ci/quality.mjs plan
node ci/checks/export-surface.mjs
node ci/checks/package-artifacts.mjs
node ci/checks/aggregate.mjs --check
node ci/checks/source-rules.mjs
node ci/checks/docs.mjs
pnpm lint && pnpm format:check
# protected paths changed on this branch: PR without approved must fail 1; push skips approval and passes
node ci/runner.mjs plan --event pr --base origin/main --labels '[]' --json; test $? -eq 1
node ci/runner.mjs plan --event push --base origin/main --json
git status --porcelain
```
Expected: all checks exit 0; the PR plan without `approved` exits 1 (red-line on `ci/**`), the push plan exits 0; `git status --porcelain` shows only the files this work is expected to change; no untracked runtime files outside ignored `coverage/`.

- [ ] **Step 5: Commit and note cutover actions**

```bash
git add ci/policy.json
git commit -m "chore(ci): record initial measured quality floors"
```

Hand-off note for maintainer (not committed):
- Open PR with proposal in body; add `approved` label (protected `ci/**` + `.github/**` paths).
- In GitHub branch protection, set required status check to the new job name `CI Gate`; disable/delete old required check and old workflows (`Observe (nightly)`, `Baseline Mutation Overlay`, `Health Report` already deleted from repo).
- After merge, trigger `Quality` once via `workflow_dispatch` (or wait for nightly) and confirm shard reports and report issue behavior; adjust the 3 mutation anchor floors once if first full quality measurement differs.
