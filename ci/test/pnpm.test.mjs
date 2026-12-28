import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { resolvePnpmInvocation } from "../pnpm.mjs";

function fakeFs(files) {
  const table = new Map(Object.entries(files).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    fileExists: (p) => table.has(p.toLowerCase()),
    readFile: (p) => {
      const hit = table.get(p.toLowerCase());
      if (hit === undefined) throw new Error(`ENOENT: ${p}`);
      return hit;
    },
  };
}

test("non-win32 platforms keep plain pnpm without reading env or filesystem", () => {
  for (const platform of ["linux", "darwin"]) {
    const got = resolvePnpmInvocation({
      platform,
      env: { npm_execpath: "C:\\somewhere\\pnpm.cjs", PATH: "C:\\Tools\\pnpm" },
      execPath: "/usr/bin/node",
      fileExists: () => {
        throw new Error("non-win32 must not inspect filesystem");
      },
      readFile: () => {
        throw new Error("non-win32 must not read shim");
      },
    });
    assert.deepEqual(got, { command: "pnpm", prefixArgs: [] }, platform);
  }
});

test("win32 accepts valid npm_execpath for pnpm.cjs, pnpm.mjs, and pnpm.js", () => {
  for (const name of ["pnpm.cjs", "pnpm.mjs", "pnpm.js", "PNPM.CJS"]) {
    const entry = `C:\\Program Files\\pnpm runtime\\node_modules\\pnpm\\bin\\${name}`;
    const got = resolvePnpmInvocation({
      platform: "win32",
      env: { npm_execpath: entry },
      execPath: "D:\\Apps\\Node JS\\node.exe",
      ...fakeFs({ [entry]: "" }),
      readFile: () => {
        throw new Error("valid npm_execpath must not read PATH shims");
      },
    });
    assert.deepEqual(got, { command: "D:\\Apps\\Node JS\\node.exe", prefixArgs: [entry] }, name);
  }
});

test("win32 handles Chinese and non-ASCII paths in npm_execpath and PATH shims", () => {
  const entry = "C:\\工具目录\\测试 路径\\node_modules\\pnpm\\bin\\pnpm.cjs";
  const fromEnv = resolvePnpmInvocation({
    platform: "win32",
    env: { NPM_EXECPATH: entry },
    execPath: "D:\\程序\\Node JS\\node.exe",
    ...fakeFs({ [entry]: "" }),
  });
  assert.deepEqual(fromEnv, { command: "D:\\程序\\Node JS\\node.exe", prefixArgs: [entry] });

  const shimDir = "C:\\工具目录\\测试 路径";
  const shim = `${shimDir}\\pnpm.cmd`;
  const fromShim = resolvePnpmInvocation({
    platform: "win32",
    env: { Path: `"${shimDir}"`, PathExt: ".CMD" },
    execPath: "D:\\程序\\Node JS\\node.exe",
    ...fakeFs({
      [shim]: '@echo off\r\n"D:\\node.exe" "%~dp0node_modules\\pnpm\\bin\\pnpm.cjs" %*\r\n',
      [entry]: "",
    }),
  });
  assert.deepEqual(fromShim, { command: "D:\\程序\\Node JS\\node.exe", prefixArgs: [entry] });
});

test("win32 rejects relative, missing, and look-alike npm_execpath values", () => {
  const exe = "C:\\Tools\\pnpm\\pnpm.exe";
  const badEntries = [
    "pnpm.cjs",
    ".\\pnpm.cjs",
    "bin\\pnpm.mjs",
    "C:\\missing\\pnpm.cjs",
    "C:\\fake\\not-pnpm.js",
    "C:\\fake\\pnpm.cjs.bak",
    "C:\\npm\\bin\\npm-cli.js",
  ];
  const fs = fakeFs({
    "pnpm.cjs": "",
    ".\\pnpm.cjs": "",
    "bin\\pnpm.mjs": "",
    "C:\\fake\\not-pnpm.js": "",
    "C:\\fake\\pnpm.cjs.bak": "",
    "C:\\npm\\bin\\npm-cli.js": "",
    [exe]: "",
  });

  for (const bad of badEntries) {
    assert.throws(
      () =>
        resolvePnpmInvocation({
          platform: "win32",
          env: { npm_execpath: bad, PATH: "" },
          execPath: "D:\\node.exe",
          ...fs,
        }),
      /未找到可用的 pnpm CLI/,
      `should fail without PATH fallback for ${bad}`,
    );

    const fallback = resolvePnpmInvocation({
      platform: "win32",
      env: { npm_execpath: bad, PATH: "C:\\Tools\\pnpm", PATHEXT: ".EXE" },
      execPath: "D:\\node.exe",
      ...fs,
    });
    assert.deepEqual(fallback, { command: exe, prefixArgs: [] }, `fallback for ${bad}`);
  }
});

test("win32 resolves relative %~dp0 traversal shim (runtime fallback layout)", () => {
  const shimDir = "C:\\Program Files\\Runtime\\dependencies\\bin\\fallback";
  const shim = `${shimDir}\\pnpm.cmd`;
  const entry = "C:\\Program Files\\Runtime\\dependencies\\node\\node_modules\\pnpm\\bin\\pnpm.mjs";
  const text = [
    "@echo off",
    "setlocal",
    'set "pnpm_config_pm_on_fail=ignore"',
    '"%~dp0..\\..\\node\\bin\\node.exe" "%~dp0..\\..\\node\\node_modules\\pnpm\\bin\\pnpm.mjs" %*',
    "exit /b %ERRORLEVEL%",
  ].join("\r\n");

  const got = resolvePnpmInvocation({
    platform: "win32",
    env: { Path: `C:\\Windows\\System32;"${shimDir}"`, PATHEXT: ".COM;.EXE;.BAT;.CMD" },
    execPath: "D:\\Apps\\NodeJS\\node.exe",
    ...fakeFs({ [shim]: text, [entry]: "" }),
  });
  assert.deepEqual(got, { command: "D:\\Apps\\NodeJS\\node.exe", prefixArgs: [entry] });
});

test("win32 resolves npm-generated %dp0% shim and unquoted absolute pnpm.bat shim", () => {
  const npmDir = "C:\\Users\\me\\AppData\\Roaming\\npm";
  const npmShim = `${npmDir}\\pnpm.cmd`;
  const npmEntry = `${npmDir}\\node_modules\\pnpm\\bin\\pnpm.cjs`;
  const npmGot = resolvePnpmInvocation({
    platform: "win32",
    env: { PATH: npmDir, PATHEXT: ".CMD" },
    execPath: "D:\\node.exe",
    ...fakeFs({
      [npmShim]: [
        "@ECHO off",
        "SET dp0=%~dp0",
        '"%_prog%"  "%dp0%\\node_modules\\pnpm\\bin\\pnpm.cjs" %*',
      ].join("\r\n"),
      [npmEntry]: "",
    }),
  });
  assert.deepEqual(npmGot, { command: "D:\\node.exe", prefixArgs: [npmEntry] });

  const batDir = "C:\\Tools\\pnpm";
  const batShim = `${batDir}\\pnpm.bat`;
  const batEntry = "C:\\Tools\\pnpm\\bin\\pnpm.js";
  const batGot = resolvePnpmInvocation({
    platform: "win32",
    env: { PATH: batDir, PATHEXT: ".BAT" },
    execPath: "D:\\node.exe",
    ...fakeFs({
      [batShim]: "@echo off\r\nnode C:\\Tools\\pnpm\\bin\\pnpm.js %*\r\n",
      [batEntry]: "",
    }),
  });
  assert.deepEqual(batGot, { command: "D:\\node.exe", prefixArgs: [batEntry] });
});

test("win32 ignores REM / @REM / :: comment lines in shims and skips invalid candidates", () => {
  const shimDir = "C:\\Users\\me\\npm";
  const shim = `${shimDir}\\pnpm.cmd`;
  const oldEntry = "C:\\old\\node_modules\\pnpm\\bin\\pnpm.cjs";
  const goodEntry = `${shimDir}\\alt\\pnpm.mjs`;
  const callLine = [
    '"D:\\node.exe" "%dp0%\\missing\\pnpm.cjs" %*',
    '"D:\\node.exe" "%dp0%\\fake\\not-pnpm.js" %*',
    '"D:\\node.exe" "%dp0%\\alt\\pnpm.mjs" %*',
  ].join("\r\n");

  for (const comment of ["REM", "@rem", "::"]) {
    const got = resolvePnpmInvocation({
      platform: "win32",
      env: { PATH: shimDir, PATHEXT: ".CMD" },
      execPath: "D:\\node.exe",
      ...fakeFs({
        [shim]: `@echo off\r\n${comment} "${oldEntry}" %*\r\n${callLine}`,
        [oldEntry]: "",
        [`${shimDir}\\fake\\not-pnpm.js`]: "",
        [goodEntry]: "",
      }),
    });
    assert.deepEqual(got, { command: "D:\\node.exe", prefixArgs: [goodEntry] }, comment);
  }

  assert.throws(
    () =>
      resolvePnpmInvocation({
        platform: "win32",
        env: { PATH: shimDir, PATHEXT: ".CMD" },
        execPath: "D:\\node.exe",
        ...fakeFs({
          [shim]: `@echo off\r\nREM "${oldEntry}" %*\r\n:: "${oldEntry}" %*\r\n`,
          [oldEntry]: "",
        }),
      }),
    /未找到可用的 pnpm CLI/,
  );
});

test("win32 handles multiple PATH entries, skips unresolvable shims, and rejects relative PATH dirs", () => {
  const goodExe = "C:\\Tools\\pnpm dir\\pnpm.exe";
  const got = resolvePnpmInvocation({
    platform: "win32",
    env: {
      PATH: `relative\\bin;C:\\Broken;"C:\\Tools\\pnpm dir"`,
      PATHEXT: "",
    },
    execPath: "D:\\node.exe",
    ...fakeFs({
      "relative\\bin\\pnpm.exe": "",
      "C:\\Broken\\pnpm.cmd": '@echo off\r\nnode "C:\\corepack\\corepack.cjs" pnpm %*\r\n',
      [goodExe]: "",
    }),
  });
  assert.deepEqual(got, { command: goodExe, prefixArgs: [] });
});

test("win32 throws clear diagnostic error when shim is unresolvable or unreadable or PATH empty", () => {
  assert.throws(
    () =>
      resolvePnpmInvocation({
        platform: "win32",
        env: { PATH: "C:\\Broken", PATHEXT: ".CMD" },
        execPath: "D:\\node.exe",
        fileExists: (p) => p.toLowerCase() === "c:\\broken\\pnpm.cmd",
        readFile: () => {
          throw new Error("EACCES: permission denied");
        },
      }),
    /未找到可用的 pnpm CLI/,
  );

  assert.throws(
    () =>
      resolvePnpmInvocation({
        platform: "win32",
        env: { Path: "C:\\Tools\\pnpm", PATH: "" },
        execPath: "D:\\node.exe",
        ...fakeFs({ "C:\\Tools\\pnpm\\pnpm.exe": "" }),
      }),
    /未找到可用的 pnpm CLI/,
  );
});

test("win32 rejects non-execution batch statements even when referenced pnpm file exists", () => {
  const shimDir = "C:\\Bin";
  const shim = `${shimDir}\\pnpm.cmd`;
  const existingEntry = "C:\\Legacy\\pnpm.cjs";
  const nonExecShims = [
    ["echo only", `echo "${existingEntry}"`],
    ["@echo only", `@echo "${existingEntry}"`],
    ["if exist check only", `if exist "${existingEntry}" echo found`],
    ["set assignment only", `set "PNPM_HINT=${existingEntry}"`],
    ["REM comment with node call", `REM node "${existingEntry}" %*`],
    ["@REM comment with node call", `@rem node "${existingEntry}" %*`],
    [":: comment with node call", `:: node "${existingEntry}" %*`],
    ["non-node command with pnpm arg", `type "${existingEntry}"`],
    ["look-alike launcher", `"C:\\Tools\\not-node.exe" "${existingEntry}" %*`],
    ["node eval carrying pnpm path", `node -e "console.log('${existingEntry}')"`],
    [
      "node running other script with pnpm as trailing arg",
      `node "C:\\corepack\\corepack.cjs" "${existingEntry}"`,
    ],
    ["unbalanced quotes", `node "${existingEntry}`],
  ];

  for (const [label, content] of nonExecShims) {
    assert.throws(
      () =>
        resolvePnpmInvocation({
          platform: "win32",
          env: { PATH: shimDir, PATHEXT: ".CMD" },
          execPath: "D:\\node.exe",
          ...fakeFs({ [shim]: `@echo off\r\n${content}\r\n`, [existingEntry]: "" }),
        }),
      /未找到可用的 pnpm CLI/,
      label,
    );
  }
});

test("win32 ignores earlier non-execution statements and resolves the real node invocation", () => {
  const shimDir = "C:\\Bin";
  const shim = `${shimDir}\\pnpm.cmd`;
  const decoyEntry = "C:\\Legacy\\pnpm.cjs";
  const activeEntry = "C:\\Runtime\\pnpm.cjs";
  const cases = [
    ["@echo before node", `@echo "${decoyEntry}"\r\nnode "${activeEntry}" %*`],
    ["echo before @node", `echo "${decoyEntry}"\r\n@node "${activeEntry}" %*`],
    ["if exist before node", `if exist "${decoyEntry}" echo legacy\r\nnode "${activeEntry}" %*`],
    ["set assignment before node", `set "unused=${decoyEntry}"\r\nnode "${activeEntry}" %*`],
    [
      "non-node command chained before node",
      `echo "${decoyEntry}" & "D:\\Apps\\NodeJS\\node.exe" "${activeEntry}" %*`,
    ],
    [
      "node with standalone flag after decoy",
      `set "old=${decoyEntry}"\r\nnode --no-deprecation "${activeEntry}" %*`,
    ],
  ];

  for (const [label, content] of cases) {
    const got = resolvePnpmInvocation({
      platform: "win32",
      env: { PATH: shimDir, PATHEXT: ".CMD" },
      execPath: "D:\\node.exe",
      ...fakeFs({ [shim]: content, [decoyEntry]: "", [activeEntry]: "" }),
    });
    assert.deepEqual(got, { command: "D:\\node.exe", prefixArgs: [activeEntry] }, label);
  }
});

test("win32 resolves full npm cmd-shim script with ENDLOCAL chain and falls back across PATH", () => {
  const npmDir = "C:\\Users\\me\\AppData\\Roaming\\npm";
  const npmShim = `${npmDir}\\pnpm.cmd`;
  const npmEntry = `${npmDir}\\node_modules\\pnpm\\bin\\pnpm.cjs`;
  const fullNpmShim = [
    "@ECHO off",
    "GOTO start",
    ":find_dp0",
    "SET dp0=%~dp0",
    "EXIT /b",
    ":start",
    "SETLOCAL",
    "CALL :find_dp0",
    'IF EXIST "%dp0%\\node.exe" (',
    '  SET "_prog=%dp0%\\node.exe"',
    ") ELSE (",
    '  SET "_prog=node"',
    "  SET PATHEXT=%PATHEXT:;.JS;=;%",
    ")",
    "",
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\pnpm\\bin\\pnpm.cjs" %*',
  ].join("\r\n");

  const got = resolvePnpmInvocation({
    platform: "win32",
    env: { PATH: npmDir, PATHEXT: ".CMD" },
    execPath: "D:\\node.exe",
    ...fakeFs({ [npmShim]: fullNpmShim, [npmEntry]: "" }),
  });
  assert.deepEqual(got, { command: "D:\\node.exe", prefixArgs: [npmEntry] });

  const decoyDir = "C:\\DecoyBin";
  const decoyEntry = "C:\\Legacy\\pnpm.cjs";
  const recovered = resolvePnpmInvocation({
    platform: "win32",
    env: { PATH: `${decoyDir};${npmDir}`, PATHEXT: ".CMD" },
    execPath: "D:\\node.exe",
    ...fakeFs({
      [`${decoyDir}\\pnpm.cmd`]: `@echo off\r\necho "${decoyEntry}"\r\n`,
      [decoyEntry]: "",
      [npmShim]: fullNpmShim,
      [npmEntry]: "",
    }),
  });
  assert.deepEqual(recovered, { command: "D:\\node.exe", prefixArgs: [npmEntry] });
});

test("win32 does not split escaped ^& / ^| or line continuations and keeps normal & chains and quoted carets", () => {
  const shimDir = "C:\\Bin";
  const shim = `${shimDir}\\pnpm.cmd`;
  const decoy = `${shimDir}\\old\\pnpm.cjs`;
  const active = `${shimDir}\\active\\pnpm.cjs`;
  const quotedCaret = "C:\\dir^name\\pnpm.cjs";
  const files = { [decoy]: "", [active]: "", [quotedCaret]: "" };

  const rejectedCases = [
    ["escaped ampersand only", '@echo usage ^& node "%~dp0old\\pnpm.cjs"'],
    ["escaped pipe only", '@echo usage ^| node "%~dp0old\\pnpm.cjs"'],
    ["line continuation only", '@echo usage ^\r\nnode "%~dp0old\\pnpm.cjs"'],
  ];
  for (const [label, body] of rejectedCases) {
    assert.throws(
      () =>
        resolvePnpmInvocation({
          platform: "win32",
          env: { PATH: shimDir, PATHEXT: ".CMD" },
          execPath: "D:\\node.exe",
          ...fakeFs({ ...files, [shim]: `@echo off\r\n${body}\r\n` }),
        }),
      /未找到可用的 pnpm CLI/,
      label,
    );
  }

  const recoveryCases = [
    [
      "escaped ampersand before real node",
      '@echo usage ^& node "%~dp0old\\pnpm.cjs"\r\nnode "%~dp0active\\pnpm.cjs" %*',
      active,
    ],
    [
      "escaped pipe before real node",
      '@echo usage ^| node "%~dp0old\\pnpm.cjs"\r\nnode "%~dp0active\\pnpm.cjs" %*',
      active,
    ],
    [
      "line continuation before real node",
      '@echo usage ^\r\nnode "%~dp0old\\pnpm.cjs"\r\nnode "%~dp0active\\pnpm.cjs" %*',
      active,
    ],
    ["unescaped ampersand chain", '@echo text & node "%~dp0active\\pnpm.cjs" %*', active],
    ["quoted path containing caret", `node "${quotedCaret}" %*`, quotedCaret],
  ];
  for (const [label, body, expected] of recoveryCases) {
    const got = resolvePnpmInvocation({
      platform: "win32",
      env: { PATH: shimDir, PATHEXT: ".CMD" },
      execPath: "D:\\node.exe",
      ...fakeFs({ ...files, [shim]: `@echo off\r\n${body}\r\n` }),
    });
    assert.deepEqual(got, { command: "D:\\node.exe", prefixArgs: [expected] }, label);
  }

  const fallbackDir = "C:\\FallbackBin";
  const fallbackExe = `${fallbackDir}\\pnpm.exe`;
  const fellBack = resolvePnpmInvocation({
    platform: "win32",
    env: { PATH: `${shimDir};${fallbackDir}`, PATHEXT: ".CMD;.EXE" },
    execPath: "D:\\node.exe",
    ...fakeFs({
      ...files,
      [shim]: '@echo off\r\n@echo usage ^| node "%~dp0old\\pnpm.cjs"\r\n',
      [fallbackExe]: "",
    }),
  });
  assert.deepEqual(fellBack, { command: fallbackExe, prefixArgs: [] });
});

test("win32 only skips explicitly allowed standalone Node flags and rejects unknown or mode-changing options", () => {
  const shimDir = "C:\\Bin";
  const shim = `${shimDir}\\pnpm.cmd`;
  const decoy = `${shimDir}\\old\\pnpm.cjs`;
  const active = `${shimDir}\\active\\pnpm.cjs`;
  const files = { [decoy]: "", [active]: "" };

  const rejectedFlags = [
    ["--run script name", 'node --run "%~dp0old\\pnpm.cjs"'],
    ["unknown long flag", 'node --not-a-real-flag "%~dp0old\\pnpm.cjs"'],
    ["unknown long flag with equals", 'node --unknown-opt=1 "%~dp0old\\pnpm.cjs"'],
    ["mode-changing --test", 'node --test "%~dp0old\\pnpm.cjs"'],
    ["mode-changing --watch", 'node --watch "%~dp0old\\pnpm.cjs"'],
    ["invalid equals on allowed flag", 'node --no-deprecation=1 "%~dp0old\\pnpm.cjs"'],
  ];
  for (const [label, body] of rejectedFlags) {
    assert.throws(
      () =>
        resolvePnpmInvocation({
          platform: "win32",
          env: { PATH: shimDir, PATHEXT: ".CMD" },
          execPath: "D:\\node.exe",
          ...fakeFs({ ...files, [shim]: `@echo off\r\n${body}\r\n` }),
        }),
      /未找到可用的 pnpm CLI/,
      label,
    );
  }

  const recoveryCases = [
    [
      "--run followed by valid node call",
      'node --run "%~dp0old\\pnpm.cjs"\r\nnode "%~dp0active\\pnpm.cjs" %*',
    ],
    [
      "unknown flag followed by valid node call",
      'node --not-a-real-flag "%~dp0old\\pnpm.cjs"\r\nnode "%~dp0active\\pnpm.cjs" %*',
    ],
    ["allowed --no-deprecation", 'node --no-deprecation "%~dp0active\\pnpm.cjs" %*'],
    ["allowed --no-warnings", 'node --no-warnings "%~dp0active\\pnpm.cjs" %*'],
  ];
  for (const [label, body] of recoveryCases) {
    const got = resolvePnpmInvocation({
      platform: "win32",
      env: { PATH: shimDir, PATHEXT: ".CMD" },
      execPath: "D:\\node.exe",
      ...fakeFs({ ...files, [shim]: `@echo off\r\n${body}\r\n` }),
    });
    assert.deepEqual(got, { command: "D:\\node.exe", prefixArgs: [active] }, label);
  }
});

if (process.platform === "win32") {
  test("Windows real subprocess preserves exact argv across spaces, Chinese, quotes, empty args, and shell metacharacters", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "dsh pnpm 实测 "));
    try {
      const cliDir = path.join(dir, "runtime 目录");
      const shimDir = path.join(dir, "shim 目录");
      mkdirSync(cliDir);
      mkdirSync(shimDir);

      const cli = path.join(cliDir, "pnpm.cjs");
      writeFileSync(
        cli,
        [
          "const argv = process.argv.slice(2);",
          "process.stdout.write(JSON.stringify({ argv, cwd: process.cwd(), proxy: process.env.NODE_USE_ENV_PROXY ?? null, keep: process.env.DSH_A04_KEEP ?? null }));",
          'if (argv.includes("--exit-1")) process.exit(1);',
          'if (argv.includes("--exit-7")) process.exit(7);',
        ].join("\n"),
        "utf8",
      );

      const shim = path.join(shimDir, "pnpm.cmd");
      writeFileSync(
        shim,
        `@echo off\r\n"${process.execPath}" "%~dp0..\\runtime 目录\\pnpm.cjs" %*\r\n`,
        "utf8",
      );

      const env = {
        ...process.env,
        PATH: `${shimDir};${process.env.PATH ?? ""}`,
        PATHEXT: ".CMD;.EXE",
        DSH_A04_KEEP: "preserved",
      };
      delete env.npm_execpath;
      delete env.NPM_EXECPATH;

      const inv = resolvePnpmInvocation({ platform: "win32", env, execPath: process.execPath });
      assert.equal(inv.command, process.execPath);
      assert.equal(inv.prefixArgs.length, 1);
      assert.equal(inv.prefixArgs[0].toLowerCase(), cli.toLowerCase());

      const args = [
        "--filter",
        "@wingsky-1/dsh-notifier...",
        "--if-present",
        "./packages/dsh-notifier",
        "arg with spaces",
        "",
        "中文参数 测试",
        'q"uote',
        "'single'",
        "C:\\Users\\demo\\sub dir\\file.txt",
        "& echo injected",
        "| whoami",
        "%PATH%",
        "$(uname)",
        "a>b",
        "foo^bar",
        "!bang!",
      ];

      const res = spawnSync(inv.command, [...inv.prefixArgs, ...args], {
        cwd: dir,
        encoding: "utf8",
        env,
      });
      assert.equal(res.status, 0, res.error ? String(res.error) : res.stderr);
      const parsed = JSON.parse(res.stdout);
      assert.deepEqual(parsed.argv, args);
      assert.equal(parsed.cwd, dir);
      assert.equal(parsed.keep, "preserved");

      const exit1 = spawnSync(inv.command, [...inv.prefixArgs, "--exit-1"], {
        cwd: dir,
        encoding: "utf8",
        env,
      });
      assert.equal(exit1.status, 1);

      const exit7 = spawnSync(inv.command, [...inv.prefixArgs, "--exit-7"], {
        cwd: dir,
        encoding: "utf8",
        env,
      });
      assert.equal(exit7.status, 7);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
