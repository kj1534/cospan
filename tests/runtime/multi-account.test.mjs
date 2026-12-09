import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { loadEffectiveConfig, resolveTargetAccount } from '../../src/runtime/targets/config.mjs';
import { callTool } from '../../src/mcp/tools.mjs';
import { COSPAN_BIN, FAKE_FILES } from '../helpers/paths.mjs';
import { isolatedPingEnv, writePingRecorder } from '../helpers/ping.mjs';
import { buildChildEnv, makeTempGitRepo, rmTree } from '../helpers/windows.mjs';

const FILE_AUTH_FLAG = 'cli_auth_credentials_store="file"';
const SECRET = 'sk-test-secret-999';

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
  return file;
}

function listFiles(dir, suffix) {
  const found = [];
  const walk = (current) => {
    if (!fs.existsSync(current)) return;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (full.endsWith(suffix)) found.push(full);
    }
  };
  walk(dir);
  return found;
}

function readAll(dir, suffix) {
  return listFiles(dir, suffix)
    .map((file) => fs.readFileSync(file, 'utf8'))
    .join('\n');
}

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cospan-acct-'));
  const workspace = makeTempGitRepo(root);
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const env = buildChildEnv({
    COSPAN_HOME: home,
    COSPAN_CONFIG_DIR: home,
    COSPAN_CONFIG: '',
    CODEX_HOME: '',
    CODEBUDDY_AUTH_FILE_PATH: '',
    COSPAN_NO_UPDATE_CHECK: '1',
    ...Object.fromEntries(
      Object.entries(FAKE_FILES).map(([id, file]) => [`${id.toUpperCase()}_BIN`, file])
    ),
  });
  const run = (args, overrides = {}) => {
    const res = spawnSync(process.execPath, [COSPAN_BIN, ...args], {
      cwd: workspace,
      env: { ...env, ...overrides },
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.ifError(res.error);
    return { code: res.status ?? -1, stdout: res.stdout || '', stderr: res.stderr || '' };
  };
  return { root, workspace, home, env, run };
}

function call(ctx, name, args) {
  return callTool(COSPAN_BIN, name, { cwd: ctx.workspace, ...args }, { env: ctx.env });
}

function sendJson(ctx, target, extra) {
  return ctx.run(['send', '--to', target, ...extra, '--json']);
}

function continueJson(ctx, id, extra) {
  return ctx.run(['continue', '--id', id, ...extra, '--json']);
}

function waitDone(ctx, id) {
  const res = ctx.run(['wait', id, '--timeout', '20s']);
  assert.equal(res.code, 0, res.stderr + res.stdout);
  return res.stdout;
}

function withCospanHome(home, fn) {
  const prevHome = process.env.COSPAN_HOME;
  const prevDir = process.env.COSPAN_CONFIG_DIR;
  process.env.COSPAN_HOME = home;
  delete process.env.COSPAN_CONFIG_DIR;
  try {
    return fn();
  } finally {
    if (prevHome === undefined) delete process.env.COSPAN_HOME;
    else process.env.COSPAN_HOME = prevHome;
    if (prevDir === undefined) delete process.env.COSPAN_CONFIG_DIR;
    else process.env.COSPAN_CONFIG_DIR = prevDir;
  }
}

test('config layering merges account aliases and defaults with provenance', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cospan-acct-layer-'));
  const home = path.join(root, 'home');
  const workspace = path.join(root, 'repo');
  fs.mkdirSync(workspace, { recursive: true });
  const g1 = path.join(root, 'global-codex');
  const w1 = path.join(root, 'workspace-codex');
  const e1 = path.join(root, 'explicit-codex');
  const cb = path.join(root, 'codebuddy-auth.json');
  const globalPath = writeJson(path.join(home, 'config.json'), {
    accounts: { codex: { g1: { codex_home: g1 } } },
    defaults: { codex: { account: 'g1' } },
  });
  const wsPath = writeJson(path.join(workspace, '.cospan', 'config.json'), {
    accounts: { codex: { w1: { codex_home: w1 } }, codebuddy: { cb1: { auth_file: cb } } },
    defaults: { codex: { account: 'w1' }, codebuddy: { account: 'cb1' } },
  });
  const explicitPath = writeJson(path.join(root, 'explicit.json'), {
    accounts: { codex: { e1: { codex_home: e1 } } },
    defaults: { codex: { account: 'e1' } },
  });
  try {
    const { config, overrides } = withCospanHome(home, () =>
      loadEffectiveConfig({ workspaceRoot: workspace, explicitConfigPath: explicitPath })
    );
    assert.deepEqual(Object.keys(config.accounts.codex).sort(), ['e1', 'g1', 'w1']);
    assert.deepEqual(Object.keys(config.accounts.codebuddy), ['cb1']);
    assert.equal(config.defaults.codex.account, 'e1');
    assert.equal(config.defaults.codebuddy.account, 'cb1');
    assert.equal(overrides['accounts.codex.g1'].scope, 'global');
    assert.equal(overrides['accounts.codex.g1'].source, globalPath);
    assert.equal(overrides['accounts.codex.w1'].scope, 'workspace');
    assert.equal(overrides['accounts.codex.w1'].source, wsPath);
    assert.equal(overrides['accounts.codex.e1'].scope, 'explicit');
    assert.equal(overrides['defaults.codex.account'].scope, 'explicit');

    const codexEnv = resolveTargetAccount({ targetId: 'codex', account: 'g1', config }).env;
    assert.equal(codexEnv.CODEX_HOME, g1);
    const explicitEnv = resolveTargetAccount({ targetId: 'codex', account: 'e1', config }).env;
    assert.equal(explicitEnv.CODEX_HOME, e1);
    assert.equal(resolveTargetAccount({ targetId: 'codex', config }).account, 'e1');
    assert.equal(
      resolveTargetAccount({ targetId: 'codebuddy', config }).env.CODEBUDDY_AUTH_FILE_PATH,
      cb
    );
  } finally {
    rmTree(root);
  }
});

test('resolveTargetAccount rejects relative and malformed account paths', () => {
  const configFor = (targetId, entry) => ({
    defaults: {},
    mappings: {},
    accounts: { [targetId]: { alias: entry } },
  });
  const cases = [
    ['codex', 'relative/home', /must specify an absolute path/],
    ['codex', { codex_home: 'relative/home' }, /"CODEX_HOME" must be an absolute path/],
    ['codex', { env: { CODEX_HOME: 'relative/home' } }, /"CODEX_HOME" must be an absolute path/],
    ['codebuddy', 'relative/auth.json', /must specify an absolute path/],
    ['codebuddy', { auth_file: 'relative/auth.json' }, /"CODEBUDDY_AUTH_FILE_PATH" must be/],
    ['codebuddy', { env: { CODEBUDDY_AUTH_FILE_PATH: 'rel' } }, /must be an absolute path/],
    ['codex', { codex_home: '' }, /"codex_home" must be a non-empty string/],
    ['codex', { codex_home: 42 }, /"codex_home" must be a non-empty string/],
    ['codebuddy', { auth_file: '' }, /"auth_file" must be a non-empty string/],
    ['codebuddy', { auth_file: null }, /"auth_file" must be a non-empty string/],
    ['codex', 42, /must be an object/],
    ['codex', { env: 'nope' }, /"env" must be an object/],
    ['codex', { env: [] }, /"env" must be an object/],
  ];
  for (const [targetId, entry, pattern] of cases) {
    const config = configFor(targetId, entry);
    assert.throws(() => resolveTargetAccount({ targetId, account: 'alias', config }), pattern);
  }

  const protoEnv = JSON.parse(
    '{"__proto__":"polluted","constructor":"polluted","prototype":"polluted","KEEP":"kept"}'
  );
  const resolved = resolveTargetAccount({
    targetId: 'codex',
    account: 'alias',
    config: configFor('codex', { env: protoEnv }),
  });
  assert.deepEqual(resolved, { account: 'alias', env: { KEEP: 'kept' }, fileAuth: true });
  assert.equal(Object.hasOwn(resolved.env, '__proto__'), false);
});

test('resolveTargetAccount scopes env-only targets, unknown aliases, and fallbacks', () => {
  const config = {
    defaults: { codex: { account: 'g1' } },
    mappings: {},
    accounts: { codex: { g1: { codex_home: '/abs/g1' } }, codebuddy: {} },
  };
  for (const targetId of ['agy', 'claude', 'dsh']) {
    const shorthand = { defaults: {}, mappings: {}, accounts: { [targetId]: { alias: 'rel' } } };
    assert.throws(
      () => resolveTargetAccount({ targetId, account: 'alias', config: shorthand }),
      /must be an object with an "env" map/
    );
  }
  const envOnly = {
    ...config,
    accounts: { agy: { alias: { env: { AGY_TOKEN: 'token' } } } },
  };
  assert.deepEqual(resolveTargetAccount({ targetId: 'agy', account: 'alias', config: envOnly }), {
    account: 'alias',
    env: { AGY_TOKEN: 'token' },
    fileAuth: false,
  });
  const emptyEntry = { ...envOnly, accounts: { agy: { alias: {} } } };
  assert.deepEqual(
    resolveTargetAccount({ targetId: 'agy', account: 'alias', config: emptyEntry }),
    { account: 'alias', env: null, fileAuth: false }
  );

  assert.throws(
    () => resolveTargetAccount({ targetId: 'codex', account: 'missing', config }),
    /unknown cospan account "missing" for "codex" \(configured aliases: g1\)/
  );
  assert.throws(
    () => resolveTargetAccount({ targetId: 'codebuddy', account: 'missing', config }),
    /configured aliases: none configured/
  );
  assert.throws(
    () => resolveTargetAccount({ targetId: 'codex', account: 'toString', config }),
    /unknown cospan account "toString"/
  );

  const bare = { defaults: {}, mappings: {}, accounts: { codex: { g1: { codex_home: '/a' } } } };
  const none = { account: null, env: null, fileAuth: false };
  for (const account of ['default', 'inherit', '', null, undefined]) {
    assert.deepEqual(resolveTargetAccount({ targetId: 'codex', account, config: bare }), none);
  }
  const prior = { account: 'g1' };
  for (const account of ['default', 'inherit', '', null]) {
    assert.deepEqual(resolveTargetAccount({ targetId: 'codex', account, config, prior }), none);
  }
  // Omitting `--account` is not a reset: it inherits the prior job/defaults.
  assert.equal(resolveTargetAccount({ targetId: 'codex', config }).account, 'g1');
  assert.equal(resolveTargetAccount({ targetId: 'codex', config: bare, prior }).account, 'g1');
});

test('doctor --ping applies default codex and codebuddy accounts without leaking them', () => {
  const ctx = setup();
  const record = path.join(ctx.root, 'ping-record.json');
  const cases = [
    {
      targetId: 'codex',
      secretPath: path.join(ctx.root, 'doctor-codex'),
      accounts: (p) => ({ codex: { d1: { codex_home: p, env: { SECRET_API_KEY: SECRET } } } }),
      expectSeen: (seen, p) => {
        assert.equal(seen.codexHome, p);
        assert.ok(seen.argv.includes('cli_auth_credentials_store="file"'), seen.argv.join(' '));
      },
    },
    {
      targetId: 'codebuddy',
      secretPath: path.join(ctx.root, 'doctor-codebuddy-auth.json'),
      accounts: (p) => ({
        codebuddy: { d1: { auth_file: p, env: { SECRET_API_KEY: SECRET } } },
      }),
      expectSeen: (seen, p) => assert.equal(seen.codebuddyAuth, p),
    },
  ];
  try {
    for (const { targetId, secretPath, accounts, expectSeen } of cases) {
      writeJson(path.join(ctx.home, 'config.json'), {
        accounts: accounts(secretPath),
        defaults: { [targetId]: { account: 'd1' } },
      });
      const wrapper = writePingRecorder(ctx.root);
      const res = ctx.run(
        ['doctor', '--ping', '--json'],
        isolatedPingEnv(ctx, targetId, wrapper, record)
      );
      assert.equal(res.code, 0, res.stderr + res.stdout);
      assert.equal(JSON.parse(res.stdout).pings[targetId].ok, true, res.stdout);
      const seen = JSON.parse(fs.readFileSync(record, 'utf8'));
      assert.equal(seen.secret, SECRET);
      expectSeen(seen, secretPath);
      for (const text of [res.stdout, res.stderr]) {
        assert.ok(!text.includes(secretPath), `leaked ${targetId} account path`);
        assert.ok(!text.includes(SECRET), 'leaked account secret');
      }
    }
  } finally {
    rmTree(ctx.root);
  }
});

test('unknown accounts fail fast before any state or spec is written', () => {
  const ctx = setup();
  try {
    writeJson(path.join(ctx.home, 'config.json'), { accounts: { codex: {}, codebuddy: {} } });
    const attempts = [
      ['send', '--to', 'codex', '--account', 'missing', '--prompt', 'nope'],
      ['ask', '--to', 'codebuddy', '--account', 'missing', '--prompt', 'nope'],
    ];
    for (const args of attempts) {
      const res = ctx.run(args);
      assert.notEqual(res.code, 0, args.join(' '));
      assert.match(res.stderr, /unknown cospan account "missing"/);
    }
    assert.deepEqual(listFiles(ctx.home, 'state.json'), []);
    assert.deepEqual(listFiles(ctx.home, '.spec.json'), []);
    assert.equal(fs.existsSync(path.join(ctx.workspace, '.cospan')), false);
  } finally {
    rmTree(ctx.root);
  }
});

test('codex ask and send isolate CODEX_HOME and file credential auth', () => {
  const ctx = setup();
  const g1 = path.join(ctx.root, 'codex-g1');
  try {
    writeJson(path.join(ctx.home, 'config.json'), {
      accounts: { codex: { g1: { codex_home: g1 } } },
    });
    const ask = ctx.run(['ask', '--to', 'codex', '--account', 'g1', '--prompt', 'account check']);
    assert.equal(ask.code, 0, ask.stderr);
    assert.ok(ask.stdout.includes(`codex_home=${g1}`), ask.stdout);
    assert.ok(ask.stdout.includes(FILE_AUTH_FLAG), ask.stdout);
    assert.match(ask.stderr, /account=g1/);

    const sent = ctx.run([
      'send',
      '--to',
      'codex',
      '--account',
      'g1',
      '--wait',
      '--prompt',
      'account send',
    ]);
    assert.equal(sent.code, 0, sent.stderr + sent.stdout);
    assert.ok(sent.stdout.includes(`codex_home=${g1}`), sent.stdout);
    assert.ok(sent.stdout.includes(FILE_AUTH_FLAG), sent.stdout);
    assert.match(sent.stderr, /account=g1/);
  } finally {
    rmTree(ctx.root);
  }
});

test('codex continue inherits explicit config + account and honors overrides', () => {
  const ctx = setup();
  const e1 = path.join(ctx.root, 'codex-e1');
  const e2 = path.join(ctx.root, 'codex-e2');
  try {
    writeJson(path.join(ctx.home, 'config.json'), {
      accounts: { codex: {} },
      defaults: { codex: { account: 'e1' } },
    });
    const explicit = writeJson(path.join(ctx.root, 'explicit.json'), {
      accounts: { codex: { e1: { codex_home: e1 }, e2: { codex_home: e2 } } },
    });
    const first = sendJson(ctx, 'codex', [
      '--config',
      explicit,
      '--account',
      'e1',
      '--prompt',
      'seed',
    ]);
    assert.equal(first.code, 0, first.stderr);
    const job1 = JSON.parse(first.stdout);
    assert.equal(job1.account, 'e1');
    waitDone(ctx, job1.job_id);

    const second = continueJson(ctx, job1.job_id, ['--prompt', 'inherit']);
    assert.equal(second.code, 0, second.stderr);
    const job2 = JSON.parse(second.stdout);
    assert.equal(job2.account, 'e1');
    const spec2 = JSON.parse(
      fs.readFileSync(
        listFiles(ctx.home, '.spec.json').find(
          (file) => path.basename(file) === `${job2.job_id}.spec.json`
        ),
        'utf8'
      )
    );
    assert.equal(spec2.account, 'e1');
    assert.equal(spec2.explicit_config_path, path.resolve(explicit));
    const w2 = waitDone(ctx, job2.job_id);
    assert.ok(w2.includes(`codex_home=${e1}`) && w2.includes(FILE_AUTH_FLAG), w2);

    const third = continueJson(ctx, job2.job_id, ['--account', 'e2', '--prompt', 'override']);
    assert.equal(third.code, 0, third.stderr);
    const job3 = JSON.parse(third.stdout);
    assert.equal(job3.account, 'e2');
    assert.ok(waitDone(ctx, job3.job_id).includes(`codex_home=${e2}`));

    // Explicit reset stays sticky across continue/restart even with defaults.codex.account set.
    const fourth = continueJson(ctx, job3.job_id, ['--account', 'default', '--prompt', 'reset']);
    assert.equal(fourth.code, 0, fourth.stderr);
    const job4 = JSON.parse(fourth.stdout);
    assert.equal(job4.account, undefined);
    const w4 = waitDone(ctx, job4.job_id);
    assert.ok(!w4.includes('codex_home=') && !w4.includes(FILE_AUTH_FLAG), w4);

    const fifth = continueJson(ctx, job4.job_id, ['--prompt', 'stay default']);
    assert.equal(fifth.code, 0, fifth.stderr);
    const job5 = JSON.parse(fifth.stdout);
    assert.equal(job5.account, undefined);
    const w5 = waitDone(ctx, job5.job_id);
    assert.ok(!w5.includes('codex_home=') && !w5.includes(FILE_AUTH_FLAG), w5);

    const restartedReset = ctx.run(['restart', job4.job_id, '--wait']);
    assert.equal(restartedReset.code, 0, restartedReset.stderr);
    assert.ok(!restartedReset.stdout.includes('codex_home='), restartedReset.stdout);
  } finally {
    rmTree(ctx.root);
  }
});

test('codex restart inherits explicit config + account, overrides, and falls back', () => {
  const ctx = setup();
  const e1 = path.join(ctx.root, 'codex-r1');
  const e2 = path.join(ctx.root, 'codex-r2');
  try {
    writeJson(path.join(ctx.home, 'config.json'), { accounts: { codex: {} } });
    const explicit = writeJson(path.join(ctx.root, 'explicit.json'), {
      accounts: { codex: { e1: { codex_home: e1 }, e2: { codex_home: e2 } } },
    });
    const first = sendJson(ctx, 'codex', [
      '--config',
      explicit,
      '--account',
      'e1',
      '--prompt',
      's',
    ]);
    assert.equal(first.code, 0, first.stderr);
    const job1 = JSON.parse(first.stdout).job_id;
    waitDone(ctx, job1);

    const inherited = ctx.run(['restart', job1]);
    assert.equal(inherited.code, 0, inherited.stderr);
    assert.match(inherited.stdout, /account=e1/);
    const w1 = waitDone(ctx, inherited.stdout.match(/new job (\S+)/)[1]);
    assert.ok(w1.includes(`codex_home=${e1}`) && w1.includes(FILE_AUTH_FLAG), w1);

    const overridden = ctx.run(['restart', job1, '--account', 'e2', '--wait']);
    assert.equal(overridden.code, 0, overridden.stderr);
    assert.match(overridden.stderr, /account=e2/);
    assert.ok(overridden.stdout.includes(`codex_home=${e2}`), overridden.stdout);
    assert.ok(overridden.stdout.includes(FILE_AUTH_FLAG), overridden.stdout);

    const reset = ctx.run(['restart', job1, '--account', 'inherit', '--wait']);
    assert.equal(reset.code, 0, reset.stderr);
    assert.ok(!reset.stdout.includes('codex_home=') && !reset.stdout.includes(FILE_AUTH_FLAG));
  } finally {
    rmTree(ctx.root);
  }
});

test('codebuddy defaults, overrides, continue and restart isolate auth files', () => {
  const ctx = setup();
  const cb1 = path.join(ctx.root, 'cb1-auth.json');
  const cb2 = path.join(ctx.root, 'cb2-auth.json');
  try {
    writeJson(path.join(ctx.home, 'config.json'), {
      accounts: { codebuddy: { cb1: { auth_file: cb1 }, cb2: { auth_file: cb2 } } },
      defaults: { codebuddy: { account: 'cb1' } },
    });
    const askDefault = ctx.run(['ask', '--to', 'codebuddy', '--prompt', 'default account']);
    assert.equal(askDefault.code, 0, askDefault.stderr);
    assert.ok(askDefault.stdout.includes(`auth_file=${cb1}`), askDefault.stdout);
    assert.match(askDefault.stderr, /account=cb1/);

    const askOther = ctx.run(['ask', '--to', 'codebuddy', '--account', 'cb2', '--prompt', 'other']);
    assert.equal(askOther.code, 0, askOther.stderr);
    assert.ok(askOther.stdout.includes(`auth_file=${cb2}`), askOther.stdout);

    const askReset = ctx.run(['ask', '--to', 'codebuddy', '--account', 'default', '--prompt', 'r']);
    assert.equal(askReset.code, 0, askReset.stderr);
    assert.ok(!askReset.stdout.includes('auth_file='), askReset.stdout);

    const sent = sendJson(ctx, 'codebuddy', ['--prompt', 'seed']);
    assert.equal(sent.code, 0, sent.stderr);
    const job1 = JSON.parse(sent.stdout);
    assert.equal(job1.account, 'cb1');
    assert.ok(waitDone(ctx, job1.job_id).includes(`auth_file=${cb1}`));

    const sentWait = ctx.run([
      'send',
      '--to',
      'codebuddy',
      '--account',
      'cb2',
      '--wait',
      '--prompt',
      'w',
    ]);
    assert.equal(sentWait.code, 0, sentWait.stderr);
    assert.ok(sentWait.stdout.includes(`auth_file=${cb2}`), sentWait.stdout);

    const cont = continueJson(ctx, job1.job_id, ['--prompt', 'inherit']);
    assert.equal(cont.code, 0, cont.stderr);
    const job2 = JSON.parse(cont.stdout);
    assert.equal(job2.account, 'cb1');
    assert.ok(waitDone(ctx, job2.job_id).includes(`auth_file=${cb1}`));

    const contOther = continueJson(ctx, job2.job_id, ['--account', 'cb2', '--prompt', 'override']);
    assert.equal(contOther.code, 0, contOther.stderr);
    const job3 = JSON.parse(contOther.stdout);
    assert.equal(job3.account, 'cb2');
    assert.ok(waitDone(ctx, job3.job_id).includes(`auth_file=${cb2}`));

    const restarted = ctx.run(['restart', job1.job_id]);
    assert.match(restarted.stdout, /account=cb1/);
    assert.ok(
      waitDone(ctx, restarted.stdout.match(/new job (\S+)/)[1]).includes(`auth_file=${cb1}`)
    );

    const restartedOther = ctx.run(['restart', job1.job_id, '--account', 'cb2', '--wait']);
    assert.equal(restartedOther.code, 0, restartedOther.stderr);
    assert.ok(restartedOther.stdout.includes(`auth_file=${cb2}`), restartedOther.stdout);
  } finally {
    rmTree(ctx.root);
  }
});

test('MCP tools forward account aliases and surface unknown accounts', async () => {
  const ctx = setup();
  const g1 = path.join(ctx.root, 'mcp-g1');
  const g2 = path.join(ctx.root, 'mcp-g2');
  try {
    writeJson(path.join(ctx.home, 'config.json'), {
      accounts: { codex: { g1: { codex_home: g1 }, g2: { codex_home: g2 } } },
    });
    const ask = await call(ctx, 'cospan_ask', { to: 'codex', prompt: 'mcp ask', account: 'g1' });
    assert.equal(ask.isError, false, JSON.stringify(ask));
    assert.ok(ask.content[0].text.includes(`codex_home=${g1}`), ask.content[0].text);

    const sent = await call(ctx, 'cospan_send', { to: 'codex', prompt: 'mcp send', account: 'g1' });
    assert.equal(sent.isError, false, JSON.stringify(sent));
    const job1 = JSON.parse(sent.content[0].text);
    assert.equal(job1.account, 'g1');
    const waited = await call(ctx, 'cospan_wait', { id: job1.job_id, timeout: '20s' });
    assert.equal(waited.isError, false, JSON.stringify(waited));
    assert.ok(waited.content[0].text.includes(`codex_home=${g1}`), waited.content[0].text);

    const cont = await call(ctx, 'cospan_continue', {
      id: job1.job_id,
      prompt: 'c',
      account: 'g2',
    });
    assert.equal(cont.isError, false, JSON.stringify(cont));
    const job2 = JSON.parse(cont.content[0].text);
    assert.equal(job2.account, 'g2');
    const waited2 = await call(ctx, 'cospan_wait', { id: job2.job_id, timeout: '20s' });
    assert.ok(waited2.content[0].text.includes(`codex_home=${g2}`), waited2.content[0].text);

    const rst = await call(ctx, 'cospan_continue', { id: job2.job_id, prompt: 'r', account: '' });
    assert.equal(rst.isError, false, JSON.stringify(rst));
    const job3 = JSON.parse(rst.content[0].text);
    assert.equal(job3.account, undefined);
    const waited3 = await call(ctx, 'cospan_wait', { id: job3.job_id, timeout: '20s' });
    assert.ok(!waited3.content[0].text.includes('codex_home='), waited3.content[0].text);

    const bad = await call(ctx, 'cospan_ask', { to: 'codex', prompt: 'bad', account: 'nope' });
    assert.equal(bad.isError, true);
    assert.match(bad.content[0].text, /unknown cospan account "nope"/);
  } finally {
    rmTree(ctx.root);
  }
});

test('account secrets and env keys never leak into artifacts or CLI output', () => {
  const ctx = setup();
  const codexHome = path.join(ctx.root, 'vault-codex');
  try {
    writeJson(path.join(ctx.home, 'config.json'), {
      accounts: { codex: { vault: { codex_home: codexHome, env: { SECRET_API_KEY: SECRET } } } },
    });
    const ask = ctx.run(['ask', '--to', 'codex', '--account', 'vault', '--prompt', 'secret ask']);
    assert.equal(ask.code, 0, ask.stderr);
    assert.ok(ask.stdout.includes(`codex_home=${codexHome}`), ask.stdout);

    const sent = sendJson(ctx, 'codex', ['--account', 'vault', '--prompt', 'secret send']);
    assert.equal(sent.code, 0, sent.stderr);
    const job1 = JSON.parse(sent.stdout).job_id;
    assert.match(sent.stdout, /"account":\s*"vault"/);
    waitDone(ctx, job1);

    const cont = continueJson(ctx, job1, ['--prompt', 'secret continue']);
    assert.equal(cont.code, 0, cont.stderr);
    const job2 = JSON.parse(cont.stdout).job_id;
    assert.match(cont.stdout, /"account":\s*"vault"/);
    waitDone(ctx, job2);

    const restarted = ctx.run(['restart', job1]);
    assert.equal(restarted.code, 0, restarted.stderr);
    assert.match(restarted.stdout, /account=vault/);
    waitDone(ctx, restarted.stdout.match(/new job (\S+)/)[1]);

    const specs = listFiles(ctx.home, '.spec.json').map((file) => fs.readFileSync(file, 'utf8'));
    assert.equal(specs.length, 3);
    assert.ok(specs.every((text) => text.includes('"account": "vault"')));
    const stateFiles = listFiles(ctx.home, 'state.json');
    assert.equal(stateFiles.length, 1);
    const stateText = fs.readFileSync(stateFiles[0], 'utf8');
    const state = JSON.parse(stateText);
    assert.equal(state.jobs.filter((job) => job.account === 'vault').length, 3);

    const cfgText = ctx.run(['config']);
    assert.equal(cfgText.code, 0, cfgText.stderr);
    const cfgJson = ctx.run(['config', '--json']);
    assert.equal(cfgJson.code, 0, cfgJson.stderr);
    const parsedCfg = JSON.parse(cfgJson.stdout);
    assert.equal(parsedCfg.effective_config.accounts.codex.vault.codex_home, '[REDACTED]');
    assert.equal(parsedCfg.effective_config.accounts.codex.vault.env.SECRET_API_KEY, '[REDACTED]');
    assert.equal(parsedCfg.overrides['accounts.codex.vault'].value.codex_home, '[REDACTED]');

    const surfaces = [
      stateText,
      readAll(ctx.home, '.log'),
      sent.stdout,
      cont.stdout,
      restarted.stdout,
      cfgText.stdout,
      cfgJson.stdout,
      ask.stderr,
      ...specs,
    ];
    for (const text of surfaces) {
      for (const needle of [SECRET, 'CODEX_HOME', 'CODEBUDDY_AUTH_FILE_PATH', codexHome]) {
        assert.ok(!text.includes(needle), `leaked ${needle}`);
      }
    }
    for (const text of [stateText, readAll(ctx.home, '.log'), sent.stdout, ...specs]) {
      assert.ok(!text.includes('SECRET_API_KEY'), 'leaked SECRET_API_KEY');
    }
  } finally {
    rmTree(ctx.root);
  }
});
