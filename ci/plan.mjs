import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { CHECKS } from "./manifest.mjs";

const WORKSPACE_PACKAGE_PREFIX = "@wingsky-1/";

function workspaceDeps(pkg) {
  const deps = new Set();
  for (const field of ["dependencies", "devDependencies", "peerDependencies"]) {
    const section = pkg?.[field];
    if (!section || typeof section !== "object") continue;
    for (const name of Object.keys(section)) {
      if (name.startsWith(WORKSPACE_PACKAGE_PREFIX)) deps.add(name);
    }
  }
  return [...deps].sort();
}

function readPackageJson(root, relPath) {
  const packageJsonPath = path.join(root, relPath, "package.json");
  if (!existsSync(packageJsonPath)) return null;
  return JSON.parse(readFileSync(packageJsonPath, "utf8"));
}

function canonicalUnitOrder(names) {
  return [...new Set(names)].sort((a, b) => {
    if (a === b) return 0;
    if (a === "shared") return -1;
    if (b === "shared") return 1;
    return a < b ? -1 : 1;
  });
}

export function discoverUnits(root) {
  const units = [];
  const sharedPkg = readPackageJson(root, "shared");
  if (sharedPkg) {
    units.push({
      unit: "shared",
      path: "./shared",
      name: sharedPkg.name,
      deps: workspaceDeps(sharedPkg),
    });
  }
  const packagesDir = path.join(root, "packages");
  if (existsSync(packagesDir)) {
    const dirs = readdirSync(packagesDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    for (const dir of dirs) {
      const relPath = `packages/${dir}`;
      const pkg = readPackageJson(root, relPath);
      if (!pkg) continue;
      units.push({
        unit: dir,
        path: `./${relPath}`,
        name: pkg.name,
        deps: workspaceDeps(pkg),
      });
    }
  }
  return units;
}

export function qualityUnits(root) {
  const names = [];
  for (const unit of discoverUnits(root)) {
    if (unit.unit === "shared" || existsSync(path.join(root, "packages", unit.unit, "src"))) {
      names.push(unit.unit);
    }
  }
  return canonicalUnitOrder(names);
}

function isDocFile(file) {
  return (
    file.startsWith("docs/") ||
    file.startsWith("agents/") ||
    file.startsWith(".dsh/skills/") ||
    file.endsWith(".md")
  );
}

function classifyFile(file) {
  if (file === "ci/policy.json") return { categories: ["policy"] };
  if (isDocFile(file)) return { categories: ["docs"] };
  if (file.startsWith("ci/")) return { categories: ["ci", "code"] };
  if (file.startsWith(".github/")) return { categories: ["ci"] };
  const packageMatch = /^packages\/([^/]+)\//.exec(file);
  if (packageMatch) {
    return { categories: ["code"], packageUnit: packageMatch[1] };
  }
  if (file.startsWith("shared/")) {
    return { categories: ["code"], shared: true };
  }
  // Root toolchain files (package.json, pnpm-lock.yaml, pnpm-workspace.yaml,
  // tsconfig*.json, vitest.config.ts, lefthook.yml, .prettierignore, LICENSE,
  // scripts/**, tools/**, test/**) and unmatched paths both fail safe to all
  // units plus code.
  return { categories: ["code"], allUnits: true };
}

function sharedDependents(units) {
  const affected = new Set();
  if (!units.some((unit) => unit.unit === "shared")) return affected;
  affected.add("shared");
  let changed = true;
  while (changed) {
    changed = false;
    const affectedNames = new Set(
      units.filter((unit) => affected.has(unit.unit)).map((unit) => unit.name),
    );
    for (const unit of units) {
      if (affected.has(unit.unit)) continue;
      if (unit.deps.some((dep) => affectedNames.has(dep))) {
        affected.add(unit.unit);
        changed = true;
      }
    }
  }
  return affected;
}

function selectorMatches(select, plan) {
  switch (select) {
    case "units":
      return plan.units.length > 0;
    case "code":
      return plan.categories.code;
    case "docs":
      return plan.categories.docs;
    case "ci":
      return plan.categories.ci;
    case "policy":
      return plan.categories.policy;
    case "always":
      return true;
    default:
      return false;
  }
}

function applyClassification(classification, state) {
  for (const category of classification.categories) {
    state.categories[category] = true;
  }
  if (classification.packageUnit) state.affectedUnits.add(classification.packageUnit);
  if (classification.shared) {
    for (const unit of sharedDependents(state.unitList)) {
      state.affectedUnits.add(unit);
    }
  }
  if (classification.allUnits) state.allUnits = true;
}

export function computePlan({ event, files, units }) {
  const unitList = Array.isArray(units) ? units : [];
  const state = {
    unitList,
    categories: { code: false, docs: false, ci: false, policy: false },
    affectedUnits: new Set(),
    allUnits: false,
  };
  for (const file of files ?? []) {
    applyClassification(classifyFile(file), state);
  }

  const unitNames = state.allUnits
    ? canonicalUnitOrder(unitList.map((unit) => unit.unit))
    : canonicalUnitOrder([...state.affectedUnits]);

  const plan = {
    event,
    units: unitNames,
    categories: state.categories,
    jobs: { package: [], static: [] },
  };

  for (const check of CHECKS) {
    if (!selectorMatches(check.select, plan)) continue;
    if (!Object.hasOwn(plan.jobs, check.job)) continue;
    plan.jobs[check.job].push(check);
  }

  return plan;
}
