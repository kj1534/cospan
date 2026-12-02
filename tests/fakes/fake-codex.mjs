#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const argv = process.argv.slice(2);
if (argv.includes('--version') || argv.includes('-V')) {
  process.stdout.write('codex-cli 0.167.2-fake\n');
  process.exit(0);
}

function commandStart(args) {
  let i = 0;
  while (args[i] === '-c' && i + 1 < args.length) i += 2;
  return i;
}

function logModelsProbe(method, args) {
  if (!process.env.FAKE_CODEX_MODELS_LOG) return;
  fs.appendFileSync(
    process.env.FAKE_CODEX_MODELS_LOG,
    JSON.stringify({ method, argv: args, codex_home: process.env.CODEX_HOME ?? null }) + '\n'
  );
}

function appServerQuotaResult() {
  return {
    rateLimitsByLimitId: {
      codex: {
        limitId: 'codex',
        planType: process.env.FAKE_CODEX_PLAN || 'pro',
        primary: {
          usedPercent: Number(process.env.FAKE_CODEX_USED_5H ?? 12),
          windowDurationMins: 300,
          resetsAt: Number(process.env.FAKE_CODEX_RESET_5H ?? 1893456000),
        },
        secondary: {
          usedPercent: Number(process.env.FAKE_CODEX_USED_7D ?? 25),
          windowDurationMins: 10080,
          resetsAt: Number(process.env.FAKE_CODEX_RESET_7D ?? 1893888000),
        },
      },
    },
    ordinaryUsageAllowed: true,
  };
}

async function runAppServer(args) {
  if (process.env.FAKE_CODEX_QUOTA_LOG) {
    fs.appendFileSync(
      process.env.FAKE_CODEX_QUOTA_LOG,
      JSON.stringify({ argv: args, codex_home: process.env.CODEX_HOME || null }) + '\n'
    );
  }
  const mode = process.env.FAKE_CODEX_QUOTA_MODE || 'ok';
  if (mode === 'exit_early') process.exit(1);
  if (mode === 'hang') {
    process.stdin.resume();
    setInterval(() => {}, 1 << 30);
    await new Promise(() => {});
  }
  const write = (message) => process.stdout.write(JSON.stringify(message) + '\n');
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let initialized = false;
  for await (const line of lines) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    if (message.id === 1 && message.method === 'initialize') {
      if (mode === 'error_init') {
        write({ id: 1, error: { code: -32000, message: 'secret init error' } });
      } else {
        write({ id: 1, result: { userAgent: 'fake-codex' } });
      }
    } else if (message.method === 'initialized') {
      initialized = true;
    } else if (message.id === 2 && message.method === 'model/list' && initialized) {
      logModelsProbe('model/list', args);
      write({
        id: 2,
        result: {
          data: [
            {
              id: 'fallback-option-id',
              model: 'fallback-model',
              displayName: 'Fallback Model',
              hidden: true,
              defaultReasoningEffort: 'low',
              supportedReasoningEfforts: [
                { effort: 'low', description: 'Not output' },
                { reasoningEffort: 'high', description: 'Also omitted' },
              ],
              description: 'secret fallback metadata',
            },
          ],
          nextCursor: null,
        },
      });
    } else if (message.id === 2 && message.method === 'account/rateLimits/read') {
      if (mode === 'error_quota') {
        write({ id: 2, error: { code: -32000, message: 'secret quota error' } });
      } else if (mode === 'empty') {
        write({ id: 2, result: { rateLimits: {} } });
      } else {
        write({ id: 2, result: appServerQuotaResult() });
      }
    }
  }
  process.exit(0);
}

const command = commandStart(argv);
if (argv.slice(command).join(' ') === 'app-server --listen stdio://') {
  await runAppServer(argv);
}
if (argv[command] === 'debug' && argv[command + 1] === 'models') {
  logModelsProbe('debug models', argv);
  const mode = process.env.FAKE_CODEX_MODELS_MODE;
  if (mode === 'fail') {
    process.stderr.write('secret debug error\n');
    process.exit(2);
  }
  const model = {
    slug: 'gpt-6.2-sol',
    display_name: 'GPT-6.2-Sol',
    visibility: 'list',
    default_reasoning_level: 'medium',
    supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }],
    model_messages: ['secret model prompt'],
    instructions_template: 'private template '.repeat(mode === 'large' ? 100_000 : 1),
  };
  const output =
    mode === 'invalid-json'
      ? '{secret malformed payload'
      : JSON.stringify({
          models: [model],
        });
  await new Promise((resolve) => process.stdout.write(output, resolve));
  process.exit(0);
}

if (argv[0] !== 'exec') {
  process.stderr.write(`fake-codex: unsupported command ${argv[0]}\n`);
  process.exit(2);
}

const isResume = argv[1] === 'resume';
const rest = isResume ? argv.slice(2) : argv.slice(1);
if (rest.includes('--help') || rest.includes('-h')) {
  const flags = isResume
    ? '--json --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox --config --model'
    : '--json --ephemeral --skip-git-repo-check ' +
      '--dangerously-bypass-approvals-and-sandbox --sandbox --config --model';
  process.stdout.write(`${flags}\n`);
  process.exit(0);
}

// Strictly enforce real Codex CLI flag asymmetry: `codex exec resume` rejects `-C` and `-s`!
if (
  isResume &&
  (rest.includes('-C') ||
    rest.includes('--cd') ||
    rest.includes('-s') ||
    rest.includes('--sandbox'))
) {
  process.stderr.write('error: unexpected argument -C/-s found in `codex exec resume`\n');
  process.exit(2);
}

let model = 'default';
let workspace = process.cwd();
let sandbox = 'default';
let bypass = false;
const configs = [];
const positionals = [];

for (let i = 0; i < rest.length; i++) {
  const a = rest[i];
  if (a === '--json' || a === '--skip-git-repo-check' || a === '--ephemeral') continue;
  if (a === '--dangerously-bypass-approvals-and-sandbox') {
    bypass = true;
    continue;
  }
  if (a === '-m' || a === '--model') {
    model = rest[++i] || '';
    continue;
  }
  if (a === '-C' || a === '--cd') {
    workspace = rest[++i] || workspace;
    continue;
  }
  if (a === '-s' || a === '--sandbox') {
    sandbox = rest[++i] || '';
    continue;
  }
  if (a === '-c' || a === '--config') {
    configs.push(rest[++i] || '');
    continue;
  }
  positionals.push(a);
}

let threadId = 'codex-thread-999';
let promptArg;
if (isResume) {
  threadId = positionals[0] || threadId;
  promptArg = positionals[1] || '-';
} else {
  promptArg = positionals[0] || '-';
}

const holdStdinMs = Number(process.env.FAKE_CODEX_HOLD_STDIN_MS || 0);
let prompt;
if (holdStdinMs > 0) {
  const buf = Buffer.alloc(32);
  let bytesRead = 0;
  try {
    bytesRead = fs.readSync(0, buf, 0, buf.length, null);
  } catch {}
  prompt = buf.subarray(0, bytesRead).toString('utf8') || 'partial';
  const stdinHolder = spawn(
    process.execPath,
    ['-e', `setTimeout(() => {}, ${Math.round(holdStdinMs)})`],
    {
      cwd: os.tmpdir(),
      detached: true,
      stdio: ['inherit', 'ignore', 'ignore'],
      windowsHide: true,
    }
  );
  stdinHolder.unref();
  if (process.env.FAKE_CODEX_STDIN_HOLDER_PID_FILE) {
    fs.writeFileSync(process.env.FAKE_CODEX_STDIN_HOLDER_PID_FILE, String(stdinHolder.pid));
  }
} else if (process.env.FAKE_CODEX_CLOSE_STDIN_EARLY === '1') {
  try {
    fs.closeSync(0);
  } catch {}
  prompt = 'truncated';
} else {
  prompt = promptArg === '-' ? fs.readFileSync(0, 'utf8') : promptArg;
}
const delayMs = Number(process.env.FAKE_CODEX_DELAY_MS || 0);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (process.env.FAKE_CODEX_TOUCH_FILE) {
  fs.writeFileSync(
    path.join(workspace, process.env.FAKE_CODEX_TOUCH_FILE),
    'touched by fake-codex\n'
  );
}

if (process.env.FAKE_CODEX_SPAWN_WORKER_PID_FILE) {
  const worker = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    cwd: os.tmpdir(),
    stdio: 'ignore',
    windowsHide: true,
  });
  fs.writeFileSync(process.env.FAKE_CODEX_SPAWN_WORKER_PID_FILE, String(worker.pid));
}

process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: threadId }) + '\n');
process.stdout.write(JSON.stringify({ type: 'turn.started' }) + '\n');

if (process.env.FAKE_CODEX_HANG === '1') {
  await sleep(60000);
  process.exit(0);
}

async function writeFlood(stream, bytes) {
  const chunk = Buffer.alloc(1024 * 1024, 0x78);
  stream.on('error', () => process.exit(0));
  for (let sent = 0; sent < bytes; sent += chunk.length) {
    if (!stream.write(chunk)) {
      await new Promise((r) => stream.once('drain', r));
    }
  }
}

const overflowBytes = Number(process.env.FAKE_CODEX_OVERFLOW_BYTES || 0);
const overflowStderrBytes = Number(process.env.FAKE_CODEX_OVERFLOW_STDERR_BYTES || 0);
if (overflowBytes > 0 || overflowStderrBytes > 0) {
  if (overflowBytes > 0) await writeFlood(process.stdout, overflowBytes);
  if (overflowStderrBytes > 0) await writeFlood(process.stderr, overflowStderrBytes);
  process.exit(0);
}

process.stdout.write(
  JSON.stringify({
    type: 'item.completed',
    item: {
      id: 'item_cmd_1',
      type: 'command_execution',
      command: 'git status --short',
      aggregated_output: 'clean',
      exit_code: 0,
      status: 'completed',
    },
  }) + '\n'
);

if (delayMs > 0) await sleep(delayMs);

if (process.env.FAKE_CODEX_FAIL === '1') {
  process.stdout.write(
    JSON.stringify({
      type: 'turn.failed',
      error: { message: 'Simulated codex turn failure' },
    }) + '\n'
  );
  process.exit(1);
}

const codexHome = process.env.CODEX_HOME ? ` codex_home=${process.env.CODEX_HOME}` : '';
const text =
  `Status: DONE\ncodex_model=${model} bypass=${bypass} sandbox=${sandbox} ` +
  `resumed=${isResume} thread=${threadId} configs=${configs.join(';')}` +
  `${codexHome}\nprompt_echo=${prompt}`;

const msgBuf = Buffer.from(
  JSON.stringify({
    type: 'item.completed',
    item: {
      id: 'item_msg_1',
      type: 'agent_message',
      text,
    },
  }) + '\n',
  'utf8'
);

const turnCompletedLine =
  JSON.stringify({
    type: 'turn.completed',
    usage: {
      input_tokens: 100,
      cached_input_tokens: 40,
      cache_write_input_tokens: 0,
      output_tokens: 30,
      reasoning_output_tokens: 10,
    },
  }) + '\n';

const lingerPipeMs = Number(process.env.FAKE_CODEX_LINGER_PIPE_MS || 0);
if (lingerPipeMs > 0) {
  const multiByteIdx = msgBuf.findIndex((b) => b >= 0x80);
  if (multiByteIdx >= 0 && multiByteIdx + 1 < msgBuf.length) {
    process.stdout.write(msgBuf.subarray(0, multiByteIdx + 1));
    await sleep(10);
    process.stdout.write(msgBuf.subarray(multiByteIdx + 1));
  } else {
    process.stdout.write(msgBuf);
  }
  const holder = spawn(
    process.execPath,
    ['-e', `setTimeout(() => {}, ${Math.round(lingerPipeMs)})`],
    {
      cwd: os.tmpdir(),
      detached: true,
      stdio: ['ignore', 'inherit', 'inherit'],
      windowsHide: true,
    }
  );
  holder.unref();
  if (process.env.FAKE_CODEX_HOLDER_PID_FILE) {
    fs.writeFileSync(process.env.FAKE_CODEX_HOLDER_PID_FILE, String(holder.pid));
  }
  process.stdout.write(turnCompletedLine, () => process.exit(0));
} else {
  process.stdout.write(msgBuf);
  process.stdout.write(turnCompletedLine);
}
