/**
 * Normalize the environment inherited by CI tooling child processes.
 *
 * NODE_USE_ENV_PROXY is a Node 24 environment-proxy switch; leaving it set
 * leaks the host proxy into offline loopback tests and child servers. Every
 * gate child process strips it so local and CI runs behave identically.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {NodeJS.ProcessEnv}
 */
export function childEnv(env = process.env) {
  const result = { ...env };
  delete result.NODE_USE_ENV_PROXY;
  return result;
}
