#!/usr/bin/env node
/**
 * Source rules check for the ci ratchet local checks.
 *
 * Scans the repository (or `--root <dir>`) for four structural source rules:
 *   - no-runtime-value-import: host/shared source only imports official or
 *     workspace packages as types;
 *   - no-direct-home: runtime source goes through shared/dsh-home.ts instead of
 *     calling homedir(), reading process.env.HOME, or calling untildify();
 *   - no-host-module-state: host-side package source has no module-level let/var;
 *   - no-src-tests: no legacy *.src.test.* files remain.
 *
 * Exit codes: 0 clean, 1 violations, 2 read/parse failure.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { SourceMap } from "node:module";
import { pathToFileURL } from "node:url";
import { transformSync } from "esbuild";
import * as acorn from "acorn";

const RUNTIME_EXT_RE = /\.(?:ts|tsx|mts|cts|mjs)$/;
const SHARED_EXT_RE = /\.(?:ts|tsx)$/;
const DECLARATION_RE = /\.d\.(?:ts|mts|cts)$/;
const PACKAGE_SRC_RE = /^packages\/[^/]+\/src\//;
const SHARED_RE = /^shared\//;
const SRC_TEST_RE = /\.src\.test\.(?:ts|tsx|js|mjs|cjs)$/;
const PACKAGE_LIB_RE = /^packages\/[^/]+\/lib$/;
const FORBIDDEN_IMPORT_PREFIXES = ["@deepseek-ai/", "@wingsky-1/"];
const EXCLUDED_DIRS = new Set([
  "node_modules",
  ".git",
  "coverage",
  ".maintenance-drafts",
  ".stryker-tmp",
]);

function basename(rel) {
  const index = rel.lastIndexOf("/");
  return index === -1 ? rel : rel.slice(index + 1);
}

function isPackageRuntimeSource(rel) {
  return PACKAGE_SRC_RE.test(rel) && RUNTIME_EXT_RE.test(rel) && !DECLARATION_RE.test(rel);
}

function isSharedRuntimeSource(rel) {
  return SHARED_RE.test(rel) && SHARED_EXT_RE.test(rel) && !DECLARATION_RE.test(rel);
}

function isForbiddenSpecifier(source) {
  return (
    typeof source === "string" &&
    FORBIDDEN_IMPORT_PREFIXES.some((prefix) => source.startsWith(prefix))
  );
}

function listFiles(root) {
  const out = [];
  const walk = (dirRel) => {
    const dirAbs = dirRel ? join(root, ...dirRel.split("/")) : root;
    let entries;
    try {
      entries = readdirSync(dirAbs, { withFileTypes: true });
    } catch (error) {
      const label = dirRel || ".";
      throw new Error(`source-rules: cannot read directory ${label}: ${error.message}`);
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const rel = dirRel ? `${dirRel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (EXCLUDED_DIRS.has(entry.name) || PACKAGE_LIB_RE.test(rel)) continue;
        walk(rel);
      } else if (entry.isFile()) {
        out.push(rel);
      }
    }
  };
  walk("");
  return out;
}

function parseFile(rel, content) {
  let code = content;
  let map = null;
  if (!rel.endsWith(".mjs")) {
    let transformed;
    try {
      transformed = transformSync(content, {
        loader: rel.endsWith(".tsx") ? "tsx" : "ts",
        sourcefile: rel,
        sourcemap: true,
        tsconfigRaw: { compilerOptions: { verbatimModuleSyntax: true } },
      });
    } catch (error) {
      throw new Error(`source-rules: cannot parse ${rel}: ${error.message}`);
    }
    code = transformed.code;
    if (transformed.map) {
      try {
        map = new SourceMap(JSON.parse(transformed.map));
      } catch (error) {
        throw new Error(`source-rules: cannot read source map for ${rel}: ${error.message}`);
      }
    }
  }
  let ast;
  try {
    ast = acorn.parse(code, { ecmaVersion: "latest", sourceType: "module", locations: true });
  } catch (error) {
    throw new Error(`source-rules: cannot parse ${rel}: ${error.message}`);
  }
  return { ast, map };
}

function originalLine(node, map) {
  const line0 = node.loc.start.line - 1;
  if (!map) return line0 + 1;
  const entry = map.findEntry(line0, node.loc.start.column);
  return entry && entry.originalLine !== undefined ? entry.originalLine + 1 : line0 + 1;
}

function walkAst(node, visit) {
  if (!node || typeof node.type !== "string") return;
  visit(node);
  for (const child of Object.values(node)) visitAstValue(child, visit);
}

function visitAstValue(value, visit) {
  if (Array.isArray(value)) {
    for (const item of value) walkAst(item, visit);
  } else if (value && typeof value === "object") {
    walkAst(value, visit);
  }
}

function staticPropertyName(member) {
  if (!member.computed) {
    return member.property.type === "Identifier" ? member.property.name : null;
  }
  return member.property.type === "Literal" && typeof member.property.value === "string"
    ? member.property.value
    : null;
}

function nodeName(node) {
  return node && typeof node.name === "string" ? node.name : undefined;
}

function specifierName(spec) {
  const local = nodeName(spec.local);
  if (spec.type === "ExportSpecifier") return local ?? nodeName(spec.exported);
  if (spec.type === "ImportSpecifier") return nodeName(spec.imported) ?? local;
  return nodeName(spec.exported) ?? local;
}

function bindingNames(specifiers) {
  return specifiers.map(specifierName).filter(Boolean);
}

function buildImportViolation(node, map, rel) {
  const source = node.source.value;
  const line = originalLine(node, map);
  if (node.type === "ImportDeclaration" && node.specifiers.length > 0) {
    const names = bindingNames(node.specifiers).join(", ");
    return {
      rule: "no-runtime-value-import",
      file: rel,
      line,
      detail: `runtime value import from "${source}": ${names}`,
    };
  }
  if (node.type === "ExportNamedDeclaration" && node.specifiers.length > 0) {
    const names = bindingNames(node.specifiers).join(", ");
    return {
      rule: "no-runtime-value-import",
      file: rel,
      line,
      detail: `runtime value export from "${source}": ${names}`,
    };
  }
  if (node.type === "ExportAllDeclaration") {
    const exported = node.exported?.name;
    return {
      rule: "no-runtime-value-import",
      file: rel,
      line,
      detail: `runtime value export from "${source}": ${exported ? `* as ${exported}` : "*"}`,
    };
  }
  return null;
}

function collectImportViolations(ast, map, rel) {
  const violations = [];
  for (const node of ast.body) {
    if (!isForbiddenSpecifier(node.source?.value)) continue;
    const violation = buildImportViolation(node, map, rel);
    if (violation) violations.push(violation);
  }
  return violations;
}

function collectOsBindings(specifiers, state) {
  for (const spec of specifiers) {
    if (spec.type === "ImportSpecifier") {
      const imported = spec.imported?.name ?? spec.imported?.value;
      if (imported === "homedir") state.homedirNames.add(spec.local.name);
    } else {
      state.osNamespaces.add(spec.local.name);
    }
  }
}

function collectUntildifyBindings(specifiers, state) {
  for (const spec of specifiers) {
    if (spec.type !== "ImportSpecifier") {
      state.untildifyNames.add(spec.local.name);
      continue;
    }
    const imported = spec.imported?.name ?? spec.imported?.value;
    if (imported === "untildify") state.untildifyNames.add(spec.local.name);
  }
}

function collectHomeBindings(ast) {
  const state = {
    homedirNames: new Set(["homedir"]),
    untildifyNames: new Set(["untildify"]),
    osNamespaces: new Set(),
  };
  for (const node of ast.body) {
    if (node.type !== "ImportDeclaration") continue;
    const source = node.source?.value;
    if (source === "node:os" || source === "os") {
      collectOsBindings(node.specifiers, state);
    } else if (source === "untildify") {
      collectUntildifyBindings(node.specifiers, state);
    }
  }
  return state;
}

function isProcessEnvHome(node) {
  if (node.type !== "MemberExpression" || staticPropertyName(node) !== "HOME") return false;
  const env = node.object;
  if (env?.type !== "MemberExpression" || staticPropertyName(env) !== "env") return false;
  return env.object?.type === "Identifier" && env.object.name === "process";
}

function isOsHomedirCall(node, osNamespaces) {
  const callee = node.callee;
  if (callee?.type !== "MemberExpression") return false;
  if (staticPropertyName(callee) !== "homedir") return false;
  return callee.object?.type === "Identifier" && osNamespaces.has(callee.object.name);
}

function homeCallViolation(node, map, rel, state) {
  if (node.type !== "CallExpression") return null;
  if (node.callee?.type === "Identifier") {
    if (!state.homedirNames.has(node.callee.name) && !state.untildifyNames.has(node.callee.name)) {
      return null;
    }
    return {
      rule: "no-direct-home",
      file: rel,
      line: originalLine(node, map),
      detail: `${node.callee.name}() call bypasses shared/dsh-home.ts`,
    };
  }
  if (!isOsHomedirCall(node, state.osNamespaces)) return null;
  return {
    rule: "no-direct-home",
    file: rel,
    line: originalLine(node, map),
    detail: `${node.callee.object.name}.homedir() call bypasses shared/dsh-home.ts`,
  };
}

function collectHomeViolations(ast, map, rel) {
  const violations = [];
  const state = collectHomeBindings(ast);
  walkAst(ast, (node) => {
    const call = homeCallViolation(node, map, rel, state);
    if (call) {
      violations.push(call);
      return;
    }
    if (isProcessEnvHome(node)) {
      violations.push({
        rule: "no-direct-home",
        file: rel,
        line: originalLine(node, map),
        detail: "process.env.HOME access bypasses shared/dsh-home.ts",
      });
    }
  });
  return violations;
}

function declarationName(item) {
  return item.id.type === "Identifier" ? item.id.name : "<pattern>";
}

function collectModuleStateViolations(ast, map, rel) {
  const violations = [];
  for (const node of ast.body) {
    let decl = node;
    if (
      (node.type === "ExportNamedDeclaration" || node.type === "ExportDefaultDeclaration") &&
      node.declaration
    ) {
      decl = node.declaration;
    }
    if (decl.type !== "VariableDeclaration" || (decl.kind !== "let" && decl.kind !== "var")) {
      continue;
    }
    const names = decl.declarations.map(declarationName).join(", ");
    violations.push({
      rule: "no-host-module-state",
      file: rel,
      line: originalLine(decl, map),
      detail: `module-level ${decl.kind} declaration: ${names}`,
    });
  }
  return violations;
}

function fileChecks(rel) {
  const packageSrc = isPackageRuntimeSource(rel);
  const sharedSrc = isSharedRuntimeSource(rel);
  return {
    import: packageSrc || sharedSrc,
    home: (packageSrc || sharedSrc) && rel !== "shared/dsh-home.ts",
    state: packageSrc && !rel.includes("/src/client/"),
  };
}

function readFileOrThrow(absRoot, rel) {
  const full = join(absRoot, ...rel.split("/"));
  try {
    return readFileSync(full, "utf8");
  } catch (error) {
    throw new Error(`source-rules: cannot read ${rel}: ${error.message}`);
  }
}

function scanFile(absRoot, rel, violations) {
  let scanned = false;
  const base = basename(rel);
  if (SRC_TEST_RE.test(base)) {
    violations.push({
      rule: "no-src-tests",
      file: rel,
      line: 1,
      detail: `legacy src test file: ${base}`,
    });
    scanned = true;
  }
  const checks = fileChecks(rel);
  if (Object.values(checks).some(Boolean)) {
    const content = readFileOrThrow(absRoot, rel);
    const { ast, map } = parseFile(rel, content);
    if (checks.import) violations.push(...collectImportViolations(ast, map, rel));
    if (checks.home) violations.push(...collectHomeViolations(ast, map, rel));
    if (checks.state) violations.push(...collectModuleStateViolations(ast, map, rel));
    scanned = true;
  }
  return scanned;
}

function compareViolations(a, b) {
  return a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule);
}

/**
 * Scan a repository root for the source rules.
 *
 * @param {string} root directory to scan
 * @returns {{ violations: { rule: string, file: string, line: number, detail: string }[], filesScanned: number }}
 */
export function scanSourceRules(root) {
  const absRoot = resolve(root);
  const violations = [];
  let filesScanned = 0;
  for (const rel of listFiles(absRoot)) {
    if (scanFile(absRoot, rel, violations)) filesScanned += 1;
  }
  violations.sort(compareViolations);
  return { violations, filesScanned };
}

function parseRootArg(argv) {
  let root = join(import.meta.dirname, "..", "..");
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg !== "--root") throw new Error(`unknown argument: ${arg}`);
    const value = argv[index + 1];
    if (!value) throw new Error("--root requires a directory");
    root = value;
    index += 1;
  }
  return root;
}

function main() {
  let root;
  try {
    root = parseRootArg(process.argv.slice(2));
  } catch (error) {
    console.error(`source-rules: ${error.message}`);
    process.exitCode = 2;
    return;
  }
  let result;
  try {
    result = scanSourceRules(root);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
    return;
  }
  if (result.violations.length === 0) {
    console.log(`source-rules: OK (${result.filesScanned} file(s) scanned)`);
    return;
  }
  console.error(
    `source-rules: ${result.violations.length} violation(s) across ${result.filesScanned} scanned file(s):`,
  );
  for (const violation of result.violations) {
    console.error(`  ${violation.rule} ${violation.file}:${violation.line} ${violation.detail}`);
  }
  process.exitCode = 1;
}

const isInvokedDirectly =
  process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isInvokedDirectly) main();
