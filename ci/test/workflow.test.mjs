import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { parse } from "yaml";

const ROOT = path.resolve(import.meta.dirname, "..", "..");
const WORKFLOWS = path.join(ROOT, ".github", "workflows");
const UPLOAD_SHA = "ea165f8d65b6e75b540449e92b4886f43607fa02";

function loadWorkflow(name) {
  return parse(readFileSync(path.join(WORKFLOWS, name), "utf8"));
}

function normalizeNeeds(needs) {
  if (needs === undefined) return [];
  return Array.isArray(needs) ? needs : [needs];
}

function jobSteps(job) {
  return Array.isArray(job?.steps) ? job.steps : [];
}

function jobPermissions(job) {
  return job && typeof job.permissions === "object" && job.permissions !== null
    ? job.permissions
    : {};
}

function stepWith(step) {
  return step && typeof step.with === "object" && step.with !== null ? step.with : {};
}

function isCheckout(step) {
  return typeof step.uses === "string" && step.uses.startsWith("actions/checkout@");
}

test("all workflows parse as YAML mappings with jobs", () => {
  for (const name of ["ci.yml", "quality.yml", "release.yml"]) {
    const workflow = loadWorkflow(name);
    assert.equal(typeof workflow, "object", name);
    assert.equal(typeof workflow.jobs, "object", name);
  }
});

test("ci.yml checkouts fetch full history for diff base resolution", () => {
  const workflow = loadWorkflow("ci.yml");
  for (const jobName of ["plan", "package", "static", "win-package", "win-static"]) {
    const checkouts = jobSteps(workflow.jobs[jobName]).filter(isCheckout);
    assert.ok(checkouts.length >= 1, `${jobName} has no checkout step`);
    for (const step of checkouts) {
      assert.equal(stepWith(step)["fetch-depth"], 0, `${jobName} must fetch full history`);
    }
  }
});

function setupNodeVersion(job) {
  const step = jobSteps(job).find((item) =>
    String(item.uses ?? "").startsWith("actions/setup-node@"),
  );
  return stepWith(step)["node-version"];
}

test("ci.yml package and static jobs run Node 24 and 26 matrix", () => {
  const workflow = loadWorkflow("ci.yml");
  for (const jobName of ["package", "static", "win-package", "win-static"]) {
    const job = workflow.jobs[jobName];
    assert.deepEqual(job.strategy.matrix.node, ["24", "26"], `${jobName} node matrix`);
    assert.equal(setupNodeVersion(job), "${{ matrix.node }}", jobName);
  }
});

test("ci.yml Windows jobs are required in CI Gate without continue-on-error", () => {
  const workflow = loadWorkflow("ci.yml");
  for (const jobName of ["win-package", "win-static"]) {
    assert.notEqual(workflow.jobs[jobName]["continue-on-error"], true, jobName);
  }
  const needs = normalizeNeeds(workflow.jobs.gate.needs);
  for (const jobName of ["plan", "package", "static", "win-package", "win-static"]) {
    assert.ok(needs.includes(jobName), `CI Gate must need ${jobName}`);
  }
  const gateRun = String(jobSteps(workflow.jobs.gate)[0].run ?? "");
  for (const key of ["WIN_PACKAGE_RESULT", "WIN_STATIC_RESULT"]) {
    assert.ok(gateRun.includes(key), `CI Gate must assert ${key}`);
  }
});

test("quality.yml scopes issues:write to the report job", () => {
  const workflow = loadWorkflow("quality.yml");
  const top = jobPermissions(workflow);
  assert.equal(top["issues"], undefined);
  assert.equal(top.contents, "read");
  const report = jobPermissions(workflow.jobs.report);
  assert.equal(report["issues"], "write");
  assert.equal(report.contents, "read");
  for (const jobName of ["plan", "measure", "mutation"]) {
    assert.equal(jobPermissions(workflow.jobs[jobName])["issues"], undefined, jobName);
  }
});

test("quality.yml builds packages before running mutation shards", () => {
  const workflow = loadWorkflow("quality.yml");
  const steps = jobSteps(workflow.jobs.mutation);
  const buildIndex = steps.findIndex((step) => step.run === "pnpm build");
  const shardIndex = steps.findIndex((step) =>
    String(step.run ?? "").includes("node ci/quality.mjs shard"),
  );
  assert.ok(buildIndex >= 0, "mutation job must build packages");
  assert.ok(shardIndex >= 0, "mutation job must run a mutation shard");
  assert.ok(buildIndex < shardIndex, "build step must precede the shard run");
});

test("quality.yml runs mutation shards with max-parallel 16", () => {
  const workflow = loadWorkflow("quality.yml");
  const strategy = workflow.jobs.mutation?.strategy;
  assert.equal(strategy?.["max-parallel"], 16);
  assert.equal(strategy?.["fail-fast"], false);
  assert.ok(
    String(strategy?.matrix?.shard ?? "").includes("needs.plan.outputs.shards"),
    "mutation matrix must come from the plan job output",
  );
});

test("quality.yml uploads quality report artifacts", () => {
  const workflow = loadWorkflow("quality.yml");
  const steps = jobSteps(workflow.jobs.report);
  const upload = steps.find((step) => stepWith(step).name === "quality-report");
  assert.ok(upload, "report job must upload quality-report artifact");
  assert.equal(upload.if, "always()");
  assert.equal(upload.uses, `actions/upload-artifact@${UPLOAD_SHA}`);
  const config = stepWith(upload);
  assert.equal(config["if-no-files-found"], "warn");
  assert.match(String(config.path), /quality-report\.md/);
  assert.match(String(config.path), /quality-status\.json/);
});

test("release.yml quality call waits for ref-guard and publish waits for both", () => {
  const workflow = loadWorkflow("release.yml");
  assert.ok(normalizeNeeds(workflow.jobs.quality?.needs).includes("ref-guard"));
  const publishNeeds = [...normalizeNeeds(workflow.jobs.publish?.needs)].sort();
  assert.deepEqual(publishNeeds, ["quality", "ref-guard"]);
});
