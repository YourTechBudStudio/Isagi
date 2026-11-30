import type { ForwardSession, LaunchablePlan } from './contract.js';
import { nativeValue } from './native-ref.js';

/** The opaque resume handle an SDK driver gives Fluidcast: the native session to preload, or nothing for a new one. */
export function sdkForward(plan: LaunchablePlan): ForwardSession {
  return plan._tag === 'Resume' ? { session: { sessionId: nativeValue(plan.native) } } : {};
}
