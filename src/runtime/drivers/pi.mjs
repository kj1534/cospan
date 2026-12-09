import { createActivityTracker, excerpt } from '../observation.mjs';
import {
  createSessionCapturer,
  resolveDriverModelAndEffort,
  replayForegroundNdjson,
} from './shared.mjs';
import { createStreamOutcome } from './stream-outcome.mjs';

const VALID_EFFORTS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const FILE_MUTATION_TOOLS = new Set(['edit', 'write']);
const READONLY_TOOLS = 'read,grep,find,ls';
const MISSING_COMPLETION_MESSAGE = 'Pi exited without a completion event.';

export function resolvePiModelAndEffort(options = {}) {
  return resolveDriverModelAndEffort({
    ...options,
    targetId: 'pi',
    defaultSendModel: 'inherit',
    validEfforts: VALID_EFFORTS,
    expectedLabel: `inherit|${[...VALID_EFFORTS].join('|')}`,
  });
}

function textBlocks(content) {
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

function errorText(error) {
  if (typeof error === 'string') return error.trim();
  if (typeof error?.message === 'string') return error.message.trim();
  return '';
}

function assistantFailure(message) {
  const detail = errorText(message?.errorMessage);
  if (detail) return detail;
  const stopReason = message?.stopReason;
  if (stopReason === 'error' || stopReason === 'aborted' || stopReason === 'length') {
    return `Pi turn ended with stop reason "${stopReason}".`;
  }
  return null;
}

function piResultMetadata(message) {
  return typeof message?.stopReason === 'string'
    ? { stop_reason: excerpt(message.stopReason, 128).text }
    : {};
}

function projectTool(event, tracker) {
  const { toolCallId, toolName: tool, args, result, isError } = event;
  const key = toolCallId || tool || 'tool';
  if (event.type === 'tool_execution_start') {
    const file = args?.path;
    const touchedFiles =
      FILE_MUTATION_TOOLS.has(tool) && typeof file === 'string' && file ? [file] : [];
    tracker.upsertActivity({ key, tool, status: 'running', input: args, touchedFiles });
    return;
  }
  tracker.upsertActivity({
    key,
    tool,
    status: isError ? 'error' : 'done',
    output: textBlocks(result?.content),
  });
}

function streamErrorText(event) {
  return (
    errorText(event.error) ||
    errorText(event.message) ||
    errorText(event.errorMessage) ||
    'Pi stream error.'
  );
}

function compactionFailure(event) {
  return event.aborted === true
    ? 'Pi execution was aborted.'
    : errorText(event.errorMessage || event.error);
}

function createPiEventHandlers({ tracker, session, outcome, state, captureAssistant, settle }) {
  const resetCompaction = () => {
    state.compactionError = null;
    outcome.resetCompletion();
  };
  const applyCompactionEnd = (event) => {
    const failure = compactionFailure(event);
    if (failure) state.compactionError = failure;
    else if (!event.willRetry) state.compactionError = null;
  };
  return {
    session: (event) => session.capture(event.id),
    turn_start: () => {
      state.turn++;
      resetCompaction();
    },
    message_update: (event) => {
      const update = event.assistantMessageEvent;
      if (update?.type !== 'text_delta') return;
      outcome.setCandidateReply(update.delta, { append: true });
      tracker.updateText({ key: state.turn, text: update.delta, delta: true });
    },
    tool_execution_start: (event) => projectTool(event, tracker),
    tool_execution_end: (event) => projectTool(event, tracker),
    message_end: (event) => captureAssistant(event.message),
    turn_end: (event) => captureAssistant(event.message),
    agent_end: (event) => {
      if (Array.isArray(event.messages)) {
        captureAssistant(event.messages.findLast((message) => message?.role === 'assistant'));
      }
      // Keep the outcome open: Pi may compact, recover, or run queued work before settling.
      if (state.assistant && !assistantFailure(state.assistant)) {
        outcome.setCandidateReply(textBlocks(state.assistant.content));
      }
    },
    agent_settled: (event) => {
      if (event.aborted === true) return settle('Pi execution was aborted.');
      const assistantErr = assistantFailure(state.assistant);
      if (assistantErr) return settle(state.compactionError || assistantErr);
      if (state.compactionError) {
        if (!state.assistant) return settle(state.compactionError || 'Pi turn failed.');
        // The answer already completed; a failed post-turn compaction must not discard it.
        tracker.warn(`Post-turn compaction failed: ${state.compactionError}`);
      }
      return settle(null);
    },
    auto_compaction_start: resetCompaction,
    compaction_start: resetCompaction,
    auto_compaction_end: applyCompactionEnd,
    compaction_end: applyCompactionEnd,
    error: (event) => outcome.markTerminalFailure(streamErrorText(event), 'Pi stream error.'),
  };
}

/**
 * Pi auto-retries failed provider turns (`agent_end.willRetry === true`), and 1.7.0 may run
 * auto-compaction, overflow recovery, or queued work after a non-retrying `agent_end`. Completion
 * and terminal failures are therefore only decided once `agent_settled` arrives; `agent_end`
 * merely records the latest assistant message (and a non-error candidate reply) for that
 * settlement decision.
 */
function createPiStreamSession({ onConversation = () => {} } = {}) {
  const tracker = createActivityTracker();
  const session = createSessionCapturer(onConversation);
  const outcome = createStreamOutcome({
    target: 'pi',
    displayName: 'Pi',
    tracker,
    defaultFailureMessage: 'Pi turn failed.',
  });
  const state = { turn: 0, assistant: null, compactionError: null };

  const captureAssistant = (message) => {
    if (message?.role !== 'assistant') return;
    state.assistant = message;
    tracker.updateText({ key: state.turn, text: textBlocks(message.content), status: 'done' });
  };

  const settle = (failure) => {
    if (failure) {
      outcome.markTerminalFailure(failure, 'Pi turn failed.');
      return true;
    }
    outcome.confirmCompletion({
      reply: textBlocks(state.assistant?.content),
      usage: state.assistant?.usage ?? null,
      conversationId: session.id,
    });
    return true;
  };

  const handlers = createPiEventHandlers({
    tracker,
    session,
    outcome,
    state,
    captureAssistant,
    settle,
  });

  return {
    warn: tracker.warn,
    snapshot: tracker.snapshot,
    writeStderr: outcome.noteStderr,
    acceptEvent(event) {
      tracker.touch();
      return Boolean(handlers[event.type]?.(event));
    },
    finalize(exitOrCtx = null, extraNative = {}) {
      const result = outcome.finalize(exitOrCtx, {
        ...piResultMetadata(state.assistant),
        ...extraNative,
      });
      if (result.reason !== 'missing_result') return result;
      return {
        ...result,
        ok: false,
        reason: 'target_error',
        payload: null,
        streamFailure: MISSING_COMPLETION_MESSAGE,
        native: {
          ...result.native,
          stream_error: excerpt(MISSING_COMPLETION_MESSAGE, 512).text,
        },
      };
    },
  };
}

export const piDriver = {
  id: 'pi',
  supportsNoTools: true,
  displayName: 'Pi Coding Agent',
  installHint:
    'Pi Coding Agent was not found. Install `@earendil-works/pi-coding-agent` ' +
    'and verify with `pi --version`.',

  humanResumeCommand(conversationId) {
    return conversationId ? `pi --session ${conversationId}` : null;
  },

  resolveConfig({ kind = 'send', model, effort, config } = {}) {
    return resolvePiModelAndEffort({ kind, model, effort, config });
  },

  buildInvocation({
    kind = 'send',
    prompt,
    model,
    effort,
    workspace,
    readonly = false,
    noTools = false,
    conversationId = null,
  }) {
    const args = ['--mode', 'json', '-p'];
    if (kind === 'ask') args.push('--no-session');
    else if (conversationId) args.push('--session', conversationId);
    if (noTools) args.push('--no-tools', '--no-mcp');
    else if (kind === 'ask' || readonly) args.push('--tools', READONLY_TOOLS, '--no-mcp');
    if (model) args.push('--model', model);
    if (effort) args.push('--thinking', effort);
    return { args, stdinText: prompt, cwd: workspace };
  },

  parseForegroundOutput(options) {
    return replayForegroundNdjson({ ...options, driver: piDriver });
  },

  createStreamSession: createPiStreamSession,
};
