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
    defaults: {
      codex: { account: 'w1', model: 'workspace-model' },
      codebuddy: { account: 'cb1' },
    },
  });
  const explicitPath = writeJson(path.join(root, 'explicit.json'), {
    accounts: { codex: { e1: { codex_home: e1 } } },
    defaults: { codex: { account: 'e1' } },
  });
  try {
    const { config, overrides } = withCospanHome(home, () =>
      loadEffectiveConfig({ workspaceRoot: workspace, explicitConfigPath: explicitPath })
    );
    assert.deepEqual(Object.keys(config.accounts.codex).sort(), ['e1', 'g1']);
    assert.deepEqual(Object.keys(config.accounts.codebuddy), []);
    assert.equal(config.defaults.codex.account, 'e1');
    assert.equal(config.defaults.codex.model, 'workspace-model');
    assert.equal(config.defaults.codebuddy.account, undefined);
    assert.equal(overrides['accounts.codex.g1'].scope, 'global');
    assert.equal(overrides['accounts.codex.g1'].source, globalPath);
    assert.equal(overrides['accounts.codex.w1'], undefined);
    assert.equal(overrides['accounts.codex.e1'].scope, 'explicit');
    assert.equal(overrides['defaults.codex.account'].scope, 'explicit');
    assert.equal(overrides['defaults.codex.model'].scope, 'workspace');
    assert.equal(overrides['defaults.codex.model'].source, wsPath);

    const codexEnv = resolveTargetAccount({ targetId: 'codex', account: 'g1', config }).env;
    assert.equal(codexEnv.CODEX_HOME, g1);
    const explicitEnv = resolveTargetAccount({ targetId: 'codex', account: 'e1', config }).env;
    assert.equal(explicitEnv.CODEX_HOME, e1);
    assert.equal(resolveTargetAccount({ targetId: 'codex', config }).account, 'e1');
    assert.deepEqual(resolveTargetAccount({ targetId: 'codebuddy', config }), {
      account: null,
      env: null,
      fileAuth: false,
    });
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
    ['codex', { env: { codex_home: 'relative/home' } }, /"CODEX_HOME" must be an absolute path/],
    ['codebuddy', 'relative/auth.json', /must specify an absolute path/],
    ['codebuddy', { auth_file: 'relative/auth.json' }, /"CODEBUDDY_AUTH_FILE_PATH" must be/],
    ['codebuddy', { env: { CODEBUDDY_AUTH_FILE_PATH: 'rel' } }, /must be an absolute path/],
    [
      'codebuddy',
      { env: { codebuddy_auth_file_path: 'rel' } },
      /"CODEBUDDY_AUTH_FILE_PATH" must be an absolute path/,
    ],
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

test('codex continue inherits explicit config + account and rejects CODEX_HOME switches', () => {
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

    for (const extra of [
      ['--account', 'e2'],
      ['--account', 'default'],
    ]) {
      const rejected = continueJson(ctx, job2.job_id, [...extra, '--prompt', 'switch']);
      assert.equal(rejected.code, 1, rejected.stdout + rejected.stderr);
      assert.match(rejected.stderr, /belongs to CODEX_HOME for account "e1"/);
      assert.match(rejected.stderr, /fresh `send` or `restart`/);
    }

    const restartedE2 = ctx.run(['restart', job2.job_id, '--account', 'e2']);
    assert.equal(restartedE2.code, 0, restartedE2.stderr);
    assert.match(restartedE2.stdout, /account=e2/);
    const e2Job = restartedE2.stdout.match(/new job (\S+)/)[1];
    assert.ok(waitDone(ctx, e2Job).includes(`codex_home=${e2}`));
    const contE2 = continueJson(ctx, e2Job, ['--prompt', 'stay e2']);
    assert.equal(contE2.code, 0, contE2.stderr);
    const job3 = JSON.parse(contE2.stdout);
    assert.equal(job3.account, 'e2');
    assert.ok(waitDone(ctx, job3.job_id).includes(`codex_home=${e2}`));

    // Explicit reset must start a fresh session; continuing cannot move CODEX_HOME.
    const restartedReset = ctx.run(['restart', e2Job, '--account', 'default']);
    assert.equal(restartedReset.code, 0, restartedReset.stderr);
    const defaultJob = restartedReset.stdout.match(/new job (\S+)/)[1];
    const w4 = waitDone(ctx, defaultJob);
    assert.ok(!w4.includes('codex_home=') && !w4.includes(FILE_AUTH_FLAG), w4);

    const fifth = continueJson(ctx, defaultJob, ['--prompt', 'stay default']);
    assert.equal(fifth.code, 0, fifth.stderr);
    const job5 = JSON.parse(fifth.stdout);
    assert.equal(job5.account, undefined);
    const w5 = waitDone(ctx, job5.job_id);
    assert.ok(!w5.includes('codex_home=') && !w5.includes(FILE_AUTH_FLAG), w5);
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

    const switched = await call(ctx, 'cospan_continue', {
      id: job1.job_id,
      prompt: 'switch',
      account: 'g2',
    });
    assert.equal(switched.isError, true, JSON.stringify(switched));
    assert.match(switched.content[0].text, /belongs to CODEX_HOME/);
    const empty = await call(ctx, 'cospan_continue', {
      id: job1.job_id,
      prompt: 'switch',
      account: '',
    });
    assert.equal(empty.isError, true, JSON.stringify(empty));
    assert.match(empty.content[0].text, /belongs to CODEX_HOME/);

    const cont = await call(ctx, 'cospan_continue', { id: job1.job_id, prompt: 'c' });
    assert.equal(cont.isError, false, JSON.stringify(cont));
    const job2 = JSON.parse(cont.content[0].text);
    assert.equal(job2.account, 'g1');
    const waited2 = await call(ctx, 'cospan_wait', { id: job2.job_id, timeout: '20s' });
    assert.ok(waited2.content[0].text.includes(`codex_home=${g1}`), waited2.content[0].text);

    const bad = await call(ctx, 'cospan_ask', { to: 'codex', prompt: 'bad', account: 'nope' });
    assert.equal(bad.isError, true);
    assert.match(bad.content[0].text, /unknown cospan account "nope"/);
  } finally {
    rmTree(ctx.root);
  }
});
