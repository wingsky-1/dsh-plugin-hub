import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { scanSourceRules } from "../checks/source-rules.mjs";

const CLI = join(import.meta.dirname, "..", "checks", "source-rules.mjs");

function withFixture(files, fn) {
  const root = mkdtempSync(join(tmpdir(), "source-rules-"));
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

function scanSingle(file, content) {
  return withFixture({ [file]: content }, (root) => scanSourceRules(root));
}

function importViolations(result) {
  return result.violations.filter((v) => v.rule === "no-runtime-value-import");
}

function homeViolations(result) {
  return result.violations.filter((v) => v.rule === "no-direct-home");
}

function stateViolations(result) {
  return result.violations.filter((v) => v.rule === "no-host-module-state");
}

function srcTestViolations(result) {
  return result.violations.filter((v) => v.rule === "no-src-tests");
}

test("no-runtime-value-import flags a static value import", () => {
  const result = scanSingle(
    "packages/dsh-x/src/server/a.ts",
    'import { value } from "@deepseek-ai/dsh-agent";\nexport const x = value;\n',
  );
  const hits = importViolations(result);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].file, "packages/dsh-x/src/server/a.ts");
  assert.equal(hits[0].line, 1);
  assert.match(hits[0].detail, /@deepseek-ai\/dsh-agent/);
});

test("no-runtime-value-import allows import type", () => {
  const result = scanSingle(
    "packages/dsh-x/src/server/a.ts",
    'import type { X } from "@deepseek-ai/dsh-agent";\n',
  );
  assert.equal(importViolations(result).length, 0);
});

test("no-runtime-value-import allows inline type specifiers", () => {
  const result = scanSingle(
    "packages/dsh-x/src/server/a.ts",
    'import { type X } from "@deepseek-ai/dsh-agent";\n',
  );
  assert.equal(importViolations(result).length, 0);
});

test("no-runtime-value-import flags mixed type and value specifiers", () => {
  const result = scanSingle(
    "packages/dsh-x/src/server/a.ts",
    'import { type X, value } from "@wingsky-1/dsh-shared";\nexport const x = value;\n',
  );
  const hits = importViolations(result);
  assert.equal(hits.length, 1);
  assert.match(hits[0].detail, /@wingsky-1\/dsh-shared/);
});

test("no-runtime-value-import ignores strings", () => {
  const result = scanSingle(
    "packages/dsh-x/src/server/a.ts",
    "export const text = 'import { x } from \"@deepseek-ai/dsh-agent\"';\n",
  );
  assert.equal(importViolations(result).length, 0);
});

test("no-runtime-value-import flags value re-export and allows export type", () => {
  const value = scanSingle(
    "packages/dsh-x/src/server/a.ts",
    'export { value } from "@deepseek-ai/dsh-agent";\n',
  );
  assert.equal(importViolations(value).length, 1);
  const typeOnly = scanSingle(
    "packages/dsh-x/src/server/a.ts",
    'export type { X } from "@deepseek-ai/dsh-agent";\n',
  );
  assert.equal(importViolations(typeOnly).length, 0);
});

test("no-direct-home flags homedir() call from node:os", () => {
  const result = scanSingle(
    "packages/dsh-x/src/server/x.ts",
    'import { homedir } from "node:os";\nexport const h = homedir();\n',
  );
  const hits = homeViolations(result);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].file, "packages/dsh-x/src/server/x.ts");
  assert.equal(hits[0].line, 2);
});

test("no-direct-home flags process.env.HOME", () => {
  const result = scanSingle(
    "packages/dsh-x/src/server/x.ts",
    "export const h = process.env.HOME;\n",
  );
  assert.equal(homeViolations(result).length, 1);
});

test("no-direct-home flags untildify() call", () => {
  const result = scanSingle(
    "packages/dsh-x/src/server/x.ts",
    'import untildify from "untildify";\nexport const h = untildify("~");\n',
  );
  assert.equal(homeViolations(result).length, 1);
});

test("no-direct-home ignores comments", () => {
  const result = scanSingle(
    "packages/dsh-x/src/server/x.ts",
    '// homedir() and process.env.HOME and untildify("~")\nexport const h = 1;\n',
  );
  assert.equal(homeViolations(result).length, 0);
});

test("no-direct-home exempts the shared/dsh-home.ts seam", () => {
  const result = scanSingle(
    "shared/dsh-home.ts",
    'import { homedir } from "node:os";\nexport const h = homedir();\n',
  );
  assert.equal(homeViolations(result).length, 0);
});

test("no-direct-home scans client sources", () => {
  const result = scanSingle(
    "packages/dsh-x/src/client/x.tsx",
    "export const h = process.env.HOME;\n",
  );
  assert.equal(homeViolations(result).length, 1);
});

test("no-host-module-state flags top-level let", () => {
  const result = scanSingle("packages/dsh-x/src/server/a.ts", "let count = 0;\n");
  const hits = stateViolations(result);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].file, "packages/dsh-x/src/server/a.ts");
  assert.equal(hits[0].line, 1);
});

test("no-host-module-state flags indented module-scope let", () => {
  const result = scanSingle("packages/dsh-x/src/server/a.ts", "  let hidden = 0;\n");
  const hits = stateViolations(result);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].line, 1);
});

test("no-host-module-state allows const and function locals", () => {
  const result = scanSingle(
    "packages/dsh-x/src/server/a.ts",
    "const x = 1;\nfunction f() { let local = 1; return local + x; }\n",
  );
  assert.equal(stateViolations(result).length, 0);
});

test("no-host-module-state allows declare let", () => {
  const result = scanSingle(
    "packages/dsh-x/src/server/a.ts",
    "declare let env: string;\nexport const x = 1;\n",
  );
  assert.equal(stateViolations(result).length, 0);
});

test("no-host-module-state does not scan client sources", () => {
  const result = scanSingle("packages/dsh-x/src/client/a.ts", "let x = 0;\n");
  assert.equal(stateViolations(result).length, 0);
});

test("no-src-tests flags *.src.test.ts files", () => {
  const result = withFixture(
    {
      "packages/dsh-x/test/foo.src.test.ts": "export const x = 1;\n",
      "packages/dsh-x/test/foo.test.ts": "export const x = 1;\n",
    },
    (root) => scanSourceRules(root),
  );
  const hits = srcTestViolations(result);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].file, "packages/dsh-x/test/foo.src.test.ts");
  assert.equal(hits[0].line, 1);
});

test("CLI exits 1 on violations", () => {
  withFixture(
    {
      "packages/dsh-x/src/server/a.ts":
        'import { value } from "@deepseek-ai/dsh-agent";\nexport const x = value;\n',
    },
    (root) => {
      const proc = spawnSync(process.execPath, [CLI, "--root", root], { encoding: "utf8" });
      assert.equal(proc.status, 1);
      assert.match(proc.stderr + proc.stdout, /no-runtime-value-import/);
    },
  );
});

test("CLI exits 0 on a clean tree", () => {
  withFixture(
    {
      "packages/dsh-x/src/server/a.ts": "export const x = 1;\n",
    },
    (root) => {
      const proc = spawnSync(process.execPath, [CLI, "--root", root], { encoding: "utf8" });
      assert.equal(proc.status, 0);
    },
  );
});

test("CLI exits 2 on parse failure", () => {
  withFixture(
    {
      "packages/dsh-x/src/server/a.ts": "export const = ;\n",
    },
    (root) => {
      const proc = spawnSync(process.execPath, [CLI, "--root", root], { encoding: "utf8" });
      assert.equal(proc.status, 2);
    },
  );
});
