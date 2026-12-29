import nodeOs, { tmpdir } from "node:os";
import { syncBuiltinESMExports } from "node:module";
import { isAbsolute, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { dshHome, userHome } from "../dsh-home.ts";

function withPlatform(platform: NodeJS.Platform, body: () => void): void {
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
  try {
    body();
  } finally {
    if (descriptor !== undefined) Object.defineProperty(process, "platform", descriptor);
  }
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("shared/dsh-home：userHome env 接缝", () => {
  it("非 win32：HOME 非空白原样采用（不 trim、不 resolve）", () => {
    vi.stubEnv("USERPROFILE", "/tmp/win-profile-ignored");
    vi.stubEnv("HOME", "  /tmp/posix-home  ");
    withPlatform("linux", () => {
      expect(userHome()).toBe("  /tmp/posix-home  ");
    });
  });

  it("非 win32：HOME 未设置回落 homedir；空串/纯空白不把哨兵当结果且不抛", () => {
    vi.stubEnv("HOME", "/tmp/only-posix-home");
    vi.stubEnv("HOME", undefined);
    const unset = userHome();
    expect(isAbsolute(unset)).toBe(true);
    expect(unset).not.toBe("/tmp/only-posix-home");

    vi.stubEnv("HOME", "");
    expect(typeof userHome()).toBe("string");
    vi.stubEnv("HOME", "   \t ");
    expect(typeof userHome()).toBe("string");
  });

  it("win32：USERPROFILE 优先于 HOME；缺席时回落 HOME；空白 USERPROFILE 不直接当路径", () => {
    vi.stubEnv("USERPROFILE", "/tmp/win-profile");
    vi.stubEnv("HOME", "/tmp/posix-home");
    withPlatform("win32", () => {
      expect(userHome()).toBe("/tmp/win-profile");

      vi.stubEnv("USERPROFILE", undefined);
      expect(userHome()).toBe("/tmp/posix-home");

      vi.stubEnv("USERPROFILE", "   ");
      // 空白 USERPROFILE 不被直接采用而是回落 os.homedir()；替换内置默认对象属性并同步 ESM 导出，
      // 避开 libuv 原生 env 差异与仓库 no-direct-home 规则，精确断言回落路径来自 os.homedir()。
      const originalHomedir = nodeOs.homedir;
      let fallbackCalls = 0;
      nodeOs.homedir = () => {
        fallbackCalls += 1;
        return "/tmp/win-fallback-homedir";
      };
      syncBuiltinESMExports();
      let blankProfile: string;
      try {
        blankProfile = userHome();
      } finally {
        nodeOs.homedir = originalHomedir;
        syncBuiltinESMExports();
      }
      expect(blankProfile!).toBe("/tmp/win-fallback-homedir");
      expect(fallbackCalls).toBe(1);
      expect(blankProfile!).not.toBe("/tmp/win-profile");
    });
  });
});

describe("shared/dsh-home：dshHome 解析", () => {
  it("DSH_HOME 非空白原样采用", () => {
    vi.stubEnv("DSH_HOME", "  /tmp/custom-dsh  ");
    expect(dshHome()).toBe("  /tmp/custom-dsh  ");
  });

  it("DSH_HOME 未设置/空串/纯空白回落 userHome()/.dsh", () => {
    const fakeHome = join(tmpdir(), "fake-user-home");
    vi.stubEnv("HOME", fakeHome);
    vi.stubEnv("USERPROFILE", fakeHome);
    vi.stubEnv("DSH_HOME", undefined);
    expect(dshHome()).toBe(join(fakeHome, ".dsh"));
    vi.stubEnv("DSH_HOME", "");
    expect(dshHome()).toBe(join(fakeHome, ".dsh"));
    vi.stubEnv("DSH_HOME", " \n\t ");
    expect(dshHome()).toBe(join(fakeHome, ".dsh"));
  });
});
