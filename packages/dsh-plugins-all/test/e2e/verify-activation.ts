import assert from "node:assert/strict";
import { statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { runInNewContext } from "node:vm";
import { isMap, isScalar, isSeq, parseDocument, type YAMLMap } from "yaml";

const id = "dsh-verify-isolated-skill-filesystem";
const name = "@deepseek-ai/dsh-skill-filesystem";
const provider = "dsh-verify-isolated";

export function insertRows(text: string): YAMLMap[] {
  const doc = parseDocument(text, { logLevel: "silent" });
  assert.deepEqual(doc.errors, [], "patch YAML 解析失败");
  const blocks = isSeq(doc.contents) ? doc.contents.items : [doc.contents];
  return blocks.flatMap((block) => {
    assert(isMap(block), "patch 操作必须是映射");
    if (!block.has("insert")) return [];
    const insert = block.get("insert");
    assert(isSeq(insert), "insert 必须是列表");
    return insert.items.map((row) => {
      assert(isMap(row), "insert 行必须是映射");
      return row;
    });
  });
}

function expression(text: string, label: string) {
  const rows = insertRows(text).filter((row) => row.get("id") === id || row.get("name") === name);
  assert.equal(rows.length, 1, label + " Verify 行数应为 1，实际为 " + rows.length);
  const [row] = rows;
  assert.equal(row.get("id"), id, label + " Verify id 错误");
  assert.equal(row.get("name"), name, label + " Verify name 错误");
  const disabled = row.get("disabled");
  assert(
    disabled === undefined || disabled === false,
    label + " Verify 行不得被禁用（disabled=" + JSON.stringify(disabled) + "）",
  );
  const config = row.get("config");
  assert(isMap(config), label + " Verify 缺少 config 映射");
  assert.equal(config.get("providerName"), provider, label + " providerName 错误");
  const roots = config.get("includeDefaultRoots");
  assert.equal(
    roots,
    false,
    label + " includeDefaultRoots 必须是布尔 false，实际为 " + JSON.stringify(roots),
  );
  const dir = config.get("bundledSkillDir", true);
  assert(isScalar(dir) && typeof dir.value === "string", label + " bundledSkillDir 缺少表达式");
  assert.equal(dir.tag, "tag:yaml.org,2002:js", label + " bundledSkillDir 必须保留 !!js");
  return dir.value;
}

// baseUrl 由消费方提供。期望路径独立从安装身份解析，避免两个 patch 同步写错仍然通过。
export function verifyActivation(child: string, aggregate: string, baseUrl: string) {
  const source = expression(child, "独立包");
  const bundled = expression(aggregate, "聚合包");
  assert.equal(bundled, source, "bundledSkillDir 表达式与独立包不一致");
  const manifest = createRequire(baseUrl).resolve("@wingsky-1/dsh-verify-isolated/package.json");
  const expected = join(dirname(manifest), "skills");
  const modules = new Map<string, unknown>([
    ["node:path", { dirname, join }],
    ["node:module", { createRequire: (url: string) => ({ resolve: createRequire(url).resolve }) }],
  ]);
  // node:vm 手工垫片 process.getBuiltinModule 与 baseUrl，近似宿主 !!js 求值语义，不是宿主运行时本身。
  const actual: unknown = runInNewContext(
    bundled,
    {
      baseUrl,
      process: { getBuiltinModule: (key: string) => modules.get(key) },
    },
    { timeout: 1000 },
  );
  assert.equal(actual, expected, "bundledSkillDir 未指向已安装 Verify 包的 skills 目录");
  const skill = join(expected, provider, "SKILL.md");
  assert(statSync(skill).isFile(), skill + " 必须是文件");
  return { manifest, skills: expected, skill, expression: bundled };
}
