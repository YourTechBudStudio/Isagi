import { Layer } from 'effect';

import { FluidcastLayer } from './fluidcast/index.js';
import { ControllerRegistry } from './registry/index.js';
import { TerminalController } from './terminal/index.js';

/**
 * All runtime controllers composed into one layer. Because `FluidcastLayer` depends on
 * `ControllerRegistry.layer`, Effect v4 closes all Fluidcast voice scopes BEFORE
 * `ControllerRegistry` closes hosted `LiveSdkSession` scopes on graceful shutdown.
 */
export const ControllersLayer = Layer.mergeAll(
  ControllerRegistry.layer,
  TerminalController.layer,
  FluidcastLayer,
);
