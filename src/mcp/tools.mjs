import { formatTextOutcome, runCliAsync, validateToolCwd } from './exec.mjs';
import { FLOW_MCP_TOOL, runFlowMcpTool } from './flow-tool.mjs';

// Standalone copy (installer.mjs copies src/mcp/ verbatim into Codex plugins); revisit if bundled.
const TARGET_ENUM = ['agy', 'codex', 'claude', 'dsh', 'grok', 'pi'];
// Exact union of TARGET_EFFORTS values across all drivers (asserted in mcp-install.test.mjs).
const EFFORT_ENUM = ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const CWD_PROP = {
  type: 'string',
  description: 'Absolute path to the workspace/repository directory.',
};
const NO_TOOLS_PROP = {
  type: 'boolean',
  description:
    'Set true to disable tools and MCP servers on claude and pi. ' +
    'Claude Code uses an empty tool allowlist and `--strict-mcp-config`; enterprise-managed ' +
    'MCP policy can reject this mode. Mutually exclusive with readonly.',
};
const MODEL_PARAM_DESC =
  'Optional model shortcut (pass verbatim, e.g. sol/terra/astra/luna, ' +
  'neon/carbon/hydrogen/opus/sonnet, haiku/fable, flash/pro/v4.1-flash/v4-pro, build/fast), ' +
  'explicit full model ID, or <provider>/<model>. Omit when unspecified to use cospan ' +
  'effective defaults; never guess version numbers or append effort suffixes.';
const EFFORT_PARAM_DESC =
  'Optional reasoning effort override. Pass separately instead of appending ' +
  'effort suffixes (such as -medium) to model. Supported values per target: ' +
  'agy: low|medium|high|xhigh (xhigh on neon, hydrogen); ' +
  'codex: none|minimal|low|medium|high|xhigh|max|ultra; ' +
  'claude: low|medium|high|xhigh|max; ' +
  'dsh: off|low|high|max; ' +
  'grok: none|minimal|low|medium|high|xhigh|max; ' +
  'pi: off|minimal|low|medium|high|xhigh|max. ' +
  'Pass only values supported by the chosen target.';

const RESTRICTED_PARAM_DESC =
  'Enables OS sandboxing on codex/dsh and restricted mode on agy/claude/grok. ' +
  'Pi uses a tool allowlist for readonly runs and asks.';

export const TOOLS = [
  {
    name: 'cospan_send',
    description:
      'Launch an asynchronous background delegation job to an external headless harness ' +
      '(`agy`, `codex`, `claude`, `dsh`, `grok`, or `pi`). Returns immediately with `job_id`; ' +
      'call `cospan_wait` next to collect its output.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: CWD_PROP,
        to: { type: 'string', enum: TARGET_ENUM, description: 'Target harness ID.' },
        prompt: { type: 'string', description: 'Task instructions to send to the target harness.' },
        readonly: {
          type: 'boolean',
          description:
            'Set true for read-only inspection/review/research; ' +
            'false (default) allows workspace edits.',
        },
        no_tools: NO_TOOLS_PROP,
        restricted: {
          type: 'boolean',
          description:
            RESTRICTED_PARAM_DESC + ' Set false for unrestricted mode or omit to use config.',
        },
        raw: {
          type: 'boolean',
          description: 'Set true to skip the cospan protocol envelope and send raw prompt text.',
        },
        model: { type: 'string', description: MODEL_PARAM_DESC },
        effort: {
          type: 'string',
          enum: EFFORT_ENUM,
          description: EFFORT_PARAM_DESC,
        },
        timeout: { type: 'string', description: 'Optional worker hard limit (e.g. "60m", "30m").' },
      },
      required: ['cwd', 'to', 'prompt'],
    },
  },
  {
    name: 'cospan_wait',
    description:
      'Block quietly until one (`id`) or multiple (`ids`, pure WaitAll / allSettled barrier) ' +
      'detached `cospan` jobs finish (or `timeout` elapses), then return terminal status and ' +
      'deliverable outputs. Exit code 2 (`status: "running"`) means still running—call ' +
      '`cospan_wait` again.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: CWD_PROP,
        id: {
          type: 'string',
          description:
            'Single job ID returned by `cospan_send`, `cospan_continue`, or `cospan_flow`.',
        },
        ids: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          description:
            'Batch WaitAll: list of job IDs to wait for together (allSettled barrier) when ' +
            'the next step needs all parallel outputs before proceeding.',
        },
        timeout: {
          type: 'string',
          description: 'How long this wait call may block before returning status (default "20m").',
        },
      },
      required: ['cwd'],
    },
  },
  {
    name: 'cospan_observe',
    description:
      'Return an immediate bounded (<= 8 KiB) JSON progress snapshot of a job ' +
      'without consuming or printing the full result body.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: CWD_PROP,
        id: { type: 'string', description: 'Job ID to observe.' },
      },
      required: ['cwd', 'id'],
    },
  },
  {
    name: 'cospan_continue',
    description:
      'Continue a previous job in its native target conversation/thread (`--conversation` in ' +
      'agy, `exec resume` in codex, `--resume` in claude/grok, `--session-id` in dsh, ' +
      '`--session` in pi). Pass ' +
      'either `id` or `last: true`. Returns a new linked `job_id`; collect it with `cospan_wait`.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: CWD_PROP,
        id: { type: 'string', description: 'Previous job ID whose session should be resumed.' },
        last: {
          type: 'boolean',
          description:
            'If true, resume the latest finished job in `cwd` (optionally filtered by `to`).',
        },
        to: {
          type: 'string',
          enum: TARGET_ENUM,
          description: 'Optional target filter when `last: true`.',
        },
        prompt: { type: 'string', description: 'Delta follow-up prompt for the resumed session.' },
        readonly: {
          type: 'boolean',
          description:
            'Set true for read-only access. ' +
            'Set false for writable access unless no_tools is true. ' +
            'Omit both access flags to inherit the prior mode.',
        },
        no_tools: {
          ...NO_TOOLS_PROP,
          description:
            NO_TOOLS_PROP.description +
            ' Set false for writable access unless readonly is true. ' +
            'Omit both access flags to inherit the prior mode.',
        },
        restricted: {
          type: 'boolean',
          description: RESTRICTED_PARAM_DESC,
        },
        model: { type: 'string', description: MODEL_PARAM_DESC },
        effort: { type: 'string', enum: EFFORT_ENUM, description: EFFORT_PARAM_DESC },
        timeout: { type: 'string', description: 'Optional worker hard limit (e.g. "60m").' },
      },
      required: ['cwd', 'prompt'],
    },
  },
  {
    name: 'cospan_result',
    description: 'Read the stored deliverable output of a completed `cospan` job.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: CWD_PROP,
        id: { type: 'string', description: 'Completed job ID.' },
      },
      required: ['cwd', 'id'],
    },
  },
  {
    name: 'cospan_cancel',
    description: 'Safely cancel a running `cospan` job and its descendant process group.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: CWD_PROP,
        id: { type: 'string', description: 'Running job ID to cancel.' },
      },
      required: ['cwd', 'id'],
    },
  },
  {
    name: 'cospan_status',
    description: 'List recorded `cospan` jobs in the repository or inspect one job record.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: CWD_PROP,
        id: { type: 'string', description: 'Optional job ID.' },
      },
      required: ['cwd'],
    },
  },
  {
    name: 'cospan_ask',
    description:
      'Run a fast, synchronous, read-only foreground Q&A check against ' +
      '`agy`, `codex`, `claude`, `dsh`, `grok`, or `pi`.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: CWD_PROP,
        to: { type: 'string', enum: TARGET_ENUM, description: 'Target harness ID.' },
        prompt: { type: 'string', description: 'Short question to ask.' },
        no_tools: NO_TOOLS_PROP,
        restricted: {
          type: 'boolean',
          description: RESTRICTED_PARAM_DESC,
        },
        model: { type: 'string', description: MODEL_PARAM_DESC },
        effort: { type: 'string', enum: EFFORT_ENUM, description: EFFORT_PARAM_DESC },
        timeout: { type: 'string', description: 'Optional timeout (default "2m").' },
      },
      required: ['cwd', 'to', 'prompt'],
    },
  },
  FLOW_MCP_TOOL,
];

const EXIT_STATUS_LABELS = {
  0: 'done',
  2: 'running',
  3: 'error',
  4: 'canceled',
  5: 'attention',
};

function appendCommonExecFlags(cliArgs, args) {
  if (args.no_tools === true) cliArgs.push('--no-tools');
  if (args.restricted === true) cliArgs.push('--restricted');
  else if (args.restricted === false) cliArgs.push('--unrestricted');
  if (args.model) cliArgs.push('--model', String(args.model));
  if (args.effort) cliArgs.push('--effort', String(args.effort));
  if (args.timeout) cliArgs.push('--timeout', String(args.timeout));
}

function parseWaitIds(args) {
  const ids = [];
  const push = (v) => {
    const s = v === undefined || v === null ? '' : String(v).trim();
    if (s) ids.push(s);
  };
  push(args.id);
  if (args.ids !== undefined) {
    if (!Array.isArray(args.ids)) {
      return { error: 'cospan_wait: `ids` must be an array of job IDs' };
    }
    for (const item of args.ids) push(item);
    if (!ids.length) return { error: 'cospan_wait: `ids` must contain at least one job ID' };
  }
  return { ids };
}

const TOOL_HANDLERS = {
  async cospan_send(cospanBin, args, cwd, env) {
    const cliArgs = ['send', '--to', String(args.to || ''), '--stdin', '--json'];
    if (args.readonly) cliArgs.push('--readonly');
    if (args.raw) cliArgs.push('--raw');
    appendCommonExecFlags(cliArgs, args);
    const res = await runCliAsync(cospanBin, cliArgs, {
      cwd,
      stdinText: String(args.prompt ?? ''),
      env,
    });
    return formatTextOutcome(res, res.exitCode !== 0);
  },

  async cospan_wait(cospanBin, args, cwd, env) {
    const parsed = parseWaitIds(args);
    if (parsed.error) return { isError: true, content: [{ type: 'text', text: parsed.error }] };
    const cliArgs = ['wait', ...parsed.ids, '--timeout', String(args.timeout || '20m')];
    const res = await runCliAsync(cospanBin, cliArgs, { cwd, env });
    const status = EXIT_STATUS_LABELS[res.exitCode] || 'error';
    const header = `[cospan_wait exit_code=${res.exitCode} status=${status}]`;
    const body = (res.stdout || res.stderr).trim();
    // Exit code 2 ("still running") and 5 ("attention") are structured lifecycle outcomes,
    // not transport crashes.
    return {
      isError: res.exitCode === 1 || res.exitCode === 3,
      content: [{ type: 'text', text: `${header}\n${body}`.trim() }],
    };
  },

  async cospan_observe(cospanBin, args, cwd, env) {
    const cliArgs = args.id ? ['observe', String(args.id)] : ['observe'];
    const res = await runCliAsync(cospanBin, cliArgs, { cwd, env });
    return formatTextOutcome(res, res.exitCode === 1);
  },

  async cospan_continue(cospanBin, args, cwd, env) {
    const cliArgs = ['continue'];
    if (args.last) {
      cliArgs.push('--last');
      if (args.to) cliArgs.push('--to', String(args.to));
    } else {
      cliArgs.push('--id', String(args.id || ''));
    }
    cliArgs.push('--stdin', '--json');
    if (args.readonly === true) cliArgs.push('--readonly');
    else if (args.no_tools !== true && (args.no_tools === false || args.readonly === false)) {
      cliArgs.push('--writable');
    }
    appendCommonExecFlags(cliArgs, args);
    const res = await runCliAsync(cospanBin, cliArgs, {
      cwd,
      stdinText: String(args.prompt ?? ''),
      env,
    });
    return formatTextOutcome(res, res.exitCode !== 0);
  },

  async cospan_result(cospanBin, args, cwd, env) {
    const cliArgs = args.id ? ['result', String(args.id)] : ['result'];
    const res = await runCliAsync(cospanBin, cliArgs, { cwd, env });
    return formatTextOutcome(res, res.exitCode !== 0 && res.exitCode !== 5);
  },

  async cospan_cancel(cospanBin, args, cwd, env) {
    const res = await runCliAsync(cospanBin, ['cancel', String(args.id || '')], { cwd, env });
    return formatTextOutcome(res, res.exitCode !== 0);
  },

  async cospan_status(cospanBin, args, cwd, env) {
    const cliArgs = args.id ? ['status', String(args.id)] : ['status'];
    const res = await runCliAsync(cospanBin, cliArgs, { cwd, env });
    return formatTextOutcome(res, res.exitCode === 1);
  },

  async cospan_ask(cospanBin, args, cwd, env) {
    const cliArgs = ['ask', '--to', String(args.to || ''), '--stdin'];
    appendCommonExecFlags(cliArgs, args);
    const res = await runCliAsync(cospanBin, cliArgs, {
      cwd,
      stdinText: String(args.prompt ?? ''),
      env,
    });
    return formatTextOutcome(res, res.exitCode !== 0);
  },

  async cospan_flow(cospanBin, args, cwd, env) {
    return runFlowMcpTool(runCliAsync, formatTextOutcome, cospanBin, args, cwd, env);
  },
};

function validateToolAccess(args) {
  if (args.no_tools !== undefined && typeof args.no_tools !== 'boolean') {
    return '`no_tools` must be a boolean';
  }
  if (args.no_tools === true && args.readonly === true) {
    return '`no_tools` and `readonly` cannot both be true';
  }
  return null;
}

export async function callTool(cospanBin, name, args = {}, options = {}) {
  const handler = Object.prototype.hasOwnProperty.call(TOOL_HANDLERS, name)
    ? TOOL_HANDLERS[name]
    : null;
  if (!handler) {
    throw Object.assign(new Error(`Unknown tool: ${name}`), { code: -32601 });
  }
  const argError = name === 'cospan_flow' ? null : validateToolAccess(args || {});
  if (argError) {
    return { isError: true, content: [{ type: 'text', text: `cospan: ${argError}` }] };
  }
  const cwdCheck = validateToolCwd(args?.cwd);
  if (!cwdCheck.ok) {
    return { isError: true, content: [{ type: 'text', text: cwdCheck.error }] };
  }
  return handler(cospanBin, args, cwdCheck.cwd, options.env || null);
}
