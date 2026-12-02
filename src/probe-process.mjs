import { spawn, spawnSync } from 'node:child_process';
import { buildSpawnCommand } from './targets.mjs';

export const MAX_PROBE_BYTES = 16 * 1024 * 1024;

export function stopProbeProcess(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    const result = spawnSync('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      timeout: 2000,
    });
    if (result.status === 0) return;
  }
  try {
    child.kill('SIGKILL');
  } catch {
    // The process may already have exited.
  }
}

export async function readProbeOutput(binary, args, { env, timeoutMs }) {
  let child;
  try {
    const command = buildSpawnCommand(binary, args, process.platform, env);
    child = spawn(command.cmd, command.args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: command.windowsVerbatimArguments,
      env,
    });
  } catch {
    throw new Error('CLI failed to start');
  }
  let timer;
  try {
    return await new Promise((resolve, reject) => {
      const fail = (message) => reject(new Error(message));
      const chunks = [];
      let size = 0;
      child.stdout.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_PROBE_BYTES) fail('CLI output exceeded 16 MiB');
        else chunks.push(chunk);
      });
      child.stderr.resume();
      child.stdout.on('error', () => fail('could not read CLI output'));
      child.stderr.on('error', () => fail('could not read CLI diagnostics'));
      child.once('error', () => fail('CLI failed to start'));
      child.once('close', (code) => {
        if (size > MAX_PROBE_BYTES) return;
        if (code === 0) return resolve(Buffer.concat(chunks, size).toString('utf8'));
        fail(code === null ? 'CLI was terminated' : `CLI exited with code ${code}`);
      });
      timer = setTimeout(() => fail('CLI timed out'), timeoutMs);
    });
  } finally {
    clearTimeout(timer);
    stopProbeProcess(child);
    child.stdout.destroy();
    child.stderr.destroy();
  }
}
