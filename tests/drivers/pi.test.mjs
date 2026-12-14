import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkTargetCliContract } from '../../src/runtime/drivers/contract-check.mjs';
import { piDriver, resolvePiModelAndEffort } from '../../src/runtime/drivers/pi.mjs';
import { createParser } from '../../src/runtime/observation.mjs';
import { rmTree } from '../helpers/windows.mjs';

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
  assert.equal(resolvePiModelAndEffort({ config, effort: ' NONE ' }).effort, 'off');
  assert.equal(resolvePiModelAndEffort({ config, effort: 'ultra' }).effort, 'max');
  const aliases = { defaults: { pi: { effort: 'ultra', askEffort: 'none' } } };
  assert.equal(resolvePiModelAndEffort({ config: aliases }).effort, 'max');
  assert.equal(resolvePiModelAndEffort({ config: aliases, kind: 'ask' }).effort, 'off');
  assert.throws(
    () => resolvePiModelAndEffort({ config, effort: 'unknown' }),
    /--effort "unknown" for pi/
  );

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
  const base = ['--mode', 'json', '--print', '--no-approve', '--no-mcp'];
  const readOnly = ['--tools', 'read,grep,find,ls'];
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
  assert.throws(() => piDriver.buildInvocation({ permissions: 'restricted' }), /no OS sandbox/);
});

test('Pi contract check requires --session even when --session-id is advertised', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cospan-pi-help-'));
  t.after(() => rmTree(tmp));
  const drifted = path.join(tmp, 'drifted-pi.mjs');
  fs.writeFileSync(
    drifted,
    'console.log("--mode --print --session-id --no-session --model --thinking " + ' +
      '"--tools --no-mcp --no-approve");\n'
  );
  const report = checkTargetCliContract('pi', drifted);
  assert.equal(report.ok, false);
  assert.deepEqual(report.missing_flags, ['--help: --session']);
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

const settled = { type: 'agent_settled', aborted: false };
const turn = (message, willRetry = false) => [
  { type: 'turn_start' },
  { type: 'message_end', message },
  { type: 'turn_end', message },
  { type: 'agent_end', messages: [message], willRetry },
];

const compaction = (reason, { willRetry = false, errorMessage } = {}) => [
  { type: 'compaction_start', reason },
  { type: 'compaction_end', reason, aborted: false, willRetry, errorMessage },
];

test('Pi settles the final turn after provider retries and context compaction', () => {
  const failed = { ...message, stopReason: 'error', errorMessage: 'Temporary provider failure' };
  const truncated = { ...message, stopReason: 'length' };
  const overflow = { ...failed, errorMessage: 'Context window exceeded' };
  const recovered = { ...message, content: [{ type: 'text', text: 'Final answer' }] };
  const compactError = 'Context overflow recovery failed: provider overloaded';
  const postTurnError = 'Auto-compaction failed: provider overloaded';
  const retry = [
    { type: 'auto_retry_start', attempt: 1, maxAttempts: 1, delayMs: 5 },
    { type: 'entry_appended', entry: { type: 'custom' } },
  ];

  for (const { events, failure, warning } of [
    {
      events: [
        ...turn(failed, true),
        ...retry,
        { type: 'turn_start' },
        { type: 'message_end', message: recovered },
        { type: 'auto_retry_end', success: true, attempt: 1 },
        { type: 'agent_end', messages: [recovered], willRetry: false },
      ],
    },
    {
      events: [
        ...turn(failed, true),
        ...retry,
        ...turn(failed),
        { type: 'auto_retry_end', success: false, finalError: failed.errorMessage },
      ],
      failure: failed.errorMessage,
    },
    {
      events: [
        ...turn(overflow),
        ...compaction('overflow', { willRetry: true }),
        ...turn(recovered),
      ],
    },
    { events: turn(truncated), failure: 'Pi turn ended with stop reason "length".' },
    {
      events: [...turn(truncated), ...compaction('overflow', { errorMessage: compactError })],
      failure: compactError,
    },
    {
      events: [...turn(recovered), ...compaction('threshold', { errorMessage: postTurnError })],
      warning: 'Post-turn compaction failed: ' + postTurnError,
    },
  ]) {
    const session = piDriver.createStreamSession();
    const records = [{ type: 'session', id: 'session-1' }, ...events];
    for (const event of records) assert.equal(session.acceptEvent(event), false);
    assert.equal(session.finalize(0).reason, 'missing_result');
    assert.equal(session.acceptEvent(settled), true);
    const { reason, payload, streamFailure, native } = session.finalize(0);
    const foreground = () =>
      piDriver.parseForegroundOutput({ stdout: ndjson([...records, settled]), exitCode: 0 });

    if (failure) {
      assert.equal(reason, 'target_error');
      assert.equal(native.stop_reason, failure === failed.errorMessage ? 'error' : 'length');
      assert.equal(payload, null);
      assert.equal(streamFailure, failure);
      assert.throws(foreground, { message: failure });
    } else {
      assert.equal(reason, null);
      assert.equal(native.stop_reason, 'stop');
      assert.deepEqual(payload, { response: 'Final answer', conversation_id: 'session-1', usage });
      assert.deepEqual(foreground(), {
        response: 'Final answer',
        conversationId: 'session-1',
        usage,
        native,
      });
    }
    assert.deepEqual(session.snapshot().warnings, warning ? [warning] : []);
  }
});

test('Pi surfaces explicit failures and leaves unfinished queued turns unsettled', () => {
  const cases = [
    [[...turn({ ...message, stopReason: 'error' }), settled], 0, '', /"error"/],
    [[...turn({ ...message, stopReason: 'aborted' }), settled], 0, '', /"aborted"/],
    [[...turn({ ...message, errorMessage: 'bad model' }), settled], 0, '', /bad model/],
    [[{ type: 'agent_settled', aborted: true }], 0, '', /was aborted/],
    [
      [{ type: 'error', error: { message: 'wire failure' } }, ...turn(message), settled],
      0,
      '',
      /wire failure/,
    ],
    [[], 1, 'Error: Model "invalid" not found.', /Model "invalid" not found/],
  ];
  for (const [events, exitCode, stderr, expected] of cases) {
    const session = piDriver.createStreamSession();
    for (const event of events) session.acceptEvent(event);
    session.writeStderr(stderr);
    const { reason, payload, native, streamFailure } = session.finalize(exitCode);
    assert.equal(reason, 'target_error');
    assert.equal(payload, null);
    assert.match(streamFailure, expected);
    assert.match(native.stream_error, expected);
    const stdout = events.length ? ndjson(events) : '';
    assert.throws(() => piDriver.parseForegroundOutput({ stdout, stderr, exitCode }), expected);
  }

  const queued = [...turn(message), ...turn(message), { type: 'turn_start' }, textDelta('partial')];
  const session = piDriver.createStreamSession();
  for (const event of queued) assert.equal(session.acceptEvent(event), false);
  const timedOut = session.finalize({ exitCode: 0, stopReason: 'hard_timeout' });
  assert.equal(timedOut.reason, 'hard_timeout');
  assert.equal(timedOut.payload, null);
  assert.equal(timedOut.confirmedCompletion, false);
  const missing = session.finalize(0);
  assert.equal(missing.reason, 'missing_result');
  assert.equal(missing.streamFailure, null);
  assert.throws(
    () => piDriver.parseForegroundOutput({ stdout: ndjson(queued), exitCode: 0 }),
    /did not return a completed turn/
  );
});

test('Pi does not complete header-only streams or settled runs without a final reply', () => {
  const header = { type: 'session', id: 'session-1' };
  for (const events of [
    [],
    [header],
    [header, { type: 'entry_appended' }, { type: '__proto__' }, settled],
    [header, ...turn({ ...message, content: [] }), settled],
    [header, ...turn({ ...message, stopReason: 'toolUse' }), settled],
    [header, ...turn(message), { type: 'turn_start' }, settled],
  ]) {
    const session = piDriver.createStreamSession();
    for (const event of events) assert.equal(session.acceptEvent(event), false);
    const { reason, payload } = session.finalize(0);
    assert.equal(reason, 'missing_result');
    assert.equal(payload, null);
    assert.throws(
      () => piDriver.parseForegroundOutput({ stdout: ndjson(events), exitCode: 0 }),
      /did not return a completed turn/
    );
  }
});
