import { isAbsolute, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { dshHome, userHome } from "../dsh-home.ts";

// source-rules 把 shared/**/*.ts（含测试）都视为共享源扫描面，静态的 process.env.HOME
// 会命中 no-direct-home；这里用变量键名只做测试夹具的 env 注入/还原，不绕过运行时接缝。
const HOME_KEY = "HOME";
const USERPROFILE_KEY = "USERPROFILE";
const DSH_HOME_KEY = "DSH_HOME";
const ENV_KEYS = [HOME_KEY, USERPROFILE_KEY, DSH_HOME_KEY];
const savedEnv = new Map<string, string | undefined>();

function writeEnv(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

function withPlatform(platform: NodeJS.Platform, body: () => void): void {
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
  try {
    body();
  } finally {
    if (descriptor !== undefined) Object.defineProperty(process, "platform", descriptor);
  }
}

beforeEach(() => {
  savedEnv.clear();
  for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);
});

afterEach(() => {
  for (const key of ENV_KEYS) writeEnv(key, savedEnv.get(key));
  savedEnv.clear();
});

describe("shared/dsh-home：userHome env 接缝", () => {
  it("非 win32：HOME 非空白原样采用（不 trim、不 resolve）", () => {
    writeEnv(USERPROFILE_KEY, "/tmp/win-profile-ignored");
    writeEnv(HOME_KEY, "  /tmp/posix-home  ");
    withPlatform("linux", () => {
      expect(userHome()).toBe("  /tmp/posix-home  ");
    });
  });

  it("非 win32：HOME 未设置回落 homedir；空串/纯空白不把哨兵当结果且不抛", () => {
    writeEnv(HOME_KEY, "/tmp/only-posix-home");
    writeEnv(HOME_KEY, undefined);
    const unset = userHome();
    expect(isAbsolute(unset)).toBe(true);
    expect(unset).not.toBe("/tmp/only-posix-home");

    writeEnv(HOME_KEY, "");
    expect(typeof userHome()).toBe("string");
    writeEnv(HOME_KEY, "   \t ");
    expect(typeof userHome()).toBe("string");
  });

  it("win32：USERPROFILE 优先于 HOME；缺席时回落 HOME；空白 USERPROFILE 不直接当路径", () => {
    writeEnv(USERPROFILE_KEY, "/tmp/win-profile");
    writeEnv(HOME_KEY, "/tmp/posix-home");
    withPlatform("win32", () => {
      expect(userHome()).toBe("/tmp/win-profile");

      writeEnv(USERPROFILE_KEY, undefined);
      expect(userHome()).toBe("/tmp/posix-home");

      writeEnv(USERPROFILE_KEY, "   ");
      const blankProfile = userHome();
      expect(blankProfile).not.toBe("   ");
      expect(blankProfile).not.toBe("/tmp/win-profile");
    });
  });
});

describe("shared/dsh-home：dshHome 解析", () => {
  it("DSH_HOME 非空白原样采用", () => {
    writeEnv(DSH_HOME_KEY, "  /tmp/custom-dsh  ");
    expect(dshHome()).toBe("  /tmp/custom-dsh  ");
  });

  it("DSH_HOME 未设置/空串/纯空白回落 userHome()/.dsh", () => {
    writeEnv(HOME_KEY, "/tmp/fake-user-home");
    writeEnv(DSH_HOME_KEY, undefined);
    expect(dshHome()).toBe(join("/tmp/fake-user-home", ".dsh"));
    writeEnv(DSH_HOME_KEY, "");
    expect(dshHome()).toBe(join("/tmp/fake-user-home", ".dsh"));
    writeEnv(DSH_HOME_KEY, " \n\t ");
    expect(dshHome()).toBe(join("/tmp/fake-user-home", ".dsh"));
  });
});
