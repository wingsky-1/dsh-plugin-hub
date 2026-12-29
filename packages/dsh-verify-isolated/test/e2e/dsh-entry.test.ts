import fs, { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  isWinScript,
  resolveDsh,
} from "../../skills/dsh-verify-isolated/scripts/lib/dsh-entry.mjs";

const tempDirs: string[] = [];

function makeBinDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dsh-entry-test-"));
  tempDirs.push(dir);
  return dir;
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

afterEach(() => {
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe("dsh-entry resolveDsh 平台入口解析", () => {
  it("win32：无扩展名 sh 桩、dsh.cmd、dsh.ps1 并存时选中 dsh.cmd 且判定为脚本", () => {
    const dir = makeBinDir();
    const shStub = join(dir, "dsh");
    writeFileSync(shStub, "#!/bin/sh\necho posix-sh\n");
    writeFileSync(join(dir, "dsh.cmd"), "@echo off\r\necho cmd\r\n");
    writeFileSync(join(dir, "dsh.ps1"), "Write-Output ps1\n");

    vi.stubEnv("PATH", dir);
    withPlatform("win32", () => {
      const hit = resolveDsh("dsh");
      expect(hit).toBe(resolve(dir, "dsh.cmd"));
      expect(hit).not.toBe(resolve(shStub));
      expect(isWinScript(hit ?? "")).toBe(true);
    });
  });

  it("win32：.exe 与 .cmd 并存时优先 .exe 且判定为非脚本", () => {
    const dir = makeBinDir();
    writeFileSync(join(dir, "dsh.exe"), "MZ");
    writeFileSync(join(dir, "dsh.cmd"), "@echo off\r\n");

    vi.stubEnv("PATH", dir);
    withPlatform("win32", () => {
      const hit = resolveDsh("dsh");
      expect(hit).toBe(resolve(dir, "dsh.exe"));
      expect(isWinScript(hit ?? "")).toBe(false);
    });
  });

  it("win32：无 .exe 时 .cmd 优先于 .bat", () => {
    const dir = makeBinDir();
    writeFileSync(join(dir, "dsh.bat"), "@echo off\r\n");
    writeFileSync(join(dir, "dsh.cmd"), "@echo off\r\n");

    vi.stubEnv("PATH", dir);
    withPlatform("win32", () => {
      const hit = resolveDsh("dsh");
      expect(hit).toBe(resolve(dir, "dsh.cmd"));
      expect(isWinScript(hit ?? "")).toBe(true);
    });
  });

  it("win32：仅有无扩展名 sh 桩时不返回该桩，并继续检索后续 PATH 目录", () => {
    const dir1 = makeBinDir();
    const dir2 = makeBinDir();
    const shStub = join(dir1, "dsh");
    writeFileSync(shStub, "#!/bin/sh\necho posix-sh\n");
    chmodSync(shStub, 0o755);

    vi.stubEnv("PATH", dir1);
    withPlatform("win32", () => {
      expect(resolveDsh("dsh")).toBeNull();

      writeFileSync(join(dir2, "dsh.cmd"), "@echo off\r\n");
      vi.stubEnv("PATH", [dir1, dir2].join(delimiter));
      expect(resolveDsh("dsh")).toBe(resolve(dir2, "dsh.cmd"));
    });
  });

  it("win32：显式含路径分隔符的候选仍按原路径 checkExecutable 处理", () => {
    const dir = makeBinDir();
    const explicitScript = join(dir, "custom-dsh");
    writeFileSync(explicitScript, "#!/bin/sh\n");

    withPlatform("win32", () => {
      expect(resolveDsh(explicitScript)).toBe(resolve(explicitScript));
    });
  });

  it("非 win32：裸命令仍只查原候选可执行文件，不追加或回落 .cmd/.bat", () => {
    const dir = makeBinDir();
    const exeCandidate = join(dir, "dsh.exe");
    writeFileSync(exeCandidate, "#!/bin/sh\n");
    writeFileSync(join(dir, "dsh.exe.cmd"), "@echo off\r\n");
    // 桩出精确 POSIX mode（Windows NTFS 的 chmod 不改执行位，stat.mode 恒为 0o666 会干扰模拟）：
    // exeCandidate 可执行、bareDsh 0644 不可执行；同目录 dsh.cmd 在非 win32 下不得被回落采用。
    const bareDsh = join(dir, "dsh");
    writeFileSync(bareDsh, "#!/bin/sh\n");
    writeFileSync(join(dir, "dsh.cmd"), "@echo off\r\n");

    const originalStatSync = fs.statSync;
    fs.statSync = ((target: fs.PathLike, options?: unknown) => {
      if (String(target) === exeCandidate) return { mode: 0o755, isFile: () => true };
      if (String(target) === bareDsh) return { mode: 0o644, isFile: () => true };
      return (originalStatSync as (p: fs.PathLike, o?: unknown) => fs.Stats)(target, options);
    }) as unknown as typeof fs.statSync;
    syncBuiltinESMExports();
    try {
      vi.stubEnv("PATH", dir);
      withPlatform("linux", () => {
        const hit = resolveDsh("dsh.exe");
        expect(hit).toBe(resolve(exeCandidate));
        expect(isWinScript(hit ?? "")).toBe(false);
        expect(resolveDsh("dsh")).toBeNull();
      });
    } finally {
      fs.statSync = originalStatSync;
      syncBuiltinESMExports();
    }
  });
});
