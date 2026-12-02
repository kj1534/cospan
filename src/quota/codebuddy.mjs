import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { quotaResetFields } from './format.mjs';

// The shared default account is only meaningful when a CodeBuddy auth file exists.
export function shouldIncludeDefaultAccount(_config, aliases) {
  return aliases.length === 0 || existsSync(defaultCodebuddyAuthPath());
}

export function defaultCodebuddyAuthPath(
  env = process.env,
  platform = process.platform,
  homeDir = homedir()
) {
  const override = env.CODEBUDDY_AUTH_FILE_PATH?.trim();
  if (override) return override;

  let dataDir;
  if (platform === 'win32') dataDir = env.LOCALAPPDATA || join(homeDir, 'AppData', 'Local');
  else if (platform === 'darwin') dataDir = join(homeDir, 'Library', 'Application Support');
  else dataDir = env.XDG_DATA_HOME || join(homeDir, '.local', 'share');
  return join(
    dataDir,
    'CodeBuddyExtension',
    'Data',
    'Public',
    'auth',
    'Tencent-Cloud.coding-copilot.info'
  );
}

function parseDomain(raw) {
  if (typeof raw !== 'string') return null;
  const domain = raw.replace(/\/+$/, '');
  const bare = /^[a-z0-9.-]+(?::\d+)?$/i.test(domain);
  const https = /^https:\/\/[^/?#\\@\s]+$/i.test(domain);
  const loopback = /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(domain);
  if (!bare && !https && !loopback) return null;
  try {
    return new URL(bare ? `https://${domain}` : domain);
  } catch {
    return null;
  }
}

function parseResetTime(raw) {
  if (typeof raw !== 'number' && typeof raw !== 'string') return null;
  const value = String(raw).trim();
  if (/^\d+(?:\.\d+)?$/.test(value)) {
    const epoch = Number(value);
    const seconds = epoch >= 1e12 ? epoch / 1000 : epoch;
    return Number.isFinite(new Date(seconds * 1000).getTime()) ? Math.floor(seconds) : null;
  }

  const dateTime = value.replace(' ', 'T');
  const pattern =
    /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/i;
  if (!pattern.test(dateTime)) return null;
  const day = dateTime.slice(0, 10);
  const midnightUtc = new Date(`${day}T00:00:00Z`);
  if (!Number.isFinite(midnightUtc.getTime()) || !midnightUtc.toISOString().startsWith(day)) {
    return null;
  }
  const millis = Date.parse(dateTime.length === 10 ? `${day}T00:00:00` : dateTime);
  return Number.isFinite(millis) ? Math.floor(millis / 1000) : null;
}

function finiteNumber(value) {
  if (value && typeof value === 'object') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function roundCredits(value) {
  return value === null ? null : Number(value.toFixed(2));
}

function normalizeEnterprise(data, nowMs) {
  const used = finiteNumber(data.credit ?? 0);
  const total = finiteNumber(data.limitNum ?? 0);
  const remaining = used === null || total === null ? null : Math.max(0, total - used);
  const reset = parseResetTime(data.cycleResetTime || data.cycleEndTime);
  return {
    used_credits: roundCredits(used),
    total_credits: roundCredits(total),
    remaining_credits: roundCredits(remaining),
    ...quotaResetFields(reset, nowMs),
  };
}

function normalizePersonal(data, nowMs) {
  const packages = Array.isArray(data.Accounts) ? data.Accounts : [];
  let remaining = 0;
  let total = 0;
  let used = 0;
  let firstReset = Infinity;
  for (const pack of packages) {
    remaining += finiteNumber(pack?.CapacityRemainPrecise ?? pack?.CapacityRemain) ?? 0;
    total += finiteNumber(pack?.CapacitySizePrecise ?? pack?.CapacitySize) ?? 0;
    used += finiteNumber(pack?.CapacityUsedPrecise ?? pack?.CapacityUsed) ?? 0;
    const reset = parseResetTime(pack?.CycleEndTime);
    if (reset !== null) firstReset = Math.min(firstReset, reset);
  }
  return {
    used_credits: packages.length ? roundCredits(used) : null,
    total_credits: packages.length ? roundCredits(total) : null,
    remaining_credits: roundCredits(packages.length ? remaining : finiteNumber(data.TotalDosage)),
    package_count: packages.length,
    ...quotaResetFields(firstReset, nowMs),
  };
}

async function loadAuth(env) {
  let info;
  try {
    const authPath = env?.CODEBUDDY_AUTH_FILE_PATH || defaultCodebuddyAuthPath();
    info = JSON.parse(await readFile(authPath, 'utf8'));
  } catch {
    return { error: 'cannot read or parse codebuddy auth file' };
  }
  const auth = info?.auth;
  if (typeof auth?.accessToken !== 'string' || !auth.accessToken.trim()) {
    return { error: 'codebuddy auth file has no access token' };
  }
  const domain = parseDomain(auth.domain || 'www.codebuddy.cn');
  if (!domain) return { error: 'invalid codebuddy auth domain' };
  return { auth, domain, enterprise: Boolean(info.account?.enterpriseId) };
}

async function fetchBillingData(auth, domain, enterprise, timeoutMs) {
  const endpoint = enterprise
    ? '/billing/meter/get-enterprise-user-usage'
    : '/v2/billing/meter/get-user-resource';
  const response = await fetch(domain.origin + endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `${auth.tokenType || 'Bearer'} ${auth.accessToken}`,
    },
    body: enterprise ? '{}' : JSON.stringify({ ProductCode: 'p_tcaca', Status: [0, 3] }),
    signal: AbortSignal.timeout(Math.ceil(timeoutMs)),
    redirect: 'error',
  });
  if (!response.ok) {
    await response.body?.cancel();
    return { error: `codebuddy billing request failed (HTTP ${response.status})` };
  }
  const body = await response.json();
  const data = enterprise ? body?.data : body?.data?.Response?.Data;
  if (body?.code !== 0 || !data || typeof data !== 'object' || Array.isArray(data)) {
    return { error: 'invalid codebuddy billing response' };
  }
  return { data };
}

export async function queryCodebuddyQuota({
  account = 'default',
  env = null,
  offline = false,
  timeoutMs = 8000,
  nowMs = Date.now(),
} = {}) {
  const identity = { target: 'codebuddy', account };
  const fail = (error, source = 'live') => ({ ...identity, ok: false, source, error });
  if (offline) return fail('skipped in --offline mode (requires online billing API)', 'offline');

  const credentials = await loadAuth(env);
  if (credentials.error) return fail(credentials.error);
  const { auth, domain, enterprise } = credentials;
  try {
    const { data, error } = await fetchBillingData(auth, domain, enterprise, timeoutMs);
    if (error) return fail(error);
    const credits = enterprise ? normalizeEnterprise(data, nowMs) : normalizePersonal(data, nowMs);
    return {
      ...identity,
      ok: true,
      source: 'live',
      kind: enterprise ? 'enterprise' : 'personal',
      domain: domain.host,
      ...credits,
    };
  } catch (error) {
    return fail(
      error?.name === 'TimeoutError'
        ? 'codebuddy billing request timed out'
        : 'codebuddy billing request failed'
    );
  }
}
