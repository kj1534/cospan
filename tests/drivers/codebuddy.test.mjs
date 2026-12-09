import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  codebuddyDriver as driver,
  resolveCodebuddyModelAndEffort as resolve,
} from '../../src/runtime/drivers/codebuddy.mjs';
import { BUILTIN_CONFIG, TARGET_MODEL_SHORTCUTS } from '../../src/runtime/targets/config.mjs';
import { checkTargetCliContract } from '../../src/runtime/drivers/contract-check.mjs';
import { createParser } from '../../src/runtime/observation.mjs';
import { buildSpawnCommand } from '../../src/runtime/targets/registry.mjs';
import { FAKE_FILES } from '../helpers/paths.mjs';

test('codebuddy resolves defaults, shortcuts, verbatim models, inherit and valid efforts', () => {
  const config = { defaults: {}, mappings: {} };
  assert.deepEqual(resolve({ config }), { model: null, effort: 'high' });
  assert.deepEqual(resolve({ kind: 'ask', config }), { model: null, effort: 'low' });
  assert.deepEqual(TARGET_MODEL_SHORTCUTS.codebuddy, []);
  assert.deepEqual(BUILTIN_CONFIG.mappings.codebuddy, {});
  for (const model of ['provider/Model-X', 'glm-5.4', 'flash', 'custom Mixed CASE']) {
    assert.equal(resolve({ model, config }).model, model);
  }
  for (const model of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
    assert.equal(resolve({ model, config }).model, model);
  }
  for (const effort of ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']) {
    assert.equal(resolve({ effort, config }).effort, effort);
  }
  assert.deepEqual(resolve({ model: 'inherit', effort: 'inherit', config }), {
    model: null,
    effort: null,
  });
  assert.throws(() => resolve({ effort: 'ultra', config }), /invalid --effort.*codebuddy/);
  const custom = {
    defaults: { codebuddy: { model: 'alias', effort: 'minimal' } },
    mappings: { codebuddy: { alias: 'provider/custom' } },
  };
  assert.deepEqual(resolve({ config: custom }), { model: 'provider/custom', effort: 'minimal' });
  custom.defaults.codebuddy.effort = 'invalid';
  assert.throws(() => resolve({ config: custom }), /invalid --effort/);
});

test('codebuddy invocation keeps prompts on stdin and applies all permission quadrants', () => {
  for (const kind of ['send', 'continue', 'ask']) {
    for (const readonly of [false, true]) {
      for (const permissions of ['restricted', 'unrestricted']) {
        const inv = driver.buildInvocation({
          kind,
          readonly,
          permissions,
          prompt: 'literal %OS% & --not-a-flag\nsecond line',
          workspace: '/workspace with spaces',
          model: 'provider/model',
          effort: 'minimal',
          conversationId: 'sess-1',
        });
        const effectiveReadonly = kind === 'ask' || readonly;
        const permissionFlags =
          permissions === 'restricted'
            ? ['--permission-mode', effectiveReadonly ? 'dontAsk' : 'acceptEdits']
            : ['--dangerously-skip-permissions'];
        assert.deepEqual(inv.args, [
          '-p',
          '--output-format',
          kind === 'ask' ? 'json' : 'stream-json',
          ...(kind === 'ask' ? ['--no-session-persistence'] : []),
          '--add-dir',
          '/workspace with spaces',
          ...(kind !== 'ask' ? ['--resume', 'sess-1'] : []),
          ...permissionFlags,
          ...(effectiveReadonly
            ? ['--disallowedTools', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit']
            : []),
          '--model',
          'provider/model',
          '--effort',
          'minimal',
        ]);
        assert.equal(inv.cwd, '/workspace with spaces');
        assert.equal(inv.stdinText, 'literal %OS% & --not-a-flag\nsecond line');
      }
    }
  }
  const inv = driver.buildInvocation({
    workspace: '/repo',
    prompt: 'hello',
    model: null,
    effort: null,
  });
  assert.ok(!inv.args.includes('--model') && !inv.args.includes('--effort'));
  assert.equal(driver.humanResumeCommand('sess-1'), 'codebuddy --resume sess-1');
  assert.equal(driver.humanResumeCommand(null), null);
});

test('codebuddy foreground parses arrays, objects and CRLF NDJSON with trailing noise', () => {
  const result = {
    type: 'result',
    result: 'answer',
    session_id: 'sess-1',
    usage: { input_tokens: 10 },
  };
  for (const stdout of [
    JSON.stringify(result),
    JSON.stringify([{ type: 'system' }, result]),
    [JSON.stringify(result), JSON.stringify({ type: 'system', subtype: 'usage_update' })].join(
      '\r\n'
    ),
  ]) {
    const parsed = driver.parseForegroundOutput({ stdout, exitCode: 0 });
    assert.equal(parsed.response, 'answer');
    assert.equal(parsed.conversationId, 'sess-1');
    assert.deepEqual(parsed.usage, { input_tokens: 10 });
  }
  const parsed = driver.parseForegroundOutput({
    stdout: JSON.stringify({ ...result, session_id: undefined, sessionId: 'camel-session' }),
    exitCode: 0,
  });
  assert.equal(parsed.conversationId, 'camel-session');
  assert.throws(
    () => driver.parseForegroundOutput({ stdout: 'bad', exitCode: 0 }),
    (error) => /parseable JSON/.test(error.message) && error.native.target === 'codebuddy'
  );
  assert.throws(
    () => driver.parseForegroundOutput({ stdout: JSON.stringify(result), exitCode: 7 }),
    (error) => /code 7/.test(error.message) && error.native.exit_code === 7
  );
  for (const event of [
    { type: 'system', subtype: 'init' },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'partial' }] } },
  ]) {
    assert.throws(
      () => driver.parseForegroundOutput({ stdout: JSON.stringify([event]), exitCode: 0 }),
      /did not return a result event/
    );
  }
  assert.throws(
    () =>
      driver.parseForegroundOutput({
        stdout: JSON.stringify([{ type: 'system', subtype: 'init' }]),
        stderr: '401 Unauthorized',
        exitCode: 0,
      }),
    (error) => /did not return a result event\. stderr: 401 Unauthorized/.test(error.message)
  );
  for (const exitCode of [null, undefined]) {
    assert.equal(
      driver.parseForegroundOutput({ stdout: JSON.stringify(result), exitCode }).response,
      'answer'
    );
  }
});

test('codebuddy foreground accepts a JSON array followed by trailing stdout noise', () => {
  const result = { type: 'result', result: 'answer', session_id: 'sess-1' };
  for (const separator of ['\n', '\r\n']) {
    const stdout =
      `${JSON.stringify([{ type: 'system' }, result])}${separator}` +
      `update available: 9.9.9${separator}`;
    const parsed = driver.parseForegroundOutput({ stdout, exitCode: 0 });
    assert.equal(parsed.response, 'answer');
    assert.equal(parsed.conversationId, 'sess-1');
  }
});

test('codebuddy foreground surfaces error events instead of an earlier or later result', () => {
  const ok = { type: 'result', result: 'stale answer', session_id: 'sess-1' };
  const trailing = { type: 'error', message: '401 Unauthorized' };
  const failedResult = { type: 'result', is_error: true, errors: ['400 model not found'] };
  for (const events of [
    [ok, trailing],
    [trailing, ok],
    [ok, failedResult],
    [failedResult, ok],
  ]) {
    for (const stdout of [
      JSON.stringify(events),
      events.map((event) => JSON.stringify(event)).join('\n'),
    ]) {
      assert.throws(
        () => driver.parseForegroundOutput({ stdout, exitCode: 0 }),
        (error) =>
          /400 model not found|401 Unauthorized/.test(error.message) && error.native.exit_code === 0
      );
    }
  }
  assert.equal(
    driver.parseForegroundOutput({
      stdout: JSON.stringify([ok, { type: 'system', subtype: 'usage_update' }]),
      exitCode: 0,
    }).response,
    'stale answer'
  );
});

test('codebuddy recognizes every error field in foreground and stream even on exit zero', () => {
  for (const fields of [
    { is_error: true },
    { subtype: 'error_during_execution' },
    { errors: ['400 model not found'] },
    { errors_info: [{ details: '400 model not found' }] },
    { error: '400 model not found' },
    { error: { message: '400 model not found' } },
    { type: 'error', message: '400 model not found' },
  ]) {
    const event = { type: 'result', ...fields };
    assert.throws(
      () => driver.parseForegroundOutput({ stdout: JSON.stringify([event]), exitCode: 0 }),
      (error) => error.native.target === 'codebuddy' && !!error.message
    );
    const session = driver.createStreamSession();
    session.acceptEvent(event);
    const fin = session.finalize(0);
    assert.equal(fin.payload, null);
    assert.ok(fin.streamFailure);
    assert.equal(fin.native.exit_code, 0);
    assert.ok(fin.native.stream_error);
  }
  const session = driver.createStreamSession();
  session.acceptEvent({ type: 'result', errors: [], errors_info: [], result: 'OK' });
  assert.equal(session.finalize(0).payload.response, 'OK');
});

test('codebuddy projects text, touched files and both tool result content forms', () => {
  const ids = [];
  const session = driver.createStreamSession({ onConversation: (id) => ids.push(id) });
  for (const subtype of ['init', 'status', 'usage_update']) {
    session.acceptEvent({ type: 'system', subtype, session_id: 'sess-1' });
  }
  session.acceptEvent({ type: 'system', sessionId: 'sess-1' });
  assert.deepEqual(ids, ['sess-1']);
  for (const name of ['Write', 'Edit', 'MultiEdit', 'NotebookEdit']) {
    const input = name === 'NotebookEdit' ? { notebook_path: name } : { file_path: name };
    session.acceptEvent({
      type: 'assistant',
      message: {
        content: [
          { type: 'thinking', thinking: 'private reasoning' },
          { type: 'tool_use', id: name, name, input },
        ],
      },
    });
    session.acceptEvent({
      type: 'user',
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: name,
            content:
              name === 'Write'
                ? 'updated'
                : [
                    { type: 'text', text: 'updated' },
                    { type: 'text', text: 'next' },
                  ],
          },
        ],
      },
    });
  }
  session.acceptEvent({
    type: 'assistant',
    message: { content: [{ type: 'text', text: 'answer' }] },
  });
  const snapshot = session.snapshot();
  assert.deepEqual(snapshot.touched_files, ['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
  assert.equal(snapshot.latest_text.text, 'answer');
  assert.equal(snapshot.recent_activities[0].output_preview, 'updated');
  assert.equal(snapshot.recent_activities[1].output_preview, 'updated\nnext');
  assert.ok(snapshot.recent_activities.every((item) => item.status === 'done'));
  assert.deepEqual(snapshot.warnings, []);
  session.acceptEvent({
    type: 'result',
    sessionId: 'sess-1',
    result: 'final',
    usage: { input_tokens: 2 },
    total_cost_usd: 0,
  });
  const fin = session.finalize(0);
  assert.equal(fin.payload.response, 'final');
  assert.equal(fin.payload.conversation_id, 'sess-1');
  assert.deepEqual(fin.payload.usage, { input_tokens: 2 });
  assert.equal(fin.native.total_cost_usd, 0);
});

test('codebuddy fails nonzero exits without a result even after assistant text', () => {
  for (const withText of [false, true]) {
    const session = driver.createStreamSession();
    if (withText)
      session.acceptEvent({
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'partial answer' }] },
      });
    const fin = session.finalize(7);
    assert.equal(fin.payload, null);
    assert.match(fin.streamFailure, /code 7/);
  }
  assert.equal(driver.createStreamSession().finalize(0).payload, null);
  const partial = driver.createStreamSession();
  partial.acceptEvent({
    type: 'assistant',
    message: { content: [{ type: 'text', text: 'partial answer' }] },
  });
  assert.equal(partial.finalize(0).payload, null);
  assert.match(partial.finalize(0).streamFailure, /without a result event/);
  assert.equal(partial.finalize({ exitCode: 1, stopReason: 'hard_timeout' }).payload, null);
});

test('codebuddy keeps a completed response on termination and reports stderr on failure', () => {
  const signaled = driver.createStreamSession();
  signaled.acceptEvent({ type: 'result', session_id: 'sess-1', result: 'final answer' });
  const fin = signaled.finalize(null);
  assert.equal(fin.streamFailure, null);
  assert.equal(fin.payload.response, 'final answer');
  assert.equal(fin.payload.conversation_id, 'sess-1');
  assert.equal(fin.native.exit_code, null);
  assert.equal(signaled.finalize(1).payload, null);
  const timedOut = signaled.finalize({ exitCode: 1, stopReason: 'hard_timeout' });
  assert.equal(timedOut.payload.response, 'final answer');
  assert.equal(timedOut.native.exit_code, 1);

  const stderrSession = driver.createStreamSession();
  stderrSession.writeStderr(Buffer.from('401 Unauthorized: bad token\n'));
  stderrSession.writeStderr('more context');
  const failed = stderrSession.finalize(1);
  assert.equal(failed.payload, null);
  assert.match(failed.streamFailure, /401 Unauthorized: bad token\nmore context$/);
  for (const exitCode of [null, 0]) {
    const session = driver.createStreamSession();
    session.writeStderr('401 Unauthorized: bad token');
    const missing = session.finalize(exitCode);
    assert.equal(missing.payload, null);
    assert.equal(missing.streamFailure, 'CodeBuddy exited without a result event.');
  }
  assert.equal(
    driver.createStreamSession().finalize(1).streamFailure,
    'CodeBuddy exited with code 1.'
  );

  const bounded = driver.createStreamSession();
  bounded.writeStderr('y'.repeat(5000));
  const boundedFailed = bounded.finalize(1);
  assert.match(boundedFailed.streamFailure, /^CodeBuddy exited with code 1: y{1,512}$/);
  assert.ok(boundedFailed.streamFailure.length <= 64 + 512);
  assert.ok(boundedFailed.native.stream_error.length <= 512);

  const targetError = driver.createStreamSession();
  targetError.writeStderr('noise');
  targetError.acceptEvent({ type: 'result', is_error: true, errors: ['400 model not found'] });
  assert.equal(targetError.finalize(0).streamFailure, '400 model not found');
  assert.equal(
    targetError.finalize({ exitCode: 1, stopReason: 'hard_timeout' }).streamFailure,
    '400 model not found'
  );
});

test('codebuddy stream parser survives byte-split CRLF, UTF-8 and corrupt noise lines', () => {
  const sessionId = 'sess-\u00e9-1';
  const responseText = 'done — 完成 🚀';
  const events = [
    { type: 'system', subtype: 'init', session_id: sessionId },
    {
      type: 'assistant',
      session_id: sessionId,
      message: { content: [{ type: 'text', text: 'thinking — 中间 🚧' }] },
    },
    {
      type: 'result',
      session_id: sessionId,
      result: responseText,
      usage: { input_tokens: 5, output_tokens: 2 },
    },
  ];
  const noise = ['not json at all', '{"type":"system"', '<<<garbage>>>'].join('\r\n');
  const payload = Buffer.from(
    `${JSON.stringify(events[0])}\r\n${noise}\r\n${JSON.stringify(events[1])}\r\n` +
      `${JSON.stringify(events[2])}\r\n`,
    'utf8'
  );
  for (const chunkSize of [1, 2, 7]) {
    const session = driver.createStreamSession();
    const parser = createParser(session.acceptEvent, session.warn);
    for (let offset = 0; offset < payload.length; offset += chunkSize) {
      parser.write(payload.subarray(offset, offset + chunkSize));
    }
    parser.end();
    const snapshot = session.snapshot();
    assert.equal(snapshot.warnings.length, 1);
    assert.match(snapshot.warnings[0], /Malformed record/);
    assert.equal(snapshot.latest_text.text, responseText);
    const fin = session.finalize(0);
    assert.equal(fin.streamFailure, null);
    assert.equal(fin.payload.response, responseText);
    assert.equal(fin.payload.conversation_id, sessionId);
    assert.deepEqual(fin.payload.usage, { input_tokens: 5, output_tokens: 2 });
  }
});

test('codebuddy foreground tolerates leading noise around a JSON array', () => {
  const result = { type: 'result', result: 'answer', session_id: 'sess-1' };
  for (const separator of ['\n', '\r\n']) {
    const stdout = [
      'Warning: update available 9.9.9',
      JSON.stringify([{ type: 'system', subtype: 'init' }, result]),
      'postscript noise',
      '',
    ].join(separator);
    const parsed = driver.parseForegroundOutput({ stdout, exitCode: 0 });
    assert.equal(parsed.response, 'answer');
    assert.equal(parsed.conversationId, 'sess-1');
  }
});

test('codebuddy foreground surfaces error events before or after result on nonzero exit', () => {
  const ok = { type: 'result', result: 'stale', session_id: 'sess-1' };
  const error = { type: 'error', message: '401 Unauthorized' };
  for (const events of [
    [ok, error],
    [error, ok],
  ]) {
    assert.throws(
      () => driver.parseForegroundOutput({ stdout: JSON.stringify(events), exitCode: 7 }),
      (err) => /401 Unauthorized/.test(err.message) && err.native.exit_code === 7
    );
  }
});

test('codebuddy invocation forwards resolved models, custom aliases and every effort', () => {
  const config = {
    defaults: {},
    mappings: {
      codebuddy: {
        flash: 'deepseek-v4.1-flash',
        pro: 'deepseek-v4-pro',
        glm: 'glm-5.4',
        kimi: 'kimi-k3.1-pro',
      },
    },
  };
  const models = [
    ['flash', 'deepseek-v4.1-flash'],
    ['pro', 'deepseek-v4-pro'],
    ['glm', 'glm-5.4'],
    ['kimi', 'kimi-k3.1-pro'],
    ['deepseek-v4.1-flash', 'deepseek-v4.1-flash'],
    ['glm-5.4', 'glm-5.4'],
    ['constructor', 'constructor'],
    ['toString', 'toString'],
    ['inherit', null],
  ];
  for (const [input, expected] of models) {
    const { model } = resolve({ model: input, config });
    assert.equal(model, expected);
    const inv = driver.buildInvocation({
      prompt: 'hello',
      workspace: '/tmp/workspace',
      model,
      effort: 'high',
    });
    if (expected === null) {
      assert.ok(!inv.args.includes('--model'));
    } else {
      assert.equal(inv.args[inv.args.indexOf('--model') + 1], expected);
    }
  }
  for (const effort of ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']) {
    const resolved = resolve({ effort, config }).effort;
    assert.equal(resolved, effort);
    const inv = driver.buildInvocation({
      prompt: 'hello',
      workspace: '/tmp/workspace',
      model: null,
      effort: resolved,
    });
    assert.equal(inv.args[inv.args.indexOf('--effort') + 1], effort);
  }
});

test('codebuddy offline fake mirrors help, JSON arrays and stream errors on exit zero', () => {
  const contract = checkTargetCliContract('codebuddy', FAKE_FILES.codebuddy);
  assert.equal(contract.ok, true, JSON.stringify(contract));
  assert.equal(contract.verified_flags, 11);
  for (const kind of ['ask', 'send']) {
    const inv = driver.buildInvocation({ kind, prompt: 'hello', workspace: process.cwd() });
    const spawnCmd = buildSpawnCommand(FAKE_FILES.codebuddy, inv.args);
    const run = spawnSync(spawnCmd.cmd, spawnCmd.args, {
      input: inv.stdinText,
      encoding: 'utf8',
      windowsHide: true,
      env: { ...process.env, FAKE_CODEBUDDY_FAIL: '1' },
    });
    assert.equal(run.status, 0, run.stderr);
    if (kind === 'ask') {
      assert.ok(Array.isArray(JSON.parse(run.stdout)));
      assert.throws(
        () => driver.parseForegroundOutput({ stdout: run.stdout, exitCode: 0 }),
        /400 model not found/
      );
    } else {
      const session = driver.createStreamSession();
      const parser = createParser(session.acceptEvent, session.warn);
      parser.write(Buffer.from(run.stdout));
      parser.end();
      assert.match(session.finalize(0).streamFailure, /400 model not found/);
      assert.deepEqual(session.snapshot().warnings, []);
    }
  }
});
