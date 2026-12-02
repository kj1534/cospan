export async function queryAgyModels({ run }) {
  const output = await run(['models']);
  const models = [];
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*([\w][\w./:+@-]*)\t[ \t]*(\S.*)$/.exec(line.trim());
    if (match) models.push({ id: match[1], display_name: match[2] });
  }
  if (!models.length) throw new Error('could not parse agy models output');
  return { source: 'live', models };
}
