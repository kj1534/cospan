import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { installForCodexHost } from '../../src/hosts/install/installer.mjs';
import { buildSpawnCommand } from '../../src/runtime/targets/registry.mjs';
import {
  buildChildEnv,
  createCmdShimFixture,
  FAKE_FILES,
  MCP_SERVER,
  rmTree,
  ROOT_DIR,
  runCospan,
  TARGET_BIN_ENV_VARS,
  WIN_ONLY,
  writeNpmCmdShim,
} from '../helpers/windows.mjs';

test(
  'win32 .cmd shims: doctor --check discovers all 7 targets, versions, and contracts',
  WIN_ONLY,
  () => {
    const fx = createCmdShimFixture('cospan-win-doc-');
    try {
      const docRes = runCospan(['doctor', '--check', '--offline', '--json'], {
        cwd: fx.repo,
        env: fx.env,
      });
      assert.equal(docRes.code, 0, `doctor stderr=${docRes.stderr}\nstdout=${docRes.stdout}`);
      const parsed = JSON.parse(docRes.stdout);
      assert.equal(parsed.contracts_ok, true, JSON.stringify(parsed.contracts, null, 2));
      for (const id of ['agy', 'codebuddy', 'codex', 'claude', 'dsh', 'grok', 'pi']) {
        assert.equal(parsed.targets[id].installed, true, `${id} should be discovered`);
        assert.match(parsed.targets[id].binary, /\.cmd$/i, `${id} should resolve to .cmd shim`);
        assert.ok(parsed.targets[id].version, `${id} version probe should succeed via .cmd shim`);
        assert.equal(parsed.contracts[id]?.ok, true, `${id} --help contract probe should succeed`);
      }
    } finally {
      rmTree(fx.root);
    }
  }
);

test(
  'win32 .cmd shims: ask and send+wait preserve cmd.exe-hostile prompts on codex, agy and pi',
  WIN_ONLY,
  () => {
    const fx = createCmdShimFixture('cospan-win-cmd-');
    try {
      const askRes = runCospan(['ask', '--to', 'codex', '--prompt', 'hello via cmd'], {
        cwd: fx.repo,
        env: fx.env,
      });
      assert.equal(askRes.code, 0, `ask failed: ${askRes.stderr}\n${askRes.stdout}`);
      assert.match(askRes.stdout, /codex_model=/);
      assert.match(askRes.stdout, /hello via cmd/);

      const hostilePrompt = [
        'Line 1: "double quotes" & ampersand | pipe',
        'Line 2: literal %OS% must stay unexpanded',
        'Line 3: trailing sentinel END_HOSTILE',
      ].join('\n');

      for (const target of ['codex', 'agy', 'pi']) {
        const sendRes = runCospan(['send', '--to', target, '--raw', '--stdin', '--json'], {
          cwd: fx.repo,
          env: fx.env,
          input: hostilePrompt,
        });
        assert.equal(sendRes.code, 0, `${target} send failed: ${sendRes.stderr}`);
        const { job_id: jobId } = JSON.parse(sendRes.stdout);

        const waitRes = runCospan(['wait', jobId, '--timeout', '30s'], {
          cwd: fx.repo,
          env: fx.env,
        });
        assert.equal(
          waitRes.code,
          0,
          `${target} wait failed (code ${waitRes.code}):\n${waitRes.stdout}\n${waitRes.stderr}`
        );
        assert.ok(waitRes.stdout.includes('Line 1: "double quotes" & ampersand | pipe'));
        assert.ok(waitRes.stdout.includes('Line 2: literal %OS% must stay unexpanded'));
        assert.ok(waitRes.stdout.includes('Line 3: trailing sentinel END_HOSTILE'));
        assert.ok(
          !waitRes.stdout.includes('Windows_NT'),
          `${target} must not expand %OS% via cmd.exe`
        );
      }
    } finally {
      rmTree(fx.root);
    }
  }
);

test(
  'win32 .cmd shims: installForCodexHost registers marketplace via codex.cmd without EINVAL',
  WIN_ONLY,
  () => {
    const fx = createCmdShimFixture('cospan-win-reg-');
    try {
      const codexPkgRoot = path.join(fx.root, 'codex-pkg');
      const marketRoot = path.join(fx.root, 'codex-market');
      fs.mkdirSync(path.join(codexPkgRoot, 'src', 'mcp'), { recursive: true });
      fs.copyFileSync(MCP_SERVER, path.join(codexPkgRoot, 'src', 'mcp', 'cospan-mcp.mjs'));

      const discovered = {
        codex: {
          id: 'codex',
          installed: true,
          binary: fx.shims.codex,
          version: '0.167.2-fake',
          phase: 1,
          driverReady: true,
        },
      };
      const res = installForCodexHost({
        discovered,
        registerWithCodexCli: true,
        packageRoot: codexPkgRoot,
        marketplaceRoot: marketRoot,
      });
      assert.equal(res.registration.attempted, true);
      assert.equal(res.registration.ok, true, JSON.stringify(res.registration, null, 2));
    } finally {
      rmTree(fx.root);
    }
  }
);

test(
  'win32 fallback discovery: discoverAllTargets finds %APPDATA%\\npm and .local\\bin shims',
  WIN_ONLY,
  () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cospan-win-fallback-'));
    try {
      const profile = path.join(root, 'profile');
      const appData = path.join(profile, 'AppData', 'Roaming');
      const localAppData = path.join(profile, 'AppData', 'Local');
      const npmBin = path.join(appData, 'npm');
      const localBin = path.join(profile, '.local', 'bin');
      const home = path.join(root, 'cospan-home');

      for (const d of [npmBin, localBin, localAppData, home]) {
        fs.mkdirSync(path.join(d, 'scripts'), { recursive: true });
      }
      fs.copyFileSync(FAKE_FILES.codex, path.join(npmBin, 'scripts', 'fake-codex.mjs'));
      fs.copyFileSync(FAKE_FILES.claude, path.join(localBin, 'scripts', 'fake-claude.mjs'));
      const codexShim = writeNpmCmdShim(npmBin, 'codex', 'scripts\\fake-codex.mjs');
      const claudeShim = writeNpmCmdShim(localBin, 'claude', 'scripts\\fake-claude.mjs');

      const sysRoot = process.env.SystemRoot || 'C:\\Windows';
      const targetsUrl = pathToFileURL(
        path.join(ROOT_DIR, 'src', 'runtime', 'targets', 'registry.mjs')
      ).href;
      const probeScript =
        `import { discoverAllTargets } from ${JSON.stringify(targetsUrl)};` +
        'process.stdout.write(JSON.stringify(discoverAllTargets()));';

      const env = buildChildEnv(
        {
          USERPROFILE: profile,
          HOME: profile,
          APPDATA: appData,
          LOCALAPPDATA: localAppData,
          COSPAN_HOME: home,
          COSPAN_CONFIG_DIR: home,
          PATH: `${sysRoot}\\System32;${sysRoot}`,
        },
        [...TARGET_BIN_ENV_VARS, 'HOMEDRIVE', 'HOMEPATH']
      );
      const res = spawnSync(process.execPath, ['--input-type=module', '-e', probeScript], {
        env,
        encoding: 'utf8',
        windowsHide: true,
      });
      assert.equal(res.status, 0, res.stderr);
      const discovered = JSON.parse(res.stdout);
      assert.equal(discovered.codex.installed, true, JSON.stringify(discovered.codex));
      assert.equal(path.resolve(discovered.codex.binary), path.resolve(codexShim));
      assert.equal(discovered.claude.installed, true, JSON.stringify(discovered.claude));
      assert.equal(path.resolve(discovered.claude.binary), path.resolve(claudeShim));
    } finally {
      rmTree(root);
    }
  }
);

function writeCmdShim(dir, name, lines) {
  const shimPath = path.join(dir, `${name}.cmd`);
  fs.writeFileSync(shimPath, `${lines.join('\r\n')}\r\n`, 'utf8');
  return shimPath;
}

function nodeShim(
  dir,
  name,
  relPath,
  { quoted = true, dp0 = '%~dp0', prog = true, progFlags = '' } = {}
) {
  const target = quoted ? `"${dp0}\\${relPath}"` : `${dp0}\\${relPath}`;
  const invocation = prog
    ? `"%_prog%"${progFlags ? ` ${progFlags}` : ''} ${target} %*`
    : `${target} %*`;
  return writeCmdShim(dir, name, [
    '@ECHO off',
    'SETLOCAL',
    ...(prog ? ['SET "_prog=node"', invocation] : [invocation]),
  ]);
}

test('buildSpawnCommand unwraps extensionless Node .cmd shims via %~dp0 and %dp0%', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cospan-shim-extensionless-'));
  try {
    const binDir = path.join(root, 'bin');
    const pkgBin = path.join(root, 'pkg', 'bin');
    const spacedBin = path.join(root, 'my cli', 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(pkgBin, { recursive: true });
    fs.mkdirSync(spacedBin, { recursive: true });

    const envNode = path.join(pkgBin, 'cli');
    fs.writeFileSync(envNode, '#!/usr/bin/env node\nprocess.stdout.write("ok");\n', 'utf8');
    const shimA = nodeShim(binDir, 'quoted', path.join('..', 'pkg', 'bin', 'cli'));
    const resA = buildSpawnCommand(shimA, ['--flag', 'a b']);
    assert.equal(resA.cmd, process.execPath);
    assert.equal(resA.args[0], path.resolve(envNode));
    assert.deepEqual(resA.args.slice(1), ['--flag', 'a b']);
    assert.equal(resA.windowsVerbatimArguments, false);

    const npmShim = nodeShim(binDir, 'npm-form', path.join('..', 'pkg', 'bin', 'cli'), {
      dp0: '%dp0%',
    });
    const resNpm = buildSpawnCommand(npmShim, ['--flag']);
    assert.equal(resNpm.cmd, process.execPath);
    assert.equal(resNpm.args[0], path.resolve(envNode));

    const flaggedShim = nodeShim(binDir, 'flagged', path.join('..', 'pkg', 'bin', 'cli'), {
      progFlags: '--no-warnings --expose-gc',
    });
    const resFlagged = buildSpawnCommand(flaggedShim, ['--flag']);
    assert.equal(resFlagged.cmd, process.execPath);
    assert.deepEqual(resFlagged.args, [
      '--no-warnings',
      '--expose-gc',
      path.resolve(envNode),
      '--flag',
    ]);

    const plainBin = path.join(root, 'plain', 'bin');
    fs.mkdirSync(plainBin, { recursive: true });
    const directNode = path.join(plainBin, 'tool');
    fs.writeFileSync(directNode, '#!/usr/local/bin/node\n', 'utf8');
    const shimB = nodeShim(binDir, 'unquoted', path.join('..', 'plain', 'bin', 'tool'), {
      quoted: false,
      prog: false,
    });
    const resB = buildSpawnCommand(shimB, ['arg']);
    assert.equal(resB.cmd, process.execPath);
    assert.equal(resB.args[0], path.resolve(directNode));
    assert.deepEqual(resB.args.slice(1), ['arg']);

    const envNodeSpaced = path.join(spacedBin, 'env tool');
    fs.writeFileSync(envNodeSpaced, '#!/usr/bin/env -S node --no-warnings\n', 'utf8');
    const shimC = nodeShim(binDir, 'spaced', path.join('..', 'my cli', 'bin', 'env tool'));
    const resC = buildSpawnCommand(shimC, []);
    assert.equal(resC.cmd, process.execPath);
    assert.equal(resC.args[0], path.resolve(envNodeSpaced));

    const directLauncher = path.join(binDir, 'launcher');
    fs.writeFileSync(directLauncher, '#!/usr/bin/env node\n', 'utf8');
    const directShim = writeCmdShim(binDir, 'direct-dp0', [
      '@ECHO off',
      'SETLOCAL',
      'SET "_prog=node"',
      '"%_prog%" "%~dp0launcher" %*',
    ]);
    const resDirect = buildSpawnCommand(directShim, ['--ok']);
    assert.equal(resDirect.cmd, process.execPath);
    assert.deepEqual(resDirect.args, [path.resolve(directLauncher), '--ok']);

    const bogusShim = writeCmdShim(binDir, 'bogus-dp0', [
      '@ECHO off',
      'SETLOCAL',
      'SET "_prog=node"',
      '"%_prog%" "%~dp0%launcher" %*',
    ]);
    const resBogus = buildSpawnCommand(bogusShim, ['--ok']);
    assert.notEqual(resBogus.cmd, process.execPath);
  } finally {
    rmTree(root);
  }
});

test('buildSpawnCommand refuses custom SET or trailing-argument .cmd shims', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cospan-shim-unsafe-'));
  try {
    const binDir = path.join(root, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const script = path.join(binDir, 'cli');
    fs.writeFileSync(script, '#!/usr/bin/env node\n', 'utf8');
    const customEnv = writeCmdShim(binDir, 'custom-env', [
      '@ECHO off',
      'SETLOCAL',
      'SET CUSTOM_ENV=1',
      'SET "_prog=node"',
      '"%_prog%" "%~dp0\\cli" %*',
    ]);
    const trailingArg = writeCmdShim(binDir, 'trailing-arg', [
      '@ECHO off',
      'SETLOCAL',
      'SET "_prog=node"',
      '"%_prog%" "%~dp0\\cli" --fixed %*',
    ]);
    for (const shim of [customEnv, trailingArg]) {
      const res = buildSpawnCommand(shim, ['--check']);
      assert.notEqual(res.cmd, process.execPath, `${path.basename(shim)} must not unwrap`);
      if (process.platform === 'win32') {
        assert.match(res.cmd, /cmd(?:\.exe)?$/i);
        assert.equal(res.windowsVerbatimArguments, true);
      } else {
        assert.equal(res.cmd, shim);
      }
    }
  } finally {
    rmTree(root);
  }
});

test('buildSpawnCommand rejects env expansion, cd, and chained .cmd shims', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cospan-shim-env-'));
  try {
    const binDir = path.join(root, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const script = path.join(binDir, 'cli');
    fs.writeFileSync(script, '#!/usr/bin/env node\n', 'utf8');
    const shims = [
      writeCmdShim(binDir, 'env-option', [
        '@ECHO off',
        'SETLOCAL',
        'SET "_prog=node"',
        '"%_prog%" --flag=%MY_VAR% "%~dp0\\cli" %*',
      ]),
      writeCmdShim(binDir, 'env-script', [
        '@ECHO off',
        'SETLOCAL',
        'SET "_prog=node"',
        '"%_prog%" "%~dp0\\cli%MY_VAR%" %*',
      ]),
      writeCmdShim(binDir, 'standalone-cd', [
        '@ECHO off',
        'SETLOCAL',
        'cd /d "%~dp0.."',
        'SET "_prog=node"',
        '"%_prog%" "%~dp0\\cli" %*',
      ]),
      writeCmdShim(binDir, 'chained-cd', [
        '@ECHO off',
        'SETLOCAL',
        'SET "_prog=node"',
        'cd /d "%~dp0.." && "%_prog%" "%~dp0\\cli" %*',
      ]),
      writeCmdShim(binDir, 'pushd', [
        '@ECHO off',
        'SETLOCAL',
        'pushd "%~dp0.."',
        'SET "_prog=node"',
        '"%_prog%" "%~dp0\\cli" %*',
      ]),
    ];
    for (const shim of shims) {
      const res = buildSpawnCommand(shim, ['--check']);
      assert.notEqual(res.cmd, process.execPath, `${path.basename(shim)} must not unwrap`);
      if (process.platform === 'win32') {
        assert.match(res.cmd, /cmd(?:\.exe)?$/i);
        assert.equal(res.windowsVerbatimArguments, true);
      } else {
        assert.equal(res.cmd, shim);
      }
    }
  } finally {
    rmTree(root);
  }
});

test(
  'win32 .cmd shims: ask and send+wait unwrap a generated extensionless Node shim',
  WIN_ONLY,
  () => {
    const fx = createCmdShimFixture('cospan-win-noext-');
    try {
      const noExt = path.join(fx.binDir, 'scripts', 'fake-pi-noext');
      fs.copyFileSync(FAKE_FILES.pi, noExt);
      fs.chmodSync(noExt, 0o755);
      const shim = writeCmdShim(fx.binDir, 'pi-noext', [
        '@ECHO off',
        'SETLOCAL',
        'SET "_prog=node"',
        '"%_prog%" "%~dp0\\scripts\\fake-pi-noext" %*',
      ]);
      const env = { ...fx.env, PI_BIN: shim };
      const ask = runCospan(['ask', '--to', 'pi', '--prompt', 'noext ask'], {
        cwd: fx.repo,
        env,
      });
      assert.equal(ask.code, 0, `ask failed: ${ask.stderr}\n${ask.stdout}`);
      assert.match(ask.stdout, /pi_model=/);

      const send = runCospan(['send', '--to', 'pi', '--wait', '--prompt', 'noext send'], {
        cwd: fx.repo,
        env,
      });
      assert.equal(send.code, 0, `send failed: ${send.stderr}\n${send.stdout}`);
      assert.match(send.stdout, /noext send/);
    } finally {
      rmTree(fx.root);
    }
  }
);

test('buildSpawnCommand does not unwrap non-Node or missing extensionless shim targets', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cospan-shim-non-node-'));
  try {
    const binDir = path.join(root, 'bin');
    fs.mkdirSync(binDir, { recursive: true });

    const shellScript = path.join(binDir, 'shell-cli');
    fs.writeFileSync(shellScript, '#!/bin/sh\necho hi\n', 'utf8');
    const shellShim = nodeShim(binDir, 'shell', 'shell-cli');

    const pythonScript = path.join(binDir, 'py-cli');
    fs.writeFileSync(pythonScript, '#!/usr/bin/env python\nprint("hi")\n', 'utf8');
    const pythonShim = nodeShim(binDir, 'python', 'py-cli');

    const elfFile = path.join(binDir, 'elf-cli');
    fs.writeFileSync(elfFile, Buffer.from([0x00, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x00]));

    const binaryShim = nodeShim(binDir, 'binary', 'elf-cli');
    const missingShim = nodeShim(binDir, 'missing', 'does-not-exist');

    for (const shim of [shellShim, pythonShim, binaryShim, missingShim]) {
      const res = buildSpawnCommand(shim, ['--check']);
      assert.notEqual(res.cmd, process.execPath, `${path.basename(shim)} must not unwrap`);
      if (process.platform === 'win32') {
        assert.match(res.cmd, /cmd(?:\.exe)?$/i);
        assert.equal(res.windowsVerbatimArguments, true);
      } else {
        assert.equal(res.cmd, shim);
      }
    }
  } finally {
    rmTree(root);
  }
});

test('buildSpawnCommand keeps unwrapping .mjs, .cjs, and .js .cmd shims', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cospan-shim-ext-'));
  try {
    for (const ext of ['mjs', 'cjs', 'js']) {
      const scriptsDir = path.join(root, 'scripts');
      fs.mkdirSync(scriptsDir, { recursive: true });
      const script = path.join(scriptsDir, `tool-${ext}.${ext}`);
      fs.writeFileSync(script, 'process.exit(0);\n', 'utf8');
      const shim = writeNpmCmdShim(root, `tool-${ext}`, `scripts\\tool-${ext}.${ext}`);
      const res = buildSpawnCommand(shim, ['--x']);
      assert.equal(res.cmd, process.execPath, `.${ext} shim should unwrap`);
      assert.equal(res.args[0], script);
      assert.deepEqual(res.args.slice(1), ['--x']);
    }
  } finally {
    rmTree(root);
  }
});
