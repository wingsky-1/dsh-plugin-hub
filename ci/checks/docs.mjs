#!/usr/bin/env node
/**
 * Docs check for the ci ratchet local checks.
 *
 * Checks repository (or `--root <dir>`):
 *   1. Root README.md exists; every packages/<dir> with package.json has a README.md.
 *   2. Markdown links in docs/**, root *.md, packages/<dir>/README*.md, AGENTS.md,
 *      packages/<dir>/AGENTS.md, agents/**, .dsh/skills/** resolve to existing paths.
 *      External links, mailto and fragment-only links are ignored; fenced code
 *      blocks and inline code spans are skipped; #fragment and ?query are stripped;
 *      percent-encoding is decoded.
 *   3. package.json description under packages/ or shared/ must not contain
 *      the `__NAME__` placeholder.
 *
 * Exit codes: 0 clean, 1 problems, 2 read failure.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const EXCLUDED_DIRS = new Set(["node_modules", ".git", "coverage", ".maintenance-drafts"]);
const LINK_RE = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
const IGNORED_PREFIXES = ["http://", "https://", "mailto:", "#"];

function sortedEntries(dir) {
  return readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
}

function isDirectory(path) {
  return existsSync(path) && statSync(path).isDirectory();
}

function walkMarkdown(root, relDir, out) {
  const absDir = join(root, relDir);
  if (!existsSync(absDir)) return;
  for (const entry of sortedEntries(absDir)) {
    if (entry.isDirectory() && !EXCLUDED_DIRS.has(entry.name)) {
      walkMarkdown(root, `${relDir}/${entry.name}`, out);
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      out.push(`${relDir}/${entry.name}`);
    }
  }
}

function packageDirs(root) {
  const packagesDir = join(root, "packages");
  if (!isDirectory(packagesDir)) return [];
  return sortedEntries(packagesDir)
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
}

function isPackageDocFile(entry) {
  if (!entry.isFile()) return false;
  const isReadme = entry.name.startsWith("README") && entry.name.endsWith(".md");
  return isReadme || entry.name === "AGENTS.md";
}

function listMarkdownFiles(root) {
  const files = sortedEntries(root)
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => entry.name);
  walkMarkdown(root, "docs", files);
  walkMarkdown(root, "agents", files);
  walkMarkdown(root, ".dsh/skills", files);
  for (const pkgName of packageDirs(root)) {
    for (const entry of sortedEntries(join(root, "packages", pkgName))) {
      if (isPackageDocFile(entry)) files.push(`packages/${pkgName}/${entry.name}`);
    }
  }
  return files;
}

function decodeLinkPath(rawPath) {
  try {
    return decodeURIComponent(rawPath);
  } catch {
    return rawPath;
  }
}

function checkLinkTarget(dir, relFile, lineNo, target, problems) {
  if (IGNORED_PREFIXES.some((prefix) => target.startsWith(prefix))) return;
  const cut = target.search(/[?#]/);
  const rawPath = cut === -1 ? target : target.slice(0, cut);
  if (rawPath === "") return;
  const resolved = resolve(dir, decodeLinkPath(rawPath));
  if (existsSync(resolved)) return;
  problems.push(`${relFile}:${lineNo}: broken link "${target}"`);
}

function checkLineLinks(dir, relFile, lineNo, line, problems) {
  const stripped = line.replace(/`[^`]*`/g, "");
  for (const match of stripped.matchAll(new RegExp(LINK_RE))) {
    checkLinkTarget(dir, relFile, lineNo, match[1], problems);
  }
}

function checkLinks(root, relFile, problems) {
  const absFile = join(root, relFile);
  const dir = dirname(absFile);
  const lines = readFileSync(absFile, "utf8").split(/\r?\n/);
  let inFence = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
    } else if (!inFence) {
      checkLineLinks(dir, relFile, index + 1, line, problems);
    }
  }
}

function walkPackageJson(root, relDir, out) {
  const absDir = join(root, relDir);
  if (!existsSync(absDir)) return;
  for (const entry of sortedEntries(absDir)) {
    if (entry.isDirectory()) {
      if (!EXCLUDED_DIRS.has(entry.name)) walkPackageJson(root, `${relDir}/${entry.name}`, out);
    } else if (entry.isFile() && entry.name === "package.json") {
      out.push(`${relDir}/${entry.name}`);
    }
  }
}

function checkRootReadme(root, problems) {
  if (!existsSync(join(root, "README.md"))) {
    problems.push("README.md: missing at repository root");
  }
}

function checkPackageReadmes(root, problems) {
  for (const pkgName of packageDirs(root)) {
    const pkgRel = `packages/${pkgName}`;
    const hasPackageJson = existsSync(join(root, pkgRel, "package.json"));
    const hasReadme = existsSync(join(root, pkgRel, "README.md"));
    if (hasPackageJson && !hasReadme) problems.push(`${pkgRel}/README.md: missing`);
  }
}

function checkPlaceholderDescriptions(root, problems) {
  const packageJsonFiles = [];
  walkPackageJson(root, "packages", packageJsonFiles);
  walkPackageJson(root, "shared", packageJsonFiles);
  for (const relFile of packageJsonFiles) {
    const pkg = JSON.parse(readFileSync(join(root, relFile), "utf8"));
    if (typeof pkg.description === "string" && pkg.description.includes("__NAME__")) {
      problems.push(`${relFile}: description contains placeholder __NAME__`);
    }
  }
}

export function checkDocs(root) {
  const problems = [];
  checkRootReadme(root, problems);
  checkPackageReadmes(root, problems);
  for (const relFile of listMarkdownFiles(root)) checkLinks(root, relFile, problems);
  checkPlaceholderDescriptions(root, problems);
  return problems;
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
    console.error(`docs: ${error.message}`);
    process.exitCode = 2;
    return;
  }
  let problems;
  try {
    problems = checkDocs(root);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
    return;
  }
  if (problems.length === 0) {
    console.log("docs: OK");
    return;
  }
  console.error(`docs: ${problems.length} problem(s):`);
  for (const problem of problems) {
    console.error(`  ${problem}`);
  }
  process.exitCode = 1;
}

const isInvokedDirectly =
  process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isInvokedDirectly) main();
