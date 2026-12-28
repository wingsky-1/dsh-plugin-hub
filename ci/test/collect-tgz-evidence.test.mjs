import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  SHA_FILENAME,
  LOG_FILENAME,
  packAll,
  writeEvidence,
} from "../../scripts/release/collect-tgz-evidence.mjs";

function createFakePnpmEnv(baseDir, recordFile, { failOnPkg = null } = {}) {
  const cliDir = path.join(baseDir, "pnpm runtime");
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
      `const failOnPkg = ${JSON.stringify(failOnPkg)};`,
      "const records = fs.existsSync(recordFile) ? JSON.parse(fs.readFileSync(recordFile, 'utf8')) : [];",
      "records.push({ argv, cwd: process.cwd() });",
      "fs.writeFileSync(recordFile, JSON.stringify(records, null, 2), 'utf8');",
      "const filterIdx = argv.indexOf('--filter');",
      "const pkg = filterIdx >= 0 ? argv[filterIdx + 1] : '';",
      "if (failOnPkg && pkg === failOnPkg) { process.stderr.write('simulated pack failure'); process.exit(1); }",
      "const destIdx = argv.indexOf('--pack-destination');",
      "const dest = destIdx >= 0 ? argv[destIdx + 1] : process.cwd();",
      "const safeName = pkg.replace(/^@/, '').replace(/\\//g, '-') + '-0.0.1.tgz';",
      "fs.writeFileSync(path.join(dest, safeName), 'fake-tgz:' + pkg, 'utf8');",
    ].join("\n"),
    "utf8",
  );

  const env = { ...process.env };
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

test("packAll resolves pnpm invocation, preserves cwd and space-containing destination, and produces tgz", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "tgz-evidence-pack- "));
  try {
    const recordFile = path.join(dir, "calls.json");
    const workDir = path.join(dir, "workspace dir");
    const tmpDest = path.join(dir, "pack dest dir");
    const outDir = path.join(dir, "out dir");
    mkdirSync(workDir, { recursive: true });
    mkdirSync(tmpDest, { recursive: true });
    mkdirSync(outDir, { recursive: true });

    const env = createFakePnpmEnv(dir, recordFile);
    const logs = [];
    const emit = (line) => logs.push(line);
    const fail = (why) => {
      logs.push(`FAIL:${why}`);
      return 1;
    };

    const result = packAll(["@wingsky-1/demo-a", "@wingsky-1/demo-b"], tmpDest, emit, fail, {
      cwd: workDir,
      env,
    });
    assert.equal(result, null, logs.join("\n"));

    const calls = JSON.parse(readFileSync(recordFile, "utf8"));
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0].argv, [
      "--filter",
      "@wingsky-1/demo-a",
      "pack",
      "--pack-destination",
      tmpDest,
    ]);
    assert.equal(calls[0].cwd, workDir);
    assert.deepEqual(calls[1].argv, [
      "--filter",
      "@wingsky-1/demo-b",
      "pack",
      "--pack-destination",
      tmpDest,
    ]);
    assert.equal(calls[1].cwd, workDir);

    const packed = ["wingsky-1-demo-a-0.0.1.tgz", "wingsky-1-demo-b-0.0.1.tgz"];
    for (const file of packed) {
      assert.equal(existsSync(path.join(tmpDest, file)), true, file);
    }

    const code = writeEvidence({ outDir, keepTgz: false }, tmpDest, packed, logs, emit, fail);
    assert.equal(code, 0);
    assert.equal(existsSync(path.join(outDir, SHA_FILENAME)), true);
    assert.equal(existsSync(path.join(outDir, LOG_FILENAME)), true);
    assert.equal(existsSync(path.join(outDir, packed[0])), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("packAll propagates pack failure and does not fabricate success evidence", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "tgz-evidence-fail-"));
  try {
    const recordFile = path.join(dir, "calls.json");
    const tmpDest = path.join(dir, "dest");
    const outDir = path.join(dir, "out");
    mkdirSync(tmpDest, { recursive: true });
    mkdirSync(outDir, { recursive: true });

    const env = createFakePnpmEnv(dir, recordFile, { failOnPkg: "@wingsky-1/bad-pkg" });
    const logs = [];
    const code = packAll(
      ["@wingsky-1/good-pkg", "@wingsky-1/bad-pkg"],
      tmpDest,
      (line) => logs.push(line),
      (why) => {
        logs.push(`FAIL:${why}`);
        return 1;
      },
      { cwd: dir, env },
    );

    assert.equal(code, 1);
    assert.ok(logs.some((line) => line.includes("pnpm pack 失败：@wingsky-1/bad-pkg")));
    assert.equal(existsSync(path.join(outDir, SHA_FILENAME)), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("packAll fails cleanly when pnpm CLI is missing", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "tgz-evidence-missing-"));
  try {
    const emptyEnv = {};
    const logs = [];
    const code = packAll(
      ["@wingsky-1/demo-a"],
      dir,
      (line) => logs.push(line),
      (why) => {
        logs.push(`FAIL:${why}`);
        return 1;
      },
      { cwd: dir, env: emptyEnv },
    );
    assert.equal(code, 1);
    assert.ok(logs.some((line) => line.includes("pnpm pack 失败")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
