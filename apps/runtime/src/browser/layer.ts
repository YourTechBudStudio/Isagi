import { Layer } from 'effect';

import { ChromiumHost } from './host/process.js';
import { BrowserDownloadsStore } from './session/downloads-gc.js';
import { BrowserRepository } from './session/repository.js';
import { BrowserService } from './session/service.js';
import { BrowserTargetDriver } from './session/target.js';

export const BrowserLayer = Layer.mergeAll(
  ChromiumHost.layer,
  BrowserRepository.layer,
  BrowserTargetDriver.layer,
  BrowserDownloadsStore.layer,
  BrowserService.layer,
);
