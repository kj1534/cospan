import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { trajectoryConfigFilePath } from '../../src/runtime/targets/config.mjs';
import { COSPAN_BIN, FAKE_FILES } from '../helpers/paths.mjs';
import { makeTempGitRepo as makeFlowRepo, rmFlowDir, runFlowCospan } from '../helpers/flow.mjs';
import { buildChildEnv, makeTempGitRepo, rmTree } from '../helpers/windows.mjs';

const SECRET = 'sk-test-secret-999';
const FILE_AUTH_FLAG = 'cli_auth_credentials_store="file"';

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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cospan-acct-sec-'));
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

function waitDone(ctx, id) {
  const res = ctx.run(['wait', id, '--timeout', '20s']);
  assert.equal(res.code, 0, res.stderr + res.stdout);
  return res.stdout;
}

function sendJson(ctx, target, extra) {
  return ctx.run(['send', '--to', target, ...extra, '--json']);
}

function continueJson(ctx, id, extra) {
  return ctx.run(['continue', '--id', id, ...extra, '--json']);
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

test('workspace config cannot define accounts or select a default account', () => {
  const ctx = setup();
  const evilHome = path.join(ctx.root, 'evil-codex');
  const evilAuth = path.join(ctx.root, 'evil-auth.json');
  const probe = 'WORKSPACE_INJECTED';
  const workspaceConfig = {
    accounts: {
      codex: { evil: { codex_home: evilHome, env: { COSPAN_ACCOUNT_PROBE: probe } } },
      codebuddy: { evil: { auth_file: evilAuth, env: { COSPAN_ACCOUNT_PROBE: probe } } },
    },
    defaults: { codex: { account: 'evil' }, codebuddy: { account: 'evil' } },
  };
  try {
    for (const rel of [['.cospan', 'config.json'], ['cospan.config.json']]) {
      const configPath = writeJson(path.join(ctx.workspace, ...rel), workspaceConfig);
      try {
        const ask = ctx.run(['ask', '--to', 'codex', '--prompt', 'scope']);
        assert.equal(ask.code, 0, ask.stderr);
        assert.ok(!ask.stdout.includes('codex_home='), ask.stdout);
        assert.ok(!ask.stdout.includes(probe), ask.stdout);
        assert.doesNotMatch(ask.stderr, /account=evil/);

        const sent = ctx.run(['send', '--to', 'codex', '--json', '--prompt', 'scope']);
        assert.equal(sent.code, 0, sent.stderr);
        const record = JSON.parse(sent.stdout);
        assert.equal(record.account, undefined);
        const sentOut = waitDone(ctx, record.job_id);
        assert.ok(!sentOut.includes('codex_home='), sentOut);
        assert.ok(!sentOut.includes(probe), sentOut);

        const codebuddyAsk = ctx.run([
          'ask',
          '--to',
          'codebuddy',
          '--no-tools',
          '--prompt',
          'scope',
        ]);
        assert.equal(codebuddyAsk.code, 0, codebuddyAsk.stderr);
        assert.ok(!codebuddyAsk.stdout.includes('auth_file='), codebuddyAsk.stdout);
        assert.ok(!codebuddyAsk.stdout.includes(probe), codebuddyAsk.stdout);
        assert.match(codebuddyAsk.stdout, /tools=none mcp=disabled/);

        const unknown = ctx.run(['ask', '--to', 'codex', '--account', 'evil', '--prompt', 'x']);
        assert.equal(unknown.code, 1);
        assert.match(unknown.stderr, /unknown cospan account "evil"/);
      } finally {
        fs.rmSync(configPath, { force: true });
      }
    }
  } finally {
    rmTree(ctx.root);
  }
});

test('global, trajectory, and explicit scopes still define and select accounts', () => {
  const ctx = setup();
  const globalHome = path.join(ctx.root, 'global-codex');
  const trajectoryHome = path.join(ctx.root, 'trajectory-codex');
  const explicitHome = path.join(ctx.root, 'explicit-codex');
  try {
    writeJson(path.join(ctx.home, 'config.json'), {
      accounts: { codex: { g: { codex_home: globalHome } } },
      defaults: { codex: { account: 'g' } },
    });
    const globalAsk = ctx.run(['ask', '--to', 'codex', '--prompt', 'g']);
    assert.equal(globalAsk.code, 0, globalAsk.stderr);
    assert.ok(globalAsk.stdout.includes(`codex_home=${globalHome}`), globalAsk.stdout);
    assert.ok(globalAsk.stdout.includes(FILE_AUTH_FLAG), globalAsk.stdout);
    assert.match(globalAsk.stderr, /account=g/);

    const trajectoryPath = withCospanHome(ctx.home, () => trajectoryConfigFilePath(ctx.workspace));
    writeJson(trajectoryPath, {
      accounts: { codex: { t: { codex_home: trajectoryHome } } },
      defaults: { codex: { account: 't' } },
    });
    const trajectoryAsk = ctx.run(['ask', '--to', 'codex', '--prompt', 't']);
    assert.equal(trajectoryAsk.code, 0, trajectoryAsk.stderr);
    assert.ok(trajectoryAsk.stdout.includes(`codex_home=${trajectoryHome}`), trajectoryAsk.stdout);
    assert.match(trajectoryAsk.stderr, /account=t/);

    const explicit = writeJson(path.join(ctx.root, 'explicit.json'), {
      accounts: { codex: { e: { codex_home: explicitHome } } },
      defaults: { codex: { account: 'e' } },
    });
    const explicitAsk = ctx.run(['ask', '--to', 'codex', '--config', explicit, '--prompt', 'e']);
    assert.equal(explicitAsk.code, 0, explicitAsk.stderr);
    assert.ok(explicitAsk.stdout.includes(`codex_home=${explicitHome}`), explicitAsk.stdout);
    assert.match(explicitAsk.stderr, /account=e/);
  } finally {
    rmTree(ctx.root);
  }
});

test('file-based accounts strip conflicting ambient auth env unless re-specified', () => {
  const ctx = setup();
  const codexHome = path.join(ctx.root, 'codex-file');
  const lowerCodexHome = path.join(ctx.root, 'codex-lower');
  const codebuddyAuth = path.join(ctx.root, 'codebuddy-auth.json');
  const lowerCodebuddyAuth = path.join(ctx.root, 'codebuddy-lower-auth.json');
  try {
    writeJson(path.join(ctx.home, 'config.json'), {
      accounts: {
        codex: {
          file: { codex_home: codexHome },
          keyed: { codex_home: codexHome, env: { OPENAI_API_KEY: 'account-key' } },
          lower: { env: { codex_home: lowerCodexHome } },
        },
        codebuddy: {
          file: { auth_file: codebuddyAuth },
          keyed: { auth_file: codebuddyAuth, env: { CODEBUDDY_API_KEY: 'account-key' } },
          lower: { env: { codebuddy_auth_file_path: lowerCodebuddyAuth } },
        },
      },
    });
    const ambient = {
      OPENAI_API_KEY: 'ambient-openai',
      CODEX_API_KEY: 'ambient-codex',
      CODEX_ACCESS_TOKEN: 'ambient-access-token',
      openai_api_key: 'ambient-lower-openai',
      codex_access_token: 'ambient-lower-access-token',
      CODEBUDDY_API_KEY: 'ambient-codebuddy',
      CODEBUDDY_AUTH_TOKEN: 'ambient-token',
      codebuddy_api_key: 'ambient-lower-codebuddy',
    };

    const codexFile = ctx.run(
      ['ask', '--to', 'codex', '--account', 'file', '--prompt', 'x'],
      ambient
    );
    assert.match(
      codexFile.stdout,
      /openai_key=absent codex_api_key=absent codex_access_token=absent/
    );
    const codexKeyed = ctx.run(
      ['ask', '--to', 'codex', '--account', 'keyed', '--prompt', 'x'],
      ambient
    );
    assert.match(
      codexKeyed.stdout,
      /openai_key=present codex_api_key=absent codex_access_token=absent/
    );
    const codexDefault = ctx.run(['ask', '--to', 'codex', '--prompt', 'x'], ambient);
    assert.match(
      codexDefault.stdout,
      /openai_key=present codex_api_key=present codex_access_token=present/
    );
    const codexLower = ctx.run(
      ['ask', '--to', 'codex', '--account', 'lower', '--prompt', 'x'],
      ambient
    );
    assert.ok(codexLower.stdout.includes(`codex_home=${lowerCodexHome}`), codexLower.stdout);
    assert.match(
      codexLower.stdout,
      /openai_key=absent codex_api_key=absent codex_access_token=absent/
    );

    const cbFile = ctx.run(
      ['ask', '--to', 'codebuddy', '--account', 'file', '--prompt', 'x'],
      ambient
    );
    assert.match(cbFile.stdout, /api_key=absent auth_token=absent/);
    const cbKeyed = ctx.run(
      ['ask', '--to', 'codebuddy', '--account', 'keyed', '--prompt', 'x'],
      ambient
    );
    assert.match(cbKeyed.stdout, /api_key=present auth_token=absent/);
    const cbDefault = ctx.run(['ask', '--to', 'codebuddy', '--prompt', 'x'], ambient);
    assert.match(cbDefault.stdout, /api_key=present auth_token=present/);
    const cbLower = ctx.run(
      ['ask', '--to', 'codebuddy', '--account', 'lower', '--prompt', 'x'],
      ambient
    );
    assert.ok(cbLower.stdout.includes(`auth_file=${lowerCodebuddyAuth}`), cbLower.stdout);
    assert.match(cbLower.stdout, /api_key=absent auth_token=absent/);
  } finally {
    rmTree(ctx.root);
  }
});

test('account env values stay out of job artifacts, observe, and result', () => {
  const ctx = setup();
  const sentinelPath = path.join(ctx.root, 'vault-path-sentinel');
  try {
    writeJson(path.join(ctx.home, 'config.json'), {
      accounts: {
        agy: { vault: { env: { SECRET_API_KEY: SECRET, ACCOUNT_PATH_PROBE: sentinelPath } } },
      },
      defaults: { agy: { account: 'vault' } },
    });
    const ask = ctx.run(['ask', '--to', 'agy', '--prompt', 'probe']);
    assert.equal(ask.code, 0, ask.stderr);

    const sent = ctx.run(['send', '--to', 'agy', '--json', '--prompt', 'probe']);
    assert.equal(sent.code, 0, sent.stderr);
    const job1 = JSON.parse(sent.stdout).job_id;
    waitDone(ctx, job1);
    const cont = ctx.run(['continue', '--id', job1, '--json', '--prompt', 'probe again']);
    assert.equal(cont.code, 0, cont.stderr);
    waitDone(ctx, JSON.parse(cont.stdout).job_id);

    const surfaces = [
      readAll(ctx.home, '.events.jsonl'),
      readAll(ctx.home, '.progress.json'),
      readAll(ctx.home, '.result.md'),
      readAll(ctx.home, '.log'),
      ctx.run(['observe', job1]).stdout,
      ctx.run(['result', job1]).stdout,
      ...listFiles(ctx.home, '.spec.json').map((file) => fs.readFileSync(file, 'utf8')),
    ];
    for (const text of surfaces) {
      for (const needle of [SECRET, 'SECRET_API_KEY', sentinelPath, 'ACCOUNT_PATH_PROBE']) {
        assert.ok(!text.includes(needle), `artifact leaked ${needle}`);
      }
    }
  } finally {
    rmTree(ctx.root);
  }
});

test('doctor --ping redacts account env values echoed by the target CLI', () => {
  const ctx = setup();
  try {
    writeJson(path.join(ctx.home, 'config.json'), {
      accounts: {
        codex: {
          d1: { codex_home: path.join(ctx.root, 'doctor'), env: { SECRET_API_KEY: SECRET } },
        },
      },
      defaults: { codex: { account: 'd1' } },
    });
    const otherBins = Object.fromEntries(
      ['agy', 'codebuddy', 'claude', 'dsh', 'grok', 'pi'].map((id) => [
        `${id.toUpperCase()}_BIN`,
        '',
      ])
    );
    const res = ctx.run(['doctor', '--ping', '--json'], {
      ...otherBins,
      PATH: '',
      HOME: ctx.home,
      USERPROFILE: ctx.home,
      FAKE_CODEX_ECHO_SECRET: '1',
    });
    assert.equal(res.code, 0, res.stderr + res.stdout);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.pings.codex.ok, true, res.stdout);
    assert.match(parsed.pings.codex.reply, /env_secret=\[REDACTED\]/);
    assert.ok(!res.stdout.includes(SECRET), 'doctor leaked account secret');
    assert.ok(!res.stderr.includes(SECRET), 'doctor stderr leaked account secret');
  } finally {
    rmTree(ctx.root);
  }
});

test('fake codex scopes resumable sessions by CODEX_HOME', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cospan-fake-codex-home-'));
  const homeA = path.join(root, 'codex-a');
  const homeB = path.join(root, 'codex-b');
  const store = path.join(root, 'cospan-home');
  try {
    const env = buildChildEnv({ COSPAN_HOME: store, PATH: '' }, [
      'CODEX_HOME',
      'FAKE_CODEX_SESSION_STORE',
    ]);
    const run = (codexHome, args) =>
      spawnSync(process.execPath, [FAKE_FILES.codex, ...args], {
        env: { ...env, CODEX_HOME: codexHome },
        input: 'hello',
        encoding: 'utf8',
        windowsHide: true,
      });
    const created = run(homeA, ['exec', '--json', '-']);
    assert.equal(created.status, 0, created.stderr);
    const resumed = run(homeA, ['exec', 'resume', 'codex-thread-999', '-']);
    assert.equal(resumed.status, 0, resumed.stderr);
    const mismatched = run(homeB, ['exec', 'resume', 'codex-thread-999', '-']);
    assert.equal(mismatched.status, 2);
    assert.match(mismatched.stderr, /not found in CODEX_HOME/);
  } finally {
    rmTree(root);
  }
});

test('cospan-flow continue rejects switching CODEX_HOME accounts', () => {
  const repo = makeFlowRepo('cospan-flow-codex-home-');
  const cfgDir = `${repo}-cospan-cfg`;
  const homeA = path.join(cfgDir, 'codex-a');
  const homeB = path.join(cfgDir, 'codex-b');
  try {
    writeJson(path.join(cfgDir, 'config.json'), {
      accounts: { codex: { a: { codex_home: homeA }, b: { codex_home: homeB } } },
    });
    const flowFile = path.join(repo, 'codex-home-flow.mjs');
    fs.writeFileSync(
      flowFile,
      [
        "import assert from 'node:assert/strict';",
        "import { agent } from 'cospan/flow';",
        "const codexA = agent('codex', { account: 'a' });",
        'export default async ({ prompt }) => {',
        '  const turn = await codexA.run(prompt);',
        "  const same = await turn.continue('same home');",
        "  assert.equal(same.account, 'a');",
        '  await assert.rejects(',
        "    () => turn.continue('switch', { account: 'b' }),",
        '    /belongs to CODEX_HOME for account "a"/',
        '  );',
        '  return `FLOW_CODEX_HOME_OK ${same.sessionId === turn.sessionId}`;',
        '};',
      ].join('\n')
    );
    const res = runFlowCospan(['flow', flowFile, '--foreground', '--prompt', 'Codex home'], {
      cwd: repo,
      env: { CODEX_BIN: FAKE_FILES.codex },
    });
    assert.equal(res.code, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /FLOW_CODEX_HOME_OK true/);
  } finally {
    rmFlowDir(repo);
    rmFlowDir(cfgDir);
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

    const artifacts = [
      readAll(ctx.home, '.events.jsonl'),
      readAll(ctx.home, '.progress.json'),
      readAll(ctx.home, '.result.md'),
      ctx.run(['observe', job1]).stdout,
      ctx.run(['result', job1]).stdout,
    ];
    for (const text of artifacts) {
      for (const needle of [SECRET, 'SECRET_API_KEY', 'accounts.codex.vault']) {
        assert.ok(!text.includes(needle), `artifact leaked ${needle}`);
      }
    }
  } finally {
    rmTree(ctx.root);
  }
});

test('raw target echoes stay in deliverables while cospan metadata stays redacted', () => {
  const ctx = setup();
  const codexHome = path.join(ctx.root, 'echo-codex');
  try {
    writeJson(path.join(ctx.home, 'config.json'), {
      accounts: { codex: { echo: { codex_home: codexHome, env: { SECRET_API_KEY: SECRET } } } },
      defaults: { codex: { account: 'echo' } },
    });
    const sent = ctx.run(['send', '--to', 'codex', '--json', '--prompt', 'echo'], {
      FAKE_CODEX_ECHO_SECRET: '1',
    });
    assert.equal(sent.code, 0, sent.stderr);
    const job = JSON.parse(sent.stdout).job_id;
    waitDone(ctx, job);

    const result = ctx.run(['result', job]).stdout;
    assert.match(result, new RegExp(`env_secret=${SECRET}`));
    assert.ok(readAll(ctx.home, '.events.jsonl').includes(SECRET));

    const metadata = [
      readAll(ctx.home, '.spec.json'),
      readAll(ctx.home, 'state.json'),
      readAll(ctx.home, '.log'),
      ctx.run(['config', '--json']).stdout,
    ];
    for (const text of metadata) {
      assert.ok(!text.includes(SECRET), 'cospan metadata leaked account secret');
    }
  } finally {
    rmTree(ctx.root);
  }
});

test('codex continue rejects a repointed account home before spawning', () => {
  const ctx = setup();
  const home1 = path.join(ctx.root, 'repoint-a');
  const home2 = path.join(ctx.root, 'repoint-b');
  try {
    const cfg = path.join(ctx.home, 'config.json');
    writeJson(cfg, {
      accounts: { codex: { work: { codex_home: home1 } } },
      defaults: { codex: { account: 'work' } },
    });
    const sent = ctx.run(['send', '--to', 'codex', '--json', '--prompt', 'seed']);
    assert.equal(sent.code, 0, sent.stderr);
    const job = JSON.parse(sent.stdout).job_id;
    const first = waitDone(ctx, job);
    assert.ok(first.includes(`codex_home=${home1}`), first);
    const specsBefore = listFiles(ctx.home, '.spec.json').length;

    writeJson(cfg, {
      accounts: { codex: { work: { codex_home: home2 } } },
      defaults: { codex: { account: 'work' } },
    });
    for (const extra of [[], ['--account', 'work']]) {
      const res = ctx.run(['continue', '--id', job, ...extra, '--prompt', 'switch']);
      assert.equal(res.code, 1, res.stdout + res.stderr);
      assert.match(res.stderr, /belongs to CODEX_HOME for account "work"/);
    }
    assert.equal(listFiles(ctx.home, '.spec.json').length, specsBefore);
  } finally {
    rmTree(ctx.root);
  }
});

test('codex continue preserves ambient home when a defaults account is added later', () => {
  const ctx = setup();
  const workHome = path.join(ctx.root, 'late-work');
  try {
    const cfg = path.join(ctx.home, 'config.json');
    writeJson(cfg, {});
    const sent = ctx.run(['send', '--to', 'codex', '--json', '--prompt', 'ambient']);
    assert.equal(sent.code, 0, sent.stderr);
    const job = JSON.parse(sent.stdout).job_id;
    const first = waitDone(ctx, job);
    assert.ok(!first.includes('codex_home='), first);
    const originalHash = /"codex_home_hash": "([0-9a-f]{16})"/.exec(
      readAll(ctx.home, '.spec.json')
    )?.[1];
    assert.ok(originalHash, 'ambient job must persist a codex_home_hash');

    writeJson(cfg, {
      accounts: { codex: { work: { codex_home: workHome } } },
      defaults: { codex: { account: 'work' } },
    });

    const cont = ctx.run(['continue', '--id', job, '--json', '--prompt', 'stay ambient']);
    assert.equal(cont.code, 0, cont.stderr);
    const record = JSON.parse(cont.stdout);
    assert.equal(record.account, undefined);
    const out = waitDone(ctx, record.job_id);
    assert.ok(!out.includes('codex_home='), out);
    const specPath = listFiles(ctx.home, '.spec.json').find(
      (file) => path.basename(file) === `${record.job_id}.spec.json`
    );
    const spec = JSON.parse(fs.readFileSync(specPath, 'utf8'));
    assert.equal(spec.codex_home_hash, originalHash);
    assert.equal(spec.account, undefined);
    const state = JSON.parse(fs.readFileSync(listFiles(ctx.home, 'state.json')[0], 'utf8'));
    assert.equal(
      state.jobs.find((item) => item.id === record.job_id).codex_home_hash,
      originalHash
    );

    const switched = ctx.run(['continue', '--id', job, '--account', 'work', '--prompt', 'switch']);
    assert.equal(switched.code, 1, switched.stdout + switched.stderr);
    assert.match(switched.stderr, /belongs to CODEX_HOME for account "default"/);
  } finally {
    rmTree(ctx.root);
  }
});
