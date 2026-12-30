import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { isMap, isScalar, isSeq, parseDocument } from "yaml";
import { insertRows, verifyActivation } from "./verify-activation.ts";

const root = resolve(import.meta.dirname, "../../../..");
const all = "dsh-plugins-all";
const verify = "dsh-verify-isolated";
const patch = (dir: string, pkg: string) => join(dir, "packages", pkg, "cordis.patch.yml");
const read = (dir: string, pkg: string) => readFileSync(patch(dir, pkg), "utf8");
const baseUrl = pathToFileURL(join(root, "packages", all, "package.json")).href;
const manifest = "scripts/data/plugins-manifest.json";

function fixture(run: (dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "aggregate-verify-"));
  try {
    mkdirSync(dirname(join(dir, manifest)), { recursive: true });
    copyFileSync(join(root, manifest), join(dir, manifest));
    const { active, standalone } = JSON.parse(readFileSync(join(dir, manifest), "utf8"));
    for (const pkg of [...active, ...standalone, all]) {
      mkdirSync(dirname(patch(dir, pkg)), { recursive: true });
      copyFileSync(patch(root, pkg), patch(dir, pkg));
    }
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function generate(dir: string, action: "write" | "check" | "drift") {
  const args = [join(root, "ci/checks/aggregate.mjs"), "--root", dir];
  if (action !== "write") args.push("--check");
  const result = spawnSync(process.execPath, args, {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, DSH_HOME: dir, DSH_TELEMETRY_DISABLED: "1" },
  });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(action === "drift" ? 1 : 0);
  if (action === "drift") expect(result.stderr).toContain("与生成内容漂移");
}

const damage = [
  ["缺行", "Verify 行数应为 1，实际为 0"],
  ["同名", "Verify 行数应为 1，实际为 2"],
  ["同 id", "Verify 行数应为 1，实际为 2"],
  ["id", "Verify id 错误"],
  ["name", "Verify name 错误"],
  ["禁用行", "Verify 行不得被禁用（disabled=true）"],
  ["字符串禁用", 'Verify 行不得被禁用（disabled="false"）'],
  ["整个 config", "Verify 缺少 config 映射"],
  ["providerName", "providerName 错误"],
  ["缺少 includeDefaultRoots", "必须是布尔 false，实际为 undefined"],
  ["布尔 true", "必须是布尔 false，实际为 true"],
  ["字符串 false", '必须是布尔 false，实际为 "false"'],
  ["无标签", "bundledSkillDir 必须保留 !!js"],
  ["!!str", "bundledSkillDir 必须保留 !!js"],
  ["错误包名", "bundledSkillDir 未指向已安装 Verify 包的 skills 目录"],
  ["错误目录", "bundledSkillDir 未指向已安装 Verify 包的 skills 目录"],
] as const;

function corrupt(text: string, kind: (typeof damage)[number][0]) {
  const doc = parseDocument(text, { logLevel: "silent" });
  const rows = doc.getIn([0, "insert"]);
  if (!isSeq(rows)) throw new Error("缺少 insert");
  const row = rows.items.find(
    (item) => isMap(item) && item.get("name") === "@deepseek-ai/dsh-skill-filesystem",
  );
  if (!isMap(row)) throw new Error("缺少 Verify 夹具");
  const dir = row.getIn(["config", "bundledSkillDir"], true);
  if (!isScalar(dir) || typeof dir.value !== "string") throw new Error("缺少路径夹具");
  const roots = ["config", "includeDefaultRoots"];
  const original = dir.value;
  const duplicate = (key: "id" | "name") => {
    const extra = row.clone();
    extra.set(key, "other");
    rows.add(extra);
  };
  const mutate = {
    缺行: () => {
      rows.delete(rows.items.indexOf(row));
      // 生成器拒绝空子包。同步缺行时保留一条无关 insert，单独考察 Verify 是否被发现。
      if (!rows.items.length) rows.add(doc.createNode({ id: "other", name: "other" }));
    },
    同名: () => duplicate("id"),
    "同 id": () => duplicate("name"),
    id: () => row.set("id", "other"),
    name: () => row.set("name", "other"),
    禁用行: () => row.set("disabled", true),
    字符串禁用: () => row.set("disabled", "false"),
    "整个 config": () => row.delete("config"),
    providerName: () => row.setIn(["config", "providerName"], "other"),
    "缺少 includeDefaultRoots": () => row.deleteIn(roots),
    "布尔 true": () => row.setIn(roots, true),
    "字符串 false": () => row.setIn(roots, "false"),
    无标签: () => {
      delete dir.tag;
    },
    "!!str": () => {
      dir.tag = "tag:yaml.org,2002:str";
    },
    错误包名: () => {
      dir.value = original.replace("@wingsky-1/dsh-verify-isolated/", "@wingsky-1/dsh-notifier/");
    },
    错误目录: () => {
      dir.value = original.replace("'skills'", "'lib'");
    },
  };
  mutate[kind]();
  return doc.toString({ lineWidth: 0 });
}

function isolatedConsumer(run: (altBaseUrl: string, expectedSkills: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "aggregate-verify-alt-"));
  try {
    const pkgDir = join(dir, "node_modules", "@wingsky-1", verify);
    const skillDir = join(pkgDir, "skills", verify);
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "isolated-consumer" }));
    writeFileSync(
      join(pkgDir, "package.json"),
      JSON.stringify({ name: "@wingsky-1/dsh-verify-isolated", version: "0.2.15" }),
    );
    writeFileSync(join(skillDir, "SKILL.md"), "---\nname: dsh-verify-isolated\n---\n");
    run(pathToFileURL(join(dir, "package.json")).href, realpathSync(join(pkgDir, "skills")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function withHardcodedSkillPath(text: string, literalPath: string) {
  const doc = parseDocument(text, { logLevel: "silent" });
  const rows = doc.getIn([0, "insert"]);
  if (!isSeq(rows)) throw new Error("缺少 insert");
  const row = rows.items.find(
    (item) => isMap(item) && item.get("name") === "@deepseek-ai/dsh-skill-filesystem",
  );
  if (!isMap(row)) throw new Error("缺少 Verify 夹具");
  const dir = row.getIn(["config", "bundledSkillDir"], true);
  if (!isScalar(dir)) throw new Error("缺少路径夹具");
  dir.value = JSON.stringify(literalPath);
  return doc.toString({ lineWidth: 0 });
}

describe("聚合 Verify 激活契约", () => {
  it("真实独立包和聚合包从双 baseUrl 各自定位到对应技能，并拒绝硬编码本机路径", () => {
    const childText = read(root, verify);
    const aggregateText = read(root, all);
    const fromWorktree = verifyActivation(childText, aggregateText, baseUrl);
    isolatedConsumer((altBaseUrl, expectedSkills) => {
      const fromIsolated = verifyActivation(childText, aggregateText, altBaseUrl);
      expect(fromIsolated.skills).toBe(expectedSkills);
      expect(fromIsolated.skills).not.toBe(fromWorktree.skills);

      fixture((dir) => {
        const hardcoded = withHardcodedSkillPath(read(dir, verify), fromWorktree.skills);
        writeFileSync(patch(dir, verify), hardcoded);
        generate(dir, "write");
        generate(dir, "check");
        expect(() => verifyActivation(read(dir, verify), read(dir, all), altBaseUrl)).toThrow(
          "bundledSkillDir 未指向已安装 Verify 包的 skills 目录",
        );
      });
    });
  });

  it.each(damage)("%s：单端聚合漂移被拦截，子包源头损坏亦被契约拒绝", (kind, diagnostic) => {
    fixture((dir) => {
      const check = () => verifyActivation(read(dir, verify), read(dir, all), baseUrl);
      writeFileSync(patch(dir, all), corrupt(read(dir, all), kind));
      generate(dir, "drift");
      const wrongPath = kind === "错误包名" || kind === "错误目录";
      expect(check).toThrow(wrongPath ? "bundledSkillDir 表达式与独立包不一致" : diagnostic);
      writeFileSync(patch(dir, verify), corrupt(read(dir, verify), kind));
      generate(dir, "write");
      generate(dir, "check");
      expect(check).toThrow(diagnostic);
    });
  });

  it("允许其他子包携带配置并完整保留嵌套值", () => {
    fixture((dir) => {
      const child = "dsh-notifier";
      const doc = parseDocument(read(dir, child));
      const config = {
        notifyAsk: false,
        quietHours: { enabled: false, windows: [] },
        historyMaxAgeDays: 7,
      };
      doc.setIn([0, "insert", 0, "config"], doc.createNode(config));
      writeFileSync(patch(dir, child), doc.toString());
      generate(dir, "write");
      generate(dir, "check");
      const aggregate = read(dir, all);
      verifyActivation(read(dir, verify), aggregate, baseUrl);
      const notifier = insertRows(aggregate).filter((row) => row.get("id") === child);
      expect(notifier).toHaveLength(1);
      expect(notifier[0].toJSON().config).toStrictEqual(config);
    });
  });
});
