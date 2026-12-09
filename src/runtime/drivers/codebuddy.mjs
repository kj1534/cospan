import { createActivityTracker, excerpt } from '../observation.mjs';
import { createSessionCapturer, resolveDriverModelAndEffort } from './shared.mjs';
import { assertForegroundExitOk, createStreamOutcome } from './stream-outcome.mjs';

const VALID_EFFORTS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const FILE_MUTATION_TOOLS = new Set(['edit', 'write', 'multiedit', 'notebookedit']);
const READONLY_TOOLS = 'Read,Glob,Grep';
const MCP_LOCKDOWN_FLAG = '--strict-mcp-config';
const MISSING_RESULT_MESSAGE = 'CodeBuddy exited without a result event.';

export function resolveCodebuddyModelAndEffort(options = {}) {
  return resolveDriverModelAndEffort({
    ...options,
    targetId: 'codebuddy',
    defaultSendModel: 'inherit',
    defaultSendEffort: 'high',
    defaultAskEffort: 'low',
    validEfforts: VALID_EFFORTS,
    expectedLabel: 'minimal|low|medium|high|xhigh|max',
  });
}

function buildCodebuddyPermissionFlags({ readonly, permissions }) {
  if (permissions !== 'restricted') return ['--dangerously-skip-permissions'];
  return ['--permission-mode', readonly ? 'dontAsk' : 'acceptEdits'];
}

function buildCodebuddyToolFlags({ readonly, noTools }) {
  if (noTools) return ['--tools', '', MCP_LOCKDOWN_FLAG];
  if (readonly) return ['--tools', READONLY_TOOLS, MCP_LOCKDOWN_FLAG];
  return [];
}

function extractTouchedFilesFromToolUse(toolName, input) {
  if (
    !FILE_MUTATION_TOOLS.has(String(toolName || '').toLowerCase()) ||
    !input ||
    typeof input !== 'object'
  ) {
    return [];
  }
  const candidate = input.file_path || input.notebook_path || input.path;
  return typeof candidate === 'string' && candidate ? [candidate] : [];
}

function errorText(value) {
  if (typeof value === 'string') return value.trim();
  if (Array.isArray(value)) return value.map(errorText).filter(Boolean).join('; ');
  if (value && typeof value === 'object') {
    return errorText(value.message || value.details || value.error) || JSON.stringify(value);
  }
  return '';
}

function extractCodebuddyErrorMessage(obj, fallback = 'CodeBuddy execution failed.') {
  return (
    [obj?.errors, obj?.errors_info, obj?.error, obj?.message, obj?.result]
      .map(errorText)
      .find(Boolean) || fallback
  );
}

function isCodebuddyErrorResult(obj) {
  return (
    obj?.is_error === true ||
    obj?.type === 'error' ||
    (typeof obj?.subtype === 'string' && obj.subtype.startsWith('error')) ||
    [obj?.errors, obj?.errors_info, obj?.error].some((value) => Boolean(errorText(value)))
  );
}

function isFailureEvent(item) {
  return item?.type === 'error' || (item?.type === 'result' && isCodebuddyErrorResult(item));
}

// The stream never clears an error after a later non-error `result`, so any
// error-flagged event wins over an earlier or later successful result.
function pickResult(parsed) {
  if (!Array.isArray(parsed)) return parsed;
  return (
    parsed.find(isFailureEvent) ||
    parsed.findLast((item) => item?.type === 'result') ||
    parsed.at(-1) ||
    null
  );
}

function pushParsedLine(events, line) {
  try {
    const value = JSON.parse(line);
    if (Array.isArray(value)) events.push(...value);
    else if (value && typeof value === 'object') events.push(value);
  } catch {}
}

function parseCodebuddyJsonStdout(stdout) {
  const trimmed = (stdout || '').trim();
  if (!trimmed) return null;
  try {
    return pickResult(JSON.parse(trimmed));
  } catch {}
  const events = [];
  for (const line of trimmed.split(/\r?\n/)) pushParsedLine(events, line);
  return pickResult(events);
}

function withStderrDetail(message, stderrText) {
  const detail = (stderrText || '').trim();
  return detail ? `${message} stderr: ${excerpt(detail, 512).text}` : message;
}

function codebuddyResultMetadata(resultEvent) {
  return {
    ...(typeof resultEvent?.subtype === 'string'
      ? { subtype: excerpt(resultEvent.subtype, 128).text }
      : {}),
    ...(typeof resultEvent?.total_cost_usd === 'number'
      ? { total_cost_usd: resultEvent.total_cost_usd }
      : {}),
  };
}

function formatCodebuddyNative(resultEvent, exitCode, signal = null) {
  return {
    target: 'codebuddy',
    exit_code: exitCode,
    ...(signal ? { signal } : {}),
    ...codebuddyResultMetadata(resultEvent),
  };
}

function projectAssistantBlocks(blocks, ctx) {
  if (!Array.isArray(blocks)) return;
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string') {
      ctx.outcome.setCandidateReply(block.text);
      ctx.tracker.updateText({
        key: `${ctx.session.id || 'codebuddy'}:text`,
        text: block.text,
        delta: false,
      });
    } else if (block.type === 'tool_use') {
      const id = block.id || `tool_${Date.now()}`;
      const name = block.name || 'tool';
      ctx.toolNames.set(id, name);
      ctx.tracker.upsertActivity({
        key: id,
        tool: name,
        status: 'running',
        input: block.input,
        touchedFiles: extractTouchedFilesFromToolUse(name, block.input),
      });
    }
  }
}

function projectUserToolResults(blocks, ctx) {
  if (!Array.isArray(blocks)) return;
  for (const block of blocks) {
    if (block?.type !== 'tool_result') continue;
    const id = block.tool_use_id || 'tool_result';
    const tool = ctx.toolNames.get(id) || 'tool';
    ctx.tracker.upsertActivity({
      key: id,
      tool,
      status: block.is_error ? 'error' : 'done',
      output: Array.isArray(block.content)
        ? block.content
            .filter((item) => item?.type === 'text')
            .map((item) => item.text)
            .join('\n')
        : block.content,
    });
  }
}

function createCodebuddyStreamSession({ onConversation = () => {} } = {}) {
  const tracker = createActivityTracker();
  const session = createSessionCapturer(onConversation);
  const outcome = createStreamOutcome({
    target: 'codebuddy',
    displayName: 'CodeBuddy',
    tracker,
    defaultFailureMessage: 'CodeBuddy execution failed.',
  });
  const projCtx = { tracker, toolNames: new Map(), session, outcome };
  let resultEvent = null;

  return {
    warn: tracker.warn,
    snapshot: tracker.snapshot,
    writeStderr: outcome.noteStderr,
    acceptEvent(event) {
      tracker.touch();
      session.capture(event?.session_id || event?.sessionId);
      const type = event?.type;
      if (type === 'assistant') {
        projectAssistantBlocks(event.message?.content, projCtx);
        return false;
      }
      if (type === 'user') {
        projectUserToolResults(event.message?.content, projCtx);
        return false;
      }
      if (type === 'result') {
        resultEvent = event;
        if (isCodebuddyErrorResult(event)) {
          outcome.markTerminalFailure(extractCodebuddyErrorMessage(event));
          return true;
        }
        outcome.confirmCompletion({
          reply: typeof event.result === 'string' ? event.result : undefined,
          usage: event.usage,
          conversationId: session.id,
        });
        if (typeof event.result === 'string') {
          tracker.updateText({
            key: `${session.id || 'codebuddy'}:final`,
            text: event.result,
            status: 'done',
          });
        }
        return true;
      }
      if (type === 'error') {
        outcome.markTerminalFailure(
          extractCodebuddyErrorMessage(event, ''),
          'CodeBuddy stream error.'
        );
      }
      return false;
    },
    finalize(exitOrCtx = null, extraNative = {}) {
      const result = outcome.finalize(exitOrCtx, {
        ...codebuddyResultMetadata(resultEvent),
        ...extraNative,
      });
      if (result.reason !== 'missing_result') return result;
      return {
        ...result,
        ok: false,
        reason: 'target_error',
        payload: null,
        streamFailure: MISSING_RESULT_MESSAGE,
        native: {
          ...result.native,
          stream_error: excerpt(MISSING_RESULT_MESSAGE, 512).text,
        },
      };
    },
  };
}

export const codebuddyDriver = {
  id: 'codebuddy',
  supportsNoTools: true,
  displayName: 'CodeBuddy CLI',
  installHint:
    'CodeBuddy CLI was not found. Install `@tencent-ai/codebuddy-code` ' +
    'and verify with `codebuddy --version`.',

  humanResumeCommand(conversationId) {
    return conversationId ? `codebuddy --resume ${conversationId}` : null;
  },

  resolveConfig({ kind = 'send', model, effort, config } = {}) {
    return resolveCodebuddyModelAndEffort({ kind, model, effort, config });
  },

  buildInvocation({
    kind = 'send',
    prompt,
    model,
    effort,
    workspace,
    readonly = false,
    noTools = false,
    permissions = 'unrestricted',
    conversationId = null,
  }) {
    const effectiveReadonly = kind === 'ask' || Boolean(readonly) || Boolean(noTools);
    const formatFlags =
      kind === 'ask'
        ? ['--output-format', 'json', '--no-session-persistence']
        : ['--output-format', 'stream-json'];
    const resumeFlags = kind !== 'ask' && conversationId ? ['--resume', conversationId] : [];
    const permFlags = buildCodebuddyPermissionFlags({
      readonly: effectiveReadonly,
      permissions,
    });
    const modelFlags = [
      ...(model ? ['--model', model] : []),
      ...(effort ? ['--effort', effort] : []),
    ];
    const toolFlags = buildCodebuddyToolFlags({ readonly: effectiveReadonly, noTools });

    const args = [
      '-p',
      ...formatFlags,
      '--add-dir',
      workspace,
      ...resumeFlags,
      ...permFlags,
      ...modelFlags,
      ...toolFlags,
    ];
    return { args, stdinText: prompt, cwd: workspace };
  },

  parseForegroundOutput({ stdout, stderr, exitCode, signal = null }) {
    const parsed = parseCodebuddyJsonStdout(stdout);
    const native = formatCodebuddyNative(parsed, exitCode, signal);
    if (isCodebuddyErrorResult(parsed)) {
      const message = extractCodebuddyErrorMessage(parsed);
      throw Object.assign(new Error(message), {
        native: { ...native, stream_error: excerpt(message, 512).text },
      });
    }
    assertForegroundExitOk({ displayName: 'CodeBuddy', exitCode, signal, stderr, native });
    if (!parsed || typeof parsed !== 'object') {
      const detail = (stderr || stdout || '').trim();
      throw Object.assign(
        new Error(
          `codebuddy ask did not return parseable JSON (exit ${exitCode ?? 'unknown'}): ${detail}`
        ),
        { native }
      );
    }
    if (parsed.type !== 'result') {
      const message = withStderrDetail('CodeBuddy ask did not return a result event.', stderr);
      throw Object.assign(new Error(message), {
        native: { ...native, stream_error: excerpt(message, 512).text },
      });
    }
    return {
      response: typeof parsed.result === 'string' ? parsed.result : '',
      conversationId: parsed.session_id || parsed.sessionId || null,
      usage: parsed.usage || null,
      native,
    };
  },

  createStreamSession: createCodebuddyStreamSession,
};
