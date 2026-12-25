#!/usr/bin/env node
/**
 * Export surface check for the ci ratchet local checks.
 *
 * Extracts the published export surface of each package (or one `--unit`) from
 * the built declaration files named by `package.json` `exports[subpath].types`
 * and compares it with the package baseline `packages/<pkg>/export-surface.json`.
 *
 * Baseline format:
 *   { "package": "<pkg>", "entries": { ".": [{ "name": "...", "isType": false }] } }
 * Entries cover only export subpaths whose value is an object with a string
 * `types` field (`.`, `./client`, ...); `./package.json`, `./locale/*` and
 * string exports are skipped.
 *
 * Usage:
 *   node ci/checks/export-surface.mjs [--unit <path>] [--snapshot] [--root <dir>]
 *
 *   --unit <path>   check one unit (./packages/<pkg> or ./shared); non-library
 *                   units without types exports print skip and exit 0 only when
 *                   no baseline exists (an existing baseline whose types
 *                   exports disappeared is a mismatch)
 *   --snapshot      write baseline files from current built lib/*.d.ts
 *   --root <dir>    repository root override (defaults to this checkout)
 *
 * Exit codes: 0 clean, 1 export surface mismatch, 2 gate fault (missing
 * baseline or unreadable package/declaration/baseline input).
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const SKIPPED_SUBPATHS = new Set(["./package.json", "./locale/*"]);
const TYPE_KINDS = new Set(["interface", "type", "enum"]);

/**
 * Extract top-level export symbols from a `.d.ts` text.
 *
 * Handles `export [declare] function/const/class/interface/type/enum` and
 * `export { A, B as C }` (including `export type { ... }` and inline `type`
 * specifiers), ignoring comments. When the same name appears as both a value
 * and a type, the value (`isType: false`) entry wins.
 *
 * @param {string} dtsText
 * @returns {{ name: string, isType: boolean }[]} sorted by name
 */
export function extractExportSurface(dtsText) {
  const noComments = dtsText.replace(/\/\*[\s\S]*?\*\//gu, "").replace(/\/\/[^\n]*/gu, "");
  const byName = new Map();

  const record = (name, isType) => {
    if (name.length === 0) return;
    const existing = byName.get(name);
    if (existing === undefined) {
      byName.set(name, { name, isType });
    } else if (existing.isType && !isType) {
      byName.set(name, { name, isType: false });
    }
  };

  const declRe =
    /export\s+(?:declare\s+)?(?:abstract\s+)?(?:const\s+)?(const|function|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/gu;
  for (const match of noComments.matchAll(declRe)) {
    record(match[2], TYPE_KINDS.has(match[1]));
  }

  const blockRe = /export\s+(type\s+)?\{([^}]*)\}\s*(?:from\s+(?:"[^"]*"|'[^']*'))?\s*;?/gu;
  for (const match of noComments.matchAll(blockRe)) {
    const blockIsType = match[1] !== undefined;
    for (const raw of match[2].split(",")) {
      let text = raw.trim();
      if (text.length === 0) continue;
      let isType = blockIsType;
      if (/^type\s+/.test(text)) {
        isType = true;
        text = text.replace(/^type\s+/u, "").trim();
      }
      const asMatch = /\s+as\s+/u.exec(text);
      const name = (asMatch === null ? text : text.slice(asMatch.index + asMatch[0].length)).trim();
      record(name, isType);
    }
  }

  return [...byName.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/**
 * Compare an expected (baseline) export list with the actual extracted list.
 *
 * @param {{ name: string, isType: boolean }[]} expected
 * @param {{ name: string, isType: boolean }[]} actual
 * @param {string} subpath
 * @returns {string[]} problems listing added/removed/type-changed names
 */
export function compareSurfaces(expected, actual, subpath) {
  const expectedByName = new Map(expected.map((entry) => [entry.name, entry]));
  const actualByName = new Map(actual.map((entry) => [entry.name, entry]));
  const problems = [];

  const added = [...actualByName.keys()].filter((name) => !expectedByName.has(name)).sort();
  const removed = [...expectedByName.keys()].filter((name) => !actualByName.has(name)).sort();
  const changed = [...expectedByName.keys()]
    .filter(
      (name) =>
        actualByName.has(name) && expectedByName.get(name).isType !== actualByName.get(name).isType,
    )
    .sort();

  for (const name of added) problems.push(`${subpath}: added ${name}`);
  for (const name of removed) problems.push(`${subpath}: removed ${name}`);
  for (const name of changed) {
    const before = expectedByName.get(name).isType ? "type" : "value";
    const after = actualByName.get(name).isType ? "type" : "value";
    problems.push(`${subpath}: type changed ${name} (${before} -> ${after})`);
  }
  return problems;
}

function stripLeadingDotSlash(path) {
  return path.startsWith("./") ? path.slice(2) : path;
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTypesEntry(target) {
  return isPlainObject(target) && typeof target.types === "string";
}

/** Export subpaths whose package.json value is an object with a string `types`. */
function typesExportEntries(pkg) {
  const exportsField = pkg?.exports;
  if (!isPlainObject(exportsField)) return [];
  return Object.keys(exportsField)
    .sort()
    .filter((subpath) => !SKIPPED_SUBPATHS.has(subpath))
    .filter((subpath) => isTypesEntry(exportsField[subpath]))
    .map((subpath) => ({ subpath, types: exportsField[subpath].types }));
}

function readPackageJson(pkgDir, label) {
  const packagePath = join(pkgDir, "package.json");
  if (!existsSync(packagePath)) {
    throw new Error(`${label}: package.json not found at ${pkgDir}`);
  }
  try {
    return JSON.parse(readFileSync(packagePath, "utf8"));
  } catch (error) {
    throw new Error(`${label}: cannot parse package.json: ${error.message}`);
  }
}

/** Read built declarations for every types export subpath of a package. */
function readCurrentSurface(pkgDir, label, entries) {
  const surface = {};
  for (const { subpath, types } of entries) {
    const typesPath = stripLeadingDotSlash(types);
    const fullPath = join(pkgDir, typesPath);
    if (!existsSync(fullPath)) {
      throw new Error(
        `${label}: missing built declaration file for ${subpath}: ${typesPath} (run build first)`,
      );
    }
    surface[subpath] = extractExportSurface(readFileSync(fullPath, "utf8"));
  }
  return surface;
}

function baselinePathFor(pkgDir) {
  return join(pkgDir, "export-surface.json");
}

function displayPath(root, path) {
  const rel = relative(root, path);
  return rel.length === 0 ? "." : rel;
}

function snapshotTarget(root, target, faults) {
  try {
    const surface = readCurrentSurface(target.pkgDir, target.label, target.entries);
    const baseline = { package: target.label, entries: surface };
    const filePath = baselinePathFor(target.pkgDir);
    writeFileSync(filePath, JSON.stringify(baseline, null, 2) + "\n", "utf8");
    console.log(`export-surface: snapshot wrote ${displayPath(root, filePath)}`);
  } catch (error) {
    faults.push(error instanceof Error ? error.message : String(error));
  }
}

function readBaseline(root, target, faults) {
  const label = target.label;
  const baselinePath = baselinePathFor(target.pkgDir);
  if (!existsSync(baselinePath)) {
    faults.push(
      `${label}: 基线缺失 missing baseline ${displayPath(root, baselinePath)} — 先跑 node ci/checks/export-surface.mjs --snapshot`,
    );
    return null;
  }
  let baseline;
  try {
    baseline = JSON.parse(readFileSync(baselinePath, "utf8"));
  } catch (error) {
    faults.push(
      `${label}: cannot parse baseline ${displayPath(root, baselinePath)}: ${error.message}`,
    );
    return null;
  }
  if (!isPlainObject(baseline) || !isPlainObject(baseline.entries)) {
    faults.push(
      `${label}: malformed baseline ${displayPath(root, baselinePath)} (expected { package, entries })`,
    );
    return null;
  }
  if (baseline.package !== label) {
    faults.push(
      `${label}: baseline package field is ${JSON.stringify(baseline.package)}, expected ${JSON.stringify(label)}`,
    );
    return null;
  }
  return baseline;
}

function comparePackageEntries(label, baselineEntries, actual, faults, mismatches) {
  const actualKeys = Object.keys(actual).sort();
  const baselineKeys = Object.keys(baselineEntries).sort();
  for (const subpath of actualKeys) {
    if (!baselineKeys.includes(subpath)) {
      mismatches.push(`${label}: ${subpath}: baseline entry missing (re-snapshot)`);
      continue;
    }
    const expectedEntries = baselineEntries[subpath];
    if (!Array.isArray(expectedEntries)) {
      faults.push(`${label}: malformed baseline entry for ${subpath} (expected array)`);
      continue;
    }
    for (const problem of compareSurfaces(expectedEntries, actual[subpath], subpath)) {
      mismatches.push(`${label}: ${problem}`);
    }
  }
  for (const subpath of baselineKeys) {
    if (!actualKeys.includes(subpath)) {
      mismatches.push(`${label}: ${subpath}: baseline entry no longer exported (re-snapshot)`);
    }
  }
}

function checkTarget(root, target, faults, mismatches) {
  const baseline = readBaseline(root, target, faults);
  if (baseline === null) return;
  if (target.entries.length === 0) {
    mismatches.push(`${target.label}: baseline exists but package has no types exports (removed?)`);
    return;
  }
  let actual;
  try {
    actual = readCurrentSurface(target.pkgDir, target.label, target.entries);
  } catch (error) {
    faults.push(error instanceof Error ? error.message : String(error));
    return;
  }
  comparePackageEntries(target.label, baseline.entries, actual, faults, mismatches);
}

function listPackageTargets(root) {
  const packagesDir = join(root, "packages");
  if (!existsSync(packagesDir)) return [];
  const targets = [];
  for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const pkgDir = join(packagesDir, entry.name);
    if (!existsSync(join(pkgDir, "package.json"))) continue;
    const pkg = readPackageJson(pkgDir, entry.name);
    const entries = typesExportEntries(pkg);
    if (entries.length === 0 && !existsSync(baselinePathFor(pkgDir))) continue;
    targets.push({ label: entry.name, pkgDir, entries });
  }
  return targets.sort((a, b) => (a.label < b.label ? -1 : a.label > b.label ? 1 : 0));
}

function resolveUnitTarget(root, unitArg) {
  const pkgDir = resolve(root, unitArg);
  const label = basename(pkgDir);
  const pkg = readPackageJson(pkgDir, label);
  return { label, pkgDir, entries: typesExportEntries(pkg) };
}

function parseArgs(argv) {
  let root = resolve(import.meta.dirname, "..", "..");
  let unit = null;
  let snapshot = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--unit") {
      const value = argv[index + 1];
      if (!value) throw new Error("--unit requires a path");
      unit = value;
      index += 1;
    } else if (arg === "--snapshot") {
      snapshot = true;
    } else if (arg === "--root") {
      const value = argv[index + 1];
      if (!value) throw new Error("--root requires a directory");
      root = resolve(value);
      index += 1;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return { root, unit, snapshot };
}

function resolveTargets(root, unit) {
  if (unit === null) return { targets: listPackageTargets(root), skipped: false };
  const target = resolveUnitTarget(root, unit);
  const hasBaseline = existsSync(baselinePathFor(target.pkgDir));
  return { targets: [target], skipped: target.entries.length === 0 && !hasBaseline };
}

function runSnapshot(root, targets, faults) {
  for (const target of targets) snapshotTarget(root, target, faults);
  if (faults.length === 0) return;
  console.error(`export-surface: snapshot failed (${faults.length} fault(s)):`);
  for (const fault of faults) console.error(`  ${fault}`);
  process.exitCode = 2;
}

function reportChecks(unit, targets, faults, mismatches) {
  if (faults.length > 0) {
    console.error(`export-surface: GATE-FAULT (${faults.length} fault(s)):`);
    for (const fault of faults) console.error(`  ${fault}`);
    for (const mismatch of mismatches) console.error(`  ${mismatch}`);
    process.exitCode = 2;
    return;
  }
  if (mismatches.length > 0) {
    console.error(`export-surface: FAIL ${mismatches.length} mismatch(es):`);
    for (const mismatch of mismatches) console.error(`  ${mismatch}`);
    process.exitCode = 1;
    return;
  }
  const scope = unit === null ? `${targets.length} package(s)` : unit;
  console.log(`export-surface: OK (${scope})`);
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`export-surface: ${error.message}`);
    process.exitCode = 2;
    return;
  }
  let selection;
  try {
    selection = resolveTargets(args.root, args.unit);
  } catch (error) {
    console.error(`export-surface: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 2;
    return;
  }
  if (selection.skipped) {
    console.log(`export-surface: skip ${args.unit} (no types exports)`);
    return;
  }
  const faults = [];
  if (args.snapshot) {
    runSnapshot(args.root, selection.targets, faults);
    return;
  }
  const mismatches = [];
  for (const target of selection.targets) {
    checkTarget(args.root, target, faults, mismatches);
  }
  reportChecks(args.unit, selection.targets, faults, mismatches);
}

const isInvokedDirectly =
  process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isInvokedDirectly) main();
