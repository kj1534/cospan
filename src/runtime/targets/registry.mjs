import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { cospanHomeDir, targetsFilePath } from './config.mjs';

export function loadPinnedTargets() {
  try {
    const parsed = JSON.parse(fs.readFileSync(targetsFilePath(), 'utf8'));
    return parsed?.targets && typeof parsed.targets === 'object' ? parsed.targets : {};
  } catch {
    return {};
  }
}

export function savePinnedTargets(targets) {
  const dir = cospanHomeDir();
  fs.mkdirSync(dir, { recursive: true });
  const payload = {
    updated_at: new Date().toISOString(),
    targets,
  };
  fs.writeFileSync(targetsFilePath(), JSON.stringify(payload, null, 2) + '\n');
  return targetsFilePath();
}

function nvmPiCandidates(home) {
  const versions = path.join(home, '.nvm', 'versions', 'node');
  try {
    return fs
      .readdirSync(versions, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^v\d+\.\d+\.\d+$/.test(entry.name))
      .map((entry) => entry.name)
      .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
      .map((version) => path.join(versions, version, 'bin', 'pi'));
  } catch {
    return [];
  }
}

const CANDIDATE_SPECS = {
  agy: {
    envVar: 'AGY_BIN',
    binName: 'agy',
    phase: 1,
    winProgramSubpath: ['Antigravity', 'bin', 'agy'],
    posixFallbacks: (home) => [
      path.join(home, '.local', 'bin', 'agy'),
      '/opt/homebrew/bin/agy',
      '/usr/local/bin/agy',
    ],
  },
  codebuddy: {
    envVar: 'CODEBUDDY_BIN',
    binName: 'codebuddy',
    phase: 1,
    winProgramSubpath: ['codebuddy', 'bin', 'codebuddy'],
    posixFallbacks: (home) => [
      path.join(home, '.local', 'bin', 'codebuddy'),
      '/opt/homebrew/bin/codebuddy',
      '/usr/local/bin/codebuddy',
      path.join(home, '.npm-global', 'bin', 'codebuddy'),
    ],
  },
  codex: {
    envVar: 'CODEX_BIN',
    binName: 'codex',
    phase: 1,
    winProgramSubpath: ['Codex', 'bin', 'codex'],
    posixFallbacks: (home) => [
      '/opt/homebrew/bin/codex',
      path.join(home, '.local', 'bin', 'codex'),
      '/usr/local/bin/codex',
      '/Applications/Codex.app/Contents/Resources/codex',
    ],
  },
  claude: {
    envVar: 'CLAUDE_BIN',
    binName: 'claude',
    phase: 1,
    winProgramSubpath: ['claude', 'bin', 'claude'],
    posixFallbacks: (home) => [
      '/opt/homebrew/bin/claude',
      path.join(home, '.local', 'bin', 'claude'),
      '/usr/local/bin/claude',
    ],
  },
  dsh: {
    envVar: 'DSH_BIN',
    binName: 'dsh',
    phase: 1,
    winProgramSubpath: ['DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin', 'dsh'],
    posixFallbacks: (home) => [
      '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh',
      path.join(home, '.local', 'bin', 'dsh'),
      '/opt/homebrew/bin/dsh',
    ],
  },
  grok: {
    envVar: 'GROK_BIN',
    binName: 'grok',
    phase: 1,
    winProgramSubpath: ['Grok', 'bin', 'grok'],
    winFallbacks: (home) => [path.join(home, '.grok', 'bin', 'grok')],
    posixFallbacks: (home) => [
      path.join(home, '.grok', 'bin', 'grok'),
      path.join(home, '.local', 'bin', 'grok'),
      '/opt/homebrew/bin/grok',
      '/usr/local/bin/grok',
    ],
  },
  pi: {
    envVar: 'PI_BIN',
    binName: 'pi',
    phase: 1,
    winProgramSubpath: ['pi', 'bin', 'pi'],
    posixFallbacks: (home) => [
      path.join(home, '.local', 'bin', 'pi'),
      ...nvmPiCandidates(home),
      '/opt/homebrew/bin/pi',
      '/usr/local/bin/pi',
      path.join(home, '.npm-global', 'bin', 'pi'),
      path.join(home, '.volta', 'bin', 'pi'),
      path.join(path.dirname(process.execPath), 'pi'),
    ],
  },
};

function isExecutableFile(filePath, { allowNodeScript = true } = {}) {
  if (!filePath) return false;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (allowNodeScript && /\.(mjs|cjs|js)$/i.test(filePath)) return true;
    if (process.platform !== 'win32') fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveWithExts(stem, platform = process.platform) {
  const exts = platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const ext of exts) {
    const full = stem + ext;
    if (isExecutableFile(full)) return full;
  }
  return null;
}

function whichBinary(binName, env = process.env, platform = process.platform) {
  const pathEnv = env.PATH || '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const rawDir of dirs) {
    const dir = rawDir.replace(/^"|"$/g, '');
    const found = resolveWithExts(path.join(dir, binName), platform);
    if (found) return found;
  }
  return null;
}

function fallbackCandidates(spec, platform = process.platform) {
  const home = platform === 'win32' ? process.env.USERPROFILE || os.homedir() : os.homedir();
  if (platform !== 'win32') return spec.posixFallbacks(home);
  const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  return [
    ...(spec.winFallbacks ? spec.winFallbacks(home) : []),
    path.join(appData, 'npm', spec.binName),
    path.join(home, '.local', 'bin', spec.binName),
    path.join(localAppData, 'Programs', ...spec.winProgramSubpath),
  ];
}

export function resolveTargetBinary(targetId) {
  const spec = CANDIDATE_SPECS[targetId];
  if (!spec) return null;

  const fromEnv = process.env[spec.envVar];
  if (fromEnv) return fromEnv;

  const pinned = loadPinnedTargets()[targetId]?.binary;
  if (pinned && isExecutableFile(pinned)) return pinned;

  const fromPath = whichBinary(spec.binName);
  if (fromPath) return fromPath;

  for (const stem of fallbackCandidates(spec)) {
    const found = resolveWithExts(stem);
    if (found) return found;
  }
  return null;
}

const NODE_SCRIPT_EXT = /\.(?:mjs|cjs|js)$/i;
const NON_SCRIPT_EXT = /\.(?:exe|cmd|bat|com|ps1|dll|node)$/i;

function hasNodeShebang(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(256);
    const bytes = fs.readSync(fd, buf, 0, buf.length, 0);
    if (bytes < 2 || buf[0] !== 0x23 || buf[1] !== 0x21) return false;
    const prefix = buf.subarray(0, bytes);
    const newline = prefix.indexOf(0x0a);
    if (newline === -1 && bytes === buf.length) return false;
    const line = prefix.subarray(0, newline === -1 ? bytes : newline).toString('utf8');
    if (line.includes('\0')) return false;
    const tokens = line.slice(2).trim().split(/\s+/).filter(Boolean);
    const base = (token) =>
      path
        .basename(token)
        .replace(/\.exe$/i, '')
        .toLowerCase();
    if (tokens.length === 0) return false;
    if (base(tokens[0]) === 'node') return true;
    if (base(tokens[0]) !== 'env') return false;
    const program = tokens.slice(1).find((token) => !token.startsWith('-'));
    return !!program && base(program) === 'node';
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function resolveShimScript(binary, rel, mentionsNode) {
  const scriptPath = path.resolve(path.dirname(binary), rel);
  let stat;
  try {
    stat = fs.statSync(scriptPath);
  } catch {
    return null;
  }
  if (!stat.isFile()) return null;
  const ext = path.extname(scriptPath);
  if (NON_SCRIPT_EXT.test(ext)) return null;
  if (NODE_SCRIPT_EXT.test(ext)) return mentionsNode ? scriptPath : null;
  return ext === '' && hasNodeShebang(scriptPath) ? scriptPath : null;
}

const ALLOWED_SHIM_SET_VARS = new Set(['dp0', '_prog', 'pathext']);
const DP0_VAR = /(?:%~dp0(?!%)|%dp0%)/i;
const NPM_BOILERPLATE_PREFIX =
  /^endlocal\s*&\s*goto\s+#_undefined_#\s+2>\s*nul\s*\|\|\s*title\s+%comspec%\s*&/i;
const SHIM_BOILERPLATE_PATTERNS = [
  /^@echo\s+off$/i,
  /^goto\s+\S+$/i,
  /^:[^:\s]+$/,
  /^setlocal(?:\s+.*)?$/i,
  /^endlocal$/i,
  /^exit\s+\/b(?:\s+\d+)?$/i,
  /^call\s+:[^:\s]+$/i,
  /^if\s+exist\s+.+\(\s*$/i,
  /^\)\s*else\s*\(\s*$/i,
  /^\)$/,
];

function tokenizeCmdSegment(segment) {
  const tokens = [];
  let current = '';
  let quoted = false;
  let started = false;
  for (const ch of segment) {
    if (ch === '"') {
      quoted = !quoted;
      started = true;
      continue;
    }
    if (!quoted && /\s/.test(ch)) {
      if (started) {
        tokens.push(current);
        current = '';
        started = false;
      }
      continue;
    }
    current += ch;
    started = true;
  }
  if (quoted) return null;
  if (started) tokens.push(current);
  return tokens;
}

function parseShimSetLine(line) {
  const match =
    /^SET\s+(?:"([A-Za-z_][A-Za-z0-9_]*)=([^"]*)"|([A-Za-z_][A-Za-z0-9_]*)=(.*))$/i.exec(line);
  if (!match) return null;
  const name = (match[1] || match[3]).toLowerCase();
  const value = (match[1] ? match[2] : match[4]).trim();
  return { name, value };
}

function readShimInvocation(text) {
  const setValues = new Map();
  let command = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const assignment = parseShimSetLine(line);
    if (assignment) {
      if (!ALLOWED_SHIM_SET_VARS.has(assignment.name)) return null;
      setValues.set(assignment.name, assignment.value);
      continue;
    }
    if (line.includes('%*')) {
      if (command !== null) return null;
      command = line;
      continue;
    }
    if (!SHIM_BOILERPLATE_PATTERNS.some((pattern) => pattern.test(line))) return null;
  }
  return command ? { command, setValues } : null;
}

function isNodeProgramToken(token, setValues) {
  const lower = token.toLowerCase();
  if (lower === 'node' || lower === 'node.exe') return true;
  if (lower !== '%_prog%') return false;
  const value = (setValues.get('_prog') || '').toLowerCase();
  if (value === 'node' || value === 'node.exe') return true;
  return DP0_VAR.test(value) && /node\.exe"?$/.test(value);
}

function shimScriptRel(token) {
  const match = /^(?:%~dp0(?!%)|%dp0%)[\\/]*(.+)$/i.exec(token);
  if (!match) return null;
  const rel = match[1].replaceAll('\\', '/').replace(/^\/+/, '');
  if (!rel || /[%!]/.test(rel)) return null;
  return rel;
}

function parseShimCommand(command, setValues) {
  const star = command.indexOf('%*');
  if (star === -1 || command.slice(star + 2).trim()) return null;
  let head = command.slice(0, star).trim();
  const withoutPrefix = head.replace(NPM_BOILERPLATE_PREFIX, '').trim();
  if (withoutPrefix !== head) head = withoutPrefix;
  if (/[&|]/.test(head)) return null;
  const tokens = tokenizeCmdSegment(head);
  if (!tokens || tokens.length < 1) return null;
  if (tokens.length === 1) {
    const rel = shimScriptRel(tokens[0]);
    return rel ? { rel, nodeArgs: [], mentionsNode: false } : null;
  }
  if (!isNodeProgramToken(tokens[0], setValues)) return null;
  const scriptIdx = tokens.findIndex((token, index) => index > 0 && DP0_VAR.test(token));
  if (scriptIdx < 1 || scriptIdx !== tokens.length - 1) return null;
  const nodeArgs = tokens.slice(1, scriptIdx);
  if (!nodeArgs.every((arg) => arg.startsWith('-') && !/[%!]/.test(arg))) return null;
  const rel = shimScriptRel(tokens[scriptIdx]);
  return rel ? { rel, nodeArgs, mentionsNode: true } : null;
}

function unwrapNodeCmdShim(binary) {
  let text;
  try {
    text = fs.readFileSync(binary, 'utf8');
  } catch {
    return null;
  }
  const invocation = readShimInvocation(text);
  if (!invocation) return null;
  const parsed = parseShimCommand(invocation.command, invocation.setValues);
  if (!parsed) return null;
  const scriptPath = resolveShimScript(binary, parsed.rel, parsed.mentionsNode);
  return scriptPath ? { scriptPath, nodeArgs: parsed.nodeArgs } : null;
}

function quoteCmdArg(value) {
  const str = String(value);
  if (str.length === 0) return '""';
  if (!/[\s"&|<>()^%!;,=]/.test(str)) return str;
  const escaped = str.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1');
  return `"${escaped.replaceAll('%', '"^%"')}"`;
}

function hasEnvNodeShebang(binary) {
  if (!isExecutableFile(binary, { allowNodeScript: false })) return false;
  let fd;
  try {
    fd = fs.openSync(binary, 'r');
    const buf = Buffer.alloc(256);
    const bytes = fs.readSync(fd, buf, 0, buf.length, 0);
    if (bytes < 2 || buf[0] !== 0x23 || buf[1] !== 0x21) return false;
    const prefix = buf.subarray(0, bytes);
    if (bytes === buf.length && !prefix.includes(0x0a)) return false;
    const firstLine = prefix.toString('utf8').split(/\r?\n/, 1)[0];
    return /^#!\s*\/usr\/bin\/env(?:\s+-S)?\s+node\s*$/.test(firstLine);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export function buildSpawnCommand(binary, args, platform = process.platform, env = process.env) {
  if (/\.(mjs|cjs|js)$/i.test(binary)) {
    return { cmd: process.execPath, args: [binary, ...args], windowsVerbatimArguments: false };
  }
  if (/\.(cmd|bat)$/i.test(binary)) {
    const unwrapped = unwrapNodeCmdShim(binary);
    if (unwrapped) {
      return {
        cmd: process.execPath,
        args: [...unwrapped.nodeArgs, unwrapped.scriptPath, ...args],
        windowsVerbatimArguments: false,
      };
    }
    if (platform === 'win32') {
      const cmdLine = [binary, ...args].map(quoteCmdArg).join(' ');
      return {
        cmd: process.env.ComSpec || 'cmd.exe',
        args: ['/d', '/s', '/c', `"${cmdLine}"`],
        windowsVerbatimArguments: true,
      };
    }
  }
  if (
    platform !== 'win32' &&
    binary &&
    path.isAbsolute(binary) &&
    !whichBinary('node', env, platform) &&
    hasEnvNodeShebang(binary)
  ) {
    return { cmd: process.execPath, args: [binary, ...args], windowsVerbatimArguments: false };
  }
  return { cmd: binary, args, windowsVerbatimArguments: false };
}

export function probeTargetVersion(binary) {
  if (!binary) return null;
  try {
    const spawnCmd = buildSpawnCommand(binary, ['--version']);
    const r = spawnSync(spawnCmd.cmd, spawnCmd.args, {
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: Boolean(spawnCmd.windowsVerbatimArguments),
    });
    if (r.error || r.status !== 0) return null;
    const text = `${r.stdout || ''}\n${r.stderr || ''}`.trim();
    return text.split('\n')[0]?.trim() || null;
  } catch {
    return null;
  }
}

export function discoverAllTargets() {
  const result = {};
  for (const [id, spec] of Object.entries(CANDIDATE_SPECS)) {
    const binary = resolveTargetBinary(id);
    const installed = !!binary && isExecutableFile(binary);
    result[id] = {
      id,
      phase: spec.phase,
      driverReady: spec.phase === 1,
      installed,
      binary: installed ? binary : null,
      version: installed ? probeTargetVersion(binary) : null,
    };
  }
  return result;
}
