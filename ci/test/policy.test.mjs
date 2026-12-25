import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { POLICY_SCHEMA, comparePolicy, redLineProblems } from "../policy-compare.mjs";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const UNITS = ["shared", "dsh-notifier"];

function unit(coverage, mutation) {
  return {
    coverage: {
      lines: coverage,
      branches: coverage,
      functions: coverage,
      statements: coverage,
    },
    mutation: { score: mutation },
  };
}

function makePolicy() {
  return {
    schema: 1,
    protectedPaths: [".github/**", ".dsh/skills/**", "ci/**", "packages/*/export-surface.json"],
    quality: {
      global: { lintWarnings: 0, complexity: { cyclomatic: 10, cognitive: 15 } },
      coverage: {
        include: [
          "packages/*/src/**/*.{ts,tsx,mjs}",
          "shared/*.ts",
          "shared/client/*.ts",
          "shared/client/**/*.{ts,tsx}",
        ],
        exclude: ["**/*.d.ts", "**/*.d.mts"],
      },
      mutation: {
        exclude: ["**/interface.ts", "**/deps.ts"],
        excludedMutations: ["StringLiteral", "ArrayLiteral", "ObjectLiteral", "TemplateLiteral"],
      },
      packages: {
        shared: unit(50, 0),
        "dsh-notifier": unit(80, 92),
      },
    },
  };
}

function assertSameSet(actual, expected, label) {
  assert.deepEqual([...actual].sort(), [...expected].sort(), label);
}

test("equal valid policies pass", () => {
  const result = comparePolicy(makePolicy(), makePolicy(), UNITS);
  assert.equal(result.code, 0);
  assert.deepEqual(result.problems, []);
});

test("decreasing any unit coverage metric is a weakening", () => {
  for (const metric of ["lines", "branches", "functions", "statements"]) {
    const base = makePolicy();
    const head = makePolicy();
    head.quality.packages.shared.coverage[metric] = 49;
    const result = comparePolicy(base, head, UNITS);
    assert.equal(result.code, 1, metric);
    assert.ok(
      result.problems.some((problem) =>
        problem.includes(`quality.packages.shared.coverage.${metric}`),
      ),
      `expected path for ${metric}; got ${JSON.stringify(result.problems)}`,
    );
  }
});

test("decreasing mutation score is a weakening", () => {
  const base = makePolicy();
  const head = makePolicy();
  head.quality.packages["dsh-notifier"].mutation.score = 91;
  const result = comparePolicy(base, head, UNITS);
  assert.equal(result.code, 1);
  assert.ok(
    result.problems.some((problem) =>
      problem.includes("quality.packages.dsh-notifier.mutation.score"),
    ),
  );
});

test("initial calibration allows a one-time package floor decrease with a notice", () => {
  const base = makePolicy();
  const head = makePolicy();
  head.initialCalibrationApplied = true;
  head.quality.packages["dsh-notifier"].mutation.score = 86;
  head.quality.packages.shared.coverage.lines = 40;
  const result = comparePolicy(base, head, UNITS);
  assert.equal(result.code, 0);
  assert.deepEqual(result.problems, []);
  assert.ok(result.notices.some((notice) => notice.includes("initial calibration")));
  assert.ok(
    result.notices.some((notice) =>
      notice.includes("quality.packages.dsh-notifier.mutation.score decreased from 92 to 86"),
    ),
  );
});

test("initial calibration is one-shot and cannot be removed in later policies", () => {
  const calibratedBase = makePolicy();
  calibratedBase.initialCalibrationApplied = true;

  const lowerAgain = makePolicy();
  lowerAgain.initialCalibrationApplied = true;
  lowerAgain.quality.packages["dsh-notifier"].mutation.score = 85;
  assert.equal(comparePolicy(calibratedBase, lowerAgain, UNITS).code, 1);

  const removedFlag = makePolicy();
  removedFlag.quality.packages["dsh-notifier"].mutation.score = 86;
  const removed = comparePolicy(calibratedBase, removedFlag, UNITS);
  assert.equal(removed.code, 1);
  assert.ok(removed.problems.some((problem) => problem.includes("initialCalibrationApplied")));
});

test("methodology calibration allows one more one-shot floor decrease after initial calibration", () => {
  const base = makePolicy();
  base.initialCalibrationApplied = true;
  base.quality.packages["dsh-notifier"].mutation.score = 86;
  const head = makePolicy();
  head.initialCalibrationApplied = true;
  head.methodologyCalibrationApplied = true;
  head.quality.packages["dsh-notifier"].mutation.score = 84;
  const result = comparePolicy(base, head, UNITS);
  assert.equal(result.code, 0);
  assert.deepEqual(result.problems, []);
  assert.ok(result.notices.some((notice) => notice.includes("methodology calibration enabled")));
  assert.ok(
    result.notices.some((notice) =>
      notice.includes("quality.packages.dsh-notifier.mutation.score decreased from 86 to 84"),
    ),
  );

  const lowerAgain = makePolicy();
  lowerAgain.initialCalibrationApplied = true;
  lowerAgain.methodologyCalibrationApplied = true;
  lowerAgain.quality.packages["dsh-notifier"].mutation.score = 83;
  assert.equal(comparePolicy(head, lowerAgain, UNITS).code, 1);

  const removed = makePolicy();
  removed.initialCalibrationApplied = true;
  removed.quality.packages["dsh-notifier"].mutation.score = 84;
  const removedResult = comparePolicy(head, removed, UNITS);
  assert.equal(removedResult.code, 1);
  assert.ok(
    removedResult.problems.some((problem) => problem.includes("methodologyCalibrationApplied")),
  );
});

test("initial calibration does not relax global thresholds or measurement lists", () => {
  const base = makePolicy();
  const globalWeakened = makePolicy();
  globalWeakened.initialCalibrationApplied = true;
  globalWeakened.quality.global.lintWarnings = 1;
  assert.equal(comparePolicy(base, globalWeakened, UNITS).code, 1);

  const listWeakened = makePolicy();
  listWeakened.initialCalibrationApplied = true;
  listWeakened.quality.mutation.exclude.push("**/generated.ts");
  assert.equal(comparePolicy(base, listWeakened, UNITS).code, 1);
});

test("initialCalibrationApplied must be a boolean when present", () => {
  const base = makePolicy();
  const head = makePolicy();
  head.initialCalibrationApplied = "true";
  assert.equal(comparePolicy(base, head, UNITS).code, 2);

  const badBase = makePolicy();
  badBase.initialCalibrationApplied = 1;
  assert.equal(comparePolicy(badBase, makePolicy(), UNITS).code, 2);
});

test("increasing quality floors is allowed", () => {
  const base = makePolicy();
  const head = makePolicy();
  head.quality.packages.shared.coverage.lines = 60;
  head.quality.packages["dsh-notifier"].mutation.score = 95;
  const result = comparePolicy(base, head, UNITS);
  assert.equal(result.code, 0);
  assert.deepEqual(result.problems, []);
});

test("weakening global thresholds is a weakening", () => {
  const cases = [
    [
      "quality.global.lintWarnings",
      (policy) => {
        policy.quality.global.lintWarnings = 1;
      },
    ],
    [
      "quality.global.complexity.cyclomatic",
      (policy) => {
        policy.quality.global.complexity.cyclomatic = 11;
      },
    ],
    [
      "quality.global.complexity.cognitive",
      (policy) => {
        policy.quality.global.complexity.cognitive = 16;
      },
    ],
  ];
  for (const [metricPath, weaken] of cases) {
    const base = makePolicy();
    const head = makePolicy();
    weaken(head);
    const result = comparePolicy(base, head, UNITS);
    assert.equal(result.code, 1, metricPath);
    assert.ok(
      result.problems.some((problem) => problem.includes(metricPath)),
      `expected path ${metricPath}; got ${JSON.stringify(result.problems)}`,
    );
  }
});

test("tightening global thresholds is allowed", () => {
  const base = makePolicy();
  base.quality.global.lintWarnings = 2;
  base.quality.global.complexity.cyclomatic = 20;
  base.quality.global.complexity.cognitive = 30;
  const head = makePolicy();
  const result = comparePolicy(base, head, UNITS);
  assert.equal(result.code, 0);
});

test("deleting an existing unit entry while the unit still exists is a weakening", () => {
  const base = makePolicy();
  const head = makePolicy();
  delete head.quality.packages["dsh-notifier"];
  const result = comparePolicy(base, head, UNITS);
  assert.equal(result.code, 1);
  assert.ok(result.problems.some((problem) => problem.includes("quality.packages.dsh-notifier")));
});

test("deleting a retired unit entry is allowed with a notice", () => {
  const base = makePolicy();
  const head = makePolicy();
  delete head.quality.packages["dsh-notifier"];
  const result = comparePolicy(base, head, ["shared"]);
  assert.equal(result.code, 0);
  assert.deepEqual(result.problems, []);
  assert.ok(result.notices.some((notice) => notice.includes("dsh-notifier")));
});

test("missing policy entry for an existing quality unit is a validation failure", () => {
  const base = makePolicy();
  const head = makePolicy();
  const result = comparePolicy(base, head, ["shared", "dsh-notifier", "dsh-mcp-manager"]);
  assert.equal(result.code, 1);
  assert.ok(
    result.problems.some((problem) => problem.includes("quality.packages.dsh-mcp-manager")),
  );
});

test("deleting any protected path entry is a weakening", () => {
  const base = makePolicy();
  for (const pattern of base.protectedPaths) {
    const head = makePolicy();
    head.protectedPaths = head.protectedPaths.filter((entry) => entry !== pattern);
    const result = comparePolicy(base, head, UNITS);
    assert.equal(result.code, 1, pattern);
    assert.ok(result.problems.some((problem) => problem.includes(pattern)));
  }
});

test("adding a protected path entry is allowed", () => {
  const base = makePolicy();
  const head = makePolicy();
  head.protectedPaths.push("tools/**");
  const result = comparePolicy(base, head, UNITS);
  assert.equal(result.code, 0);
});

test("deleting a metric key present in base is a weakening", () => {
  const base = makePolicy();
  const head = makePolicy();
  delete head.quality.packages.shared.coverage.branches;
  const result = comparePolicy(base, head, UNITS);
  assert.equal(result.code, 1);
  assert.ok(
    result.problems.some((problem) =>
      problem.includes("quality.packages.shared.coverage.branches"),
    ),
  );
});

test("deleting a global threshold key present in base is a weakening", () => {
  const base = makePolicy();
  const head = makePolicy();
  delete head.quality.global.complexity.cognitive;
  const result = comparePolicy(base, head, UNITS);
  assert.equal(result.code, 1);
  assert.ok(
    result.problems.some((problem) => problem.includes("quality.global.complexity.cognitive")),
  );
});

test("deleting a required list present in base is a weakening", () => {
  const base = makePolicy();
  for (const key of ["include", "exclude"]) {
    const head = makePolicy();
    delete head.quality.coverage[key];
    const result = comparePolicy(base, head, UNITS);
    assert.equal(result.code, 1, key);
  }
  const head = makePolicy();
  delete head.quality.mutation.excludedMutations;
  assert.equal(comparePolicy(base, head, UNITS).code, 1);
});

test("removing a coverage.include entry is a weakening", () => {
  const base = makePolicy();
  const head = makePolicy();
  head.quality.coverage.include = head.quality.coverage.include.filter(
    (entry) => entry !== "shared/*.ts",
  );
  const result = comparePolicy(base, head, UNITS);
  assert.equal(result.code, 1);
  assert.ok(
    result.problems.some(
      (problem) =>
        problem.includes("quality.coverage.include") &&
        problem.includes("shared/*.ts") &&
        problem.includes("removed"),
    ),
  );
});

test("adding an exclusion list entry is a weakening", () => {
  const cases = [
    [
      "quality.coverage.exclude",
      (policy) => policy.quality.coverage.exclude.push("**/*.spec.ts"),
      "**/*.spec.ts",
    ],
    [
      "quality.mutation.exclude",
      (policy) => policy.quality.mutation.exclude.push("**/generated.ts"),
      "**/generated.ts",
    ],
    [
      "quality.mutation.excludedMutations",
      (policy) => policy.quality.mutation.excludedMutations.push("BooleanLiteral"),
      "BooleanLiteral",
    ],
  ];
  for (const [listPath, weaken, entry] of cases) {
    const base = makePolicy();
    const head = makePolicy();
    weaken(head);
    const result = comparePolicy(base, head, UNITS);
    assert.equal(result.code, 1, listPath);
    assert.ok(
      result.problems.some(
        (problem) =>
          problem.includes(listPath) && problem.includes(entry) && problem.includes("added"),
      ),
      `expected added-entry problem for ${listPath}; got ${JSON.stringify(result.problems)}`,
    );
  }
});

test("adding an include entry or removing an exclusion entry is allowed", () => {
  const base = makePolicy();
  const head = makePolicy();
  head.quality.coverage.include.push("scripts/**/*.ts");
  head.quality.coverage.exclude = head.quality.coverage.exclude.filter(
    (entry) => entry !== "**/*.d.mts",
  );
  head.quality.mutation.exclude.pop();
  head.quality.mutation.excludedMutations.shift();
  const result = comparePolicy(base, head, UNITS);
  assert.equal(result.code, 0);
  assert.deepEqual(result.problems, []);
});

test("required list comparisons are order-insensitive", () => {
  const base = makePolicy();
  const head = makePolicy();
  head.quality.coverage.include = [...head.quality.coverage.include].reverse();
  head.quality.coverage.exclude = [...head.quality.coverage.exclude].reverse();
  head.quality.mutation.exclude = [...head.quality.mutation.exclude].reverse();
  head.quality.mutation.excludedMutations = [...head.quality.mutation.excludedMutations].reverse();
  const result = comparePolicy(base, head, UNITS);
  assert.equal(result.code, 0);
  assert.deepEqual(result.problems, []);
});

test("deleting the quality key from head is a weakening verdict without throwing", () => {
  const base = makePolicy();
  const head = { schema: 1 };
  const result = comparePolicy(base, head, UNITS);
  assert.equal(result.code, 1);
  assert.ok(result.problems.length > 0);
});

test("malformed non-object quality in head is a gate fault", () => {
  const base = makePolicy();
  const head = { ...makePolicy(), quality: [] };
  const result = comparePolicy(base, head, UNITS);
  assert.equal(result.code, 2);
});

test("malformed or invalid head values are gate faults", () => {
  const cases = [
    [
      "new unit missing required metric",
      (head) => {
        head.quality.packages["dsh-verify-isolated"] = {
          coverage: { lines: 0, branches: 0, functions: 0 },
          mutation: { score: 0 },
        };
      },
    ],
    [
      "non-number coverage value",
      (head) => {
        head.quality.packages.shared.coverage.lines = "50";
      },
    ],
    [
      "negative coverage value",
      (head) => {
        head.quality.packages.shared.coverage.branches = -1;
      },
    ],
    [
      "negative mutation score",
      (head) => {
        head.quality.packages.shared.mutation.score = -1;
      },
    ],
    [
      "malformed new unit entry",
      (head) => {
        head.quality.packages["dsh-verify-isolated"] = null;
      },
    ],
    [
      "malformed complexity value",
      (head) => {
        head.quality.global.complexity.cognitive = "15";
      },
    ],
    [
      "malformed complexity container",
      (head) => {
        head.quality.global.complexity = null;
      },
    ],
    [
      "malformed coverage include",
      (head) => {
        head.quality.coverage.include = "packages/*/src/**/*.ts";
      },
    ],
    [
      "malformed protectedPaths",
      (head) => {
        head.protectedPaths = "ci/**";
      },
    ],
    [
      "malformed packages container",
      (head) => {
        head.quality.packages = [];
      },
    ],
    [
      "malformed quality container",
      (head) => {
        head.quality = null;
      },
    ],
  ];
  for (const [label, mutate] of cases) {
    const base = makePolicy();
    const head = makePolicy();
    mutate(head);
    const result = comparePolicy(base, head, UNITS);
    assert.equal(result.code, 2, label);
    assert.ok(result.problems.length > 0, label);
  }
});

test("bootstrap from missing base policy is allowed with a notice", () => {
  const result = comparePolicy(null, makePolicy(), UNITS);
  assert.equal(result.code, 0);
  assert.deepEqual(result.problems, []);
  assert.ok(result.notices.includes("base policy missing"));
});

test("bootstrap with malformed head policy is a gate fault", () => {
  const head = makePolicy();
  head.quality.packages.shared.coverage.lines = -1;
  const result = comparePolicy(null, head, UNITS);
  assert.equal(result.code, 2);
});

test("deleting head policy is a weakening", () => {
  const result = comparePolicy(makePolicy(), null, UNITS);
  assert.equal(result.code, 1);
  assert.ok(result.problems.length > 0);
});

test("missing policy on both sides is a gate fault", () => {
  const result = comparePolicy(null, null, UNITS);
  assert.equal(result.code, 2);
});

test("unknown schema on either side is a gate fault", () => {
  const headUnknown = makePolicy();
  headUnknown.schema = 99;
  assert.equal(comparePolicy(makePolicy(), headUnknown, UNITS).code, 2);
  assert.equal(comparePolicy(null, headUnknown, UNITS).code, 2);

  const baseUnknown = makePolicy();
  baseUnknown.schema = 99;
  assert.equal(comparePolicy(baseUnknown, makePolicy(), UNITS).code, 2);
});

test("redLineProblems suppresses all protected path problems with approved label", () => {
  const problems = redLineProblems(
    ["ci/runner.mjs", "src.ts"],
    ["approved"],
    [".github/**", "ci/**"],
  );
  assert.deepEqual(problems, []);
});

test("approved label must be exact", () => {
  const protectedPaths = [".github/**", "ci/**"];
  assert.equal(redLineProblems(["ci/runner.mjs"], ["approved "], protectedPaths).length, 1);
  assert.equal(redLineProblems(["ci/runner.mjs"], ["Approved"], protectedPaths).length, 1);
  assert.equal(
    redLineProblems(["ci/runner.mjs"], ["zone:auto", "approved"], protectedPaths).length,
    0,
  );
});

test("protected file without approved label is a problem", () => {
  const problems = redLineProblems(["ci/runner.mjs"], [], [".github/**", "ci/**"]);
  assert.equal(problems.length, 1);
  assert.ok(problems[0].includes("ci/runner.mjs"));
});

test("non-trigger labels do not approve protected paths", () => {
  const problems = redLineProblems(
    [".github/workflows/ci.yml"],
    ["zone:auto"],
    [".github/**", "ci/**"],
  );
  assert.equal(problems.length, 1);
  assert.ok(problems[0].includes(".github/workflows/ci.yml"));
});

test("unprotected file produces no problems", () => {
  assert.deepEqual(redLineProblems(["README.md"], [], [".github/**", "ci/**"]), []);
});

test("nested protected paths match recursive globs", () => {
  const problems = redLineProblems(["ci/sub/dir/file.mjs"], [], ["ci/**"]);
  assert.equal(problems.length, 1);
  assert.ok(problems[0].includes("ci/sub/dir/file.mjs"));
});

test("one problem per matching protected file", () => {
  const problems = redLineProblems(
    ["ci/a.mjs", "src.ts", ".github/workflows/x.yml", "README.md"],
    [],
    [".github/**", "ci/**"],
  );
  assert.equal(problems.length, 2);
  assert.ok(problems.some((problem) => problem.includes("ci/a.mjs")));
  assert.ok(problems.some((problem) => problem.includes(".github/workflows/x.yml")));
});

test("package export surface baseline is protected", () => {
  const problems = redLineProblems(
    ["packages/dsh-notifier/export-surface.json", "packages/dsh-notifier/src/index.ts"],
    [],
    ["packages/*/export-surface.json"],
  );
  assert.equal(problems.length, 1);
  assert.ok(problems[0].includes("packages/dsh-notifier/export-surface.json"));
});

test("ci/policy.json has the schema-1 policy shape and required entries", () => {
  const policyPath = path.join(TEST_DIR, "..", "policy.json");
  const policy = JSON.parse(readFileSync(policyPath, "utf8"));
  assert.equal(policy.schema, POLICY_SCHEMA);
  assert.equal(policy.initialCalibrationApplied, true);
  assert.equal(policy.methodologyCalibrationApplied, true);
  assert.deepEqual(policy.protectedPaths, [
    ".github/**",
    ".dsh/skills/**",
    "ci/**",
    "packages/*/export-surface.json",
  ]);
  assert.deepEqual(policy.quality.global, {
    lintWarnings: 0,
    complexity: { cyclomatic: 10, cognitive: 15 },
  });
  assert.deepEqual(policy.quality.coverage.include, [
    "packages/*/src/**/*.{ts,tsx,mjs}",
    "shared/*.ts",
    "shared/client/*.ts",
    "shared/client/**/*.{ts,tsx}",
  ]);
  assertSameSet(
    policy.quality.coverage.exclude,
    [
      "**/*.d.ts",
      "**/*.d.mts",
      "**/*.ps1",
      "**/*.md",
      "**/*.css",
      "shared/**/*.js",
      "shared/*.tsbuildinfo",
      "shared/package.json",
    ],
    "quality.coverage.exclude",
  );
  assert.deepEqual(policy.quality.mutation.excludedMutations, [
    "StringLiteral",
    "ArrayLiteral",
    "ObjectLiteral",
    "TemplateLiteral",
  ]);
  assertSameSet(
    policy.quality.mutation.exclude,
    [
      "**/interface.ts",
      "**/deps.ts",
      "**/*.d.ts",
      "**/*.d.mts",
      "**/*.ps1",
      "packages/dsh-provider-usage/src/server/adapters/*.mjs",
    ],
    "quality.mutation.exclude",
  );
  const units = [
    "shared",
    "dsh-mcp-manager",
    "dsh-notifier",
    "dsh-provider-usage",
    "dsh-verify-isolated",
  ];
  assertSameSet(Object.keys(policy.quality.packages), units, "quality.packages");
  const bootstrap = comparePolicy(null, policy, units);
  assert.equal(bootstrap.code, 0);
  assert.ok(bootstrap.notices.includes("base policy missing"));
});
