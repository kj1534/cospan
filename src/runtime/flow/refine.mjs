import { excerpt } from '../observation.mjs';
import { collectGitManifest } from './git-delta.mjs';
import {
  assertFlowAdmissionOpen,
  ensureFlowContext,
  isAgentPreset,
  publishFlowStage,
  runAgentTurn,
} from './runtime.mjs';
import { createStageGroupId, recordTraceStep } from './trace.mjs';
import { evalStageName, fixStageName } from './trace-render.mjs';

const REFINABLE_SESSION_KINDS = new Set(['agent', 'orchestrate', 'refine']);
const VALID_VERDICTS = new Set(['pass', 'revise', 'blocked']);
const MAX_AUTHOR_SUMMARY_BYTES = 4 * 1024;
const MAX_FALLBACK_SUMMARY_BYTES = 160;
const ERROR_PREVIEW_CHARS = 120;

const REFINE_VERDICT_SCHEMA = {
  type: 'object',
  required: ['verdict', 'summary'],
  properties: {
    verdict: { type: 'string', enum: ['pass', 'revise', 'blocked'] },
    summary: { type: 'string' },
    feedback: { type: 'string' },
  },
};

function validateRefineInputs(session, evaluator, maxRounds) {
  if (!session || typeof session !== 'object') {
    throw new Error('refine(session, options) requires a Session handle.');
  }
  if (session.kind === 'synthesize') {
    throw new Error(
      'refine() requires a Session handle from agent.run(), orchestrate(), or refine(), ' +
        'not a synthesize() result.'
    );
  }
  if (!REFINABLE_SESSION_KINDS.has(session.kind) || typeof session.continue !== 'function') {
    throw new Error(
      'refine() requires the Session returned by awaiting agent.run(), orchestrate(), or refine().'
    );
  }
  if (typeof evaluator === 'string') {
    throw new Error(
      'refine() expected an agent(...) preset or function for `evaluator`, not a string ' +
        '(pass static rules via `agent(..., { instructions })` or `criteria`).'
    );
  }
  if (!isAgentPreset(evaluator) && typeof evaluator !== 'function') {
    throw new Error('refine() requires `evaluator` to be an agent(...) preset or JS function.');
  }
  if (!Number.isInteger(maxRounds) || maxRounds < 0) {
    throw new Error('refine() `maxRounds` must be a non-negative integer (`>= 0`).');
  }
  if (maxRounds > 0 && !session.sessionId) {
    throw new Error(
      `refine() with maxRounds=${maxRounds} requires a resumable Session (missing sessionId); ` +
        `use maxRounds: 0 for one-shot evaluation.`
    );
  }
}

function normalizeEvalVerdict(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(
      'refine() evaluator must return { pass, summary?, feedback? } or ' +
        '{ verdict, summary?, feedback? }.'
    );
  }
  let verdict;
  if (typeof raw.verdict === 'string') {
    if (!VALID_VERDICTS.has(raw.verdict)) {
      throw new Error(`refine() evaluator returned invalid verdict "${raw.verdict}".`);
    }
    verdict = raw.verdict;
  } else if (typeof raw.pass === 'boolean') {
    verdict = raw.pass ? 'pass' : 'revise';
  } else {
    throw new Error(
      'refine() evaluator must include boolean `pass` or `verdict` ("pass"|"revise"|"blocked").'
    );
  }
  const feedback = typeof raw.feedback === 'string' ? raw.feedback.trim() : '';
  const explicitSummary = typeof raw.summary === 'string' ? raw.summary.trim() : '';
  const firstLine = feedback
    ? excerpt(feedback.split(/\r?\n/u)[0], MAX_FALLBACK_SUMMARY_BYTES).text
    : '';
  const fallback =
    verdict === 'pass'
      ? 'Passed'
      : firstLine || (verdict === 'blocked' ? 'Blocked' : 'Revision requested');
  return { verdict, summary: explicitSummary || fallback, feedback };
}

function renderManifestSection(session, manifest, workCwd, isConfirm) {
  const baseHead = manifest.baseHead || session.baseHead || null;
  const diffRef = baseHead || 'HEAD';
  const statusLines =
    manifest.statusShort ||
    (session.touchedFiles?.length
      ? session.touchedFiles.map((f) => `M ${f}`).join('\n')
      : '(none)');
  const statSection = manifest.diffStat ? `\n\n### Diff Stat\n${manifest.diffStat}` : '';
  const authorText = excerpt(session.text || '', MAX_AUTHOR_SUMMARY_BYTES).text || '(empty)';
  const heading = isConfirm
    ? '## Workspace Status (L0 Manifest)'
    : '## Progressive Inspection (L0 Manifest)';
  const reportTitle = isConfirm ? '## Author Fix Report' : '## Author Summary';
  return (
    `${heading}\n` +
    `- Workspace: ${workCwd}\n` +
    `- Base Commit: ${baseHead || '(none)'}\n\n` +
    `### Touched / Status\n${statusLines}${statSection}\n\n` +
    `Inspect actual changes on demand rather than guessing from summaries:\n` +
    `- Tracked diffs: \`git diff ${diffRef} -- <file>\`\n` +
    `- Untracked / new files: read the file directly from the workspace\n\n` +
    `${reportTitle}\n${authorText}`
  );
}

function buildLlmEvalPrompt({
  session,
  manifest,
  workCwd,
  criteria,
  round,
  maxRounds,
  canResumeEval,
  priorEval,
}) {
  const cleanCriteria = String(criteria || '').trim();
  const criteriaBlock = cleanCriteria ? `\n\n## Criteria\n${cleanCriteria}` : '';
  const isConfirm = round > 0;
  let header;
  if (!isConfirm) {
    header =
      `[Refine Evaluation — Initial Check (up to ${maxRounds} fix round(s) available)]\n` +
      `Evaluate the work below against the criteria.\n` +
      `Return \`verdict: "pass"\` if ready, \`"revise"\` with concise actionable \`feedback\` ` +
      `if concrete defects remain, or \`"blocked"\` ONLY for true P0 blockers (broken core ` +
      `invariant, security/data-loss hazard, or missing human decision/credentials) that must ` +
      `halt the pipeline.${criteriaBlock}`;
  } else {
    const priorBlock = !canResumeEval
      ? `${criteriaBlock}\n\n## Prior Findings\n${priorEval.feedback || priorEval.summary}`
      : '';
    header =
      `[Refine Evaluation — Confirmation Check ${round}/${maxRounds}]\n` +
      `Verify whether prior findings were resolved without introducing regressions.\n` +
      `Return \`"pass"\`, \`"revise"\` (only for remaining or new concrete issues), ` +
      `or \`"blocked"\` (true P0 blockers only).${priorBlock}`;
  }

  const hasFiles = manifest.files.length > 0 || (session.touchedFiles?.length ?? 0) > 0;
  if (!hasFiles) {
    const label = isConfirm ? '## Revised Deliverable' : '## Deliverable';
    return `${header}\n\n${label}\n${session.text || '(empty)'}`;
  }
  return `${header}\n\n${renderManifestSection(session, manifest, workCwd, isConfirm)}`;
}

async function runLlmEvaluation(params) {
  const { evaluator, evalState, round, stage, groupId, workCwd, originBaseline } = params;
  const canResumeEval = round > 0 && Boolean(evalState.turn?.sessionId);
  const manifest = collectGitManifest(workCwd, originBaseline);
  const prompt = buildLlmEvalPrompt({ ...params, manifest, canResumeEval });
  const turnOpts = {
    cwd: workCwd,
    ...(evaluator.noTools ? { noTools: true } : { readonly: true }),
    schema: REFINE_VERDICT_SCHEMA,
    stage: evalStageName(stage, round),
    groupId,
    role: 'evaluator',
  };
  const nextTurn = canResumeEval
    ? await evalState.turn.continue(prompt, turnOpts)
    : await runAgentTurn(evaluator, prompt, turnOpts);
  evalState.turn = nextTurn;
  return {
    round,
    ...normalizeEvalVerdict(nextTurn.data),
    ...(nextTurn.jobId ? { jobId: nextTurn.jobId } : {}),
  };
}

async function runJsEvaluation({ evaluator, session, round, stage, groupId, criteria }) {
  const ctx = ensureFlowContext();
  assertFlowAdmissionOpen(ctx);
  const evalStage = evalStageName(stage, round);
  const stepLabel = `${evalStage}:evaluator`;
  publishFlowStage(ctx, { phase: evalStage, stepLabel, status: 'running' });
  const startedAt = new Date().toISOString();
  const t0 = Date.now();
  let normalized;
  try {
    normalized = normalizeEvalVerdict(await evaluator(session, { round, stage, criteria }));
  } catch (err) {
    recordTraceStep(ctx, {
      stage: evalStage,
      groupId,
      role: 'evaluator',
      target: 'js',
      model: 'fn',
      status: 'error',
      startedAt,
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - t0,
      summary: excerpt(err.message || 'JS evaluator failed', ERROR_PREVIEW_CHARS).text,
    });
    throw err;
  }
  recordTraceStep(ctx, {
    stage: evalStage,
    groupId,
    role: 'evaluator',
    target: 'js',
    model: 'fn',
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - t0,
    verdict: normalized.verdict,
    summary: normalized.summary,
  });
  publishFlowStage(ctx, {
    phase: evalStage,
    stepLabel,
    status: 'done',
    text: `${normalized.verdict}: ${normalized.summary}`,
  });
  return { round, ...normalized };
}

function buildRefineResult(finalSession, finalEval, rounds, evaluations) {
  return {
    ...finalSession,
    kind: 'refine',
    passed: finalEval.verdict === 'pass',
    blocked: finalEval.verdict === 'blocked',
    verdict: finalEval.verdict,
    rounds,
    summary: finalEval.summary,
    feedback: finalEval.feedback,
    evaluations,
  };
}

export async function refine(session, opts = {}) {
  if (!opts || typeof opts !== 'object' || Array.isArray(opts)) {
    throw new Error('refine(session, options) expects an options object as the second argument.');
  }
  const { evaluator, criteria = '', maxRounds = 2, stage = 'refine' } = opts;
  validateRefineInputs(session, evaluator, maxRounds);

  let currentSession = session;
  const groupId = createStageGroupId(stage);
  const workCwd = currentSession.cwd || ensureFlowContext().cwd;
  const isLlm = isAgentPreset(evaluator);
  const evalState = { turn: null };
  const evaluations = [];
  const originBaseline = currentSession.baseBaseline || {
    head: currentSession.baseHead,
    statusMap: null,
  };

  const runEval = (round, priorEval) =>
    (isLlm ? runLlmEvaluation : runJsEvaluation)({
      evaluator,
      session: currentSession,
      evalState,
      round,
      maxRounds,
      criteria,
      stage,
      groupId,
      workCwd,
      originBaseline,
      priorEval,
    });

  let lastEval = await runEval(0, null);
  evaluations.push(lastEval);
  if (lastEval.verdict === 'pass' || lastEval.verdict === 'blocked' || maxRounds === 0) {
    return buildRefineResult(currentSession, lastEval, 0, evaluations);
  }

  for (let round = 1; round <= maxRounds; round++) {
    const reworkPrompt =
      `[Refine Round ${round}/${maxRounds} — Revision Requested]\n` +
      `Summary: ${lastEval.summary}\n\n` +
      `Address the following evaluation feedback, verify locally, and report what changed:\n` +
      `${lastEval.feedback || lastEval.summary}`;
    currentSession = await currentSession.continue(reworkPrompt, {
      stage: fixStageName(stage, round),
      groupId,
    });
    lastEval = await runEval(round, lastEval);
    evaluations.push(lastEval);
    if (lastEval.verdict === 'pass' || lastEval.verdict === 'blocked') {
      return buildRefineResult(currentSession, lastEval, round, evaluations);
    }
  }
  return buildRefineResult(currentSession, lastEval, maxRounds, evaluations);
}
