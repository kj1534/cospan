import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DEFAULT_SEND_TIMEOUT, durationToMs, parseValidSendTimeout } from '../jobs/contract.mjs';
import { assertNoToolsSupported, getDriver } from '../drivers/index.mjs';
import { cliCommandPrefix, resolveCospanBinPath } from '../targets/package-bin.mjs';
import { workspaceStateDir } from '../jobs/store.mjs';
import { processIdentity } from '../jobs/process-tree.mjs';
import {
  assertFlowAdmissionOpen,
  ensureFlowContext,
  isAgentPreset,
  publishFlowStage,
  requireNonEmptyPrompt,
  resolveTurnAccess,
  runAgentTurn,
} from './runtime.mjs';
import { validateSchemaDefinition } from './schema.mjs';
import { createStageGroupId } from './trace.mjs';

export { isAgentPreset } from './runtime.mjs';
export { refine } from './refine.mjs';

const WORKER_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/u;
const ROSTER_ID_CHARS = 8;
const PROPOSAL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

// Prompt-level coordination suggestions injected into `orchestrate()` lead (not runtime-enforced).
const ISOLATION_PROMPT_SUGGESTIONS = {
  auto:
    'Suggested workspace policy (auto — prompt guidance): Default to dispatching workers ' +
    'directly in the current workspace for read-only tasks, sequential tasks, or parallel ' +
    'edits touching disjoint files/directories (instruct workers not to run git ' +
    'commit/checkout/reset). Only create temporary `git worktree` directories when parallel ' +
    'writable workers must modify overlapping files or run conflicting full-repo builds; if ' +
    'you create worktrees, merge verified changes back into the current branch and run ' +
    '`git worktree remove` before finishing.',
  shared:
    'Suggested workspace policy (shared — prompt guidance): Run all workers directly in the ' +
    'current workspace directory. Partition file ownership across workers to avoid edit ' +
    'collisions and avoid creating git worktrees.',
  worktree:
    'Suggested workspace policy (worktree — prompt guidance): Isolate each parallel writable ' +
    'worker in its own temporary `git worktree`, verify its changes, merge them back into ' +
    'the current branch, and remove temporary worktrees before finishing.',
};

// --- 1. agent() ---

function parseAgentSpec(spec, options) {
  if (typeof spec !== 'string' || !spec.trim()) {
    throw new Error('agent(spec, options) requires `<harness>/<model-id>` or `<harness>`.');
  }
  const raw = spec.trim();
  const slashIdx = raw.indexOf('/');
  if (slashIdx === -1) return { target: raw, model: options.model };

  const target = raw.slice(0, slashIdx).trim();
  const specModel = raw.slice(slashIdx + 1).trim();
  if (!specModel) {
    throw new Error(`Invalid agent spec "${raw}": expected "<harness>/<model-id>".`);
  }
  if (options.model !== undefined && options.model !== specModel) {
    throw new Error(`Conflicting model in agent("${raw}") vs options.model ("${options.model}").`);
  }
  return { target, model: specModel };
}

export function agent(spec, options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('agent(spec, options) expects an options object.');
  }
  const { target, model } = parseAgentSpec(spec, options);
  const driver = getDriver(target);
  const access = resolveTurnAccess({
    noTools: options.noTools,
    readonly: Boolean(options.readonly),
  });
  assertNoToolsSupported(driver, access.noTools);
  const validatedTimeout =
    options.timeout !== undefined && options.timeout !== null
      ? parseValidSendTimeout(options.timeout)
      : undefined;
  const schema = options.schema !== undefined ? options.schema : null;
  validateSchemaDefinition(schema);
  const preset = (prompt, callOpts = {}) => runAgentTurn(preset, prompt, callOpts);
  Object.defineProperties(preset, {
    isCospanAgent: { value: true, enumerable: true },
    run: { value: preset, enumerable: true },
    target: { value: driver.id, enumerable: true },
    model: { value: model, enumerable: true },
    effort: { value: options.effort, enumerable: true },
    account: { value: options.account, enumerable: true },
    readonly: { value: access.readonly, enumerable: true },
    noTools: { value: access.noTools, enumerable: true },
    timeout: { value: validatedTimeout, enumerable: true },
    cwd: { value: options.cwd || null, enumerable: true },
    instructions: { value: options.instructions || '', enumerable: true },
    description: {
      value: options.description ? String(options.description).trim() : '',
      enumerable: true,
    },
    schema: { value: schema, enumerable: true },
    role: { value: options.role || null, enumerable: true },
  });
  return Object.freeze(preset);
}

// --- 2. synthesize() ---

function validateSynthesizeInputs(prompt, opts) {
  requireNonEmptyPrompt(prompt, 'synthesize(prompt, options) prompt');
  if (!opts || typeof opts !== 'object' || Array.isArray(opts)) {
    throw new Error('synthesize(prompt, options) expects an options object.');
  }
  const { agents, synthesizer } = opts;
  if (!Array.isArray(agents) || agents.length === 0) {
    throw new Error('synthesize() requires a non-empty `agents` array of agent(...) presets.');
  }
  if (!agents.every(isAgentPreset)) {
    throw new Error('synthesize() `agents` only accepts agent(...) presets.');
  }
  if (!isAgentPreset(synthesizer)) {
    throw new Error('synthesize() requires a `synthesizer` agent(...) preset.');
  }
}

function buildSynthesisPrompt(prompt, proposals) {
  const blocks = proposals.map((p, idx) => {
    const letter = PROPOSAL_ALPHABET[idx % PROPOSAL_ALPHABET.length];
    const label = idx >= PROPOSAL_ALPHABET.length ? `${letter}${idx}` : letter;
    return `### Proposal ${label}\n${p.text}`;
  });
  return (
    `You are synthesizing ${proposals.length} independent blind analyses for the task below.\n` +
    `Align genuine consensus, surface concrete trade-offs or disagreements without papering ` +
    `over them, and produce a clear, actionable synthesis.\n\n` +
    `## Original Prompt\n${prompt.trim()}\n\n` +
    `## Blind Proposals\n\n${blocks.join('\n\n---\n\n')}`
  );
}

export async function synthesize(prompt, opts = {}) {
  validateSynthesizeInputs(prompt, opts);
  const { agents, synthesizer, stage = 'synthesize' } = opts;
  const groupId = createStageGroupId(stage);
  const ctx = ensureFlowContext();
  publishFlowStage(ctx, { phase: stage, stepLabel: `${stage}:analyze`, status: 'running' });

  const groupAbort = new AbortController();
  let firstErr = null;
  const settled = await Promise.allSettled(
    agents.map((member, i) =>
      runAgentTurn(member, prompt, {
        ...(member.noTools ? { noTools: true } : { readonly: true }),
        schema: null,
        stage,
        groupId,
        role: member.role || `analyst-${i + 1}`,
        signal: groupAbort.signal,
      }).catch((err) => {
        if (!firstErr) firstErr = err;
        groupAbort.abort();
        throw err;
      })
    )
  );
  if (firstErr) throw firstErr;
  const proposals = settled.map((s) => s.value);

  const synthPrompt = buildSynthesisPrompt(prompt, proposals);
  const synthTurn = await runAgentTurn(synthesizer, synthPrompt, {
    ...(synthesizer.noTools ? { noTools: true } : { readonly: true }),
    stage,
    groupId,
    role: 'synthesizer',
  });
  return {
    kind: 'synthesize',
    text: synthTurn.text,
    data: synthTurn.data,
    proposals,
    synthesizer: synthTurn,
  };
}

// --- 3. orchestrate() ---

function buildWorkerRosterSpec(name, rawDef) {
  if (!WORKER_NAME_RE.test(name)) {
    throw new Error(`Invalid orchestrate worker name "${name}".`);
  }
  const preset = isAgentPreset(rawDef) ? rawDef : rawDef?.agent;
  if (!isAgentPreset(preset)) {
    throw new Error(
      `orchestrate() worker "${name}" must be an agent(...) preset or { agent, description }.`
    );
  }
  if (preset.schema) {
    throw new Error(
      `orchestrate() worker "${name}" cannot set \`schema\`; validate structured output on lead.`
    );
  }
  const inlineDesc = !isAgentPreset(rawDef) && rawDef.description ? String(rawDef.description) : '';
  return {
    name,
    target: preset.target,
    model: preset.model ?? null,
    effort: preset.effort ?? null,
    ...(preset.account !== undefined ? { account: preset.account } : {}),
    readonly: Boolean(preset.readonly),
    noTools: Boolean(preset.noTools),
    timeout: preset.timeout || null,
    instructions: preset.instructions || '',
    description: (inlineDesc || preset.description || preset.role || '').trim(),
  };
}

function normalizeOrchestrateWorkers(workers) {
  if (!workers || typeof workers !== 'object' || Array.isArray(workers)) {
    throw new Error(
      'orchestrate() requires `workers: { <name>: agent(...) | { agent, description } }`.'
    );
  }
  const entries = Object.entries(workers);
  if (entries.length === 0) throw new Error('orchestrate() `workers` cannot be empty.');
  const map = {};
  for (const [name, val] of entries) map[name] = buildWorkerRosterSpec(name, val);
  return map;
}

function formatTableCell(text) {
  return String(text || '-')
    .replace(/\s+/gu, ' ')
    .replace(/\|/gu, '\\|')
    .trim();
}

function resolveOrchestrateWaitTimeout(workerMap) {
  let best = null;
  let bestMs = 0;
  for (const w of Object.values(workerMap)) {
    const effective = w.timeout || DEFAULT_SEND_TIMEOUT;
    const ms = durationToMs(effective);
    if (Number.isFinite(ms) && ms > bestMs) {
      bestMs = ms;
      best = effective;
    }
  }
  return best || DEFAULT_SEND_TIMEOUT;
}

function buildOrchestrateLeadPrompt(prompt, workerMap, isolation) {
  const cmd = cliCommandPrefix(resolveCospanBinPath());
  const waitTimeout = resolveOrchestrateWaitTimeout(workerMap);
  const rows = Object.values(workerMap).map((w) => {
    const mode = w.noTools ? 'no-tools' : w.readonly ? 'readonly' : 'writable';
    const modelTag = w.model ? `${w.target}/${w.model}` : w.target;
    const suitedFor = formatTableCell(w.description || 'General subtask execution');
    return `| \`${w.name}\` | \`${modelTag}\` | ${mode} | ${suitedFor} |`;
  });
  return (
    `[cospan-flow orchestrate]\n` +
    `You are the lead orchestrator. Inspect the codebase and task first, dynamically decide ` +
    `how many subtasks are warranted (do not over-split trivial work; fan out N parallel ` +
    `workers when genuinely independent), verify integrated results, and summarize.\n\n` +
    `## Worker Selection Table (each template may be spawned 0..N times concurrently)\n` +
    `| Worker | Model | Access | Best suited for |\n` +
    `| --- | --- | --- | --- |\n` +
    `${rows.join('\n')}\n\n` +
    `## Dispatch & Batch Collection Commands\n` +
    `- Spawn a worker instance (prefer \`--prompt-file <path>\` for multi-line subtask specs, ` +
    `or \`--prompt "<short>"\`): ` +
    `\`${cmd} flow spawn <worker-name> --prompt "<subtask>"\` (prints \`job_id\` immediately)\n` +
    `- Collect 1 or many parallel workers in ONE call: ` +
    `\`${cmd} wait <job-id-1> [<job-id-2> ...] --timeout ${waitTimeout}\`\n` +
    `- Continue a worker session: \`${cmd} continue --id <job-id> --prompt "<delta>"\`\n\n` +
    `## Coordination Suggestions\n` +
    `- ${ISOLATION_PROMPT_SUGGESTIONS[isolation]}\n\n` +
    `## Stage Task\n${prompt.trim()}`
  );
}

export async function orchestrate(prompt, opts = {}) {
  requireNonEmptyPrompt(prompt, 'orchestrate(prompt, options) prompt');
  if (!opts || typeof opts !== 'object' || Array.isArray(opts)) {
    throw new Error('orchestrate(prompt, options) expects an options object.');
  }
  const { lead, workers, isolation = 'auto', stage = 'orchestrate' } = opts;
  if (!isAgentPreset(lead)) {
    throw new Error('orchestrate() requires a `lead` agent(...) preset.');
  }
  if (!Object.hasOwn(ISOLATION_PROMPT_SUGGESTIONS, isolation)) {
    throw new Error(
      `Invalid orchestrate isolation "${isolation}" (expected auto|shared|worktree).`
    );
  }
  const workerMap = normalizeOrchestrateWorkers(workers);
  const ctx = ensureFlowContext();
  assertFlowAdmissionOpen(ctx);
  const jobsDir = path.join(workspaceStateDir(ctx.root), 'jobs');
  const prefix = ctx.flowId || 'flow-adhoc';
  const rosterFile = path.join(
    jobsDir,
    `${prefix}-${randomUUID().slice(0, ROSTER_ID_CHARS)}.roster.json`
  );
  const ownerPid = ctx.ownerPid ?? process.pid;
  const ownerIdentity = ctx.ownerIdentity ?? processIdentity(ownerPid);
  fs.writeFileSync(
    rosterFile,
    JSON.stringify(
      {
        flow_id: ctx.flowId,
        repo_root: ctx.root,
        stage,
        isolation,
        permissions: ctx.permissions || null,
        explicit_config_path: ctx.configPath || null,
        owner_pid: ownerPid,
        owner_identity: ownerIdentity,
        workers: workerMap,
      },
      null,
      2
    ) + '\n'
  );
  ctx.rosterFiles?.add(rosterFile);

  const leadPrompt = buildOrchestrateLeadPrompt(prompt, workerMap, isolation);
  const rosterEnv = { COSPAN_FLOW_ROSTER: rosterFile };
  return runAgentTurn(lead, leadPrompt, {
    stage,
    groupId: createStageGroupId(stage),
    role: 'lead',
    resultKind: 'orchestrate',
    stickyEnv: rosterEnv,
  });
}
