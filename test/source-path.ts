import path from "node:path";
import { fileURLToPath } from "node:url";

const STRYKER_SANDBOX = /^(.*)[\\/]\.stryker-tmp[\\/][^\\/]+[\\/](.*)$/;

/**
 * Map a test file URL to the same file in the original workspace.
 *
 * Stryker runs tests inside `<repo>/.stryker-tmp/sandbox-*` where mutated sources are
 * instrumented. Source-inspection tests must read the pristine workspace files, or
 * they validate Stryker's instrumentation instead of the source contract.
 */
export function originalFilePath(importMetaUrl: string): string {
  const filePath = fileURLToPath(importMetaUrl);
  const match = STRYKER_SANDBOX.exec(filePath);
  return match === null ? filePath : path.join(match[1], match[2]);
}

/** Directory containing the test file in the original workspace. */
export function originalDir(importMetaUrl: string): string {
  return path.dirname(originalFilePath(importMetaUrl));
}
