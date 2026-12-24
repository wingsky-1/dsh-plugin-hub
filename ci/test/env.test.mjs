import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { childEnv } from "../env.mjs";

test("childEnv strips NODE_USE_ENV_PROXY and preserves other variables", () => {
  const env = childEnv({ PATH: "/bin", NODE_USE_ENV_PROXY: "1", KEEP: "yes" });
  assert.equal(Object.hasOwn(env, "NODE_USE_ENV_PROXY"), false);
  assert.equal(env.PATH, "/bin");
  assert.equal(env.KEEP, "yes");
});

test("childEnv does not mutate the input environment", () => {
  const input = { NODE_USE_ENV_PROXY: "1", KEEP: "yes" };
  childEnv(input);
  assert.equal(input.NODE_USE_ENV_PROXY, "1");
});

test("spawned child with childEnv does not see NODE_USE_ENV_PROXY", () => {
  const env = childEnv({ ...process.env, NODE_USE_ENV_PROXY: "1" });
  const res = spawnSync(
    process.execPath,
    ["-e", "if (process.env.NODE_USE_ENV_PROXY !== undefined) process.exit(1)"],
    { env, encoding: "utf8" },
  );
  assert.equal(res.status, 0, res.stderr);
});
