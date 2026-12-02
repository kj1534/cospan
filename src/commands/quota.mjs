import { die, durationToMs } from '../cli-args.mjs';
import { loadEffectiveConfig, resolveTargetAccount } from '../config.mjs';
import { repoRoot } from '../job-store.mjs';
import { QUOTA_PROVIDERS, QUOTA_TARGETS } from '../quota/index.mjs';
import { formatQuotaLines } from '../quota/format.mjs';

const DEFAULT_TIMEOUT = '8s';
const MAX_TIMEOUT_MS = 2_147_483_647;

function supportedTargetsList() {
  const items = QUOTA_TARGETS.map((target) => `\`--to ${target}\``);
  const last = items.pop();
  return items.length > 0 ? `${items.join(', ')} or ${last}` : last;
}

function resolveTargets(to) {
  if (to === undefined) return [...QUOTA_TARGETS];
  const target = String(to).toLowerCase();
  if (!Object.hasOwn(QUOTA_PROVIDERS, target)) {
    die(`\`quota\` only supports ${supportedTargetsList()}`);
  }
  return [target];
}

function resolveTimeout(raw) {
  if (raw === undefined) return durationToMs(DEFAULT_TIMEOUT);
  // Same contract as every other `--timeout` flag: bare numbers mean seconds.
  const millis = durationToMs(String(raw).trim());
  if (!Number.isFinite(millis) || millis <= 0 || millis > MAX_TIMEOUT_MS) {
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

function includeDefaultAccount(target, config, aliases, context) {
  return QUOTA_PROVIDERS[target].shouldIncludeDefaultAccount(config, aliases, context);
}

function enumerateAccounts(target, config, context) {
  const aliases = Object.keys(config.accounts?.[target] || {});
  const entries = aliases.map((alias) => configuredEntry(target, alias, config, false));
  if (includeDefaultAccount(target, config, aliases, context))
    entries.unshift(defaultEntry(target));
  return entries;
}

function resolveEntries(config, targets, to, rawAccount, offline) {
  const account = rawAccount === undefined ? undefined : String(rawAccount).trim();
  const context = { explicit: to !== undefined, offline };
  if (account === 'default' || account === 'inherit') {
    // An unfiltered `--account default` keeps the optional-provider policy of a default run.
    const selected =
      to === undefined
        ? targets.filter((target) => includeDefaultAccount(target, config, [], context))
        : targets;
    return selected.map(defaultEntry);
  }
  if (!account) {
    return targets.flatMap((target) => enumerateAccounts(target, config, context));
  }

  const selected =
    to === undefined
      ? targets.filter((target) => Object.hasOwn(config.accounts?.[target] || {}, account))
      : targets;
  if (selected.length === 0) {
    die(`unknown cospan account "${account}" for ${QUOTA_TARGETS.join(' or ')}`);
  }
  return selected.map((target) => configuredEntry(target, account, config, true));
}

export async function cmdQuota(opts) {
  const targets = resolveTargets(opts.to);
  const timeoutMs = resolveTimeout(opts.timeout);
  const config = loadQuotaConfig(opts.config);
  const offline = Boolean(opts.offline);
  const entries = resolveEntries(config, targets, opts.to, opts.account, offline);
  const nowMs = Date.now();
  const results = await Promise.all(
    entries.map((entry) =>
      entry.ok === false
        ? entry
        : QUOTA_PROVIDERS[entry.target].query({ ...entry, offline, timeoutMs, nowMs })
    )
  );
  const queriedAt = new Date().toISOString();
  const output = opts.json
    ? JSON.stringify({ queried_at: queriedAt, offline, results }, null, 2)
    : formatQuotaLines(results, queriedAt).join('\n');
  process.stdout.write(output + '\n');
  if (results.every((result) => !result.ok)) process.exitCode = 1;
}
