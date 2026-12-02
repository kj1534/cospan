#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';

const HELP_TEXT =
  '--mode -p --print --session --no-session --model --thinking --tools ' +
  '--no-tools --no-mcp --list-models';
const VALUE_FLAGS = new Set(['--mode', '--session', '--model', '--thinking', '--tools']);
const BOOL_FLAGS = new Set(['-p', '--print', '--no-session', '--no-tools', '--no-mcp']);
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
if (argv[0] === '--list-models') {
  const marker = process.env.FAKE_PI_MODELS_MARK_FILE;
  if (marker) fs.writeFileSync(marker, '');
  process.stdout.write(
    'provider  model                     context  max-out  thinking  images\r\n' +
      'magpie    auto/deepseek-v4.1-flash  1.0M     393.2K   yes       no\r\n' +
      'example   vision                   128K     8K       no        yes\r\n'
  );
  process.exit(0);
}
if (argv.includes('--help')) {
  process.stdout.write(HELP_TEXT + '\n');
  process.exit(0);
}
if (argv.includes('--version')) {
  process.stdout.write('1.7.0-fake\n');
  process.exit(0);
}
const flags = parseFlags(argv);
const prompt = fs.readFileSync(0, 'utf8');
const resume = flags.get('--session');
const noSession = flags.has('--no-session');
const session = resume || randomUUID();
const model = flags.get('--model') ?? 'default';
const thinking = flags.get('--thinking') ?? 'default';
const noTools = flags.has('--no-tools');
const tools = flags.get('--tools') ?? (noTools ? 'none' : 'default');
const noMcp = flags.has('--no-mcp');
const failMode = process.env.FAKE_PI_FAIL;
const aborted = process.env.FAKE_PI_ABORT === '1';
const cwd = process.cwd();

if (failMode === 'exit') fail(`Model "${model}" not found.`);
if (!noSession)
  emit('session', { version: 3, id: session, timestamp: new Date().toISOString(), cwd });
emit('agent_start');
emit('turn_start');
const delay = Number(process.env.FAKE_PI_DELAY_MS || 0);
if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));

if (!noTools) {
  emitTool('read', 'README.md');
  if (tools === 'default') {
    emitTool('edit', 'updated.txt');
    emitTool('write', 'created.txt');
  }
}

const text =
  `Status: DONE\npi_model=${model} thinking=${thinking} tools=${tools} no_mcp=${noMcp} ` +
  `no_session=${noSession} ` +
  `resumed=${Boolean(resume)} session=${noSession ? 'none' : session} cwd=${cwd}\n` +
  `prompt_echo=${prompt}`;
const errorMessage = failMode === '1' ? 'Pi model request failed' : undefined;
const message = {
  role: 'assistant',
  content: aborted || errorMessage ? [] : [{ type: 'text', text }],
  stopReason: aborted ? 'aborted' : errorMessage ? 'error' : 'stop',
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
emit('agent_settled', { aborted });
