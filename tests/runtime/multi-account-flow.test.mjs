import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeTempGitRepo, rmTree } from '../helpers/windows.mjs';
import { runFlowCospan } from '../helpers/flow.mjs';
import { loadState, workspaceStateDir } from '../../src/runtime/jobs/store.mjs';

const FILE_AUTH_FLAG = 'cli_auth_credentials_store="file"';
const FLOW_SECRET = 'sk-flow-secret-777';

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
  return file;
}

function listFiles(dir, suffix) {
  const found = [];
  const walk = (current) => {
    if (!fs.existsSync(current)) return;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (full.endsWith(suffix)) found.push(full);
    }
  };
  walk(dir);
  return found;
}

function readAll(dir, suffix) {
  return listFiles(dir, suffix)
    .map((file) => fs.readFileSync(file, 'utf8'))
    .join('\n');
}

test(
  'cospan-flow agent account injects env/file auth, inherits, and rejects ' + 'CODEX_HOME switches',
  () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cospan-acct-flow-'));
    const repo = makeTempGitRepo(root);
    const cfgDir = `${repo}-cospan-cfg`;
    const workHome = path.join(repo, 'codex-work');
    const personalHome = path.join(repo, 'codex-personal');
    try {
      writeJson(path.join(cfgDir, 'config.json'), {
        accounts: {
          codex: {
            work: { codex_home: workHome, env: { FLOW_SECRET } },
            personal: { codex_home: personalHome },
          },
        },
      });
      const flowFile = path.join(repo, 'acct-flow.mjs');
      fs.writeFileSync(
        flowFile,
        [
          "import assert from 'node:assert/strict';",
          "import { agent } from 'cospan/flow';",
          "const coder = agent('codex/gpt-6.2-sol', { account: 'work' });",
          `const WORK = ${JSON.stringify(workHome)};`,
          `const PERSONAL = ${JSON.stringify(personalHome)};`,
          `const AUTH = ${JSON.stringify(FILE_AUTH_FLAG)};`,
          'export default async ({ prompt }) => {',
          '  const t1 = await coder.run(prompt);',
          "  assert.equal(t1.account, 'work');",
          '  assert.ok(t1.text.includes(`codex_home=${WORK}`), t1.text);',
          '  assert.ok(t1.text.includes(AUTH), t1.text);',
          '  const t2 = await t1.continue("inherit");',
          "  assert.equal(t2.account, 'work');",
          '  assert.ok(t2.text.includes(`codex_home=${WORK}`), t2.text);',
          '  await assert.rejects(',
          '    () => t2.continue("switch", { account: "personal" }),',
          '    /belongs to CODEX_HOME/',
          '  );',
          '  const t3 = await coder.run("fresh personal", { account: "personal" });',
          "  assert.equal(t3.account, 'personal');",
          '  assert.ok(t3.text.includes(`codex_home=${PERSONAL}`), t3.text);',
          '  const t4 = await t3.continue("stay");',
          "  assert.equal(t4.account, 'personal');",
          '  assert.ok(t4.text.includes(`codex_home=${PERSONAL}`), t4.text);',
          '  await assert.rejects(',
          '    () => t4.continue("reset", { account: "default" }),',
          '    /belongs to CODEX_HOME/',
          '  );',
          '  const t5 = await coder.run("fresh default", { account: "default" });',
          '  assert.equal(t5.account, null);',
          '  assert.ok(!t5.text.includes("codex_home="), t5.text);',
          '  assert.ok(!t5.text.includes(AUTH), t5.text);',
          '  const t6 = await t5.continue("stay reset");',
          '  assert.equal(t6.account, null);',
          '  assert.ok(!t6.text.includes("codex_home="), t6.text);',
          '  return "ACCT_FLOW_OK " + [t1, t2, t3, t4, t5, t6].map((t) => t.account).join(",");',
          '};',
        ].join('\n')
      );
      const res = runFlowCospan(['flow', flowFile, '--foreground', '--prompt', 'account flow'], {
        cwd: repo,
        env: { COSPAN_CONFIG: '', CODEX_HOME: '', CODEBUDDY_AUTH_FILE_PATH: '' },
      });
      assert.equal(res.code, 0, res.stdout + res.stderr);
      assert.match(res.stdout, /ACCT_FLOW_OK work,work,personal,personal,,/);

      process.env.COSPAN_HOME = cfgDir;
      let stateText;
      let specText;
      let logText;
      try {
        stateText = fs.readFileSync(path.join(workspaceStateDir(repo), 'state.json'), 'utf8');
        const state = JSON.parse(stateText);
        const codexJobs = state.jobs.filter((job) => job.target === 'codex');
        assert.deepEqual(
          codexJobs.map((job) => job.account),
          ['work', 'work', 'personal', 'personal', null, null]
        );
        specText = readAll(workspaceStateDir(repo), '.spec.json');
        logText = readAll(workspaceStateDir(repo), '.log');
      } finally {
        delete process.env.COSPAN_HOME;
      }
      // Deliverable bodies echo CODEX_HOME by design in the fake; metadata must stay clean.
      for (const text of [stateText, specText, logText]) {
        for (const needle of [FLOW_SECRET, 'FLOW_SECRET', 'CODEX_HOME', workHome, personalHome]) {
          assert.ok(!text.includes(needle), `leaked ${needle}`);
        }
      }
    } finally {
      rmTree(root);
      rmTree(cfgDir);
    }
  }
);

test('cospan-flow orchestrate forwards worker account to flow spawn', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cospan-acct-orch-'));
  const repo = makeTempGitRepo(root);
  const cfgDir = `${repo}-cospan-cfg`;
  const workerHome = path.join(repo, 'codex-worker');
  try {
    writeJson(path.join(cfgDir, 'config.json'), {
      accounts: { codex: { work: { codex_home: workerHome } } },
    });
    const flowFile = path.join(repo, 'orch-acct-flow.mjs');
    fs.writeFileSync(
      flowFile,
      [
        "import { agent, orchestrate } from 'cospan/flow';",
        "const lead = agent('agy/gemini-4-neon', { effort: 'high' });",
        "const worker = agent('codex/gpt-6.2-sol', {",
        "  account: 'work', description: 'Account worker.',",
        '});',
        'export default async ({ prompt }) => {',
        '  const session = await orchestrate(prompt, { lead, workers: { worker } });',
        '  return session.text;',
        '};',
      ].join('\n')
    );
    const res = runFlowCospan(['flow', flowFile, '--foreground', '--prompt', 'Build the API'], {
      cwd: repo,
      env: { COSPAN_CONFIG: '', CODEX_HOME: '', CODEBUDDY_AUTH_FILE_PATH: '' },
    });
    assert.equal(res.code, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /Orchestrator dynamically spawned 3 workers/);

    process.env.COSPAN_HOME = cfgDir;
    let spawned;
    let specs;
    try {
      spawned = loadState(repo).jobs.filter(
        (job) => job.target === 'codex' && job.flow_role === 'worker'
      );
      specs = readAll(workspaceStateDir(repo), '.spec.json');
    } finally {
      delete process.env.COSPAN_HOME;
    }
    assert.equal(spawned.length, 3);
    assert.ok(spawned.every((job) => job.account === 'work'));
    assert.ok(!specs.includes(workerHome), 'account path leaked into specs');
    assert.ok(!specs.includes('CODEX_HOME'), 'CODEX_HOME leaked into specs');
  } finally {
    rmTree(root);
    rmTree(cfgDir);
  }
});
