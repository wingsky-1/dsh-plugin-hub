import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkPackageArtifacts } from "../checks/package-artifacts.mjs";

const CLI = join(import.meta.dirname, "..", "checks", "package-artifacts.mjs");

function withFixture(files, fn) {
  const root = mkdtempSync(join(tmpdir(), "package-artifacts-"));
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

function validPackageJson(
  exportsField = {
    ".": { types: "./lib/index.d.ts", default: "./lib/index.js" },
    "./locale/*": "./locale/*",
  },
) {
  return JSON.stringify(
    {
      name: "@wingsky-1/dsh-x",
      scripts: { build: "node build.ts" },
      exports: exportsField,
      files: ["lib", "locale", "cordis.patch.yml"],
    },
    null,
    2,
  );
}

function validPackageFiles() {
  return {
    "package.json": validPackageJson(),
    "lib/index.js": "export function apply() {}\n",
    "lib/index.d.ts": "export declare function apply(): void;\n",
    "README.md": "# dsh-x\n",
    LICENSE: "MIT\n",
    "cordis.patch.yml": "- insert:\n    - id: dsh-x\n      name: '@wingsky-1/dsh-x'\n",
    "locale/en.json": "{}\n",
  };
}

function writePackage(root, relDir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, relDir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
}

test("checkPackageArtifacts returns no problems for a fully built package", () => {
  withFixture({ "pkg/package.json": validPackageFiles()["package.json"] }, (root) => {
    const files = validPackageFiles();
    delete files["package.json"];
    writePackage(root, "pkg", files);
    assert.deepEqual(checkPackageArtifacts(join(root, "pkg")), []);
  });
});

for (const missing of [
  "lib/index.js",
  "README.md",
  "LICENSE",
  "cordis.patch.yml",
  "locale/en.json",
]) {
  test(`checkPackageArtifacts reports missing required artifact ${missing}`, () => {
    withFixture({ "pkg/package.json": validPackageJson() }, (root) => {
      const files = validPackageFiles();
      delete files["package.json"];
      delete files[missing];
      writePackage(root, "pkg", files);
      const problems = checkPackageArtifacts(join(root, "pkg"));
      assert.ok(
        problems.some((problem) => problem.includes(missing)),
        `expected a problem mentioning ${missing}, got: ${JSON.stringify(problems)}`,
      );
    });
  });
}

test("checkPackageArtifacts reports missing export target files", () => {
  const exportsField = {
    ".": { types: "./lib/index.d.ts", default: "./lib/index.js" },
    "./client": { types: "./lib/client/index.d.ts", default: "./lib/client.js" },
    "./locale/*": "./locale/*",
  };
  withFixture({ "pkg/package.json": validPackageJson(exportsField) }, (root) => {
    const files = validPackageFiles();
    delete files["package.json"];
    writePackage(root, "pkg", files);
    const problems = checkPackageArtifacts(join(root, "pkg"));
    assert.equal(problems.length, 2, JSON.stringify(problems));
    assert.ok(problems.some((problem) => problem.includes("./lib/client/index.d.ts")));
    assert.ok(problems.some((problem) => problem.includes("./lib/client.js")));
  });
});

test("checkPackageArtifacts skips wildcard export targets", () => {
  withFixture({ "pkg/package.json": validPackageJson() }, (root) => {
    const files = validPackageFiles();
    delete files["package.json"];
    delete files["locale/en.json"];
    writePackage(root, "pkg", files);
    const problems = checkPackageArtifacts(join(root, "pkg"));
    assert.ok(problems.some((problem) => problem.includes("locale/en.json")));
    assert.ok(!problems.some((problem) => problem.includes("./locale/*")));
  });
});

test("checkPackageArtifacts accepts string export targets and checks the file", () => {
  const exportsField = { ".": "./lib/index.js", "./locale/*": "./locale/*" };
  withFixture({ "pkg/package.json": validPackageJson(exportsField) }, (root) => {
    const files = validPackageFiles();
    delete files["package.json"];
    delete files["lib/index.js"];
    writePackage(root, "pkg", files);
    const problems = checkPackageArtifacts(join(root, "pkg"));
    assert.ok(problems.some((problem) => problem.includes("lib/index.js")));
  });
});

test("checkPackageArtifacts returns [] when package.json has no exports field", () => {
  withFixture(
    {
      "shared/package.json": JSON.stringify({
        name: "@wingsky-1/dsh-shared",
        scripts: { build: "tsc -b . --force" },
      }),
    },
    (root) => {
      assert.deepEqual(checkPackageArtifacts(join(root, "shared")), []);
    },
  );
});

test("checkPackageArtifacts throws when package.json is missing", () => {
  withFixture({ "pkg/README.md": "# x\n" }, (root) => {
    assert.throws(() => checkPackageArtifacts(join(root, "pkg")), /package\.json/);
  });
});

test("checkPackageArtifacts throws on malformed package.json", () => {
  withFixture({ "pkg/package.json": "{ not json" }, (root) => {
    assert.throws(() => checkPackageArtifacts(join(root, "pkg")), /package\.json/);
  });
});

test("CLI --unit prints PASS and exits 0 for a clean package", () => {
  withFixture({}, (root) => {
    writePackage(root, "packages/dsh-x", validPackageFiles());
    const proc = runCli(["--root", root, "--unit", "./packages/dsh-x"]);
    assert.equal(proc.status, 0, proc.stderr + proc.stdout);
    assert.match(proc.stdout, /PASS dsh-x artifacts/);
  });
});

test("CLI --unit exits 1 and reports the missing file", () => {
  withFixture({}, (root) => {
    const files = validPackageFiles();
    delete files["LICENSE"];
    writePackage(root, "packages/dsh-x", files);
    const proc = runCli(["--root", root, "--unit", "./packages/dsh-x"]);
    assert.equal(proc.status, 1, proc.stderr + proc.stdout);
    const output = proc.stderr + proc.stdout;
    assert.match(output, /FAIL dsh-x:/);
    assert.match(output, /LICENSE/);
  });
});

test("CLI --unit exits 2 when package.json is missing", () => {
  withFixture({ "packages/dsh-x/README.md": "# x\n" }, (root) => {
    const proc = runCli(["--root", root, "--unit", "./packages/dsh-x"]);
    assert.equal(proc.status, 2, proc.stderr + proc.stdout);
    assert.match(proc.stderr + proc.stdout, /package\.json/);
  });
});

test("CLI --unit prints skip and exits 0 when package.json has no exports field", () => {
  withFixture(
    {
      "shared/package.json": JSON.stringify({ name: "@wingsky-1/dsh-shared" }),
    },
    (root) => {
      const proc = runCli(["--root", root, "--unit", "./shared"]);
      assert.equal(proc.status, 0, proc.stderr + proc.stdout);
      assert.match(proc.stdout, /skip/i);
      assert.match(proc.stdout, /shared/);
    },
  );
});

test("CLI without --unit checks all workspace packages and skips shared", () => {
  withFixture(
    {
      "shared/package.json": JSON.stringify({ name: "@wingsky-1/dsh-shared" }),
    },
    (root) => {
      writePackage(root, "packages/dsh-x", validPackageFiles());
      const proc = runCli(["--root", root]);
      assert.equal(proc.status, 0, proc.stderr + proc.stdout);
      assert.match(proc.stdout, /PASS dsh-x artifacts/);
      assert.match(proc.stdout, /skip/i);
    },
  );
});

test("CLI without --unit exits 1 when any package is missing an artifact", () => {
  withFixture({}, (root) => {
    const files = validPackageFiles();
    delete files["README.md"];
    writePackage(root, "packages/dsh-x", files);
    const proc = runCli(["--root", root]);
    assert.equal(proc.status, 1, proc.stderr + proc.stdout);
    assert.match(proc.stderr + proc.stdout, /FAIL dsh-x:/);
    assert.match(proc.stderr + proc.stdout, /README\.md/);
  });
});
