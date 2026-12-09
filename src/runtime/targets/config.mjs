import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

export const TARGET_MODEL_SHORTCUTS = {
  agy: ['neon', 'carbon', 'hydrogen', 'opus', 'sonnet'],
  codebuddy: [],
  codex: ['sol', 'terra', 'astra', 'luna'],
  claude: ['sonnet', 'opus', 'haiku', 'fable'],
  dsh: ['flash', 'pro', 'v4.1-flash', 'v4-pro'],
  grok: ['build', 'fast'],
  pi: [],
};

export const BUILTIN_CONFIG = {
  permissions: 'unrestricted',
  updateCheck: true,
  accounts: { codex: {}, codebuddy: {} },
  defaults: {
    agy: {
      model: 'gemini-4-hydrogen-medium',
      askModel: 'gemini-4-hydrogen-medium',
      effort: 'medium',
    },
    codebuddy: {
      model: 'inherit',
      askModel: 'inherit',
      effort: 'high',
      askEffort: 'low',
    },
    codex: {
      model: 'gpt-6.2-sol',
      effort: 'high',
      askModel: 'gpt-6.2-sol',
      askEffort: 'low',
    },
    claude: {
      model: 'sonnet',
      effort: 'high',
      askModel: 'sonnet',
      askEffort: 'low',
    },
    dsh: {
      model: 'inherit',
      effort: 'inherit',
      askModel: 'inherit',
      askEffort: 'inherit',
      provider: 'deepseek-official',
    },
    grok: {
      model: 'inherit',
      effort: 'high',
      askModel: 'inherit',
      askEffort: 'low',
    },
    pi: {
      model: 'inherit',
      effort: 'inherit',
      askModel: 'inherit',
      askEffort: 'inherit',
    },
  },
  mappings: {
    agy: {
      'gemini-4-neon': 'gemini-4-neon-medium',
      neon: 'gemini-4-neon-medium',
      'gemini-4-carbon': 'gemini-4-carbon-medium',
      carbon: 'gemini-4-carbon-medium',
      'gemini-4-hydrogen': 'gemini-4-hydrogen-medium',
      hydrogen: 'gemini-4-hydrogen-medium',
      'claude-opus-5-5': 'claude-opus-5-5-medium',
      opus: 'claude-opus-5-5-medium',
      'claude-sonnet-5-5': 'claude-sonnet-5-5-medium',
      sonnet: 'claude-sonnet-5-5-medium',
    },
    codebuddy: {},
    codex: {
      sol: 'gpt-6.2-sol',
      terra: 'gpt-6.1-terra',
      astra: 'gpt-6.2-astra',
      luna: 'gpt-6-luna',
      spark: 'gpt-5.3-codex-spark',
    },
    claude: {
      sonnet: 'sonnet',
      'sonnet5.5': 'sonnet',
      'sonnet-5.5': 'sonnet',
      opus: 'opus',
      'opus5.5': 'opus',
      'opus-5.5': 'opus',
      haiku: 'haiku',
      fable: 'fable',
    },
    dsh: {
      flash: 'deepseek-flash',
      'v4.1-flash': 'deepseek-flash',
      'deepseek-v4.1-flash': 'deepseek-flash',
      pro: 'deepseek-v4-pro',
      'v4-pro': 'deepseek-v4-pro',
    },
    grok: {
      build: 'grok-4.7',
      fast: 'grok-4.7-build-fast',
    },
    pi: {},
  },
};

export function cospanHomeDir() {
  return (
    process.env.COSPAN_HOME || process.env.COSPAN_CONFIG_DIR || path.join(os.homedir(), '.cospan')
  );
}

export const configDir = cospanHomeDir;

export function targetsFilePath() {
  return path.join(cospanHomeDir(), 'targets.json');
}

export function globalConfigFilePath() {
  return path.join(cospanHomeDir(), 'config.json');
}

export function realpathNative(targetPath) {
  return (fs.realpathSync.native || fs.realpathSync)(targetPath);
}

export function workspaceTrajectoryDir(workspaceRoot) {
  let canonical = workspaceRoot || process.cwd();
  try {
    canonical = realpathNative(canonical);
  } catch {}
  const baseSlug =
    (path.basename(canonical) || 'workspace')
      .replace(/[^a-zA-Z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'workspace';
  const hash = createHash('sha256').update(canonical).digest('hex').slice(0, 16);
  return path.join(cospanHomeDir(), 'trajectories', `${baseSlug}-${hash}`);
}

export function trajectoryConfigFilePath(workspaceRoot) {
  return path.join(workspaceTrajectoryDir(workspaceRoot), 'config.json');
}

export function workspaceConfigCandidates(workspaceRoot) {
  if (!workspaceRoot) return [];
  return [
    path.join(workspaceRoot, '.cospan', 'config.json'),
    path.join(workspaceRoot, 'cospan.config.json'),
  ];
}

function isPermissionMode(value) {
  return value === 'restricted' || value === 'unrestricted';
}

// Workspace config is untrusted input from a cloned repo: it may tune models/effort/permissions
// but must never define credentials or select a named account.
const TRUSTED_ACCOUNT_SCOPES = new Set(['legacy_global', 'global', 'trajectory', 'explicit']);

function stripAccountFromDefaults(defaults) {
  if (!defaults || typeof defaults !== 'object' || Array.isArray(defaults)) return defaults;
  const out = {};
  for (const [targetId, vals] of Object.entries(defaults)) {
    if (!vals || typeof vals !== 'object' || Array.isArray(vals)) {
      out[targetId] = vals;
      continue;
    }
    const rest = {};
    for (const [key, value] of Object.entries(vals)) {
      if (key !== 'account') rest[key] = value;
    }
    out[targetId] = rest;
  }
  return out;
}

function sanitizeLayerForScope(layer, scope) {
  if (TRUSTED_ACCOUNT_SCOPES.has(scope)) return layer;
  const out = { ...layer };
  delete out.accounts;
  if (Object.hasOwn(out, 'defaults')) out.defaults = stripAccountFromDefaults(out.defaults);
  return out;
}

function readJsonIfExists(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function mergeGroupWithProvenance({
  targetGroup,
  incomingGroup,
  prefix,
  filePath,
  scope,
  overrides,
  keys,
}) {
  if (!incomingGroup || typeof incomingGroup !== 'object') return;
  for (const [targetId, vals] of Object.entries(incomingGroup)) {
    if (!vals || typeof vals !== 'object' || Array.isArray(vals)) continue;
    targetGroup[targetId] = { ...(targetGroup[targetId] || {}), ...vals };
    for (const [k, v] of Object.entries(vals)) {
      const dotted = `${prefix}.${targetId}.${k}`;
      overrides[dotted] = { value: v, source: filePath, scope };
      keys.push(dotted);
    }
  }
}

function mergeConfigLayer(base, layer, { filePath, scope, overrides }) {
  if (!layer || typeof layer !== 'object') return { merged: base, keys: [] };
  const safeLayer = sanitizeLayerForScope(layer, scope);
  const out = structuredClone(base);
  const keys = [];
  if (isPermissionMode(safeLayer.permissions)) {
    out.permissions = safeLayer.permissions;
    overrides.permissions = { value: safeLayer.permissions, source: filePath, scope };
    keys.push('permissions');
  }
  if (typeof safeLayer.updateCheck === 'boolean') {
    out.updateCheck = safeLayer.updateCheck;
    overrides.updateCheck = { value: safeLayer.updateCheck, source: filePath, scope };
    keys.push('updateCheck');
  }
  mergeGroupWithProvenance({
    targetGroup: out.defaults,
    incomingGroup: safeLayer.defaults,
    prefix: 'defaults',
    filePath,
    scope,
    overrides,
    keys,
  });
  mergeGroupWithProvenance({
    targetGroup: out.mappings,
    incomingGroup: safeLayer.mappings,
    prefix: 'mappings',
    filePath,
    scope,
    overrides,
    keys,
  });
  mergeGroupWithProvenance({
    targetGroup: out.accounts,
    incomingGroup: safeLayer.accounts,
    prefix: 'accounts',
    filePath,
    scope,
    overrides,
    keys,
  });
  return { merged: out, keys };
}

function nonWorkspaceConfigCandidates(workspaceRoot) {
  const useLegacy = !process.env.COSPAN_HOME && !process.env.COSPAN_CONFIG_DIR;
  const legacyXdgPath = useLegacy
    ? path.join(os.homedir(), '.config', 'cospan', 'config.json')
    : null;
  const trajPath = workspaceRoot ? trajectoryConfigFilePath(workspaceRoot) : null;
  return [
    legacyXdgPath ? { scope: 'legacy_global', path: legacyXdgPath } : null,
    { scope: 'global', path: globalConfigFilePath() },
    trajPath ? { scope: 'trajectory', path: trajPath } : null,
  ].filter(Boolean);
}

/**
 * Load effective configuration across:
 * built-in -> legacy global -> global -> trajectory -> workspace -> explicit `--config`.
 */
export function loadEffectiveConfig({
  workspaceRoot = process.cwd(),
  explicitConfigPath = null,
} = {}) {
  let merged = structuredClone(BUILTIN_CONFIG);
  const loadedFiles = [];
  const sources = [];
  const overrides = {};

  const applyLayer = (scope, filePath, data) => {
    const res = mergeConfigLayer(merged, data, { filePath, scope, overrides });
    merged = res.merged;
    loadedFiles.push(filePath);
    sources.push({ scope, path: filePath, keys: res.keys });
  };

  for (const candidate of nonWorkspaceConfigCandidates(workspaceRoot)) {
    const data = readJsonIfExists(candidate.path);
    if (data) applyLayer(candidate.scope, candidate.path, data);
  }

  for (const wsCandidate of workspaceConfigCandidates(workspaceRoot)) {
    const data = readJsonIfExists(wsCandidate);
    if (data) {
      applyLayer('workspace', wsCandidate, data);
      break;
    }
  }

  const explicit = explicitConfigPath || process.env.COSPAN_CONFIG || null;
  if (explicit) {
    const resolved = path.resolve(explicit);
    const data = readJsonIfExists(resolved);
    if (!data) throw new Error(`cannot read or parse config file: ${resolved}`);
    applyLayer('explicit', resolved, data);
  }

  return { config: merged, loadedFiles, sources, overrides };
}

const ACCOUNT_PATH_FIELDS = new Map([
  ['codex', { field: 'codex_home', envKey: 'CODEX_HOME' }],
  ['codebuddy', { field: 'auth_file', envKey: 'CODEBUDDY_AUTH_FILE_PATH' }],
]);

function isPlainObject(value) {
  if (!value || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function copyAccountEnv(value, label) {
  const env = {};
  if (value === undefined) return env;
  if (!isPlainObject(value)) throw new Error(`${label} "env" must be an object`);
  for (const [key, entry] of Object.entries(value)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    if (entry !== null && entry !== undefined) env[key] = String(entry);
  }
  return env;
}

function normalizeAccountEnv(entry, pathFields, label) {
  if (typeof entry === 'string') {
    if (!pathFields) throw new Error(`${label} must be an object with an "env" map`);
    const value = entry.trim();
    if (!path.isAbsolute(value)) throw new Error(`${label} must specify an absolute path`);
    return { [pathFields.envKey]: value };
  }
  if (!isPlainObject(entry)) throw new Error(`${label} must be an object`);
  const env = copyAccountEnv(entry.env, label);
  if (pathFields) {
    const { field, envKey } = pathFields;
    if (entry[field] !== undefined) {
      const value = entry[field];
      if (typeof value !== 'string' || !value.trim()) {
        throw new Error(`${label} "${field}" must be a non-empty string`);
      }
      env[envKey] = value.trim();
    }
    canonicalizeEnvKey(env, envKey);
    if (Object.hasOwn(env, envKey) && !path.isAbsolute(env[envKey])) {
      throw new Error(`${label} "${envKey}" must be an absolute path`);
    }
  }
  return Object.keys(env).length ? env : null;
}

function envKeyMatch(env, key) {
  return (
    Object.keys(env).find((candidate) => candidate.toLowerCase() === key.toLowerCase()) || null
  );
}

function hasEnvKey(env, key) {
  return envKeyMatch(env, key) !== null;
}

function canonicalizeEnvKey(env, key) {
  for (const candidate of Object.keys(env)) {
    if (candidate === key || candidate.toLowerCase() !== key.toLowerCase()) continue;
    if (!Object.hasOwn(env, key)) env[key] = env[candidate];
    delete env[candidate];
  }
}

export function resolveTargetAccount({ targetId, account, config, prior = null } = {}) {
  const effective = config ?? loadEffectiveConfig().config;
  const raw =
    account !== undefined
      ? account
      : prior
        ? (prior.account ?? null)
        : effective.defaults?.[targetId]?.account;
  const alias = raw == null ? '' : String(raw).trim();
  if (!alias || alias === 'default' || alias === 'inherit') {
    return { account: null, env: null, fileAuth: false };
  }

  const accounts = effective.accounts;
  const targetAccounts = accounts && Object.hasOwn(accounts, targetId) ? accounts[targetId] : null;
  const label = `cospan account "${alias}" for "${targetId}"`;
  if (!targetAccounts || !Object.hasOwn(targetAccounts, alias)) {
    const aliases = Object.keys(targetAccounts || {}).join(', ');
    throw new Error(`unknown ${label} (configured aliases: ${aliases || 'none configured'})`);
  }
  const env = normalizeAccountEnv(targetAccounts[alias], ACCOUNT_PATH_FIELDS.get(targetId), label);
  return { account: alias, env, fileAuth: targetId === 'codex' };
}

const CONFLICTING_AUTH_ENV = {
  codex: ['OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN'],
  codebuddy: ['CODEBUDDY_API_KEY', 'CODEBUDDY_AUTH_TOKEN'],
};

function fileAuthEnvKey(targetId) {
  if (targetId === 'codex') return 'CODEX_HOME';
  if (targetId === 'codebuddy') return 'CODEBUDDY_AUTH_FILE_PATH';
  return null;
}

/**
 * Build a child environment for a named account. File-based accounts own their credentials, so
 * ambient API-key variables are dropped unless the account explicitly re-specifies them.
 */
export function buildAccountEnv(baseEnv, targetId, accountInfo, extraEnv = null) {
  const accountEnv = accountInfo?.env || null;
  if (!accountEnv && !extraEnv) return baseEnv;
  const out = { ...baseEnv, ...accountEnv, ...extraEnv };
  const pathKey = fileAuthEnvKey(targetId);
  if (!accountEnv || !pathKey || !hasEnvKey(accountEnv, pathKey)) return out;
  for (const key of CONFLICTING_AUTH_ENV[targetId] || []) {
    if (hasEnvKey(accountEnv, key)) continue;
    for (const candidate of Object.keys(out)) {
      if (candidate.toLowerCase() === key.toLowerCase()) delete out[candidate];
    }
  }
  return out;
}

function ambientCodexHome() {
  return process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
}

/** Non-secret, stable identity for a normalized CODEX_HOME path. */
export function codexHomeFingerprint(codexHomePath) {
  return createHash('sha256').update(path.resolve(codexHomePath)).digest('hex').slice(0, 16);
}

export function resolveCodexHomeForAccount(account, config) {
  const resolved = resolveTargetAccount({ targetId: 'codex', account, config });
  return path.resolve(resolved.env?.CODEX_HOME || ambientCodexHome());
}

/**
 * Codex stores each thread under a single `CODEX_HOME`. Refuse to resume a session from a
 * different account/home instead of silently asking Codex to open a missing thread.
 */
export function assertCompatibleContinuationAccount({ targetId, prior, account, config } = {}) {
  if (targetId !== 'codex' || !prior) return;
  const priorAlias = prior.account ?? 'default';
  const nextAlias = account !== undefined ? account : priorAlias;
  const priorHash =
    prior.codex_home_hash || codexHomeFingerprint(resolveCodexHomeForAccount(priorAlias, config));
  const nextHash = codexHomeFingerprint(resolveCodexHomeForAccount(nextAlias, config));
  if (priorHash === nextHash) return;
  const jobRef = prior.id ? `job ${prior.id}` : 'this codex session';
  throw new Error(
    `${jobRef} belongs to CODEX_HOME for account "${priorAlias}", but the new turn would ` +
      `use "${nextAlias}". Codex sessions cannot move between CODEX_HOME values; start a ` +
      'fresh `send` or `restart` (or a new flow agent turn) instead.'
  );
}

export function resolveEffectivePermissions(
  config,
  targetId,
  { restricted = false, unrestricted = false } = {}
) {
  if (restricted) return 'restricted';
  if (unrestricted) return 'unrestricted';
  const targetPerm = targetId ? config?.defaults?.[targetId]?.permissions : null;
  if (isPermissionMode(targetPerm)) return targetPerm;
  if (isPermissionMode(config?.permissions)) return config.permissions;
  return 'unrestricted';
}

export function ensureDefaultGlobalConfig() {
  const file = globalConfigFilePath();
  if (fs.existsSync(file)) return { path: file, created: false };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{}\n');
  return { path: file, created: true };
}

export function writeConfigTemplate(targetFile) {
  fs.mkdirSync(path.dirname(targetFile), { recursive: true });
  fs.writeFileSync(targetFile, '{}\n');
  return targetFile;
}

function resolvePriorEffortInput(driver, prior) {
  const priorEffortInherit = prior.effort_inherit ?? (driver.id !== 'agy' && prior.effort == null);
  if (priorEffortInherit) return 'inherit';
  return prior.effort || undefined;
}

export function resolveJobModelAndEffort({ driver, model, effort, config, prior = null }) {
  if (!prior) return driver.resolveConfig({ kind: 'send', model, effort, config });
  const hasModel = model !== undefined;
  const hasEffort = effort !== undefined;
  if (hasModel && hasEffort) return driver.resolveConfig({ kind: 'send', model, effort, config });
  if (!hasModel && !hasEffort) {
    return { model: prior.model ?? null, effort: prior.effort ?? null };
  }
  if (hasModel) {
    return driver.resolveConfig({
      kind: 'send',
      model,
      effort: resolvePriorEffortInput(driver, prior),
      config,
    });
  }
  const priorModelInherit = prior.model_inherit ?? prior.model == null;
  if (priorModelInherit) {
    const modelInput = driver.id === 'agy' ? undefined : 'inherit';
    return driver.resolveConfig({ kind: 'send', model: modelInput, effort, config });
  }
  if (driver.id === 'agy') {
    return driver.resolveConfig({ kind: 'send', model: prior.model, effort, config });
  }
  const effortOnly = driver.resolveConfig({ kind: 'send', model: 'inherit', effort, config });
  return { model: prior.model, effort: effortOnly.effort };
}
