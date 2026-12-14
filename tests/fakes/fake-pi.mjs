#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';

const HELP_TEXT = [
  '--mode',
  '-p',
  '--print',
  '--session',
  '--no-session',
  '--model',
  '--thinking',
  '--tools',
  '--no-mcp',
  '--no-approve',
].join(' ');
const VALUE_FLAGS = new Set(['--mode', '--session', '--model', '--thinking', '--tools']);
const BOOL_FLAGS = new Set(['-p', '--print', '--no-session', '--no-mcp', '--no-approve']);
const THINKING_LEVELS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

function fail(message) {
  process.stderr.write(`Error: ${message}\n`);
  process.exit(1);
}

function parseFlags(argv) {
  const flags = new Map();
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (VALUE_FLAGS.has(flag) && argv[i + 1] && !argv[i + 1].startsWith('--')) {
      flags.set(flag, argv[++i]);
    } else if (BOOL_FLAGS.has(flag)) {
      flags.set(flag, true);
    } else {
      fail(`unexpected argument ${flag}`);
    }
  }
  if (flags.get('--mode') !== 'json' || !(flags.has('-p') || flags.has('--print'))) {
    fail('expected JSON print mode');
  }
  if (flags.has('--thinking') && !THINKING_LEVELS.has(flags.get('--thinking'))) {
    fail('invalid thinking level');
  }
  if (flags.has('--session') && flags.has('--no-session')) fail('conflicting session flags');
  return flags;
}

function emit(type, data) {
  process.stdout.write(JSON.stringify({ type, ...data }) + '\r\n');
}

function emitTool(toolName, file) {
  const toolCallId = `tool-${toolName}`;
  emit('tool_execution_start', { toolCallId, toolName, args: { path: file } });
  emit('tool_execution_end', {
    toolCallId,
    toolName,
    result: { content: [{ type: 'text', text: `fake ${toolName} result` }] },
    isError: false,
    durationMs: 59,
  });
}

const argv = process.argv.slice(2);
if (argv.includes('--help')) {
  process.stdout.write(HELP_TEXT + '\n');
  process.exit(0);
}
if (argv.includes('--version')) {
  process.stdout.write('1.10.0-fake\n');
  process.exit(0);
}
const flags = parseFlags(argv);
const prompt = fs.readFileSync(0, 'utf8');
const resume = flags.get('--session');
const noSession = flags.has('--no-session');
const session = resume || randomUUID();
const model = flags.get('--model') ?? 'default';
const thinking = flags.get('--thinking') ?? 'default';
const tools = flags.get('--tools') ?? 'default';
const noMcp = flags.has('--no-mcp');
const noApprove = flags.has('--no-approve');
const failMode = process.env.FAKE_PI_FAIL;
const cwd = process.cwd();

emit('session', { version: 3, id: session, timestamp: new Date().toISOString(), cwd });
if (!prompt || failMode === 'header-only') process.exit(0);
emit('agent_start');
emit('turn_start');
const delay = Number(process.env.FAKE_PI_DELAY_MS || 0);
if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));

emitTool('read', 'README.md');
if (tools === 'default') {
  emitTool('edit', 'updated.txt');
  emitTool('write', 'created.txt');
}

const text =
  `Status: DONE\npi_model=${model} thinking=${thinking} tools=${tools} no_mcp=${noMcp} ` +
  `no_approve=${noApprove} no_session=${noSession} ` +
  `resumed=${Boolean(resume)} session=${noSession ? 'none' : session} cwd=${cwd}\n` +
  `prompt_echo=${prompt}`;
const errorMessage = failMode === 'provider' ? 'Pi model request failed' : undefined;
const message = {
  role: 'assistant',
  content: [{ type: 'text', text: errorMessage ? 'partial output' : text }],
  stopReason: errorMessage ? 'error' : 'stop',
  errorMessage,
  usage: { input: 20, output: 12, totalTokens: 32 },
};
if (message.stopReason === 'stop') {
  for (const delta of [text.slice(0, 12), text.slice(12)]) {
    emit('message_update', { assistantMessageEvent: { type: 'text_delta', delta } });
  }
}
emit('message_end', { message });
emit('turn_end', { message });
emit('agent_end', { messages: [message], willRetry: false });
if (failMode === 'missing') process.stderr.write('Operation not permitted\n');
else emit('agent_settled', { aborted: false });
