import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { formatCountdown, quotaResetFields } from './format.mjs';

const QUOTA_PATH = '/magpie/quotas';
const UPSTREAM_ERROR = 'upstream quota unavailable';
const INSECURE_ENDPOINT = 'pi magpie quota endpoint must use https or a private http address';
const URL_PATTERN = /https?:\/\/\S+/gi;
const PATH_PATTERN = /(?:[A-Za-z]:\\|\/(?:home|Users|tmp|var|etc|mnt)\/)\S+/g;
const BEARER_PATTERN = /\bbearer\s+[A-Za-z0-9._~+/=-]+/gi;
const WINDOW_NUMERIC_FIELDS = ['used', 'remaining', 'amount', 'limit'];

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

// Named accounts may only read settings from their own `env`; the default account also
// falls back to the process environment and the shared `~/.pi/agent` directory.
function setting(env, name, allowProcessEnv) {
  return (
    nonEmptyString(env?.[name]) || (allowProcessEnv ? nonEmptyString(process.env[name]) : null)
  );
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function privateIpv4(host) {
  const parts = host.split('.').map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part > 255))
    return false;
  const [a, b] = parts;
  return (
    a === 127 ||
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

function isLocalHostname(hostname) {
  const host = hostname.replace(/^\[|\]$/g, '');
  return host === 'localhost' || host === '::1' || privateIpv4(host);
}

// Bearer credentials only travel over TLS, or over plaintext to loopback/LAN Magpie hosts.
export function isAllowedQuotaEndpoint(url) {
  if (url.username || url.password) return false;
  if (url.protocol === 'https:') return true;
  return url.protocol === 'http:' && isLocalHostname(url.hostname);
}

function quotaUrlFrom(raw) {
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return { error: 'pi magpie quota endpoint is not a valid URL' };
  }
  parsed.pathname = `${parsed.pathname.replace(/\/+$/, '')}${QUOTA_PATH}`;
  parsed.hash = '';
  if (!isAllowedQuotaEndpoint(parsed)) return { error: INSECURE_ENDPOINT };
  return { url: parsed.href };
}

/**
 * Resolve Magpie credentials for a pi account: `{ key, url }` or `{ error }`.
 * `error` strings never contain the key, endpoint, or filesystem paths.
 */
export function resolvePiMagpieConfig(env = process.env, { account = 'default' } = {}) {
  const scoped = account !== 'default';
  const sharedDir = scoped ? null : join(homedir(), '.pi', 'agent');
  const agentDir = setting(env, 'PI_CODING_AGENT_DIR', !scoped) || sharedDir;
  if (!agentDir)
    return { error: `pi account "${account}" must set PI_CODING_AGENT_DIR in its env` };
  const key = nonEmptyString(readJson(join(agentDir, 'auth.json'))?.magpie?.key);
  if (!key) return { error: 'pi magpie credentials not configured (no magpie key)' };
  const baseUrl = nonEmptyString(
    readJson(join(agentDir, 'models.json'))?.providers?.magpie?.baseUrl
  );
  // The override replaces the `models.json` baseUrl; `/magpie/quotas` is appended either way.
  const endpoint = setting(env, 'COSPAN_PI_MAGPIE_QUOTA_URL', !scoped) || baseUrl;
  if (!endpoint) return { error: 'pi magpie quota endpoint not configured (no magpie baseUrl)' };
  const resolved = quotaUrlFrom(endpoint);
  return resolved.error ? resolved : { key, url: resolved.url };
}

export function hasPiMagpieAuth(env = process.env) {
  return resolvePiMagpieConfig(env, { account: 'default' }).key != null;
}

function finite(value) {
  if (typeof value === 'string' && !value.trim()) return null;
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function round2(value) {
  return value === null ? null : Number(value.toFixed(2));
}

function clampPercent(value) {
  return Math.max(0, Math.min(100, value));
}

function percentOrNull(value) {
  return value !== null && value >= 0 && value <= 100 ? clampPercent(value) : null;
}

function ratioPercent(amount, limit) {
  return amount !== null && limit > 0 ? (amount / limit) * 100 : null;
}

function epochSeconds(value) {
  if (typeof value !== 'string') return null;
  const millis = Date.parse(value);
  return Number.isFinite(millis) ? Math.floor(millis / 1000) : null;
}

function isoString(value) {
  return epochSeconds(value) === null ? null : value;
}

// Server text is untrusted: strip URLs, paths, bearer tokens, and control characters.
function stripControlChars(text) {
  let out = '';
  for (const char of text) {
    const code = char.charCodeAt(0);
    out += code < 32 || code === 127 ? ' ' : char;
  }
  return out;
}

function sanitizeText(value, key) {
  let text = nonEmptyString(value);
  if (text === null) return null;
  if (key) text = text.split(key).join('[redacted]');
  return (
    stripControlChars(text)
      .replace(URL_PATTERN, '[url]')
      .replace(PATH_PATTERN, '[path]')
      .replace(BEARER_PATTERN, 'Bearer [redacted]')
      .trim() || null
  );
}

// Magpie reports `used`/`remaining` as percentages and `amount`/`limit` as absolutes.
function normalizeWindow(raw, nowMs, key) {
  if (!WINDOW_NUMERIC_FIELDS.some((field) => finite(raw[field]) !== null)) return null;
  const amount = finite(raw.amount);
  const limit = finite(raw.limit);
  const usedRatio = ratioPercent(amount, limit);
  const usedPercent = percentOrNull(finite(raw.used)) ?? (usedRatio === null ? null : usedRatio);
  const remainingPercent =
    percentOrNull(finite(raw.remaining)) ?? (usedRatio === null ? null : 100 - usedRatio);
  const runsOut = epochSeconds(raw.runsOutAt ?? raw.runs_out_at);
  return {
    name: sanitizeText(raw.name, key) ?? 'quota',
    aside: raw.aside === true,
    remaining_percent: remainingPercent === null ? null : round2(clampPercent(remainingPercent)),
    used_percent: usedPercent === null ? null : round2(clampPercent(usedPercent)),
    display: sanitizeText(raw.display, key),
    amount: round2(amount),
    limit: round2(limit),
    unit: sanitizeText(raw.unit, key),
    ...quotaResetFields(epochSeconds(raw.resetsAt ?? raw.resets_at), nowMs),
    runs_out_at: isoString(raw.runsOutAt ?? raw.runs_out_at),
    runs_out_in: runsOut === null ? null : formatCountdown(runsOut, nowMs),
  };
}

// Malformed entries (arrays, scalars, empty objects) never count as windows.
function pickWindows(raw, nowMs, key) {
  if (!Array.isArray(raw)) return [];
  const windows = raw
    .filter((entry) => isPlainObject(entry))
    .map((entry) => normalizeWindow(entry, nowMs, key))
    .filter(Boolean);
  const primary = windows.filter((window) => !window.aside);
  const picked = primary.length > 0 ? primary : windows;
  return picked.map(({ aside: _aside, ...window }) => window);
}

function normalizeUpstream(raw, nowMs, key) {
  if (!isPlainObject(raw)) return null;
  const text = (value) => sanitizeText(value, key);
  const failed = raw.error !== undefined && raw.error !== null && raw.error !== false;
  return {
    provider: text(raw.provider) ?? 'unknown',
    name: text(raw.name),
    kind: text(raw.kind),
    plan: text(raw.plan),
    user: text(raw.user),
    read_at: isoString(raw.readAt ?? raw.read_at),
    ...(failed ? { error: UPSTREAM_ERROR } : {}),
    windows: pickWindows(raw.windows, nowMs, key),
  };
}

async function fetchQuotas(signal, key, url) {
  const response = await fetch(url, {
    method: 'GET',
    headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
    signal,
    redirect: 'error',
  });
  if (!response.ok) {
    await response.body?.cancel();
    return { error: `pi magpie quota request failed (HTTP ${response.status})` };
  }
  let text;
  try {
    text = await response.text();
  } catch (error) {
    // A stalled body aborts with TimeoutError/AbortError; that is a timeout, not bad JSON.
    if (signal.aborted || error?.name === 'AbortError' || error?.name === 'TimeoutError') {
      return { error: 'pi magpie quota request timed out' };
    }
    return { error: 'pi magpie quota request failed' };
  }
  try {
    return { body: JSON.parse(text) };
  } catch {
    return { error: 'pi magpie quota response was not valid JSON' };
  }
}

export async function queryPiQuota({
  account = 'default',
  env = null,
  offline = false,
  timeoutMs = 8000,
  nowMs = Date.now(),
} = {}) {
  const identity = { target: 'pi', account };
  const fail = (error, source = 'live') => ({ ...identity, ok: false, source, error });
  if (offline) return fail('offline mode is not supported for pi Magpie quotas', 'offline');

  const { key, url, error } = resolvePiMagpieConfig(env ?? {}, { account });
  if (error) return fail(error);
  let fetched;
  try {
    fetched = await fetchQuotas(AbortSignal.timeout(Math.ceil(timeoutMs)), key, url);
  } catch (error) {
    return fail(
      error?.name === 'TimeoutError'
        ? 'pi magpie quota request timed out'
        : 'pi magpie quota request failed'
    );
  }
  if (fetched.error) return fail(fetched.error);
  const data = fetched.body;
  if (!Array.isArray(data?.data)) return fail('invalid pi magpie quota response');

  const upstreams = data.data.map((entry) => normalizeUpstream(entry, nowMs, key)).filter(Boolean);
  if (upstreams.length > 0 && upstreams.every((upstream) => upstream.error)) {
    return {
      ...identity,
      ok: false,
      source: 'live',
      error: 'all Magpie upstreams reported errors',
      upstream_count: upstreams.length,
      upstreams,
    };
  }
  return { ...identity, ok: true, source: 'live', upstream_count: upstreams.length, upstreams };
}
