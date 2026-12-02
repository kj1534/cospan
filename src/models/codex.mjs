import { requestCodexAppServer } from '../codex-app-server.mjs';

const stringOrNull = (value) => (typeof value === 'string' ? value : null);

function projectModels(items, appServer = false) {
  if (!Array.isArray(items)) throw new Error('could not parse codex model list');
  return items.map((item) => {
    const id = appServer ? (item?.model ?? item?.id) : item?.slug;
    if (typeof id !== 'string' || !id.trim()) throw new Error('codex model is missing its ID');
    const efforts = appServer ? item.supportedReasoningEfforts : item.supported_reasoning_levels;
    return {
      id,
      display_name: stringOrNull(appServer ? item.displayName : item.display_name),
      visibility: appServer ? (item.hidden ? 'hide' : 'list') : stringOrNull(item.visibility),
      default_effort: stringOrNull(
        appServer ? item.defaultReasoningEffort : item.default_reasoning_level
      ),
      supported_efforts: Array.isArray(efforts)
        ? efforts
            .map((level) => level?.effort ?? level?.reasoningEffort)
            .filter((level) => typeof level === 'string')
        : [],
    };
  });
}

function parseDebugModels(output) {
  let payload;
  try {
    payload = JSON.parse(output);
  } catch {
    throw new Error('could not parse codex debug models JSON');
  }
  return projectModels(payload?.models);
}

export async function queryCodexModels({ run, binary, env, fileAuth, timeLeft }) {
  try {
    const authArgs = fileAuth ? ['-c', 'cli_auth_credentials_store="file"'] : [];
    const output = await run([...authArgs, 'debug', 'models']);
    return { source: 'live', models: parseDebugModels(output) };
  } catch (error) {
    const timeoutMs = timeLeft();
    if (timeoutMs < 50) throw error;
    const response = await requestCodexAppServer(binary, {
      env,
      fileAuth,
      timeoutMs,
      clientName: 'cospan-models',
      requestName: 'model list',
      method: 'model/list',
      params: { includeHidden: true },
    });
    return { source: 'app-server', models: projectModels(response.data, true) };
  }
}
