import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { codexDriver } from '../../src/runtime/drivers/codex.mjs';
import { getDriver } from '../../src/runtime/drivers/index.mjs';
import { createSessionCapturer, parseJsonStdout } from '../../src/runtime/drivers/shared.mjs';
import { createStreamOutcome } from '../../src/runtime/drivers/stream-outcome.mjs';
import {
  boundSnapshot,
  bytes,
  createActivityTracker,
  createParser,
} from '../../src/runtime/observation.mjs';
import { atomicJSON } from '../../src/runtime/jobs/state-lock.mjs';
import { rmTree } from '../helpers/windows.mjs';

function outcome() {
  return createStreamOutcome({
    target: 'test',
    displayName: 'Test',
    tracker: createActivityTracker(),
  });
}

test('cancel, stream error, launch failure and protocol failure take precedence in order', () => {
  const stream = outcome();
  stream.confirmCompletion({ reply: 'done' });
  stream.markTerminalFailure('protocol failure');
  const ctx = { stopReason: 'canceled', streamError: Error(), spawnError: Error(), exitCode: 1 };
  for (const reason of ['canceled', 'stream_error', 'launch_error', 'target_error']) {
    const result = stream.finalize(ctx);
    assert.equal(result.ok, false);
    assert.equal(result.reason, reason);
    assert.equal(result.payload, null);
    assert.equal(result.streamFailure, reason === 'target_error' ? 'protocol failure' : null);
    assert.equal(result.native.recovered_stream_errors, undefined);
    if (reason === 'canceled') ctx.stopReason = 'hard_timeout';
    if (reason === 'stream_error') delete ctx.streamError;
    if (reason === 'launch_error') delete ctx.spawnError;
  }
});

test('terminal failure is sticky and can upgrade a generic failure once', () => {
  const stream = outcome();
  stream.recordDiagnostic('first');
  stream.markTerminalFailure(' ');
  stream.recordDiagnostic('later');
  stream.confirmCompletion({ reply: 'late' });
  assert.equal(stream.finalize(0).streamFailure, 'first');
  assert.equal(stream.finalize(0).confirmedCompletion, false);

  const generic = outcome();
  generic.markTerminalFailure();
  generic.markTerminalFailure('quota exhausted');
  generic.markTerminalFailure('other failure');
  assert.equal(generic.finalize(0).streamFailure, 'quota exhausted');

  const late = outcome();
  late.confirmCompletion({ reply: 'done' });
  late.recordDiagnostic('late error');
  late.confirmCompletion({ reply: 'later result' });
  assert.equal(late.finalize(0).streamFailure, 'late error');
  assert.equal(late.finalize(0).payload, null);
});

test('hard timeout requires confirmed nonblank reply and suppresses recovered errors', () => {
  const stream = outcome();
  const ctx = { stopReason: 'hard_timeout', exitCode: null, signal: 'SIGTERM' };
  stream.recordDiagnostic('retry');
  stream.setCandidateReply('partial');
  assert.equal(stream.finalize(ctx).reason, 'hard_timeout');
  stream.confirmCompletion({ reply: '  ' });
  assert.equal(stream.finalize(ctx).reason, 'hard_timeout');
  stream.confirmCompletion({ reply: 'done', conversationId: 'session', usage: { tokens: 3 } });
  stream.setCandidateReply('late text');
  const result = stream.finalize(ctx);
  assert.equal(result.ok, true);
  assert.equal(result.cleanupWarning, true);
  assert.equal(result.reason, null);
  assert.deepEqual(result.payload, {
    response: 'done',
    conversation_id: 'session',
    usage: { tokens: 3 },
  });
  assert.equal(result.native.recovered_stream_errors, undefined);
  assert.deepEqual(stream.finalize(ctx), result);
  assert.equal(stream.finalize(0).cleanupWarning, false);
  stream.resetCompletion();
  assert.equal(stream.finalize(ctx).reason, 'hard_timeout');
  stream.confirmCompletion();
  assert.equal(stream.finalize(0).payload.response, '');
});

test('hard timeout takes precedence over numeric teardown exits', () => {
  for (const exitCode of [143, 1]) {
    const ctx = { exitCode, signal: null, stopReason: 'hard_timeout' };
    const stream = outcome();
    stream.recordDiagnostic('retry');
    stream.setCandidateReply('partial');
    const partial = stream.finalize(ctx);
    assert.equal(partial.ok, false);
    assert.equal(partial.reason, 'hard_timeout');
    assert.equal(partial.payload, null);

    stream.confirmCompletion({ reply: 'done' });
    const complete = stream.finalize(ctx);
    assert.equal(complete.ok, true);
    assert.equal(complete.cleanupWarning, true);
    assert.equal(complete.payload.response, 'done');
    assert.equal(complete.native.exit_code, exitCode);
    assert.equal(Object.hasOwn(complete.native, 'recovered_stream_errors'), false);
  }
});

test('explicit protocol failure wins during timeout teardown', () => {
  const stream = outcome();
  stream.confirmCompletion({ reply: 'done' });
  stream.markTerminalFailure('session save failed');
  const result = stream.finalize({ exitCode: 1, signal: null, stopReason: 'hard_timeout' });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'target_error');
  assert.equal(result.streamFailure, 'session save failed');
  assert.equal(result.payload, null);
});

test('natural exits and signals fail even with confirmed output', () => {
  const stream = outcome();
  stream.noteStderr('failure detail');
  stream.confirmCompletion({ reply: 'done' });
  assert.equal(stream.finalize(1).streamFailure, 'Test exited with code 1: failure detail');
  const signaled = stream.finalize({ signal: 'SIGKILL' });
  assert.equal(signaled.native.exit_code, null);
  assert.equal(signaled.native.signal, 'SIGKILL');
  assert.equal(signaled.streamFailure, 'Test terminated by signal SIGKILL.');
  stream.resetCompletion();
  stream.recordDiagnostic('retry');
  stream.confirmCompletion();
  const exitFail = stream.finalize(1);
  assert.equal(exitFail.reason, 'target_error');
  assert.equal(exitFail.streamFailure, 'retry');
  assert.equal(exitFail.native.recovered_stream_errors, undefined);
  assert.equal(exitFail.payload, null);
  const sigFail = stream.finalize({ exitCode: null, signal: 'SIGKILL' });
  assert.equal(sigFail.reason, 'target_error');
  assert.equal(sigFail.streamFailure, 'Test terminated by signal SIGKILL: retry');
  assert.equal(sigFail.native.recovered_stream_errors, undefined);
  assert.equal(sigFail.payload, null);

  // DSH explicit final error overrides earlier error while blank final preserves prior error.
  const dshSpecific = getDriver('dsh').createStreamSession();
  dshSpecific.acceptEvent({ type: 'error', message: 'Upstream request failed' });
  dshSpecific.acceptEvent({
    type: 'final',
    reason: { kind: 'error', error: 'Provider quota exhausted' },
  });
  assert.equal(dshSpecific.finalize(0).streamFailure, 'Provider quota exhausted');
});

test('clean recovery fits the observation budget and preserves collection', () => {
  const stream = outcome();
  for (let i = 0; i < 12; i++) {
    const message = `${i} ${'中'.repeat(300)}`;
    stream.recordDiagnostic(message);
    stream.recordDiagnostic(message);
  }
  stream.confirmCompletion();
  const { native } = stream.finalize(0);
  const recovered = native.recovered_stream_errors;
  assert.equal(new Set(recovered).size, 5);
  assert.equal(recovered.length, 5);
  assert.ok(recovered.every((entry) => Buffer.byteLength(entry) <= 256));
  const command = 'cospan result test-1';
  const snapshot = boundSnapshot({ native, collection: { command } });
  assert.ok(bytes(snapshot) <= 8192);
  assert.equal(snapshot.collection.command, command);
  assert.equal(stream.finalize(null).native.recovered_stream_errors, undefined);
});

const protocols = [
  [
    'agy',
    {
      event: 'step_update',
      step_update: {
        step_index: 1,
        step_type: 'agent_response',
        text_delta: 'partial',
      },
    },
    { response: 'done' },
  ],
  [
    'claude',
    { type: 'assistant', message: { content: [{ type: 'text', text: 'partial' }] } },
    { type: 'result', result: 'done' },
  ],
  [
    'codex',
    { type: 'item.completed', item: { type: 'agent_message', text: 'partial' } },
    { type: 'turn.completed' },
  ],
  ['dsh', { type: 'text', delta: 'partial' }, { type: 'final', text: 'done' }],
  ['grok', { type: 'text', data: 'partial' }, { stopReason: 'end_turn', text: 'done' }],
];

for (const [target, partial, complete] of protocols) {
  test(`${target} requires completion and rejects abnormal foreground exits`, () => {
    const driver = getDriver(target);
    const session = driver.createStreamSession();
    session.acceptEvent(partial);
    const result = session.finalize(0);
    assert.equal(result.reason, 'missing_result');
    assert.equal(result.ok, false);
    assert.equal(result.payload, null);
    assert.equal(result.streamFailure, null);
    assert.equal(session.finalize({ stopReason: 'hard_timeout' }).reason, 'hard_timeout');

    const stdout = JSON.stringify(complete);
    assert.doesNotThrow(() => driver.parseForegroundOutput({ stdout, exitCode: 0 }));
    for (const [ctx, message] of [
      [{ exitCode: null, signal: 'SIGKILL' }, /signal SIGKILL/],
      [{ exitCode: 1 }, /code 1/],
    ]) {
      assert.throws(() => driver.parseForegroundOutput({ stdout, ...ctx }), message);
    }
  });
}

test('JSON foreground selection and session capture preserve protocol metadata', () => {
  assert.deepEqual(
    parseJsonStdout('log\n{"result":{"response":"ok"}}', {
      unwrapLine: (obj) => obj.result,
    }),
    { response: 'ok' }
  );
  assert.equal(parseJsonStdout('[1,2]', { selectArray: (items) => items.at(-1) }), 2);
  const ids = [];
  const session = createSessionCapturer((id) => ids.push(id));
  for (const id of [null, 'one', 'one', 'x'.repeat(257), '', 'two']) session.capture(id);
  assert.equal(session.id, 'two');
  assert.deepEqual(ids, ['one', 'two']);
});

test('atomicJSON replaces an existing file with newline-terminated JSON', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cospan-atomic-'));
  t.after(() => rmTree(dir));
  const file = path.join(dir, 'state.json');
  atomicJSON(file, { previous: true });
  atomicJSON(file, { next: true });
  assert.equal(fs.readFileSync(file, 'utf8'), '{"next":true}\n');
});

test('default NDJSON record limit accepts a line larger than 8 MiB', () => {
  const length = 8 * 1024 * 1024 + 1;
  const sizes = [];
  const parser = createParser((event) => sizes.push(event.text.length), assert.fail);
  parser.write(Buffer.from(JSON.stringify({ text: 'x'.repeat(length) })));
  parser.end();
  assert.deepEqual(sizes, [length]);
});

// Shared fixture: an early WebSocket 403 as Codex reports it around an HTTPS transport fallback.
const WS403_REPLY = 'Status: DONE\nReply delivered after the WebSocket 403.';
const ws403Reconnect =
  'Reconnecting... 1/5 (stream disconnected before completion: ' +
  'WebSocket protocol error: Handshake status 403 Forbidden)';
const ws403Fallback =
  'WebSocket connection failed (403 Forbidden); falling back to HTTPS transport';
const ws403TurnFailed = 'stream disconnected before completion: Handshake status 403 Forbidden';
// Top-level `error` events and an `error` item (real Codex reports the fallback both ways).
const ws403Events = (trailing) =>
  [
    { type: 'thread.started', thread_id: 'thr-ws-403' },
    { type: 'error', message: ws403Reconnect },
    { type: 'item.completed', item: { id: 'item_1', type: 'error', message: ws403Fallback } },
    { type: 'error', message: ws403Fallback },
    {
      type: 'item.completed',
      item: { id: 'msg1', type: 'agent_message', text: WS403_REPLY },
    },
  ].concat(trailing);
const ws403Completed = [
  { type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 20 } },
];
const ws403Failed = [{ type: 'turn.failed', error: { message: ws403TurnFailed } }];

// Runs one event sequence through the stream session and the foreground parser.
function runWs403(events, exitCode) {
  const session = codexDriver.createStreamSession();
  for (const event of events) session.acceptEvent(event);
  const stream = session.finalize(exitCode);
  let foreground;
  try {
    foreground = codexDriver.parseForegroundOutput({
      exitCode,
      stderr: '',
      stdout: events.map((event) => JSON.stringify(event)).join('\n'),
    });
  } catch (err) {
    foreground = { threw: err };
  }
  return { stream, foreground, foregroundFailed: stream.payload === null };
}

test('codex stream keeps the HTTPS-fallback reply after an early WebSocket 403', () => {
  const { stream, foreground } = runWs403(ws403Events(ws403Completed), 0);

  assert.equal(stream.ok, true);
  assert.equal(stream.reason, null);
  assert.equal(stream.streamFailure, null);
  assert.equal(stream.payload.response, WS403_REPLY);
  assert.equal(stream.payload.conversation_id, 'thr-ws-403');
  assert.deepEqual(stream.payload.usage, { input_tokens: 100, output_tokens: 20 });
  assert.equal(stream.native.stream_error, undefined);
  assert.deepEqual(stream.native.recovered_stream_errors, [ws403Reconnect, ws403Fallback]);
  // Finalize must remain idempotent across repeated calls.
  assert.deepEqual(
    (() => {
      const s = codexDriver.createStreamSession();
      for (const event of ws403Events(ws403Completed)) s.acceptEvent(event);
      s.finalize(0);
      return s.finalize(0);
    })(),
    stream
  );

  assert.equal(foreground.response, WS403_REPLY);
  assert.equal(foreground.conversationId, 'thr-ws-403');
  assert.equal(foreground.native.stream_error, undefined);
  assert.deepEqual(foreground.native.recovered_stream_errors, [ws403Reconnect, ws403Fallback]);
});

test('codex stream still fails when a WebSocket 403 is never recovered', () => {
  // Non-zero exit after the WS 403, even though the turn completed: the last diagnostic wins.
  const badExit = runWs403(ws403Events(ws403Completed), 1);
  assert.equal(badExit.foregroundFailed, true);
  assert.equal(badExit.stream.ok, false);
  assert.equal(badExit.stream.reason, 'target_error');
  assert.equal(badExit.stream.payload, null);
  assert.equal(badExit.stream.streamFailure, ws403Fallback);
  assert.equal(badExit.stream.native.stream_error, ws403Fallback);
  assert.equal(badExit.stream.native.recovered_stream_errors, undefined);
  assert.equal(badExit.foreground.threw.message, ws403Fallback);
  assert.equal(badExit.foreground.threw.native.stream_error, ws403Fallback);
  assert.equal(badExit.foreground.threw.native.recovered_stream_errors, undefined);

  // turn.failed after the WS 403 (exit 0 and exit 1): the terminal reason wins.
  for (const exitCode of [0, 1]) {
    const turnFailed = runWs403(ws403Events(ws403Failed), exitCode);
    assert.equal(turnFailed.stream.ok, false);
    assert.equal(turnFailed.stream.reason, 'target_error');
    assert.equal(turnFailed.stream.payload, null);
    assert.equal(turnFailed.stream.streamFailure, ws403TurnFailed);
    assert.equal(turnFailed.stream.native.stream_error, ws403TurnFailed);
    assert.equal(turnFailed.stream.native.recovered_stream_errors, undefined);
    assert.equal(turnFailed.foreground.threw.message, ws403TurnFailed);
    assert.equal(turnFailed.foreground.threw.native.recovered_stream_errors, undefined);
  }

  // WS 403 with no turn.completed at exit 0, with or without a partial agent message.
  for (const events of [ws403Events([]).slice(0, 4), ws403Events([])]) {
    const unrecovered = runWs403(events, 0);
    assert.equal(unrecovered.stream.ok, false);
    assert.equal(unrecovered.stream.reason, 'target_error');
    assert.equal(unrecovered.stream.payload, null);
    assert.equal(unrecovered.stream.streamFailure, ws403Fallback);
    assert.equal(unrecovered.stream.native.recovered_stream_errors, undefined);
    assert.equal(unrecovered.foreground.threw.message, ws403Fallback);
    assert.equal(unrecovered.foreground.threw.native.recovered_stream_errors, undefined);
  }
});
