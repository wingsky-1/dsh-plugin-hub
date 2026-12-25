#!/usr/bin/env node
/**
 * Package artifacts check for the ci ratchet local checks.
 *
 * Verifies that each package (or one `--unit <path>`) declares export targets
 * that exist on disk and, when it has a `build` script, ships the required
 * package artifacts: lib/index.js, README.md, LICENSE, cordis.patch.yml and
 * (when `./locale/*` is exported) locale/en.json.
 *
 * Packages without an `exports` field (the `shared` workspace unit) are skipped.
 * Wildcard targets (`*`) are not resolved to a concrete file.
 *
 * Usage:
 *   node ci/checks/package-artifacts.mjs [--unit <path>] [--root <dir>]
 *
 * Exit codes: 0 clean (or skipped), 1 missing artifacts/targets, 2 read or
 * parse failure (missing package.json or IO error).
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const REQUIRED_ARTIFACTS = ["lib/index.js", "README.md", "LICENSE", "cordis.patch.yml"];

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readPackageJson(packageDir) {
  const packageJsonPath = join(packageDir, "package.json");
  if (!existsSync(packageJsonPath)) {
    throw new Error(`package.json not found at ${packageJsonPath}`);
  }
  let raw;
  try {
    raw = readFileSync(packageJsonPath, "utf8");
  } catch (error) {
    throw new Error(`cannot read ${packageJsonPath}: ${error.message}`);
  }
  let pkg;
  try {
    pkg = JSON.parse(raw);
  } catch (error) {
    throw new Error(`cannot parse ${packageJsonPath}: ${error.message}`);
  }
  if (!isPlainObject(pkg)) {
    throw new Error(`malformed ${packageJsonPath}: expected a JSON object`);
  }
  return pkg;
}

function collectTargetStrings(target, out) {
  if (typeof target === "string") {
    out.push(target);
    return;
  }
  if (!isPlainObject(target)) return;
  for (const value of Object.values(target)) collectTargetStrings(value, out);
}

function exportTargetProblems(packageDir, exportsField) {
  const problems = [];
  for (const [subpath, target] of Object.entries(exportsField)) {
    const targets = [];
    collectTargetStrings(target, targets);
    for (const targetPath of targets) {
      if (targetPath.includes("*")) continue;
      if (!existsSync(resolve(packageDir, targetPath))) {
        problems.push(`missing export target ${targetPath} (exports["${subpath}"])`);
      }
    }
  }
  return problems;
}

function buildArtifactProblems(packageDir, pkg, exportsField) {
  const buildScript = isPlainObject(pkg.scripts) ? pkg.scripts.build : undefined;
  if (typeof buildScript !== "string" || buildScript.length === 0) return [];
  const required = [...REQUIRED_ARTIFACTS];
  if (Object.hasOwn(exportsField, "./locale/*")) required.push("locale/en.json");
  return required
    .filter((rel) => !existsSync(join(packageDir, rel)))
    .map((rel) => `missing required artifact ${rel}`);
}

function checkPackageDir(packageDir, pkg) {
  if (pkg.exports === undefined) return [];
  if (!isPlainObject(pkg.exports)) {
    return [`invalid exports field (expected an object)`];
  }
  return [
    ...exportTargetProblems(packageDir, pkg.exports),
    ...buildArtifactProblems(packageDir, pkg, pkg.exports),
  ];
}

/**
 * Check one package directory for missing export targets and build artifacts.
 *
 * @param {string} packageDir
 * @returns {string[]} problems (empty when clean or when package.json has no exports field)
 */
export function checkPackageArtifacts(packageDir) {
  const absDir = resolve(packageDir);
  const pkg = readPackageJson(absDir);
  return checkPackageDir(absDir, pkg);
}

function parseArgs(argv) {
  let root = join(import.meta.dirname, "..", "..");
  let unit = null;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--unit") {
      const value = argv[index + 1];
      if (!value) throw new Error("--unit requires a path");
      unit = value;
      index += 1;
    } else if (arg === "--root") {
      const value = argv[index + 1];
      if (!value) throw new Error("--root requires a directory");
      root = resolve(value);
      index += 1;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return { root, unit };
}

function listWorkspacePackageDirs(root) {
  const dirs = [];
  const sharedDir = join(root, "shared");
  if (existsSync(join(sharedDir, "package.json"))) dirs.push(sharedDir);
  const packagesDir = join(root, "packages");
  if (!existsSync(packagesDir)) return dirs;
  const entries = readdirSync(packagesDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    const dir = join(packagesDir, entry.name);
    if (existsSync(join(dir, "package.json"))) dirs.push(dir);
  }
  return dirs;
}

function resolveTargets(args) {
  if (args.unit !== null) {
    const dir = resolve(args.root, args.unit);
    return [{ dir, label: basename(dir) }];
  }
  return listWorkspacePackageDirs(args.root).map((dir) => ({ dir, label: basename(dir) }));
}

function reportTarget(dir, label) {
  const pkg = readPackageJson(dir);
  if (pkg.exports === undefined) {
    console.log(`SKIP ${label} artifacts (no exports field)`);
    return false;
  }
  const problems = checkPackageDir(dir, pkg);
  if (problems.length === 0) {
    console.log(`PASS ${label} artifacts`);
    return false;
  }
  for (const problem of problems) console.error(`FAIL ${label}: ${problem}`);
  return true;
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`package-artifacts: ${error.message}`);
    process.exitCode = 2;
    return;
  }
  let targets;
  try {
    targets = resolveTargets(args);
  } catch (error) {
    console.error(`package-artifacts: ${error.message}`);
    process.exitCode = 2;
    return;
  }
  let failed = false;
  for (const { dir, label } of targets) {
    try {
      if (reportTarget(dir, label)) failed = true;
    } catch (error) {
      console.error(`package-artifacts: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 2;
      return;
    }
  }
  if (failed) process.exitCode = 1;
}

const isInvokedDirectly =
  process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isInvokedDirectly) main();
