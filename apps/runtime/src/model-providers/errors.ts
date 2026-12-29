import { Data } from 'effect';

import {
  coordinates,
  describeSafely,
  type SafeDescription,
  type SafeDiagnostic,
} from '../platform/diagnostics/index.js';

/** The named provider is configured, but its entry cannot be used. */
export class ModelProviderUnavailable
  extends Data.TaggedError('ModelProviderUnavailable')<{
    readonly provider: string;
    readonly reason: 'invalid' | 'key_unset';
    /** Where in `config.yaml`, as full dotted paths. */
    readonly issuePaths: ReadonlyArray<string>;
    /** For `key_unset`, the environment variable the key names; never its value. */
    readonly variable: string | null;
  }>
  implements SafeDiagnostic
{
  [describeSafely](): SafeDescription {
    return {
      label: `model provider unavailable ${this.reason}${coordinates({ provider: this.provider })}`,
      cause: null,
    };
  }
}

/** The request itself is wrong: it names no configured provider, or asks for what that provider cannot do. */
export class ModelRequestInvalid
  extends Data.TaggedError('ModelRequestInvalid')<{
    readonly provider: string;
    readonly reason:
      | 'provider_unknown'
      | 'options_invalid'
      | 'speech_unsupported'
      | 'structured_output_unsupported';
    /** Dotted paths inside the request, such as `options.speed`; the caller knows where the request was written. */
    readonly issuePaths: ReadonlyArray<string>;
  }>
  implements SafeDiagnostic
{
  [describeSafely](): SafeDescription {
    return {
      label: `model request invalid ${this.reason}${coordinates({ provider: this.provider })}`,
      cause: null,
    };
  }
}

export type ModelUnavailable = ModelProviderUnavailable | ModelRequestInvalid;
