#!/usr/bin/env node
import fs from 'node:fs';

const HELP_TEXT = [
  '-p --print --output-format --add-dir --resume --model --effort',
  '-y --dangerously-skip-permissions --permission-mode --disallowedTools',
  '--no-session-persistence',
].join(' ');

function fail(message) {
  process.stderr.write(`fake-codebuddy: ${message}\n`);
  process.exit(2);
}

function parseArgs(argv) {
  const state = {
    print: false,
    format: 'text',
    workspace: process.cwd(),
    resume: null,
    model: 'default',
    effort: 'default',
    skipPerms: false,
    permissionMode: 'default',
    disallowedTools: [],
    noPersist: false,
    prompt: null,
  };
  const values = {
    '--output-format': 'format',
    '--resume': 'resume',
    '--model': 'model',
    '--effort': 'effort',
    '--permission-mode': 'permissionMode',
  };
  const booleans = {
    '-p': 'print',
    '--print': 'print',
    '-y': 'skipPerms',
    '--dangerously-skip-permissions': 'skipPerms',
    '--no-session-persistence': 'noPersist',
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (booleans[flag]) state[booleans[flag]] = true;
    else if (values[flag]) {
      if (!argv[i + 1] || argv[i + 1].startsWith('-')) fail(`missing value for ${flag}`);
      state[values[flag]] = argv[++i];
    } else if (flag === '--add-dir' || flag === '--disallowedTools') {
      const items = [];
      while (i + 1 < argv.length && !argv[i + 1].startsWith('-')) items.push(argv[++i]);
      if (!items.length) fail(`missing values for ${flag}`);
      if (flag === '--add-dir') state.workspace = items[0];
      else state.disallowedTools = items;
    } else if (flag.startsWith('-')) fail(`unknown flag ${flag}`);
    else state.prompt = flag;
  }
  return state;
}

const argv = process.argv.slice(2);
if (argv.includes('--help')) {
  process.stdout.write(`${HELP_TEXT}\n`);
  process.exit(0);
}
if (argv.some((arg) => ['--version', '-V', '-v'].includes(arg))) {
  process.stdout.write('2.185.0-fake\n');
  process.exit(0);
}
const state = parseArgs(argv);
if (!state.print) fail('headless mode requires -p/--print');
if (!['text', 'json', 'stream-json'].includes(state.format)) fail('invalid output format');
if (!['default', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(state.effort)) {
  fail('invalid effort');
}
if (
  !['default', 'acceptEdits', 'bypassPermissions', 'plan', 'dontAsk', 'auto'].includes(
    state.permissionMode
  )
)
  fail('invalid permission mode');

const prompt = state.prompt ?? fs.readFileSync(0, 'utf8');
const sessionId = state.resume || 'codebuddy-session-777';
const summary =
  `Status: DONE\ncodebuddy_model=${state.model} effort=${state.effort} ` +
  `perm_mode=${state.permissionMode} skip_perms=${state.skipPerms} ` +
  `disallowed=${state.disallowedTools.join(',') || 'none'} no_persist=${state.noPersist} ` +
  `resumed=${Boolean(state.resume)} session=${sessionId}\nprompt_echo=${prompt}`;
const events = ['init', 'status', 'usage_update'].map((subtype) => ({
  type: 'system',
  subtype,
  session_id: sessionId,
}));
events.push(
  {
    type: 'assistant',
    session_id: sessionId,
    message: {
      content: [
        { type: 'thinking', thinking: 'Inspect the workspace.' },
        { type: 'tool_use', id: 'read-1', name: 'Read', input: { file_path: 'package.json' } },
      ],
    },
  },
  {
    type: 'user',
    session_id: sessionId,
    message: {
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'read-1',
          content: [{ type: 'text', text: 'file content' }],
          is_error: false,
        },
      ],
    },
  },
  {
    type: 'assistant',
    session_id: sessionId,
    message: { content: [{ type: 'text', text: summary }] },
  }
);
if (process.env.FAKE_CODEBUDDY_EXIT_NO_RESULT !== undefined) {
  process.stdout.write(events.map((event) => JSON.stringify(event)).join('\r\n') + '\r\n');
  process.stderr.write('CodeBuddy stopped before a result\n');
  process.exit(Number(process.env.FAKE_CODEBUDDY_EXIT_NO_RESULT));
}
const failed = process.env.FAKE_CODEBUDDY_FAIL === '1';
events.push({
  type: 'result',
  session_id: sessionId,
  subtype: failed ? 'error_during_execution' : 'success',
  is_error: failed,
  ...(failed
    ? {
        errors: ['400 model not found'],
        errors_info: [{ status: 400, details: '400 model not found' }],
      }
    : { result: summary }),
  usage: { input_tokens: 20, output_tokens: 12 },
  total_cost_usd: 0,
});
if (state.format === 'json') process.stdout.write(JSON.stringify(events) + '\r\n');
else if (state.format === 'stream-json') {
  process.stdout.write(events.map((event) => JSON.stringify(event)).join('\r\n') + '\r\n');
} else process.stdout.write(summary + '\n');
// CodeBuddy can report execution errors while the process still exits successfully.
process.exitCode = 0;
