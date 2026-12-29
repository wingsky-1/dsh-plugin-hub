import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { matchesGlob } from "node:path";
import { pathToFileURL } from "node:url";
import {
  buildReport,
  buildStrykerConfig,
  deriveShards,
  evaluateQuality,
  scoreCoverage,
  scoreMutationReports,
} from "../quality.mjs";
import { qualityUnits } from "../plan.mjs";
import { PACKAGE_LAYERS, ROOT_LAYERS } from "../test-layers.mjs";

const ROOT = path.resolve(import.meta.dirname, "..", "..");
const POLICY = JSON.parse(readFileSync(path.join(ROOT, "ci", "policy.json"), "utf8"));
const SOURCE_LAYERS = ["unit", "integration", "client-unit", "client-dom"];
const EXPECTED_FLOORS = {
  "dsh-notifier": {
    coverage: { lines: 80, branches: 70, functions: 80, statements: 80 },
    mutation: { score: 75 },
  },
  shared: {
    coverage: { lines: 80, branches: 70, functions: 80, statements: 80 },
    mutation: { score: 75 },
  },
};

function isExcluded(rel, excludes) {
  return excludes.some((pattern) => matchesGlob(rel, pattern));
}

function isSourceExtension(rel) {
  return rel.endsWith(".ts") || rel.endsWith(".tsx");
}

function lineCount(content) {
  if (content.length === 0) return 0;
  const newlines = content.split("\n").length - 1;
  return content.endsWith("\n") ? newlines : newlines + 1;
}

function sourceLines(rel, root = ROOT) {
  return lineCount(readFileSync(path.join(root, rel), "utf8"));
}

function shardWeight(shard, root = ROOT) {
  return shard.mutateFiles.reduce((sum, file) => sum + sourceLines(file, root), 0);
}

test("source-path resolves Stryker sandbox files back to the workspace", async () => {
  const { originalDir, originalFilePath } = await import("../../test/source-path.ts");
  // 用平台原生路径经 pathToFileURL 构造，避免 Windows 对无盘符 file:///repo/... 抛 ERR_INVALID_FILE_URL_PATH。
  const sandboxFile = pathToFileURL(
    path.join(
      ROOT,
      ".stryker-tmp",
      "sandbox-abc",
      "packages",
      "dsh-notifier",
      "test",
      "client-unit",
      "demo.test.ts",
    ),
  ).href;
  const workspaceFile = pathToFileURL(
    path.join(ROOT, "packages", "dsh-notifier", "test", "client-unit", "demo.test.ts"),
  ).href;
  assert.equal(originalFilePath(sandboxFile), originalFilePath(workspaceFile));
  assert.equal(originalDir(sandboxFile), originalDir(workspaceFile));
  assert.ok(
    originalFilePath(workspaceFile).endsWith(
      path.join("packages", "dsh-notifier", "test", "client-unit", "demo.test.ts"),
    ),
  );
});

const compareIds = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

test("deriveShards covers every quality unit with one unsplit shard per bucket", () => {
  const units = qualityUnits(ROOT);
  const shards = deriveShards(ROOT, units, POLICY);
  assert.ok(shards.length >= 8, `expected >= 8 shards, got ${shards.length}`);
  const ids = shards.map((shard) => shard.id);
  assert.equal(new Set(ids).size, ids.length, "shard ids must be unique");
  const expectedOrder = [...shards].sort(
    (a, b) => shardWeight(b) - shardWeight(a) || compareIds(a.id, b.id),
  );
  assert.deepEqual(
    ids,
    expectedOrder.map((shard) => shard.id),
    "shards ordered LPT by source line weight",
  );
  for (const shard of shards) {
    assert.ok(shard.mutateFiles.length >= 1, `${shard.id} must have mutate files`);
    assert.equal(shard.timeoutMinutes, 45);
    assert.ok(
      shard.id.startsWith(`${shard.unit}-`),
      `${shard.id} must carry its unit prefix ${shard.unit}`,
    );
    assert.doesNotMatch(shard.id, /-\d+$/, `${shard.id} must not use a chunk suffix`);
  }
  for (const expectedId of ["shared-core", "shared-client", "dsh-provider-usage-shared"]) {
    assert.ok(
      shards.some((shard) => shard.id === expectedId),
      `expected base bucket shard ${expectedId}`,
    );
  }
  assert.ok(!shards.some((shard) => shard.unit === "dsh-plugins-all"));
  assert.ok(!ids.some((id) => id.includes("dsh-plugins-all")));
});

function expectedSourceFiles(units, excludes) {
  const packageFiles = units
    .filter((unit) => unit !== "shared")
    .flatMap((unit) => globSync(`packages/${unit}/src/**/*.{ts,tsx,mjs}`, { cwd: ROOT }));
  const sharedFiles = [
    ...globSync("shared/*.ts", { cwd: ROOT }),
    ...globSync("shared/client/**/*.{ts,tsx,mjs}", { cwd: ROOT }),
  ];
  return [...packageFiles, ...sharedFiles]
    .map((file) => file.replaceAll("\\", "/"))
    .filter((file) => isSourceExtension(file) && !isExcluded(file, excludes));
}

function shardOwners(shards, file) {
  return shards.filter((shard) => shard.mutateFiles.includes(file));
}

test("deriveShards places each non-excluded source file in exactly one shard", () => {
  const units = qualityUnits(ROOT);
  const shards = deriveShards(ROOT, units, POLICY);
  const expected = expectedSourceFiles(units, POLICY.quality.mutation.exclude);
  for (const file of expected) {
    assert.equal(shardOwners(shards, file).length, 1, `${file} must appear in exactly one shard`);
  }
  const allMutate = shards.flatMap((shard) => shard.mutateFiles);
  assert.equal(
    new Set(allMutate).size,
    allMutate.length,
    "mutate files must not repeat across shards",
  );
  for (const excluded of [
    "packages/dsh-notifier/src/server/api/interface.ts",
    "packages/dsh-mcp-manager/src/server/api/interface.ts",
    "packages/dsh-notifier/src/server/api/deps.ts",
    "packages/dsh-provider-usage/src/server/adapters/deepseek-official.mjs",
  ]) {
    assert.ok(!allMutate.includes(excluded), `${excluded} must not be mutated`);
  }
  assert.ok(!allMutate.some((file) => /\/(interface|deps)\.ts$/.test(file)));
  assert.ok(!allMutate.some((file) => file.endsWith(".mjs")));
});

test("deriveShards testInclude lists package layers and shared mutation tests", () => {
  const units = qualityUnits(ROOT);
  const shards = deriveShards(ROOT, units, POLICY);
  for (const shard of shards) {
    if (shard.unit === "shared") {
      assert.ok(shard.testInclude.includes(ROOT_LAYERS["shared-mutation"]));
      assert.ok(shard.testInclude.includes(`packages/dsh-notifier/${PACKAGE_LAYERS.unit}`));
      assert.ok(shard.testInclude.some((glob) => glob.startsWith("packages/dsh-")));
    } else {
      for (const layer of SOURCE_LAYERS) {
        assert.ok(
          shard.testInclude.includes(`packages/${shard.unit}/${PACKAGE_LAYERS[layer]}`),
          `${shard.id} missing layer ${layer}`,
        );
      }
      const hasE2eFallback = shard.testInclude.includes(
        `packages/${shard.unit}/${PACKAGE_LAYERS.e2e}`,
      );
      if (shard.unit === "dsh-verify-isolated") {
        assert.ok(hasE2eFallback, `${shard.id} must include e2e fallback tests`);
        assert.equal(shard.testInclude.length, SOURCE_LAYERS.length + 1);
      } else {
        assert.ok(!hasE2eFallback, `${shard.id} should not add e2e when source-layer tests exist`);
        assert.equal(shard.testInclude.length, SOURCE_LAYERS.length);
      }
    }
  }
});

test("every derived shard testInclude matches at least one existing test file", () => {
  const units = qualityUnits(ROOT);
  const shards = deriveShards(ROOT, units, POLICY);
  for (const shard of shards) {
    const matched = shard.testInclude.flatMap((glob) => globSync(glob, { cwd: ROOT }));
    assert.ok(
      matched.length > 0,
      `${shard.id} testInclude matches no test files: ${JSON.stringify(shard.testInclude)}`,
    );
  }
  const isolated = shards.find((shard) => shard.unit === "dsh-verify-isolated");
  assert.ok(isolated, "expected a dsh-verify-isolated shard");
  const isolatedMatches = isolated.testInclude.flatMap((glob) => globSync(glob, { cwd: ROOT }));
  assert.ok(
    isolatedMatches.some((file) =>
      file.replaceAll("\\", "/").startsWith("packages/dsh-verify-isolated/test/e2e/"),
    ),
    "verify-isolated shard must match its e2e tests",
  );
});

test("deriveShards places package server sources by domain", () => {
  const units = qualityUnits(ROOT);
  const shards = deriveShards(ROOT, units, POLICY);
  const maxShardFiles = 50;
  for (const shard of shards) {
    assert.ok(
      shard.mutateFiles.length <= maxShardFiles,
      `${shard.id} has ${shard.mutateFiles.length} files (> ${maxShardFiles})`,
    );
    if (shard.unit === "shared" || !shard.id.includes("-server-")) continue;
    const domain = shard.id.slice(`${shard.unit}-server-`.length);
    assert.ok(domain.length > 0, `${shard.id} must encode a server domain`);
    const prefix = `packages/${shard.unit}/src/server/${domain}/`;
    for (const file of shard.mutateFiles) {
      assert.ok(file.startsWith(prefix), `${shard.id} file ${file} outside ${prefix}`);
    }
  }
  const notifierDomains = shards
    .filter((shard) => shard.unit === "dsh-notifier" && shard.id.includes("-server-"))
    .map((shard) => shard.id);
  assert.ok(notifierDomains.length > 1, "dsh-notifier server sources must split by domain");
  const managerDomains = shards
    .filter((shard) => shard.unit === "dsh-mcp-manager" && shard.id.includes("-server-"))
    .map((shard) => shard.id);
  assert.ok(managerDomains.length > 1, "dsh-mcp-manager server sources must split by domain");
});

test("deriveShards orders unsplit buckets by descending weight with id tie-break", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "quality-shards-"));
  try {
    const writeLines = (rel, lines) => {
      const file = path.join(dir, "packages", "dsh-demo", "src", rel);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, "const x = 1;\n".repeat(lines), "utf8");
    };
    writeLines("single/sanitize.ts", 500);
    writeLines("heavy/a.ts", 40);
    writeLines("heavy/b.ts", 2);
    writeLines("ties/a.ts", 10);
    writeLines("ties/b.ts", 10);
    writeLines("alpha/z.ts", 20);
    writeLines("small/s.ts", 5);
    const units = ["dsh-demo"];
    const policy = { quality: { mutation: { exclude: [] } } };

    const shards = deriveShards(dir, units, policy);
    const byId = Object.fromEntries(shards.map((shard) => [shard.id, shard]));
    assert.deepEqual(Object.keys(byId).sort(), [
      "dsh-demo-alpha",
      "dsh-demo-heavy",
      "dsh-demo-single",
      "dsh-demo-small",
      "dsh-demo-ties",
    ]);
    assert.deepEqual(byId["dsh-demo-heavy"].mutateFiles, [
      "packages/dsh-demo/src/heavy/a.ts",
      "packages/dsh-demo/src/heavy/b.ts",
    ]);
    assert.deepEqual(byId["dsh-demo-single"].mutateFiles, [
      "packages/dsh-demo/src/single/sanitize.ts",
    ]);
    assert.deepEqual(byId["dsh-demo-alpha"].mutateFiles, ["packages/dsh-demo/src/alpha/z.ts"]);
    assert.deepEqual(byId["dsh-demo-ties"].mutateFiles, [
      "packages/dsh-demo/src/ties/a.ts",
      "packages/dsh-demo/src/ties/b.ts",
    ]);
    assert.deepEqual(byId["dsh-demo-small"].mutateFiles, ["packages/dsh-demo/src/small/s.ts"]);
    const order = shards.map((shard) => shard.id);
    assert.deepEqual(order, [
      "dsh-demo-single",
      "dsh-demo-heavy",
      "dsh-demo-alpha",
      "dsh-demo-ties",
      "dsh-demo-small",
    ]);
    for (const shard of shards) assert.equal(shard.timeoutMinutes, 45);
    const again = deriveShards(dir, units, policy);
    assert.deepEqual(again, shards, "derived shards must be deterministic across calls");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("scoreCoverage aggregates per-unit istanbul summary percentages", () => {
  const summary = {
    total: { lines: { total: 999, covered: 0 } },
    "/repo/packages/dsh-notifier/src/a.ts": {
      lines: { total: 10, covered: 8 },
      branches: { total: 4, covered: 2 },
      functions: { total: 5, covered: 5 },
      statements: { total: 12, covered: 9 },
    },
    "/repo/packages/dsh-notifier/src/b.ts": {
      lines: { total: 3, covered: 2 },
      branches: { total: 2, covered: 1 },
      functions: { total: 1, covered: 0 },
      statements: { total: 4, covered: 3 },
    },
    "/repo/shared/x.ts": {
      lines: { total: 4, covered: 1 },
      branches: { total: 3, covered: 0 },
      functions: { total: 2, covered: 1 },
      statements: { total: 5, covered: 2 },
    },
  };
  const scores = scoreCoverage(summary, ["shared", "dsh-notifier"], "/repo");
  assert.deepEqual(scores.shared, {
    lines: 25,
    branches: 0,
    functions: 50,
    statements: 40,
  });
  assert.deepEqual(scores["dsh-notifier"], {
    lines: 76.92,
    branches: 50,
    functions: 83.33,
    statements: 75,
  });
});

test("scoreCoverage throws for missing summary or a unit with no files", () => {
  const summary = {
    "/repo/shared/x.ts": {
      lines: { total: 1, covered: 1 },
      branches: { total: 1, covered: 1 },
      functions: { total: 1, covered: 1 },
      statements: { total: 1, covered: 1 },
    },
  };
  assert.throws(() => scoreCoverage(null, ["shared"], "/repo"));
  assert.throws(() => scoreCoverage(summary, ["shared", "dsh-notifier"], "/repo"));
  assert.throws(() => scoreCoverage({}, ["shared"], "/repo"));
});

test("scoreMutationReports tallies statuses and computes score", () => {
  const shards = [{ id: "dsh-notifier-core", unit: "dsh-notifier", mutateFiles: ["a.ts"] }];
  const report = {
    files: {
      "a.ts": {
        mutants: [
          { status: "Killed" },
          { status: "Killed" },
          { status: "Timeout" },
          { status: "Survived" },
          { status: "NoCoverage" },
          { status: "NoCoverage" },
          { status: "NoCoverage" },
          {
            status: "Ignored",
            statusReason: 'Ignored because of excluded mutation "StringLiteral"',
          },
        ],
      },
    },
  };
  const scores = scoreMutationReports({ "dsh-notifier-core": report }, shards);
  assert.deepEqual(scores["dsh-notifier"], {
    score: 75,
    killed: 2,
    timeout: 1,
    survived: 1,
    noCoverage: 3,
  });
});

test("scoreMutationReports normalizes absolute and backslash report file keys", () => {
  const shard = {
    id: "dsh-notifier-core",
    unit: "dsh-notifier",
    mutateFiles: ["packages/dsh-notifier/src/a.ts", "packages/dsh-notifier/src/b.ts"],
  };
  const report = {
    files: {
      "/repo/packages/dsh-notifier/src/a.ts": { mutants: [{ status: "Killed" }] },
      "packages\\dsh-notifier\\src\\b.ts": { mutants: [{ status: "Survived" }] },
    },
  };
  const scores = scoreMutationReports({ [shard.id]: report }, [shard], "/repo");
  assert.equal(scores["dsh-notifier"].score, 50);
  assert.equal(scores["dsh-notifier"].killed, 1);
  assert.equal(scores["dsh-notifier"].survived, 1);
});

test("scoreMutationReports accepts zero-mutant source files omitted by Stryker", () => {
  const shard = {
    id: "dsh-notifier-core",
    unit: "dsh-notifier",
    mutateFiles: ["a.ts", "types.ts"],
  };
  const onlyA = { files: { "a.ts": { mutants: [{ status: "Killed" }] } } };
  assert.equal(scoreMutationReports({ [shard.id]: onlyA }, [shard])["dsh-notifier"].score, 100);
  const empty = { files: {} };
  assert.deepEqual(scoreMutationReports({ [shard.id]: empty }, [shard])["dsh-notifier"], {
    score: 0,
    killed: 0,
    timeout: 0,
    survived: 0,
    noCoverage: 0,
  });
});

test("scoreMutationReports faults on unexpected report files or empty mutant lists", () => {
  const shard = { id: "dsh-notifier-core", unit: "dsh-notifier", mutateFiles: ["a.ts"] };
  const unexpected = {
    files: {
      "a.ts": { mutants: [{ status: "Killed" }] },
      "b.ts": { mutants: [{ status: "Killed" }] },
    },
  };
  assert.throws(
    () => scoreMutationReports({ [shard.id]: unexpected }, [shard]),
    /unexpected file b\.ts/,
  );
  const emptyList = { files: { "a.ts": { mutants: [] } } };
  assert.throws(
    () => scoreMutationReports({ [shard.id]: emptyList }, [shard]),
    /a\.ts has no mutants/,
  );
});

test("scoreMutationReports faults on unexpected mutant statuses", () => {
  const shard = { id: "dsh-notifier-core", unit: "dsh-notifier", mutateFiles: ["a.ts"] };
  for (const status of ["Pending", "Unknown", undefined]) {
    const report = { files: { "a.ts": { mutants: [{ status }] } } };
    assert.throws(
      () => scoreMutationReports({ [shard.id]: report }, [shard]),
      /unexpected mutant status/,
      String(status),
    );
  }
  for (const statusReason of [undefined, "Ignored by user", ""]) {
    const report = {
      files: { "a.ts": { mutants: [{ status: "Ignored", statusReason }] } },
    };
    assert.throws(
      () => scoreMutationReports({ [shard.id]: report }, [shard]),
      /unexpected mutant status/,
      String(statusReason),
    );
  }
});

test("scoreMutationReports excludes known Stryker invalid-status mutants", () => {
  const shard = { id: "dsh-notifier-core", unit: "dsh-notifier", mutateFiles: ["a.ts"] };
  const report = {
    files: {
      "a.ts": {
        mutants: [{ status: "Killed" }, { status: "RuntimeError" }, { status: "CompileError" }],
      },
    },
  };
  assert.deepEqual(scoreMutationReports({ [shard.id]: report }, [shard])["dsh-notifier"], {
    score: 100,
    killed: 1,
    timeout: 0,
    survived: 0,
    noCoverage: 0,
  });
});

test("scoreMutationReports throws when a shard report is missing", () => {
  const shards = [
    { id: "dsh-notifier-core", unit: "dsh-notifier", mutateFiles: ["a.ts"] },
    { id: "dsh-notifier-server", unit: "dsh-notifier", mutateFiles: ["a.ts"] },
  ];
  const report = { files: { "a.ts": { mutants: [{ status: "Killed" }] } } };
  assert.throws(() => scoreMutationReports({ "dsh-notifier-core": report }, shards));
});

test("evaluateQuality returns 0 when values equal floors", () => {
  const coverage = {
    "dsh-notifier": { lines: 80, branches: 70, functions: 80, statements: 80 },
    shared: { lines: 80, branches: 70, functions: 80, statements: 80 },
  };
  const mutation = {
    "dsh-notifier": { score: 75, killed: 1, timeout: 0, survived: 0, noCoverage: 0 },
    shared: { score: 75, killed: 1, timeout: 0, survived: 0, noCoverage: 0 },
  };
  const result = evaluateQuality({ quality: { packages: EXPECTED_FLOORS } }, coverage, mutation);
  assert.equal(result.code, 0);
  assert.deepEqual(result.problems, []);
  assert.equal(result.rows.length, 2);
});

test("evaluateQuality returns 1 with unit/metric problems below floors", () => {
  const coverage = {
    "dsh-notifier": { lines: 79.5, branches: 70, functions: 80, statements: 80 },
    shared: { lines: 80, branches: 70, functions: 80, statements: 80 },
  };
  const mutation = {
    "dsh-notifier": { score: 74.9, killed: 1, timeout: 0, survived: 0, noCoverage: 0 },
    shared: { score: 75, killed: 1, timeout: 0, survived: 0, noCoverage: 0 },
  };
  const result = evaluateQuality({ quality: { packages: EXPECTED_FLOORS } }, coverage, mutation);
  assert.equal(result.code, 1);
  const text = result.problems.join("\n");
  assert.match(text, /dsh-notifier/);
  assert.match(text, /lines/i);
  assert.match(text, /mutation/i);
  assert.ok(result.rows.some((row) => row.unit === "shared"));
});

test("evaluateQuality returns 2 when data is missing", () => {
  const coverage = {
    "dsh-notifier": { lines: 80, branches: 70, functions: 80, statements: 80 },
  };
  const mutation = {
    "dsh-notifier": { score: 75, killed: 1, timeout: 0, survived: 0, noCoverage: 0 },
  };
  const result = evaluateQuality({ quality: { packages: EXPECTED_FLOORS } }, coverage, mutation);
  assert.equal(result.code, 2);
  assert.ok(result.problems.some((problem) => problem.includes("shared")));
});

test("buildStrykerConfig emits required fields and no incremental or thresholds", () => {
  const shard = {
    id: "dsh-notifier-field",
    unit: "dsh-notifier",
    mutateFiles: ["packages/dsh-notifier/src/server/a.ts", "packages/dsh-notifier/src/server/b.ts"],
    testInclude: ["packages/dsh-notifier/test/unit/**/*.test.ts"],
    timeoutMinutes: 45,
  };
  const config = buildStrykerConfig(
    shard,
    POLICY,
    "coverage/mutation/dsh-notifier-field.json",
    "coverage/stryker/dsh-notifier-field.vitest.config.ts",
  );
  assert.deepEqual(config.mutate, [
    ...shard.mutateFiles,
    ...POLICY.quality.mutation.exclude.map((pattern) => `!${pattern}`),
  ]);
  assert.deepEqual(config.mutator.excludedMutations, POLICY.quality.mutation.excludedMutations);
  assert.deepEqual(config.plugins, ["@stryker-mutator/vitest-runner"]);
  assert.equal(config.testRunner, "vitest");
  assert.equal(config.allowEmpty, true);
  assert.equal(config.concurrency, 16);
  assert.equal(config.timeoutMS, 60000);
  assert.equal(config.dryRunTimeoutMinutes, 5);
  assert.deepEqual(config.reporters, ["progress", "clear-text", "json"]);
  assert.equal(config.coverageAnalysis, "perTest");
  assert.equal(config.tempDirName, ".stryker-tmp");
  assert.equal(config.cleanTempDir, true);
  assert.deepEqual(config.vitest, {
    related: true,
    configFile: "coverage/stryker/dsh-notifier-field.vitest.config.ts",
  });
  assert.deepEqual(config.jsonReporter, {
    fileName: "coverage/mutation/dsh-notifier-field.json",
  });
  assert.ok(!("incremental" in config));
  assert.ok(!("incrementalFile" in config));
  assert.ok(!("thresholds" in config));
});

test("buildReport includes heading, units, floors and problems without emoji", () => {
  const coverage = {
    "dsh-notifier": { lines: 76.5, branches: 71, functions: 82, statements: 79 },
    shared: { lines: 80, branches: 70, functions: 80, statements: 80 },
  };
  const mutation = {
    "dsh-notifier": { score: 70, killed: 1, timeout: 0, survived: 0, noCoverage: 0 },
    shared: { score: 75, killed: 1, timeout: 0, survived: 0, noCoverage: 0 },
  };
  const evaluation = evaluateQuality(
    { quality: { packages: EXPECTED_FLOORS } },
    coverage,
    mutation,
  );
  assert.equal(evaluation.code, 1);
  const report = buildReport(evaluation.rows, evaluation.problems, { ref: "main" });
  assert.match(report, /^# /m);
  assert.ok(report.includes("dsh-notifier"));
  assert.ok(report.includes("shared"));
  assert.ok(report.includes("75"));
  assert.ok(report.includes("80"));
  assert.ok(report.includes("## Problems"));
  assert.ok(report.includes(evaluation.problems[0]));
  assert.doesNotMatch(report, /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u);
});

test("buildReport omits Problems section when there are no problems", () => {
  const report = buildReport(
    [
      {
        unit: "shared",
        coverage: {
          lines: { current: 80, floor: 80 },
          branches: { current: 80, floor: 80 },
          functions: { current: 80, floor: 80 },
          statements: { current: 80, floor: 80 },
        },
        mutation: {
          score: { current: 80, floor: 80 },
          killed: 1,
          timeout: 0,
          survived: 0,
          noCoverage: 0,
        },
      },
    ],
    [],
    {},
  );
  assert.ok(!report.includes("## Problems"));
  assert.ok(report.includes("shared"));
});

function writeCoverageSummary(dir, units) {
  const summary = { total: {} };
  for (const unit of units) {
    const file = unit === "shared" ? "shared/x.ts" : `packages/${unit}/src/x.ts`;
    const metric = { total: 10, covered: 0 };
    summary[file] = { lines: metric, branches: metric, functions: metric, statements: metric };
  }
  const file = path.join(dir, "coverage-summary.json");
  writeFileSync(file, JSON.stringify(summary), "utf8");
  return file;
}

function writeMutationReports(dir, shards, mutantFor) {
  const mutationDir = path.join(dir, "mutation");
  mkdirSync(mutationDir, { recursive: true });
  for (const shard of shards) {
    const files = {};
    for (const file of shard.mutateFiles) {
      files[file] = { mutants: mutantFor(shard.id, file) };
    }
    writeFileSync(path.join(mutationDir, `${shard.id}.json`), JSON.stringify({ files }), "utf8");
  }
  return mutationDir;
}

test("CLI report writes report/status and maps floors and faults to exit codes", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "quality-report-"));
  try {
    const units = Object.keys(POLICY.quality.packages);
    const coverageFile = writeCoverageSummary(dir, units);
    const shards = deriveShards(ROOT, qualityUnits(ROOT), POLICY);
    const mutationDir = writeMutationReports(dir, shards, (id) =>
      id === shards[0].id ? [{ status: "Survived" }] : [{ status: "Killed" }],
    );
    const reportFile = path.join(dir, "report.md");
    const statusFile = path.join(dir, "status.json");
    const stepSummaryFile = path.join(dir, "summary.md");
    const runReport = (measureResult = "success", mutationDirPath = mutationDir) =>
      spawnSync(
        process.execPath,
        [
          "ci/quality.mjs",
          "report",
          "--coverage",
          coverageFile,
          "--mutation-dir",
          mutationDirPath,
          "--measure-result",
          measureResult,
          "--mutation-result",
          "success",
          "--report-file",
          reportFile,
          "--status-file",
          statusFile,
        ],
        {
          cwd: ROOT,
          encoding: "utf8",
          env: {
            ...process.env,
            GITHUB_STEP_SUMMARY: stepSummaryFile,
            GITHUB_SERVER_URL: "https://github.com",
            GITHUB_REPOSITORY: "wingsky-1/dsh-plugin-hub",
            GITHUB_RUN_ID: "12345",
            GITHUB_RUN_ATTEMPT: "2",
          },
        },
      );

    const below = runReport();
    assert.equal(below.status, 1, below.stderr);
    assert.equal(JSON.parse(readFileSync(statusFile, "utf8")).code, 1);
    const reportText = readFileSync(reportFile, "utf8");
    assert.ok(reportText.includes("dsh-notifier"));
    assert.ok(
      reportText.includes(
        "- run: https://github.com/wingsky-1/dsh-plugin-hub/actions/runs/12345/attempts/2",
      ),
    );
    assert.ok(readFileSync(stepSummaryFile, "utf8").includes("# Quality Report"));

    const upstreamFault = runReport("failure");
    assert.equal(upstreamFault.status, 2);
    const faultStatus = JSON.parse(readFileSync(statusFile, "utf8"));
    assert.equal(faultStatus.code, 2);
    assert.ok(faultStatus.problems.some((problem) => problem.includes("measure")));

    const emptyDir = path.join(dir, "mutation-empty");
    mkdirSync(emptyDir, { recursive: true });
    const missing = runReport("success", emptyDir);
    assert.equal(missing.status, 2);
    const missingStatus = JSON.parse(readFileSync(statusFile, "utf8"));
    assert.ok(
      missingStatus.problems.some((problem) => problem.includes("missing mutation report")),
    );

    const badMutationDir = writeMutationReports(dir, shards, () => [{ status: "Killed" }]);
    const targetShard = shards[0];
    writeFileSync(
      path.join(badMutationDir, `${targetShard.id}.json`),
      JSON.stringify({
        files: { "not-in-shard.ts": { mutants: [{ status: "Killed" }] } },
      }),
      "utf8",
    );
    const badReport = runReport("success", badMutationDir);
    assert.equal(badReport.status, 2);
    const badStatus = JSON.parse(readFileSync(statusFile, "utf8"));
    assert.ok(
      badStatus.problems.some((problem) => problem.includes("unexpected file")),
      JSON.stringify(badStatus.problems),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI plan lists shard ids and writes shards JSON to GITHUB_OUTPUT", () => {
  const shards = deriveShards(ROOT, qualityUnits(ROOT), POLICY);
  const listing = spawnSync(process.execPath, ["ci/quality.mjs", "plan"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  assert.equal(listing.status, 0, listing.stderr);
  for (const shard of shards) {
    assert.ok(listing.stdout.includes(shard.id), `stdout missing ${shard.id}`);
  }

  const dir = mkdtempSync(path.join(tmpdir(), "quality-plan-"));
  try {
    const outputFile = path.join(dir, "github-output");
    writeFileSync(outputFile, "", "utf8");
    const result = spawnSync(process.execPath, ["ci/quality.mjs", "plan", "--github-output"], {
      cwd: ROOT,
      encoding: "utf8",
      env: { ...process.env, GITHUB_OUTPUT: outputFile },
    });
    assert.equal(result.status, 0, result.stderr);
    const lines = readFileSync(outputFile, "utf8")
      .split(/\r?\n/)
      .filter((line) => line.length > 0);
    assert.equal(lines.length, 1);
    assert.ok(lines[0].startsWith("shards="));
    const parsed = JSON.parse(lines[0].slice("shards=".length));
    assert.deepEqual(
      parsed,
      shards.map((shard) => ({
        id: shard.id,
        unit: shard.unit,
        timeoutMinutes: shard.timeoutMinutes,
      })),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const QUALITY_CLI = path.join(ROOT, "ci", "quality.mjs");

function createQualityWorkspace(dir, { runnerExit = 0 } = {}) {
  mkdirSync(path.join(dir, "ci"), { recursive: true });
  mkdirSync(path.join(dir, "packages", "dsh-demo", "src"), { recursive: true });
  writeFileSync(
    path.join(dir, "packages", "dsh-demo", "package.json"),
    JSON.stringify({ name: "@wingsky-1/dsh-demo", version: "0.0.1" }),
    "utf8",
  );
  writeFileSync(
    path.join(dir, "packages", "dsh-demo", "src", "a.ts"),
    "export const a = 1;\n",
    "utf8",
  );
  writeFileSync(
    path.join(dir, "ci", "policy.json"),
    JSON.stringify({
      schema: 1,
      protectedPaths: ["ci/**"],
      quality: {
        global: { lintWarnings: 0, complexity: { cyclomatic: 10, cognitive: 15 } },
        coverage: { include: ["packages/*/src/**/*.ts"], exclude: [] },
        mutation: { exclude: [], excludedMutations: [] },
        packages: {
          "dsh-demo": {
            coverage: { lines: 0, branches: 0, functions: 0, statements: 0 },
            mutation: { score: 0 },
          },
        },
      },
    }),
    "utf8",
  );
  writeFileSync(
    path.join(dir, "ci", "runner.mjs"),
    `console.log("stub-runner:" + process.argv.slice(2).join(" ")); process.exit(${runnerExit});\n`,
    "utf8",
  );
}

function createFakeQualityPnpmEnv(baseDir, recordFile, behavior = {}) {
  const cliDir = path.join(baseDir, "pnpm cli");
  const shimDir = path.join(baseDir, "pnpm shim");
  mkdirSync(cliDir, { recursive: true });
  mkdirSync(shimDir, { recursive: true });
  const cli = path.join(cliDir, "pnpm.cjs");
  writeFileSync(
    cli,
    [
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      "const argv = process.argv.slice(2);",
      `const recordFile = ${JSON.stringify(recordFile)};`,
      `const behavior = ${JSON.stringify(behavior)};`,
      "const calls = fs.existsSync(recordFile) ? JSON.parse(fs.readFileSync(recordFile, 'utf8')) : [];",
      "calls.push({ argv, cwd: process.cwd(), proxy: process.env.NODE_USE_ENV_PROXY ?? null });",
      "fs.writeFileSync(recordFile, JSON.stringify(calls, null, 2), 'utf8');",
      "if (argv[0] === 'test:contract') { process.exit(Number(behavior.contractExit ?? 0)); }",
      "if (argv[0] === 'exec' && argv[1] === 'vitest') {",
      "  if (behavior.writeCoverage !== false) {",
      "    fs.mkdirSync(path.join(process.cwd(), 'coverage'), { recursive: true });",
      "    fs.writeFileSync(path.join(process.cwd(), 'coverage', 'coverage-summary.json'), '{}', 'utf8');",
      "  }",
      "  process.exit(Number(behavior.coverageExit ?? 0));",
      "}",
      "if (argv[0] === 'exec' && argv[1] === 'stryker') {",
      "  const cfgPath = path.resolve(process.cwd(), argv[3]);",
      "  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));",
      "  const shouldWrite = behavior.writeOnRetryOnly ? cfg.vitest.related === false : behavior.writeMutation !== false;",
      "  if (shouldWrite) {",
      "    const out = path.resolve(process.cwd(), cfg.jsonReporter.fileName);",
      "    fs.mkdirSync(path.dirname(out), { recursive: true });",
      "    fs.writeFileSync(out, JSON.stringify({ files: {} }), 'utf8');",
      "  }",
      "  process.exit(Number(behavior.strykerExit ?? 0));",
      "}",
    ].join("\n"),
    "utf8",
  );

  const env = { ...process.env, NODE_USE_ENV_PROXY: "1" };
  delete env.npm_execpath;
  delete env.NPM_EXECPATH;
  if (process.platform === "win32") {
    const shim = path.join(shimDir, "pnpm.cmd");
    writeFileSync(shim, `@echo off\r\n"${process.execPath}" "${cli}" %*\r\n`, "utf8");
    env.PATH = `${shimDir};${process.env.PATH ?? ""}`;
    env.PATHEXT = ".CMD;.EXE";
  } else {
    const shim = path.join(shimDir, "pnpm");
    writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${cli}" "$@"\n`, {
      encoding: "utf8",
      mode: 0o755,
    });
    env.PATH = `${shimDir}:${process.env.PATH ?? ""}`;
  }
  return env;
}

test("CLI coverage invokes pnpm via resolved entrypoint, strips NODE_USE_ENV_PROXY, and propagates failures", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "quality-cov- "));
  try {
    createQualityWorkspace(dir);
    const recordFile = path.join(dir, "calls.json");
    const env = createFakeQualityPnpmEnv(dir, recordFile);
    const ok = spawnSync(process.execPath, [QUALITY_CLI, "coverage"], {
      cwd: dir,
      encoding: "utf8",
      env,
    });
    assert.equal(ok.status, 0, `${ok.stdout}\n${ok.stderr}`);
    const calls = JSON.parse(readFileSync(recordFile, "utf8"));
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].argv.slice(0, 4), ["exec", "vitest", "run", "--coverage"]);
    assert.equal(calls[0].proxy, null);

    const failEnv = createFakeQualityPnpmEnv(dir, path.join(dir, "fail-calls.json"), {
      coverageExit: 1,
    });
    const failed = spawnSync(process.execPath, [QUALITY_CLI, "coverage"], {
      cwd: dir,
      encoding: "utf8",
      env: failEnv,
    });
    assert.equal(failed.status, 1, `${failed.stdout}\n${failed.stderr}`);

    const missingEnv = { ...process.env, PATH: "" };
    delete missingEnv.Path;
    delete missingEnv.npm_execpath;
    delete missingEnv.NPM_EXECPATH;
    const missing = spawnSync(process.execPath, [QUALITY_CLI, "coverage"], {
      cwd: dir,
      encoding: "utf8",
      env: missingEnv,
    });
    assert.equal(missing.status, 2, `${missing.stdout}\n${missing.stderr}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI shard invokes Stryker through resolved pnpm and retries with full testInclude when empty", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "quality-shard- "));
  try {
    createQualityWorkspace(dir);
    const recordFile = path.join(dir, "shard-calls.json");
    const env = createFakeQualityPnpmEnv(dir, recordFile, { writeOnRetryOnly: true });
    const res = spawnSync(process.execPath, [QUALITY_CLI, "shard", "--id", "dsh-demo-entry"], {
      cwd: dir,
      encoding: "utf8",
      env,
    });
    assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
    const calls = JSON.parse(readFileSync(recordFile, "utf8"));
    assert.equal(calls.length, 2, "expected initial related run + retry run");
    assert.deepEqual(calls[0].argv.slice(0, 3), ["exec", "stryker", "run"]);
    assert.equal(calls[0].proxy, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI measure invokes runner, test:contract, and coverage in order and stops on failure", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "quality-measure- "));
  try {
    createQualityWorkspace(dir);
    const recordFile = path.join(dir, "measure-calls.json");
    const env = createFakeQualityPnpmEnv(dir, recordFile);
    const ok = spawnSync(process.execPath, [QUALITY_CLI, "measure"], {
      cwd: dir,
      encoding: "utf8",
      env,
    });
    assert.equal(ok.status, 0, `${ok.stdout}\n${ok.stderr}`);
    assert.match(ok.stdout, /stub-runner:local --all/);
    const calls = JSON.parse(readFileSync(recordFile, "utf8"));
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0].argv, ["test:contract"]);
    assert.deepEqual(calls[1].argv.slice(0, 4), ["exec", "vitest", "run", "--coverage"]);

    const failRecord = path.join(dir, "measure-fail-calls.json");
    const failEnv = createFakeQualityPnpmEnv(dir, failRecord, { contractExit: 1 });
    const failed = spawnSync(process.execPath, [QUALITY_CLI, "measure"], {
      cwd: dir,
      encoding: "utf8",
      env: failEnv,
    });
    assert.equal(failed.status, 1, `${failed.stdout}\n${failed.stderr}`);
    const failCalls = JSON.parse(readFileSync(failRecord, "utf8"));
    assert.equal(failCalls.length, 1, "coverage must not run after test:contract fails");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
