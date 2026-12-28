import { appendFileSync, readFileSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { CHECKS } from "./manifest.mjs";
import { childEnv } from "./env.mjs";
import { computePlan, discoverUnits, qualityUnits } from "./plan.mjs";
import { resolvePnpmInvocation } from "./pnpm.mjs";
import { comparePolicy, redLineProblems } from "./policy-compare.mjs";

const NOOP_UNIT = "__noop__";
const PLAN_FLAGS = {
  values: new Set(["event", "base", "labels"]),
  booleans: new Set(["github-output", "json"]),
};
const RUN_FLAGS = {
  values: new Set(["job", "unit", "event", "base"]),
  booleans: new Set(),
};
const LOCAL_FLAGS = {
  values: new Set(["scope"]),
  booleans: new Set(["all"]),
};

class CliError extends Error {
  constructor(message) {
    super(message);
    this.name = "CliError";
  }
}

function nullFaultDetail(res) {
  const err = res?.error;
  const parts = [err?.code, err?.message].filter((part) => part !== undefined).map(String);
  if (res?.signal) parts.push(`signal ${res.signal}`);
  if (parts.length === 0 && err) parts.push(String(err));
  return parts.length > 0 ? parts.join(": ") : "no exit status (unknown gate fault)";
}

export function classifyResult(res) {
  const status = res?.status;
  if (status === 0) return { code: 0, verdict: "PASS", detail: "exit 0" };
  if (status === 1) return { code: 1, verdict: "FAIL", detail: "exit 1" };
  if (status === 2) return { code: 2, verdict: "GATE-FAULT", detail: "子门禁 exit 2" };
  if (status === null || status === undefined) {
    return { code: 2, verdict: "GATE-FAULT", detail: nullFaultDetail(res) };
  }
  return { code: 2, verdict: "GATE-FAULT", detail: `unexpected exit ${status}` };
}

export function expandCommand(command, unit) {
  const unitPath = unit?.path ?? "";
  const unitName = unit?.name ?? "";
  return command.map((token) =>
    String(token).replaceAll("{path}", unitPath).replaceAll("{name}", unitName),
  );
}

export function githubUnitsOutput(units) {
  if (!Array.isArray(units) || units.length === 0) return '["__noop__"]';
  return JSON.stringify(units);
}

function verdictFor(code) {
  if (code === 0) return "PASS";
  if (code === 1) return "FAIL";
  return "GATE-FAULT";
}

function mergeCodes(codes) {
  if (codes.some((code) => code === 2)) return 2;
  if (codes.some((code) => code === 1)) return 1;
  return 0;
}

function formatDuration(ms) {
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function describeGitResult(res) {
  if (res?.error) {
    const parts = [res.error.code, res.error.message].filter(Boolean);
    return parts.length > 0 ? parts.join(": ") : String(res.error);
  }
  if (res?.signal) return `signal ${res.signal}`;
  if (typeof res?.status === "number") return `exit ${res.status}`;
  return "unknown failure";
}

function gitFailure(prefix, res) {
  const stderr = (res?.stderr ?? "").trim();
  const detail = describeGitResult(res);
  return stderr ? `${prefix}: ${detail} (${stderr})` : `${prefix}: ${detail}`;
}

function spawnGit(args) {
  return spawnSync("git", args, {
    encoding: "utf8",
    env: childEnv(),
    maxBuffer: 32 * 1024 * 1024,
  });
}

function gitOrThrow(args, prefix) {
  const res = spawnGit(args);
  if (res.error || res.signal || res.status !== 0) {
    throw new CliError(gitFailure(prefix, res));
  }
  return res;
}

function splitOutputLines(output) {
  return String(output ?? "")
    .split(/\r?\n/)
    .filter((line) => line.length > 0);
}

function validateCommitRef(base) {
  const res = spawnGit(["rev-parse", `${base}^{commit}`]);
  if (res.error || res.signal || res.status !== 0) {
    throw new CliError(gitFailure(`无法解析 diff 基准: ${base}`, res));
  }
}

function resolveMergeBase(base) {
  const res = spawnGit(["merge-base", base, "HEAD"]);
  const mergeBase = String(res.stdout ?? "").trim();
  if (res.error || res.signal || res.status !== 0 || !mergeBase) {
    throw new CliError(gitFailure(`无法解析 diff 基准: merge-base ${base} HEAD`, res));
  }
  return mergeBase;
}

function resolveRangeBase(event, base) {
  if (event === "pr") {
    const mergeBase = resolveMergeBase(base);
    validateCommitRef(base);
    return mergeBase;
  }
  validateCommitRef(base);
  return base;
}

function readDiffNames(diffArgs, prefix) {
  const res = gitOrThrow(diffArgs, prefix);
  return splitOutputLines(res.stdout);
}

function readUntrackedFiles() {
  const res = gitOrThrow(["ls-files", "--others", "--exclude-standard"], "无法读取未跟踪文件列表");
  return splitOutputLines(res.stdout);
}

function mergeFileLists(...lists) {
  const seen = new Set();
  const result = [];
  for (const list of lists) {
    for (const file of list) {
      if (seen.has(file)) continue;
      seen.add(file);
      result.push(file);
    }
  }
  return result;
}

function resolveRangeFiles(event, base, includeUntracked) {
  const diffBase = resolveRangeBase(event, base);
  const files = readDiffNames(
    ["diff", "--name-only", "--diff-filter=ACMRDT", diffBase],
    "无法读取 diff 文件列表",
  );
  return includeUntracked ? mergeFileLists(files, readUntrackedFiles()) : files;
}

function resolveWorktreeFiles() {
  validateCommitRef("HEAD");
  const files = readDiffNames(["diff", "--name-only", "HEAD"], "无法读取 worktree diff 文件列表");
  return mergeFileLists(files, readUntrackedFiles());
}

function parsePolicyJson(text, label) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new CliError(`无法解析 ${label}: ${err.message}`);
  }
  if (parsed === null) throw new CliError(`无法解析 ${label}: policy must be a JSON object`);
  return parsed;
}

function confirmAbsentBasePolicy(base, spec, probe) {
  const ls = spawnGit(["ls-tree", base, "--", "ci/policy.json"]);
  if (ls.error || ls.signal || ls.status !== 0) {
    throw new CliError(gitFailure(`无法读取 base policy (${spec})`, ls));
  }
  if (String(ls.stdout ?? "").trim() === "") return null;
  throw new CliError(gitFailure(`无法读取 base policy (${spec})`, probe));
}

function readBasePolicy(base) {
  const spec = `${base}:ci/policy.json`;
  const probe = spawnGit(["cat-file", "-e", spec]);
  if (probe.error || probe.signal) {
    throw new CliError(gitFailure(`无法读取 base policy (${spec})`, probe));
  }
  if (probe.status !== 0) return confirmAbsentBasePolicy(base, spec, probe);
  const shown = gitOrThrow(["show", spec], `无法读取 base policy (${spec})`);
  return parsePolicyJson(shown.stdout, `base policy (${spec})`);
}

function readHeadPolicy(root) {
  const file = path.join(root, "ci", "policy.json");
  let content;
  try {
    content = readFileSync(file, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw new CliError(`无法读取 head policy (${file}): ${err.message}`);
  }
  return parsePolicyJson(content, `head policy (${file})`);
}

function evaluatePolicy({ base, root, log }) {
  const basePolicy = readBasePolicy(base);
  const headPolicy = readHeadPolicy(root);
  const result = comparePolicy(basePolicy, headPolicy, qualityUnits(root));
  for (const notice of result.notices ?? []) log(`notice: ${notice}`);
  for (const problem of result.problems ?? []) log(`policy: ${problem}`);
  return { code: result.code, headPolicy };
}

function parseLabels(raw) {
  if (raw === undefined || raw === null) return [];
  const text = String(raw).trim();
  if (text === "") return [];
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new CliError(`无法解析 labels JSON: ${err.message}`);
  }
  if (parsed === null) return [];
  if (!Array.isArray(parsed) || !parsed.every((label) => typeof label === "string")) {
    throw new CliError("labels must be a JSON array of strings");
  }
  return parsed;
}

function readLabels(options) {
  const raw = options.labels !== undefined ? options.labels : process.env.PR_LABELS;
  return parseLabels(raw);
}

function printPlanSummary(plan, log) {
  log(`plan event: ${plan.event}`);
  log(`units: ${plan.units.length > 0 ? plan.units.join(", ") : "(none)"}`);
  const { code, docs, ci, policy } = plan.categories;
  log(`categories: code=${code} docs=${docs} ci=${ci} policy=${policy}`);
  log(`jobs.package: ${checkIds(plan.jobs.package)}`);
  log(`jobs.static: ${checkIds(plan.jobs.static)}`);
}

function checkIds(checks) {
  return checks.length > 0 ? checks.map((check) => check.id).join(", ") : "(none)";
}

function writeGithubUnits(plan) {
  const outputFile = process.env.GITHUB_OUTPUT;
  if (!outputFile) return;
  try {
    appendFileSync(outputFile, `units=${githubUnitsOutput(plan.units)}\n`, "utf8");
  } catch (err) {
    throw new CliError(`无法写入 GITHUB_OUTPUT: ${err.message}`);
  }
}

function evaluateRedLine(files, labels, headPolicy, log) {
  if (headPolicy === null) return 0;
  const problems = redLineProblems(files, labels, headPolicy.protectedPaths);
  for (const problem of problems) log(`red-line: ${problem}`);
  return problems.length > 0 ? 1 : 0;
}

function planCommand(options) {
  const event = readEvent(options);
  const base = requireOption(options, "base");
  const json = Boolean(options.json);
  const log = json ? (line) => console.error(line) : (line) => console.log(line);
  const labels = event === "pr" ? readLabels(options) : [];
  const root = process.cwd();
  const files = resolveRangeFiles(event, base, false);
  const plan = computePlan({ event, files, units: discoverUnits(root) });
  const policy = evaluatePolicy({ base, root, log });
  const codes = [policy.code];
  if (event === "pr") {
    codes.push(evaluateRedLine(files, labels, policy.headPolicy, log));
  } else {
    log("notice: push event skips red-line approval");
  }
  if (options["github-output"]) writeGithubUnits(plan);
  const code = mergeCodes(codes);
  if (json) {
    console.log(JSON.stringify(plan));
  } else {
    printPlanSummary(plan, log);
    log(`RESULT: ${verdictFor(code)}`);
  }
  return code;
}

function resolveTaskInvocation(file, args, env) {
  if (file !== "pnpm") return { file, args };
  const invocation = resolvePnpmInvocation({ env });
  return { file: invocation.command, args: [...invocation.prefixArgs, ...args] };
}

export function spawnTask(command, check, runtime = {}) {
  const [rawFile, ...rawArgs] = command;
  const timeoutMs = Number(check.timeoutSeconds) * 1000;
  const env = childEnv(runtime.env);
  const options = { stdio: runtime.stdio ?? "inherit", env };
  if (runtime.cwd !== undefined) options.cwd = runtime.cwd;
  if (runtime.encoding !== undefined) options.encoding = runtime.encoding;
  if (Number.isFinite(timeoutMs) && timeoutMs > 0) options.timeout = timeoutMs;
  try {
    const { file, args } = resolveTaskInvocation(rawFile, rawArgs, env);
    return spawnSync(file, args, options);
  } catch (err) {
    return { status: null, error: err, signal: null };
  }
}

function executeTaskList(tasks, { unit, rows }) {
  let failure = null;
  for (const check of tasks) {
    if (failure !== null) {
      rows.push({ task: check.id, duration: "-", exit: "-", verdict: "SKIP" });
      console.log(`[ci] skip ${check.id} (previous task failed)`);
      continue;
    }
    console.log(`[ci] ▶ ${check.id} ...`);
    const started = performance.now();
    const res = spawnTask(expandCommand(check.command, unit ?? {}), check);
    const durationMs = Math.round(performance.now() - started);
    const outcome = classifyResult(res);
    const durationText = formatDuration(durationMs);
    console.log(`[ci] ${check.id} ${outcome.verdict} ${durationText} (${outcome.detail})`);
    rows.push({
      task: check.id,
      duration: durationText,
      exit: typeof res?.status === "number" ? String(res.status) : "-",
      verdict: outcome.verdict,
    });
    if (outcome.code !== 0) failure = outcome;
  }
  return failure ?? { code: 0, verdict: "PASS" };
}

function appendStepSummary(rows) {
  const summaryFile = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryFile) return;
  const lines = ["", "| task | duration | exit | verdict |", "| --- | --- | --- | --- |"];
  for (const row of rows) {
    lines.push(`| ${row.task} | ${row.duration} | ${row.exit} | ${row.verdict} |`);
  }
  lines.push("");
  try {
    appendFileSync(summaryFile, `${lines.join("\n")}\n`, "utf8");
  } catch (err) {
    throw new CliError(`无法写入 GITHUB_STEP_SUMMARY: ${err.message}`);
  }
}

function noTasks(notice) {
  console.log(`[ci] notice: ${notice}`);
  appendStepSummary([]);
  console.log("RESULT: PASS");
  return 0;
}

function runPackageJob({ unitName, plan, units }) {
  const unit = units.find((candidate) => candidate.unit === unitName);
  const tasks = plan.jobs.package;
  if (!unit || !plan.units.includes(unitName) || tasks.length === 0) {
    return noTasks(`no package tasks for unit ${unitName}`);
  }
  const rows = [];
  console.log(`[ci] job package unit=${unitName}`);
  const result = executeTaskList(tasks, { unit, rows });
  appendStepSummary(rows);
  console.log(`RESULT: ${result.verdict}`);
  return result.code;
}

function runStaticTasks(tasks) {
  if (tasks.length === 0) return noTasks("no static tasks");
  const rows = [];
  console.log("[ci] job static");
  const result = executeTaskList(tasks, { unit: null, rows });
  appendStepSummary(rows);
  console.log(`RESULT: ${result.verdict}`);
  return result.code;
}

function runCommand(options) {
  const job = requireOption(options, "job");
  if (job !== "package" && job !== "static") {
    throw new CliError(`invalid --job: ${job} (expected package|static)`);
  }
  const root = process.cwd();
  if (job === "package") {
    const unitName = requireOption(options, "unit");
    if (unitName === NOOP_UNIT) return noTasks(`no package tasks for unit ${unitName}`);
    const event = readEvent(options);
    const base = requireOption(options, "base");
    const files = resolveRangeFiles(event, base, false);
    const units = discoverUnits(root);
    const plan = computePlan({ event, files, units });
    return runPackageJob({ unitName, plan, units });
  }
  const event = readEvent(options);
  const base = requireOption(options, "base");
  const files = resolveRangeFiles(event, base, false);
  const plan = computePlan({ event, files, units: discoverUnits(root) });
  return runStaticTasks(plan.jobs.static);
}

function protectedNotice(files, headPolicy) {
  if (headPolicy === null || !Array.isArray(headPolicy.protectedPaths)) return null;
  const problems = redLineProblems(files, [], headPolicy.protectedPaths);
  if (problems.length === 0) return null;
  return "notice: protected paths changed: PR requires approved label";
}

function runPlanJobs(plan, units, rows) {
  const codes = [];
  for (const unitName of plan.units) {
    const unit = units.find((candidate) => candidate.unit === unitName);
    if (!unit || plan.jobs.package.length === 0) continue;
    console.log(`[ci] job package unit=${unitName}`);
    codes.push(executeTaskList(plan.jobs.package, { unit, rows }).code);
  }
  if (plan.jobs.static.length > 0) {
    console.log("[ci] job static");
    codes.push(executeTaskList(plan.jobs.static, { unit: null, rows }).code);
  }
  return codes;
}

function resolveLocalScope(options) {
  const scope = options.scope ?? "worktree";
  if (scope !== "worktree" && scope !== "pr") {
    throw new CliError(`invalid --scope: ${scope} (expected worktree|pr)`);
  }
  if (scope === "pr") {
    return {
      base: "origin/main",
      files: resolveRangeFiles("pr", "origin/main", true),
    };
  }
  return { base: "HEAD", files: resolveWorktreeFiles() };
}

function runLocalPlan({ root, base, files }) {
  const units = discoverUnits(root);
  const plan = computePlan({ event: "pr", files, units });
  const log = (line) => console.log(line);
  const policy = evaluatePolicy({ base, root, log });
  const notice = protectedNotice(files, policy.headPolicy);
  if (notice) log(notice);
  const rows = [];
  const codes = runPlanJobs(plan, units, rows);
  const code = mergeCodes([policy.code, ...codes]);
  appendStepSummary(rows);
  console.log(`RESULT: ${verdictFor(code)}`);
  return code;
}

function buildAllPlan(units) {
  const jobs = { package: [], static: [] };
  for (const check of CHECKS) {
    if (Object.hasOwn(jobs, check.job)) jobs[check.job].push(check);
  }
  return {
    event: "local",
    units: units.map((unit) => unit.unit),
    categories: { code: true, docs: true, ci: true, policy: true },
    jobs,
  };
}

function runAllLocal(root) {
  const units = discoverUnits(root);
  const plan = buildAllPlan(units);
  const rows = [];
  const codes = runPlanJobs(plan, units, rows);
  const code = mergeCodes(codes);
  appendStepSummary(rows);
  console.log(`RESULT: ${verdictFor(code)}`);
  return code;
}

function localCommand(options) {
  const root = process.cwd();
  if (options.all) return runAllLocal(root);
  const { base, files } = resolveLocalScope(options);
  return runLocalPlan({ root, base, files });
}

function splitOptionArg(arg) {
  if (!arg.startsWith("--")) throw new CliError(`unexpected argument: ${arg}`);
  const body = arg.slice(2);
  const equals = body.indexOf("=");
  if (equals === -1) return { name: body, value: undefined };
  return { name: body.slice(0, equals), value: body.slice(equals + 1) };
}

function applyOption(options, spec, parsed, args, index) {
  const { name, value } = parsed;
  if (spec.booleans.has(name)) {
    if (value !== undefined) {
      throw new CliError(`flag --${name} does not take a value`);
    }
    options[name] = true;
    return index;
  }
  if (!spec.values.has(name)) throw new CliError(`unknown option: --${name}`);
  if (value !== undefined) {
    options[name] = value;
    return index;
  }
  const next = index + 1;
  if (next >= args.length) throw new CliError(`missing value for --${name}`);
  options[name] = args[next];
  return next;
}

function parseOptions(args, spec) {
  const options = {};
  for (let index = 0; index < args.length; index += 1) {
    const parsed = splitOptionArg(args[index]);
    index = applyOption(options, spec, parsed, args, index);
  }
  return options;
}

function requireOption(options, name) {
  const value = options[name];
  if (typeof value !== "string" || value.length === 0) {
    throw new CliError(`missing required --${name}`);
  }
  return value;
}

function readEvent(options) {
  const event = requireOption(options, "event");
  if (event !== "pr" && event !== "push") {
    throw new CliError(`invalid --event: ${event} (expected pr|push)`);
  }
  return event;
}

export function main(argv = []) {
  try {
    const [subcommand, ...args] = argv;
    if (!subcommand) throw new CliError("missing subcommand (plan|run|local)");
    if (subcommand === "plan") return planCommand(parseOptions(args, PLAN_FLAGS));
    if (subcommand === "run") return runCommand(parseOptions(args, RUN_FLAGS));
    if (subcommand === "local") return localCommand(parseOptions(args, LOCAL_FLAGS));
    throw new CliError(`unknown subcommand: ${subcommand}`);
  } catch (err) {
    if (err instanceof CliError) {
      console.error(`[ci] error: ${err.message}`);
      return 2;
    }
    console.error(`[ci] gate fault: ${err?.stack ?? String(err)}`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
