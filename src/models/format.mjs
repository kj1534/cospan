function formatModel(model) {
  const details = [];
  if (model.provider) details.push(`provider ${model.provider}`);
  if (model.default_effort) details.push(`default effort ${model.default_effort}`);
  if (model.supported_efforts?.length)
    details.push(`efforts ${model.supported_efforts.join(', ')}`);
  const name =
    model.display_name && model.display_name !== model.id ? ` — ${model.display_name}` : '';
  return `  ${model.id}${name}${details.length ? ` (${details.join(', ')})` : ''}`;
}

function formatEntries(entries, separator) {
  return Object.entries(entries)
    .map(([key, value]) => `${key}${separator}${value}`)
    .join(', ');
}

export function formatModelResults(results) {
  return results
    .map((result) => {
      const { target, account, source, models, defaults, mappings } = result;
      if (!result.ok) return `${target} (error: ${result.error}) [${account}]`;
      const header = result.supported
        ? `${target} (${source}, ${models.length} models) [${account}]`
        : `${target} (unsupported — showing effective config) [${account}]`;
      return [
        header,
        ...models.map(formatModel),
        `  Defaults: ${formatEntries(defaults, '=') || 'none'}`,
        `  Mappings: ${formatEntries(mappings, ' → ') || 'none'}`,
      ].join('\n');
    })
    .join('\n\n');
}
