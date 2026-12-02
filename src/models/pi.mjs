const HEADER = 'provider model context max-out thinking images';

export async function queryPiModels({ run }) {
  const output = await run(['--list-models']);
  const rows = output
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/));
  const header = rows.findIndex((row) => row.join(' ') === HEADER);
  if (header < 0) throw new Error('could not find the pi models table header');

  const models = [];
  for (const row of rows.slice(header + 1)) {
    if (!row[0]) continue;
    const [provider, model, context, maxOut, thinking, images] = row;
    if (row.length !== 6 || !['yes', 'no'].includes(thinking) || !['yes', 'no'].includes(images)) {
      throw new Error('could not parse pi models table row');
    }
    models.push({
      id: `${provider}/${model}`,
      provider,
      model,
      context,
      max_out: maxOut,
      thinking: thinking === 'yes',
      images: images === 'yes',
    });
  }
  return { source: 'live', models };
}
