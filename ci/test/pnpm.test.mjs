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

// Byte-for-byte text captured from real generators (shim-matrix.out.txt), pinned offline.
const NPM_CMD_SHIM_9_0_2 = [
  "@ECHO off",
  "GOTO start",
  ":find_dp0",
  "SET dp0=%~dp0",
  "EXIT /b",
  ":start",
  "SETLOCAL",
  "CALL :find_dp0",
  "",
  'IF EXIST "%dp0%\\node.exe" (',
  '  SET "_prog=%dp0%\\node.exe"',
  ") ELSE (",
  '  SET "_prog=node"',
  ")",
  "",
  'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & set PATHEXT=%PATHEXT:;.JS;=;% & "%_prog%"  "%dp0%\\node_modules\\pnpm\\bin\\pnpm.mjs" %*',
  "",
].join("\r\n");

const ZKOCHAN_JS_SHIM = [
  "@SETLOCAL",
  "@IF NOT DEFINED NODE_PATH (",
  '  @SET "NODE_PATH=\\fake\\store\\node_modules"',
  ") ELSE (",
  '  @SET "NODE_PATH=\\fake\\store\\node_modules;%NODE_PATH%"',
  ")",
  '@IF EXIST "%~dp0\\node.exe" (',
  '  "%~dp0\\node.exe"  "%~dp0\\node_modules\\pnpm\\bin\\pnpm.mjs" %*',
  ") ELSE (",
  "  @SET PATHEXT=%PATHEXT:;.JS;=;%",
  '  node  "%~dp0\\node_modules\\pnpm\\bin\\pnpm.mjs" %*',
  ")",
  "",
].join("\r\n");

const ZKOCHAN_COREPACK_SHIM = [
  "@SETLOCAL",
  '@IF EXIST "%~dp0\\node.exe" (',
  '  "%~dp0\\node.exe"  "%~dp0\\node_modules\\corepack\\dist\\pnpm.js" %*',
  ") ELSE (",
  "  @SET PATHEXT=%PATHEXT:;.JS;=;%",
  '  node  "%~dp0\\node_modules\\corepack\\dist\\pnpm.js" %*',
  ")",
  "",
].join("\r\n");

const ZKOCHAN_EXE_FORWARD_SHIM = [
  "@SETLOCAL",
  "@IF NOT DEFINED NODE_PATH (",
  '  @SET "NODE_PATH=\\fake\\store\\node_modules"',
  ") ELSE (",
  '  @SET "NODE_PATH=\\fake\\store\\node_modules;%NODE_PATH%"',
  ")",
  '@"%~dp0\\..\\pkg\\pnpm.exe"   %*',
  "",
].join("\r\n");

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
      (err) => {
        assert.match(err.message, /未找到可用的 pnpm CLI/);
        assert.match(err.message, /npm_execpath 指向了非受支持的 pnpm 入口类型/);
        assert.doesNotMatch(err.message, /可用 pnpm run 启动/);
        return true;
      },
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

test("win32 accepts existing absolute pnpm.exe from npm_execpath without reading shims", () => {
  for (const name of ["pnpm.exe", "PNPM.EXE", "Pnpm.exe"]) {
    const exe = `C:\\Users\\me\\AppData\\Local\\pnpm\\pkg\\${name}`;
    const got = resolvePnpmInvocation({
      platform: "win32",
      env: { npm_execpath: exe, PATH: "C:\\Other" },
      execPath: "D:\\Apps\\NodeJS\\node.exe",
      ...fakeFs({ [exe]: "" }),
      readFile: () => {
        throw new Error("valid pnpm.exe npm_execpath must not read PATH shims");
      },
    });
    assert.deepEqual(got, { command: path.win32.normalize(exe), prefixArgs: [] }, name);
  }

  const normalized = "C:\\Tools\\pnpm\\pkg\\pnpm.exe";
  const messy = "C:\\Tools\\pnpm\\pkg\\sub\\..\\pnpm.exe";
  const normalizedGot = resolvePnpmInvocation({
    platform: "win32",
    env: { npm_execpath: messy },
    execPath: "D:\\node.exe",
    ...fakeFs({ [normalized]: "" }),
  });
  assert.deepEqual(normalizedGot, { command: normalized, prefixArgs: [] });
});

test("win32 resolves standalone pnpm.cmd forwarding to pnpm.exe when bin has no pnpm.exe (D1 and D2)", () => {
  const shimDir = "C:\\Users\\me\\AppData\\Local\\pnpm\\bin";
  const shim = `${shimDir}\\pnpm.cmd`;
  const exe = "C:\\Users\\me\\AppData\\Local\\pnpm\\pkg\\pnpm.exe";
  const fs = fakeFs({ [shim]: ZKOCHAN_EXE_FORWARD_SHIM, [exe]: "" });
  const baseEnv = { Path: shimDir, PATHEXT: ".COM;.EXE;.BAT;.CMD" };

  // D1: direct `node ci/runner.mjs` (no npm_execpath); only pnpm.cmd in bin, pnpm.exe in ../pkg.
  const d1 = resolvePnpmInvocation({
    platform: "win32",
    env: baseEnv,
    execPath: "C:\\Node\\node.exe",
    ...fs,
  });
  assert.deepEqual(d1, { command: exe, prefixArgs: [] });
  assert.equal(fs.fileExists(`${shimDir}\\pnpm.exe`), false);

  // D2: `pnpm run` sets npm_execpath to the native pnpm.exe itself.
  const d2 = resolvePnpmInvocation({
    platform: "win32",
    env: { ...baseEnv, npm_execpath: exe },
    execPath: "C:\\Node\\node.exe",
    ...fs,
  });
  assert.deepEqual(d2, { command: exe, prefixArgs: [] });

  // Variants: %dp0% expansion, bare exe without %*, adjacent directory absolute path, .bat extension.
  const adjacentExe = "D:\\Standalone\\pkg\\pnpm.exe";
  const toolsExe = "C:\\Tools\\pnpm\\pkg\\pnpm.exe";
  const upperExe = "C:\\Tools\\pnpm\\pkg\\PNPM.EXE";
  const variants = [
    ['@"%dp0%\\..\\pkg\\pnpm.exe" %*', toolsExe],
    ['@"%~dp0\\..\\pkg\\pnpm.exe"', toolsExe],
    [`"${adjacentExe}" %*`, adjacentExe],
    ['@"%~dp0\\..\\pkg\\PNPM.EXE" %*', upperExe],
  ];
  for (const [line, expectedExe] of variants) {
    const batDir = "C:\\Tools\\pnpm\\bin";
    const bat = `${batDir}\\pnpm.bat`;
    const got = resolvePnpmInvocation({
      platform: "win32",
      env: { PATH: batDir, PATHEXT: ".BAT" },
      execPath: "C:\\Node\\node.exe",
      ...fakeFs({
        [bat]: `@echo off\r\n${line}\r\n`,
        [toolsExe]: "",
        [adjacentExe]: "",
        [upperExe]: "",
      }),
    });
    assert.deepEqual(got, { command: expectedExe, prefixArgs: [] }, line);
  }

  // Sub directory with %dp0% variable indirection forwarding to an ancestor's sibling pkg directory.
  const subShimDir = "C:\\Apps\\pnpm\\scripts\\bin";
  const subExe = "C:\\Apps\\pnpm\\pkg\\pnpm.exe";
  const subGot = resolvePnpmInvocation({
    platform: "win32",
    env: { PATH: subShimDir, PATHEXT: ".CMD" },
    execPath: "C:\\Node\\node.exe",
    ...fakeFs({
      [`${subShimDir}\\pnpm.cmd`]: `SET dp0=%~dp0\r\n@"%dp0%..\\..\\pkg\\pnpm.exe" %*\r\n`,
      [subExe]: "",
    }),
  });
  assert.deepEqual(subGot, { command: subExe, prefixArgs: [] });
});

test("win32 prefers Node JS entry over exe forward inside the same shim and direct pnpm.exe over shim", () => {
  const shimDir = "C:\\Mixed\\bin";
  const shim = `${shimDir}\\pnpm.cmd`;
  const jsEntry = `${shimDir}\\node_modules\\pnpm\\bin\\pnpm.cjs`;
  const forwardedExe = "C:\\Mixed\\pkg\\pnpm.exe";
  const text = `@echo off\r\n@"%~dp0\\..\\pkg\\pnpm.exe" %*\r\nnode "${jsEntry}" %*\r\n`;
  const got = resolvePnpmInvocation({
    platform: "win32",
    env: { PATH: shimDir, PATHEXT: ".CMD" },
    execPath: "D:\\node.exe",
    ...fakeFs({ [shim]: text, [jsEntry]: "", [forwardedExe]: "" }),
  });
  assert.deepEqual(got, { command: "D:\\node.exe", prefixArgs: [jsEntry] });

  // Within PATH, earlier directory shim wins per natural PATH order; PATHEXT .EXE before .CMD picks direct exe.
  const directDir = "C:\\DirectBin";
  const directExe = `${directDir}\\pnpm.exe`;
  const pathextGot = resolvePnpmInvocation({
    platform: "win32",
    env: { PATH: `${directDir};${shimDir}`, PATHEXT: ".COM;.EXE;.BAT;.CMD" },
    execPath: "D:\\node.exe",
    ...fakeFs({
      [shim]: text,
      [forwardedExe]: "",
      [`${directDir}\\pnpm.cmd`]: ZKOCHAN_EXE_FORWARD_SHIM,
      [directExe]: "",
    }),
  });
  assert.deepEqual(pathextGot, { command: directExe, prefixArgs: [] });
});

test("win32 resolves real-generator cmd-shim and @zkochan JS/corepack fixtures to JS entries", () => {
  const cases = [
    {
      label: "cmd-shim@9.0.2 npm global pnpm.mjs",
      dir: "C:\\RealShims\\npm",
      entry: "C:\\RealShims\\npm\\node_modules\\pnpm\\bin\\pnpm.mjs",
      text: NPM_CMD_SHIM_9_0_2,
    },
    {
      label: "@zkochan/cmd-shim JS entry with NODE_PATH block",
      dir: "C:\\RealShims\\zjs",
      entry: "C:\\RealShims\\zjs\\node_modules\\pnpm\\bin\\pnpm.mjs",
      text: ZKOCHAN_JS_SHIM,
    },
    {
      label: "@zkochan/cmd-shim corepack dist/pnpm.js",
      dir: "C:\\RealShims\\corepack",
      entry: "C:\\RealShims\\corepack\\node_modules\\corepack\\dist\\pnpm.js",
      text: ZKOCHAN_COREPACK_SHIM,
    },
  ];
  for (const { label, dir, entry, text } of cases) {
    const got = resolvePnpmInvocation({
      platform: "win32",
      env: { PATH: dir, PATHEXT: ".COM;.EXE;.BAT;.CMD" },
      execPath: "C:\\Node\\node.exe",
      ...fakeFs({ [`${dir}\\pnpm.cmd`]: text, [entry]: "" }),
    });
    assert.deepEqual(got, { command: "C:\\Node\\node.exe", prefixArgs: [entry] }, label);
  }
});

test("win32 rejects non-pnpm executables (cmd.exe, node.exe, other exe) for npm_execpath and shim targets", () => {
  const cmdExe = "C:\\Windows\\System32\\cmd.exe";
  const nodeExe = "C:\\Program Files\\nodejs\\node.exe";
  const otherExe = "C:\\Tools\\not-pnpm.exe";
  const pathExe = "C:\\Tools\\pnpm\\pnpm.exe";
  const fs = fakeFs({
    [cmdExe]: "",
    [nodeExe]: "",
    [otherExe]: "",
    [pathExe]: "",
  });

  for (const badExe of [cmdExe, nodeExe, otherExe]) {
    // Falls back to PATH instead of executing or aborting on unsupported npm_execpath.
    const fallback = resolvePnpmInvocation({
      platform: "win32",
      env: { npm_execpath: badExe, PATH: "C:\\Tools\\pnpm", PATHEXT: ".EXE" },
      execPath: "D:\\node.exe",
      ...fs,
    });
    assert.deepEqual(fallback, { command: pathExe, prefixArgs: [] }, badExe);

    // Without a PATH fallback, throws with the provided-npm_execpath diagnostic (no pnpm run hint).
    assert.throws(
      () =>
        resolvePnpmInvocation({
          platform: "win32",
          env: { npm_execpath: badExe, PATH: "C:\\Empty", PATHEXT: ".EXE" },
          execPath: "D:\\node.exe",
          ...fs,
        }),
      (err) => {
        assert.match(err.message, /未找到可用的 pnpm CLI/);
        assert.match(err.message, /npm_execpath 指向了非受支持的 pnpm 入口类型/);
        assert.doesNotMatch(err.message, /可用 pnpm run 启动/);
        return true;
      },
      badExe,
    );
  }

  const shimDir = "C:\\ShimOnly";
  const shim = `${shimDir}\\pnpm.cmd`;
  for (const target of [cmdExe, nodeExe, otherExe]) {
    assert.throws(
      () =>
        resolvePnpmInvocation({
          platform: "win32",
          env: { PATH: shimDir, PATHEXT: ".CMD" },
          execPath: "D:\\node.exe",
          ...fakeFs({
            [shim]: `@echo off\r\n@"${target}" %*\r\n`,
            [cmdExe]: "",
            [nodeExe]: "",
            [otherExe]: "",
          }),
        }),
      (err) => {
        assert.match(err.message, /未找到可用的 pnpm CLI/);
        assert.match(err.message, /npm_execpath 未提供/);
        assert.match(err.message, /可用 pnpm run 启动以提供 npm_execpath/);
        return true;
      },
      target,
    );
  }
});

test("win32 rejects pnpm.exe shim targets with extra args, relative path, missing file, bad quotes, or caret", () => {
  const shimDir = "C:\\Standalone\\bin";
  const shim = `${shimDir}\\pnpm.cmd`;
  const exe = "C:\\Standalone\\pkg\\pnpm.exe";
  const exeFiles = { [exe]: "", "C:\\Standalone\\bin\\pnpm.exe": "", "pnpm.exe": "" };
  const rejectedShims = [
    ["hardcoded flag before %*", `@"%~dp0\\..\\pkg\\pnpm.exe" --foo %*`],
    ["hardcoded flag only", `@"%~dp0\\..\\pkg\\pnpm.exe" --global`],
    ["extra token after %*", `@"%~dp0\\..\\pkg\\pnpm.exe" %* extra`],
    ["duplicated %*", `@"%~dp0\\..\\pkg\\pnpm.exe" %* %*`],
    ["relative dot exe", `".\\pnpm.exe" %*`],
    ["relative parent traversal", `@"..\\pkg\\pnpm.exe" %*`],
    ["missing pnpm.exe file", `@"C:\\missing\\pnpm.exe" %*`],
    ["unclosed quote", `@"%~dp0\\..\\pkg\\pnpm.exe %*`],
    ["unquoted caret in args", `@"%~dp0\\..\\pkg\\pnpm.exe" ^& echo hi`],
    ["unquoted caret suffix", `@"%~dp0\\..\\pkg\\pnpm.exe" %* ^`],
    ["line continuation", `@"%~dp0\\..\\pkg\\pnpm.exe" ^\r\n%*`],
    ["lookalike exe name", `@"%~dp0\\..\\pkg\\pnpm.exe.cmd" %*`],
  ];

  for (const [label, content] of rejectedShims) {
    assert.throws(
      () =>
        resolvePnpmInvocation({
          platform: "win32",
          env: { PATH: shimDir, PATHEXT: ".CMD" },
          execPath: "D:\\node.exe",
          ...fakeFs({
            ...exeFiles,
            "C:\\Standalone\\pkg\\pnpm.exe.cmd": "",
            [shim]: `@echo off\r\n${content}\r\n`,
          }),
        }),
      /未找到可用的 pnpm CLI/,
      label,
    );
  }

  // Rejected exe-forward shim falls back to a later PATH directory with a direct pnpm.exe.
  const fallbackDir = "C:\\FallbackPnpm";
  const fallbackExe = `${fallbackDir}\\pnpm.exe`;
  const recovered = resolvePnpmInvocation({
    platform: "win32",
    env: { PATH: `${shimDir};${fallbackDir}`, PATHEXT: ".CMD;.EXE" },
    execPath: "D:\\node.exe",
    ...fakeFs({
      [shim]: `@echo off\r\n@"%~dp0\\..\\pkg\\pnpm.exe" --foo %*\r\n`,
      [exe]: "",
      [fallbackExe]: "",
    }),
  });
  assert.deepEqual(recovered, { command: fallbackExe, prefixArgs: [] });
});

test("win32 missing-pnpm diagnostic distinguishes provided vs missing npm_execpath", () => {
  const unsupported = "C:\\Windows\\System32\\cmd.exe";
  const fs = fakeFs({ [unsupported]: "" });

  for (const env of [
    { PATH: "C:\\Empty", PATHEXT: ".CMD" },
    { PATH: "C:\\Empty", PATHEXT: ".CMD", npm_execpath: "" },
    { PATH: "C:\\Empty", PATHEXT: ".CMD", npm_execpath: "   " },
  ]) {
    assert.throws(
      () =>
        resolvePnpmInvocation({
          platform: "win32",
          env,
          execPath: "D:\\node.exe",
          ...fs,
        }),
      (err) => {
        assert.match(err.message, /^未找到可用的 pnpm CLI：npm_execpath 未提供/);
        assert.match(err.message, /可用 pnpm run 启动以提供 npm_execpath/);
        assert.doesNotMatch(err.message, /npm_execpath 指向了非受支持的 pnpm 入口类型/);
        return true;
      },
    );
  }

  for (const npmExecPath of [
    unsupported,
    "C:\\missing\\pnpm.exe",
    "relative\\pnpm.exe",
    "C:\\bad\\pnpm.cjs",
  ]) {
    assert.throws(
      () =>
        resolvePnpmInvocation({
          platform: "win32",
          env: { PATH: "C:\\Empty", PATHEXT: ".CMD", npm_execpath: npmExecPath },
          execPath: "D:\\node.exe",
          ...fs,
        }),
      (err) => {
        assert.match(err.message, /^未找到可用的 pnpm CLI：npm_execpath 已提供/);
        assert.match(err.message, /npm_execpath 指向了非受支持的 pnpm 入口类型/);
        assert.doesNotMatch(err.message, /可用 pnpm run 启动/);
        assert.doesNotMatch(err.message, /npm_execpath 未提供/);
        return true;
      },
      npmExecPath,
    );
  }
});

test(
  "Windows real subprocess preserves exact argv across spaces, Chinese, quotes, empty args, and shell metacharacters",
  { skip: process.platform !== "win32" },
  () => {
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
  },
);
