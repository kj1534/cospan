import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { MAX_PROBE_BYTES, stopProbeProcess } from './probe-process.mjs';
import { buildSpawnCommand } from './targets.mjs';
import { PACKAGE_VERSION } from './update-check.mjs';

function parseLine(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

function launchAppServer(binary, env, fileAuth) {
  const args = ['app-server', '--listen', 'stdio://'];
  if (fileAuth) args.unshift('-c', 'cli_auth_credentials_store="file"');
  try {
    const childEnv = env ? { ...process.env, ...env } : process.env;
    const command = buildSpawnCommand(binary, args, process.platform, childEnv);
    return spawn(command.cmd, command.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: command.windowsVerbatimArguments,
      env: childEnv,
    });
  } catch {
    throw new Error('app-server failed to start');
  }
}

export async function requestCodexAppServer(
  binary,
  { env, fileAuth, timeoutMs, clientName, requestName, method, params }
) {
  const child = launchAppServer(binary, env, fileAuth);
  const closed = new Promise((resolve) => child.once('close', resolve));
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  child.stderr.resume();
  let timer;
  try {
    return await new Promise((resolve, reject) => {
      const fail = (message) => reject(new Error(message));
      const send = (message) => child.stdin.write(JSON.stringify(message) + '\n');
      const exited = () => fail(`app-server exited before returning ${requestName}`);
      let initialized = false;
      let size = 0;

      child.on('error', () => fail('app-server failed to start'));
      child.once('close', exited);
      child.stdin.on('error', exited);
      child.stderr.on('error', exited);
      child.stdout.prependListener('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_PROBE_BYTES) fail('app-server output exceeded 16 MiB');
      });
      lines.on('error', exited);
      lines.on('line', (line) => {
        if (size > MAX_PROBE_BYTES) return;
        const message = parseLine(line);
        if (message?.method) return;
        if (message?.id === 1 && !initialized) {
          if (!message.result || message.error) return fail('app-server initialization failed');
          initialized = true;
          send({ method: 'initialized' });
          send({ id: 2, method, params });
        } else if (message?.id === 2 && initialized) {
          if (!message.result || message.error) {
            return fail(`app-server ${requestName} request failed`);
          }
          resolve(message.result);
        }
      });
      timer = setTimeout(() => fail('app-server timed out'), timeoutMs);
      send({
        id: 1,
        method: 'initialize',
        params: { clientInfo: { name: clientName, version: PACKAGE_VERSION } },
      });
    });
  } finally {
    clearTimeout(timer);
    stopProbeProcess(child);
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
    lines.close();
    await Promise.race([closed, delay(1500, undefined, { ref: false })]);
  }
}
