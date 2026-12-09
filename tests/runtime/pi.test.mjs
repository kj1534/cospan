import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pidAlive } from '../../src/runtime/jobs/store.mjs';
import { callTool, TOOLS } from '../../src/mcp/tools.mjs';
import { scanFlowPlan } from '../../src/runtime/flow/board-graph.mjs';
import { COSPAN_BIN, FAKE_FILES } from '../helpers/paths.mjs';
import { buildChildEnv, rmTree, runCospan } from '../helpers/windows.mjs';
import { makeTempGitRepo, rmFlowDir, runFlowCospan } from '../helpers/flow.mjs';

const READONLY = /tools=read,grep,find,ls no_mcp=true/;
const RESUME = /interactive_resume: pi --session ([0-9a-f-]+)/;

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cospan-pi-'));
  const cwd = path.join(root, 'workspace with spaces');
  const home = path.join(root, 'cospan-home');
  fs.mkdirSync(cwd);
  const env = buildChildEnv(
    {
      COSPAN_HOME: home,
      COSPAN_CONFIG_DIR: home,
      COSPAN_NO_UPDATE_CHECK: '1',
      ...Object.fromEntries(
        Object.entries(FAKE_FILES).map(([id, file]) => [`${id.toUpperCase()}_BIN`, file])
      ),
    },
    ['FAKE_PI_FAIL', 'FAKE_PI_ABORT', 'FAKE_PI_DELAY_MS']
  );
  const pending = new Set();
  const run = (args, { input, overrides } = {}) =>
    runCospan(args, { cwd, env: { ...env, ...overrides }, input });
  const start = (args, options) => {
    const sent = run([...args, '--json'], options);
    assert.equal(sent.code, 0, sent.stderr);
    const info = JSON.parse(sent.stdout);
    pending.add(info.job_id);
    return info;
  };
  const wait = (id, expectedCode = 0) => {
    const out = run(['wait', id, '--timeout', '20s']);
    assert.equal(out.code, expectedCode, out.stdout + out.stderr);
    pending.delete(id);
    return out.stdout;
  };
  t.after(() => {
    for (const id of pending) {
      run(['cancel', id]);
      run(['wait', id, '--timeout', '20s']);
    }
    rmTree(root);
  });
  return { cwd, env, run, start, wait, pending };
}

test('Pi ask and inline wait forward stdin with the read-only tool allowlist', (t) => {
  const { run, cwd } = setup(t);
  const ask = run(['ask', '--to', 'pi', '--prompt', 'quick question']);
  assert.equal(ask.code, 0, ask.stderr);
  assert.match(ask.stdout, /pi_model=default thinking=default/);
  assert.match(ask.stdout, READONLY);
  assert.match(ask.stdout, /no_session=true resumed=false session=none/);
  assert.match(ask.stdout, /prompt_echo=quick question/);

  const prompt = 'literal %OS% & | "quotes"\r\n--prompt text';
  const sent = run(
    ['send', '--to', 'pi', '--readonly', '--raw', '--wait', '--timeout', '20s', '--stdin'],
    { input: prompt }
  );
  assert.equal(sent.code, 0, sent.stdout + sent.stderr);
  assert.match(sent.stdout, READONLY);
  assert.match(sent.stdout, /no_session=false resumed=false/);
  assert.ok(sent.stdout.includes(`cwd=${cwd}`));
  assert.ok(sent.stdout.includes(prompt));
  assert.match(sent.stdout, RESUME);
});

test('Pi jobs persist observation and output, resume with prior config, and restart fresh', (t) => {
  const { cwd, run, start, wait } = setup(t);
  const configPath = path.join(cwd, 'cospan.config.json');
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      defaults: { pi: { model: 'coder', effort: 'xhigh' } },
      mappings: { pi: { coder: 'provider/custom' } },
    })
  );
  const first = start(['send', '--to', 'pi', '--raw', '--prompt', 'seed']);
  assert.equal(first.model, 'provider/custom');
  assert.equal(first.effort, 'xhigh');
  const answer = wait(first.job_id);
  const sessionId = RESUME.exec(answer)?.[1];
  assert.ok(sessionId, answer);
  assert.match(answer, /pi_model=provider\/custom thinking=xhigh tools=default no_mcp=false/);
  const observed = run(['observe', first.job_id]);
  assert.equal(observed.code, 0, observed.stderr);
  assert.ok(Buffer.byteLength(observed.stdout) <= 8192);
  const snapshot = JSON.parse(observed.stdout);
  assert.equal(snapshot.target, 'pi');
  assert.equal(snapshot.status, 'done');
  assert.equal(snapshot.result_available, true);
  const result = run(['result', first.job_id]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /prompt_echo=seed/);

  fs.writeFileSync(
    configPath,
    JSON.stringify({
      defaults: { pi: { model: 'coder', effort: 'off' } },
      mappings: { pi: { coder: 'provider/reconfigured' } },
    })
  );
  const continued = start(['continue', '--last', '--to', 'pi', '--prompt', 'delta']);
  assert.equal(continued.model, 'provider/custom');
  assert.equal(continued.effort, 'xhigh');
  assert.equal(continued.conversation_id, sessionId);
  assert.ok(wait(continued.job_id).includes(`resumed=true session=${sessionId}`));

  const restart = run(['restart', first.job_id, '--wait', '--timeout', '20s']);
  assert.equal(restart.code, 0, restart.stdout + restart.stderr);
  const restartedSession = RESUME.exec(restart.stdout)?.[1];
  assert.ok(restartedSession, restart.stdout);
  assert.notEqual(restartedSession, sessionId);
  assert.match(restart.stdout, /pi_model=provider\/custom thinking=xhigh/);
  assert.match(restart.stdout, /resumed=false/);
  assert.match(restart.stdout, /prompt_echo=seed/);
});

test('Pi CLI defers to native defaults with an empty model and null thinking config', (t) => {
  const { cwd, run } = setup(t);
  fs.writeFileSync(
    path.join(cwd, 'cospan.config.json'),
    JSON.stringify({ defaults: { pi: { askModel: '', askEffort: null } } })
  );
  const answer = run(['ask', '--to', 'pi', '--model', '', '--prompt', 'use native settings']);
  assert.equal(answer.code, 0, answer.stderr);
  assert.match(answer.stdout, /pi_model=default thinking=default/);
});

test('Pi cancel stops a running target and publishes a canceled result', async (t) => {
  const { run, start, wait } = setup(t);
  const { job_id: id } = start(['send', '--to', 'pi', '--prompt', 'slow task'], {
    overrides: { FAKE_PI_DELAY_MS: '60000' },
  });
  const deadline = Date.now() + 15000;
  let running;
  do {
    const status = run(['status', id]);
    assert.equal(status.code, 2, status.stdout + status.stderr);
    running = JSON.parse(status.stdout);
    if (running.conversation_id) break;
    await sleep(100);
  } while (Date.now() < deadline);
  assert.ok(running.conversation_id, 'Pi started and emitted its session ID');
  assert.ok(pidAlive(running.target_pid), 'Pi process is alive before cancel');

  const canceled = run(['cancel', id]);
  assert.equal(canceled.code, 0, canceled.stdout + canceled.stderr);
  assert.match(canceled.stdout, /Canceled job/);
  wait(id, 4);
  const snapshot = JSON.parse(run(['observe', id]).stdout);
  assert.equal(snapshot.status, 'canceled');
  assert.equal(snapshot.reason, 'canceled');
  assert.equal(pidAlive(running.target_pid), false, 'Pi process exited after cancel');
});

test('Pi errors reach ask, wait, observe and result with target diagnostics', (t) => {
  const { run, start, wait } = setup(t);
  for (const [overrides, message] of [
    [{ FAKE_PI_FAIL: '1' }, /Pi model request failed/],
    [{ FAKE_PI_ABORT: '1' }, /aborted/i],
    [{ FAKE_PI_FAIL: 'exit' }, /Model "invalid" not found/],
  ]) {
    const args = ['--to', 'pi', '--model', 'invalid', '--prompt', 'fail'];
    const ask = run(['ask', ...args], { overrides });
    assert.notEqual(ask.code, 0);
    assert.match(ask.stderr, message);
    const { job_id: id } = start(['send', ...args], { overrides });
    assert.match(wait(id, 3), message);
    const observed = JSON.parse(run(['observe', id]).stdout);
    assert.equal(observed.status, 'error');
    assert.match(observed.native.stream_error, message);
    assert.match(run(['result', id]).stdout, message);
  }
  const invalid = run(['ask', '--to', 'pi', '--effort', 'ultra', '--prompt', 'question']);
  assert.notEqual(invalid.code, 0);
  assert.match(invalid.stderr, /--effort "ultra" for pi/);
});

test('doctor discovers Pi and checks its help contract offline', (t) => {
  const { run } = setup(t);
  const doctor = run(['doctor', '--offline', '--check', '--json']);
  assert.equal(doctor.code, 0, doctor.stderr);
  const report = JSON.parse(doctor.stdout);
  assert.equal(report.targets.pi.driverReady, true);
  assert.equal(report.targets.pi.binary, FAKE_FILES.pi);
  assert.equal(report.targets.pi.version, '1.7.0-fake');
  assert.equal(report.contracts.pi.ok, true);
  assert.equal(report.contracts.pi.verified_flags, 10);
});

test('MCP accepts Pi and forwards thinking overrides to ask and send', async (t) => {
  const { cwd, env, pending, wait } = setup(t);
  for (const name of ['cospan_send', 'cospan_ask', 'cospan_continue']) {
    const tool = TOOLS.find((item) => item.name === name);
    assert.ok(tool.inputSchema.properties.to.enum.includes('pi'));
    assert.ok(tool.inputSchema.properties.effort.enum.includes('off'));
    assert.ok(tool.inputSchema.properties.effort.enum.includes('inherit'));
  }
  const args = { cwd, to: 'pi', prompt: 'MCP prompt', model: 'provider/custom', effort: 'off' };
  const ask = await callTool(COSPAN_BIN, 'cospan_ask', args, { env });
  assert.equal(ask.isError, false, JSON.stringify(ask));
  assert.match(ask.content[0].text, /pi_model=provider\/custom thinking=off/);
  assert.match(ask.content[0].text, READONLY);
  const sent = await callTool(COSPAN_BIN, 'cospan_send', { ...args, readonly: true }, { env });
  assert.equal(sent.isError, false, JSON.stringify(sent));
  const { job_id: id } = JSON.parse(sent.content[0].text);
  pending.add(id);
  const answer = wait(id);
  assert.match(answer, /pi_model=provider\/custom thinking=off/);
  assert.match(answer, READONLY);
  assert.match(answer, /MCP prompt/);
});

test('Pi flows scan and run with the exact model and thinking effort', () => {
  const flowSource = [
    "import { agent } from 'cospan/flow';",
    "const piAgent = agent('pi/magpie/auto/deepseek-v4.1-flash', { effort: 'medium' });",
    "export default async ({ prompt }) => piAgent.run(prompt, { stage: 'pi' });",
  ].join('\n');
  const plan = scanFlowPlan(flowSource);
  assert.deepEqual(plan, [
    [
      {
        name: 'pi',
        kind: 'run',
        agent: {
          target: 'pi',
          model: 'magpie/auto/deepseek-v4.1-flash',
          role: null,
          effort: 'medium',
          readonly: false,
          noTools: false,
        },
      },
    ],
  ]);

  const repo = makeTempGitRepo('cospan-pi-flow-');
  try {
    const flowDir = path.join(repo, '.cospan', 'flows');
    fs.mkdirSync(flowDir, { recursive: true });
    fs.writeFileSync(path.join(flowDir, 'pi-flow.mjs'), flowSource);
    const res = runFlowCospan(['flow', 'pi-flow', '--foreground', '--prompt', 'delegate'], {
      cwd: repo,
      env: { PI_BIN: FAKE_FILES.pi },
    });
    assert.equal(res.code, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /pi_model=magpie\/auto\/deepseek-v4\.1-flash thinking=medium/);
  } finally {
    rmFlowDir(repo);
    rmFlowDir(`${repo}-cospan-cfg`);
  }
});
