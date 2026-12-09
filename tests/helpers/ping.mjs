import fs from 'node:fs';
import path from 'node:path';
import { FAKE_FILES } from './paths.mjs';

// Records the argv/env that `doctor --ping` hands to the target CLI, then delegates to the fake.
export function writePingRecorder(root) {
  const wrapper = path.join(root, 'record-ping.mjs');
  fs.writeFileSync(
    wrapper,
    [
      "import fs from 'node:fs';",
      "import { spawnSync } from 'node:child_process';",
      'fs.writeFileSync(process.env.FAKE_PING_RECORD, JSON.stringify({',
      '  argv: process.argv.slice(2),',
      '  codexHome: process.env.CODEX_HOME || null,',
      '  codebuddyAuth: process.env.CODEBUDDY_AUTH_FILE_PATH || null,',
      '  secret: process.env.SECRET_API_KEY || null,',
      '}));',
      'const res = spawnSync(',
      '  process.execPath,',
      '  [process.env.FAKE_PING_TARGET, ...process.argv.slice(2)],',
      "  { stdio: ['inherit', 'inherit', 'inherit'], env: process.env }",
      ');',
      'process.exit(res.status ?? 1);',
    ].join('\n')
  );
  return wrapper;
}

export function isolatedPingEnv(ctx, targetId, wrapper, record) {
  const others = ['agy', 'codebuddy', 'codex', 'claude', 'dsh', 'grok', 'pi']
    .filter((id) => id !== targetId)
    .map((id) => [`${id.toUpperCase()}_BIN`, '']);
  return {
    ...Object.fromEntries(others),
    [`${targetId.toUpperCase()}_BIN`]: wrapper,
    PATH: '',
    HOME: ctx.home,
    USERPROFILE: ctx.home,
    FAKE_PING_TARGET: FAKE_FILES[targetId],
    FAKE_PING_RECORD: record,
  };
}
