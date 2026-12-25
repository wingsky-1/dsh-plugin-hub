import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  globSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path, { matchesGlob } from "node:path";
import { pathToFileURL } from "node:url";
import { childEnv } from "./env.mjs";
import { qualityUnits } from "./plan.mjs";
import { COVERAGE_PROJECTS, PACKAGE_LAYERS, ROOT_LAYERS } from "./test-layers.mjs";

const QUALITY_SOURCE_LAYERS = ["unit", "integration", "client-unit", "client-dom"];
const SOURCE_EXTENSIONS = /\.(?:ts|tsx)$/;
const COVERAGE_METRICS = ["lines", "branches", "functions", "statements"];
const MUTATION_COUNT_FIELDS = ["killed", "timeout", "survived", "noCoverage"];
const KNOWN_MUTANT_STATUSES = new Map([
  ["killed", "killed"],
  ["timeout", "timeout"],
  ["survived", "survived"],
  ["nocoverage", "noCoverage"],
]);
// Known Stryker statuses excluded from its covered mutation score (like ignored mutants).
const INVALID_MUTANT_STATUSES = new Set(["runtimeerror", "compileerror"]);
const ISSUE_TITLE = "chore(quality): 质量棘轮未达标";
// Weighted shard planning threshold in source lines. Calibrated on this repo
// (2026-12: 50 directory buckets, 68,989 source lines, largest bucket 8,556
// lines): splitting buckets above 1,500 lines and LPT-sorting produces 74
// shards with a 2,007-line maximum (one inseparable file, the notifier client
// entry) and a ~4.5k-line predicted peak worker load at max-parallel 16.
export const MUTATION_SHARD_MAX_LINES = 1500;

class CliError extends Error {
  name = "CliError";
}

const round2 = (value) => Math.round(value * 100) / 100;
const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isExcluded = (rel, patterns) => patterns.some((pattern) => matchesGlob(rel, pattern));
const numberOrNull = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const emptyMutationCounts = () => ({ killed: 0, timeout: 0, survived: 0, noCoverage: 0 });
const loadPolicy = (root) => JSON.parse(readFileSync(path.join(root, "ci", "policy.json"), "utf8"));
const writeFileWithDirs = (file, content) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content, "utf8");
};

function addBucket(buckets, bucket, file) {
  if (bucket === null) return;
  const files = buckets.get(bucket);
  if (files) files.push(file);
  else buckets.set(bucket, [file]);
}

function mutationExcludePatterns(policy) {
  return (policy?.quality?.mutation?.exclude ?? []).filter((p) => typeof p === "string");
}

function sourceFiles(root, relDir, excludePatterns) {
  const absDir = path.join(root, relDir);
  if (!existsSync(absDir)) return [];
  return globSync("**/*", { cwd: absDir })
    .map((rel) => `${relDir}/${rel}`)
    .filter((rel) => SOURCE_EXTENSIONS.test(rel) && !isExcluded(rel, excludePatterns));
}

function packageBucketForFile(unit, rel) {
  const [first, ...rest] = rel.slice(`packages/${unit}/src/`.length).split("/");
  if (rest.length === 0) return "entry";
  if (first === "server" && rest.length >= 2) return `server-${rest[0]}`;
  return first;
}

function sharedBucketForFile(rel) {
  if (rel.startsWith("shared/client/")) return "client";
  return /^shared\/[^/]+$/.test(rel) ? "core" : null;
}

const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// Weight is the content-based source line count (newline count plus a trailing
// unterminated line). Reading file contents instead of bytes keeps the weight
// independent of encoding width and trivially reproducible on every checkout.
function sourceLineCount(root, rel) {
  const content = readFileSync(path.join(root, rel), "utf8");
  if (content.length === 0) return 0;
  let newlines = 0;
  for (let index = 0; index < content.length; index += 1) {
    if (content.charCodeAt(index) === 10) newlines += 1;
  }
  return content.endsWith("\n") ? newlines : newlines + 1;
}

function createFileWeigher(root) {
  const cache = new Map();
  return (rel) => {
    let weight = cache.get(rel);
    if (weight === undefined) {
      weight = sourceLineCount(root, rel);
      cache.set(rel, weight);
    }
    return weight;
  };
}

// Deterministic LPT assignment: sort files by (weight desc, path asc) and give
// each to the currently lightest chunk (lowest chunk index on ties). Splitting
// only happens when total weight exceeds maxLines; chunk count is the minimum
// needed to keep the average at or below maxLines.
function splitBucketFiles(files, weightOf, maxLines) {
  const sorted = [...files].sort((a, b) => weightOf(b) - weightOf(a) || compareText(a, b));
  const totalWeight = sorted.reduce((sum, file) => sum + weightOf(file), 0);
  if (totalWeight <= maxLines) return [[...files].sort()];
  const chunkCount = Math.ceil(totalWeight / maxLines);
  const chunks = Array.from({ length: chunkCount }, () => ({ files: [], weight: 0 }));
  for (const file of sorted) {
    let lightest = chunks[0];
    for (const chunk of chunks) {
      if (chunk.weight < lightest.weight) lightest = chunk;
    }
    lightest.files.push(file);
    lightest.weight += weightOf(file);
  }
  return chunks.map((chunk) => chunk.files.sort());
}

function bucketMapToShards(unit, buckets, testInclude, weightOf) {
  const shards = [];
  for (const [bucket, files] of buckets) {
    const baseId = `${unit}-${bucket}`;
    const chunks = splitBucketFiles(files, weightOf, MUTATION_SHARD_MAX_LINES);
    for (const [index, mutateFiles] of chunks.entries()) {
      shards.push({
        id: chunks.length === 1 ? baseId : `${baseId}-${index + 1}`,
        unit,
        mutateFiles,
        testInclude,
        timeoutMinutes: 45,
      });
    }
  }
  return shards;
}

function packageShardsFor(root, unit, excludePatterns, testInclude, weightOf) {
  const buckets = new Map();
  for (const rel of sourceFiles(root, `packages/${unit}/src`, excludePatterns)) {
    addBucket(buckets, packageBucketForFile(unit, rel), rel);
  }
  return bucketMapToShards(unit, buckets, testInclude, weightOf);
}

function packageTestInclude(root, unit) {
  const layers = QUALITY_SOURCE_LAYERS.map((layer) => `packages/${unit}/${PACKAGE_LAYERS[layer]}`);
  const hasLayerTests = layers.some((glob) => globSync(glob, { cwd: root }).length > 0);
  if (hasLayerTests) return layers;
  const e2e = `packages/${unit}/${PACKAGE_LAYERS.e2e}`;
  return globSync(e2e, { cwd: root }).length > 0 ? [...layers, e2e] : layers;
}

function sharedShardsFor(root, excludePatterns, packageTestIncludes, weightOf) {
  const buckets = new Map();
  for (const rel of sourceFiles(root, "shared", excludePatterns)) {
    addBucket(buckets, sharedBucketForFile(rel), rel);
  }
  const testInclude = [ROOT_LAYERS["shared-mutation"], ...packageTestIncludes];
  return bucketMapToShards("shared", buckets, testInclude, weightOf);
}

/**
 * Derive deterministic mutation shards from the repository's source files.
 *
 * Package buckets use the first directory segment under `src/` (top-level files
 * become `entry`); sources under `src/server/<domain>/...` bucket by domain as
 * `server-<domain>` while top-level server files stay in `server`. Shared
 * sources split into `core` (`shared/*.ts`) and `client` (`shared/client/**`).
 * Files excluded by policy are never mutated.
 *
 * Each file's weight is its source line count. Buckets at or below
 * MUTATION_SHARD_MAX_LINES keep their base `<unit>-<bucket>` id and are never
 * split; heavier buckets split into balanced chunks with `-1`, `-2`... ids via
 * deterministic LPT file assignment. Shards are ordered by descending total
 * weight with id tie-break so the heaviest chunks start first (LPT scheduling).
 */
export function deriveShards(root, units, policy) {
  const unitNames = (units ?? []).map((unit) => (typeof unit === "string" ? unit : unit.unit));
  const excludePatterns = mutationExcludePatterns(policy);
  const weightOf = createFileWeigher(root);
  const shards = [];
  const packageTestIncludes = [];
  for (const unit of unitNames) {
    if (unit === "shared") continue;
    const testInclude = packageTestInclude(root, unit);
    packageTestIncludes.push(...testInclude);
    shards.push(...packageShardsFor(root, unit, excludePatterns, testInclude, weightOf));
  }
  if (unitNames.includes("shared")) {
    shards.push(...sharedShardsFor(root, excludePatterns, packageTestIncludes, weightOf));
  }
  return shards
    .map((shard) => ({
      shard,
      weight: shard.mutateFiles.reduce((sum, file) => sum + weightOf(file), 0),
    }))
    .sort((a, b) => b.weight - a.weight || compareText(a.shard.id, b.shard.id))
    .map(({ shard }) => shard);
}

function repoRelativePath(root, key) {
  const normalized = String(key).replaceAll("\\", "/");
  if (!path.isAbsolute(normalized)) return normalized.replace(/^\.\//, "");
  const rel = path.relative(root, normalized).replaceAll("\\", "/");
  return rel.length > 0 && !rel.startsWith("..") ? rel : normalized;
}

function unitForSummaryPath(relPath) {
  if (relPath.startsWith("shared/")) return "shared";
  const match = /^packages\/([^/]+)\/src\//.exec(relPath);
  return match ? match[1] : null;
}

function metricTotals() {
  return Object.fromEntries(COVERAGE_METRICS.map((m) => [m, { covered: 0, total: 0 }]));
}

function createUnitTotals(units) {
  const totals = new Map();
  for (const unit of units ?? []) totals.set(unit, { files: 0, metrics: metricTotals() });
  return totals;
}

const hasCoverageCounts = (d) =>
  isPlainObject(d) && Number.isFinite(d.total) && Number.isFinite(d.covered);

function accumulateCoverageEntry(bucket, key, entry) {
  if (!isPlainObject(entry)) throw new Error(`${key}: invalid coverage entry`);
  bucket.files += 1;
  for (const metric of COVERAGE_METRICS) {
    const details = entry[metric];
    if (!hasCoverageCounts(details)) throw new Error(`${key}: missing coverage ${metric}`);
    bucket.metrics[metric].total += details.total;
    bucket.metrics[metric].covered += details.covered;
  }
}

function scoreUnitCoverage(unit, bucket) {
  if (!bucket || bucket.files === 0) {
    throw new Error(`no coverage files for unit "${unit}"`);
  }
  const scores = {};
  for (const metric of COVERAGE_METRICS) {
    const { covered, total } = bucket.metrics[metric];
    scores[metric] = total > 0 ? round2((covered / total) * 100) : 0;
  }
  return scores;
}

/**
 * Aggregate istanbul coverage-summary.json into per-unit metric percentages.
 */
export function scoreCoverage(summary, units, root = process.cwd()) {
  if (!isPlainObject(summary)) throw new Error("coverage summary is missing or invalid");
  const unitTotals = createUnitTotals(units);
  for (const [key, entry] of Object.entries(summary)) {
    if (key === "total") continue;
    const unit = unitForSummaryPath(repoRelativePath(root, key));
    if (unit === null || !unitTotals.has(unit)) continue;
    accumulateCoverageEntry(unitTotals.get(unit), key, entry);
  }
  const result = {};
  for (const unit of units ?? []) result[unit] = scoreUnitCoverage(unit, unitTotals.get(unit));
  return result;
}

function findMutationReport(reportByPath, shardId) {
  if (!isPlainObject(reportByPath)) throw new Error(`no mutation reports for shard "${shardId}"`);
  const direct = reportByPath[shardId] ?? reportByPath[`${shardId}.json`];
  if (direct !== undefined) return direct;
  for (const [key, value] of Object.entries(reportByPath)) {
    if (path.basename(key) === `${shardId}.json`) return value;
  }
  throw new Error(`missing mutation report for shard "${shardId}"`);
}

const EXCLUDED_MUTATION_IGNORE_REASON = /^Ignored because of excluded mutation "[^"]+"$/;

function isExcludedMutationIgnored(mutant) {
  return (
    typeof mutant?.statusReason === "string" &&
    EXCLUDED_MUTATION_IGNORE_REASON.test(mutant.statusReason)
  );
}

function tallyMutant(counts, mutant, context) {
  const status = typeof mutant?.status === "string" ? mutant.status.toLowerCase() : "";
  if (status === "ignored" && isExcludedMutationIgnored(mutant)) return;
  if (INVALID_MUTANT_STATUSES.has(status)) return;
  const key = KNOWN_MUTANT_STATUSES.get(status);
  if (key === undefined) {
    throw new Error(
      `${context}: unexpected mutant status ${JSON.stringify(mutant?.status ?? null)}`,
    );
  }
  counts[key] += 1;
}

function reportFileEntries(report, shardId, root) {
  if (!isPlainObject(report) || !isPlainObject(report.files)) {
    throw new Error(`shard ${shardId}: mutation report has no files`);
  }
  return new Map(
    Object.entries(report.files).map(([key, file]) => [repoRelativePath(root, key), file]),
  );
}

function verifyReportFiles(files, shard, root, counts) {
  const expected = new Set((shard.mutateFiles ?? []).map((rel) => repoRelativePath(root, rel)));
  for (const [rel, file] of files) {
    if (!expected.has(rel)) {
      throw new Error(`shard ${shard.id}: mutation report includes unexpected file ${rel}`);
    }
    if (!Array.isArray(file?.mutants)) {
      throw new Error(`shard ${shard.id}: mutation report file ${rel} has no mutants`);
    }
    if (file.mutants.length === 0) {
      throw new Error(`shard ${shard.id}: mutation report file ${rel} has no mutants`);
    }
    for (const mutant of file.mutants) tallyMutant(counts, mutant, `shard ${shard.id}: ${rel}`);
  }
}

function tallyMutationReport(report, shard, root) {
  const files = reportFileEntries(report, shard.id, root);
  const counts = emptyMutationCounts();
  verifyReportFiles(files, shard, root, counts);
  return counts;
}

function mutationScore(counts) {
  const covered = counts.killed + counts.timeout + counts.survived;
  return covered === 0 ? 0 : round2(((counts.killed + counts.timeout) / covered) * 100);
}

/**
 * Tally Stryker JSON reports into per-unit mutation scores.
 *
 * Report file keys are normalized to repo-relative POSIX paths. Source files
 * without mutable syntax (types, pure re-exports) are legitimately omitted by
 * Stryker and contribute zero mutants; report entries outside the shard are
 * faults, as are unknown mutant statuses. Ignored excluded mutations and known
 * Stryker invalid-status mutants are excluded from the covered mutation score.
 */
export function scoreMutationReports(reportByPath, shards, root = process.cwd()) {
  const totals = new Map();
  for (const shard of shards ?? []) {
    const counts = tallyMutationReport(findMutationReport(reportByPath, shard.id), shard, root);
    const current = totals.get(shard.unit) ?? emptyMutationCounts();
    for (const field of MUTATION_COUNT_FIELDS) current[field] += counts[field];
    totals.set(shard.unit, current);
  }
  return Object.fromEntries(
    [...totals].map(([unit, counts]) => [unit, { score: mutationScore(counts), ...counts }]),
  );
}

function compareFloor(state, unit, label, current, floor) {
  if (current === null) state.missing.push(`${unit}: ${label} data missing`);
  if (floor === null) state.missing.push(`${unit}: ${label} floor missing`);
  if (current === null || floor === null) return;
  if (current < floor) state.problems.push(`${unit}: ${label} ${current} < floor ${floor}`);
}

function evaluateCoverageRow(state, unit, floor, data, row) {
  for (const metric of COVERAGE_METRICS) {
    const current = numberOrNull(data?.[metric]);
    const limit = numberOrNull(floor?.[metric]);
    row.coverage[metric] = { current, floor: limit };
    compareFloor(state, unit, `coverage.${metric}`, current, limit);
  }
}

function evaluateMutationRow(state, unit, floor, data, row) {
  const current = numberOrNull(data?.score);
  const limit = numberOrNull(floor?.score);
  row.mutation.score = { current, floor: limit };
  compareFloor(state, unit, "mutation.score", current, limit);
}

function evaluateUnit(state, unit, floor, coverage, mutation) {
  const mutationData = mutation?.[unit];
  const mutationCounts = {};
  for (const field of MUTATION_COUNT_FIELDS)
    mutationCounts[field] = numberOrNull(mutationData?.[field]);
  const row = { unit, coverage: {}, mutation: mutationCounts };
  evaluateCoverageRow(state, unit, floor.coverage, coverage?.[unit], row);
  evaluateMutationRow(state, unit, floor.mutation, mutationData, row);
  return row;
}

/**
 * Compare measured coverage and mutation scores against policy floors.
 *
 * Returns code 0 when all floors are met, code 1 when any metric is below
 * floor, and code 2 when required data or floors are missing.
 */
export function evaluateQuality(policy, coverage, mutation) {
  const packages = policy?.quality?.packages;
  if (!isPlainObject(packages)) {
    return { code: 2, rows: [], problems: ["policy.quality.packages is missing"] };
  }
  const units = Object.keys(packages);
  if (units.length === 0) {
    return { code: 2, rows: [], problems: ["policy.quality.packages is empty"] };
  }
  const state = { missing: [], problems: [] };
  const rows = [];
  for (const unit of units) {
    rows.push(evaluateUnit(state, unit, packages[unit] ?? {}, coverage, mutation));
  }
  const problems = [...state.missing, ...state.problems];
  if (state.missing.length > 0) return { code: 2, rows, problems };
  return { code: state.problems.length > 0 ? 1 : 0, rows, problems };
}

/**
 * Build the Stryker configuration object for one shard.
 *
 * Deliberately omits incremental cache keys and thresholds: measurements are
 * always full runs and floors are enforced by evaluateQuality. Related mode
 * narrows each mutant run to tests that import the mutated source; running
 * the whole package suite for static mutants exceeds the shard timeout.
 * allowEmpty lets shardCommand detect a zero-related-test dry run (no report
 * is written) and retry with the full package testInclude.
 */
export function buildStrykerConfig(shard, policy, jsonReportPath, vitestConfigPath) {
  const excludePatterns = mutationExcludePatterns(policy);
  return {
    mutate: [...shard.mutateFiles, ...excludePatterns.map((pattern) => `!${pattern}`)],
    mutator: { excludedMutations: [...(policy?.quality?.mutation?.excludedMutations ?? [])] },
    plugins: ["@stryker-mutator/vitest-runner"],
    testRunner: "vitest",
    allowEmpty: true,
    concurrency: 16,
    // Validation on dsh-mcp-manager-server-shared at 30s turned one Killed
    // hanging mutant (compose.ts:283 conditional) into a Timeout; keep 60s
    // until a longer shard validation shows no new timeout statuses.
    timeoutMS: 60_000,
    dryRunTimeoutMinutes: 5,
    reporters: ["progress", "clear-text", "json"],
    coverageAnalysis: "perTest",
    tempDirName: ".stryker-tmp",
    cleanTempDir: true,
    vitest: { related: true, configFile: vitestConfigPath },
    jsonReporter: { fileName: jsonReportPath },
  };
}

const reportCell = (current, floor) => `${current ?? "missing"} (floor ${floor ?? "missing"})`;

function renderMeta(meta) {
  if (!isPlainObject(meta)) return [];
  const lines = Object.entries(meta).filter(([, v]) => Boolean(v) && typeof v !== "object");
  return lines.length > 0 ? [...lines.map(([k, v]) => `- ${k}: ${v}`), ""] : [];
}

function renderReportRow(row) {
  const coverage = row.coverage ?? {};
  const cells = COVERAGE_METRICS.map((m) => reportCell(coverage[m]?.current, coverage[m]?.floor));
  const mutation = row.mutation?.score ?? {};
  return `| ${row.unit} | ${cells.join(" | ")} | ${reportCell(mutation.current, mutation.floor)} |`;
}

function renderProblems(problems) {
  if (!Array.isArray(problems) || problems.length === 0) return [];
  return ["", "## Problems", "", ...problems.map((problem) => `- ${problem}`)];
}

/**
 * Render a Markdown quality report with unit scores, floors, and problems.
 */
export function buildReport(rows, problems, meta) {
  const lines = [
    "# Quality Report",
    "",
    ...renderMeta(meta),
    "| Unit | Coverage lines | Coverage branches | Coverage functions | Coverage statements | Mutation score |",
    "| --- | ---: | ---: | ---: | ---: | ---: |",
    ...(rows ?? []).map(renderReportRow),
    ...renderProblems(problems),
  ];
  return `${lines.join("\n")}\n`;
}

function splitOptionArg(arg) {
  if (!arg.startsWith("--")) throw new CliError(`unexpected argument: ${arg}`);
  const [name, ...rest] = arg.slice(2).split("=");
  return { name, value: rest.length > 0 ? rest.join("=") : undefined };
}

function applyOption(options, spec, args, index) {
  const { name, value } = splitOptionArg(args[index]);
  if (spec.booleans.has(name)) {
    if (value !== undefined) throw new CliError(`flag --${name} does not take a value`);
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
    index = applyOption(options, spec, args, index);
  }
  return options;
}

function requireOption(options, name) {
  const value = options[name];
  if (!value) throw new CliError(`missing required --${name}`);
  return value;
}

function exitCodeFor(res, { shard = false } = {}) {
  if (!res || res.error || res.signal) return 2;
  if (res.status === 0) return 0;
  if (shard && res.status !== 2) return 1;
  return res.status === 1 ? 1 : 2;
}

function describeChildResult(res) {
  if (res?.error) return String(res.error.message ?? res.error);
  if (res?.signal) return `signal ${res.signal}`;
  return typeof res?.status === "number" ? `exit ${res.status}` : "no exit status";
}

function appendGithubOutput(shards) {
  const outputFile = process.env.GITHUB_OUTPUT;
  if (!outputFile) return;
  const payload = shards.map(({ id, unit, timeoutMinutes }) => ({ id, unit, timeoutMinutes }));
  appendFileSync(outputFile, `shards=${JSON.stringify(payload)}\n`, "utf8");
}

function planCommand(options) {
  const root = process.cwd();
  const shards = deriveShards(root, qualityUnits(root), loadPolicy(root));
  for (const shard of shards) console.log(shard.id);
  if (options["github-output"]) appendGithubOutput(shards);
  return 0;
}

function renderShardVitestConfig(shard) {
  const includes = shard.testInclude.map((glob) => JSON.stringify(glob)).join(", ");
  return `// Generated by ci/quality.mjs for shard ${shard.id}; do not edit.
import { defineConfig } from "vitest/config";
export default defineConfig({
  test: {
    include: [${includes}],
    environment: "node", testTimeout: 60_000, hookTimeout: 60_000,
  },
});
`;
}

function shardCommand(options) {
  const id = requireOption(options, "id");
  const root = process.cwd();
  const policy = loadPolicy(root);
  const shard = deriveShards(root, qualityUnits(root), policy).find((entry) => entry.id === id);
  if (!shard) throw new CliError(`unknown shard id: ${id}`);

  mkdirSync(path.join(root, "coverage", "stryker"), { recursive: true });
  const configRel = path.join("coverage", "stryker", `${id}.json`);
  const vitestRel = path.join("coverage", "stryker", `${id}.vitest.config.ts`);
  const config = buildStrykerConfig(shard, policy, `coverage/mutation/${id}.json`, vitestRel);
  writeFileSync(path.join(root, vitestRel), renderShardVitestConfig(shard), "utf8");
  const reportFile = path.join(root, "coverage", "mutation", `${id}.json`);
  rmSync(reportFile, { force: true });
  const runStryker = (candidate) => {
    writeFileSync(path.join(root, configRel), `${JSON.stringify(candidate, null, 2)}\n`, "utf8");
    return spawnSync("pnpm", ["exec", "stryker", "run", configRel], {
      stdio: "inherit",
      env: childEnv(),
    });
  };

  let res = runStryker(config);
  let code = exitCodeFor(res, { shard: true });
  if (code === 0 && !existsSync(reportFile)) {
    console.warn(`[quality] shard ${id}: no related tests; retrying with full testInclude`);
    res = runStryker({
      ...config,
      allowEmpty: false,
      vitest: { ...config.vitest, related: false },
    });
    code = exitCodeFor(res, { shard: true });
  }
  if (code === 0 && !existsSync(reportFile)) {
    console.error(`[quality] shard ${id}: stryker produced no mutation report`);
    return 2;
  }
  if (code !== 0) console.error(`[quality] shard ${id}: stryker ${describeChildResult(res)}`);
  return code;
}

function runCoverage() {
  const cwd = process.cwd();
  const projects = COVERAGE_PROJECTS.flatMap((project) => ["--project", project]);
  const args = ["exec", "vitest", "run", "--coverage", ...projects];
  console.log(`[quality] coverage: pnpm ${args.join(" ")}`);
  const res = spawnSync("pnpm", args, { cwd, stdio: "inherit", env: childEnv() });
  const code = exitCodeFor(res);
  if (code !== 0) {
    console.error(`[quality] coverage: vitest ${describeChildResult(res)}`);
    return code;
  }
  if (!existsSync(path.join(cwd, "coverage", "coverage-summary.json"))) {
    console.error("[quality] coverage: coverage/coverage-summary.json was not produced");
    return 2;
  }
  return 0;
}

function measureCommand() {
  const cwd = process.cwd();
  const steps = [
    ["runner local --all", "node", ["ci/runner.mjs", "local", "--all"]],
    ["test:contract", "pnpm", ["test:contract"]],
  ];
  for (const [label, command, args] of steps) {
    console.log(`[quality] measure: ${label} ...`);
    const res = spawnSync(command, args, { cwd, stdio: "inherit", env: childEnv() });
    const code = exitCodeFor(res);
    if (code !== 0) {
      console.error(`[quality] measure: ${label} failed (${describeChildResult(res)})`);
      console.log(`[quality] measure: FAIL (code ${code})`);
      return code;
    }
  }
  console.log("[quality] measure: coverage ...");
  const code = runCoverage();
  console.log(`[quality] measure: ${code === 0 ? "PASS" : `FAIL (code ${code})`}`);
  return code;
}

function upstreamResultFaults(measureResult, mutationResult) {
  const results = [
    ["measure", measureResult],
    ["mutation", mutationResult],
  ];
  return results
    .filter(([, result]) => result !== "success")
    .map(([label, result]) => `${label} job result is "${result}" (expected "success")`);
}

function readCoverageSummary(cwd, coverageArg, faults) {
  const coveragePath = path.resolve(cwd, coverageArg);
  if (!existsSync(coveragePath)) {
    faults.push(`coverage summary missing: ${coverageArg}`);
    return null;
  }
  try {
    return JSON.parse(readFileSync(coveragePath, "utf8"));
  } catch (err) {
    faults.push(`coverage summary unreadable: ${err.message}`);
    return null;
  }
}

function collectReportPaths(mutationDir) {
  if (!existsSync(mutationDir) || !statSync(mutationDir).isDirectory()) return null;
  const entries = globSync("**/*.json", { cwd: mutationDir }).map((rel) => [
    path.basename(rel, ".json"),
    path.join(mutationDir, rel),
  ]);
  return new Map(entries);
}

function loadMutationReports(cwd, mutationDirArg, shards, faults) {
  const reportById = collectReportPaths(path.resolve(cwd, mutationDirArg));
  if (reportById === null) {
    faults.push(`mutation report directory missing: ${mutationDirArg}`);
    return {};
  }
  const parsed = {};
  for (const shard of shards) {
    const file = reportById.get(shard.id);
    if (!file) {
      faults.push(`missing mutation report for shard "${shard.id}"`);
      continue;
    }
    try {
      parsed[shard.id] = JSON.parse(readFileSync(file, "utf8"));
    } catch (err) {
      faults.push(`mutation report for shard "${shard.id}" unreadable: ${err.message}`);
    }
  }
  return parsed;
}

function computeReport(cwd, policy, summary, parsedReports, shards, faults) {
  if (faults.length > 0) return { code: 2, rows: [], problems: [...faults] };
  try {
    const units = qualityUnits(cwd);
    const coverageScores = scoreCoverage(summary, units, cwd);
    const mutationScores = scoreMutationReports(parsedReports, shards);
    return evaluateQuality(policy, coverageScores, mutationScores);
  } catch (err) {
    return { code: 2, rows: [], problems: [`quality evaluation fault: ${err.message}`] };
  }
}

function appendStepSummary(report) {
  const stepSummary = process.env.GITHUB_STEP_SUMMARY;
  if (!stepSummary) return;
  try {
    appendFileSync(stepSummary, report, "utf8");
  } catch (err) {
    console.warn(`[quality] warning: cannot append GITHUB_STEP_SUMMARY: ${err.message}`);
  }
}
function writeReportOutputs(result, reportFile, statusFile, meta) {
  const report = buildReport(result.rows, result.problems, meta);
  const status = `${JSON.stringify({ code: result.code, problems: result.problems }, null, 2)}\n`;
  writeFileWithDirs(reportFile, report);
  writeFileWithDirs(statusFile, status);
  appendStepSummary(report);
  console.log(report);
}

function reportCommand(options) {
  const cwd = process.cwd();
  const coverageArg = requireOption(options, "coverage");
  const mutationDirArg = requireOption(options, "mutation-dir");
  const measureResult = requireOption(options, "measure-result");
  const mutationResult = requireOption(options, "mutation-result");
  const reportFile = path.resolve(cwd, options["report-file"] ?? "quality-report.md");
  const statusFile = path.resolve(cwd, options["status-file"] ?? "quality-status.json");

  const faults = upstreamResultFaults(measureResult, mutationResult);
  let policy = null;
  try {
    policy = loadPolicy(cwd);
  } catch (err) {
    faults.push(`policy unreadable: ${err.message}`);
  }
  const summary = readCoverageSummary(cwd, coverageArg, faults);
  let shards = [];
  if (policy !== null) {
    try {
      shards = deriveShards(cwd, qualityUnits(cwd), policy);
    } catch (err) {
      faults.push(`unable to derive shards: ${err.message}`);
    }
  }
  const parsedReports = loadMutationReports(cwd, mutationDirArg, shards, faults);
  const result = computeReport(cwd, policy, summary, parsedReports, shards, faults);
  const meta = {};
  if (process.env.GITHUB_REF_NAME) meta.ref = process.env.GITHUB_REF_NAME;
  if (process.env.GITHUB_SHA) meta.sha = process.env.GITHUB_SHA;
  const runLink = githubRunUrl();
  if (runLink !== null) meta.run = runLink;
  writeReportOutputs(result, reportFile, statusFile, meta);
  return result.code;
}

function githubRunUrl(env = process.env) {
  const server = env.GITHUB_SERVER_URL;
  const repository = env.GITHUB_REPOSITORY;
  const runId = env.GITHUB_RUN_ID;
  if (!server || !repository || !runId) return null;
  const base = `${server.replace(/\/+$/, "")}/${repository}/actions/runs/${runId}`;
  const attempt = env.GITHUB_RUN_ATTEMPT;
  return attempt ? `${base}/attempts/${attempt}` : base;
}

const ghResult = (args, cwd) => spawnSync("gh", args, { cwd, encoding: "utf8", env: childEnv() });

function warnGhFailure(prefix, res) {
  console.warn(`[quality] warning: ${prefix} (${describeChildResult(res)})`);
  if (res?.stderr) console.warn(String(res.stderr).trim());
}

function ghIssueList(cwd) {
  const search = `in:title "${ISSUE_TITLE}"`;
  const args = ["issue", "list", "--state", "open", "--search", search, "--json", "number"];
  const res = ghResult(args, cwd);
  if (res.error || res.status !== 0) return { ok: false, res };
  try {
    return { ok: true, issues: JSON.parse(res.stdout || "[]") };
  } catch (err) {
    console.warn(`[quality] warning: cannot parse gh issue list output: ${err.message}`);
    return { ok: false, res };
  }
}

const issuePublishArgs = (existing, bodyFile) =>
  existing && Number.isInteger(existing.number)
    ? ["issue", "comment", String(existing.number), "--body-file", bodyFile]
    : ["issue", "create", "--title", ISSUE_TITLE, "--body-file", bodyFile];

function publishIssueCommand(options) {
  const cwd = process.cwd();
  const bodyFile = path.resolve(cwd, requireOption(options, "body-file"));
  if (!existsSync(bodyFile)) throw new CliError(`body file missing: ${bodyFile}`);
  if (!process.env.GH_TOKEN) {
    console.warn("[quality] warning: GH_TOKEN not set; skipping issue publish");
    return 0;
  }
  const listed = ghIssueList(cwd);
  if (!listed.ok) {
    warnGhFailure("gh issue list failed", listed.res);
    return 0;
  }
  const issues = Array.isArray(listed.issues) ? listed.issues : [];
  const res = ghResult(issuePublishArgs(issues[0] ?? null, bodyFile), cwd);
  if (res.error || res.status !== 0) warnGhFailure("gh issue publish failed", res);
  return 0;
}

const CLI_COMMANDS = {
  plan: { run: planCommand, booleans: ["github-output"], values: [] },
  shard: { run: shardCommand, booleans: [], values: ["id"] },
  coverage: { run: runCoverage, booleans: [], values: [] },
  measure: { run: measureCommand, booleans: [], values: [] },
  report: {
    run: reportCommand,
    booleans: [],
    values: "coverage mutation-dir measure-result mutation-result report-file status-file".split(
      " ",
    ),
  },
  "publish-issue": { run: publishIssueCommand, booleans: [], values: ["body-file"] },
};

export function main(argv = []) {
  try {
    const [subcommand, ...args] = argv;
    if (!subcommand) throw new CliError("missing subcommand");
    const command = CLI_COMMANDS[subcommand];
    if (!command) throw new CliError(`unknown subcommand: ${subcommand}`);
    const spec = { booleans: new Set(command.booleans), values: new Set(command.values) };
    return command.run(parseOptions(args, spec));
  } catch (err) {
    if (err instanceof CliError) {
      console.error(`[quality] error: ${err.message}`);
      return 2;
    }
    console.error(`[quality] fault: ${err?.stack ?? String(err)}`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
