/**
 * 本地 ESLint 规则：测量层测试/helper 的静态求值面不得调用被测生产函数（#1243）。
 *
 * Stryker 的 vitest-runner 只在全局 `beforeEach` 记录 `currentTestId`
 * （`@stryker-mutator/vitest-runner/src/stryker-setup.js`）：module scope、describe
 * 注册回调（收集期）与 `beforeAll` 里执行的生产代码会被记成 static coverage。
 * static mutant 在 `ignoreStatic: false` 下必须重跑整个相关测试集，既放大墙钟又会把
 * 60s timeout 变成「击杀」（分数虚增）。本规则在静态面按词法位置拦截这类调用：
 *   - Program 顶层直接语句（module scope）；
 *   - `describe` / `suite` 回调体（收集期执行，等价于 module scope）；
 *   - `beforeAll` 回调体。
 *
 * 只追踪被测生产模块的导入绑定（`packages/<pkg>/{src,lib}`、`shared/`（非 test/）与
 * `@wingsky-1/dsh-*`），覆盖值导入、命名空间导入、默认导入以及静态面里由字面量
 * `await import(...)` 解构/赋值的绑定。测试 helper、官方包、node 内建模块与 JS 内建
 * 集合方法（如生产常量数组的 `.map`）不计入「调用被测生产函数」。
 */
import { dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const PRODUCTION_RELATIVE_RE = /^(?:packages\/[^/]+\/(?:src|lib)\/|shared\/(?!test\/))/;
const PRODUCTION_PACKAGE_RE = /^@wingsky-1\/dsh-/;
const DESCRIBE_APIS = new Set(["describe", "suite"]);
const DYNAMIC_APIS = new Set([
  "beforeEach",
  "afterEach",
  "afterAll",
  "it",
  "test",
  "xit",
  "xdescribe",
]);
const STATIC_HOOK_APIS = new Set(["beforeAll"]);
const KNOWN_APIS = new Set([...DESCRIBE_APIS, ...DYNAMIC_APIS, ...STATIC_HOOK_APIS]);
const UNWRAP_TYPES = new Set([
  "ChainExpression",
  "ParenthesizedExpression",
  "TSAsExpression",
  "TSNonNullExpression",
  "TSSatisfiesExpression",
  "TSTypeAssertion",
]);
// 生产常量（数组/字符串/Promise）在测试里做表构造时常用的 JS 内建方法：不算被测生产函数。
const BUILTIN_METHODS = new Set([
  "concat",
  "catch",
  "entries",
  "every",
  "filter",
  "finally",
  "flatMap",
  "forEach",
  "includes",
  "indexOf",
  "join",
  "keys",
  "map",
  "reduce",
  "reduceRight",
  "slice",
  "some",
  "sort",
  "then",
  "values",
]);
const RULE_MESSAGE =
  "静态面调用被测生产函数 {{callee}}：module scope / describe 注册体 / beforeAll 执行的生产代码会落成 static mutant（全量重跑 + timeout 分数翻转）。请移到 beforeEach 或测试内惰性构造（docs/DEVELOPMENT.md §测试分层与质量测量单元）。";

function unwrapNode(node) {
  let current = node;
  while (current && UNWRAP_TYPES.has(current.type)) current = current.expression;
  return current;
}

function isProductionPath(absPath) {
  const rel = relative(REPO_ROOT, absPath).split(sep).join("/");
  return PRODUCTION_RELATIVE_RE.test(rel);
}

function isProductionSpecifier(source, filename) {
  if (typeof source !== "string") return false;
  if (source.startsWith(".")) return isProductionPath(resolve(dirname(filename), source));
  return PRODUCTION_PACKAGE_RE.test(source);
}

function collectVitestBinding(spec, aliases, namespaces) {
  if (spec.local?.name === undefined) return;
  if (spec.type === "ImportNamespaceSpecifier") {
    namespaces.add(spec.local.name);
    return;
  }
  if (spec.importKind === "type") return;
  const original =
    spec.type === "ImportSpecifier" ? (spec.imported?.name ?? spec.imported?.value) : null;
  if (typeof original === "string") aliases.set(spec.local.name, original);
}

function collectProductionBinding(spec, bindings) {
  if (spec.importKind === "type" || spec.local?.name === undefined) return;
  bindings.set(spec.local.name, spec.type === "ImportNamespaceSpecifier" ? "namespace" : "value");
}

function collectImportDeclaration(stmt, filename, state) {
  if (stmt.type !== "ImportDeclaration" || typeof stmt.source?.value !== "string") return;
  if (stmt.importKind === "type") return;
  const source = stmt.source.value;
  if (source === "vitest") {
    for (const spec of stmt.specifiers) {
      collectVitestBinding(spec, state.vitestAliases, state.vitestNamespaces);
    }
    return;
  }
  if (!isProductionSpecifier(source, filename)) return;
  for (const spec of stmt.specifiers) collectProductionBinding(spec, state.prod);
}

function collectImports(program, filename, state) {
  for (const stmt of program.body) collectImportDeclaration(stmt, filename, state);
}

function dynamicImportSource(node) {
  let current = unwrapNode(node);
  if (current?.type === "AwaitExpression") current = unwrapNode(current.argument);
  if (current?.type !== "ImportExpression") return null;
  const source = current.source;
  return source?.type === "Literal" && typeof source.value === "string" ? source.value : null;
}

function bindPattern(pattern, kind, bindings) {
  if (pattern?.type === "Identifier") {
    bindings.set(pattern.name, kind);
    return;
  }
  if (pattern?.type !== "ObjectPattern") return;
  for (const prop of pattern.properties) {
    if (prop.type === "Property" && prop.value?.type === "Identifier") {
      bindings.set(prop.value.name, "value");
    }
  }
}

function aliasKind(init, bindings) {
  const node = unwrapNode(init);
  if (node?.type === "Identifier") return bindings.get(node.name);
  if (node?.type !== "MemberExpression") return undefined;
  const root = unwrapNode(node.object);
  if (root?.type !== "Identifier" || !bindings.has(root.name)) return undefined;
  return "value";
}

function collectDeclarator(decl, bindings, filename) {
  const source = dynamicImportSource(decl.init);
  if (source !== null) {
    if (isProductionSpecifier(source, filename)) {
      bindPattern(decl.id, decl.id?.type === "ObjectPattern" ? "value" : "namespace", bindings);
    }
    return;
  }
  const kind = aliasKind(decl.init, bindings);
  if (kind !== undefined && decl.id?.type === "Identifier") bindings.set(decl.id.name, kind);
}

function collectStaticBindings(statements, parent, filename) {
  const bindings = new Map(parent);
  for (const stmt of statements) {
    if (stmt.type !== "VariableDeclaration") continue;
    for (const decl of stmt.declarations) collectDeclarator(decl, bindings, filename);
  }
  return bindings;
}

function vitestApiName(name, state) {
  const original = state.vitestAliases.get(name) ?? name;
  return KNOWN_APIS.has(original) ? original : null;
}

function apiName(callee, state) {
  const target = unwrapNode(callee);
  if (!target) return null;
  if (target.type === "Identifier") return vitestApiName(target.name, state);
  if (target.type === "CallExpression") return apiName(target.callee, state);
  if (target.type !== "MemberExpression") return null;
  const root = unwrapNode(target.object);
  if (root?.type !== "Identifier") return null;
  if (state.vitestNamespaces.has(root.name)) {
    return KNOWN_APIS.has(String(target.property?.name)) ? String(target.property.name) : null;
  }
  return vitestApiName(root.name, state);
}

function propertyName(member) {
  if (!member.computed) return member.property?.type === "Identifier" ? member.property.name : null;
  const value = member.property?.value;
  return typeof value === "string" || typeof value === "number" ? String(value) : null;
}

function rootBindingKind(node, bindings) {
  let current = unwrapNode(node);
  while (current?.type === "MemberExpression") current = unwrapNode(current.object);
  if (current?.type !== "Identifier") return undefined;
  return bindings.get(current.name);
}

function isProductionMember(callee, bindings) {
  const prop = propertyName(callee);
  const kind = rootBindingKind(callee.object, bindings);
  if (kind === undefined) return false;
  if (kind === "namespace") return true;
  return prop === null || !BUILTIN_METHODS.has(prop);
}

function isProductionCallee(callee, bindings) {
  const node = unwrapNode(callee);
  if (node?.type === "Identifier") return bindings.has(node.name);
  if (node?.type !== "MemberExpression") return false;
  return isProductionMember(node, bindings);
}

function calleeLabel(callee) {
  const node = unwrapNode(callee);
  if (node?.type === "Identifier") return node.name;
  if (node?.type !== "MemberExpression") return "callee";
  const object = unwrapNode(node.object);
  const prop = propertyName(node) ?? "?";
  return object?.type === "Identifier" ? `${object.name}.${prop}` : `*.${prop}`;
}

function isFunctionNode(node) {
  return node?.type === "FunctionExpression" || node?.type === "ArrowFunctionExpression";
}

function createWalker(filename, state) {
  function walkChildren(node, bindings) {
    const keys = state.visitorKeys[node.type] ?? [];
    for (const key of keys) {
      const value = node[key];
      if (Array.isArray(value)) {
        for (const child of value) walk(child, bindings);
      } else if (value && typeof value.type === "string") {
        walk(value, bindings);
      }
    }
  }

  function walkStaticFunction(fn, bindings) {
    if (fn.body?.type === "BlockStatement") {
      const next = collectStaticBindings(fn.body.body, bindings, filename);
      for (const stmt of fn.body.body) walk(stmt, next);
      return;
    }
    walk(fn.body, bindings);
  }

  function reportIfProduction(node, bindings) {
    if (!isProductionCallee(node.callee, bindings)) return;
    state.context.report({
      node,
      messageId: "noStaticProductionCall",
      data: { callee: calleeLabel(node.callee) },
    });
  }

  function walkCallArguments(node, bindings, api) {
    for (const arg of node.arguments) {
      if (isFunctionNode(arg)) {
        if (api === "describe" || api === "beforeAll") walkStaticFunction(arg, bindings);
        continue;
      }
      walk(arg, bindings);
    }
  }

  function walkCall(node, bindings) {
    reportIfProduction(node, bindings);
    if (isFunctionNode(node.callee)) {
      walkStaticFunction(node.callee, bindings);
    } else {
      walk(node.callee, bindings);
    }
    walkCallArguments(node, bindings, apiName(node.callee, state));
  }

  function walk(node, bindings) {
    if (!node || typeof node.type !== "string") return;
    if (node.type === "FunctionDeclaration" || isFunctionNode(node)) return;
    if (node.type === "CallExpression") {
      walkCall(node, bindings);
      return;
    }
    if (node.type === "NewExpression" || node.type === "TaggedTemplateExpression") {
      reportIfProduction(node, bindings);
      walkChildren(node, bindings);
      return;
    }
    walkChildren(node, bindings);
  }

  return {
    walkProgram(program, bindings) {
      const next = collectStaticBindings(program.body, bindings, filename);
      for (const stmt of program.body) walk(stmt, next);
    },
  };
}

const rule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "测量层测试/helper 的 module scope、describe 注册体与 beforeAll 不得调用被测生产函数（#1243 static mutant 防回归）",
    },
    schema: [],
    messages: { noStaticProductionCall: RULE_MESSAGE },
  },
  create(context) {
    const filename = context.filename ?? context.getFilename?.();
    if (typeof filename !== "string" || filename === "<input>") return {};
    const sourceCode = context.sourceCode;
    const state = {
      context,
      visitorKeys: sourceCode?.visitorKeys ?? {},
      prod: new Map(),
      vitestAliases: new Map(),
      vitestNamespaces: new Set(),
    };
    return {
      Program(program) {
        collectImports(program, filename, state);
        const walker = createWalker(filename, state);
        walker.walkProgram(program, state.prod);
      },
    };
  },
};

export default { rules: { "no-production-call-in-static-scope": rule } };
