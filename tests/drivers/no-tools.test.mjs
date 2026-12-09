import test from 'node:test';
import assert from 'node:assert/strict';
import { DRIVERS } from '../../src/runtime/drivers/index.mjs';

test('Pi disables built-in, extension, and MCP tools in both invocation modes', () => {
  for (const kind of ['ask', 'send']) {
    const { args } = DRIVERS.pi.buildInvocation({ kind, noTools: true });
    assert.ok(args.includes('--no-tools'));
    assert.ok(args.includes('--no-mcp'));
    assert.ok(!args.includes('--tools'));
  }
});

for (const [target, readonlyMode, denyFlag] of [
  ['codebuddy', 'dontAsk', '--disallowedTools'],
  ['claude', 'plan', '--disallowed-tools'],
]) {
  test(`${target} disables built-in tools while keeping its permission mode`, () => {
    for (const kind of ['ask', 'send']) {
      for (const permissions of ['restricted', 'unrestricted']) {
        const { args } = DRIVERS[target].buildInvocation({ kind, permissions, noTools: true });
        const tools = args.indexOf('--tools');
        assert.ok(tools >= 0);
        assert.equal(args[tools + 1], '');
        assert.ok(args.includes('--strict-mcp-config'));
        assert.ok(!args.includes(denyFlag));
        if (permissions === 'restricted') {
          assert.equal(args[args.indexOf('--permission-mode') + 1], readonlyMode);
          assert.ok(!args.includes('--dangerously-skip-permissions'));
        } else {
          assert.ok(args.includes('--dangerously-skip-permissions'));
        }
      }
    }
  });
}

for (const target of ['agy', 'codex', 'dsh', 'grok']) {
  test(`${target} rejects no-tools when building an invocation directly`, () => {
    assert.throws(() => DRIVERS[target].buildInvocation({ noTools: true }), {
      message: `\`--no-tools\` is not supported for target "${target}"`,
    });
  });
}
