import { queryAgyModels } from './agy.mjs';
import { queryCodebuddyModels } from './codebuddy.mjs';
import { queryCodexModels } from './codex.mjs';
import { queryPiModels } from './pi.mjs';
import { queryStaticModels } from './static.mjs';

export const MODEL_QUERIES = {
  agy: queryAgyModels,
  pi: queryPiModels,
  codex: queryCodexModels,
  codebuddy: queryCodebuddyModels,
  claude: queryStaticModels,
  dsh: queryStaticModels,
  grok: queryStaticModels,
};
