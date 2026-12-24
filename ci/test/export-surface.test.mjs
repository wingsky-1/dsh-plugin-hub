import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { compareSurfaces, extractExportSurface } from "../checks/export-surface.mjs";

const CLI = join(import.meta.dirname, "..", "checks", "export-surface.mjs");

function withFixture(files, fn) {
  const root = mkdtempSync(join(tmpdir(), "export-surface-"));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = join(root, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content, "utf8");
    }
    return fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function runCli(args) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8" });
}

function baselineJson(packageName, entries) {
  return JSON.stringify({ package: packageName, entries }, null, 2) + "\n";
}

function packageJson() {
  return JSON.stringify(
    {
      name: "@wingsky-1/dsh-x",
      exports: {
        ".": { types: "./lib/index.d.ts", default: "./lib/index.js" },
        "./package.json": "./package.json",
        "./locale/*": "./locale/*",
      },
    },
    null,
    2,
  );
}

// ---------------------------------------------------------------- extractExportSurface

test("extractExportSurface reads declare declarations and sorts by name", () => {
  const entries = extractExportSurface(`
export declare function apply(ctx: unknown): void;
export interface Foo { a: string }
export type Bar = string;
export declare const value: number;
export declare class Thing {}
export declare enum Mode { A }
`);
  assert.deepEqual(entries, [
    { name: "Bar", isType: true },
    { name: "Foo", isType: true },
    { name: "Mode", isType: true },
    { name: "Thing", isType: false },
    { name: "apply", isType: false },
    { name: "value", isType: false },
  ]);
});

test("extractExportSurface reads export lists and type export lists", () => {
  const entries = extractExportSurface(`
export { A, B as C };
export type { D };
`);
  assert.deepEqual(entries, [
    { name: "A", isType: false },
    { name: "C", isType: false },
    { name: "D", isType: true },
  ]);
});

test("extractExportSurface honors inline type specifiers in export lists", () => {
  const entries = extractExportSurface(`
export { type A, B as C, type D as E };
export type { F as G } from "./other.js";
`);
  assert.deepEqual(entries, [
    { name: "A", isType: true },
    { name: "C", isType: false },
    { name: "E", isType: true },
    { name: "G", isType: true },
  ]);
});

test("extractExportSurface keeps the value entry when a name is both type and value", () => {
  const typeFirst = extractExportSurface(`
export type { Foo };
export declare const Foo: number;
`);
  assert.deepEqual(typeFirst, [{ name: "Foo", isType: false }]);

  const valueFirst = extractExportSurface(`
export declare const Foo: number;
export type { Foo };
`);
  assert.deepEqual(valueFirst, [{ name: "Foo", isType: false }]);
});

test("extractExportSurface ignores comments containing declarations", () => {
  const entries = extractExportSurface(`
// export declare const Commented: number;
/* export declare function blockCommented(): void; */
export declare const Real: number;
`);
  assert.deepEqual(entries, [{ name: "Real", isType: false }]);
});

// ---------------------------------------------------------------- compareSurfaces

test("compareSurfaces returns no problems for equivalent surfaces", () => {
  const expected = [
    { name: "apply", isType: false },
    { name: "Foo", isType: true },
  ];
  const actual = [
    { name: "Foo", isType: true },
    { name: "apply", isType: false },
  ];
  assert.deepEqual(compareSurfaces(expected, actual, "."), []);
});

test("compareSurfaces reports added, removed and type-changed names with subpath", () => {
  const expected = [
    { name: "apply", isType: false },
    { name: "Foo", isType: true },
    { name: "Gone", isType: false },
  ];
  const actual = [
    { name: "apply", isType: false },
    { name: "Foo", isType: false },
    { name: "New", isType: true },
  ];
  const problems = compareSurfaces(expected, actual, "./client");
  assert.equal(problems.length, 3);
  assert.ok(
    problems.some((p) => p.includes("./client") && p.includes("added") && p.includes("New")),
  );
  assert.ok(
    problems.some((p) => p.includes("./client") && p.includes("removed") && p.includes("Gone")),
  );
  assert.ok(
    problems.some(
      (p) =>
        p.includes("./client") &&
        p.includes("type changed") &&
        p.includes("Foo") &&
        p.includes("type") &&
        p.includes("value"),
    ),
  );
});

// ---------------------------------------------------------------- CLI

test("CLI --unit passes when built declarations match the baseline", () => {
  withFixture(
    {
      "packages/dsh-x/package.json": packageJson(),
      "packages/dsh-x/lib/index.d.ts":
        "export declare function apply(): void;\nexport interface Foo {}\n",
      "packages/dsh-x/export-surface.json": baselineJson("dsh-x", {
        ".": [
          { name: "apply", isType: false },
          { name: "Foo", isType: true },
        ],
      }),
    },
    (root) => {
      const proc = runCli(["--root", root, "--unit", "./packages/dsh-x"]);
      assert.equal(proc.status, 0, proc.stderr + proc.stdout);
    },
  );
});

test("CLI --unit exits 1 on export surface mismatch and lists the added name", () => {
  withFixture(
    {
      "packages/dsh-x/package.json": packageJson(),
      "packages/dsh-x/lib/index.d.ts":
        "export declare function apply(): void;\nexport declare const extra: number;\n",
      "packages/dsh-x/export-surface.json": baselineJson("dsh-x", {
        ".": [{ name: "apply", isType: false }],
      }),
    },
    (root) => {
      const proc = runCli(["--root", root, "--unit", "./packages/dsh-x"]);
      assert.equal(proc.status, 1, proc.stderr + proc.stdout);
      const output = proc.stderr + proc.stdout;
      assert.match(output, /added extra/);
      assert.ok(output.includes("."));
    },
  );
});

test("CLI --unit exits 2 when the baseline is missing", () => {
  withFixture(
    {
      "packages/dsh-x/package.json": packageJson(),
      "packages/dsh-x/lib/index.d.ts": "export declare function apply(): void;\n",
    },
    (root) => {
      const proc = runCli(["--root", root, "--unit", "./packages/dsh-x"]);
      assert.equal(proc.status, 2, proc.stderr + proc.stdout);
      assert.match(proc.stderr + proc.stdout, /--snapshot/);
    },
  );
});

test("CLI --snapshot writes the package baseline and the subsequent check passes", () => {
  withFixture(
    {
      "packages/dsh-x/package.json": JSON.stringify({
        name: "@wingsky-1/dsh-x",
        exports: {
          ".": { types: "./lib/index.d.ts", default: "./lib/index.js" },
          "./client": { types: "./lib/client/index.d.ts", default: "./lib/client.js" },
          "./package.json": "./package.json",
          "./locale/*": "./locale/*",
          "./helper": "./lib/helper.js",
        },
      }),
      "packages/dsh-x/lib/index.d.ts":
        "export declare function apply(): void;\nexport interface Foo {}\n",
      "packages/dsh-x/lib/client/index.d.ts": "export declare function mount(): void;\n",
    },
    (root) => {
      const snapshot = runCli(["--root", root, "--snapshot"]);
      assert.equal(snapshot.status, 0, snapshot.stderr + snapshot.stdout);
      const raw = readFileSync(join(root, "packages/dsh-x/export-surface.json"), "utf8");
      const parsed = JSON.parse(raw);
      assert.equal(raw, JSON.stringify(parsed, null, 2) + "\n");
      assert.deepEqual(parsed, {
        package: "dsh-x",
        entries: {
          ".": [
            { name: "Foo", isType: true },
            { name: "apply", isType: false },
          ],
          "./client": [{ name: "mount", isType: false }],
        },
      });
      assert.deepEqual(Object.keys(parsed.entries), [".", "./client"]);

      const check = runCli(["--root", root, "--unit", "./packages/dsh-x"]);
      assert.equal(check.status, 0, check.stderr + check.stdout);
    },
  );
});

test("CLI --unit skips non-library units with exit 0", () => {
  withFixture(
    {
      "packages/dsh-plugins-all/package.json": JSON.stringify({
        name: "dsh-plugins-all",
        exports: {
          ".": "./lib/index.js",
          "./package.json": "./package.json",
          "./locale/*": "./locale/*",
        },
      }),
      "shared/package.json": JSON.stringify({ name: "@wingsky-1/dsh-shared" }),
    },
    (root) => {
      for (const unit of ["./packages/dsh-plugins-all", "./shared"]) {
        const proc = runCli(["--root", root, "--unit", unit]);
        assert.equal(proc.status, 0, proc.stderr + proc.stdout);
        assert.match(proc.stdout, /skip/i);
      }
    },
  );
});

test("CLI --unit fails when a baseline exists but types exports were removed", () => {
  withFixture(
    {
      "packages/dsh-x/package.json": JSON.stringify({
        name: "@wingsky-1/dsh-x",
        exports: {
          ".": { default: "./lib/index.js" },
          "./package.json": "./package.json",
          "./locale/*": "./locale/*",
        },
      }),
      "packages/dsh-x/lib/index.d.ts": "export declare function apply(): void;\n",
      "packages/dsh-x/export-surface.json": baselineJson("dsh-x", {
        ".": [{ name: "apply", isType: false }],
      }),
    },
    (root) => {
      const proc = runCli(["--root", root, "--unit", "./packages/dsh-x"]);
      assert.equal(proc.status, 1, proc.stderr + proc.stdout);
      const output = proc.stderr + proc.stdout;
      assert.match(output, /baseline|types exports/i);
      assert.doesNotMatch(output, /skip/i);
    },
  );
});

test("CLI without --unit fails when a baseline package loses its types exports", () => {
  withFixture(
    {
      "packages/dsh-x/package.json": JSON.stringify({
        name: "@wingsky-1/dsh-x",
        exports: { ".": "./lib/index.js" },
      }),
      "packages/dsh-x/export-surface.json": baselineJson("dsh-x", {
        ".": [{ name: "apply", isType: false }],
      }),
    },
    (root) => {
      const proc = runCli(["--root", root]);
      assert.equal(proc.status, 1, proc.stderr + proc.stdout);
      assert.match(proc.stderr + proc.stdout, /types exports|baseline/i);
    },
  );
});

test("CLI without --unit checks all applicable packages and skips non-library ones", () => {
  withFixture(
    {
      "packages/dsh-x/package.json": packageJson(),
      "packages/dsh-x/lib/index.d.ts":
        "export declare function apply(): void;\nexport interface Foo {}\n",
      "packages/dsh-x/export-surface.json": baselineJson("dsh-x", {
        ".": [
          { name: "apply", isType: false },
          { name: "Foo", isType: true },
        ],
      }),
      "packages/dsh-plugins-all/package.json": JSON.stringify({
        name: "dsh-plugins-all",
        exports: { ".": "./lib/index.js" },
      }),
    },
    (root) => {
      const proc = runCli(["--root", root]);
      assert.equal(proc.status, 0, proc.stderr + proc.stdout);
    },
  );
});

test("CLI without --unit exits 2 when any applicable package has no baseline", () => {
  withFixture(
    {
      "packages/dsh-x/package.json": packageJson(),
      "packages/dsh-x/lib/index.d.ts": "export declare function apply(): void;\n",
    },
    (root) => {
      const proc = runCli(["--root", root]);
      assert.equal(proc.status, 2, proc.stderr + proc.stdout);
      assert.match(proc.stderr + proc.stdout, /--snapshot/);
    },
  );
});
