import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { constants as fsConstants, createWriteStream } from 'node:fs';
import { access } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { Context, Data, Effect, Layer } from 'effect';

import { extractArchive as platformExtractArchive } from '../platform/fs/index.js';

// Everything in tool provisioning that touches the network, an archive, or a
// file mode lives behind this one service, so `install.ts` — which owns the
// ordering, the failure classification, and the publish semantics — is testable
// without either a socket or a large archive fixture.

export class ToolInstallIoError extends Data.TaggedError('ToolInstallIoError')<{
  readonly operation: 'download' | 'extract' | 'assert_executable';
  /** Set only when the server answered and the answer was not 2xx. */
  readonly status: number | null;
  /** Bounded diagnostic output from extraction. */
  readonly output: string | null;
  readonly cause: unknown;
}> {}

export class ToolDownloadFailed extends Data.TaggedError('ToolDownloadFailed')<{
  readonly status: number;
  readonly url: string;
}> {
  override get message() {
    return `Request failed with status ${this.status}.`;
  }
}

const liveInstallIo: ToolInstallIo['Service'] = {
  downloadTo: Effect.fn('ToolInstallIo.downloadTo')(function* ({ url, destination }) {
    const downloadFailed = (cause: unknown) =>
      new ToolInstallIoError({
        operation: 'download',
        status: cause instanceof ToolDownloadFailed ? cause.status : null,
        output: null,
        cause,
      });
    return yield* Effect.tryPromise({
      try: async (signal) => {
        const response = await fetch(url, { signal, redirect: 'follow' });
        if (!response.ok || !response.body) {
          await response.body?.cancel();
          throw new ToolDownloadFailed({ status: response.status, url });
        }
        const hash = createHash('sha256');
        await pipeline(
          Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]),
          async function* (source) {
            for await (const chunk of source) {
              hash.update(chunk as Buffer);
              yield chunk;
            }
          },
          createWriteStream(destination),
          { signal },
        );
        return { sha256: hash.digest('hex') };
      },
      catch: downloadFailed,
    });
  }),

  extractArchive: Effect.fn('ToolInstallIo.extractArchive')(function* ({
    archive,
    into,
    stripComponents,
  }) {
    yield* platformExtractArchive({ archive, into, stripComponents }).pipe(
      Effect.mapError(
        (cause) =>
          new ToolInstallIoError({
            operation: 'extract',
            status: null,
            output: cause.output,
            cause,
          }),
      ),
    );
  }),

  assertExecutable: Effect.fn('ToolInstallIo.assertExecutable')(function* (path) {
    yield* Effect.tryPromise({
      try: () => access(path, fsConstants.X_OK),
      catch: (cause) =>
        new ToolInstallIoError({
          operation: 'assert_executable',
          status: null,
          output: null,
          cause,
        }),
    });
  }),
};

export class ToolInstallIo extends Context.Service<
  ToolInstallIo,
  {
    /**
     * Streams `url` to `destination`, hashing as it goes, and returns the
     * lowercase hex sha-256 of what was actually written.
     */
    readonly downloadTo: (input: {
      readonly url: string;
      readonly destination: string;
    }) => Effect.Effect<{ readonly sha256: string }, ToolInstallIoError>;
    /**
     * Extracts `.tar.gz`, `.tar`, or `.zip` into `into` based on file bytes.
     */
    readonly extractArchive: (input: {
      readonly archive: string;
      readonly into: string;
      readonly stripComponents: number;
    }) => Effect.Effect<void, ToolInstallIoError>;
    /** `access(path, X_OK)` — proves the extracted tree is usable before a receipt claims it is. */
    readonly assertExecutable: (path: string) => Effect.Effect<void, ToolInstallIoError>;
  }
>()('isagi/runtime/tools/ToolInstallIo') {
  static readonly layer = Layer.succeed(ToolInstallIo, liveInstallIo);
}
