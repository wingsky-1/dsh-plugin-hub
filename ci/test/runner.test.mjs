import test from "node:test";
import assert from "node:assert/strict";
import { classifyResult, expandCommand, githubUnitsOutput } from "../runner.mjs";

test("classifyResult maps exit 0 to PASS", () => {
  const result = classifyResult({ status: 0 });
  assert.equal(result.code, 0);
  assert.equal(result.verdict, "PASS");
  assert.equal(typeof result.detail, "string");
});

test("classifyResult maps exit 1 to FAIL", () => {
  const result = classifyResult({ status: 1 });
  assert.equal(result.code, 1);
  assert.equal(result.verdict, "FAIL");
  assert.equal(typeof result.detail, "string");
});

test("classifyResult maps exit 2 to GATE-FAULT", () => {
  const result = classifyResult({ status: 2 });
  assert.equal(result.code, 2);
  assert.equal(result.verdict, "GATE-FAULT");
  assert.ok(result.detail.includes("子门禁 exit 2"));
});

test("classifyResult reports spawn error code and message in detail", () => {
  const result = classifyResult({
    status: null,
    error: { code: "ENOENT", message: "spawn pnpm ENOENT" },
  });
  assert.equal(result.code, 2);
  assert.equal(result.verdict, "GATE-FAULT");
  assert.ok(result.detail.includes("ENOENT"));
  assert.ok(result.detail.includes("spawn pnpm ENOENT"));
});

test("classifyResult reports signal in detail", () => {
  const result = classifyResult({ status: null, signal: "SIGKILL" });
  assert.equal(result.code, 2);
  assert.equal(result.verdict, "GATE-FAULT");
  assert.ok(result.detail.includes("SIGKILL"));
});

test("classifyResult treats unknown null status as GATE-FAULT", () => {
  const result = classifyResult({ status: null });
  assert.equal(result.code, 2);
  assert.equal(result.verdict, "GATE-FAULT");
  assert.equal(typeof result.detail, "string");
  assert.ok(result.detail.length > 0);
});

test("expandCommand replaces path and name placeholders", () => {
  const unit = { path: "./packages/dsh-notifier", name: "@wingsky-1/dsh-notifier" };
  assert.deepEqual(expandCommand(["pnpm", "--filter", "{path}", "--if-present", "test"], unit), [
    "pnpm",
    "--filter",
    "./packages/dsh-notifier",
    "--if-present",
    "test",
  ]);
  assert.deepEqual(expandCommand(["pnpm", "--filter", "{name}...", "build"], unit), [
    "pnpm",
    "--filter",
    "@wingsky-1/dsh-notifier...",
    "build",
  ]);
});

test("expandCommand does not mutate the input command", () => {
  const command = ["pnpm", "--filter", "{path}", "test"];
  const unit = { path: "./shared", name: "@wingsky-1/dsh-shared" };
  const expanded = expandCommand(command, unit);
  assert.deepEqual(command, ["pnpm", "--filter", "{path}", "test"]);
  assert.deepEqual(expanded, ["pnpm", "--filter", "./shared", "test"]);
});

test("githubUnitsOutput returns __noop__ sentinel for empty units", () => {
  assert.equal(githubUnitsOutput([]), '["__noop__"]');
});

test("githubUnitsOutput serializes unit names as compact JSON", () => {
  assert.equal(githubUnitsOutput(["dsh-notifier"]), '["dsh-notifier"]');
  assert.equal(githubUnitsOutput(["shared", "dsh-notifier"]), '["shared","dsh-notifier"]');
});
