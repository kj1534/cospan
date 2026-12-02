import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import {
  durationToMs,
  JOB_EXIT_CODES,
  main,
  parseCliArgs,
  repoRoot,
  workspaceStateDir,
} from '../../src/cli.mjs';
import {
  installForAgyHost,
  installForCodexHost,
  writeJsonFileAtomic,
} from '../../src/installer.mjs';
import { TARGET_MODEL_SHORTCUTS } from '../../src/config.mjs';
import { listWorkspaceBoard } from '../../src/sidebar-state.mjs';
import { apply as applyDshPlugin } from '../../dsh/index.mjs';
import { FAKE_FILES, MCP_SERVER } from '../helpers/paths.mjs';

const {
  agy: FAKE_AGY,
  codex: FAKE_CODEX,
  claude: FAKE_CLAUDE,
  dsh: FAKE_DSH,
  grok: FAKE_GROK,
} = FAKE_FILES;

function assertVerbatimSkillContract(skillText, targetId) {
  const frontmatterMatch = /^---\n([\s\S]*?)\n---\n/.exec(skillText);
  assert.ok(frontmatterMatch, `${targetId} SKILL.md must include YAML frontmatter`);
  const descLine = frontmatterMatch[1].split('\n').find((line) => line.startsWith('description:'));
  assert.ok(descLine, `${targetId} frontmatter must include description`);
  for (const shortcut of TARGET_MODEL_SHORTCUTS[targetId]) {
    assert.ok(
      descLine.includes(shortcut),
      `${targetId} frontmatter description must include shortcut "${shortcut}"`
    );
    assert.ok(
      skillText.includes(`\`${shortcut}\``),
      `${targetId} skill body must list shortcut "${shortcut}"`
    );
  }
  assert.match(skillText, /verbatim/i);
  assert.match(skillText, /Never guess or expand version numbers/i);
  assert.match(skillText, /append effort suffixes/i);
  assert.doesNotMatch(
    skillText,
    /gpt-6\.2-|gpt-6\.1-|gpt-6-|gpt-5\.3-codex-spark|gemini-3\.8-|gemini-4-|claude-opus-5-5|claude-sonnet-5-5|Opus 5\.5|Sonnet 5\.5|deepseek-flash|deepseek-v4-pro|deepseek-chat|deepseek-reasoner|grok-4\./
  );
  if (targetId === 'codebuddy') {
    assert.match(skillText, /`dontAsk` for read-only work and `acceptEdits` for writable work/);
    assert.match(skillText, /does not create an OS sandbox/);
    assert.doesNotMatch(skillText, /opt into strict OS sandboxing|opts into OS sandboxing/);
  }
  if (targetId === 'pi') {
    assert.match(skillText, /--tools read,grep,find,ls/);
    assert.match(skillText, /--no-mcp/);
    assert.match(skillText, /without OS sandboxing/);
  }
}

function assertReferenceExclusive(skillsRoot, prefix, relPath, ownerId, patterns, rejectRe) {
  for (const id of ['agy', 'codex', 'claude', 'dsh', 'grok', 'codebuddy', 'pi']) {
    const refPath = path.join(skillsRoot, `${prefix}${id}`, 'references', relPath);
    assert.equal(fs.existsSync(refPath), id === ownerId);
  }
  const ref = fs.readFileSync(
    path.join(skillsRoot, `${prefix}${ownerId}`, 'references', relPath),
    'utf8'
  );
  for (const re of patterns) assert.match(ref, re);
  if (rejectRe) assert.doesNotMatch(ref, rejectRe);
}

function assertRenderedCodexSkills(codexPkgRoot) {
  const skillsRoot = path.join(codexPkgRoot, 'skills');
  for (const id of ['agy', 'codex', 'claude', 'dsh', 'grok', 'codebuddy', 'pi']) {
    assertVerbatimSkillContract(fs.readFileSync(path.join(skillsRoot, id, 'SKILL.md'), 'utf8'), id);
  }
  const agySkill = fs.readFileSync(path.join(skillsRoot, 'agy', 'SKILL.md'), 'utf8');
  assert.match(agySkill, /<skill-dir>\/\.\.\/\.\.\/bin\/cospan\.mjs/);
  assert.match(agySkill, /Batch vs\. separate `cospan_wait`/);
  assert.match(
    fs.readFileSync(path.join(skillsRoot, 'grok', 'SKILL.md'), 'utf8'),
    /references\/live-search\.md/
  );
  assertReferenceExclusive(skillsRoot, '', 'draw.md', 'codex', [
    /\$imagegen/,
    /cospan_send/,
    /cospan_continue/,
    /Explicit opt-in only/,
  ]);
  const liveSearchRe = [
    /SKILL\.md/,
    /web_search/,
    /x_keyword_search/,
    /--readonly/,
    /readonly: true/,
    /grok login/,
  ];
  const liveSearchForbid = /grok-4\.|image_gen|image_to_video|cospan_send|send --to grok/;
  assertReferenceExclusive(
    skillsRoot,
    '',
    'live-search.md',
    'grok',
    liveSearchRe,
    liveSearchForbid
  );
}

function assertAgyReferences(agyPluginDir, platform = process.platform) {
  const skillsRoot = path.join(agyPluginDir, 'skills');
  const agyCodexSkill = fs.readFileSync(path.join(skillsRoot, 'cospan-codex', 'SKILL.md'), 'utf8');
  assert.match(agyCodexSkill, /references\/draw\.md/);
  assert.match(agyCodexSkill, /only when explicitly requested via Codex/i);
  assert.match(
    fs.readFileSync(path.join(skillsRoot, 'cospan-grok', 'SKILL.md'), 'utf8'),
    /references\/live-search\.md/
  );
  const agyJobsSkill = fs.readFileSync(path.join(skillsRoot, 'cospan-jobs', 'SKILL.md'), 'utf8');
  assert.match(agyJobsSkill, /send --to <target> --wait/);
  assertReferenceExclusive(skillsRoot, 'cospan-', 'draw.md', 'codex', [
    /\$imagegen/,
    /--effort low/,
    /Explicit opt-in only/,
  ]);
  const liveSearchRe = [/SKILL\.md/, /web_search/, /x_keyword_search/, /--readonly/, /grok login/];
  const liveSearchForbid = /grok-4\.|image_gen|image_to_video|cospan_send|send --to grok/;
  assertReferenceExclusive(
    skillsRoot,
    'cospan-',
    'live-search.md',
    'grok',
    liveSearchRe,
    liveSearchForbid
  );
  const agyDraw = fs.readFileSync(path.join(skillsRoot, 'cospan-codex/references/draw.md'), 'utf8');
  if (platform === 'win32') {
    assert.match(agyCodexSkill, /send --to codex --wait/);
    assert.match(agyCodexSkill, /continue --id <job-id> --wait/);
    assert.match(agyCodexSkill, /Never split `send` and `wait`/);
    assert.match(agyDraw, /send --to codex --wait --effort low/);
  } else {
    assert.match(agyCodexSkill, /Batch vs\. separate `wait`/);
    assert.match(agyCodexSkill, /Single-command option \(`--wait`\)/);
    assert.doesNotMatch(agyCodexSkill, /send --to codex --wait/);
    assert.doesNotMatch(agyDraw, /send --to codex --wait/);
  }
}
const MCP_CWD_SCHEMA_RE = /^(?:\.\/|\$\{PLUGIN_ROOT\}(?:\/|$)|\$\{PLUGIN_DATA\}(?:\/|$))/;

async function assertMarketplaceMcpLaunch(marketPluginRoot, marketServer, cfgDir) {
  const launchCwd = path.resolve(marketPluginRoot, marketServer.cwd);
  if (process.platform !== 'win32') {
    const launcherPath = path.join(marketPluginRoot, 'mcp', 'run-mcp.sh');
    assert.ok(fs.existsSync(launcherPath), 'marketplace run-mcp.sh must exist');
    assert.notEqual(fs.statSync(launcherPath).mode & 0o111, 0, 'run-mcp.sh must be executable');
  }

  const child = spawn(marketServer.command, marketServer.args || [], {
    cwd: launchCwd,
    env: {
      ...process.env,
      COSPAN_HOME: cfgDir,
      COSPAN_CONFIG_DIR: cfgDir,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  const childClosed = new Promise((resolve) => child.once('close', resolve));
  try {
    const init = await new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error('marketplace MCP initialize timeout')), 5000);
      child.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.stdout.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        const lines = buf.split('\n');
        buf = lines.pop() || '';
        for (const line of lines) {
          if (!line.trim()) continue;
          clearTimeout(timer);
          resolve(JSON.parse(line));
          return;
        }
      });
      child.stdin.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2024-11-05',
            capabilities: {},
            clientInfo: { name: 'codex-mcp-client', version: '1.0.0' },
          },
        }) + '\n'
      );
    });
    assert.equal(init.result.serverInfo.name, 'cospan');
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
    }
    await Promise.race([childClosed, new Promise((r) => setTimeout(r, 3000))]);
  }
}

test('host installer mounts all detected targets and adheres to host schemas', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cospan-install-'));
  try {
    const mkTarget = (id, binary, version) => ({
      id,
      installed: true,
      binary,
      version,
      phase: 1,
      driverReady: true,
    });
    const discovered = {
      agy: mkTarget('agy', FAKE_AGY, '1.5.5-fake'),
      codex: mkTarget('codex', FAKE_CODEX, '0.167.2-fake'),
      claude: mkTarget('claude', FAKE_CLAUDE, '2.1.322-fake'),
      dsh: mkTarget('dsh', FAKE_DSH, '0.2.2-rc.1-fake'),
      grok: mkTarget('grok', FAKE_GROK, '1.0.93-fake'),
      codebuddy: mkTarget('codebuddy', FAKE_FILES.codebuddy, '2.185.0-fake'),
      pi: mkTarget('pi', FAKE_FILES.pi, '1.7.0-fake'),
    };

    const agyPluginsRoot = path.join(tmp, 'agy-plugins');
    const agyRes = installForAgyHost({ discovered, pluginsRoot: agyPluginsRoot });
    const targets = ['agy', 'codex', 'claude', 'dsh', 'grok', 'codebuddy', 'pi'];
    assert.deepEqual(agyRes.skills, [...targets.map((t) => `cospan-${t}`), 'cospan-jobs']);
    for (const id of targets) {
      const p = path.join(agyRes.pluginDir, 'skills', `cospan-${id}`, 'SKILL.md');
      assertVerbatimSkillContract(fs.readFileSync(p, 'utf8'), id);
    }
    assertAgyReferences(agyRes.pluginDir);
    const otherPlatform = process.platform === 'win32' ? 'darwin' : 'win32';
    const otherRes = installForAgyHost({
      discovered,
      platform: otherPlatform,
      pluginsRoot: path.join(tmp, `agy-plugins-${otherPlatform}`),
    });
    assertAgyReferences(otherRes.pluginDir, otherPlatform);

    const agyManifest = JSON.parse(
      fs.readFileSync(path.join(agyRes.pluginDir, 'plugin.json'), 'utf8')
    );
    const allowedAgyKeys = new Set([
      'name',
      'description',
      'logo',
      'suggestedPrompts',
      'displayName',
      'version',
      'author',
      'homepage',
      'repository',
      'disabled',
    ]);
    for (const key of Object.keys(agyManifest)) {
      assert.ok(allowedAgyKeys.has(key), `unexpected top-level key in agy plugin.json: ${key}`);
    }

    const codexPkgRoot = path.join(tmp, 'codex-pkg');
    fs.mkdirSync(path.join(codexPkgRoot, 'src', 'mcp'), { recursive: true });
    fs.copyFileSync(MCP_SERVER, path.join(codexPkgRoot, 'src', 'mcp', 'cospan-mcp.mjs'));
    const marketRoot = path.join(tmp, 'codex-market');

    const codexRes = installForCodexHost({
      discovered,
      registerWithCodexCli: false,
      packageRoot: codexPkgRoot,
      marketplaceRoot: marketRoot,
    });
    assert.deepEqual(codexRes.skills, [...targets.map((t) => `$cospan:${t}`), 'cospan:jobs']);
    assertRenderedCodexSkills(codexPkgRoot);

    const mcpJson = JSON.parse(fs.readFileSync(path.join(codexPkgRoot, '.mcp.json'), 'utf8'));
    assert.equal(mcpJson.$schema, 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json');
    assert.equal(mcpJson.mcpServers.cospan.command, 'node');
    assert.equal(mcpJson.mcpServers.cospan.cwd, './');
    assert.match(mcpJson.mcpServers.cospan.cwd, MCP_CWD_SCHEMA_RE);
    assert.deepEqual(mcpJson.mcpServers.cospan.args, ['src/mcp/cospan-mcp.mjs']);

    const marketPluginRoot = path.join(marketRoot, 'plugins', 'cospan');
    const marketMcpJson = JSON.parse(
      fs.readFileSync(path.join(marketPluginRoot, '.mcp.json'), 'utf8')
    );
    const marketServer = marketMcpJson.mcpServers.cospan;
    assert.equal(marketServer.cwd, './');
    assert.match(marketServer.cwd, MCP_CWD_SCHEMA_RE);
    if (process.platform === 'win32') {
      assert.equal(marketServer.command, 'node');
      assert.deepEqual(marketServer.args, ['mcp/cospan-mcp.mjs']);
    } else {
      assert.equal(marketServer.command, './mcp/run-mcp.sh');
      assert.equal(marketServer.args, undefined);
    }
    assert.ok(fs.existsSync(path.join(marketPluginRoot, 'mcp', 'cospan-mcp.mjs')));
    assert.ok(fs.existsSync(path.join(marketPluginRoot, 'mcp', 'tools.mjs')));
    await assertMarketplaceMcpLaunch(marketPluginRoot, marketServer, path.join(tmp, 'mcp-cfg'));
    assert.equal(durationToMs('5m'), 300000);
    assert.equal(JOB_EXIT_CODES.done, 0);
    assert.equal(typeof parseCliArgs, 'function');
    assert.equal(typeof repoRoot, 'function');
    assert.equal(typeof workspaceStateDir, 'function');
    assert.equal(typeof main, 'function');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('dsh Cordis bundle registers cospan-* skills and native cospan_* tools', async () => {
  let registeredSkillProvider = null;
  const registeredDshTools = [];
  applyDshPlugin({
    inject(deps, fn) {
      if (deps[0] === 'skills') {
        fn({
          effect: (cb) => cb(),
          skills: { registerProvider: (factory) => (registeredSkillProvider = factory()) },
        });
      } else if (deps[0] === 'tools') {
        fn({
          get: () => null,
          tools: { register: (t) => registeredDshTools.push(t) },
        });
      }
    },
  });
  assert.ok(registeredSkillProvider);
  const dshSkills = await registeredSkillProvider.list();
  assert.ok(dshSkills.some((s) => s.name === 'cospan-agy' && s.invocation.userInvocable === true));
  const grokCandidate = dshSkills.find(
    (s) => s.name === 'cospan-grok' && s.invocation.userInvocable === true
  );
  assert.ok(grokCandidate);
  assert.ok(
    fs.existsSync(path.join(grokCandidate.resourceBase.path, 'references', 'live-search.md'))
  );
  const grokHydrated = await registeredSkillProvider.get(grokCandidate);
  assert.ok(grokHydrated.content.includes('/references/live-search.md'));
  assert.ok(
    dshSkills.some((s) => s.name === 'cospan-jobs' && s.invocation.userInvocable === false)
  );
  assert.ok(registeredDshTools.some((t) => t.name === 'cospan_send'));
  assert.ok(registeredDshTools.some((t) => t.name === 'cospan_wait'));
});

function assertMcpModelDescriptionContract(description) {
  assert.match(description, /verbatim/i);
  assert.match(description, /never guess version numbers/i);
  for (const shortcuts of Object.values(TARGET_MODEL_SHORTCUTS)) {
    for (const shortcut of shortcuts) {
      const escaped = shortcut.replaceAll('.', '\\.');
      assert.match(
        description,
        new RegExp(`(^|[^a-z0-9._-])${escaped}([^a-z0-9._-]|$)`, 'i'),
        `MCP model description must include active shortcut "${shortcut}"`
      );
    }
  }
}

test('stdio MCP server handles initialize, tools/list, cospan_send, and cospan_wait', async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'cospan-mcp-repo-'));
  spawnSync('git', ['init', '-q'], { cwd: repo });

  const child = spawn(process.execPath, [MCP_SERVER], {
    env: {
      ...process.env,
      AGY_BIN: FAKE_AGY,
      CODEX_BIN: FAKE_CODEX,
      COSPAN_HOME: `${repo}-cfg`,
      COSPAN_CONFIG_DIR: `${repo}-cfg`,
      COSPAN_CALLER_HOST: '',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const childClosed = new Promise((resolve) => child.once('close', resolve));
  const pending = new Map();
  let buf = '';
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    const lines = buf.split('\n');
    buf = lines.pop() || '';
    for (const line of lines) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });

  let nextId = 1;
  const rpc = (method, params) =>
    new Promise((resolve) => {
      const id = nextId++;
      pending.set(id, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  try {
    const init = await rpc('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'codex-mcp-client', version: '1.0.0' },
    });
    assert.equal(init.result.serverInfo.name, 'cospan');

    const list = await rpc('tools/list', {});
    const sendTool = list.result.tools.find((t) => t.name === 'cospan_send');
    assert.ok(sendTool);
    assertMcpModelDescriptionContract(sendTool.inputSchema.properties.model.description);
    const waitTool = list.result.tools.find((t) => t.name === 'cospan_wait');
    assert.ok(waitTool);
    assert.equal(waitTool.inputSchema.properties.ids.type, 'array');
    assert.deepEqual(waitTool.inputSchema.required, ['cwd']);

    const sendCall = await rpc('tools/call', {
      name: 'cospan_send',
      arguments: {
        cwd: repo,
        to: 'agy',
        readonly: true,
        prompt: 'Verify MCP delegation path',
      },
    });
    assert.equal(sendCall.result.isError, false, JSON.stringify(sendCall));
    const sendInfo = JSON.parse(sendCall.result.content[0].text);
    assert.match(sendInfo.job_id, /^agy-/);

    const waitCall = await rpc('tools/call', {
      name: 'cospan_wait',
      arguments: {
        cwd: repo,
        id: sendInfo.job_id,
        timeout: '10s',
      },
    });
    assert.equal(waitCall.result.isError, false);
    assert.match(waitCall.result.content[0].text, /exit_code=0 status=done/);
    assert.match(waitCall.result.content[0].text, /Verify MCP delegation path/);

    const sendCall2 = await rpc('tools/call', {
      name: 'cospan_send',
      arguments: { cwd: repo, to: 'codex', readonly: true, prompt: 'Verify MCP batch wait' },
    });
    const sendInfo2 = JSON.parse(sendCall2.result.content[0].text);
    const batchWait = await rpc('tools/call', {
      name: 'cospan_wait',
      arguments: { cwd: repo, ids: [sendInfo.job_id, sendInfo2.job_id], timeout: '10s' },
    });
    assert.equal(batchWait.result.isError, false);
    assert.match(batchWait.result.content[0].text, /exit_code=0 status=done/);
    assert.match(batchWait.result.content[0].text, /Verify MCP delegation path/);
    assert.match(batchWait.result.content[0].text, /Verify MCP batch wait/);

    const emptyBatch = await rpc('tools/call', {
      name: 'cospan_wait',
      arguments: { cwd: repo, ids: [], timeout: '5s' },
    });
    assert.equal(emptyBatch.result.isError, true);

    const prevHome = process.env.COSPAN_HOME;
    process.env.COSPAN_HOME = `${repo}-cfg`;
    try {
      const board = listWorkspaceBoard(repo);
      assert.equal(board.jobs[0].caller_host, 'codex-mcp-client');
    } finally {
      if (prevHome === undefined) delete process.env.COSPAN_HOME;
      else process.env.COSPAN_HOME = prevHome;
    }
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
    }
    await Promise.race([childClosed, new Promise((r) => setTimeout(r, 3000))]);
    fs.rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(`${repo}-cfg`, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('Grok Build plugin manifests expose valid catalog source and cospan stdio MCP', () => {
  const pkgRoot = path.resolve(path.dirname(MCP_SERVER), '..', '..');
  const plugin = JSON.parse(
    fs.readFileSync(path.join(pkgRoot, '.grok-plugin', 'plugin.json'), 'utf8')
  );
  const market = JSON.parse(
    fs.readFileSync(path.join(pkgRoot, '.grok-plugin', 'marketplace.json'), 'utf8')
  );
  assert.equal(plugin.name, 'cospan');
  assert.equal(plugin.mcpServers?.cospan?.command, 'node');
  assert.deepEqual(plugin.mcpServers?.cospan?.args, ['${GROK_PLUGIN_ROOT}/src/mcp/cospan-mcp.mjs']);
  assert.equal(market.name, 'cospan');
  const entry = market.plugins?.[0];
  assert.equal(entry?.name, 'cospan');
  // Grok's MarketplaceRelativePath::parse strips leading `./` and rejects an empty relative path.
  assert.notEqual(typeof entry?.source, 'string');
  assert.deepEqual(entry?.source, {
    source: 'url',
    url: 'https://github.com/keli-wen/cospan.git',
  });
  assert.ok(fs.existsSync(path.join(pkgRoot, 'skills', 'grok', 'SKILL.md')));
  assert.ok(fs.existsSync(path.join(pkgRoot, 'skills', 'grok', 'references', 'live-search.md')));
});

test('installForAgyHost atomically updates sidecar.json without deleting cospan_board', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cospan-sidecar-atomic-'));
  try {
    const discovered = {
      agy: { id: 'agy', installed: true, binary: FAKE_AGY, version: '1.5.5', phase: 1 },
    };
    const first = installForAgyHost({ discovered, pluginsRoot: tmp });
    const sidecarPath = first.sidecar;
    const sidecarDir = path.dirname(sidecarPath);
    const sidecarsRoot = path.dirname(sidecarDir);
    const initialDirIno = fs.statSync(sidecarDir).ino;

    // Seed a legacy orphan sidecar alongside the live cospan_board directory.
    const orphanDir = path.join(sidecarsRoot, 'legacy_board');
    fs.mkdirSync(orphanDir, { recursive: true });
    fs.writeFileSync(path.join(orphanDir, 'sidecar.json'), '{"legacy":true}\n');

    // Reinstall must keep cospan_board directory intact (no recursive delete) and prune orphans.
    const second = installForAgyHost({ discovered, pluginsRoot: tmp });
    assert.equal(second.sidecar, sidecarPath);
    assert.equal(fs.statSync(sidecarDir).ino, initialDirIno);
    assert.equal(fs.existsSync(orphanDir), false);
    assert.deepEqual(fs.readdirSync(sidecarDir), ['sidecar.json']);
    const manifest = JSON.parse(fs.readFileSync(sidecarPath, 'utf8'));
    assert.equal(manifest.display_name, 'Cospan');

    // On POSIX (non-root), verify failed overwrite preserves the existing sidecar.json.
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      const priorText = fs.readFileSync(sidecarPath, 'utf8');
      fs.chmodSync(sidecarDir, 0o555);
      try {
        assert.throws(
          () => installForAgyHost({ discovered, pluginsRoot: tmp }),
          /failed to atomically write/
        );
        assert.equal(fs.readFileSync(sidecarPath, 'utf8'), priorText);
      } finally {
        fs.chmodSync(sidecarDir, 0o755);
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('writeJsonFileAtomic avoids missing-file window and keeps old file on failure', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cospan-json-atomic-'));
  try {
    const filePath = path.join(tmp, 'sidecars', 'cospan_board', 'sidecar.json');
    const original = { display_name: 'Cospan', version: 1 };
    writeJsonFileAtomic(filePath, original);
    const originalText = fs.readFileSync(filePath, 'utf8');

    // Every step of an overwrite must see the existing manifest still present until rename.
    const seenExists = [];
    const trackedOps = {
      mkdirSync: (...a) => fs.mkdirSync(...a),
      writeFileSync: (...a) => {
        seenExists.push(['before-write', fs.existsSync(filePath)]);
        return fs.writeFileSync(...a);
      },
      readFileSync: (...a) => {
        seenExists.push(['before-validate', fs.existsSync(filePath)]);
        return fs.readFileSync(...a);
      },
      renameSync: (...a) => {
        seenExists.push(['before-rename', fs.existsSync(filePath)]);
        return fs.renameSync(...a);
      },
      rmSync: (...a) => fs.rmSync(...a),
    };
    writeJsonFileAtomic(filePath, { display_name: 'Cospan', version: 2 }, trackedOps);
    assert.deepEqual(seenExists, [
      ['before-write', true],
      ['before-validate', true],
      ['before-rename', true],
    ]);
    assert.equal(JSON.parse(fs.readFileSync(filePath, 'utf8')).version, 2);

    // Reset to v1, then verify write, validation, and rename failures all preserve v1 & clean tmp.
    writeJsonFileAtomic(filePath, original);
    const failCases = [
      {
        label: 'write failure',
        ops: {
          ...fs,
          writeFileSync: () => {
            throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
          },
        },
        pattern: /disk full/,
      },
      {
        label: 'invalid JSON after write',
        ops: {
          ...fs,
          readFileSync: () => '{"truncated":',
        },
        pattern: /failed to atomically write/,
      },
      {
        label: 'rename failure',
        ops: {
          ...fs,
          renameSync: () => {
            throw Object.assign(new Error('file locked'), { code: 'EBUSY' });
          },
        },
        pattern: /file locked/,
      },
    ];
    for (const tc of failCases) {
      assert.throws(() => writeJsonFileAtomic(filePath, { version: 99 }, tc.ops), tc.pattern);
      assert.equal(fs.readFileSync(filePath, 'utf8'), originalText, tc.label);
      assert.deepEqual(fs.readdirSync(path.dirname(filePath)), ['sidecar.json'], tc.label);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
