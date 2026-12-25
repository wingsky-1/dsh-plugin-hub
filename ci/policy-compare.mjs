import path from "node:path";

export const POLICY_SCHEMA = 1;

const COVERAGE_METRICS = ["lines", "branches", "functions", "statements"];

const GLOBAL_THRESHOLDS = [
  {
    path: "quality.global.lintWarnings",
    read: (policy) => policy?.quality?.global?.lintWarnings,
  },
  {
    path: "quality.global.complexity.cyclomatic",
    read: (policy) => policy?.quality?.global?.complexity?.cyclomatic,
  },
  {
    path: "quality.global.complexity.cognitive",
    read: (policy) => policy?.quality?.global?.complexity?.cognitive,
  },
];

const REQUIRED_LISTS = [
  {
    path: "quality.coverage.include",
    read: (policy) => policy?.quality?.coverage?.include,
    weakerChange: "removed",
  },
  {
    path: "quality.coverage.exclude",
    read: (policy) => policy?.quality?.coverage?.exclude,
    weakerChange: "added",
  },
  {
    path: "quality.mutation.exclude",
    read: (policy) => policy?.quality?.mutation?.exclude,
    weakerChange: "added",
  },
  {
    path: "quality.mutation.excludedMutations",
    read: (policy) => policy?.quality?.mutation?.excludedMutations,
    weakerChange: "added",
  },
];

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMetric(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isStringArray(value) {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function show(value) {
  return value === undefined ? "missing" : JSON.stringify(value);
}

function checkMetric(value, metricPath, faults) {
  if (!isMetric(value)) {
    faults.push(`${metricPath} must be a non-negative finite number (got ${show(value)})`);
  }
}

function checkStringArray(value, metricPath, faults) {
  if (!isStringArray(value)) {
    faults.push(`${metricPath} must be an array of strings`);
  }
}

function checkOptionalObject(value, metricPath, faults) {
  if (value !== undefined && !isPlainObject(value)) {
    faults.push(`${metricPath} must be an object`);
  }
}

function validateMetricFields(container, keys, prefix, faults) {
  if (!isPlainObject(container)) {
    faults.push(`${prefix} must be an object`);
    return;
  }
  for (const key of keys) {
    checkMetric(container[key], `${prefix}.${key}`, faults);
  }
}

function validateGlobalShape(global, faults) {
  if (!isPlainObject(global)) {
    faults.push("quality.global must be an object");
    return;
  }
  checkMetric(global.lintWarnings, "quality.global.lintWarnings", faults);
  if (!isPlainObject(global.complexity)) {
    faults.push("quality.global.complexity must be an object");
    return;
  }
  checkMetric(global.complexity.cyclomatic, "quality.global.complexity.cyclomatic", faults);
  checkMetric(global.complexity.cognitive, "quality.global.complexity.cognitive", faults);
}

function validateListContainer(container, prefix, keys, faults) {
  if (!isPlainObject(container)) {
    faults.push(`${prefix} must be an object`);
    return;
  }
  for (const key of keys) {
    checkStringArray(container[key], `${prefix}.${key}`, faults);
  }
}

function validateUnitEntry(name, entry, faults) {
  const prefix = `quality.packages.${name}`;
  if (!isPlainObject(entry)) {
    faults.push(`${prefix} must be an object`);
    return;
  }
  validateMetricFields(entry.coverage, COVERAGE_METRICS, `${prefix}.coverage`, faults);
  validateMetricFields(entry.mutation, ["score"], `${prefix}.mutation`, faults);
}

function validatePackagesShape(packages, faults) {
  if (!isPlainObject(packages)) {
    faults.push("quality.packages must be an object");
    return;
  }
  for (const [name, entry] of Object.entries(packages)) {
    validateUnitEntry(name, entry, faults);
  }
}

function validatePolicyShape(policy) {
  if (!isPlainObject(policy)) {
    return ["policy must be a JSON object"];
  }
  if (policy.schema !== POLICY_SCHEMA) {
    return [`policy schema ${show(policy.schema)} is not supported (expected ${POLICY_SCHEMA})`];
  }
  const faults = [];
  checkStringArray(policy.protectedPaths, "protectedPaths", faults);
  for (const key of ["initialCalibrationApplied", "methodologyCalibrationApplied"]) {
    if (policy[key] !== undefined && typeof policy[key] !== "boolean") {
      faults.push(`${key} must be a boolean`);
    }
  }
  if (!isPlainObject(policy.quality)) {
    faults.push("quality must be an object");
    return faults;
  }
  const { global, coverage, mutation, packages } = policy.quality;
  validateGlobalShape(global, faults);
  validateListContainer(coverage, "quality.coverage", ["include", "exclude"], faults);
  validateListContainer(mutation, "quality.mutation", ["exclude", "excludedMutations"], faults);
  validatePackagesShape(packages, faults);
  return faults;
}

function validateHeadSectionContainers(quality, faults) {
  for (const section of ["global", "coverage", "mutation", "packages"]) {
    checkOptionalObject(quality[section], `quality.${section}`, faults);
  }
}

function validateHeadUnitContainers(packages, faults) {
  for (const [name, entry] of Object.entries(packages)) {
    const prefix = `quality.packages.${name}`;
    if (!isPlainObject(entry)) {
      faults.push(`${prefix} must be an object`);
      continue;
    }
    checkOptionalObject(entry.coverage, `${prefix}.coverage`, faults);
    checkOptionalObject(entry.mutation, `${prefix}.mutation`, faults);
  }
}

function headContainerFaults(headPolicy) {
  const faults = [];
  for (const key of ["initialCalibrationApplied", "methodologyCalibrationApplied"]) {
    if (headPolicy[key] !== undefined && typeof headPolicy[key] !== "boolean") {
      faults.push(`${key} must be a boolean`);
    }
  }
  const { quality } = headPolicy;
  if (quality === undefined) {
    return faults;
  }
  if (!isPlainObject(quality)) {
    faults.push("quality must be an object");
    return faults;
  }
  validateHeadSectionContainers(quality, faults);
  if (isPlainObject(quality.global)) {
    checkOptionalObject(quality.global.complexity, "quality.global.complexity", faults);
  }
  if (isPlainObject(quality.packages)) {
    validateHeadUnitContainers(quality.packages, faults);
  }
  return faults;
}

function compareProtectedPaths(basePolicy, headPolicy, problems, faults) {
  const basePaths = basePolicy.protectedPaths;
  const headPaths = headPolicy.protectedPaths;
  if (headPaths === undefined) {
    if (basePaths.length > 0) {
      for (const entry of basePaths) {
        problems.push(`protectedPaths entry deleted: ${entry}`);
      }
    } else {
      faults.push("protectedPaths is missing");
    }
    return;
  }
  if (!isStringArray(headPaths)) {
    faults.push("protectedPaths must be an array of strings");
    return;
  }
  const headSet = new Set(headPaths);
  for (const entry of basePaths) {
    if (!headSet.has(entry)) {
      problems.push(`protectedPaths entry deleted: ${entry}`);
    }
  }
}

function compareGlobalThresholds(basePolicy, headPolicy, problems, faults) {
  for (const { path: metricPath, read } of GLOBAL_THRESHOLDS) {
    const baseValue = read(basePolicy);
    const headValue = read(headPolicy);
    if (headValue === undefined) {
      if (baseValue !== undefined) {
        problems.push(`${metricPath} deleted (present in base)`);
      } else {
        faults.push(`${metricPath} is missing`);
      }
      continue;
    }
    if (!isMetric(headValue)) {
      faults.push(`${metricPath} must be a non-negative finite number (got ${show(headValue)})`);
      continue;
    }
    if (isMetric(baseValue) && headValue > baseValue) {
      problems.push(`${metricPath} increased from ${baseValue} to ${headValue} (weakened)`);
    }
  }
}

function compareListEntries(metricPath, weakerChange, baseValue, headValue, problems) {
  const baseSet = new Set(Array.isArray(baseValue) ? baseValue : []);
  const headSet = new Set(headValue);
  if (weakerChange === "removed") {
    for (const entry of baseSet) {
      if (!headSet.has(entry)) {
        problems.push(`${metricPath} entry removed: ${entry} (weakened)`);
      }
    }
    return;
  }
  for (const entry of headSet) {
    if (!baseSet.has(entry)) {
      problems.push(`${metricPath} entry added: ${entry} (weakened)`);
    }
  }
}

function compareRequiredLists(basePolicy, headPolicy, problems, faults) {
  for (const { path: metricPath, read, weakerChange } of REQUIRED_LISTS) {
    const baseValue = read(basePolicy);
    const headValue = read(headPolicy);
    if (headValue === undefined) {
      if (baseValue !== undefined) {
        problems.push(`${metricPath} deleted (present in base)`);
      } else {
        faults.push(`${metricPath} is missing`);
      }
      continue;
    }
    if (!isStringArray(headValue)) {
      faults.push(`${metricPath} must be an array of strings`);
      continue;
    }
    compareListEntries(metricPath, weakerChange, baseValue, headValue, problems);
  }
}

function weakerDirection(baseValue, headValue) {
  return headValue < baseValue;
}

function compareNumericMetric(
  metricPath,
  baseValue,
  headValue,
  problems,
  faults,
  calibration,
  notices,
) {
  if (headValue === undefined) {
    problems.push(`${metricPath} deleted (present in base)`);
    return;
  }
  if (!isMetric(headValue)) {
    faults.push(`${metricPath} must be a non-negative finite number (got ${show(headValue)})`);
    return;
  }
  if (isMetric(baseValue) && weakerDirection(baseValue, headValue)) {
    if (calibration !== null) {
      notices.push(`${calibration}: ${metricPath} decreased from ${baseValue} to ${headValue}`);
    } else {
      problems.push(`${metricPath} decreased from ${baseValue} to ${headValue} (weakened)`);
    }
  }
}

function compareExistingUnit(unit, baseEntry, headEntry, problems, faults, calibration, notices) {
  for (const metric of COVERAGE_METRICS) {
    compareNumericMetric(
      `quality.packages.${unit}.coverage.${metric}`,
      baseEntry.coverage[metric],
      headEntry.coverage?.[metric],
      problems,
      faults,
      calibration,
      notices,
    );
  }
  compareNumericMetric(
    `quality.packages.${unit}.mutation.score`,
    baseEntry.mutation.score,
    headEntry.mutation?.score,
    problems,
    faults,
    calibration,
    notices,
  );
}

function compareExistingUnits(basePackages, headPackages, problems, faults, calibration, notices) {
  for (const [unit, baseEntry] of Object.entries(basePackages)) {
    const headEntry = headPackages[unit];
    if (isPlainObject(headEntry)) {
      compareExistingUnit(unit, baseEntry, headEntry, problems, faults, calibration, notices);
    }
  }
}

function validateNewUnitEntry(unit, entry, faults) {
  for (const metric of COVERAGE_METRICS) {
    const value = entry.coverage === undefined ? undefined : entry.coverage[metric];
    checkMetric(value, `quality.packages.${unit}.coverage.${metric}`, faults);
  }
  const score = entry.mutation === undefined ? undefined : entry.mutation.score;
  checkMetric(score, `quality.packages.${unit}.mutation.score`, faults);
}

function compareNewUnits(basePackages, headPackages, faults) {
  for (const [unit, entry] of Object.entries(headPackages)) {
    if (Object.prototype.hasOwnProperty.call(basePackages, unit)) {
      continue;
    }
    if (isPlainObject(entry)) {
      validateNewUnitEntry(unit, entry, faults);
    }
  }
}

function reportMissingUnits(basePackages, headPackages, unitNames, problems) {
  for (const unit of unitNames) {
    if (Object.prototype.hasOwnProperty.call(headPackages, unit)) {
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(basePackages, unit)) {
      problems.push(`quality.packages.${unit} deleted but quality unit still exists`);
    } else {
      problems.push(`quality.packages.${unit} is missing for quality unit ${unit}`);
    }
  }
}

function reportRetiredUnits(basePackages, headPackages, unitNames, notices) {
  for (const unit of Object.keys(basePackages)) {
    if (Object.prototype.hasOwnProperty.call(headPackages, unit)) {
      continue;
    }
    if (!unitNames.includes(unit)) {
      notices.push(`quality.packages.${unit} retired`);
    }
  }
}

function comparePackages(
  basePolicy,
  headPolicy,
  unitNames,
  problems,
  faults,
  notices,
  calibration,
) {
  const basePackages = basePolicy.quality.packages;
  const headPackages = isPlainObject(headPolicy.quality) ? headPolicy.quality.packages : undefined;
  if (headPackages === undefined) {
    problems.push("quality.packages deleted (present in base)");
  }
  const effectiveHead = headPackages ?? {};
  reportMissingUnits(basePackages, effectiveHead, unitNames, problems);
  reportRetiredUnits(basePackages, effectiveHead, unitNames, notices);
  compareExistingUnits(basePackages, effectiveHead, problems, faults, calibration, notices);
  compareNewUnits(basePackages, effectiveHead, faults);
}

function schemaFault(policy, side) {
  if (!isPlainObject(policy)) {
    return `${side} policy must be a JSON object`;
  }
  if (policy.schema !== POLICY_SCHEMA) {
    return `${side} policy schema ${show(policy.schema)} is not supported (expected ${POLICY_SCHEMA})`;
  }
  return null;
}

function missingBootstrapUnits(packages, units) {
  const problems = [];
  for (const unit of units) {
    if (!Object.prototype.hasOwnProperty.call(packages, unit)) {
      problems.push(`quality.packages.${unit} is missing for quality unit ${unit}`);
    }
  }
  return problems;
}

function bootstrapResult(headPolicy, units, notices) {
  const faults = validatePolicyShape(headPolicy);
  if (faults.length > 0) {
    return { code: 2, problems: faults, notices };
  }
  notices.push("base policy missing");
  const problems = missingBootstrapUnits(headPolicy.quality.packages, units);
  if (problems.length > 0) {
    return { code: 1, problems, notices };
  }
  return { code: 0, problems: [], notices };
}

function headMissingResult(basePolicy, notices) {
  const baseFault = schemaFault(basePolicy, "base");
  if (baseFault !== null) {
    return { code: 2, problems: [baseFault], notices };
  }
  return { code: 1, problems: ["ci/policy.json deleted in head (removes policy source)"], notices };
}

const CALIBRATION_FLAGS = ["initialCalibrationApplied", "methodologyCalibrationApplied"];

function calibrationFor(basePolicy, headPolicy, problems, notices) {
  for (const key of CALIBRATION_FLAGS) {
    if (basePolicy[key] === true && headPolicy[key] !== true) {
      problems.push(`${key} cannot be removed (one-shot calibration)`);
    }
  }
  if (
    basePolicy.methodologyCalibrationApplied !== true &&
    headPolicy.methodologyCalibrationApplied === true
  ) {
    notices.push("methodology calibration enabled");
    return "methodology calibration";
  }
  if (
    basePolicy.initialCalibrationApplied !== true &&
    headPolicy.initialCalibrationApplied === true
  ) {
    notices.push("initial calibration enabled");
    return "initial calibration";
  }
  return null;
}

function comparePresentPolicies(basePolicy, headPolicy, units, notices) {
  const baseFaults = validatePolicyShape(basePolicy);
  if (baseFaults.length > 0) {
    return { code: 2, problems: baseFaults, notices };
  }
  const containerFaults = headContainerFaults(headPolicy);
  if (containerFaults.length > 0) {
    return { code: 2, problems: containerFaults, notices };
  }
  const problems = [];
  const faults = [];
  const calibration = calibrationFor(basePolicy, headPolicy, problems, notices);
  compareProtectedPaths(basePolicy, headPolicy, problems, faults);
  compareGlobalThresholds(basePolicy, headPolicy, problems, faults);
  compareRequiredLists(basePolicy, headPolicy, problems, faults);
  comparePackages(basePolicy, headPolicy, units, problems, faults, notices, calibration);
  if (faults.length > 0) {
    return { code: 2, problems: [...faults, ...problems], notices };
  }
  if (problems.length > 0) {
    return { code: 1, problems, notices };
  }
  return { code: 0, problems: [], notices };
}

export function comparePolicy(basePolicy, headPolicy, unitNames = []) {
  const notices = [];
  const units = Array.isArray(unitNames) ? [...new Set(unitNames)] : [];

  if (basePolicy == null && headPolicy == null) {
    return { code: 2, problems: ["base and head policy are both missing"], notices };
  }
  if (headPolicy == null) {
    return headMissingResult(basePolicy, notices);
  }
  const headFault = schemaFault(headPolicy, "head");
  if (headFault !== null) {
    return { code: 2, problems: [headFault], notices };
  }
  if (basePolicy == null) {
    return bootstrapResult(headPolicy, units, notices);
  }
  const baseFault = schemaFault(basePolicy, "base");
  if (baseFault !== null) {
    return { code: 2, problems: [baseFault], notices };
  }
  return comparePresentPolicies(basePolicy, headPolicy, units, notices);
}

export function redLineProblems(changedFiles, labels, protectedPaths) {
  if (!isStringArray(protectedPaths)) {
    return ["ci/policy.json protectedPaths must be an array of glob strings"];
  }
  if (Array.isArray(labels) && labels.includes("approved")) {
    return [];
  }
  const files = Array.isArray(changedFiles) ? changedFiles : [];
  const problems = [];
  for (const file of files) {
    if (typeof file !== "string") {
      continue;
    }
    const pattern = protectedPaths.find((glob) => path.matchesGlob(file, glob));
    if (pattern !== undefined) {
      problems.push(
        `protected path changed: ${file} (matches ${pattern}); requires approved label`,
      );
    }
  }
  return problems;
}
