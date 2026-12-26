import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const RULE_ID = "dshTestFixture/no-production-call-in-static-scope";

const eslint = new ESLint({
  cwd: REPO_ROOT,
  overrideConfigFile: join(REPO_ROOT, "tools/lint/eslint.config.js"),
  warnIgnored: false,
});

async function ruleErrors(relPath, code) {
  const [result] = await eslint.lintText(code, { filePath: join(REPO_ROOT, relPath) });
  return result.messages.filter((message) => message.ruleId === RULE_ID);
}

test("module scope 调用被测生产函数报红", async () => {
  const errors = await ruleErrors(
    "packages/dsh-provider-usage/test/unit/fixture-guard-probe.test.ts",
    [
      'import { esc } from "../../src/shared/interface.ts";',
      'const out = esc("<script>");',
      "void out;",
    ].join("\n"),
  );
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /esc/);
});

test("beforeAll 调用被测生产函数报红（含对象方法与构造器）", async () => {
  const errors = await ruleErrors(
    "packages/dsh-provider-usage/test/unit/fixture-guard-probe.test.ts",
    [
      'import { beforeAll } from "vitest";',
      'import { deepSeekOfficialAdapter } from "../../src/server/adapters/interface.ts";',
      'import { HistoryStore } from "../../src/server/history/interface.ts";',
      "beforeAll(() => {",
      '  deepSeekOfficialAdapter.formatCapsule({ time: 0, data: {}, status: "fresh", esc: String });',
      '  new HistoryStore({ root: "/tmp/dsh-fixture-guard-probe" });',
      "});",
    ].join("\n"),
  );
  assert.equal(errors.length, 2);
  assert.deepEqual(
    errors.map((error) => /deepSeekOfficialAdapter|HistoryStore/.test(error.message)),
    [true, true],
  );
});

test("describe 注册体（收集期）调用被测生产函数同样报红", async () => {
  const errors = await ruleErrors(
    "packages/dsh-provider-usage/test/unit/fixture-guard-probe.test.ts",
    [
      'import { describe, it } from "vitest";',
      'import { esc } from "../../src/shared/interface.ts";',
      'describe("collect", () => {',
      '  const value = esc("<b>x</b>");',
      '  it("assert", () => { value.length; });',
      "});",
    ].join("\n"),
  );
  assert.equal(errors.length, 1);
});

test("命名空间导入、别名 hook 与 module scope await import 解构均报红", async () => {
  const errors = await ruleErrors(
    "packages/dsh-provider-usage/test/unit/fixture-guard-probe.test.ts",
    [
      'import { beforeAll as setup } from "vitest";',
      'import * as sharedApi from "../../src/shared/interface.ts";',
      'const { normalizeConfig } = await import("../../src/shared/interface.ts");',
      'setup(() => { sharedApi.esc("x"); });',
      "const normalized = normalizeConfig({});",
      "void normalized;",
    ].join("\n"),
  );
  assert.equal(errors.length, 2);
  assert.ok(errors.some((error) => /normalizeConfig/.test(error.message)));
  assert.ok(errors.some((error) => /sharedApi\.esc/.test(error.message)));
});

test("describe.each 表数据在收集期调用生产函数也报红", async () => {
  const errors = await ruleErrors(
    "packages/dsh-provider-usage/test/unit/fixture-guard-probe.test.ts",
    [
      'import { describe, expect, it } from "vitest";',
      'import { esc } from "../../src/shared/interface.ts";',
      'describe.each([esc("<b>x</b>")])("case %s", (value) => {',
      '  it("assert", () => { expect(value).toBeDefined(); });',
      "});",
    ].join("\n"),
  );
  assert.equal(errors.length, 1);
});

test("测试内惰性构造与 beforeEach/it 回调不误报", async () => {
  const errors = await ruleErrors(
    "packages/dsh-provider-usage/test/unit/fixture-guard-probe.test.ts",
    [
      'import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";',
      'import { esc } from "../../src/shared/interface.ts";',
      'function makeFixture() { return esc("<b>x</b>"); }',
      'const mapped = ["a", "b"].map((value) => value.toUpperCase());',
      'beforeEach(() => { esc("<i>x</i>"); });',
      'afterEach(() => { esc("<i>x</i>"); });',
      'afterAll(() => { esc("<i>x</i>"); });',
      'describe("suite", () => {',
      '  it("lazy", () => { expect(makeFixture()).toBe(esc("<b>x</b>")); expect(mapped.length).toBe(2); });',
      "});",
    ].join("\n"),
  );
  assert.deepEqual(errors, []);
});

test("生产常量上的 JS 内建方法与非生产导入的 module scope 调用不误报", async () => {
  const errors = await ruleErrors(
    "packages/dsh-provider-usage/test/unit/fixture-guard-probe.test.ts",
    [
      'import { join } from "node:path";',
      'import { PEAK_WINDOWS_UTC } from "../../src/server/adapters/interface.ts";',
      'import { makeProbe } from "./probe-support.ts";',
      "const mapped = PEAK_WINDOWS_UTC.map(([start, end]) => [start, end]);",
      'const path = join("a", "b");',
      'const probe = makeProbe("x");',
      "void mapped; void path; void probe;",
    ].join("\n"),
  );
  assert.deepEqual(errors, []);
});

test("测量层 helper 文件受检，e2e/bundle 层不在覆盖面", async () => {
  const helperErrors = await ruleErrors(
    "packages/dsh-notifier/test/helpers.ts",
    [
      'import { notifierFile } from "../src/server/shared/interface.ts";',
      'const file = notifierFile("config.json");',
      "void file;",
    ].join("\n"),
  );
  assert.equal(helperErrors.length, 1);

  const e2eErrors = await ruleErrors(
    "packages/dsh-notifier/test/e2e/fixture-guard-probe.test.ts",
    [
      'import { beforeAll } from "vitest";',
      'import { notifierFile } from "../../src/server/shared/interface.ts";',
      'beforeAll(() => { notifierFile("config.json"); });',
    ].join("\n"),
  );
  assert.deepEqual(e2eErrors, []);

  const bundleErrors = await ruleErrors(
    "packages/dsh-notifier/test/bundle/fixture-guard-probe.test.ts",
    [
      'import { beforeAll } from "vitest";',
      'import { notifierFile } from "../../src/server/shared/interface.ts";',
      'beforeAll(() => { notifierFile("config.json"); });',
    ].join("\n"),
  );
  assert.deepEqual(bundleErrors, []);
});

test("shared 变异层同名测试文件受检", async () => {
  const errors = await ruleErrors(
    "shared/test/fixture-guard-probe.mutation.test.ts",
    [
      'import { pluginHome } from "../paths.ts";',
      'const home = pluginHome("/tmp/dsh-fixture-guard", "probe");',
      "void home;",
    ].join("\n"),
  );
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /pluginHome/);
});
