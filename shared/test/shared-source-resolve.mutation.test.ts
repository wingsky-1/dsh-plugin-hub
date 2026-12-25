import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { resolveSharedSource } from "../../scripts/test/shared-source-resolve.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const PACKAGE_IMPORTER = join(REPO_ROOT, "packages", "dsh-notifier", "src", "server", "index.ts");

describe("shared 源码解析：in-repo 相对 .js → .ts/.tsx", () => {
  it("把仓库内各包对 shared/**/*.js 的相对 import 映射到源文件", () => {
    const modules = [
      "host-utils",
      "sse-hub",
      "upgrade-chain",
      "upgrade-tick",
      "paths",
      "dsh-home",
      "settings-namespace",
    ];
    for (const name of modules) {
      expect(
        resolveSharedSource(`../../../../shared/${name}.js`, PACKAGE_IMPORTER, REPO_ROOT),
      ).toBe(join(REPO_ROOT, "shared", `${name}.ts`));
    }
  });

  it("client 侧：i18n/ensure-style → .ts，ui/index → .tsx", () => {
    const clientImporter = join(
      REPO_ROOT,
      "packages",
      "dsh-notifier",
      "src",
      "client",
      "index.tsx",
    );
    expect(
      resolveSharedSource("../../../../shared/client/i18n.js", clientImporter, REPO_ROOT),
    ).toBe(join(REPO_ROOT, "shared", "client", "i18n.ts"));
    expect(
      resolveSharedSource("../../../../shared/client/ensure-style.js", clientImporter, REPO_ROOT),
    ).toBe(join(REPO_ROOT, "shared", "client", "ensure-style.ts"));
    expect(
      resolveSharedSource("../../../../shared/client/ui/index.js", clientImporter, REPO_ROOT),
    ).toBe(join(REPO_ROOT, "shared", "client", "ui", "index.tsx"));
  });

  it("从 shared/test 自身相对 import 也映射到 .ts", () => {
    const importer = join(REPO_ROOT, "shared", "test", "example.mutation.test.ts");
    expect(resolveSharedSource("../host-utils.js", importer, REPO_ROOT)).toBe(
      join(REPO_ROOT, "shared", "host-utils.ts"),
    );
  });

  it("源 sibling 缺失时返回 null，交回 Vite 正常解析", () => {
    expect(
      resolveSharedSource("../../../../shared/missing.js", PACKAGE_IMPORTER, REPO_ROOT),
    ).toBeNull();
    const importer = join(REPO_ROOT, "shared", "test", "example.mutation.test.ts");
    expect(resolveSharedSource("./absent.js", importer, REPO_ROOT, () => false)).toBeNull();
  });

  it("只认仓库 shared/ 目标：忽略包内 src/shared/* 与 node_modules", () => {
    const packageLocalImporter = join(REPO_ROOT, "packages", "dsh-notifier", "src", "index.ts");
    expect(
      resolveSharedSource("./shared/local.js", packageLocalImporter, REPO_ROOT, () => true),
    ).toBeNull();

    const fakeNodeModulesImporter = join(REPO_ROOT, "node_modules", "dep", "index.js");
    expect(
      resolveSharedSource("../../shared/paths.js", fakeNodeModulesImporter, REPO_ROOT, () => true),
    ).toBeNull();

    const importer = join(REPO_ROOT, "shared", "test", "example.mutation.test.ts");
    expect(
      resolveSharedSource("../node_modules/paths.js", importer, REPO_ROOT, () => true),
    ).toBeNull();
  });

  it("忽略仓库外 importer、非相对说明符与固定扩展名以外输入", () => {
    const importer = join(REPO_ROOT, "shared", "test", "example.mutation.test.ts");
    expect(
      resolveSharedSource(
        "../paths.js",
        join(REPO_ROOT, "..", "outside", "importer.ts"),
        REPO_ROOT,
      ),
    ).toBeNull();
    expect(resolveSharedSource("shared/paths.js", PACKAGE_IMPORTER, REPO_ROOT)).toBeNull();
    expect(resolveSharedSource("@scope/pkg/shared.js", PACKAGE_IMPORTER, REPO_ROOT)).toBeNull();
    expect(resolveSharedSource("../host-utils.ts", importer, REPO_ROOT)).toBeNull();
    expect(resolveSharedSource("/abs/shared/paths.js", importer, REPO_ROOT)).toBeNull();
    expect(resolveSharedSource("../paths.js", "", REPO_ROOT)).toBeNull();
  });

  it("同目录 .ts 与 .tsx 并存时优先 .ts；仅 .tsx 存在时取 .tsx", () => {
    const importer = join(REPO_ROOT, "shared", "test", "example.mutation.test.ts");
    const both = new Set([
      join(REPO_ROOT, "shared", "dual.ts"),
      join(REPO_ROOT, "shared", "dual.tsx"),
    ]);
    expect(resolveSharedSource("../dual.js", importer, REPO_ROOT, (p) => both.has(p))).toBe(
      join(REPO_ROOT, "shared", "dual.ts"),
    );
    const onlyTsx = new Set([join(REPO_ROOT, "shared", "only-tsx.tsx")]);
    expect(resolveSharedSource("../only-tsx.js", importer, REPO_ROOT, (p) => onlyTsx.has(p))).toBe(
      join(REPO_ROOT, "shared", "only-tsx.tsx"),
    );
  });
});
