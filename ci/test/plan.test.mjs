import test from "node:test";
import assert from "node:assert/strict";
import { CHECKS } from "../manifest.mjs";
import { computePlan, discoverUnits, qualityUnits } from "../plan.mjs";

const ROOT = process.cwd();
const units = discoverUnits(ROOT);
const ALL_UNITS = [
  "shared",
  "dsh-mcp-manager",
  "dsh-notifier",
  "dsh-plugins-all",
  "dsh-provider-usage",
  "dsh-verify-isolated",
];
const PACKAGE_IDS = [
  "pkg-build",
  "pkg-test",
  "pkg-typecheck",
  "pkg-export-surface",
  "pkg-artifacts",
];
const CODE_STATIC_IDS = ["lint", "format", "source-rules", "aggregate"];

function planFor(files, event = "pr") {
  return computePlan({ event, files, units });
}

test("discoverUnits finds shared and all workspace packages", () => {
  const names = units.map((unit) => unit.unit);
  for (const expected of ALL_UNITS) {
    assert.ok(names.includes(expected), `missing unit ${expected}`);
  }
  const notifier = units.find((unit) => unit.unit === "dsh-notifier");
  assert.equal(notifier.path, "./packages/dsh-notifier");
  assert.equal(notifier.name, "@wingsky-1/dsh-notifier");
  assert.ok(notifier.deps.includes("@wingsky-1/dsh-shared"));
  const shared = units.find((unit) => unit.unit === "shared");
  assert.equal(shared.path, "./shared");
  assert.equal(shared.name, "@wingsky-1/dsh-shared");
});

test("qualityUnits returns shared plus packages with src, sorted", () => {
  assert.deepEqual(qualityUnits(ROOT), [
    "shared",
    "dsh-mcp-manager",
    "dsh-notifier",
    "dsh-provider-usage",
    "dsh-verify-isolated",
  ]);
});

test("qualityUnits excludes dsh-plugins-all (no src dir)", () => {
  assert.ok(!qualityUnits(ROOT).includes("dsh-plugins-all"));
});

test("package source change affects that package and code static checks", () => {
  const plan = planFor(["packages/dsh-notifier/src/index.ts"]);
  assert.equal(plan.event, "pr");
  assert.deepEqual(plan.units, ["dsh-notifier"]);
  assert.deepEqual(plan.categories, {
    code: true,
    docs: false,
    ci: false,
    policy: false,
  });
  assert.deepEqual(
    plan.jobs.package.map((check) => check.id),
    PACKAGE_IDS,
  );
  assert.deepEqual(
    plan.jobs.static.map((check) => check.id),
    CODE_STATIC_IDS,
  );
});

test("package markdown change is docs-only", () => {
  const plan = planFor(["packages/dsh-notifier/README.md"]);
  assert.deepEqual(plan.units, []);
  assert.deepEqual(plan.categories, {
    code: false,
    docs: true,
    ci: false,
    policy: false,
  });
  assert.deepEqual(plan.jobs.package, []);
  assert.deepEqual(
    plan.jobs.static.map((check) => check.id),
    ["docs"],
  );
});

test("shared change fans out to shared and every dependent package", () => {
  const plan = planFor(["shared/host-utils.ts"]);
  assert.deepEqual([...plan.units].sort(), [...ALL_UNITS].sort());
  assert.equal(plan.categories.code, true);
  assert.equal(plan.categories.docs, false);
  assert.equal(plan.categories.ci, false);
  assert.equal(plan.categories.policy, false);
  assert.deepEqual(
    plan.jobs.package.map((check) => check.id),
    PACKAGE_IDS,
  );
  assert.deepEqual(
    plan.jobs.static.map((check) => check.id),
    CODE_STATIC_IDS,
  );
});

test("root and docs markdown are docs-only", () => {
  const plan = planFor(["README.md", "docs/foo.md"]);
  assert.deepEqual(plan.units, []);
  assert.deepEqual(plan.categories, {
    code: false,
    docs: true,
    ci: false,
    policy: false,
  });
  assert.deepEqual(plan.jobs.package, []);
  assert.deepEqual(
    plan.jobs.static.map((check) => check.id),
    ["docs"],
  );
});

test("ci source change runs ci-self-test plus code checks", () => {
  const plan = planFor(["ci/runner.mjs"]);
  assert.deepEqual(plan.units, []);
  assert.deepEqual(plan.categories, {
    code: true,
    docs: false,
    ci: true,
    policy: false,
  });
  assert.deepEqual(plan.jobs.package, []);
  assert.deepEqual(
    plan.jobs.static.map((check) => check.id),
    ["lint", "format", "source-rules", "aggregate", "ci-self-test"],
  );
});

test(".github workflow change runs ci-self-test only", () => {
  const plan = planFor([".github/workflows/ci.yml"]);
  assert.deepEqual(plan.units, []);
  assert.deepEqual(plan.categories, {
    code: false,
    docs: false,
    ci: true,
    policy: false,
  });
  assert.deepEqual(plan.jobs.package, []);
  assert.deepEqual(
    plan.jobs.static.map((check) => check.id),
    ["ci-self-test"],
  );
});

test("ci/policy.json is policy-only", () => {
  const plan = planFor(["ci/policy.json"]);
  assert.deepEqual(plan.units, []);
  assert.deepEqual(plan.categories, {
    code: false,
    docs: false,
    ci: false,
    policy: true,
  });
  assert.deepEqual(plan.jobs.package, []);
  assert.deepEqual(plan.jobs.static, []);
});

test("pnpm-lock.yaml affects all units and code", () => {
  const plan = planFor(["pnpm-lock.yaml"]);
  assert.deepEqual([...plan.units].sort(), [...ALL_UNITS].sort());
  assert.equal(plan.categories.code, true);
  assert.deepEqual(
    plan.jobs.package.map((check) => check.id),
    PACKAGE_IDS,
  );
  assert.deepEqual(
    plan.jobs.static.map((check) => check.id),
    CODE_STATIC_IDS,
  );
});

test("unmatched path fails safe to all units and code", () => {
  const plan = planFor(["weird/unmatched.bin"]);
  assert.deepEqual([...plan.units].sort(), [...ALL_UNITS].sort());
  assert.equal(plan.categories.code, true);
  assert.equal(plan.categories.docs, false);
  assert.deepEqual(
    plan.jobs.package.map((check) => check.id),
    PACKAGE_IDS,
  );
  assert.deepEqual(
    plan.jobs.static.map((check) => check.id),
    CODE_STATIC_IDS,
  );
});

test("doc file mixed with code sets both categories", () => {
  const plan = planFor(["README.md", "packages/dsh-notifier/src/index.ts"]);
  assert.deepEqual(plan.units, ["dsh-notifier"]);
  assert.equal(plan.categories.docs, true);
  assert.equal(plan.categories.code, true);
  assert.deepEqual(
    plan.jobs.static.map((check) => check.id),
    ["lint", "format", "source-rules", "aggregate", "docs"],
  );
});

test("manifest integrity", () => {
  assert.deepEqual(
    CHECKS.map((check) => check.id),
    [
      "pkg-build",
      "pkg-test",
      "pkg-typecheck",
      "pkg-export-surface",
      "pkg-artifacts",
      "lint",
      "format",
      "source-rules",
      "aggregate",
      "docs",
      "ci-self-test",
    ],
  );
  const ids = new Set();
  const allowedSelects = new Set(["units", "code", "docs", "ci", "policy", "always"]);
  for (const check of CHECKS) {
    assert.ok(!ids.has(check.id), `duplicate id ${check.id}`);
    ids.add(check.id);
    assert.ok(check.job === "package" || check.job === "static", `bad job ${check.job}`);
    assert.ok(allowedSelects.has(check.select), `bad select ${check.select}`);
    assert.ok(Array.isArray(check.command) && check.command.length > 0);
    assert.ok(
      check.command[0] === "pnpm" || check.command[0] === "node",
      `bad command binary for ${check.id}`,
    );
    assert.ok(Number.isFinite(check.timeoutSeconds) && check.timeoutSeconds > 0);
    assert.ok(check.lanes.includes("pr") && check.lanes.includes("main"));
    assert.ok(typeof check.why === "string" && check.why.length > 0);
  }
  const jobTimeoutSeconds = 600;
  for (const job of ["package", "static"]) {
    const total = CHECKS.filter((check) => check.job === job).reduce(
      (sum, check) => sum + check.timeoutSeconds,
      0,
    );
    assert.ok(
      total <= jobTimeoutSeconds,
      `${job} check timeouts sum to ${total}s (> ${jobTimeoutSeconds}s job timeout)`,
    );
  }
});
