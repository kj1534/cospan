import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { formatCountdown, formatLocalDateTime } from '../../src/quota-format.mjs';
import { TOOLS } from '../../src/mcp/tools.mjs';
import { COSPAN_BIN, FAKE_FILES } from '../helpers/paths.mjs';
import { buildChildEnv, rmTree } from '../helpers/windows.mjs';

const RESET_5H = 1893456000;
const RESET_7D = 1893888000;
const FILE_AUTH_ARGV = [
  '-c',
  'cli_auth_credentials_store="file"',
  'app-server',
  '--listen',
  'stdio://',
];

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cospan-quota-'));
}

function quotaEnv(home, extra = {}) {
  return buildChildEnv(
    {
      COSPAN_HOME: home,
      COSPAN_CONFIG_DIR: home,
      COSPAN_CONFIG: '',
      COSPAN_NO_UPDATE_CHECK: '1',
      CODEX_BIN: FAKE_FILES.codex,
      ...extra,
    },
    ['CODEX_HOME', 'CODEBUDDY_AUTH_FILE_PATH']
  );
}

function runQuota(home, args, extra = {}) {
  const result = spawnSync(process.execPath, [COSPAN_BIN, 'quota', ...args], {
    cwd: home,
    env: quotaEnv(home, extra),
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30000,
  });
  return { code: result.status ?? -1, stdout: result.stdout || '', stderr: result.stderr || '' };
}

// Billing tests serve HTTP from this process, so the CLI must run async to keep the loop free.
function runQuotaAsync(home, args, extra = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [COSPAN_BIN, 'quota', ...args], {
      cwd: home,
      env: quotaEnv(home, extra),
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    const timer = setTimeout(() => child.kill('SIGKILL'), 30000);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr });
    });
  });
}
function writeConfig(home, config) {
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(config));
}
function readLog(file) {
  if (!fs.existsSync(file)) return null;
  const text = fs.readFileSync(file, 'utf8');
  return text
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}
function pack(remain, size, used, reset) {
  return {
    CapacityRemainPrecise: remain,
    CapacitySizePrecise: size,
    CapacityUsedPrecise: used,
    CycleEndTime: reset,
  };
}
function tokenEvent(
  timestamp,
  { used5h = 10, used7d = 20, limitId = 'codex', planType = 'pro' } = {}
) {
  return {
    timestamp,
    type: 'event_msg',
    payload: {
      type: 'token_count',
      rate_limits: {
        limit_id: limitId,
        plan_type: planType,
        ordinary_usage_allowed: true,
        primary: { used_percent: used5h, window_minutes: 300, resets_at: RESET_5H },
        secondary: { used_percent: used7d, window_minutes: 10080, resets_at: RESET_7D },
      },
    },
  };
}
function writeRollout(codexHome, relPath, events) {
  const file = path.join(codexHome, 'sessions', relPath);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lines = events.map((event) => (typeof event === 'string' ? event : JSON.stringify(event)));
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  return file;
}
function writeAuth(file, { token, domain, account = null }) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const info = {
    auth: { accessToken: token, tokenType: 'Bearer', domain, refreshToken: 'refresh-secret-token' },
  };
  if (account) info.account = account;
  fs.writeFileSync(file, JSON.stringify(info));
}
function billingHandler(req, res) {
  const token = (req.headers.authorization || '').split(' ')[1];
  if (token === 'cb-secret-token-500') {
    res.writeHead(500, { 'content-type': 'text/plain' });
    res.end('server error');
    return;
  }
  if (token === 'cb-secret-token-badjson') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{not json');
    return;
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  if (req.url.includes('enterprise-user-usage')) {
    const data = { credit: 300, limitNum: 1000, cycleResetTime: RESET_5H };
    res.end(JSON.stringify({ code: 0, data }));
    return;
  }
  const accounts = [pack(40, 100, 60, RESET_7D), pack(10, 50, 40, RESET_5H)];
  const data =
    token === 'cb-secret-token-dosage' ? { Accounts: [], TotalDosage: 77 } : { Accounts: accounts };
  res.end(JSON.stringify({ code: 0, data: { Response: { Data: data } } }));
}
async function startBillingServer() {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      requests.push({ url: req.url, auth: req.headers.authorization, body });
      billingHandler(req, res);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return { server, requests, origin: `http://127.0.0.1:${port}` };
}
function closeServer(server) {
  return new Promise((resolve) => server.close(resolve));
}
test('quota formatting helpers produce exact countdowns and local timestamps', () => {
  assert.equal(formatCountdown(6120, 0), 'in 1h 42m');
  assert.equal(formatCountdown(3 * 86400 + 5 * 3600, 0), 'in 3d 5h');
  assert.equal(formatCountdown(720, 0), 'in 12m');
  assert.equal(formatCountdown(30, 0), 'in <1m');
  assert.equal(formatCountdown(0, 0), 'now');
  assert.equal(formatCountdown(Number.NaN, 0), null);
  assert.equal(formatCountdown(undefined, 0), null);
  assert.equal(formatLocalDateTime(new Date(2026, 0, 2, 3, 4, 5)), '2026-01-02 03:04:05');
  assert.equal(formatLocalDateTime(new Date('nope')), null);
  assert.equal(formatLocalDateTime('2026-01-02'), null);
});
test('codex live probe passes file auth config and parses quota windows', () => {
  const root = tempRoot();
  try {
    const home = path.join(root, 'home');
    const codexHome = path.join(root, 'codex-a');
    const log = path.join(root, 'quota.log');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(codexHome, { recursive: true });
    writeConfig(home, { accounts: { codex: { a1: { codex_home: codexHome } } } });
    const run = runQuota(home, ['--to', 'codex', '--account', 'a1', '--json'], {
      FAKE_CODEX_QUOTA_LOG: log,
    });
    assert.equal(run.code, 0, run.stderr);
    const [result] = JSON.parse(run.stdout).results;
    assert.equal(result.target, 'codex');
    assert.equal(result.account, 'a1');
    assert.equal(result.ok, true);
    assert.equal(result.source, 'live');
    assert.equal(result.snapshot_at, null);
    assert.equal(result.plan_type, 'pro');
    assert.equal(result.ordinary_usage_allowed, true);
    assert.equal(result.window_5h.remaining_percent, 88);
    assert.equal(result.window_5h.resets_at, RESET_5H);
    assert.match(result.window_5h.resets_at_local, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    assert.match(result.window_5h.resets_in, /^in /);
    assert.equal(result.window_7d.remaining_percent, 75);
    assert.equal(result.window_7d.resets_at, RESET_7D);
    const logged = readLog(log);
    assert.equal(logged.length, 1);
    assert.deepEqual(logged[0].argv, FILE_AUTH_ARGV);
    assert.equal(logged[0].codex_home, codexHome);
    const unknownPlan = runQuota(home, ['--to', 'codex', '--account', 'a1', '--json'], {
      FAKE_CODEX_PLAN: 'mystery-plan',
    });
    assert.equal(unknownPlan.code, 0, unknownPlan.stderr);
    assert.equal(JSON.parse(unknownPlan.stdout).results[0].plan_type, null);
  } finally {
    rmTree(root);
  }
});
test('codex account enumeration queries configured aliases only', () => {
  const root = tempRoot();
  try {
    const home = path.join(root, 'home');
    const a1 = path.join(root, 'a1');
    const a2 = path.join(root, 'a2');
    const log = path.join(root, 'quota.log');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(a1, { recursive: true });
    fs.mkdirSync(a2, { recursive: true });
    writeConfig(home, { accounts: { codex: { a1: { codex_home: a1 }, a2: { codex_home: a2 } } } });
    const run = runQuota(home, ['--to', 'codex', '--json'], { FAKE_CODEX_QUOTA_LOG: log });
    assert.equal(run.code, 0, run.stderr);
    const results = JSON.parse(run.stdout).results;
    assert.deepEqual(
      results.map((result) => result.account),
      ['a1', 'a2']
    );
    assert.ok(results.every((result) => result.ok));
    const homes = readLog(log).map((entry) => entry.codex_home);
    assert.deepEqual(homes.sort(), [a1, a2].sort());
    for (const alias of ['default', 'inherit']) {
      const onlyDefault = runQuota(home, ['--to', 'codex', '--account', alias, '--json']);
      assert.equal(onlyDefault.code, 0, onlyDefault.stderr);
      assert.deepEqual(
        JSON.parse(onlyDefault.stdout).results.map((result) => result.account),
        ['default']
      );
    }
    const defaultLog = path.join(root, 'default.log');
    const defaultRun = runQuota(home, ['--to', 'codex', '--account', 'default', '--json'], {
      FAKE_CODEX_QUOTA_LOG: defaultLog,
    });
    assert.equal(defaultRun.code, 0, defaultRun.stderr);
    assert.deepEqual(readLog(defaultLog)[0].argv, ['app-server', '--listen', 'stdio://']);
    assert.equal(readLog(defaultLog)[0].codex_home, null);
    writeConfig(home, { accounts: { codex: {} } });
    const empty = runQuota(home, ['--to', 'codex', '--json']);
    assert.deepEqual(
      JSON.parse(empty.stdout).results.map((result) => result.account),
      ['default']
    );
  } finally {
    rmTree(root);
  }
});
test('codex --offline reads the newest rollout snapshot without spawning', () => {
  const root = tempRoot();
  try {
    const home = path.join(root, 'home');
    const codexHome = path.join(root, 'codex');
    const log = path.join(root, 'quota.log');
    fs.mkdirSync(home, { recursive: true });
    const older = writeRollout(codexHome, '2026/11/01/rollout-a.jsonl', [
      tokenEvent('2026-11-01T00:00:00.000Z', { used5h: 10 }),
    ]);
    const newer = writeRollout(codexHome, '2026/11/02/rollout-b.jsonl', [
      tokenEvent('2026-11-02T00:00:00.000Z', { used5h: 40 }),
      '{ corrupt partial line',
      tokenEvent('2026-11-03T00:00:00.000Z', { used5h: 90, limitId: 'other' }),
    ]);
    fs.utimesSync(older, new Date('2026-11-05T00:00:00Z'), new Date('2026-11-05T00:00:00Z'));
    fs.utimesSync(newer, new Date('2020-01-01T00:00:00Z'), new Date('2020-01-01T00:00:00Z'));
    const run = runQuota(home, ['--to', 'codex', '--offline', '--json'], {
      CODEX_HOME: codexHome,
      FAKE_CODEX_QUOTA_LOG: log,
    });
    assert.equal(run.code, 0, run.stderr);
    assert.equal(fs.existsSync(log), false);
    const output = JSON.parse(run.stdout);
    assert.equal(output.offline, true);
    const [result] = output.results;
    assert.equal(result.ok, true);
    assert.equal(result.source, 'rollout_cache');
    assert.equal(result.snapshot_at, '2026-11-02T00:00:00.000Z');
    assert.equal(result.window_5h.remaining_percent, 60);
    assert.equal(result.plan_type, 'pro');
  } finally {
    rmTree(root);
  }
});

test('codex live failures fall back to rollout cache and sanitize otherwise', () => {
  const root = tempRoot();
  try {
    const home = path.join(root, 'home');
    const cachedHome = path.join(root, 'codex-cached');
    const emptyHome = path.join(root, 'codex-empty');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(emptyHome, { recursive: true });
    writeRollout(cachedHome, 's/rollout-x.jsonl', [
      tokenEvent('2026-10-10T00:00:00.000Z', { used5h: 30 }),
    ]);
    const cases = [
      ['hang', ['--timeout', '400']],
      ['error_quota', []],
      ['exit_early', []],
    ];
    for (const [mode, extra] of cases) {
      const cached = runQuota(home, ['--to', 'codex', ...extra, '--json'], {
        CODEX_HOME: cachedHome,
        FAKE_CODEX_QUOTA_MODE: mode,
      });
      assert.equal(cached.code, 0, `${mode}: ${cached.stderr}`);
      const [result] = JSON.parse(cached.stdout).results;
      assert.equal(result.source, 'rollout_cache', mode);
      assert.equal(result.window_5h.remaining_percent, 70, mode);
      assert.ok(result.fallback_reason, mode);
      assert.ok(!result.fallback_reason.includes('secret'), mode);
    }
    for (const mode of ['error_init', 'error_quota', 'exit_early']) {
      const none = runQuota(home, ['--to', 'codex', '--json'], {
        CODEX_HOME: emptyHome,
        FAKE_CODEX_QUOTA_MODE: mode,
      });
      assert.equal(none.code, 1, `${mode}: ${none.stderr}`);
      const [result] = JSON.parse(none.stdout).results;
      assert.equal(result.ok, false, mode);
      assert.equal(result.source, 'live', mode);
      assert.ok(!result.error.includes('secret'), `${mode}: ${result.error}`);
      assert.ok(!result.error.includes('/'), `${mode}: ${result.error}`);
    }
  } finally {
    rmTree(root);
  }
});

test('codebuddy enterprise billing posts an empty body and parses credits', async () => {
  const root = tempRoot();
  const { server, requests, origin } = await startBillingServer();
  try {
    const home = path.join(root, 'home');
    const authFile = path.join(root, 'auth.json');
    fs.mkdirSync(home, { recursive: true });
    writeAuth(authFile, {
      token: 'cb-secret-token-ok',
      domain: origin,
      account: { enterpriseId: 'ent-1' },
    });
    const run = await runQuotaAsync(home, ['--to', 'codebuddy', '--json'], {
      CODEBUDDY_AUTH_FILE_PATH: authFile,
    });
    assert.equal(run.code, 0, run.stderr);
    const [result] = JSON.parse(run.stdout).results;
    assert.equal(result.ok, true);
    assert.equal(result.kind, 'enterprise');
    assert.equal(result.source, 'live');
    assert.equal(result.used_credits, 300);
    assert.equal(result.total_credits, 1000);
    assert.equal(result.remaining_credits, 700);
    assert.equal(result.resets_at, RESET_5H);
    assert.match(result.resets_at_local, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    assert.match(result.resets_in, /^in /);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, '/billing/meter/get-enterprise-user-usage');
    assert.equal(requests[0].auth, 'Bearer cb-secret-token-ok');
    assert.equal(requests[0].body, '{}');
  } finally {
    await closeServer(server);
    rmTree(root);
  }
});

test('codebuddy personal billing sums packages and falls back to TotalDosage', async () => {
  const root = tempRoot();
  const { server, requests, origin } = await startBillingServer();
  try {
    const home = path.join(root, 'home');
    fs.mkdirSync(home, { recursive: true });
    const okAuth = path.join(root, 'ok.json');
    writeAuth(okAuth, { token: 'cb-secret-token-ok', domain: origin });
    const run = await runQuotaAsync(home, ['--to', 'codebuddy', '--json'], {
      CODEBUDDY_AUTH_FILE_PATH: okAuth,
    });
    assert.equal(run.code, 0, run.stderr);
    const [result] = JSON.parse(run.stdout).results;
    assert.equal(result.kind, 'personal');
    assert.equal(result.package_count, 2);
    assert.equal(result.remaining_credits, 50);
    assert.equal(result.total_credits, 150);
    assert.equal(result.used_credits, 100);
    assert.equal(result.resets_at, RESET_5H);
    assert.equal(requests[0].url, '/v2/billing/meter/get-user-resource');
    assert.deepEqual(JSON.parse(requests[0].body), { ProductCode: 'p_tcaca', Status: [0, 3] });

    const dosageAuth = path.join(root, 'dosage.json');
    writeAuth(dosageAuth, { token: 'cb-secret-token-dosage', domain: origin });
    const fallback = await runQuotaAsync(home, ['--to', 'codebuddy', '--json'], {
      CODEBUDDY_AUTH_FILE_PATH: dosageAuth,
    });
    const [dosage] = JSON.parse(fallback.stdout).results;
    assert.equal(dosage.package_count, 0);
    assert.equal(dosage.used_credits, null);
    assert.equal(dosage.total_credits, null);
    assert.equal(dosage.remaining_credits, 77);
  } finally {
    await closeServer(server);
    rmTree(root);
  }
});

test('codebuddy enumerates default plus configured accounts', async () => {
  const root = tempRoot();
  const { server, origin } = await startBillingServer();
  try {
    const home = path.join(root, 'home');
    fs.mkdirSync(home, { recursive: true });
    const defaultAuth = path.join(root, 'default.json');
    const workAuth = path.join(root, 'work.json');
    writeAuth(defaultAuth, { token: 'cb-secret-token-ok', domain: origin });
    writeAuth(workAuth, { token: 'cb-secret-token-dosage', domain: origin });
    writeConfig(home, { accounts: { codebuddy: { work: { auth_file: workAuth } } } });
    const run = await runQuotaAsync(home, ['--to', 'codebuddy', '--json'], {
      CODEBUDDY_AUTH_FILE_PATH: defaultAuth,
    });
    assert.equal(run.code, 0, run.stderr);
    const results = JSON.parse(run.stdout).results;
    assert.deepEqual(
      results.map((result) => result.account),
      ['default', 'work']
    );
    assert.ok(results.every((result) => result.ok));
  } finally {
    await closeServer(server);
    rmTree(root);
  }
});

test('codebuddy offline skips network and partial failures are isolated', async () => {
  const root = tempRoot();
  const { server, requests, origin } = await startBillingServer();
  try {
    const home = path.join(root, 'home');
    fs.mkdirSync(home, { recursive: true });
    const defaultAuth = path.join(root, 'default.json');
    const brokenAuth = path.join(root, 'broken.json');
    const badJsonAuth = path.join(root, 'badjson.json');
    const missingAuth = path.join(root, 'missing.json');
    writeAuth(defaultAuth, { token: 'cb-secret-token-ok', domain: origin });
    writeAuth(brokenAuth, { token: 'cb-secret-token-500', domain: origin });
    writeAuth(badJsonAuth, { token: 'cb-secret-token-badjson', domain: origin });

    const offline = await runQuotaAsync(home, ['--to', 'codebuddy', '--offline', '--json'], {
      CODEBUDDY_AUTH_FILE_PATH: defaultAuth,
    });
    assert.equal(offline.code, 1, offline.stderr);
    const offlineOutput = JSON.parse(offline.stdout);
    assert.equal(offlineOutput.offline, true);
    assert.equal(offlineOutput.results[0].source, 'offline');
    assert.equal(requests.length, 0);

    writeConfig(home, {
      accounts: {
        codebuddy: { broken: { auth_file: brokenAuth }, badjson: { auth_file: badJsonAuth } },
      },
    });
    const partial = await runQuotaAsync(home, ['--to', 'codebuddy', '--json'], {
      CODEBUDDY_AUTH_FILE_PATH: defaultAuth,
    });
    assert.equal(partial.code, 0, partial.stderr);
    const results = JSON.parse(partial.stdout).results;
    assert.equal(results.length, 3);
    assert.equal(results.find((result) => result.account === 'default').ok, true);
    assert.equal(results.find((result) => result.account === 'broken').ok, false);
    assert.equal(results.find((result) => result.account === 'badjson').ok, false);

    writeAuth(defaultAuth, { token: 'cb-secret-token-500', domain: origin });
    writeConfig(home, { accounts: { codebuddy: { missing: { auth_file: missingAuth } } } });
    const allFail = await runQuotaAsync(home, ['--to', 'codebuddy', '--json'], {
      CODEBUDDY_AUTH_FILE_PATH: defaultAuth,
    });
    assert.equal(allFail.code, 1, allFail.stderr);
    assert.ok(JSON.parse(allFail.stdout).results.every((result) => !result.ok));
  } finally {
    await closeServer(server);
    rmTree(root);
  }
});

test('quota CLI rejects invalid targets, accounts and timeouts', () => {
  const root = tempRoot();
  try {
    const home = path.join(root, 'home');
    fs.mkdirSync(home, { recursive: true });
    writeConfig(home, { accounts: { codex: { a1: { codex_home: path.join(root, 'a1') } } } });
    const badTarget = runQuota(home, ['--to', 'agy']);
    assert.notEqual(badTarget.code, 0);
    assert.match(badTarget.stderr, /only supports/);
    const badAccount = runQuota(home, ['--account', 'missing']);
    assert.notEqual(badAccount.code, 0);
    assert.match(badAccount.stderr, /unknown cospan account/);
    for (const timeout of ['0', '-5', 'bad']) {
      const run = runQuota(home, ['--to', 'codex', '--timeout', timeout]);
      assert.notEqual(run.code, 0, timeout);
      assert.match(run.stderr, /--timeout/, timeout);
    }
  } finally {
    rmTree(root);
  }
});

test('quota --account without --to queries configured targets and fails fast', () => {
  const root = tempRoot();
  try {
    const home = path.join(root, 'home');
    const codexHome = path.join(root, 'codex');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(codexHome, { recursive: true });
    writeConfig(home, { accounts: { codex: { a1: { codex_home: codexHome } } } });
    const run = runQuota(home, ['--account', 'a1', '--json']);
    assert.equal(run.code, 0, run.stderr);
    const results = JSON.parse(run.stdout).results;
    assert.deepEqual(
      results.map((result) => result.target),
      ['codex']
    );
    assert.equal(results[0].account, 'a1');
    assert.equal(results[0].ok, true);
    const unknown = runQuota(home, ['--account', 'nope', '--json']);
    assert.notEqual(unknown.code, 0);
    assert.match(unknown.stderr, /unknown cospan account/);
  } finally {
    rmTree(root);
  }
});

test('quota has no MCP tool and never leaks credentials or paths', async () => {
  const names = TOOLS.map((tool) => tool.name);
  assert.ok(!names.includes('cospan_quota'));
  assert.ok(names.includes('cospan_send'));
  const root = tempRoot();
  const { server, origin } = await startBillingServer();
  try {
    const home = path.join(root, 'home');
    const codexHome = path.join(root, 'codex-secret');
    const authFile = path.join(root, 'secret-auth.json');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(codexHome, { recursive: true });
    writeAuth(authFile, {
      token: 'cb-secret-token-leak',
      domain: origin,
      account: {
        enterpriseId: 'ent-1',
        uid: 'uid-secret-123',
        uin: 'uin-secret-456',
        phoneNumber: '13800000000',
      },
    });
    writeRollout(codexHome, 's/rollout-secret.jsonl', [
      tokenEvent('2026-09-09T00:00:00.000Z', { used5h: 5 }),
    ]);
    writeConfig(home, { accounts: { codex: { a1: { codex_home: codexHome } } } });
    const runs = [
      await runQuotaAsync(home, ['--to', 'codebuddy', '--json'], {
        CODEBUDDY_AUTH_FILE_PATH: authFile,
      }),
      await runQuotaAsync(home, ['--to', 'codebuddy'], { CODEBUDDY_AUTH_FILE_PATH: authFile }),
      runQuota(home, ['--to', 'codex', '--account', 'a1', '--offline']),
      runQuota(home, ['--to', 'codex', '--account', 'a1', '--offline', '--json']),
      runQuota(home, ['--to', 'codex', '--account', 'a1', '--json'], {
        FAKE_CODEX_QUOTA_MODE: 'error_quota',
      }),
      runQuota(home, ['--to', 'codebuddy', '--json'], {
        CODEBUDDY_AUTH_FILE_PATH: path.join(root, 'absent-auth.json'),
      }),
    ];
    const combined = runs.map((run) => run.stdout + run.stderr).join('\n');
    for (const secret of [
      'cb-secret-token',
      'refresh-secret-token',
      'ent-1',
      'uid-secret-123',
      'uin-secret-456',
      '13800000000',
      authFile,
      codexHome,
    ]) {
      assert.ok(!combined.includes(secret), `leaked: ${secret}`);
    }
  } finally {
    await closeServer(server);
    rmTree(root);
  }
});
