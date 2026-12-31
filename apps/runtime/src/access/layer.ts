import { Layer } from 'effect';

import { ProcessTokens } from './process-tokens.js';
import { Access } from './service.js';

/**
 * The access module's services for the composition root. `Access.layer` and this merge use the same
 * `ProcessTokens.layer` reference, so the guard, routes and launchers share one instance.
 */
export const AccessLayer = Layer.merge(Access.layer, ProcessTokens.layer);
