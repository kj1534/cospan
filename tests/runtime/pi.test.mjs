import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pidAlive } from '../../src/runtime/jobs/store.mjs';
import { callTool, TOOLS } from '../../src/mcp/tools.mjs';
import { COSPAN_BIN, FAKE_FILES } from '../helpers/paths.mjs';
import { buildChildEnv, rmTree, runCospan } from '../helpers/windows.mjs';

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
    ['FAKE_PI_FAIL', 'FAKE_PI_DELAY_MS']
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
  fs.writeFileSync(
    path.join(cwd, 'cospan.config.json'),
    JSON.stringify({ defaults: { pi: { askModel: '', askEffort: null } } })
  );
  const ask = run(['ask', '--to', 'pi', '--model', '', '--prompt', 'quick question']);
  assert.equal(ask.code, 0, ask.stderr);
  assert.match(ask.stdout, /pi_model=default thinking=default/);
  assert.match(ask.stdout, READONLY);
  assert.match(ask.stdout, /no_approve=true/);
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
  assert.match(answer, /pi_model=provider\/custom thinking=xhigh tools=default no_mcp=true/);
  assert.match(answer, /no_approve=true/);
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

test('Pi refuses an OS-sandbox request before invoking the target', (t) => {
  const { run, start, wait } = setup(t);
  const opts = ['--to', 'pi', '--restricted', '--prompt', 'review'];
  const ask = run(['ask', ...opts]);
  assert.notEqual(ask.code, 0);
  assert.match(ask.stderr, /Pi has no OS sandbox/);
  const { job_id: id } = start(['send', '--readonly', ...opts]);
  assert.match(wait(id, 3), /Pi has no OS sandbox/);
  const snapshot = JSON.parse(run(['observe', id]).stdout);
  assert.equal(snapshot.status, 'error');
  assert.equal(snapshot.conversation_id, null);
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

test('Pi errors preserve provider failures and shared missing-result diagnostics', (t) => {
  const { run, start, wait } = setup(t);
  const args = ['--to', 'pi', '--prompt', 'fail'];
  for (const [mode, reason, askError, jobError] of [
    ['provider', 'target_error', /Pi model request failed/, /Pi model request failed/],
    [
      'header-only',
      'missing_result',
      /did not return a completed turn/,
      /did not return a parseable JSON result/,
    ],
    ['missing', 'missing_result', /Operation not permitted/, /Operation not permitted/],
  ]) {
    const options = { overrides: { FAKE_PI_FAIL: mode } };
    const ask = run(['ask', ...args], options);
    assert.notEqual(ask.code, 0);
    assert.match(ask.stderr, askError);
    const { job_id: id } = start(['send', ...args], options);
    const report = wait(id, 3);
    assert.match(report, jobError);
    assert.doesNotMatch(report, /^partial output$/m);
    const observed = JSON.parse(run(['observe', id]).stdout);
    assert.equal(observed.status, 'error');
    assert.equal(observed.reason, reason);
    assert.match(run(['result', id]).stdout, jobError);
    if (reason === 'missing_result') {
      assert.match(report, /did not return a parseable JSON result/);
      assert.ok(report.includes(`stdout: see ${observed.details.raw_output}`));
      if (mode === 'missing') {
        assert.match(report, /stderr: Operation not permitted/);
        assert.match(report, /harness command sandbox blocking the target CLI/);
      }
    } else {
      assert.equal(observed.native.exit_code, 0);
      assert.match(observed.native.stream_error, jobError);
      const { last_snapshot } = JSON.parse(report.slice(report.indexOf('\n{\n')));
      assert.equal(last_snapshot.latest_text.text, 'partial output');
      assert.equal(last_snapshot.latest_text.status, 'error');
    }
  }
});

test('doctor discovers Pi and checks its help contract offline', (t) => {
  const { run } = setup(t);
  const doctor = run(['doctor', '--offline', '--check', '--json']);
  assert.equal(doctor.code, 0, doctor.stderr);
  const report = JSON.parse(doctor.stdout);
  assert.equal(report.targets.pi.driverReady, true);
  assert.equal(report.targets.pi.binary, FAKE_FILES.pi);
  assert.equal(report.targets.pi.version, '1.10.0-fake');
  assert.equal(report.contracts.pi.ok, true);
  assert.equal(report.contracts.pi.verified_flags, 9);
});

test('MCP accepts Pi and forwards thinking overrides to ask and send', async (t) => {
  const { cwd, env, pending, wait } = setup(t);
  for (const name of ['cospan_send', 'cospan_ask', 'cospan_continue']) {
    const tool = TOOLS.find((item) => item.name === name);
    assert.ok(tool.inputSchema.properties.to.enum.includes('pi'));
    assert.ok(tool.inputSchema.properties.effort.enum.includes('none'));
    assert.ok(tool.inputSchema.properties.effort.enum.includes('ultra'));
  }
  const args = { cwd, to: 'pi', prompt: 'MCP prompt', model: 'provider/custom', effort: 'none' };
  const ask = await callTool(COSPAN_BIN, 'cospan_ask', args, { env });
  assert.equal(ask.isError, false, JSON.stringify(ask));
  assert.match(ask.content[0].text, /pi_model=provider\/custom thinking=off/);
  assert.match(ask.content[0].text, READONLY);
  const sent = await callTool(
    COSPAN_BIN,
    'cospan_send',
    { ...args, readonly: true, effort: 'ultra' },
    { env }
  );
  assert.equal(sent.isError, false, JSON.stringify(sent));
  const { job_id: id } = JSON.parse(sent.content[0].text);
  pending.add(id);
  const answer = wait(id);
  assert.match(answer, /pi_model=provider\/custom thinking=max/);
  assert.match(answer, READONLY);
  assert.match(answer, /MCP prompt/);
});
