import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { installForCodexHost } from '../../src/installer.mjs';
import { buildSpawnCommand } from '../../src/targets.mjs';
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
      for (const id of ['agy', 'codex', 'claude', 'dsh', 'grok', 'codebuddy', 'pi']) {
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
  'win32 .cmd shims: send+wait preserve hostile prompts on codex, agy, codebuddy and pi',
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

      for (const target of ['codex', 'agy', 'codebuddy', 'pi']) {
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

test('buildSpawnCommand win32 unwraps npm .cmd shims inside space-containing directories', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cospan-cmd-space-'));
  try {
    const binDir = path.join(root, 'program files', 'tool bin');
    const scriptsDir = path.join(binDir, 'scripts');
    fs.mkdirSync(scriptsDir, { recursive: true });
    fs.copyFileSync(FAKE_FILES.codebuddy, path.join(scriptsDir, 'fake codebuddy.mjs'));
    const shim = writeNpmCmdShim(binDir, 'codebuddy', 'scripts\\fake codebuddy.mjs');
    const args = ['-p', '--add-dir', '/workspace with spaces', '--model', 'glm-5.4'];
    const spawnCmd = buildSpawnCommand(shim, args, 'win32');
    assert.equal(spawnCmd.cmd, process.execPath);
    assert.deepEqual(spawnCmd.args, [path.resolve(scriptsDir, 'fake codebuddy.mjs'), ...args]);
    assert.equal(spawnCmd.windowsVerbatimArguments, false);
  } finally {
    rmTree(root);
  }
});

test('buildSpawnCommand win32 routes native .cmd wrappers through ComSpec quoting', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cospan-cmd-native-'));
  const original = process.env.ComSpec;
  try {
    const binDir = path.join(root, 'native tools');
    fs.mkdirSync(binDir, { recursive: true });
    const cmdPath = path.join(binDir, 'native tool.cmd');
    fs.writeFileSync(cmdPath, '@ECHO off\r\nECHO native wrapper\r\n', 'utf8');
    process.env.ComSpec = 'C:\\Windows\\System32\\cmd.exe';

    const args = ['-p', 'literal %OS% & | "quotes"', 'tail'];
    const spawnCmd = buildSpawnCommand(cmdPath, args, 'win32');
    assert.equal(spawnCmd.cmd, 'C:\\Windows\\System32\\cmd.exe');
    assert.deepEqual(spawnCmd.args.slice(0, 3), ['/d', '/s', '/c']);
    assert.equal(spawnCmd.windowsVerbatimArguments, true);
    const line = spawnCmd.args[3];
    assert.ok(line.startsWith('"') && line.endsWith('"'), line);
    assert.ok(line.includes(`"${cmdPath}"`), line);
    assert.ok(line.includes(' -p '), line);
    assert.ok(line.includes('literal "^%"OS"^%"'), line);
    assert.ok(line.includes('& | '), line);
    assert.ok(line.includes('\\"quotes\\"'), line);
    assert.ok(line.endsWith(' tail"'), line);
  } finally {
    if (original === undefined) delete process.env.ComSpec;
    else process.env.ComSpec = original;
    rmTree(root);
  }
});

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
      const targetsUrl = pathToFileURL(path.join(ROOT_DIR, 'src', 'targets.mjs')).href;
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
