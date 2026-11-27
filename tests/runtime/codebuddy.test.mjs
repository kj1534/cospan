import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { callTool, TOOLS } from '../../src/mcp/tools.mjs';
import { COSPAN_BIN, FAKE_FILES } from '../helpers/paths.mjs';

function withWorkspace(callback) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cospan-codebuddy-'));
  const workspace = path.join(root, 'workspace');
  const home = path.join(root, 'home');
  fs.mkdirSync(workspace);
  fs.mkdirSync(home);
  const env = {
    ...process.env,
    COSPAN_HOME: home,
    COSPAN_CONFIG_DIR: home,
    COSPAN_NO_UPDATE_CHECK: '1',
    ...Object.fromEntries(
      Object.entries(FAKE_FILES).map(([id, file]) => [`${id.toUpperCase()}_BIN`, file])
    ),
  };
  const pending = new Set();
  const run = (args, overrides = {}, input) => {
    const result = spawnSync(process.execPath, [COSPAN_BIN, ...args], {
      cwd: workspace,
      env: { ...env, ...overrides },
      input,
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.ifError(result.error);
    if (['send', 'continue'].includes(args[0]) && result.status === 0) {
      pending.add(JSON.parse(result.stdout).job_id);
    }
    if (args[0] === 'wait' && [0, 3, 4, 5].includes(result.status)) pending.delete(args[1]);
    return { code: result.status, stdout: result.stdout, stderr: result.stderr };
  };
  try {
    return callback({ run, workspace, env });
  } finally {
    for (const id of pending) {
      run(['cancel', id]);
      run(['wait', id, '--timeout', '20s']);
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

test('codebuddy ask, send, observe, result and continuation use isolated offline CLI', () => {
  withWorkspace(({ run, workspace }) => {
    const ask = run(['ask', '--to', 'codebuddy', '--restricted', '--prompt', 'quick question']);
    assert.equal(ask.code, 0, ask.stderr);
    assert.match(ask.stdout, /codebuddy_model=default effort=low perm_mode=dontAsk/);
    assert.match(
      ask.stdout,
      /skip_perms=false disallowed=Edit,Write,MultiEdit,NotebookEdit no_persist=true/
    );

    const prompt = 'literal %OS% & | "quotes"\r\n--prompt text';
    const send = run(
      [
        'send',
        '--to',
        'codebuddy',
        '--readonly',
        '--model',
        'flash',
        '--effort',
        'minimal',
        '--raw',
        '--stdin',
        '--json',
      ],
      {},
      prompt
    );
    assert.equal(send.code, 0, send.stderr);
    const info = JSON.parse(send.stdout);
    assert.equal(info.model, 'deepseek-v4.1-flash');
    assert.equal(info.effort, 'minimal');
    const waited = run(['wait', info.job_id, '--timeout', '20s']);
    assert.equal(waited.code, 0, waited.stderr);
    assert.ok(waited.stdout.includes(prompt));
    assert.match(waited.stdout, /interactive_resume: codebuddy --resume codebuddy-session-777/);
    const observed = run(['observe', info.job_id]);
    assert.ok(Buffer.byteLength(observed.stdout) <= 8192);
    const snapshot = JSON.parse(observed.stdout);
    assert.equal(snapshot.target, 'codebuddy');
    assert.equal(snapshot.status, 'done');
    const result = run(['result', info.job_id]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /prompt_echo=/);

    fs.writeFileSync(
      path.join(workspace, 'cospan.config.json'),
      JSON.stringify({
        defaults: { codebuddy: { model: 'pro', effort: 'max' } },
        mappings: { codebuddy: { flash: 'changed-alias' } },
      })
    );
    const continued = run([
      'continue',
      '--last',
      '--to',
      'codebuddy',
      '--prompt',
      'follow up',
      '--json',
    ]);
    assert.equal(continued.code, 0, continued.stderr);
    const followup = JSON.parse(continued.stdout);
    assert.equal(followup.model, 'deepseek-v4.1-flash');
    assert.equal(followup.effort, 'minimal');
    assert.equal(followup.conversation_id, 'codebuddy-session-777');
    const wait2 = run(['wait', followup.job_id, '--timeout', '20s']);
    assert.equal(wait2.code, 0, wait2.stderr);
    assert.match(wait2.stdout, /resumed=true session=codebuddy-session-777/);
  });
});

test('codebuddy runtime reports result errors on exit zero and early process failures', () => {
  withWorkspace(({ run }) => {
    const ask = run(['ask', '--to', 'codebuddy', '--prompt', 'fail'], { FAKE_CODEBUDDY_FAIL: '1' });
    assert.notEqual(ask.code, 0);
    assert.match(ask.stderr, /400 model not found/);
    for (const env of [
      { FAKE_CODEBUDDY_FAIL: '1' },
      { FAKE_CODEBUDDY_EXIT_NO_RESULT: '7' },
      { FAKE_CODEBUDDY_EXIT_NO_RESULT: '0' },
    ]) {
      const send = run(['send', '--to', 'codebuddy', '--prompt', 'fail', '--json'], env);
      assert.equal(send.code, 0, send.stderr);
      const { job_id: id } = JSON.parse(send.stdout);
      const waited = run(['wait', id, '--timeout', '20s']);
      assert.equal(waited.code, 3, waited.stdout + waited.stderr);
      assert.match(
        waited.stdout,
        /400 model not found|CodeBuddy exited with code 7|without a result/
      );
      if (env.FAKE_CODEBUDDY_EXIT_NO_RESULT !== undefined) {
        assert.match(waited.stdout, /stderr: CodeBuddy stopped before a result/);
      }
      const observed = JSON.parse(run(['observe', id]).stdout);
      assert.equal(observed.status, 'error');
    }
  });
});

test('codebuddy doctor discovers fake binary and checks its contract offline', () => {
  withWorkspace(({ run }) => {
    const doctor = run(['doctor', '--offline', '--check', '--json']);
    assert.equal(doctor.code, 0, doctor.stderr);
    const report = JSON.parse(doctor.stdout);
    assert.equal(report.targets.codebuddy.driverReady, true);
    assert.equal(report.targets.codebuddy.binary, FAKE_FILES.codebuddy);
    assert.equal(report.targets.codebuddy.version, '2.185.0-fake');
    assert.equal(report.contracts.codebuddy.ok, true);
    assert.equal(report.contracts.codebuddy.verified_flags, 10);
  });
});

test('codebuddy MCP schema and ask route support minimal effort and propagate errors', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cospan-codebuddy-mcp-'));
  try {
    for (const name of ['cospan_send', 'cospan_ask', 'cospan_continue']) {
      const tool = TOOLS.find((item) => item.name === name);
      assert.ok(tool.inputSchema.properties.to.enum.includes('codebuddy'));
      assert.ok(tool.inputSchema.properties.effort.enum.includes('minimal'));
    }
    const env = {
      COSPAN_HOME: root,
      COSPAN_CONFIG_DIR: root,
      COSPAN_NO_UPDATE_CHECK: '1',
      CODEBUDDY_BIN: FAKE_FILES.codebuddy,
    };
    const args = { cwd: root, to: 'codebuddy', prompt: 'MCP question', effort: 'minimal' };
    const answer = await callTool(COSPAN_BIN, 'cospan_ask', args, { env });
    assert.equal(answer.isError, false, JSON.stringify(answer));
    assert.match(answer.content[0].text, /codebuddy_model=default effort=minimal/);
    const failure = await callTool(COSPAN_BIN, 'cospan_ask', args, {
      env: { ...env, FAKE_CODEBUDDY_FAIL: '1' },
    });
    assert.equal(failure.isError, true);
    assert.match(failure.content[0].text, /400 model not found/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
