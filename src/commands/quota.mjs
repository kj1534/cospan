import { existsSync } from 'node:fs';
import { die, durationToMs } from '../cli-args.mjs';
import { loadEffectiveConfig, resolveTargetAccount } from '../config.mjs';
import { repoRoot } from '../job-store.mjs';
import { defaultCodebuddyAuthPath, queryCodebuddyQuota } from '../quota-codebuddy.mjs';
import { queryCodexQuota } from '../quota-codex.mjs';
import { formatQuotaLines } from '../quota-format.mjs';

const QUERIES = { codex: queryCodexQuota, codebuddy: queryCodebuddyQuota };

function resolveTargets(to) {
  if (to === undefined) return Object.keys(QUERIES);
  const target = String(to).toLowerCase();
  if (!Object.hasOwn(QUERIES, target)) {
    die('`quota` only supports `--to codex` or `--to codebuddy`');
  }
  return [target];
}

function resolveTimeout(raw) {
  if (raw === undefined) return 8000;
  const value = String(raw).trim();
  const millis = /^\d+$/.test(value) ? Number(value) : durationToMs(raw);
  if (!Number.isFinite(millis) || millis <= 0 || millis > 2_147_483_647) {
    die('`quota --timeout` must be a positive duration of at most 2147483647 ms');
  }
  return millis;
}

function loadQuotaConfig(explicitConfigPath) {
  try {
    return loadEffectiveConfig({ workspaceRoot: repoRoot(process.cwd()), explicitConfigPath })
      .config;
  } catch (error) {
    // Explicit config paths can be credential paths, and filesystem errors can include them.
    if (error.message.startsWith('cannot read or parse config file:')) {
      die('cannot read or parse config file');
    }
    die('could not load cospan configuration');
  }
}

function defaultEntry(target) {
  return { target, account: 'default', env: null, fileAuth: false };
}

function configuredEntry(target, alias, config, failFast) {
  try {
    const entry = resolveTargetAccount({ targetId: target, account: alias, config });
    return { target, ...entry, account: entry.account ?? alias };
  } catch (error) {
    if (failFast) die(error.message);
    return { target, account: alias, ok: false, source: 'config', error: error.message };
  }
}

function enumerateAccounts(target, config) {
  const aliases = Object.keys(config.accounts?.[target] || {});
  const entries = aliases.map((alias) => configuredEntry(target, alias, config, false));
  if (aliases.length === 0 || (target === 'codebuddy' && existsSync(defaultCodebuddyAuthPath()))) {
    entries.unshift(defaultEntry(target));
  }
  return entries;
}

function resolveEntries(config, targets, to, rawAccount) {
  const account = rawAccount === undefined ? undefined : String(rawAccount).trim();
  if (account === 'default' || account === 'inherit') return targets.map(defaultEntry);
  if (!account) return targets.flatMap((target) => enumerateAccounts(target, config));

  const selected =
    to === undefined
      ? targets.filter((target) => Object.hasOwn(config.accounts?.[target] || {}, account))
      : targets;
  if (selected.length === 0) die(`unknown cospan account "${account}" for codex or codebuddy`);
  return selected.map((target) => configuredEntry(target, account, config, true));
}

export async function cmdQuota(opts) {
  const targets = resolveTargets(opts.to);
  const timeoutMs = resolveTimeout(opts.timeout);
  const config = loadQuotaConfig(opts.config);
  const entries = resolveEntries(config, targets, opts.to, opts.account);
  const offline = Boolean(opts.offline);
  const nowMs = Date.now();
  const results = await Promise.all(
    entries.map((entry) =>
      entry.ok === false ? entry : QUERIES[entry.target]({ ...entry, offline, timeoutMs, nowMs })
    )
  );
  const queriedAt = new Date().toISOString();
  const output = opts.json
    ? JSON.stringify({ queried_at: queriedAt, offline, results }, null, 2)
    : formatQuotaLines(results, queriedAt).join('\n');
  process.stdout.write(output + '\n');
  if (results.every((result) => !result.ok)) process.exitCode = 1;
}
