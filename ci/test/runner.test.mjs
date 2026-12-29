import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { classifyResult, expandCommand, githubUnitsOutput, spawnTask } from "../runner.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const RUNNER_CLI = path.join(REPO_ROOT, "ci", "runner.mjs");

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

function writeRepoFixture(root) {
  const pkgDir = path.join(root, "packages", "dsh-demo");
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(
    path.join(pkgDir, "package.json"),
    JSON.stringify({ name: "@wingsky-1/dsh-demo", version: "0.0.1" }),
    "utf8",
  );
  mkdirSync(path.join(root, "ci", "checks"), { recursive: true });
  mkdirSync(path.join(root, "ci", "test"), { recursive: true });
  for (const name of [
    "export-surface.mjs",
    "package-artifacts.mjs",
    "source-rules.mjs",
    "aggregate.mjs",
    "docs.mjs",
  ]) {
    writeFileSync(
      path.join(root, "ci", "checks", name),
      `console.log("stub-node:${name}:" + process.argv.slice(2).join(" "));\n`,
      "utf8",
    );
  }
  writeFileSync(
    path.join(root, "ci", "test", "stub.test.mjs"),
    'import test from "node:test"; test("stub", () => {});\n',
    "utf8",
  );
}

function createFakePnpmEnv(baseDir, recordFile, exitByArg = {}) {
  const cliDir = path.join(baseDir, "pnpm bin");
  const shimDir = path.join(baseDir, "shim bin");
  mkdirSync(cliDir, { recursive: true });
  mkdirSync(shimDir, { recursive: true });

  const cli = path.join(cliDir, "pnpm.cjs");
  writeFileSync(
    cli,
    [
      'const fs = require("node:fs");',
      "const argv = process.argv.slice(2);",
      `const recordFile = ${JSON.stringify(recordFile)};`,
      `const exitByArg = ${JSON.stringify(exitByArg)};`,
      "const calls = fs.existsSync(recordFile) ? JSON.parse(fs.readFileSync(recordFile, 'utf8')) : [];",
      "calls.push({ argv, cwd: process.cwd(), proxy: process.env.NODE_USE_ENV_PROXY ?? null });",
      "fs.writeFileSync(recordFile, JSON.stringify(calls, null, 2), 'utf8');",
      "for (const [needle, code] of Object.entries(exitByArg)) {",
      "  if (argv.includes(needle)) process.exit(Number(code));",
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

test("runner local --all executes pnpm and node tasks, strips NODE_USE_ENV_PROXY, and passes", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "runner-pnpm-pass- "));
  try {
    writeRepoFixture(dir);
    const recordFile = path.join(dir, "pnpm-calls.json");
    const env = createFakePnpmEnv(dir, recordFile);
    const res = spawnSync(process.execPath, [RUNNER_CLI, "local", "--all"], {
      cwd: dir,
      encoding: "utf8",
      env,
    });
    assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
    assert.match(res.stdout, /RESULT: PASS/);
    assert.match(res.stdout, /stub-node:export-surface\.mjs:/);
    assert.match(res.stdout, /stub-node:source-rules\.mjs:/);

    const calls = JSON.parse(readFileSync(recordFile, "utf8"));
    assert.deepEqual(
      calls.map((c) => c.argv),
      [
        ["--filter", "@wingsky-1/dsh-demo...", "build"],
        ["--filter", "./packages/dsh-demo", "--if-present", "test"],
        ["--filter", "./packages/dsh-demo", "--if-present", "typecheck"],
        ["lint"],
        ["format:check"],
      ],
    );
    for (const call of calls) {
      assert.equal(call.proxy, null, "NODE_USE_ENV_PROXY must be stripped for pnpm children");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runner propagates exit 1 from pnpm test task and skips remaining package tasks", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "runner-pnpm-fail-"));
  try {
    writeRepoFixture(dir);
    const recordFile = path.join(dir, "pnpm-calls.json");
    const env = createFakePnpmEnv(dir, recordFile, { test: 1 });
    const res = spawnSync(process.execPath, [RUNNER_CLI, "local", "--all"], {
      cwd: dir,
      encoding: "utf8",
      env,
    });
    assert.equal(res.status, 1, `${res.stdout}\n${res.stderr}`);
    assert.match(res.stdout, /pkg-build PASS/);
    assert.match(res.stdout, /pkg-test FAIL/);
    assert.match(res.stdout, /skip pkg-typecheck \(previous task failed\)/);
    assert.match(res.stdout, /skip pkg-export-surface \(previous task failed\)/);
    assert.match(res.stdout, /RESULT: FAIL/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runner maps unexpected pnpm exit code and missing pnpm CLI to GATE-FAULT exit 2", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "runner-pnpm-fault-"));
  try {
    writeRepoFixture(dir);
    const recordFile = path.join(dir, "pnpm-calls.json");
    const exit7Env = createFakePnpmEnv(dir, recordFile, { build: 7 });
    const unexpected = spawnSync(process.execPath, [RUNNER_CLI, "local", "--all"], {
      cwd: dir,
      encoding: "utf8",
      env: exit7Env,
    });
    assert.equal(unexpected.status, 2, `${unexpected.stdout}\n${unexpected.stderr}`);
    assert.match(unexpected.stdout, /pkg-build GATE-FAULT/);
    assert.match(unexpected.stdout, /unexpected exit 7/);
    assert.match(unexpected.stdout, /skip pkg-test \(previous task failed\)/);
    assert.match(unexpected.stdout, /RESULT: GATE-FAULT/);

    const missingEnv = { ...process.env, PATH: "" };
    delete missingEnv.Path;
    delete missingEnv.npm_execpath;
    delete missingEnv.NPM_EXECPATH;
    const missing = spawnSync(process.execPath, [RUNNER_CLI, "local", "--all"], {
      cwd: dir,
      encoding: "utf8",
      env: missingEnv,
    });
    assert.equal(missing.status, 2, `${missing.stdout}\n${missing.stderr}`);
    assert.match(missing.stdout, /pkg-build GATE-FAULT/);
    assert.match(missing.stdout, /RESULT: GATE-FAULT/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("spawnTask preserves timeout GATE-FAULT semantics and non-pnpm node execution", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "runner-spawntask-"));
  try {
    const cliDir = path.join(dir, "cli");
    const shimDir = path.join(dir, "shim");
    mkdirSync(cliDir, { recursive: true });
    mkdirSync(shimDir, { recursive: true });
    const cli = path.join(cliDir, "pnpm.cjs");
    writeFileSync(cli, "setTimeout(() => {}, 5000);\n", "utf8");

    const env = { ...process.env, NODE_USE_ENV_PROXY: "1" };
    delete env.npm_execpath;
    delete env.NPM_EXECPATH;
    if (process.platform === "win32") {
      writeFileSync(
        path.join(shimDir, "pnpm.cmd"),
        `@echo off\r\n"${process.execPath}" "${cli}" %*\r\n`,
        "utf8",
      );
      env.PATH = `${shimDir};${process.env.PATH ?? ""}`;
      env.PATHEXT = ".CMD;.EXE";
    } else {
      writeFileSync(
        path.join(shimDir, "pnpm"),
        `#!/bin/sh\nexec "${process.execPath}" "${cli}" "$@"\n`,
        { encoding: "utf8", mode: 0o755 },
      );
      env.PATH = `${shimDir}:${process.env.PATH ?? ""}`;
    }

    const timedOut = spawnTask(
      ["pnpm", "--slow"],
      { timeoutSeconds: 0.1 },
      { env, stdio: "pipe", encoding: "utf8" },
    );
    const outcome = classifyResult(timedOut);
    assert.equal(outcome.code, 2);
    assert.equal(outcome.verdict, "GATE-FAULT");
    assert.match(outcome.detail, /ETIMEDOUT|signal/i);

    const nodeRes = spawnTask(
      [
        process.execPath,
        "-e",
        "process.stdout.write(String(process.env.NODE_USE_ENV_PROXY ?? 'stripped'))",
      ],
      { timeoutSeconds: 10 },
      { env, stdio: "pipe", encoding: "utf8" },
    );
    assert.equal(nodeRes.status, 0);
    assert.equal(nodeRes.stdout, "stripped");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
