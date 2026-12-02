import { createActivityTracker, excerpt } from '../observation.mjs';
import { BUILTIN_CONFIG, loadEffectiveConfig } from '../targets.mjs';

const VALID_EFFORTS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const FILE_MUTATION_TOOLS = new Set(['edit', 'write', 'multiedit', 'notebookedit']);
const READONLY_DENIED_TOOLS = ['--disallowedTools', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit'];

function normalizeCodebuddyEffort(effort) {
  const e = String(effort).toLowerCase();
  if (e === 'inherit') return null;
  if (VALID_EFFORTS.has(e)) return e;
  throw new Error(
    `invalid --effort "${effort}" for codebuddy (expected minimal|low|medium|high|xhigh|max)`
  );
}

export function resolveCodebuddyModelAndEffort({ kind = 'send', model, effort, config } = {}) {
  const effective = config || loadEffectiveConfig().config;
  const defaults = { ...BUILTIN_CONFIG.defaults.codebuddy, ...effective?.defaults?.codebuddy };
  const mappings = { ...BUILTIN_CONFIG.mappings.codebuddy, ...effective?.mappings?.codebuddy };
  const rawModel = model ?? (kind === 'ask' ? defaults.askModel : defaults.model);
  const resolvedModel =
    rawModel === 'inherit'
      ? null
      : Object.hasOwn(mappings, rawModel)
        ? mappings[rawModel]
        : rawModel;
  const rawEffort = effort ?? (kind === 'ask' ? defaults.askEffort : defaults.effort);
  return { model: resolvedModel, effort: normalizeCodebuddyEffort(rawEffort) };
}

function buildCodebuddyPermissionFlags({ readonly, noTools, permissions }) {
  const deniedTools = readonly && !noTools ? READONLY_DENIED_TOOLS : [];
  if (permissions !== 'restricted') {
    return ['--dangerously-skip-permissions', ...deniedTools];
  }
  return ['--permission-mode', readonly ? 'dontAsk' : 'acceptEdits', ...deniedTools];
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
    [obj.errors, obj.errors_info, obj.error, obj.message, obj.result]
      .map(errorText)
      .find(Boolean) || fallback
  );
}

function isCodebuddyErrorResult(obj) {
  return (
    obj.is_error === true ||
    obj.type === 'error' ||
    (typeof obj.subtype === 'string' && obj.subtype.startsWith('error')) ||
    [obj.errors, obj.errors_info, obj.error].some((value) => Boolean(errorText(value)))
  );
}

function isFailureEvent(item) {
  return item?.type === 'error' || (item?.type === 'result' && isCodebuddyErrorResult(item));
}

// Mirrors `createStreamSession`: any error-flagged event fails the run, since
// the stream never clears an error after a later non-error `result`.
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

function failedExit(exitCode) {
  return typeof exitCode === 'number' && exitCode !== 0;
}

function projectAssistantBlocks(blocks, ctx) {
  if (!Array.isArray(blocks)) return;
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string') {
      ctx.setLastText(block.text);
      ctx.tracker.updateText({
        key: `${ctx.getSessionId() || 'codebuddy'}:text`,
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

function formatCodebuddyNative(resultEvent, exitCode, streamError) {
  return {
    target: 'codebuddy',
    exit_code: exitCode,
    ...(typeof resultEvent?.subtype === 'string'
      ? { subtype: excerpt(resultEvent.subtype, 128).text }
      : {}),
    ...(typeof resultEvent?.total_cost_usd === 'number'
      ? { total_cost_usd: resultEvent.total_cost_usd }
      : {}),
    ...(streamError ? { stream_error: excerpt(streamError, 512).text } : {}),
  };
}

function finalizeCodebuddyStream({
  resultEvent,
  exitCode,
  hardTimedOut,
  streamError,
  lastAssistantText,
  sessionId,
  stderrText,
}) {
  const targetError = streamError;
  // Windows can report a nonzero exit code when the worker kills a timed-out process.
  if (!hardTimedOut && failedExit(exitCode)) {
    streamError ||= `CodeBuddy exited with code ${exitCode}.`;
  }
  streamError ||= !resultEvent ? 'CodeBuddy exited without a result event.' : null;
  if (streamError && !targetError) streamError = withStderrDetail(streamError, stderrText);
  const native = formatCodebuddyNative(resultEvent, exitCode, streamError);
  if (streamError) return { payload: null, streamFailure: streamError, native };
  const responseText =
    typeof resultEvent?.result === 'string' ? resultEvent.result : lastAssistantText;
  return {
    payload: {
      response: responseText ?? '',
      conversation_id: resultEvent.session_id || resultEvent.sessionId || sessionId,
      usage: resultEvent.usage || null,
    },
    streamFailure: null,
    native,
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
    const effectiveReadonly = kind === 'ask' || readonly || noTools;
    const formatFlags =
      kind === 'ask'
        ? ['--output-format', 'json', '--no-session-persistence']
        : ['--output-format', 'stream-json'];
    const resumeFlags = kind !== 'ask' && conversationId ? ['--resume', conversationId] : [];
    const permFlags = buildCodebuddyPermissionFlags({
      readonly: effectiveReadonly,
      noTools,
      permissions,
    });
    const modelFlags = [
      ...(model ? ['--model', model] : []),
      ...(effort ? ['--effort', effort] : []),
    ];

    const args = [
      '-p',
      ...formatFlags,
      '--add-dir',
      workspace,
      ...resumeFlags,
      ...permFlags,
      ...modelFlags,
      ...(noTools ? ['--tools', ''] : []),
    ];
    return { args, stdinText: prompt, cwd: workspace };
  },

  parseForegroundOutput({ stdout, stderr, exitCode }) {
    const parsed = parseCodebuddyJsonStdout(stdout);
    const stderrDetail = (stderr || '').trim();
    if (!parsed || typeof parsed !== 'object') {
      const detail = (stderr || stdout || '').trim();
      throw Object.assign(
        new Error(
          `codebuddy ask did not return parseable JSON (exit ${exitCode ?? 'unknown'}): ${detail}`
        ),
        {
          native: formatCodebuddyNative(null, exitCode, null),
        }
      );
    }
    if (isCodebuddyErrorResult(parsed) || failedExit(exitCode)) {
      const msg = isCodebuddyErrorResult(parsed)
        ? extractCodebuddyErrorMessage(parsed)
        : `CodeBuddy exited with code ${exitCode}: ${stderrDetail}`;
      throw Object.assign(new Error(msg), { native: formatCodebuddyNative(parsed, exitCode, msg) });
    }
    if (parsed.type !== 'result') {
      const msg = withStderrDetail('CodeBuddy ask did not return a result event.', stderr);
      throw Object.assign(new Error(msg), { native: formatCodebuddyNative(parsed, exitCode, msg) });
    }
    return {
      response: typeof parsed.result === 'string' ? parsed.result : '',
      conversationId: parsed.session_id || parsed.sessionId || null,
      usage: parsed.usage || null,
      native: formatCodebuddyNative(parsed, exitCode, null),
    };
  },

  createStreamSession({ onConversation = () => {} } = {}) {
    const tracker = createActivityTracker();
    const toolNames = new Map();
    let sessionId = null;
    let lastAssistantText = null;
    let resultEvent = null;
    let streamError = null;
    let stderrText = '';

    const captureSession = (candidate) => {
      if (
        typeof candidate === 'string' &&
        candidate &&
        candidate.length <= 256 &&
        candidate !== sessionId
      ) {
        sessionId = candidate;
        onConversation(candidate);
      }
    };

    const projCtx = {
      tracker,
      toolNames,
      getSessionId: () => sessionId,
      setLastText: (txt) => {
        lastAssistantText = txt;
      },
    };

    return {
      warn: tracker.warn,
      snapshot: tracker.snapshot,
      writeStderr(chunk) {
        stderrText = excerpt(stderrText + String(chunk), 2048, true).text;
      },
      acceptEvent(event) {
        tracker.touch();
        captureSession(event?.session_id || event?.sessionId);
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
            streamError = extractCodebuddyErrorMessage(event);
          } else if (typeof event.result === 'string') {
            lastAssistantText = event.result;
            tracker.updateText({
              key: `${sessionId || 'codebuddy'}:final`,
              text: event.result,
              status: 'done',
            });
          }
          return true;
        }
        if (type === 'error') {
          streamError = extractCodebuddyErrorMessage(event, 'CodeBuddy stream error.');
        }
        return false;
      },
      finalize(exitCode, { hardTimedOut = false } = {}) {
        return finalizeCodebuddyStream({
          resultEvent,
          exitCode,
          hardTimedOut,
          streamError,
          lastAssistantText,
          sessionId,
          stderrText,
        });
      },
    };
  },
};
