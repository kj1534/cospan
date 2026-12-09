import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { checkTargetCliContract } from '../../src/runtime/drivers/contract-check.mjs';
import { piDriver, resolvePiModelAndEffort } from '../../src/runtime/drivers/pi.mjs';
import { createParser } from '../../src/runtime/observation.mjs';
import { buildSpawnCommand } from '../../src/runtime/targets/registry.mjs';
import { FAKE_FILES, SRC_DIR } from '../helpers/paths.mjs';
import { buildChildEnv, rmTree, writeNpmCmdShim } from '../helpers/windows.mjs';

test('Pi model and thinking resolution inherits defaults and uses only own aliases', () => {
  for (const kind of ['send', 'ask']) {
    assert.deepEqual(resolvePiModelAndEffort({ config: {}, kind }), { model: null, effort: null });
  }
  const config = {
    defaults: {
      pi: { model: 'coder', effort: 'max', askModel: 'provider/quick', askEffort: 'off' },
    },
    mappings: { pi: { coder: 'provider/code' } },
  };
  assert.deepEqual(resolvePiModelAndEffort({ config }), { model: 'provider/code', effort: 'max' });
  assert.deepEqual(resolvePiModelAndEffort({ config, kind: 'ask' }), {
    model: 'provider/quick',
    effort: 'off',
  });
  assert.deepEqual(resolvePiModelAndEffort({ config, model: '', effort: '' }), {
    model: 'provider/code',
    effort: 'max',
  });
  assert.deepEqual(resolvePiModelAndEffort({ config, model: 'inherit', effort: 'inherit' }), {
    model: null,
    effort: null,
  });
  for (const model of ['provider/custom-id', '__proto__', 'constructor', 'toString']) {
    assert.equal(resolvePiModelAndEffort({ config, model }).model, model);
  }
  for (const effort of ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']) {
    assert.equal(resolvePiModelAndEffort({ config, effort }).effort, effort);
  }
  assert.equal(resolvePiModelAndEffort({ config, effort: ' HIGH ' }).effort, 'high');
  assert.throws(
    () => resolvePiModelAndEffort({ config, effort: 'ultra' }),
    /--effort "ultra" for pi/
  );
});

test('Pi blank and null config values defer to Pi settings', () => {
  for (const value of [null, undefined, '']) {
    const config = {
      defaults: { pi: { model: value, effort: value, askModel: value, askEffort: value } },
      mappings: { pi: { [String(value)]: 'provider/alias' } },
    };
    for (const kind of ['send', 'ask']) {
      assert.deepEqual(resolvePiModelAndEffort({ config, kind }), { model: null, effort: null });
    }
  }
});

test('Pi launch uses stdin, ephemeral asks, tool allowlists and native session resume', () => {
  const prompt = '--literal "quotes" & %OS%\r\nsecond line';
  const workspace = '/path with spaces';
  const base = ['--mode', 'json', '-p'];
  const readOnly = ['--tools', 'read,grep,find,ls', '--no-mcp'];
  const inputs = [
    [{}, base],
    [{ model: '', effort: '' }, base],
    [{ readonly: true }, [...base, ...readOnly]],
    [{ kind: 'ask', conversationId: 'unused' }, [...base, '--no-session', ...readOnly]],
    [{ conversationId: 'session-1' }, [...base, '--session', 'session-1']],
    [
      {
        kind: 'continue',
        conversationId: 'session-1',
        readonly: true,
        model: 'p/m',
        effort: 'off',
      },
      [...base, '--session', 'session-1', ...readOnly, '--model', 'p/m', '--thinking', 'off'],
    ],
  ];
  for (const [opts, args] of inputs) {
    assert.deepEqual(piDriver.buildInvocation({ prompt, workspace, ...opts }), {
      args,
      stdinText: prompt,
      cwd: workspace,
    });
  }
  assert.equal(piDriver.humanResumeCommand('session-1'), 'pi --session session-1');
  assert.equal(piDriver.humanResumeCommand(null), null);
});

const ndjson = (events) =>
  ['startup noise', ...events.map((event) => JSON.stringify(event))].join('\r\n');
const textDelta = (delta) => ({
  type: 'message_update',
  assistantMessageEvent: { type: 'text_delta', delta },
});
const usage = { input: 12, output: 4 };
const message = {
  role: 'assistant',
  content: [
    { type: 'thinking', thinking: 'internal' },
    { type: 'text', text: 'Olá world' },
    { type: 'text', text: 'Second block' },
  ],
  usage,
  stopReason: 'stop',
};

test('Pi NDJSON projects text and tools and shares final output across execution modes', () => {
  const initial = [
    { type: 'session', id: 'session-1' },
    { type: 'agent_start' },
    { type: 'turn_start' },
    textDelta('Olá '),
    textDelta('world'),
  ];
  const tools = [
    ['read', 'unmodified.txt'],
    ['edit', 'updated.txt'],
    ['write', 'created.txt'],
  ];
  const starts = tools.map(([toolName, file]) => ({
    type: 'tool_execution_start',
    toolCallId: toolName,
    toolName,
    args: { path: file },
  }));
  const ends = tools.map(([toolName]) => ({
    type: 'tool_execution_end',
    toolCallId: toolName,
    toolName,
    result: { content: [{ type: 'text', text: 'tool result' }] },
    isError: toolName === 'read',
    durationMs: 59,
  }));
  const terminal = [
    { type: 'message_end', message },
    { type: 'turn_end', message },
    { type: 'agent_end', messages: [message], willRetry: false },
    { type: 'agent_settled', aborted: false },
  ];
  const sessions = [];
  const session = piDriver.createStreamSession({ onConversation: (id) => sessions.push(id) });
  const parser = createParser(session.acceptEvent, session.warn);
  const initialBytes = Buffer.from(ndjson(initial) + '\r\n');
  const split = initialBytes.indexOf(Buffer.from('á')) + 1;
  parser.write(initialBytes.subarray(0, split));
  parser.write(initialBytes.subarray(split));
  assert.deepEqual(sessions, ['session-1']);
  assert.equal(session.snapshot().latest_text.text, 'Olá world');
  assert.equal(session.snapshot().latest_text.incomplete, true);
  parser.write(Buffer.from(ndjson(starts) + '\r\n'));
  assert.deepEqual(session.snapshot().touched_files, ['updated.txt', 'created.txt']);
  assert.equal(session.snapshot().recent_activities[0].status, 'running');
  parser.write(Buffer.from(ndjson([...ends, ...terminal])));
  parser.end();
  const snapshot = session.snapshot();
  assert.equal(snapshot.latest_text.incomplete, false);
  assert.deepEqual(
    snapshot.recent_activities.map((item) => item.status),
    ['error', 'done', 'done']
  );
  assert.equal(snapshot.recent_activities.at(-1).output_preview, 'tool result');
  assert.ok(snapshot.warnings.some((warning) => /Malformed/.test(warning)));
  const stdout = ndjson([...initial, ...starts, ...ends, ...terminal]);
  const { payload, streamFailure, native } = session.finalize(0);
  assert.equal(streamFailure, null);
  assert.deepEqual(payload, {
    response: 'Olá world\nSecond block',
    conversation_id: 'session-1',
    usage,
  });
  assert.deepEqual(piDriver.parseForegroundOutput({ stdout, exitCode: 0 }), {
    response: payload.response,
    conversationId: 'session-1',
    usage,
    native,
  });
});

test('Pi reports the successful final assistant after an auto-retry', () => {
  const failed = {
    role: 'assistant',
    content: [],
    stopReason: 'error',
    errorMessage: 'Temporary provider failure',
  };
  const recovered = {
    role: 'assistant',
    content: [{ type: 'text', text: 'Recovered response' }],
    stopReason: 'stop',
    usage,
  };
  const session = piDriver.createStreamSession();
  const beforeRetry = [
    { type: 'session', id: 'session-retry' },
    { type: 'turn_start' },
    { type: 'message_end', message: failed },
    { type: 'turn_end', message: failed },
    { type: 'agent_end', messages: [failed], willRetry: true },
  ];
  for (const event of beforeRetry) assert.equal(session.acceptEvent(event), false);
  const afterRetry = [
    { type: 'turn_start' },
    textDelta('Recovered response'),
    { type: 'message_end', message: recovered },
    { type: 'turn_end', message: recovered },
    { type: 'agent_end', messages: [failed, recovered], willRetry: false },
    { type: 'agent_settled', aborted: false },
  ];
  for (const event of afterRetry) session.acceptEvent(event);
  const { payload, streamFailure, native } = session.finalize(0);
  assert.equal(streamFailure, null);
  assert.deepEqual(payload, {
    response: 'Recovered response',
    conversation_id: 'session-retry',
    usage,
  });
  assert.deepEqual(native, { target: 'pi', exit_code: 0, stop_reason: 'stop' });
  assert.deepEqual(
    piDriver.parseForegroundOutput({
      stdout: ndjson([...beforeRetry, ...afterRetry]),
      exitCode: 0,
    }),
    { response: 'Recovered response', conversationId: 'session-retry', usage, native }
  );
});

test('Pi context overflow recovers through compaction before settling', () => {
  const overflow = {
    role: 'assistant',
    content: [],
    stopReason: 'error',
    errorMessage: 'Context window exceeded',
  };
  const recovered = {
    role: 'assistant',
    content: [{ type: 'text', text: 'Recovered after compaction' }],
    stopReason: 'stop',
    usage,
  };
  const events = [
    { type: 'session', id: 'session-compact' },
    { type: 'turn_start' },
    { type: 'message_end', message: overflow },
    { type: 'turn_end', message: overflow },
    { type: 'agent_end', messages: [overflow], willRetry: false },
    { type: 'auto_compaction_start' },
    { type: 'auto_compaction_end', aborted: false, willRetry: false },
    { type: 'turn_start' },
    textDelta('Recovered after compaction'),
    { type: 'message_end', message: recovered },
    { type: 'turn_end', message: recovered },
    { type: 'agent_end', messages: [overflow, recovered], willRetry: false },
    { type: 'agent_settled', aborted: false },
  ];
  const session = piDriver.createStreamSession();
  for (const event of events) session.acceptEvent(event);
  const { ok, reason, payload, streamFailure } = session.finalize(0);
  assert.equal(ok, true);
  assert.equal(reason, null);
  assert.equal(streamFailure, null);
  assert.deepEqual(payload, {
    response: 'Recovered after compaction',
    conversation_id: 'session-compact',
    usage,
  });
  assert.deepEqual(piDriver.parseForegroundOutput({ stdout: ndjson(events), exitCode: 0 }), {
    response: 'Recovered after compaction',
    conversationId: 'session-compact',
    usage,
    native: { target: 'pi', exit_code: 0, stop_reason: 'stop' },
  });
});

test('Pi length stop without recovery fails instead of returning truncated text', () => {
  const truncated = {
    role: 'assistant',
    content: [{ type: 'text', text: 'Partial answer' }],
    stopReason: 'length',
  };
  const events = [
    { type: 'session', id: 'session-length-only' },
    { type: 'turn_start' },
    textDelta('Partial answer'),
    { type: 'message_end', message: truncated },
    { type: 'turn_end', message: truncated },
    { type: 'agent_end', messages: [truncated], willRetry: false },
    { type: 'agent_settled', aborted: false },
  ];
  const session = piDriver.createStreamSession();
  for (const event of events) session.acceptEvent(event);
  const { ok, reason, payload, streamFailure } = session.finalize(0);
  assert.equal(ok, false);
  assert.equal(reason, 'target_error');
  assert.equal(payload, null);
  assert.match(streamFailure, /stop reason "length"/);
  assert.throws(
    () => piDriver.parseForegroundOutput({ stdout: ndjson(events), exitCode: 0 }),
    /stop reason "length"/
  );
});

test('Pi keeps a completed answer when only post-turn compaction fails', () => {
  const complete = {
    role: 'assistant',
    content: [{ type: 'text', text: 'Complete answer' }],
    stopReason: 'stop',
    usage,
  };
  const events = [
    { type: 'session', id: 'session-post-compact' },
    { type: 'turn_start' },
    textDelta('Complete answer'),
    { type: 'message_end', message: complete },
    { type: 'turn_end', message: complete },
    { type: 'agent_end', messages: [complete], willRetry: false },
    { type: 'compaction_start' },
    { type: 'compaction_end', errorMessage: 'Post-turn compaction failed: overloaded' },
    { type: 'agent_settled', aborted: false },
  ];
  const session = piDriver.createStreamSession();
  for (const event of events) session.acceptEvent(event);
  const snapshot = session.snapshot();
  assert.ok(
    snapshot.warnings.some((warning) => /Post-turn compaction failed/.test(warning)),
    JSON.stringify(snapshot.warnings)
  );
  const { ok, reason, payload, streamFailure } = session.finalize(0);
  assert.equal(ok, true);
  assert.equal(reason, null);
  assert.equal(streamFailure, null);
  assert.equal(payload.response, 'Complete answer');
  assert.equal(payload.conversation_id, 'session-post-compact');
  assert.deepEqual(piDriver.parseForegroundOutput({ stdout: ndjson(events), exitCode: 0 }), {
    response: 'Complete answer',
    conversationId: 'session-post-compact',
    usage,
    native: { target: 'pi', exit_code: 0, stop_reason: 'stop' },
  });
});

test('Pi failed compaction after a length stop surfaces as a target failure', () => {
  const truncated = {
    role: 'assistant',
    content: [{ type: 'text', text: 'Partial answer' }],
    stopReason: 'length',
  };
  const events = [
    { type: 'session', id: 'session-length' },
    { type: 'turn_start' },
    textDelta('Partial answer'),
    { type: 'message_end', message: truncated },
    { type: 'turn_end', message: truncated },
    { type: 'agent_end', messages: [truncated], willRetry: false },
    { type: 'auto_compaction_start' },
    { type: 'compaction_end', errorMessage: 'Compaction failed: provider overloaded' },
    { type: 'agent_settled', aborted: false },
  ];
  const session = piDriver.createStreamSession();
  for (const event of events) session.acceptEvent(event);
  const { ok, reason, payload, streamFailure } = session.finalize(0);
  assert.equal(ok, false);
  assert.equal(reason, 'target_error');
  assert.equal(payload, null);
  assert.match(streamFailure, /Compaction failed: provider overloaded/);
  assert.throws(
    () => piDriver.parseForegroundOutput({ stdout: ndjson(events), exitCode: 0 }),
    /Compaction failed: provider overloaded/
  );
});

test('Pi queued turns stay unsettled so hard timeouts never deliver partial replies', () => {
  const first = {
    role: 'assistant',
    content: [{ type: 'text', text: 'First turn' }],
    stopReason: 'stop',
    usage,
  };
  const queued = {
    role: 'assistant',
    content: [{ type: 'text', text: 'Queued turn' }],
    stopReason: 'stop',
    usage,
  };
  const events = [
    { type: 'session', id: 'session-queued' },
    { type: 'turn_start' },
    textDelta('First turn'),
    { type: 'message_end', message: first },
    { type: 'turn_end', message: first },
    { type: 'agent_end', messages: [first], willRetry: false },
    { type: 'turn_start' },
    textDelta('Queued turn'),
    { type: 'message_end', message: queued },
    { type: 'turn_end', message: queued },
    { type: 'agent_end', messages: [first, queued], willRetry: false },
  ];
  const session = piDriver.createStreamSession();
  for (const event of events) session.acceptEvent(event);
  const finalized = session.finalize({ exitCode: 0, stopReason: 'hard_timeout' });
  assert.equal(finalized.ok, false);
  assert.equal(finalized.reason, 'hard_timeout');
  assert.equal(finalized.payload, null);
  assert.equal(finalized.confirmedCompletion, false);
  assert.throws(
    () => piDriver.parseForegroundOutput({ stdout: ndjson(events), exitCode: 0 }),
    /without a completion event/
  );
});

test('Pi failures surface from assistant turns, settlement, stream events and stderr', () => {
  const cases = [
    [[{ type: 'message_end', message: { ...message, stopReason: 'error' } }], 0, '', /"error"/],
    [[{ type: 'turn_end', message: { ...message, stopReason: 'aborted' } }], 0, '', /"aborted"/],
    [
      [{ type: 'agent_end', messages: [{ ...message, errorMessage: 'bad model' }] }],
      0,
      '',
      /bad model/,
    ],
    [[{ type: 'agent_settled', aborted: true }], 0, '', /was aborted/],
    [
      [
        { type: 'error', error: { message: 'wire failure' } },
        { type: 'agent_end', messages: [message], willRetry: false },
      ],
      0,
      '',
      /wire failure/,
    ],
    [[], 1, 'Error: Model "invalid" not found.', /Model "invalid" not found/],
  ];
  for (const [events, exitCode, stderr, expected] of cases) {
    const session = piDriver.createStreamSession();
    const records = exitCode ? events : [...events, { type: 'agent_settled', aborted: false }];
    const stdout = records.length ? ndjson(records) : '';
    for (const event of records) session.acceptEvent(event);
    session.writeStderr(stderr);
    const { payload, native, streamFailure } = session.finalize(exitCode);
    assert.equal(payload, null);
    assert.match(streamFailure, expected);
    assert.match(native.stream_error, expected);
    assert.throws(() => piDriver.parseForegroundOutput({ stdout, stderr, exitCode }), expected);
  }
  assert.throws(
    () => piDriver.parseForegroundOutput({ stdout: ndjson([textDelta('partial')]), exitCode: 0 }),
    /without a completion event/
  );
});

test('Pi help exposes the expected 1.7.0 CLI flags', () => {
  assert.deepEqual(checkTargetCliContract('pi', FAKE_FILES.pi), {
    ok: true,
    probes_checked: 1,
    verified_flags: 9,
    missing_flags: [],
    error: null,
  });
});

test('Pi Windows npm shim unwraps to a Node invocation with literal arguments', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cospan-pi-cmd-'));
  t.after(() => rmTree(root));
  const script = path.join(root, 'fake pi.mjs');
  fs.copyFileSync(FAKE_FILES.pi, script);
  const shim = writeNpmCmdShim(root, 'pi', 'fake pi.mjs');
  const args = ['--session', 'literal %OS% &'];
  assert.deepEqual(buildSpawnCommand(shim, args, 'win32'), {
    cmd: process.execPath,
    args: [script, ...args],
    windowsVerbatimArguments: false,
  });
});

test(
  'Pi discovers the newest NVM bin/pi and unwraps the Node shebang',
  {
    skip: process.platform === 'win32',
  },
  (t) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cospan-pi-nvm-'));
    t.after(() => rmTree(home));
    const nvm = path.join(home, '.nvm', 'versions', 'node');
    const script = path.join(home, 'fake-pi.mjs');
    fs.copyFileSync(FAKE_FILES.pi, script);
    fs.chmodSync(script, 0o755);
    for (const version of ['v24.2.1', 'v9.90.1', 'v24.22.1', 'v25.0.0']) {
      fs.mkdirSync(path.join(nvm, version, 'bin'), { recursive: true });
      if (version !== 'v25.0.0') fs.symlinkSync(script, path.join(nvm, version, 'bin', 'pi'));
    }
    const expected = path.join(nvm, 'v24.22.1', 'bin', 'pi');
    const moduleUrl = pathToFileURL(path.join(SRC_DIR, 'runtime', 'targets', 'registry.mjs')).href;
    const source =
      `import { resolveTargetBinary, probeTargetVersion } from ${JSON.stringify(moduleUrl)};\n` +
      'const binary = resolveTargetBinary("pi");\n' +
      'console.log(JSON.stringify({ binary, version: probeTargetVersion(binary) }));';
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
      env: buildChildEnv({ HOME: home, COSPAN_HOME: home, PATH: '' }, ['PI_BIN']),
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { binary: expected, version: '1.7.0-fake' });
    assert.deepEqual(buildSpawnCommand(expected, ['--version'], process.platform, { PATH: '' }), {
      cmd: process.execPath,
      args: [expected, '--version'],
      windowsVerbatimArguments: false,
    });
  }
);
