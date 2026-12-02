import { BUILTIN_CONFIG, loadEffectiveConfig } from '../config.mjs';
import { createActivityTracker, createParser, excerpt } from '../observation.mjs';

const VALID_EFFORTS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const FILE_MUTATION_TOOLS = new Set(['edit', 'write']);
const READONLY_TOOLS = 'read,grep,find,ls';

function normalizePiEffort(effort) {
  if (effort == null || effort === '') return null;
  const level = String(effort).trim().toLowerCase();
  if (!level || level === 'inherit') return null;
  if (VALID_EFFORTS.has(level)) return level;
  throw new Error(
    `invalid --effort "${effort}" for pi (expected inherit|${[...VALID_EFFORTS].join('|')})`
  );
}

export function resolvePiModelAndEffort({ kind = 'send', model, effort, config } = {}) {
  const effective = config || loadEffectiveConfig().config;
  const defaults = { ...BUILTIN_CONFIG.defaults.pi, ...effective?.defaults?.pi };
  const mappings = { ...BUILTIN_CONFIG.mappings.pi, ...effective?.mappings?.pi };
  const rawModel = model || (kind === 'ask' ? defaults.askModel : defaults.model);
  const resolvedModel =
    !rawModel || rawModel === 'inherit'
      ? null
      : Object.hasOwn(mappings, rawModel)
        ? mappings[rawModel]
        : rawModel;
  const rawEffort = effort || (kind === 'ask' ? defaults.askEffort : defaults.effort);
  return { model: resolvedModel || null, effort: normalizePiEffort(rawEffort) };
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
  if (stopReason === 'error' || stopReason === 'aborted') {
    return `Pi turn ended with stop reason "${stopReason}".`;
  }
  return null;
}

function projectTool(event, tracker) {
  const { toolCallId: key, toolName: tool, args, result, isError } = event;
  if (event.type === 'tool_execution_start') {
    const file = args?.path;
    const touchedFiles =
      FILE_MUTATION_TOOLS.has(tool) && typeof file === 'string' && file ? [file] : [];
    tracker.upsertActivity({ key, tool, status: 'running', input: args, touchedFiles });
  } else {
    tracker.upsertActivity({
      key,
      tool,
      status: isError ? 'error' : 'done',
      output: textBlocks(result?.content),
    });
  }
}

function createPiStreamSession({ onConversation = () => {} } = {}) {
  const tracker = createActivityTracker();
  let sessionId = null;
  let turn = 0;
  let assistant = null;
  let completed = false;
  let streamError = null;
  let stderrText = '';

  const captureSession = (id) => {
    if (typeof id !== 'string' || !id || id.length > 256 || id === sessionId) return;
    sessionId = id;
    onConversation(id);
  };

  const captureAssistant = (message) => {
    if (message?.role !== 'assistant') return;
    assistant = message;
    tracker.updateText({ key: turn, text: textBlocks(message.content), status: 'done' });
  };

  return {
    warn: tracker.warn,
    snapshot: tracker.snapshot,
    writeStderr(chunk) {
      stderrText = excerpt(stderrText + String(chunk), 2048, true).text;
    },
    acceptEvent(event) {
      tracker.touch();
      switch (event.type) {
        case 'session':
          captureSession(event.id);
          break;
        case 'turn_start':
          turn++;
          break;
        case 'message_update': {
          const update = event.assistantMessageEvent;
          if (update?.type === 'text_delta') {
            tracker.updateText({ key: turn, text: update.delta, delta: true });
          }
          break;
        }
        case 'tool_execution_start':
        case 'tool_execution_end':
          projectTool(event, tracker);
          break;
        case 'message_end':
        case 'turn_end':
          captureAssistant(event.message);
          break;
        case 'agent_end':
          if (Array.isArray(event.messages)) {
            captureAssistant(event.messages.findLast((message) => message?.role === 'assistant'));
          }
          completed = !event.willRetry;
          return completed;
        case 'agent_settled':
          if (event.aborted === true) streamError ||= 'Pi execution was aborted.';
          completed = true;
          return true;
        case 'error':
          streamError ||=
            errorText(event.error) ||
            errorText(event.message) ||
            errorText(event.errorMessage) ||
            'Pi stream error.';
          break;
      }
      return false;
    },
    finalize(exitCode, { hardTimedOut = false } = {}) {
      // Pi can recover from an assistant error in a later turn.
      const stopReason = assistant?.stopReason;
      let failure = streamError || assistantFailure(assistant);
      if (!hardTimedOut && typeof exitCode === 'number' && exitCode !== 0) {
        failure ||= `Pi exited with code ${exitCode}.`;
      }
      if (!completed) failure ||= 'Pi exited without a completion event.';
      if (failure && stderrText.trim()) failure += ` stderr: ${stderrText.trim()}`;
      const native = {
        target: 'pi',
        exit_code: exitCode,
        ...(stopReason ? { stop_reason: excerpt(stopReason, 128).text } : {}),
        ...(failure ? { stream_error: excerpt(failure, 512).text } : {}),
      };
      return {
        payload: failure
          ? null
          : {
              response: textBlocks(assistant?.content),
              conversation_id: sessionId,
              usage: assistant?.usage ?? null,
            },
        streamFailure: failure || null,
        native,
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

  resolveConfig: resolvePiModelAndEffort,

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

  parseForegroundOutput({ stdout, stderr, exitCode }) {
    const session = createPiStreamSession();
    const parser = createParser(session.acceptEvent, session.warn, 64 * 1024 * 1024);
    parser.write(Buffer.from(stdout || ''));
    parser.end();
    if (stderr) session.writeStderr(stderr);
    const { payload, streamFailure, native } = session.finalize(exitCode);
    if (streamFailure) throw Object.assign(new Error(streamFailure), { native });
    return {
      response: payload.response,
      conversationId: payload.conversation_id,
      usage: payload.usage,
      native,
    };
  },

  createStreamSession: createPiStreamSession,
};
