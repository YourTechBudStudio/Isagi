import { Layer } from 'effect';

import { HarnessLaunchers } from '../harnesses/index.js';
import { InternalEvents } from '../platform/events/index.js';
import { QuotaService } from './service.js';

export const QuotasLayer = QuotaService.layerNoDeps.pipe(
  Layer.provide([HarnessLaunchers.layer, InternalEvents.layer]),
);
