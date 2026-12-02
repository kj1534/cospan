import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { COSPAN_BIN, FAKE_FILES } from './paths.mjs';
import { buildChildEnv } from './windows.mjs';

export function tempRoot(prefix = 'cospan-quota-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// `HOME`/`LOCALAPPDATA` are sandboxed so `quota` never reads the real `~/.pi/agent`
// Magpie credentials or Windows CodeBuddy credentials.
export function quotaEnv(home, extra = {}) {
  return buildChildEnv(
    {
      COSPAN_HOME: home,
      COSPAN_CONFIG_DIR: home,
      COSPAN_CONFIG: '',
      COSPAN_NO_UPDATE_CHECK: '1',
      HOME: home,
      USERPROFILE: home,
      LOCALAPPDATA: home,
      CODEX_BIN: FAKE_FILES.codex,
      ...extra,
    },
    [
      'CODEX_HOME',
      'CODEBUDDY_AUTH_FILE_PATH',
      'XDG_DATA_HOME',
      'PI_CODING_AGENT_DIR',
      'COSPAN_PI_MAGPIE_QUOTA_URL',
    ]
  );
}

export function runQuota(home, args, extra = {}) {
  const result = spawnSync(process.execPath, [COSPAN_BIN, 'quota', ...args], {
    cwd: home,
    env: quotaEnv(home, extra),
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30000,
  });
  return { code: result.status ?? -1, stdout: result.stdout || '', stderr: result.stderr || '' };
}

// HTTP-backed tests serve from this process, so the CLI must run async to keep the loop free.
export function runQuotaAsync(home, args, extra = {}) {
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

export function writeConfig(home, config) {
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(config));
}

export function closeServer(server) {
  return new Promise((resolve) => server.close(resolve));
}

export function writePiAgentDir(dir, { key, baseUrl = null }) {
  fs.mkdirSync(dir, { recursive: true });
  const auth = key === null ? {} : { magpie: { type: 'api_key', key } };
  fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify(auth));
  if (baseUrl) {
    const providers = { magpie: { baseUrl, api: 'openai-completions', models: [] } };
    fs.writeFileSync(path.join(dir, 'models.json'), JSON.stringify({ providers }));
  }
}

// Resets far enough in the future that countdowns stay stable for the whole test run.
export const RESET_OFFSET_MS = 29 * 86400_000 + 12 * 3600_000 + 120_000;
export const RUNS_OUT_OFFSET_MS = 5 * 86400_000 + 3 * 3600_000 + 120_000;

// Mirrors the real Magpie `GET /magpie/quotas` payload: `used`/`remaining` are
// percentages, `amount`/`limit` are absolutes, and `aside` windows are secondary.
// Timestamps are relative to the clock so assertions never drift with the calendar.
export function magpiePayload() {
  const nowSec = Math.ceil(Date.now() / 1000) * 1000;
  return {
    data: [
      {
        provider: 'workbuddy',
        name: 'WorkBuddy',
        kind: 'subscription',
        plan: 'Free plan',
        user: 'accx',
        windows: [
          {
            name: 'Credits',
            used: 0,
            remaining: 100,
            resetsAt: new Date(nowSec + RESET_OFFSET_MS).toISOString(),
            display: '0 / 500',
            limit: 500,
            unit: 'credits',
            aside: true,
          },
          {
            name: 'Total credits',
            used: 31.01,
            remaining: 68.99,
            resetsAt: new Date(nowSec + RESET_OFFSET_MS).toISOString(),
            display: '1153.19 / 3719',
            amount: 1153.18999986,
            limit: 3719,
            unit: 'credits',
            runsOutAt: new Date(nowSec + RUNS_OUT_OFFSET_MS).toISOString(),
          },
        ],
        readAt: '2026-12-02T17:29:16Z',
      },
      // Junk entries must not count as primary windows, so the `aside` one is still used.
      {
        provider: 'aside-only',
        name: 'Aside Only',
        windows: [
          { name: 'Credits', aside: true, remaining: 100, limit: 500, display: '0 / 500' },
          'junk',
          [],
          {},
        ],
      },
      {
        provider: 'malformed',
        name: 'Malformed',
        windows: ['x', [], null, {}, 7, { aside: true }],
      },
      { provider: 'broken', name: 'Broken', error: 'upstream session expired', windows: [] },
    ],
  };
}

function allFailedPayload() {
  return {
    data: [
      { provider: 'expired', name: 'Expired', error: 'token expired', windows: [] },
      { provider: 'unreachable', error: { message: 'ECONNREFUSED 10.0.0.5' } },
    ],
  };
}

function leakPayload(host, secret) {
  return {
    data: [
      {
        provider: `workbuddy http://${host}/v1`,
        name: `WorkBuddy\nBearer ${secret} C:\\Users\\accx\\auth.json`,
        plan: '/home/accx/.pi/agent plan',
        user: `accx\t/tmp/magpie-secret-${secret}.json`,
        windows: [
          {
            name: `Total credits https://magpie.internal/${secret}`,
            used: 31.01,
            remaining: 68.99,
            display: `1153.19 / 3719 (${secret})`,
            limit: 3719,
          },
        ],
        error: `refresh failed for http://${host}/v1/token using /home/accx/.pi/agent/auth.json`,
      },
      // A healthy upstream that still echoes secrets in its metadata must be sanitized too.
      {
        provider: `workbuddy-ai http://${host}/v1?token=${secret}`,
        name: `WorkBuddy AI\n${secret}`,
        plan: `C:\\Users\\${secret}\\plan.json`,
        user: `/tmp/${secret}`,
        windows: [
          {
            name: `Credits https://10.1.0.50/${secret}`,
            used: 0,
            remaining: 100,
            display: `0 / 500 Bearer ${secret}`,
            limit: 500,
          },
        ],
      },
    ],
  };
}

function respondWith(res, status, type, body) {
  res.writeHead(status, { 'content-type': type });
  res.end(body);
}

function magpieHandler(token, req, res, okPayload) {
  const send = (payload) =>
    respondWith(res, 200, 'application/json', JSON.stringify(payload ?? okPayload));
  switch (token) {
    case 'pi-magpie-hang':
      setTimeout(() => respondWith(res, 200, 'application/json', '{}'), 3000).unref();
      return;
    case 'pi-magpie-stall':
      // Headers arrive, the body never completes: exercises aborts during the body read.
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"data": [');
      setTimeout(() => res.end(']}'), 3000).unref();
      return;
    case 'pi-magpie-slow':
      setTimeout(() => send(), 400);
      return;
    case 'pi-magpie-500':
      respondWith(res, 500, 'text/plain', 'server error');
      return;
    case 'pi-magpie-401':
      respondWith(res, 401, 'application/json', JSON.stringify({ error: 'unauthorized' }));
      return;
    case 'pi-magpie-badjson':
      respondWith(res, 200, 'application/json', '{not json');
      return;
    case 'pi-magpie-shape':
      respondWith(res, 200, 'application/json', JSON.stringify({ data: { nope: true } }));
      return;
    case 'pi-magpie-allfail':
      send(allFailedPayload());
      return;
    case 'pi-magpie-leak':
      send(leakPayload(req.headers.host, token));
      return;
    default:
      send();
  }
}

export async function startMagpieServer({ payload } = {}) {
  const okPayload = payload ?? magpiePayload();
  const requests = [];
  const server = http.createServer((req, res) => {
    const token = (req.headers.authorization || '').replace(/^Bearer /, '');
    requests.push({
      method: req.method,
      url: req.url,
      auth: req.headers.authorization,
      accept: req.headers.accept,
    });
    magpieHandler(token, req, res, okPayload);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return { server, requests, origin: `http://127.0.0.1:${port}`, payload: okPayload };
}
