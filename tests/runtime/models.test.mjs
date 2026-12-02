import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TOOLS } from '../../src/mcp/tools.mjs';
import { queryCodexModels } from '../../src/models/codex.mjs';
import { FAKE_FILES } from '../helpers/paths.mjs';
import { buildChildEnv, rmTree, runCospan } from '../helpers/windows.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cospan-models-'));
  t.after(() => rmTree(root));
  const bins = Object.fromEntries(
    Object.entries(FAKE_FILES).map(([target, file]) => [`${target.toUpperCase()}_BIN`, file])
  );
  const run = (args = [], extra = {}) =>
    runCospan(args, {
      cwd: root,
      env: buildChildEnv(
        {
          COSPAN_HOME: root,
          COSPAN_CONFIG_DIR: root,
          COSPAN_CONFIG: '',
          COSPAN_NO_UPDATE_CHECK: '1',
          ...bins,
          ...extra,
        },
        ['CODEX_HOME', 'CODEBUDDY_AUTH_FILE_PATH']
      ),
    });
  const config = (data, name = 'config.json') => {
    const file = path.join(root, name);
    fs.writeFileSync(file, JSON.stringify(data));
    return file;
  };
  const models = (args, env) => run(['models', ...args], env);
  const json = (args, env, code = 0) => {
    const result = models(['--json', ...args], env);
    assert.equal(result.code, code, result.stderr || result.stdout);
    const payload = JSON.parse(result.stdout);
    assert.equal(new Date(payload.queried_at).toISOString(), payload.queried_at);
    return payload.results;
  };
  return { root, run, config, models, json };
}

test('models parses agy tab-delimited rows and skips the status line', (t) => {
  const { json } = fixture(t);
  const [result] = json(['--to', 'agy']);
  assert.equal(result.target, 'agy');
  assert.equal(result.source, 'live');
  assert.equal(result.supported, true);
  assert.deepEqual(result.models, [
    { id: 'gemini-4-neon-high', display_name: 'Gemini 4 Neon (High)' },
    { id: 'claude-opus-5-5-medium', display_name: 'Claude Opus 5.5 (Medium)' },
  ]);
});

test('models parses pi provider-qualified IDs and model capabilities', (t) => {
  const { json } = fixture(t);
  const [result] = json(['--to', 'pi']);
  assert.deepEqual(result.models, [
    {
      id: 'magpie/auto/deepseek-v4.1-flash',
      provider: 'magpie',
      model: 'auto/deepseek-v4.1-flash',
      context: '1.0M',
      max_out: '393.2K',
      thinking: true,
      images: false,
    },
    {
      id: 'example/vision',
      provider: 'example',
      model: 'vision',
      context: '128K',
      max_out: '8K',
      thinking: false,
      images: true,
    },
  ]);
});

test('models projects Codex metadata from a debug payload larger than 1 MiB', (t) => {
  const { json } = fixture(t);
  const [result] = json(['--to', 'codex'], { FAKE_CODEX_MODELS_MODE: 'large' });
  assert.equal(result.source, 'live');
  assert.deepEqual(result.models, [
    {
      id: 'gpt-6.2-sol',
      display_name: 'GPT-6.2-Sol',
      visibility: 'list',
      default_effort: 'medium',
      supported_efforts: ['low', 'medium'],
    },
  ]);
});

for (const mode of ['fail', 'invalid-json']) {
  test(`models falls back to Codex app-server when debug mode is ${mode}`, (t) => {
    const { root, config, json } = fixture(t);
    const codexHome = path.join(root, 'private-codex-home');
    const log = path.join(root, 'codex-models.log');
    const configPath = config(
      { accounts: { codex: { work: { codex_home: codexHome } } } },
      'private-models-config.json'
    );
    const [result] = json(['--to', 'codex', '--account', 'work', '--config', configPath], {
      FAKE_CODEX_MODELS_MODE: mode,
      FAKE_CODEX_MODELS_LOG: log,
    });
    assert.equal(result.account, 'work');
    assert.equal(result.source, 'app-server');
    assert.deepEqual(result.models, [
      {
        id: 'fallback-model',
        display_name: 'Fallback Model',
        visibility: 'hide',
        default_effort: 'low',
        supported_efforts: ['low', 'high'],
      },
    ]);
    const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
    const auth = ['-c', 'cli_auth_credentials_store="file"'];
    assert.deepEqual(calls, [
      { method: 'debug models', argv: [...auth, 'debug', 'models'], codex_home: codexHome },
      {
        method: 'model/list',
        argv: [...auth, 'app-server', '--listen', 'stdio://'],
        codex_home: codexHome,
      },
    ]);
    assert.doesNotMatch(JSON.stringify(result), /private-codex-home|private-models-config|secret/);
  });
}

test('models preserves the Codex debug timeout when less than 50 ms remains', async () => {
  const timeout = new Error('CLI timed out');
  await assert.rejects(
    queryCodexModels({
      binary: FAKE_FILES.codex,
      run: async () => {
        throw timeout;
      },
      timeLeft: () => 49,
    }),
    (error) => error === timeout
  );
});

test('models uses CodeBuddy help and prefers a native models command when advertised', (t) => {
  const { json } = fixture(t);
  const [help] = json(['--to', 'codebuddy']);
  assert.equal(help.source, 'help');
  assert.deepEqual(help.models, [
    { id: 'default-model' },
    { id: 'fast-model' },
    { id: 'balanced-model' },
    { id: 'primary-model' },
    { id: 'hy4-preview' },
  ]);
  const [native] = json(['--to', 'codebuddy'], { FAKE_CODEBUDDY_NATIVE_MODELS: '1' });
  assert.equal(native.source, 'live');
  assert.deepEqual(native.models, [{ id: 'native-model', display_name: 'Native Model' }]);
});

test('models includes effective config for Claude, DSH, and Grok without launching them', (t) => {
  const { root, config, json } = fixture(t);
  config({ defaults: { dsh: { provider: 'global-provider' } } });
  const configPath = config(
    {
      defaults: {
        claude: { model: 'custom-claude', auth_file: path.join(root, 'private-auth.json') },
        dsh: { provider: 'custom-provider' },
        grok: { askEffort: 'medium' },
      },
      mappings: { claude: { custom: 'custom-claude' }, grok: { stable: 'custom-grok' } },
    },
    'explicit.json'
  );
  const [claude, dsh, grok] = ['claude', 'dsh', 'grok'].map((target) => {
    const [result] = json(['--to', target, '--config', configPath], {
      [`${target.toUpperCase()}_BIN`]: path.join(root, 'missing-cli'),
    });
    assert.equal(result.target, target);
    assert.equal(result.account, 'default');
    assert.equal(result.ok, true);
    assert.equal(result.supported, false);
    assert.equal(result.source, 'config');
    assert.deepEqual(result.models, []);
    assert.equal(result.note, 'live model enumeration is not supported by this CLI');
    return result;
  });
  assert.equal(claude.defaults.model, 'custom-claude');
  assert.equal(claude.defaults.askModel, 'sonnet');
  assert.equal(claude.mappings.custom, 'custom-claude');
  assert.equal(claude.mappings.opus, 'opus');
  assert.doesNotMatch(JSON.stringify(claude), /private-auth/);
  assert.equal(dsh.defaults.provider, 'custom-provider');
  assert.equal(dsh.mappings.flash, 'deepseek-flash');
  assert.equal(grok.defaults.askEffort, 'medium');
  assert.equal(grok.mappings.stable, 'custom-grok');
});

test('models launches targets concurrently and isolates failures', (t) => {
  const { root, json, config } = fixture(t);
  const marker = path.join(root, 'pi-listed-models');
  config({ accounts: { agy: { work: {} }, pi: { work: {} }, codebuddy: { work: {} } } });
  const results = json(['--account', 'work'], {
    FAKE_AGY_MODELS_WAIT_FOR_FILE: marker,
    FAKE_PI_MODELS_MARK_FILE: marker,
    CODEBUDDY_BIN: path.join(root, 'missing-cli'),
  });
  assert.deepEqual(
    results.map(({ target, account, ok }) => [target, account, ok]),
    [
      ['agy', 'work', true],
      ['pi', 'work', true],
      ['codebuddy', 'work', false],
    ]
  );
  assert.equal(results[2].supported, true);
  assert.match(results[2].error, /failed to start/);

  const [agy, pi] = json(
    ['--account', 'work'],
    {
      FAKE_AGY_MODELS_FAIL: '1',
      FAKE_MODELS_SECRET: 'private-auth-token',
      PI_BIN: path.join(root, 'missing-pi'),
      CODEBUDDY_BIN: path.join(root, 'missing-codebuddy'),
    },
    1
  );
  assert.equal(agy.error, 'CLI exited with code 4');
  assert.equal(pi.ok, false);
});

test('models honors configured default accounts and explicit inherited environment', (t) => {
  const { root, config, json } = fixture(t);
  const codexHome = path.join(root, 'work-codex');
  config({
    defaults: { codex: { account: 'work' } },
    accounts: { codex: { work: { env: { CODEX_HOME: codexHome } } } },
  });
  const log = path.join(root, 'codex-models.log');
  for (const alias of [undefined, 'default', 'inherit']) {
    const args = alias === undefined ? [] : ['--account', alias];
    const [result] = json(['--to', 'codex', ...args], { FAKE_CODEX_MODELS_LOG: log });
    assert.equal(result.account, alias === undefined ? 'work' : 'default');
  }
  const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(
    calls.map((call) => call.codex_home),
    [codexHome, null, null]
  );
});

test('models reports timeouts and parse failures as target results', (t) => {
  const { root, json } = fixture(t);
  const [timeout] = json(
    ['--to', 'agy', '--timeout', '100ms'],
    { FAKE_AGY_MODELS_WAIT_FOR_FILE: path.join(root, 'never-written') },
    1
  );
  assert.equal(timeout.ok, false);
  assert.match(timeout.error, /timed out/);
  const [invalid] = json(['--to', 'agy'], { FAKE_AGY_MODELS_INVALID: '1' }, 1);
  assert.equal(invalid.ok, false);
  assert.match(invalid.error, /could not parse/);
});

test('models rejects invalid flags and aliases before invoking a target', (t) => {
  const { root, models, config } = fixture(t);
  const log = path.join(root, 'codex-models.log');
  config({ accounts: { codex: { work: {} } } });
  for (const [args, pattern] of [
    [['--to', 'constructor'], /invalid .*--to/],
    [['--account', 'missing'], /unknown cospan account/],
    [['--to', 'codex', '--account', 'missing'], /unknown cospan account/],
    [['--to', 'codex', '--account='], /--account/],
    ...['0', '-1s', 'bogus', '2147483648ms'].map((timeout) => [
      ['--to', 'codex', '--timeout', timeout],
      /--timeout/,
    ]),
  ]) {
    const result = models(['--json', ...args], { FAKE_CODEX_MODELS_LOG: log });
    assert.equal(result.code, 1, args.join(' '));
    assert.equal(result.stdout, '');
    assert.match(result.stderr, pattern);
  }
  assert.equal(fs.existsSync(log), false);
});

test('models is documented in CLI help and formats live, static, and failed results', (t) => {
  const { root, run, models } = fixture(t);
  assert.match(run(['--help']).stdout, /cospan models \[--to <target>\] \[--account <alias>\]/);
  const result = models([], { CODEBUDDY_BIN: path.join(root, 'missing-cli') });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /agy \(live, 2 models\)/);
  assert.match(result.stdout, /gemini-4-neon-high — Gemini 4 Neon \(High\)/);
  assert.match(result.stdout, /magpie\/auto\/deepseek-v4\.1-flash \(provider magpie\)/);
  assert.match(result.stdout, /GPT-6\.2-Sol \(default effort medium.*efforts low, medium\)/);
  assert.match(result.stdout, /codebuddy \(error: CLI failed to start\)/);
  assert.match(result.stdout, /claude \(unsupported — showing effective config\)/);
  assert.match(result.stdout, /Defaults: model=sonnet/);
  assert.match(result.stdout, /Mappings: .*opus → opus/);
  assert.ok(!TOOLS.some(({ name }) => name.includes('models')));
});
