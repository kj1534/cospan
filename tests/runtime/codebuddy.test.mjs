import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { callTool, TOOLS } from '../../src/mcp/tools.mjs';
import { scanFlowPlan } from '../../src/runtime/flow/board-graph.mjs';
import { COSPAN_BIN, FAKE_FILES } from '../helpers/paths.mjs';
import { rmTree } from '../helpers/windows.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

async function waitFor(predicate, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(100);
  }
  return predicate();
}

async function withWorkspace(callback) {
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
  const pending = new Map();
  const run = (args, overrides = {}, input, options = {}) => {
    const cwd = options.cwd || workspace;
    const result = spawnSync(process.execPath, [COSPAN_BIN, ...args], {
      cwd,
      env: { ...env, ...overrides },
      input,
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.ifError(result.error);
    if (['send', 'continue'].includes(args[0]) && result.status === 0) {
      pending.set(JSON.parse(result.stdout).job_id, cwd);
    }
    if (args[0] === 'wait' && [0, 3, 4, 5].includes(result.status)) pending.delete(args[1]);
    return { code: result.status, stdout: result.stdout, stderr: result.stderr };
  };
  try {
    return await callback({ run, workspace, env });
  } finally {
    for (const [id, cwd] of pending) {
      run(['cancel', id], {}, undefined, { cwd });
      run(['wait', id, '--timeout', '20s'], {}, undefined, { cwd });
    }
    rmTree(root);
  }
}

test('codebuddy ask, send, observe, result and continuation use isolated offline CLI', () =>
  withWorkspace(({ run, workspace }) => {
    const ask = run(['ask', '--to', 'codebuddy', '--restricted', '--prompt', 'quick question']);
    assert.equal(ask.code, 0, ask.stderr);
    assert.match(ask.stdout, /codebuddy_model=default effort=low perm_mode=dontAsk/);
    assert.match(
      ask.stdout,
      /skip_perms=false disallowed=Edit,Write,MultiEdit,NotebookEdit no_persist=true/
    );

    const prompt = 'literal %OS% & | "quotes"\r\n--prompt text';
    fs.writeFileSync(
      path.join(workspace, 'cospan.config.json'),
      JSON.stringify({
        mappings: { codebuddy: { flash: 'deepseek-v4.1-flash' } },
      })
    );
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
  }));

test('codebuddy runtime reports result errors on exit zero and early process failures', () =>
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
      if (env.FAKE_CODEBUDDY_EXIT_NO_RESULT === '7') {
        assert.match(waited.stdout, /CodeBuddy stopped before a result/);
      }
      const observed = JSON.parse(run(['observe', id]).stdout);
      assert.equal(observed.status, 'error');
      assert.ok(observed.native?.stream_error, JSON.stringify(observed));
      const collected = run(['result', id]);
      assert.equal(collected.code, 0, collected.stderr);
      assert.match(
        collected.stdout,
        /400 model not found|CodeBuddy exited with code 7|without a result/
      );
      if (env.FAKE_CODEBUDDY_EXIT_NO_RESULT === '7') {
        assert.match(collected.stdout, /CodeBuddy stopped before a result/);
      }
    }
  }));

test('codebuddy doctor discovers fake binary and checks its contract offline', () =>
  withWorkspace(({ run }) => {
    const doctor = run(['doctor', '--offline', '--check', '--json']);
    assert.equal(doctor.code, 0, doctor.stderr);
    const report = JSON.parse(doctor.stdout);
    assert.equal(report.targets.codebuddy.driverReady, true);
    assert.equal(report.targets.codebuddy.binary, FAKE_FILES.codebuddy);
    assert.equal(report.targets.codebuddy.version, '2.185.0-fake');
    assert.equal(report.contracts.codebuddy.ok, true);
    assert.equal(report.contracts.codebuddy.verified_flags, 11);
  }));

test('codebuddy cancel tears down descendants and reports canceled', () =>
  withWorkspace(async ({ run, workspace }) => {
    const pidFile = path.join(workspace, 'descendant.pid');
    const sent = run(['send', '--to', 'codebuddy', '--prompt', 'slow task', '--json'], {
      FAKE_CODEBUDDY_DELAY_MS: '60000',
      FAKE_CODEBUDDY_CHILD_PID_FILE: pidFile,
    });
    assert.equal(sent.code, 0, sent.stderr);
    const { job_id: id } = JSON.parse(sent.stdout);
    assert.ok(
      await waitFor(() => fs.existsSync(pidFile)),
      'fake descendant pid file should appear'
    );
    const childPid = Number(fs.readFileSync(pidFile, 'utf8'));
    assert.ok(processAlive(childPid), 'descendant should be alive before cancel');

    const canceled = run(['cancel', id]);
    assert.equal(canceled.code, 0, canceled.stderr);
    const waited = run(['wait', id, '--timeout', '20s']);
    assert.equal(waited.code, 4, waited.stdout + waited.stderr);
    const observed = JSON.parse(run(['observe', id]).stdout);
    assert.equal(observed.status, 'canceled');
    assert.equal(observed.reason, 'canceled');
    assert.equal(await waitFor(() => !processAlive(childPid), 10000), true);
    assert.equal(processAlive(childPid), false, 'descendant process must be torn down');
  }));

test('codebuddy hard timeout keeps an emitted session resumable', () =>
  withWorkspace(({ run }) => {
    const sent = run(
      ['send', '--to', 'codebuddy', '--timeout', '500ms', '--prompt', 'slow', '--json'],
      { FAKE_CODEBUDDY_HANG: '1' }
    );
    assert.equal(sent.code, 0, sent.stderr);
    const { job_id: id } = JSON.parse(sent.stdout);
    const waited = run(['wait', id, '--timeout', '20s']);
    assert.equal(waited.code, 5, waited.stdout + waited.stderr);
    assert.match(waited.stdout, /Job needs attention/);
    assert.match(waited.stdout, /continue --id/);
    const observed = JSON.parse(run(['observe', id]).stdout);
    assert.equal(observed.status, 'attention');
    assert.equal(observed.conversation_id, 'codebuddy-session-777');
    assert.match(observed.reason, /hard_timeout/);
    assert.match(observed.recovery.continue, /cospan continue --id/);
  }));

test('codebuddy hard timeout after result delivers the response with a cleanup warning', () =>
  withWorkspace(({ run }) => {
    const sent = run(
      [
        'send',
        '--to',
        'codebuddy',
        '--raw',
        '--timeout',
        '500ms',
        '--prompt',
        'done then hang',
        '--json',
      ],
      { FAKE_CODEBUDDY_HANG_AFTER_RESULT: '1' }
    );
    assert.equal(sent.code, 0, sent.stderr);
    const { job_id: id } = JSON.parse(sent.stdout);
    const waited = run(['wait', id, '--timeout', '20s']);
    assert.equal(waited.code, 0, waited.stdout + waited.stderr);
    assert.match(waited.stdout, /prompt_echo=done then hang/);
    assert.match(waited.stderr, /delivering the response with a cleanup warning/);
    const observed = JSON.parse(run(['observe', id]).stdout);
    assert.equal(observed.status, 'done');
    assert.equal(observed.result_available, true);
  }));

test('codebuddy runtime forwards custom aliases, verbatim models and effort overrides', () =>
  withWorkspace(({ run, workspace }) => {
    fs.writeFileSync(
      path.join(workspace, 'cospan.config.json'),
      JSON.stringify({
        mappings: { codebuddy: { glm: 'glm-5.4', kimi: 'kimi-k3.1-pro' } },
      })
    );
    const cases = [
      [['--model', 'glm', '--effort', 'xhigh'], 'glm-5.4', 'xhigh'],
      [['--model', 'kimi'], 'kimi-k3.1-pro', 'high'],
      [['--model', 'deepseek-v4.1-flash'], 'deepseek-v4.1-flash', 'high'],
      [['--model', 'inherit', '--effort', 'inherit'], null, null],
      [['--model', 'constructor', '--effort', 'max'], 'constructor', 'max'],
      [['--model', 'toString', '--effort', 'minimal'], 'toString', 'minimal'],
    ];
    for (const [flags, model, effort] of cases) {
      const sent = run(['send', '--to', 'codebuddy', ...flags, '--json', '--prompt', 'pass']);
      assert.equal(sent.code, 0, sent.stderr);
      const info = JSON.parse(sent.stdout);
      assert.equal(info.model, model);
      assert.equal(info.effort, effort);
      const waited = run(['wait', info.job_id, '--timeout', '20s']);
      assert.equal(waited.code, 0, waited.stdout + waited.stderr);
      assert.ok(waited.stdout.includes(`codebuddy_model=${model ?? 'default'}`), waited.stdout);
      assert.ok(waited.stdout.includes(`effort=${effort ?? 'default'}`), waited.stdout);
    }
  }));

test('codebuddy continue preserves prior model/effort and honors explicit overrides', () =>
  withWorkspace(({ run, workspace }) => {
    fs.writeFileSync(
      path.join(workspace, 'cospan.config.json'),
      JSON.stringify({
        mappings: { codebuddy: { glm: 'glm-5.4' } },
      })
    );
    const first = run([
      'send',
      '--to',
      'codebuddy',
      '--model',
      'glm',
      '--effort',
      'xhigh',
      '--prompt',
      'seed',
      '--json',
    ]);
    assert.equal(first.code, 0, first.stderr);
    assert.equal(run(['wait', JSON.parse(first.stdout).job_id, '--timeout', '20s']).code, 0);

    const preserved = run([
      'continue',
      '--last',
      '--to',
      'codebuddy',
      '--prompt',
      'more',
      '--json',
    ]);
    assert.equal(preserved.code, 0, preserved.stderr);
    const kept = JSON.parse(preserved.stdout);
    assert.equal(kept.model, 'glm-5.4');
    assert.equal(kept.effort, 'xhigh');
    assert.equal(kept.conversation_id, 'codebuddy-session-777');
    assert.equal(run(['wait', kept.job_id, '--timeout', '20s']).code, 0);

    const overridden = run([
      'continue',
      '--last',
      '--to',
      'codebuddy',
      '--model',
      'deepseek-v4.1-flash',
      '--effort',
      'minimal',
      '--prompt',
      'override',
      '--json',
    ]);
    assert.equal(overridden.code, 0, overridden.stderr);
    const changed = JSON.parse(overridden.stdout);
    assert.equal(changed.model, 'deepseek-v4.1-flash');
    assert.equal(changed.effort, 'minimal');
    const waited = run(['wait', changed.job_id, '--timeout', '20s']);
    assert.equal(waited.code, 0, waited.stderr);
    assert.match(waited.stdout, /resumed=true session=codebuddy-session-777/);
  }));

test('codebuddy runtime preserves a space-containing workspace path', () =>
  withWorkspace(({ run, workspace }) => {
    const spaced = path.join(workspace, 'workspace with spaces');
    fs.mkdirSync(spaced);
    const sent = run(['send', '--to', 'codebuddy', '--prompt', 'spaced', '--json'], {}, undefined, {
      cwd: spaced,
    });
    assert.equal(sent.code, 0, sent.stderr);
    const { job_id: id } = JSON.parse(sent.stdout);
    const waited = run(['wait', id, '--timeout', '20s'], {}, undefined, { cwd: spaced });
    assert.equal(waited.code, 0, waited.stdout + waited.stderr);
    assert.ok(waited.stdout.includes(`workspace=${spaced}`), waited.stdout);
    assert.ok(waited.stdout.includes(`cwd=${spaced}`), waited.stdout);
  }));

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
    rmTree(root);
  }
});

test('codebuddy flows scan with the exact model', () => {
  const flowSource = [
    "import { agent } from 'cospan/flow';",
    "const codebuddyAgent = agent('codebuddy/glm-5.4', { effort: 'medium' });",
    "export default async ({ prompt }) => codebuddyAgent.run(prompt, { stage: 'codebuddy' });",
  ].join('\n');
  assert.deepEqual(scanFlowPlan(flowSource), [
    [
      {
        name: 'codebuddy',
        kind: 'run',
        agent: {
          target: 'codebuddy',
          model: 'glm-5.4',
          role: null,
          effort: 'medium',
          readonly: false,
          noTools: false,
        },
      },
    ],
  ]);
});
