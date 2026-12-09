import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildBatchRunningSummary } from '../../src/runtime/jobs/batch-wait.mjs';
import { boundSnapshot } from '../../src/runtime/observation.mjs';
import { agent } from '../../src/runtime/flow/index.mjs';
import { loadState } from '../../src/runtime/jobs/store.mjs';
import { FAKE_FILES, MCP_SERVER } from '../helpers/paths.mjs';
import { makeTempGitRepo, rmFlowDir, runFlowCospan } from '../helpers/flow.mjs';
import { buildChildEnv, rmTree, runCospan } from '../helpers/windows.mjs';

const NO_TOOLS = /\btools=none\b/;

function rejection(target) {
  return (
    `\`--no-tools\` is not supported for target "${target}" ` + '(supported: codebuddy, claude, pi)'
  );
}

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cospan-no-tools-'));
  const cwd = path.join(root, 'workspace');
  const home = path.join(root, 'cospan-home');
  fs.mkdirSync(cwd);
  const env = buildChildEnv({
    COSPAN_HOME: home,
    COSPAN_CONFIG_DIR: home,
    COSPAN_NO_UPDATE_CHECK: '1',
    ...Object.fromEntries(
      Object.entries(FAKE_FILES).map(([id, file]) => [`${id.toUpperCase()}_BIN`, file])
    ),
  });
  const pending = new Set();
  const run = (args, overrides) => runCospan(args, { cwd, env: { ...env, ...overrides } });
  const ok = (args, overrides) => {
    const result = run(args, overrides);
    assert.equal(result.code, 0, result.stdout + result.stderr);
    return result;
  };
  const track = (id) => {
    assert.ok(id, 'expected a job ID');
    pending.add(id);
    return id;
  };
  const start = (args, overrides) => {
    const record = JSON.parse(ok([...args, '--json'], overrides).stdout);
    track(record.job_id);
    return record;
  };
  const wait = (id) => {
    const { stdout } = ok(['wait', id, '--timeout', '30s']);
    pending.delete(id);
    return stdout;
  };
  t.after(() => {
    for (const id of pending) {
      run(['cancel', id]);
      run(['wait', id, '--timeout', '30s']);
    }
    rmTree(root);
  });
  return { cwd, home, env, run, ok, start, wait, track };
}

function assertStoredAccess(ok, id, { noTools, readonly }) {
  const job = JSON.parse(ok(['status', id]).stdout);
  const spec = JSON.parse(fs.readFileSync(job.spec_file, 'utf8'));
  for (const record of [job, spec]) {
    assert.equal(record.no_tools, noTools);
    assert.equal(record.readonly, readonly);
  }
}

function assertNoToolsReadOnly(record) {
  assert.equal(record.no_tools, true);
  assert.equal(record.readonly, true);
}

function loadFlowJobs(repo, cfgDir) {
  const prevHome = process.env.COSPAN_HOME;
  const prevDir = process.env.COSPAN_CONFIG_DIR;
  process.env.COSPAN_HOME = cfgDir;
  delete process.env.COSPAN_CONFIG_DIR;
  try {
    return loadState(repo).jobs.map((job) => ({
      ...job,
      result:
        job.result_file && fs.existsSync(job.result_file)
          ? fs.readFileSync(job.result_file, 'utf8')
          : '',
    }));
  } finally {
    if (prevHome === undefined) delete process.env.COSPAN_HOME;
    else process.env.COSPAN_HOME = prevHome;
    if (prevDir === undefined) delete process.env.COSPAN_CONFIG_DIR;
    else process.env.COSPAN_CONFIG_DIR = prevDir;
  }
}

function assertNoToolsJob(job) {
  assert.equal(job.target, 'pi');
  assert.equal(job.no_tools, true);
  assert.equal(job.readonly, false);
  assert.match(job.result, /tools=none no_mcp=true/);
  assert.doesNotMatch(job.result, /tools=read,grep,find,ls/);
}

for (const [target, readonlyOutput] of [
  ['pi', /tools=read,grep,find,ls no_mcp=true/],
  ['codebuddy', /tools=Read,Glob,Grep mcp=disabled/],
  ['claude', /disallowed=Edit,Write,NotebookEdit/],
]) {
  test(`${target} supports no-tools for ask, send, continue, and restart`, (t) => {
    const { ok, start, wait } = setup(t);
    const args = ['--to', target, '--no-tools', '--prompt', 'Answer from this prompt'];
    const ask = ok(['ask', ...args]);
    assert.match(ask.stderr, /access=no-tools/);
    assert.match(ask.stdout, NO_TOOLS);
    if (target === 'pi') assert.match(ask.stdout, /no_mcp=true/);
    else assert.match(ask.stdout, /mcp=disabled/);

    const sent = ok(['send', ...args, '--wait', '--timeout', '30s']);
    assert.match(sent.stderr, /access=no-tools/);
    assert.match(sent.stdout, NO_TOOLS);
    assert.match(sent.stdout, /Access mode: READ-ONLY/);
    const id = /^# Job (\S+)/.exec(sent.stdout)?.[1];
    assert.ok(id, sent.stdout);
    assertStoredAccess(ok, id, { noTools: true, readonly: false });
    assertNoToolsReadOnly(JSON.parse(ok(['observe', id]).stdout));

    const followUp = ['continue', '--id', id, '--prompt', 'Follow up'];
    const inherited = start(followUp);
    assert.equal(inherited.no_tools, true);
    assert.match(wait(inherited.job_id), NO_TOOLS);
    assertStoredAccess(ok, inherited.job_id, { noTools: true, readonly: false });

    const changed = start([...followUp, '--readonly']);
    const changedOutput = wait(changed.job_id);
    assert.doesNotMatch(changedOutput, NO_TOOLS);
    assert.match(changedOutput, readonlyOutput);
    assertStoredAccess(ok, changed.job_id, { noTools: false, readonly: true });

    const restarted = ok(['restart', id, '--wait']);
    assert.match(restarted.stdout, NO_TOOLS);
    assert.match(restarted.stdout, /resumed=false/);
    const restartedId = /^# Job (\S+)/.exec(restarted.stdout)?.[1];
    assert.ok(restartedId, restarted.stdout);
    assertStoredAccess(ok, restartedId, { noTools: true, readonly: false });
  });
}

test('claude no-tools surfaces upstream --strict-mcp-config policy errors', (t) => {
  const { run } = setup(t);
  const out = run(['ask', '--to', 'claude', '--no-tools', '--prompt', 'x'], {
    FAKE_CLAUDE_MCP_POLICY_ERROR: '1',
  });
  assert.equal(out.code, 1, out.stdout + out.stderr);
  assert.match(out.stderr, /enterprise MCP policy forbids --strict-mcp-config/);
  assert.equal(out.stdout, '');
});

test('live observations and batch summaries report no-tools as read-only', (t) => {
  const { start, run } = setup(t);
  const { job_id: id } = start(['send', '--to', 'pi', '--no-tools', '--prompt', 'Slow task'], {
    FAKE_PI_DELAY_MS: '60000',
  });
  const observed = run(['observe', id]);
  assert.equal(observed.code, 2, observed.stdout + observed.stderr);
  const snapshot = JSON.parse(observed.stdout);
  assertNoToolsReadOnly(snapshot);

  const compact = boundSnapshot({ ...snapshot, native: Array(5000).fill(0) });
  assert.equal(compact.truncated, true);
  assertNoToolsReadOnly(compact);
  assert.ok(Buffer.byteLength(JSON.stringify(compact) + '\n') <= 8192);

  const status = run(['status', id]);
  assert.equal(status.code, 2, status.stdout + status.stderr);
  const job = JSON.parse(status.stdout);
  const summary = buildBatchRunningSummary([{ job, status: 'running' }]);
  assertNoToolsReadOnly(summary.jobs[0]);
});

test('restart can switch between no-tools and readonly', (t) => {
  const { ok, start, wait } = setup(t);
  const seed = start(['send', '--to', 'pi', '--readonly', '--prompt', 'Seed']);
  wait(seed.job_id);
  const disabled = ok(['restart', seed.job_id, '--no-tools', '--wait']);
  assert.match(disabled.stdout, NO_TOOLS);
  const id = /^# Job (\S+)/.exec(disabled.stdout)?.[1];
  assert.ok(id, disabled.stdout);
  assertStoredAccess(ok, id, { noTools: true, readonly: false });
  const readonly = ok(['restart', id, '--readonly', '--wait']);
  assert.doesNotMatch(readonly.stdout, NO_TOOLS);
  assert.match(readonly.stdout, /tools=read,grep,find,ls no_mcp=true/);
});

test('no-tools warns if the workspace changes while a raw job is running', (t) => {
  const { cwd, ok } = setup(t);
  const git = spawnSync('git', ['init', '-q'], { cwd, windowsHide: true });
  assert.equal(git.status, 0, String(git.stderr));
  const { stdout } = ok(
    ['send', '--to', 'claude', '--no-tools', '--raw', '--wait', '--prompt', 'Hi'],
    {
      FAKE_CLAUDE_TOUCH_FILE: 'unexpected.txt',
    }
  );
  assert.doesNotMatch(stdout, /Access mode: READ-ONLY/);
  assert.match(stdout, /\[cospan warning\] Job ran with --no-tools/);
  assert.match(stdout, /unexpected\.txt/);
});

test('unsupported targets reject ask and send before creating job artifacts', (t) => {
  const { home, run } = setup(t);
  for (const target of ['codex', 'agy', 'dsh', 'grok']) {
    for (const command of ['ask', 'send']) {
      const out = run([command, '--to', target, '--no-tools', '--prompt', 'Never launched']);
      assert.equal(out.code, 1, out.stdout + out.stderr);
      assert.ok(out.stderr.includes(rejection(target)), out.stderr);
      assert.equal(out.stdout, '');
      assert.equal(fs.existsSync(home), false);
    }
  }
});

test('unsupported targets reject no-tools follow-ups before validating the new inputs', (t) => {
  const { ok, run, start, wait } = setup(t);
  const { job_id: id } = start(['send', '--to', 'codex', '--prompt', 'Seed']);
  wait(id);
  const job = JSON.parse(ok(['status', id]).stdout);
  const jobsDir = path.dirname(job.spec_file);
  const artifacts = fs.readdirSync(jobsDir);

  for (const args of [
    ['continue', '--id', id],
    ['restart', id, '--timeout', 'invalid'],
  ]) {
    const out = run([...args, '--no-tools']);
    assert.equal(out.code, 1, out.stdout + out.stderr);
    assert.ok(out.stderr.includes(rejection('codex')), out.stderr);
    assert.equal(out.stdout, '');
    assert.deepEqual(fs.readdirSync(jobsDir), artifacts);
  }
});

test('all four commands reject combining no-tools with readonly', (t) => {
  const { run, home } = setup(t);
  for (const args of [
    ['send', '--to', 'pi'],
    ['ask', '--to', 'pi'],
    ['continue', '--id', 'unknown'],
    ['restart', 'unknown'],
  ]) {
    const out = run([...args, '--no-tools', '--readonly']);
    assert.equal(out.code, 1, out.stdout + out.stderr);
    assert.match(out.stderr, /cannot combine `--no-tools` and `--readonly`/);
    assert.equal(fs.existsSync(home), false);
  }
});

test('cospan flow spawn rejects per-invocation access flags', (t) => {
  const { run } = setup(t);
  for (const flag of ['--no-tools', '--readonly']) {
    const out = run(['flow', 'spawn', 'worker', flag, '--prompt', 'x']);
    assert.equal(out.code, 1, out.stdout + out.stderr);
    assert.match(out.stderr, /uses worker roster access settings/);
  }
});

test('stdio MCP exposes and forwards no_tools for ask, send, and continue', (t) => {
  const { cwd, env, home, start, wait, track } = setup(t);
  const rpc = (method, params) => {
    const call = spawnSync(process.execPath, [MCP_SERVER], {
      cwd,
      env,
      input: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) + '\n',
      encoding: 'utf8',
      timeout: 30000,
      windowsHide: true,
    });
    assert.ifError(call.error);
    assert.equal(call.status, 0, call.stderr);
    const response = JSON.parse(call.stdout);
    assert.ok(response.result, call.stdout);
    return response.result;
  };
  const { tools } = rpc('tools/list', {});
  const call = (name, args) =>
    rpc('tools/call', { name, arguments: { cwd, no_tools: true, prompt: 'MCP task', ...args } });
  for (const name of ['cospan_ask', 'cospan_send', 'cospan_continue']) {
    const schema = tools.find((tool) => tool.name === name).inputSchema.properties.no_tools;
    assert.equal(schema.type, 'boolean');
    for (const phrase of ['pi', 'codebuddy', 'claude', 'Mutually exclusive with readonly']) {
      assert.ok(schema.description.includes(phrase));
    }
    if (name === 'cospan_continue') {
      assert.match(schema.description, /Omit or set false to inherit the prior job's mode/);
    }
  }
  for (const name of ['cospan_ask', 'cospan_send']) {
    const rejected = call(name, { to: 'codex' });
    assert.equal(rejected.isError, true);
    assert.ok(rejected.content[0].text.includes(rejection('codex')));
    assert.equal(fs.existsSync(home), false);
  }

  const ask = call('cospan_ask', { to: 'pi' });
  assert.equal(ask.isError, false, JSON.stringify(ask));
  assert.match(ask.content[0].text, /tools=none no_mcp=true/);

  const seed = start(['send', '--to', 'pi', '--readonly', '--prompt', 'Seed']);
  wait(seed.job_id);
  for (const [name, args] of [
    ['cospan_send', { to: 'pi' }],
    ['cospan_continue', { id: seed.job_id }],
  ]) {
    const launched = call(name, args);
    assert.equal(launched.isError, false, JSON.stringify(launched));
    const record = JSON.parse(launched.content[0].text);
    const id = track(record.job_id);
    assert.equal(record.no_tools, true);
    assert.equal(record.readonly, false);
    assert.match(wait(id), /tools=none no_mcp=true/);
  }
});

test('cospan-flow agent() rejects unsupported or conflicting noTools upfront', () => {
  assert.throws(() => agent('codex/gpt-6.2-sol', { noTools: true }), {
    message: rejection('codex'),
  });
  assert.throws(() => agent('pi', { readonly: true, noTools: true }), /cannot combine/);
});

test('cospan-flow noTools turns run pi without tools and preserve it on continue', () => {
  const repo = makeTempGitRepo();
  const cfgDir = `${repo}-cospan-cfg`;
  try {
    const flowFile = path.join(repo, 'no-tools-flow.mjs');
    fs.writeFileSync(
      flowFile,
      [
        "import assert from 'node:assert/strict';",
        "import { agent } from 'cospan/flow';",
        "const untooled = agent('pi/magpie/auto/deepseek-v4.1-flash', { noTools: true });",
        'export default async ({ prompt }) => {',
        '  const turn = await untooled.run(prompt);',
        '  assert.equal(turn.noTools, true);',
        '  assert.equal(turn.readonly, false);',
        '  assert.equal(turn.rawJob.no_tools, true);',
        '  assert.match(turn.text, /tools=none no_mcp=true/);',
        '  const followUp = await turn.continue("Follow-up turn");',
        '  assert.equal(followUp.noTools, true);',
        '  assert.equal(followUp.readonly, false);',
        '  assert.match(followUp.text, /tools=none no_mcp=true/);',
        '  return `FLOW_NOTOOLS_OK ${followUp.sessionId === turn.sessionId}`;',
        '};',
      ].join('\n')
    );

    const res = runFlowCospan(['flow', flowFile, '--foreground', '--prompt', 'Check tools'], {
      cwd: repo,
      env: { PI_BIN: FAKE_FILES.pi },
    });
    assert.equal(res.code, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /FLOW_NOTOOLS_OK true/);

    process.env.COSPAN_HOME = cfgDir;
    const jobs = loadState(repo).jobs.filter((job) => job.target === 'pi');
    delete process.env.COSPAN_HOME;
    assert.equal(jobs.length, 2);
    for (const job of jobs) {
      assert.equal(job.no_tools, true);
      assert.equal(job.readonly, false);
    }
    assert.equal(jobs[1].continued_from, jobs[0].id);
  } finally {
    delete process.env.COSPAN_HOME;
    rmFlowDir(repo);
    rmFlowDir(cfgDir);
  }
});

test('cospan-flow synthesize keeps noTools for analysts and the synthesizer', () => {
  const repo = makeTempGitRepo();
  const cfgDir = `${repo}-cospan-cfg`;
  try {
    const flowFile = path.join(repo, 'synth-no-tools-flow.mjs');
    fs.writeFileSync(
      flowFile,
      [
        "import assert from 'node:assert/strict';",
        "import { agent, synthesize } from 'cospan/flow';",
        "const analyst = agent('pi/magpie/auto/deepseek-v4.1-flash', { noTools: true });",
        "const synthesizer = agent('pi/magpie/auto/deepseek-v4.1-flash', { noTools: true });",
        'export default async ({ prompt }) => {',
        '  const result = await synthesize(prompt, { agents: [analyst, analyst], synthesizer });',
        '  for (const proposal of result.proposals) {',
        '    assert.equal(proposal.noTools, true);',
        '    assert.equal(proposal.readonly, false);',
        '    assert.match(proposal.text, /tools=none no_mcp=true/);',
        '    assert.doesNotMatch(proposal.text, /tools=read,grep,find,ls/);',
        '  }',
        '  assert.match(result.text, /tools=none no_mcp=true/);',
        '  assert.doesNotMatch(result.text, /tools=read,grep,find,ls/);',
        '  return `FLOW_SYNTH_NOTOOLS_OK ${result.proposals.length}`;',
        '};',
      ].join('\n')
    );

    const res = runFlowCospan(['flow', flowFile, '--foreground', '--prompt', 'Check tools'], {
      cwd: repo,
      env: { PI_BIN: FAKE_FILES.pi },
    });
    assert.equal(res.code, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /FLOW_SYNTH_NOTOOLS_OK 2/);

    const jobs = loadFlowJobs(repo, cfgDir).filter((job) => job.target === 'pi');
    assert.equal(jobs.length, 3);
    for (const job of jobs) assertNoToolsJob(job);
    assert.deepEqual(jobs.map((job) => job.flow_role).sort(), [
      'analyst-1',
      'analyst-2',
      'synthesizer',
    ]);
  } finally {
    rmFlowDir(repo);
    rmFlowDir(cfgDir);
  }
});

test('cospan-flow refine keeps noTools for initial and confirmation LLM evaluations', () => {
  const repo = makeTempGitRepo();
  const cfgDir = `${repo}-cospan-cfg`;
  try {
    const flowFile = path.join(repo, 'refine-no-tools-flow.mjs');
    fs.writeFileSync(
      flowFile,
      [
        "import assert from 'node:assert/strict';",
        "import { agent, refine } from 'cospan/flow';",
        "const writer = agent('pi/magpie/auto/deepseek-v4.1-flash', { noTools: true });",
        "const evaluator = agent('pi/magpie/auto/deepseek-v4.1-flash', { noTools: true });",
        'export default async ({ prompt }) => {',
        '  const session = await writer.run(prompt);',
        '  assert.equal(session.noTools, true);',
        '  const refined = await refine(session, {',
        '    evaluator,',
        "    criteria: 'NO_TOOLS_CRITERIA',",
        '    maxRounds: 1,',
        '  });',
        "  assert.equal(refined.verdict, 'pass');",
        '  assert.equal(refined.rounds, 1);',
        "  assert.deepEqual(refined.evaluations.map((e) => e.verdict), ['revise', 'pass']);",
        '  return `FLOW_REFINE_NOTOOLS_OK ${refined.rounds}`;',
        '};',
      ].join('\n')
    );

    const res = runFlowCospan(['flow', flowFile, '--foreground', '--prompt', 'Refine tools'], {
      cwd: repo,
      env: { PI_BIN: FAKE_FILES.pi },
    });
    assert.equal(res.code, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /FLOW_REFINE_NOTOOLS_OK 1/);

    const jobs = loadFlowJobs(repo, cfgDir).filter((job) => job.target === 'pi');
    assert.equal(jobs.length, 4);
    for (const job of jobs) assertNoToolsJob(job);
    const evaluatorJobs = jobs.filter((job) => job.flow_role === 'evaluator');
    assert.equal(evaluatorJobs.length, 2);
    for (const job of evaluatorJobs) assertNoToolsJob(job);
  } finally {
    rmFlowDir(repo);
    rmFlowDir(cfgDir);
  }
});

test('cospan-flow continue keeps noTools and rejects conflicting access', () => {
  const repo = makeTempGitRepo();
  const cfgDir = `${repo}-cospan-cfg`;
  try {
    const flowFile = path.join(repo, 'continue-access-flow.mjs');
    fs.writeFileSync(
      flowFile,
      [
        "import assert from 'node:assert/strict';",
        "import { agent } from 'cospan/flow';",
        "const untooled = agent('pi/magpie/auto/deepseek-v4.1-flash', { noTools: true });",
        'export default async ({ prompt }) => {',
        '  const turn = await untooled.run(prompt);',
        '  const followUp = await turn.continue("Explicit noTools", {',
        '    readonly: false,',
        '    noTools: true,',
        '  });',
        '  assert.equal(followUp.noTools, true);',
        '  assert.equal(followUp.readonly, false);',
        '  assert.match(followUp.text, /tools=none no_mcp=true/);',
        '  assert.throws(',
        '    () => turn.continue("Conflict", { readonly: true, noTools: true }),',
        '    /cannot combine/',
        '  );',
        '  return "FLOW_CONTINUE_ACCESS_OK";',
        '};',
      ].join('\n')
    );

    const res = runFlowCospan(['flow', flowFile, '--foreground', '--prompt', 'Check access'], {
      cwd: repo,
      env: { PI_BIN: FAKE_FILES.pi },
    });
    assert.equal(res.code, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /FLOW_CONTINUE_ACCESS_OK/);

    const jobs = loadFlowJobs(repo, cfgDir).filter((job) => job.target === 'pi');
    assert.equal(jobs.length, 2);
    for (const job of jobs) {
      assert.equal(job.no_tools, true);
      assert.equal(job.readonly, false);
    }
  } finally {
    rmFlowDir(repo);
    rmFlowDir(cfgDir);
  }
});

test('cospan-flow surfaces an unsupported noTools agent as a failed flow job', () => {
  const repo = makeTempGitRepo();
  const cfgDir = `${repo}-cospan-cfg`;
  try {
    const flowFile = path.join(repo, 'bad-no-tools-flow.mjs');
    fs.writeFileSync(
      flowFile,
      [
        "import { agent } from 'cospan/flow';",
        "const unsupported = agent('codex/gpt-6.2-sol', { noTools: true });",
        'export default ({ prompt }) => unsupported.run(prompt);',
      ].join('\n')
    );
    const res = runFlowCospan(['flow', flowFile, '--foreground', '--prompt', 'Never runs'], {
      cwd: repo,
    });
    assert.notEqual(res.code, 0, res.stdout + res.stderr);
    assert.match(res.stdout + res.stderr, /--no-tools.* is not supported for target "codex"/);
  } finally {
    rmFlowDir(repo);
    rmFlowDir(cfgDir);
  }
});

test('cospan-flow orchestrate forwards noTools workers through flow spawn', () => {
  const repo = makeTempGitRepo();
  const cfgDir = `${repo}-cospan-cfg`;
  try {
    const flowFile = path.join(repo, 'orch-no-tools-flow.mjs');
    fs.writeFileSync(
      flowFile,
      [
        "import { agent, orchestrate } from 'cospan/flow';",
        "const lead = agent('agy/gemini-4-neon', { effort: 'high' });",
        "const worker = agent('pi/magpie/auto/deepseek-v4.1-flash', {",
        "  noTools: true, description: 'Untooled sub-task worker.',",
        '});',
        'export default async ({ prompt }) => {',
        '  const session = await orchestrate(prompt, { lead, workers: { worker } });',
        '  return session.text;',
        '};',
      ].join('\n')
    );

    const res = runFlowCospan(['flow', flowFile, '--foreground', '--prompt', 'Build the API'], {
      cwd: repo,
      env: { PI_BIN: FAKE_FILES.pi },
    });
    assert.equal(res.code, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /tools=none no_mcp=true/);

    process.env.COSPAN_HOME = cfgDir;
    const spawned = loadState(repo).jobs.filter(
      (job) => job.target === 'pi' && job.flow_role === 'worker'
    );
    delete process.env.COSPAN_HOME;
    assert.equal(spawned.length, 3);
    for (const job of spawned) {
      assert.equal(job.no_tools, true);
      assert.equal(job.readonly, false);
    }
  } finally {
    delete process.env.COSPAN_HOME;
    rmFlowDir(repo);
    rmFlowDir(cfgDir);
  }
});
