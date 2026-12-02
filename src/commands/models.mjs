import { performance } from 'node:perf_hooks';
import { die, durationToMs } from '../cli-args.mjs';
import { loadEffectiveConfig, resolveTargetAccount } from '../config.mjs';
import { repoRoot } from '../job-store.mjs';
import { formatModelResults } from '../models/format.mjs';
import { MODEL_QUERIES } from '../models/index.mjs';
import { queryStaticModels, summarizeModelConfig } from '../models/static.mjs';
import { readProbeOutput } from '../probe-process.mjs';
import { resolveTargetBinary } from '../targets.mjs';

function resolveTargets(to) {
  const targets = Object.keys(MODEL_QUERIES);
  if (to === undefined) return targets;
  const target = String(to).toLowerCase();
  if (!Object.hasOwn(MODEL_QUERIES, target)) {
    die(`invalid models --to target (expected ${targets.join(', ')})`);
  }
  return [target];
}

function resolveTimeout(raw) {
  const timeoutMs = durationToMs(raw ?? '10s');
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
    die('`models --timeout` must be a positive duration of at most 2147483647 ms');
  }
  return timeoutMs;
}

function loadModelsConfig(explicitConfigPath) {
  try {
    return loadEffectiveConfig({ workspaceRoot: repoRoot(), explicitConfigPath }).config;
  } catch {
    die('cannot read or parse cospan configuration');
  }
}

function resolveEntries(config, targets, to, rawAccount) {
  const account = rawAccount === undefined ? undefined : String(rawAccount).trim();
  if (account === '') die('`models --account` requires a non-empty alias');
  const named = account !== undefined && account !== 'default' && account !== 'inherit';
  const selected =
    named && to === undefined
      ? targets.filter((target) => Object.hasOwn(config.accounts?.[target] ?? {}, account))
      : targets;
  if (!selected.length) die('unknown cospan account for the supported models targets');

  return selected.map((target) => {
    if (named && !Object.hasOwn(config.accounts?.[target] ?? {}, account)) {
      die(`unknown cospan account for ${target}`);
    }
    try {
      const resolved = resolveTargetAccount({ targetId: target, account, config });
      return { target, ...resolved, account: resolved.account ?? 'default' };
    } catch {
      if (named) die(`invalid cospan account configuration for ${target}`);
      return { target, account: 'default', error: 'invalid default account configuration' };
    }
  });
}

async function queryTarget(entry, config, timeoutMs) {
  const { target, account, env, fileAuth } = entry;
  const query = MODEL_QUERIES[target];
  const identity = { target, account, supported: query !== queryStaticModels };
  if (entry.error) return { ...identity, ok: false, error: entry.error };

  try {
    const summary = summarizeModelConfig(config, target);
    if (!identity.supported) return { ...identity, ok: true, ...query(), ...summary };

    const binary = resolveTargetBinary(target);
    if (!binary) throw new Error(`${target} CLI not found`);
    const childEnv = env ? { ...process.env, ...env } : process.env;
    const deadline = performance.now() + timeoutMs;
    const timeLeft = () => Math.min(timeoutMs, Math.floor(deadline - performance.now()));
    const run = (args) => {
      const remaining = timeLeft();
      if (remaining <= 0) throw new Error('CLI timed out');
      return readProbeOutput(binary, args, { env: childEnv, timeoutMs: remaining });
    };
    const result = await query({ run, binary, env, fileAuth, timeLeft });
    return { ...identity, ok: true, ...result, ...summary };
  } catch (error) {
    return { ...identity, ok: false, error: error.message };
  }
}

export async function cmdModels(opts) {
  const targets = resolveTargets(opts.to);
  const timeoutMs = resolveTimeout(opts.timeout);
  const config = loadModelsConfig(opts.config);
  const entries = resolveEntries(config, targets, opts.to, opts.account);
  const results = await Promise.all(entries.map((entry) => queryTarget(entry, config, timeoutMs)));
  const output = opts.json
    ? JSON.stringify({ queried_at: new Date().toISOString(), results }, null, 2)
    : formatModelResults(results);
  process.stdout.write(output + '\n');
  if (results.every((result) => result.ok === false)) process.exitCode = 1;
}
