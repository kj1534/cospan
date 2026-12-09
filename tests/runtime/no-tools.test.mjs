import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildBatchRunningSummary } from '../../src/runtime/jobs/batch-wait.mjs';
import { boundSnapshot } from '../../src/runtime/observation.mjs';
import { FAKE_FILES, MCP_SERVER } from '../helpers/paths.mjs';
import { buildChildEnv, rmTree, runCospan } from '../helpers/windows.mjs';

const PI_ACCESS = {
  'no-tools': /tools=none no_mcp=true/,
  readonly: /tools=read,grep,find,ls no_mcp=true/,
  writable: /tools=default no_mcp=false/,
};

function rejection(target) {
  return new RegExp(
    '--no-tools.* is not supported for target "' + target + '" \\(supported: claude, pi\\)'
  );
}

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cospan-no-tools-'));
  const cwd = path.join(root, 'workspace');
  const home = path.join(root, 'cospan-home');
  fs.mkdirSync(cwd);
  const git = spawnSync('git', ['init', '-q'], { cwd, windowsHide: true });
  assert.equal(git.status, 0, String(git.stderr));
  const env = buildChildEnv({
    COSPAN_HOME: home,
    COSPAN_CONFIG_DIR: home,
    COSPAN_NO_UPDATE_CHECK: '1',
    ...Object.fromEntries(
      Object.entries(FAKE_FILES).map(([id, file]) => [`${id.toUpperCase()}_BIN`, file])
    ),
  });
  const pending = new Set();
  const run = (args, overrides) => runCospan(args, { cwd, env: { ...env, ...overrides } });
  const ok = (args, overrides) => {
    const result = run(args, overrides);
    assert.equal(result.code, 0, result.stdout + result.stderr);
    return result;
  };
  const track = (id) => {
    assert.ok(id, 'expected a job ID');
    pending.add(id);
    return id;
  };
  const start = (args, overrides) => {
    const record = JSON.parse(ok([...args, '--json'], overrides).stdout);
    track(record.job_id);
    return record;
  };
  const wait = (id) => {
    const { stdout } = ok(['wait', id, '--timeout', '30s']);
    pending.delete(id);
    return stdout;
  };
  t.after(() => {
    for (const id of pending) {
      run(['cancel', id]);
      run(['wait', id, '--timeout', '30s']);
    }
    rmTree(root);
  });
  return { cwd, home, env, run, ok, start, wait, track };
}

function assertAccess(record, mode) {
  assert.equal(record.readonly, mode === 'readonly');
  assert.equal(record.no_tools, mode === 'no-tools');
}

function assertLaunchedAccess(record, mode) {
  assertAccess({ no_tools: false, ...record }, mode);
}

function assertClaudeAccess(output, mode) {
  const noTools = mode === 'no-tools';
  assert.match(output, noTools ? /tools=none mcp=disabled/ : /tools=default mcp=enabled/);
  assert.match(
    output,
    mode === 'readonly' ? /disallowed=Edit,Write,NotebookEdit/ : /disallowed=none/
  );
}

function jobIdFromReport(stdout) {
  const id = /^# Job (\S+)/.exec(stdout)?.[1];
  assert.ok(id, stdout);
  return id;
}

test('CLI no-tools prompt mode and continue/restart access overrides', (t) => {
  const { cwd, ok, run, start, wait } = setup(t);
  fs.writeFileSync(path.join(cwd, 'preexisting.txt'), 'Leave this file alone');

  const args = ['--to', 'claude', '--no-tools', '--prompt', 'Answer from this prompt'];
  const ask = ok(['ask', ...args]);
  assert.match(ask.stderr, /access=no-tools/);
  assertClaudeAccess(ask.stdout, 'no-tools');
  const denied = run(['ask', ...args], { FAKE_CLAUDE_MCP_POLICY_ERROR: '1' });
  assert.equal(denied.code, 1, denied.stdout + denied.stderr);
  assert.match(denied.stderr, /enterprise MCP policy forbids --strict-mcp-config/);
  assert.equal(denied.stdout, '');

  const sent = start(['send', ...args]);
  const initial = wait(sent.job_id);
  assertLaunchedAccess(sent, 'no-tools');
  assertClaudeAccess(initial, 'no-tools');
  assert.match(
    initial,
    /Access mode: NO-TOOLS \(prompt-only, no file\/shell\/MCP tools available\)/
  );
  assert.doesNotMatch(initial, /Inspect and analyze freely|Pre-existing dirty workspace paths/);
  assertAccess(JSON.parse(ok(['observe', sent.job_id]).stdout), 'no-tools');

  const verifyJob = (id, mode) => {
    const job = JSON.parse(ok(['status', id]).stdout);
    assertAccess(job, mode);
    assertAccess(JSON.parse(fs.readFileSync(job.spec_file, 'utf8')), mode);
  };
  verifyJob(sent.job_id, 'no-tools');

  for (const [flag, mode] of [
    [[], 'no-tools'],
    [['--readonly'], 'readonly'],
    [['--writable'], 'writable'],
  ]) {
    const continued = start(['continue', '--id', sent.job_id, '--prompt', 'Follow up', ...flag]);
    assertLaunchedAccess(continued, mode);
    const followUp = wait(continued.job_id);
    assertClaudeAccess(followUp, mode);
    assert.ok(followUp.includes('[cospan follow-up | mode: ' + mode + ' —'), followUp);
    assert.match(followUp, /resumed=true/);
    verifyJob(continued.job_id, mode);

    const restarted = ok(['restart', sent.job_id, '--wait', ...flag]).stdout;
    assertClaudeAccess(restarted, mode);
    assert.match(restarted, /resumed=false/);
    verifyJob(jobIdFromReport(restarted), mode);
    if (mode === 'writable') assert.match(restarted, /Pre-existing dirty workspace paths/);
    if (mode === 'readonly') {
      const back = ok(['restart', jobIdFromReport(restarted), '--no-tools', '--wait']).stdout;
      assertClaudeAccess(back, 'no-tools');
      verifyJob(jobIdFromReport(back), 'no-tools');
    }
  }
});

test('no-tools keeps access metadata and detects changes even for raw jobs', (t) => {
  const { start, run, ok } = setup(t);
  const args = ['send', '--to', 'claude', '--no-tools', '--prompt', 'Check metadata'];
  const { job_id: id } = start(args, { FAKE_CLAUDE_DELAY_MS: '60000' });

  const observed = run(['observe', id]);
  const status = run(['status', id]);
  for (const result of [observed, status]) {
    assert.equal(result.code, 2, result.stdout + result.stderr);
    assertAccess(JSON.parse(result.stdout), 'no-tools');
  }
  const snapshot = JSON.parse(observed.stdout);
  const compact = boundSnapshot({ ...snapshot, native: Array(5000).fill(0) });
  assert.equal(compact.truncated, true);
  assertAccess(compact, 'no-tools');
  assert.ok(Buffer.byteLength(JSON.stringify(compact) + '\n') <= 8192);
  const job = JSON.parse(status.stdout);
  assertAccess(buildBatchRunningSummary([{ job, status: 'running' }]).jobs[0], 'no-tools');

  ok(['cancel', id]);
  const { stdout } = ok([...args, '--raw', '--wait'], {
    FAKE_CLAUDE_TOUCH_FILE: 'unexpected.txt',
  });
  assert.doesNotMatch(stdout, /\[cospan delegation context\]/);
  assert.match(stdout, /\[cospan warning\] Job ran with --no-tools/);
  assert.match(stdout, /unexpected\.txt/);
});

test('Pi CLI inherits no-tools on continue and restart and accepts overrides', (t) => {
  const { ok, start, wait } = setup(t);
  const sent = start(['send', '--to', 'pi', '--no-tools', '--prompt', 'Prompt only']);
  assertLaunchedAccess(sent, 'no-tools');
  assert.match(wait(sent.job_id), PI_ACCESS['no-tools']);

  for (const [flags, mode] of [
    [[], 'no-tools'],
    [['--readonly'], 'readonly'],
    [['--writable'], 'writable'],
  ]) {
    const turn = start(['continue', '--id', sent.job_id, '--prompt', 'Follow up', ...flags]);
    assertLaunchedAccess(turn, mode);
    const output = wait(turn.job_id);
    assert.match(output, PI_ACCESS[mode]);
    assert.match(output, /resumed=true/);
  }

  const restarted = ok(['restart', sent.job_id, '--wait']).stdout;
  assert.match(restarted, PI_ACCESS['no-tools']);
  assert.match(restarted, /resumed=false/);
  assertAccess(JSON.parse(ok(['status', jobIdFromReport(restarted)]).stdout), 'no-tools');
});

test('CLI rejects unsupported targets and conflicting modes before creating jobs', (t) => {
  const { home, ok, run, start, wait } = setup(t);
  const rejects = (args, expected) => {
    const out = run(args);
    assert.equal(out.code, 1, out.stdout + out.stderr);
    assert.match(out.stderr, expected);
    assert.equal(out.stdout, '');
  };
  for (const target of ['agy', 'codex', 'dsh', 'grok']) {
    for (const command of ['ask', 'send']) {
      rejects([command, '--to', target, '--no-tools'], rejection(target));
    }
  }
  for (const args of [
    ['send', '--to', 'claude'],
    ['ask', '--to', 'claude'],
    ['continue', '--id', 'unknown'],
    ['restart', 'unknown'],
  ]) {
    rejects([...args, '--no-tools', '--readonly'], /cannot combine/);
  }
  for (const args of [
    ['continue', '--id', 'unknown'],
    ['restart', 'unknown'],
  ]) {
    for (const flag of ['--readonly', '--no-tools']) {
      rejects([...args, '--writable', flag], /cannot combine.*--writable/);
    }
  }
  assert.equal(fs.existsSync(home), false);

  const { job_id: id } = start(['send', '--to', 'codex', '--prompt', 'Seed']);
  wait(id);
  const { spec_file: specFile } = JSON.parse(ok(['status', id]).stdout);
  const jobsDir = path.dirname(specFile);
  const files = fs.readdirSync(jobsDir);
  for (const args of [
    ['continue', '--id', id],
    ['restart', id, '--timeout', 'invalid'],
  ]) {
    rejects([...args, '--no-tools'], rejection('codex'));
  }
  assert.deepEqual(fs.readdirSync(jobsDir), files);
});

test('stdio MCP exposes no_tools and switches access on continued turns', (t) => {
  const { cwd, env, wait, track } = setup(t);
  const rpc = (method, params, isError = false) => {
    const proc = spawnSync(process.execPath, [MCP_SERVER], {
      cwd,
      env,
      input: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) + '\n',
      encoding: 'utf8',
      timeout: 30000,
      windowsHide: true,
    });
    assert.ifError(proc.error);
    assert.equal(proc.status, 0, proc.stderr);
    const { result } = JSON.parse(proc.stdout);
    assert.equal(result?.isError, method === 'tools/call' ? isError : undefined, proc.stdout);
    return result;
  };
  const { tools } = rpc('tools/list', {});
  for (const name of ['cospan_ask', 'cospan_send', 'cospan_continue']) {
    const props = tools.find((tool) => tool.name === name).inputSchema.properties;
    assert.equal(props.no_tools.type, 'boolean');
    if (name === 'cospan_continue') assert.equal(props.readonly.type, 'boolean');
  }
  const call = (name, args) =>
    rpc('tools/call', { name, arguments: { cwd, prompt: 'MCP task', ...args } }).content[0].text;
  for (const [name, args, message] of [
    ['cospan_ask', { no_tools: 'true' }, /no_tools` must be a boolean/],
    ['cospan_continue', { no_tools: true, readonly: true }, /cannot both be true/],
    ['cospan_flow', { list: true, no_tools: false }, /no_tools` must be configured/],
    ['cospan_flow', { list: true, readonly: false }, /readonly` must be configured/],
  ]) {
    const result = rpc('tools/call', { name, arguments: { cwd, ...args } }, true);
    assert.match(result.content[0].text, message);
  }
  const seed = { to: 'claude', no_tools: true };
  assertClaudeAccess(call('cospan_ask', seed), 'no-tools');
  const sent = JSON.parse(call('cospan_send', seed));
  assertLaunchedAccess(sent, 'no-tools');
  assertClaudeAccess(wait(track(sent.job_id)), 'no-tools');

  for (const [access, mode] of [
    [{}, 'no-tools'],
    [{ readonly: false, no_tools: true }, 'no-tools'],
    [{ readonly: true, no_tools: false }, 'readonly'],
    [{ readonly: false }, 'writable'],
    [{ no_tools: false }, 'writable'],
  ]) {
    const turn = JSON.parse(call('cospan_continue', { id: sent.job_id, ...access }));
    assertLaunchedAccess(turn, mode);
    assertClaudeAccess(wait(track(turn.job_id)), mode);
  }

  const pi = JSON.parse(call('cospan_send', { to: 'pi', no_tools: true }));
  assertLaunchedAccess(pi, 'no-tools');
  assert.match(wait(track(pi.job_id)), PI_ACCESS['no-tools']);
  const piTurn = JSON.parse(call('cospan_continue', { id: pi.job_id, readonly: true }));
  assertLaunchedAccess(piTurn, 'readonly');
  assert.match(wait(track(piTurn.job_id)), PI_ACCESS.readonly);
});
