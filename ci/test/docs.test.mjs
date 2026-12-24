import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkDocs } from "../checks/docs.mjs";

const CLI = join(import.meta.dirname, "..", "checks", "docs.mjs");

function withFixture(files, fn) {
  const root = mkdtempSync(join(tmpdir(), "docs-check-"));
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

const PACKAGE_JSON = JSON.stringify({ name: "@wingsky-1/dsh-x", description: "Test plugin" });

test("valid structure returns no problems", () => {
  withFixture(
    {
      "README.md":
        "# Root\n\nSee [docs](docs/a.md#anchor), [site](https://example.com), [mail](mailto:a@b.c).\n\n```md\n[broken](missing.md)\n```\n",
      "docs/a.md": "# A\n\nBack to [root](../README.md).\n",
      "packages/dsh-x/package.json": PACKAGE_JSON,
      "packages/dsh-x/README.md": "# X\n\nSee [docs](../../docs/a.md).\n",
    },
    (root) => {
      assert.deepEqual(checkDocs(root), []);
    },
  );
});

test("broken relative link in docs/a.md is reported with file and target", () => {
  withFixture(
    {
      "README.md": "# Root\n",
      "docs/a.md": "# A\n\n[gone](../missing.md)\n",
    },
    (root) => {
      const problems = checkDocs(root);
      assert.equal(problems.length, 1);
      assert.match(problems[0], /docs\/a\.md/);
      assert.match(problems[0], /\.\.\/missing\.md/);
    },
  );
});

test("missing package README is reported", () => {
  withFixture(
    {
      "README.md": "# Root\n",
      "packages/dsh-x/package.json": PACKAGE_JSON,
    },
    (root) => {
      const problems = checkDocs(root);
      assert.equal(problems.length, 1);
      assert.match(problems[0], /packages\/dsh-x/);
      assert.match(problems[0], /README\.md/);
    },
  );
});

test("placeholder description in package.json is reported", () => {
  withFixture(
    {
      "README.md": "# Root\n",
      "packages/dsh-x/package.json": JSON.stringify({
        name: "@wingsky-1/dsh-x",
        description: "__NAME__ plugin",
      }),
      "packages/dsh-x/README.md": "# X\n",
    },
    (root) => {
      const problems = checkDocs(root);
      assert.equal(problems.length, 1);
      assert.match(problems[0], /packages\/dsh-x\/package\.json/);
      assert.match(problems[0], /__NAME__/);
    },
  );
});

test("link in package README resolves relative to the package directory", () => {
  withFixture(
    {
      "README.md": "# Root\n",
      "docs/ok.md": "# OK\n",
      "packages/dsh-x/package.json": PACKAGE_JSON,
      "packages/dsh-x/README.md": "# X\n\nSee [ok](../../docs/ok.md).\n",
    },
    (root) => {
      assert.deepEqual(checkDocs(root), []);
    },
  );
});

test("fenced code blocks and inline code spans are ignored", () => {
  withFixture(
    {
      "README.md":
        "# Root\n\nInline `[bad](nope.md)` is ignored.\n\n```\n[bad](nope.md)\n```\n\n```text\n[also bad](nope.md)\n```\n",
    },
    (root) => {
      assert.deepEqual(checkDocs(root), []);
    },
  );
});

test("percent-encoded link targets are decoded", () => {
  withFixture(
    {
      "README.md": "# Root\n\n[docs](docs/my%20file.md).\n",
      "docs/my file.md": "# Spaced\n",
    },
    (root) => {
      assert.deepEqual(checkDocs(root), []);
    },
  );
});

test("CLI exits 0 on a clean tree", () => {
  withFixture(
    {
      "README.md": "# Root\n",
    },
    (root) => {
      const proc = spawnSync(process.execPath, [CLI, "--root", root], { encoding: "utf8" });
      assert.equal(proc.status, 0, proc.stderr + proc.stdout);
    },
  );
});

test("CLI exits 1 on problems", () => {
  withFixture(
    {
      "README.md": "# Root\n",
      "docs/a.md": "[gone](../missing.md)\n",
    },
    (root) => {
      const proc = spawnSync(process.execPath, [CLI, "--root", root], { encoding: "utf8" });
      assert.equal(proc.status, 1);
      assert.match(proc.stderr + proc.stdout, /docs\/a\.md/);
    },
  );
});
