import {
  queryCodebuddyQuota,
  shouldIncludeDefaultAccount as includeCodebuddyDefault,
} from './codebuddy.mjs';
import { queryCodexQuota } from './codex.mjs';
import { hasPiMagpieAuth, queryPiQuota } from './pi.mjs';

// `shouldIncludeDefaultAccount(config, aliases, { explicit, offline })` decides whether the
// shared `default` account is meaningful for a target when its configured aliases are
// enumerated. `explicit` is true when the user passed `--to <target>`: a directly requested
// target always reports its default account, while implicit runs only add optional providers
// when configured (and skip their credential discovery entirely under `--offline`).
export const QUOTA_PROVIDERS = {
  codex: {
    id: 'codex',
    query: queryCodexQuota,
    shouldIncludeDefaultAccount: (_config, aliases) => aliases.length === 0,
  },
  codebuddy: {
    id: 'codebuddy',
    query: queryCodebuddyQuota,
    shouldIncludeDefaultAccount: includeCodebuddyDefault,
  },
  pi: {
    id: 'pi',
    query: queryPiQuota,
    // Magpie credentials are optional, so `pi` joins a default run only when configured.
    shouldIncludeDefaultAccount: (_config, aliases, { explicit, offline }) =>
      aliases.length === 0 && (explicit || (!offline && hasPiMagpieAuth())),
  },
};

export const QUOTA_TARGETS = Object.freeze(Object.keys(QUOTA_PROVIDERS));
