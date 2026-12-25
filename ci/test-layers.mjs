/**
 * Shared test-layer definitions consumed by vitest.config.ts and ci/quality.mjs.
 *
 * Package layer globs are relative to each package directory; root layer globs are
 * relative to the repository root. LAYER_RUNTIME is the single place that declares
 * environments and timeouts per layer.
 */
export const PACKAGE_LAYERS = {
  unit: "test/unit/**/*.test.ts",
  integration: "test/integration/**/*.test.ts",
  "client-unit": "test/client-unit/**/*.test.ts",
  "client-dom": "test/client-dom/**/*.test.ts",
  bundle: "test/bundle/**/*.test.ts",
  e2e: "test/e2e/**/*.test.ts",
};

export const ROOT_LAYERS = {
  "shared-mutation": "shared/test/**/*.mutation.test.ts",
};

export const LAYER_RUNTIME = {
  unit: { environment: "node", testTimeout: 60_000, hookTimeout: 60_000 },
  integration: { environment: "node", testTimeout: 60_000, hookTimeout: 60_000 },
  "client-unit": { environment: "node", testTimeout: 60_000, hookTimeout: 60_000 },
  "client-dom": { environment: "happy-dom", testTimeout: 30_000, hookTimeout: 30_000 },
  bundle: { environment: "node" },
  e2e: { environment: "node", testTimeout: 600_000, hookTimeout: 600_000 },
  "shared-mutation": { environment: "node", testTimeout: 60_000, hookTimeout: 60_000 },
};

export const COVERAGE_PROJECTS = [
  "unit",
  "integration",
  "client-unit",
  "client-dom",
  "shared-mutation",
];
