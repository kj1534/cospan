import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { requestCodexAppServer } from './codex-app-server.mjs';
import { quotaResetFields } from './quota-format.mjs';
import { resolveTargetBinary } from './targets.mjs';

const PLAN_TYPES = new Set([
  'free',
  'go',
  'plus',
  'pro',
  'prolite',
  'promax',
  'team',
  'business',
  'self_serve_business_prolite',
  'self_serve_business_usage_based',
  'ent26',
  'enterprise_cbp_automation',
  'enterprise_cbp_usage_based',
  'enterprise',
  'edu',
  'edu_plus',
  'edu_pro',
  'sci',
  'sci_plus',
  'unknown',
]);

function parseLine(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

function normalizeWindow(window, nowMs) {
  const used = window?.usedPercent ?? window?.used_percent;
  if (!Number.isFinite(used)) return null;
  const reset = window.resetsAt ?? window.resets_at;
  return {
    remaining_percent: Math.max(0, Math.min(100, 100 - used)),
    ...quotaResetFields(Number.isSafeInteger(reset) ? reset : null, nowMs),
  };
}

function windowDuration(window) {
  return window?.windowDurationMins ?? window?.window_minutes;
}

function findWindow(limits, slot, minutes, nowMs) {
  for (const candidate of [limits[slot], ...Object.values(limits)]) {
    if (windowDuration(candidate) !== minutes) continue;
    const window = normalizeWindow(candidate, nowMs);
    if (window) return window;
  }
  return windowDuration(limits[slot]) == null ? normalizeWindow(limits[slot], nowMs) : null;
}

function normalizeLimits(
  limits,
  nowMs,
  ordinary = limits?.ordinaryUsageAllowed ?? limits?.ordinary_usage_allowed
) {
  if (!limits) return null;
  const window5h = findWindow(limits, 'primary', 300, nowMs);
  const window7d = findWindow(limits, 'secondary', 10080, nowMs);
  if (!window5h && !window7d) return null;
  const plan = limits.planType ?? limits.plan_type;
  return {
    plan_type: PLAN_TYPES.has(plan) ? plan : null,
    ordinary_usage_allowed: typeof ordinary === 'boolean' ? ordinary : null,
    window_5h: window5h,
    window_7d: window7d,
  };
}

async function collectRollouts(dir, files, deadline) {
  if (Date.now() >= deadline) return;
  // A session directory can disappear during archiving.
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  entries.sort((a, b) => b.name.localeCompare(a.name));
  for (const entry of entries) {
    if (Date.now() >= deadline) return;
    const file = join(dir, entry.name);
    if (entry.isDirectory()) await collectRollouts(file, files, deadline);
    else if (entry.isFile() && /^rollout-.*\.jsonl$/.test(entry.name)) {
      const info = await stat(file).catch(() => null);
      if (info) files.push({ file, modified: info.mtimeMs });
    }
  }
}

async function readRollout(file, latest, nowMs) {
  const input = createReadStream(file, { encoding: 'utf8' });
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!line.includes('"token_count"') || !line.includes('"rate_limits"')) continue;
      const event = parseLine(line);
      if (event?.type !== 'event_msg' || event.payload?.type !== 'token_count') continue;
      if (typeof event.timestamp !== 'string') continue;
      const time = Date.parse(event.timestamp);
      if (!Number.isFinite(time) || time <= (latest?.time ?? -Infinity)) continue;
      const limits = event.payload.rate_limits;
      if (!limits || (limits.limit_id != null && limits.limit_id !== 'codex')) continue;
      const normalized = normalizeLimits(limits, nowMs);
      if (normalized) latest = { time, normalized };
    }
  } catch {
    // Retain any snapshot already read if the rollout becomes unreadable.
  } finally {
    lines.close();
    input.destroy();
  }
  return latest;
}

async function readLatestSnapshot(codexHome, nowMs, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  const files = [];
  await collectRollouts(join(codexHome, 'sessions'), files, deadline);
  files.sort((a, b) => b.modified - a.modified);

  let latest;
  let scanned = 0;
  for (const { file } of files) {
    if (Date.now() >= deadline && scanned > 0) break;
    latest = await readRollout(file, latest, nowMs);
    scanned += 1;
    // Cap large session scans once a snapshot exists while scanning small test sets fully.
    if (latest && scanned >= 20) break;
  }
  if (!latest) return null;
  return { snapshot_at: new Date(latest.time).toISOString(), ...latest.normalized };
}

async function probeLive(binary, options, nowMs) {
  if (!binary) return {};
  try {
    const result = await requestCodexAppServer(binary, {
      ...options,
      clientName: 'cospan-quota',
      requestName: 'quota',
      method: 'account/rateLimits/read',
    });
    const limits = result.rateLimitsByLimitId?.codex || result.rateLimits;
    const normalized = normalizeLimits(limits, nowMs, result.ordinaryUsageAllowed);
    return { normalized };
  } catch (error) {
    return { liveError: error.message };
  }
}

export async function queryCodexQuota({
  account = 'default',
  env = null,
  fileAuth = false,
  offline = false,
  timeoutMs = 8000,
  nowMs = Date.now(),
} = {}) {
  const identity = { target: 'codex', account };
  const codexHome = env?.CODEX_HOME || process.env.CODEX_HOME || join(homedir(), '.codex');
  const binary = offline ? null : resolveTargetBinary('codex');
  const { normalized, liveError } = await probeLive(binary, { env, fileAuth, timeoutMs }, nowMs);
  if (normalized) {
    return { ...identity, ok: true, source: 'live', snapshot_at: null, ...normalized };
  }

  const snapshot = await readLatestSnapshot(codexHome, nowMs, timeoutMs);
  if (snapshot) {
    return {
      ...identity,
      ok: true,
      source: 'rollout_cache',
      ...snapshot,
      ...(liveError ? { fallback_reason: liveError } : {}),
    };
  }

  const missing = binary
    ? 'no quota snapshot found in local rollout sessions'
    : 'codex CLI not found and no local rollout snapshot found';
  return {
    ...identity,
    ok: false,
    source: offline ? 'offline' : 'live',
    error: liveError || missing,
  };
}
