import test from 'node:test';
import assert from 'node:assert/strict';
import { codexDriver } from '../../src/runtime/drivers/codex.mjs';

test('codex fileAuth injects the file credential store with option flags', () => {
  const flag = 'cli_auth_credentials_store="file"';
  const base = { prompt: 'ping', model: 'gpt-6.2-sol', effort: 'low', workspace: '/repo' };
  const variants = [{ kind: 'ask' }, { kind: 'send' }, { kind: 'send', conversationId: 'thr-1' }];
  for (const variant of variants) {
    const enabled = codexDriver.buildInvocation({ ...base, ...variant, fileAuth: true });
    const idx = enabled.args.indexOf(flag);
    assert.ok(idx > 0, JSON.stringify(enabled.args));
    assert.equal(enabled.args[idx - 1], '-c');
    assert.equal(enabled.args.at(-1), '-');
    if (variant.conversationId) {
      assert.equal(enabled.args.at(-2), variant.conversationId);
      assert.ok(idx < enabled.args.length - 2, JSON.stringify(enabled.args));
    } else {
      assert.equal(enabled.args[idx + 1], '-');
    }
    assert.equal(enabled.args.filter((arg) => arg === flag).length, 1);

    const omitted = codexDriver.buildInvocation({ ...base, ...variant });
    assert.ok(!omitted.args.includes(flag), JSON.stringify(omitted.args));
    const disabled = codexDriver.buildInvocation({ ...base, ...variant, fileAuth: false });
    assert.ok(!disabled.args.includes(flag), JSON.stringify(disabled.args));
  }
});
