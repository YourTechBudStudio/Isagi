import { randomUUID } from 'node:crypto';

import type { FluidcastSessionId } from '../registry/index.js';

export type { FluidcastSessionId };

export const mintFluidcastSessionId = (): FluidcastSessionId => randomUUID() as FluidcastSessionId;
