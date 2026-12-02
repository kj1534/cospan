const DEFAULT_FIELDS = [
  'model',
  'askModel',
  'sendModel',
  'effort',
  'askEffort',
  'sendEffort',
  'provider',
  'account',
  'permissions',
];

export function summarizeModelConfig(config, target) {
  const defaults = Object.entries(config.defaults[target] ?? {}).filter(
    ([name, value]) =>
      DEFAULT_FIELDS.includes(name) && (typeof value === 'string' || value === null)
  );
  const mappings = Object.entries(config.mappings[target] ?? {}).filter(
    ([, value]) => typeof value === 'string'
  );
  return { defaults: Object.fromEntries(defaults), mappings: Object.fromEntries(mappings) };
}

export function queryStaticModels() {
  return {
    supported: false,
    source: 'config',
    models: [],
    note: 'live model enumeration is not supported by this CLI',
  };
}
