import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { isAllowedQuotaEndpoint } from '../../src/quota/pi.mjs';
import { TOOLS } from '../../src/mcp/tools.mjs';
import {
  closeServer,
  runQuota,
  runQuotaAsync,
  startMagpieServer,
  tempRoot,
  writeConfig,
  writePiAgentDir,
} from '../helpers/quota.mjs';
import { rmTree } from '../helpers/windows.mjs';

function assertNoLeak(text, secrets) {
  for (const secret of secrets) {
    assert.ok(!text.includes(secret), `leaked: ${secret}`);
  }
}

function fixture(root, agentDir, { key, baseUrl, env = {} } = {}) {
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  if (key) writePiAgentDir(agentDir, { key, baseUrl });
  return { home, env: { PI_CODING_AGENT_DIR: agentDir, ...env } };
}

test('quota --to pi sends a bearer header and formats Magpie upstreams', async () => {
  const root = tempRoot('cospan-quota-pi-');
  const { server, requests, origin, payload } = await startMagpieServer();
  try {
    const { home, env } = fixture(root, path.join(root, 'pi-agent'), {
      key: 'pi-magpie-ok',
      baseUrl: `${origin}/v1`,
    });

    const json = await runQuotaAsync(home, ['--to', 'pi', '--json'], env);
    assert.equal(json.code, 0, json.stderr);
    const [result] = JSON.parse(json.stdout).results;
    assert.equal(result.target, 'pi');
    assert.equal(result.account, 'default');
    assert.equal(result.ok, true);
    assert.equal(result.source, 'live');
    assert.equal(result.upstream_count, 4);
    const [workbuddy, asideOnly, malformed] = result.upstreams;
    assert.equal(workbuddy.provider, 'workbuddy');
    assert.equal(workbuddy.name, 'WorkBuddy');
    assert.equal(workbuddy.kind, 'subscription');
    assert.equal(workbuddy.plan, 'Free plan');
    assert.equal(workbuddy.user, 'accx');
    assert.equal(workbuddy.read_at, '2026-12-02T17:29:16Z');
    assert.deepEqual(
      workbuddy.windows.map((window) => window.name),
      ['Total credits']
    );
    const [window] = workbuddy.windows;
    assert.equal(window.remaining_percent, 68.99);
    assert.equal(window.used_percent, 31.01);
    assert.equal(window.display, '1153.19 / 3719');
    assert.equal(window.amount, 1153.19);
    assert.equal(window.limit, 3719);
    assert.equal(window.unit, 'credits');
    assert.equal(window.resets_at, Date.parse(payload.data[0].windows[1].resetsAt) / 1000);
    assert.match(window.resets_at_local, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    assert.equal(window.resets_in, 'in 29d 12h');
    assert.equal(window.runs_out_at, payload.data[0].windows[1].runsOutAt);
    assert.equal(window.runs_out_in, 'in 5d 3h');
    assert.equal(window.aside, undefined);
    // Upstreams with only `aside` windows fall back to every window; junk entries never count.
    assert.deepEqual(
      asideOnly.windows.map((entry) => entry.name),
      ['Credits']
    );
    assert.equal(asideOnly.windows[0].remaining_percent, 100);
    assert.equal(asideOnly.windows[0].display, '0 / 500');
    assert.deepEqual(malformed.windows, []);

    const human = await runQuotaAsync(home, ['--to', 'pi'], env);
    assert.equal(human.code, 0, human.stderr);
    const lines = human.stdout.trimEnd().split('\n');
    assert.equal(lines[0], 'pi [default] (live): 4 upstreams');
    assert.equal(
      lines[1],
      `  workbuddy WorkBuddy (Free plan, accx): Total credits 68.99% left ` +
        `(1153.19 / 3719 credits) (resets ${window.resets_at_local.slice(5, 16)}, in 29d 12h), ` +
        `runs out in 5d 3h`
    );
    assert.equal(lines[2], '  aside-only Aside Only: Credits 100% left (0 / 500)');
    assert.equal(lines[3], '  malformed Malformed: no quota windows reported');
    assert.equal(lines[4], '  broken Broken: error - upstream quota unavailable');
    assert.equal(lines.length, 5);

    assert.equal(requests.length, 2);
    for (const request of requests) {
      assert.equal(request.method, 'GET');
      assert.equal(request.url, '/v1/magpie/quotas');
      assert.equal(request.auth, 'Bearer pi-magpie-ok');
      assert.equal(request.accept, 'application/json');
    }
    const combined = json.stdout + json.stderr + human.stdout + human.stderr;
    assertNoLeak(combined, [root, origin, 'pi-magpie-ok', 'auth.json', 'models.json']);
    assert.ok(!TOOLS.some((tool) => tool.name === 'cospan_quota'));
  } finally {
    await closeServer(server);
    rmTree(root);
  }
});

test('quota --to pi --offline makes no network request', async () => {
  const root = tempRoot('cospan-quota-pi-');
  const { server, requests, origin } = await startMagpieServer();
  try {
    const { home, env } = fixture(root, path.join(root, 'pi-agent'), {
      key: 'pi-magpie-ok',
      baseUrl: `${origin}/v1`,
    });
    const human = await runQuotaAsync(home, ['--to', 'pi', '--offline'], env);
    assert.equal(human.code, 1, human.stderr);
    assert.equal(
      human.stdout.trim(),
      'pi [default] (offline): error - offline mode is not supported for pi Magpie quotas'
    );
    const json = await runQuotaAsync(home, ['--to', 'pi', '--offline', '--json'], env);
    const output = JSON.parse(json.stdout);
    assert.equal(output.offline, true);
    assert.deepEqual(output.results, [
      {
        target: 'pi',
        account: 'default',
        ok: false,
        source: 'offline',
        error: 'offline mode is not supported for pi Magpie quotas',
      },
    ]);
    assert.equal(requests.length, 0);
    assertNoLeak(human.stdout + human.stderr + json.stdout + json.stderr, [root, origin]);
  } finally {
    await closeServer(server);
    rmTree(root);
  }
});

test('pi joins a default run only when Magpie credentials exist', async () => {
  const root = tempRoot('cospan-quota-pi-');
  const { server, requests, origin } = await startMagpieServer();
  try {
    const home = path.join(root, 'home');
    const agentDir = path.join(root, 'pi-agent');
    fs.mkdirSync(home, { recursive: true });

    // Without Magpie credentials the default run skips `pi` while codex/codebuddy behave as before.
    const plain = runQuota(home, ['--json']);
    assert.equal(plain.code, 0, plain.stderr);
    assert.deepEqual(
      JSON.parse(plain.stdout).results.map((result) => result.target),
      ['codex', 'codebuddy']
    );
    const missing = runQuota(home, ['--to', 'pi', '--json']);
    assert.equal(missing.code, 1, missing.stderr);
    const [missingResult] = JSON.parse(missing.stdout).results;
    assert.equal(missingResult.ok, false);
    assert.equal(missingResult.source, 'live');
    assert.match(missingResult.error, /pi magpie credentials not configured/);
    assert.ok(!missingResult.error.includes('/'));
    const missingHuman = runQuota(home, ['--to', 'pi']);
    assert.equal(missingHuman.code, 1, missingHuman.stderr);
    assert.equal(
      missingHuman.stdout.trim(),
      'pi [default] (live): error - pi magpie credentials not configured (no magpie key)'
    );

    // A key without a `baseUrl` (and no override) is reported without leaking paths.
    writePiAgentDir(agentDir, { key: 'pi-magpie-ok' });
    const noUrl = runQuota(home, ['--to', 'pi', '--json'], { PI_CODING_AGENT_DIR: agentDir });
    assert.equal(noUrl.code, 1, noUrl.stderr);
    assert.match(
      JSON.parse(noUrl.stdout).results[0].error,
      /pi magpie quota endpoint not configured/
    );
    assertNoLeak(missing.stdout + missingHuman.stdout + noUrl.stdout, [agentDir, origin, root]);

    // With a key and baseUrl the default run queries `pi` alongside codex/codebuddy. The
    // quota path is appended to the `models.json` pathname and query parameters survive.
    writePiAgentDir(agentDir, { key: 'pi-magpie-ok', baseUrl: `${origin}/v1/?tenant=work` });
    const withAuth = await runQuotaAsync(home, ['--json'], { PI_CODING_AGENT_DIR: agentDir });
    assert.equal(withAuth.code, 0, withAuth.stderr);
    const results = JSON.parse(withAuth.stdout).results;
    assert.deepEqual(
      results.map((result) => result.target),
      ['codex', 'codebuddy', 'pi']
    );
    assert.equal(results[2].account, 'default');
    assert.equal(results[0].ok, true);
    assert.equal(results[2].ok, true);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, '/v1/magpie/quotas?tenant=work');

    // `COSPAN_PI_MAGPIE_QUOTA_URL` overrides endpoint discovery with a distinct full URL.
    writePiAgentDir(agentDir, { key: 'pi-magpie-ok' });
    const override = await runQuotaAsync(home, ['--to', 'pi', '--json'], {
      PI_CODING_AGENT_DIR: agentDir,
      COSPAN_PI_MAGPIE_QUOTA_URL: `${origin}/custom?tenant=work`,
    });
    assert.equal(override.code, 0, override.stderr);
    assert.equal(JSON.parse(override.stdout).results[0].upstream_count, 4);
    assert.equal(requests[1].url, '/custom/magpie/quotas?tenant=work');

    // Configured `pi` aliases resolve their own agent dir and drop the default account.
    const workDir = path.join(root, 'pi-work');
    writePiAgentDir(workDir, { key: 'pi-magpie-ok', baseUrl: `${origin}/v1` });
    writeConfig(home, { accounts: { pi: { work: { env: { PI_CODING_AGENT_DIR: workDir } } } } });
    const aliased = await runQuotaAsync(home, ['--to', 'pi', '--json'], {
      PI_CODING_AGENT_DIR: agentDir,
    });
    assert.equal(aliased.code, 0, aliased.stderr);
    assert.deepEqual(
      JSON.parse(aliased.stdout).results.map((result) => result.account),
      ['work']
    );
    assertNoLeak(withAuth.stdout + override.stdout + aliased.stdout, [
      workDir,
      agentDir,
      origin,
      'pi-magpie-ok',
    ]);
  } finally {
    await closeServer(server);
    rmTree(root);
  }
});

test('named pi accounts never fall back to shared credentials or endpoints', async () => {
  const root = tempRoot('cospan-quota-pi-');
  const serverA = await startMagpieServer();
  const serverB = await startMagpieServer();
  try {
    const home = path.join(root, 'home');
    fs.mkdirSync(home, { recursive: true });
    const dirA = path.join(root, 'agent-a');
    const dirB = path.join(root, 'agent-b');
    const dirShared = path.join(root, 'agent-shared');
    writePiAgentDir(dirA, { key: 'pi-magpie-key-a', baseUrl: `${serverA.origin}/v1` });
    // Account B has no `models.json`; only its own env-scoped endpoint override applies.
    writePiAgentDir(dirB, { key: 'pi-magpie-key-b' });
    writePiAgentDir(dirShared, { key: 'pi-magpie-key-shared', baseUrl: `${serverB.origin}/v1` });
    writeConfig(home, {
      accounts: {
        pi: {
          a: { env: { PI_CODING_AGENT_DIR: dirA } },
          b: { env: { PI_CODING_AGENT_DIR: dirB, COSPAN_PI_MAGPIE_QUOTA_URL: serverA.origin } },
          bare: {},
        },
      },
    });
    // Process-wide settings point at account B's server; named accounts must ignore them.
    const processEnv = {
      PI_CODING_AGENT_DIR: dirShared,
      COSPAN_PI_MAGPIE_QUOTA_URL: `${serverB.origin}/shared/quotas`,
    };

    const both = await runQuotaAsync(home, ['--to', 'pi', '--json'], processEnv);
    assert.equal(both.code, 0, both.stderr);
    const results = JSON.parse(both.stdout).results;
    assert.deepEqual(
      results.map((result) => result.account),
      ['a', 'b', 'bare']
    );
    assert.equal(results[0].ok, true, JSON.stringify(results[0]));
    assert.equal(results[1].ok, true, JSON.stringify(results[1]));
    assert.equal(results[2].ok, false);
    assert.match(results[2].error, /pi account "bare" must set PI_CODING_AGENT_DIR/);
    // Account B's override is a bare origin, so `/magpie/quotas` is appended to it.
    assert.deepEqual(
      serverA.requests.map((request) => [request.url, request.auth]),
      [
        ['/v1/magpie/quotas', 'Bearer pi-magpie-key-a'],
        ['/magpie/quotas', 'Bearer pi-magpie-key-b'],
      ]
    );
    assert.equal(serverB.requests.length, 0);
    assertNoLeak(both.stdout + both.stderr, [
      dirA,
      dirB,
      dirShared,
      serverA.origin,
      'pi-magpie-key',
    ]);

    const onlyA = await runQuotaAsync(home, ['--account', 'a', '--json'], processEnv);
    assert.equal(onlyA.code, 0, onlyA.stderr);
    assert.deepEqual(
      JSON.parse(onlyA.stdout).results.map((result) => [result.target, result.account]),
      [['pi', 'a']]
    );
    assert.equal(serverA.requests.length, 3);
    assert.equal(serverA.requests[2].auth, 'Bearer pi-magpie-key-a');
    assert.equal(serverB.requests.length, 0);
  } finally {
    await closeServer(serverA.server);
    await closeServer(serverB.server);
    rmTree(root);
  }
});

test('pi Magpie HTTP, timeout and payload failures are sanitized', async () => {
  const root = tempRoot('cospan-quota-pi-');
  const { server, origin } = await startMagpieServer();
  try {
    const agentDir = path.join(root, 'pi-agent');
    const cases = [
      ['pi-magpie-500', [], /pi magpie quota request failed \(HTTP 500\)/],
      ['pi-magpie-401', [], /pi magpie quota request failed \(HTTP 401\)/],
      ['pi-magpie-badjson', [], /pi magpie quota response was not valid JSON/],
      ['pi-magpie-shape', [], /invalid pi magpie quota response/],
      ['pi-magpie-hang', ['--timeout', '500ms'], /pi magpie quota request timed out/],
      // Headers arrive but the body stalls past `--timeout`: a timeout, not invalid JSON.
      ['pi-magpie-stall', ['--timeout', '500ms'], /pi magpie quota request timed out/],
    ];
    let combined = '';
    for (const [token, args, expected] of cases) {
      const { home, env } = fixture(root, agentDir, { key: token, baseUrl: `${origin}/v1` });
      const run = await runQuotaAsync(home, ['--to', 'pi', ...args, '--json'], env);
      assert.equal(run.code, 1, `${token}: ${run.stderr}`);
      const [result] = JSON.parse(run.stdout).results;
      assert.equal(result.ok, false, token);
      assert.equal(result.source, 'live', token);
      assert.match(result.error, expected);
      combined += run.stdout + run.stderr;
    }
    assertNoLeak(combined, [agentDir, origin, 'pi-magpie-']);
  } finally {
    await closeServer(server);
    rmTree(root);
  }
});

test('pi rejects public plaintext http endpoints before any request', async () => {
  const allowed = [
    'https://magpie.example.com/v1',
    'https://10.1.0.50:3425/v1',
    'http://127.0.0.1:8080/v1',
    'http://127.5.6.7/v1',
    'http://localhost:3425/v1',
    'http://[::1]:3425/v1',
    'http://10.1.0.50:3425/v1',
    'http://172.16.0.1/v1',
    'http://172.31.255.254/v1',
    'http://192.168.1.2/v1',
    'http://100.64.0.1/v1',
    'http://100.127.255.254/v1',
  ];
  const rejected = [
    'http://example.com/v1',
    'http://8.8.8.8/v1',
    'http://172.32.0.1/v1',
    'http://100.128.0.1/v1',
    'http://172.15.255.254/v1',
    'http://[2001:db8::1]/v1',
    'http://user:pass@127.0.0.1/v1',
    'ftp://127.0.0.1/v1',
  ];
  for (const url of allowed) assert.equal(isAllowedQuotaEndpoint(new URL(url)), true, url);
  for (const url of rejected) assert.equal(isAllowedQuotaEndpoint(new URL(url)), false, url);

  const root = tempRoot('cospan-quota-pi-');
  const { server, requests, origin } = await startMagpieServer();
  try {
    const agentDir = path.join(root, 'pi-agent');
    const { home, env } = fixture(root, agentDir, {
      key: 'pi-magpie-ok',
      baseUrl: 'http://example.com/v1',
    });
    const insecure = await runQuotaAsync(home, ['--to', 'pi', '--json'], env);
    assert.equal(insecure.code, 1, insecure.stderr);
    const [result] = JSON.parse(insecure.stdout).results;
    assert.match(result.error, /must use https or a private http address/);
    assert.ok(!result.error.includes('example.com'));
    assert.equal(requests.length, 0);

    const invalid = await runQuotaAsync(home, ['--to', 'pi', '--json'], {
      ...env,
      COSPAN_PI_MAGPIE_QUOTA_URL: 'not a url',
    });
    assert.match(JSON.parse(invalid.stdout).results[0].error, /not a valid URL/);
    const insecureOverride = await runQuotaAsync(home, ['--to', 'pi', '--json'], {
      ...env,
      COSPAN_PI_MAGPIE_QUOTA_URL: 'http://example.com/quotas',
    });
    assert.match(
      JSON.parse(insecureOverride.stdout).results[0].error,
      /must use https or a private http address/
    );
    assert.equal(requests.length, 0);

    // Plaintext loopback is accepted, and query strings on the baseUrl survive.
    const loopback = await runQuotaAsync(home, ['--to', 'pi', '--json'], {
      ...env,
      COSPAN_PI_MAGPIE_QUOTA_URL: `${origin}/custom`,
    });
    assert.equal(loopback.code, 0, loopback.stderr);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, '/custom/magpie/quotas');
    assertNoLeak(insecure.stdout + invalid.stdout + insecureOverride.stdout, [agentDir, origin]);
  } finally {
    await closeServer(server);
    rmTree(root);
  }
});

test('server-supplied text is sanitized in human and JSON output', async () => {
  const root = tempRoot('cospan-quota-pi-');
  const { server, origin } = await startMagpieServer();
  try {
    const { home, env } = fixture(root, path.join(root, 'pi-agent'), {
      key: 'pi-magpie-leak',
      baseUrl: `${origin}/v1`,
    });
    const json = await runQuotaAsync(home, ['--to', 'pi', '--json'], env);
    assert.equal(json.code, 0, json.stderr);
    const [result] = JSON.parse(json.stdout).results;
    assert.equal(result.ok, true);
    const [failed, healthy] = result.upstreams;
    assert.equal(failed.error, 'upstream quota unavailable');
    assert.equal(failed.provider, 'workbuddy [url]');
    assert.equal(failed.name, 'WorkBuddy Bearer [redacted] [path]');
    assert.equal(failed.plan, '[path] plan');
    assert.equal(failed.user, 'accx [path]');
    assert.equal(healthy.provider, 'workbuddy-ai [url]');
    assert.equal(healthy.plan, '[path]');
    assert.equal(healthy.windows[0].name, 'Credits [url]');
    assert.equal(healthy.windows[0].display, '0 / 500 Bearer [redacted]');

    const human = await runQuotaAsync(home, ['--to', 'pi'], env);
    assert.equal(human.code, 0, human.stderr);
    assert.equal(human.stdout.trimEnd().split('\n').length, 3);
    const combined = json.stdout + json.stderr + human.stdout + human.stderr;
    assertNoLeak(combined, [origin, root, 'pi-magpie-leak', 'http://', 'https://']);
    assertNoLeak(combined, ['/home/accx', 'C:\\Users', 'magpie.internal', 'auth.json']);
  } finally {
    await closeServer(server);
    rmTree(root);
  }
});

test('pi fails when every Magpie upstream errors but keeps mixed results ok', async () => {
  const root = tempRoot('cospan-quota-pi-');
  const { server, origin } = await startMagpieServer();
  try {
    const agentDir = path.join(root, 'pi-agent');
    const { home, env } = fixture(root, agentDir, {
      key: 'pi-magpie-allfail',
      baseUrl: `${origin}/v1`,
    });
    const json = await runQuotaAsync(home, ['--to', 'pi', '--json'], env);
    assert.equal(json.code, 1, json.stderr);
    const [result] = JSON.parse(json.stdout).results;
    assert.equal(result.ok, false);
    assert.equal(result.source, 'live');
    assert.equal(result.error, 'all Magpie upstreams reported errors');
    assert.equal(result.upstream_count, 2);
    assert.deepEqual(
      result.upstreams.map((upstream) => upstream.error),
      ['upstream quota unavailable', 'upstream quota unavailable']
    );
    const human = await runQuotaAsync(home, ['--to', 'pi'], env);
    assert.equal(human.code, 1, human.stderr);
    assert.equal(
      human.stdout.trim(),
      'pi [default] (live): error - all Magpie upstreams reported errors'
    );
    assertNoLeak(json.stdout + json.stderr + human.stdout, [
      '10.0.0.5',
      'ECONNREFUSED',
      'token expired',
    ]);

    // A Pi-only run mixing healthy and failed upstreams still reports ok and exits 0.
    writePiAgentDir(agentDir, { key: 'pi-magpie-ok' });
    const mixed = await runQuotaAsync(home, ['--to', 'pi', '--json'], {
      PI_CODING_AGENT_DIR: agentDir,
      COSPAN_PI_MAGPIE_QUOTA_URL: `${origin}/custom`,
    });
    assert.equal(mixed.code, 0, mixed.stderr);
    const [mixedResult] = JSON.parse(mixed.stdout).results;
    assert.equal(mixedResult.ok, true);
    assert.equal(mixedResult.upstreams.filter((upstream) => upstream.error).length, 1);
  } finally {
    await closeServer(server);
    rmTree(root);
  }
});

test('implicit runs apply the pi policy and skip discovery under --offline', async () => {
  const root = tempRoot('cospan-quota-pi-');
  const { server, requests, origin } = await startMagpieServer();
  try {
    const home = path.join(root, 'home');
    const agentDir = path.join(root, 'pi-agent');
    fs.mkdirSync(home, { recursive: true });
    const targetsOf = (run) => JSON.parse(run.stdout).results.map((result) => result.target);

    // `--account default|inherit` without `--to` keeps the optional-provider policy.
    for (const alias of ['default', 'inherit']) {
      const unconfigured = runQuota(home, ['--account', alias, '--json']);
      assert.deepEqual(targetsOf(unconfigured), ['codex', 'codebuddy'], alias);
    }
    writePiAgentDir(agentDir, { key: 'pi-magpie-ok', baseUrl: `${origin}/v1` });
    for (const alias of ['default', 'inherit']) {
      const configured = await runQuotaAsync(home, ['--account', alias, '--json'], {
        PI_CODING_AGENT_DIR: agentDir,
      });
      assert.equal(configured.code, 0, configured.stderr);
      assert.deepEqual(targetsOf(configured), ['codex', 'codebuddy', 'pi'], alias);
      const results = JSON.parse(configured.stdout).results;
      assert.deepEqual(
        results.map((result) => [result.target, result.account]),
        [
          ['codex', 'default'],
          ['codebuddy', 'default'],
          ['pi', 'default'],
        ],
        alias
      );
      assert.equal(results[2].ok, true, alias);
    }
    assert.equal(requests.length, 2);

    // An unfiltered `--offline` run skips `pi` (and its credential discovery) entirely.
    const unreadable = path.join(root, 'unreadable-agent');
    fs.mkdirSync(unreadable, { recursive: true });
    fs.writeFileSync(path.join(unreadable, 'auth.json'), '{not json');
    const offline = await runQuotaAsync(home, ['--offline', '--json'], {
      PI_CODING_AGENT_DIR: unreadable,
    });
    // Codex and codebuddy have no offline snapshot here, so every remaining result fails.
    assert.equal(offline.code, 1, offline.stderr);
    assert.deepEqual(targetsOf(offline), ['codex', 'codebuddy']);
    const offlineAccount = await runQuotaAsync(
      home,
      ['--account', 'default', '--offline', '--json'],
      {
        PI_CODING_AGENT_DIR: unreadable,
      }
    );
    assert.deepEqual(targetsOf(offlineAccount), ['codex', 'codebuddy']);
    assert.equal(requests.length, 2);
    // An explicit `--to pi --offline` still reports the unsupported mode instead of skipping.
    const explicit = await runQuotaAsync(home, ['--to', 'pi', '--offline', '--json'], {
      PI_CODING_AGENT_DIR: unreadable,
    });
    assert.equal(JSON.parse(explicit.stdout).results[0].source, 'offline');
    assertNoLeak(offline.stdout + offlineAccount.stdout + explicit.stdout, [unreadable, origin]);
  } finally {
    await closeServer(server);
    rmTree(root);
  }
});

test('quota --timeout follows the shared duration contract for pi', async () => {
  const root = tempRoot('cospan-quota-pi-');
  const { server, origin } = await startMagpieServer();
  try {
    // The mock answers this token after 400 ms, so bare digits must mean seconds.
    const { home, env } = fixture(root, path.join(root, 'pi-agent'), {
      key: 'pi-magpie-slow',
      baseUrl: `${origin}/v1`,
    });
    for (const args of [['--timeout', '1'], ['--timeout', '8s'], ['--timeout', '8'], []]) {
      const run = await runQuotaAsync(home, ['--to', 'pi', ...args, '--json'], env);
      assert.equal(run.code, 0, `${args.join(' ')}: ${run.stderr}`);
      assert.equal(JSON.parse(run.stdout).results[0].ok, true, args.join(' '));
    }
    const short = await runQuotaAsync(home, ['--to', 'pi', '--timeout', '300ms', '--json'], env);
    assert.equal(short.code, 1, short.stderr);
    assert.match(JSON.parse(short.stdout).results[0].error, /timed out/);
  } finally {
    await closeServer(server);
    rmTree(root);
  }
});
