import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { parse } from "yaml";

const ROOT = path.resolve(import.meta.dirname, "..", "..");
const WORKFLOWS = path.join(ROOT, ".github", "workflows");

function loadReleaseWorkflow() {
  return parse(readFileSync(path.join(WORKFLOWS, "release.yml"), "utf8"));
}

function normalizeNeeds(needs) {
  if (needs === undefined) return [];
  return Array.isArray(needs) ? needs : [needs];
}

function jobPermissions(job) {
  return job && typeof job.permissions === "object" && job.permissions !== null
    ? job.permissions
    : {};
}

function assertNoWritePermissions(job, label) {
  assert.notEqual(job?.permissions, "write-all", `${label} must not use write-all`);
  for (const [scope, level] of Object.entries(jobPermissions(job))) {
    assert.notEqual(level, "write", `${label} must not grant ${scope}: write`);
  }
}

test("release.yml top-level permissions stay read-only", () => {
  const workflow = loadReleaseWorkflow();
  const top = jobPermissions(workflow);
  assert.equal(top.contents, "read");
  for (const scope of ["issues", "packages", "actions", "pull-requests", "id-token"]) {
    assert.notEqual(top[scope], "write", `top-level ${scope} must not be write`);
  }
  for (const [scope, level] of Object.entries(top)) {
    assert.notEqual(level, "write", `top-level permission ${scope} must not be write`);
  }
});

test("release.yml ref-guard inherits read-only permissions", () => {
  const workflow = loadReleaseWorkflow();
  assertNoWritePermissions(workflow.jobs["ref-guard"], "ref-guard");
});

test("release.yml quality reusable call keeps contents read and issues write", () => {
  const workflow = loadReleaseWorkflow();
  const quality = jobPermissions(workflow.jobs.quality);
  assert.equal(quality.contents, "read");
  assert.equal(quality.issues, "write");
});

test("release.yml publish job scopes contents: write only", () => {
  const workflow = loadReleaseWorkflow();
  const publish = workflow.jobs.publish;
  assert.notEqual(publish?.permissions, "write-all", "publish must not use write-all");
  const permissions = jobPermissions(publish);
  assert.equal(permissions.contents, "write");
  for (const scope of ["issues", "packages", "actions", "pull-requests", "id-token"]) {
    assert.notEqual(permissions[scope], "write", `publish ${scope} must not be write`);
  }
  for (const [scope, level] of Object.entries(permissions)) {
    if (scope === "contents") continue;
    assert.notEqual(level, "write", `publish permission ${scope} must not be write`);
  }
});

test("release.yml publish needs ref-guard and quality and stays tag-guarded", () => {
  const workflow = loadReleaseWorkflow();
  const publish = workflow.jobs.publish;
  const needs = [...normalizeNeeds(publish?.needs)].sort();
  assert.deepEqual(needs, ["quality", "ref-guard"]);
  assert.match(String(publish?.if ?? ""), /startsWith\(github\.ref,\s*'refs\/tags\/v'\)/);
});
