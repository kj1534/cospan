#!/usr/bin/env node
import fs from 'node:fs';
import { spawn } from 'node:child_process';

const HELP_TEXT = [
  '-p --print --output-format --add-dir --resume --model --effort',
  '-y --dangerously-skip-permissions --permission-mode --disallowedTools',
  '--no-session-persistence --tools --strict-mcp-config',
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
    tools: 'default',
    strictMcp: false,
    noPersist: false,
    prompt: null,
  };
  const values = {
    '--output-format': 'format',
    '--resume': 'resume',
    '--model': 'model',
    '--effort': 'effort',
    '--permission-mode': 'permissionMode',
    '--tools': 'tools',
  };
  const booleans = {
    '-p': 'print',
    '--print': 'print',
    '-y': 'skipPerms',
    '--dangerously-skip-permissions': 'skipPerms',
    '--strict-mcp-config': 'strictMcp',
    '--no-session-persistence': 'noPersist',
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (booleans[flag]) state[booleans[flag]] = true;
    else if (values[flag]) {
      const value = argv[++i];
      if (value === undefined || value.startsWith('-') || (!value && flag !== '--tools')) {
        fail(`missing value for ${flag}`);
      }
      state[values[flag]] = value;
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
  process.stdout.write(
    `${HELP_TEXT}\r\n  --model <model>  Currently supported: ` +
      '(default-model, fast-model, balanced-model, primary-model, hy4-preview)\r\n'
  );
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
const authFile = process.env.CODEBUDDY_AUTH_FILE_PATH
  ? ` auth_file=${process.env.CODEBUDDY_AUTH_FILE_PATH}`
  : '';
const hasEnv = (name) =>
  Object.keys(process.env).some((key) => key.toLowerCase() === name.toLowerCase());
const apiKey = hasEnv('CODEBUDDY_API_KEY') ? 'present' : 'absent';
const authToken = hasEnv('CODEBUDDY_AUTH_TOKEN') ? 'present' : 'absent';
const summary =
  `Status: DONE\ncodebuddy_model=${state.model} effort=${state.effort} ` +
  `perm_mode=${state.permissionMode} skip_perms=${state.skipPerms} ` +
  `tools=${state.tools === '' ? 'none' : state.tools} ` +
  `mcp=${state.strictMcp ? 'disabled' : 'enabled'} ` +
  `no_persist=${state.noPersist} api_key=${apiKey} auth_token=${authToken} ` +
  `resumed=${Boolean(state.resume)} session=${sessionId} workspace=${state.workspace} ` +
  `cwd=${process.cwd()}${authFile}\nprompt_echo=${prompt}`;
const systemEvents = ['init', 'status', 'usage_update'].map((subtype) => ({
  type: 'system',
  subtype,
  session_id: sessionId,
}));
const conversationEvents = [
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
  },
];
if (state.tools === '') conversationEvents.splice(0, 2);
const failed = process.env.FAKE_CODEBUDDY_FAIL === '1';
const resultEvent = {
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
};

const writeNdjson = (items) =>
  process.stdout.write(items.map((item) => JSON.stringify(item)).join('\r\n') + '\r\n');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const hangForever = () =>
  new Promise(() => {
    setInterval(() => {}, 1000);
  });
const delayMs = Number(process.env.FAKE_CODEBUDDY_DELAY_MS || 0);
const hang = process.env.FAKE_CODEBUDDY_HANG === '1';
const hangAfterResult = process.env.FAKE_CODEBUDDY_HANG_AFTER_RESULT === '1';

if (process.env.FAKE_CODEBUDDY_CHILD_PID_FILE) {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  fs.writeFileSync(process.env.FAKE_CODEBUDDY_CHILD_PID_FILE, String(child.pid));
}

const handshakeWritten = hang || hangAfterResult || delayMs > 0;
if (handshakeWritten) writeNdjson(systemEvents);
if (hang) await hangForever();
if (delayMs > 0) await sleep(delayMs);

if (process.env.FAKE_CODEBUDDY_EXIT_NO_RESULT !== undefined) {
  writeNdjson(handshakeWritten ? conversationEvents : [...systemEvents, ...conversationEvents]);
  process.stderr.write('CodeBuddy stopped before a result\n');
  process.exit(Number(process.env.FAKE_CODEBUDDY_EXIT_NO_RESULT));
}
const allEvents = [...(handshakeWritten ? [] : systemEvents), ...conversationEvents, resultEvent];
if (state.format === 'json') process.stdout.write(JSON.stringify(allEvents) + '\r\n');
else if (state.format === 'stream-json') writeNdjson(allEvents);
else process.stdout.write(summary + '\n');
if (hangAfterResult) await hangForever();
// CodeBuddy can report execution errors while the process still exits successfully.
process.exitCode = 0;
