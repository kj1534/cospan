import { stripVTControlCharacters } from 'node:util';

const MODEL_ID = /^[\w][\w./:+@-]*$/;

function hasModelsCommand(help) {
  const commands = /^Commands:[ \t]*\r?\n((?:[ \t]+[^\r\n]+\r?\n|\r?\n)*)/m.exec(help);
  return Boolean(commands && /^[ \t]+models(?:[ \t]|$)/m.test(commands[1]));
}

function parseHelpModels(help) {
  const option = /^[ \t]*(?:-\w,[ \t]*)?--model\s+<model>[^\r\n]*(?:\r?\n[ \t]+[^\s-][^\r\n]*)*/m;
  const list = /Currently supported:\s*\(([^)]*)\)/i.exec(option.exec(help)?.[0] ?? '');
  const ids =
    list?.[1]
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean) ?? [];
  if (!ids.length || ids.some((id) => !MODEL_ID.test(id))) {
    throw new Error('could not parse supported models from codebuddy --help');
  }
  return ids.map((id) => ({ id }));
}

function parseNativeModels(output) {
  if (output.startsWith('[') || output.startsWith('{')) {
    let payload;
    try {
      payload = JSON.parse(output);
    } catch {
      throw new Error('could not parse codebuddy models JSON');
    }
    const items = Array.isArray(payload) ? payload : payload?.models;
    if (!Array.isArray(items)) throw new Error('could not parse codebuddy model list');
    return items.map((item) => {
      const id = typeof item === 'string' ? item : item?.id;
      if (typeof id !== 'string' || !MODEL_ID.test(id)) {
        throw new Error('codebuddy model is missing a valid ID');
      }
      return typeof item.display_name === 'string'
        ? { id, display_name: item.display_name }
        : { id };
    });
  }

  const models = [];
  for (const line of output.split(/\r?\n/)) {
    const [id, name] = line.trim().split('\t', 2);
    if (MODEL_ID.test(id)) models.push(name ? { id, display_name: name.trim() } : { id });
  }
  if (!models.length) throw new Error('could not parse codebuddy models output');
  return models;
}

export async function queryCodebuddyModels({ run }) {
  const help = stripVTControlCharacters(await run(['--help']));
  if (!hasModelsCommand(help + '\n')) return { source: 'help', models: parseHelpModels(help) };
  const output = stripVTControlCharacters(await run(['models'])).trim();
  return { source: 'live', models: parseNativeModels(output) };
}
