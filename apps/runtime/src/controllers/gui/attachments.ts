import { randomUUID } from 'node:crypto';
import { createReadStream, mkdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { Readable } from 'node:stream';

import { Data, Effect } from 'effect';

import {
  apiBasePath,
  guiAttachmentMaxBytes,
  type AttachmentRefWire,
  type GuiAttachmentMimeType,
} from '@isagi/shared/contracts';

import { agentSessionFolder, type ResolvedAttachment } from '../../harnesses/index.js';
import { describeOperationalCause } from '../../platform/diagnostics/index.js';
import { hasValidImageMagicBytes } from '../../platform/http/index.js';

const EXTENSION_BY_MIME: Readonly<Record<GuiAttachmentMimeType, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

const MIME_BY_EXTENSION: Readonly<Record<string, GuiAttachmentMimeType>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
};

const ATTACHMENT_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|jpg|webp|gif)$/i;

export class GuiAttachmentError extends Data.TaggedError('GuiAttachmentError')<{
  readonly code: 'invalid_attachment' | 'attachment_not_found' | 'attachment_write_failed';
  readonly message: string;
}> {}

export function guiAttachmentsDirectory(dataRoot: string, agentSessionId: number): string {
  return join(agentSessionFolder(dataRoot, agentSessionId).directory, 'attachments');
}

export function guiAttachmentPreviewUrl(agentSessionId: number, attachmentId: string): string {
  return `${apiBasePath}/agent-sessions/${agentSessionId}/gui/attachments/${attachmentId}`;
}

function isGuiAttachmentMimeType(mediaType: string): mediaType is GuiAttachmentMimeType {
  return Object.hasOwn(EXTENSION_BY_MIME, mediaType);
}

function sanitizeFilename(filename: string | undefined, fallback: string): string {
  if (!filename) return fallback;
  const cleaned = basename(filename)
    // eslint-disable-next-line no-control-regex -- strip control chars from user filename
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim();
  return cleaned.length > 0 ? cleaned.slice(0, 128) : fallback;
}

function parseAttachmentId(
  attachmentId: string,
): { readonly id: string; readonly mimeType: GuiAttachmentMimeType } | null {
  const match = ATTACHMENT_ID_RE.exec(attachmentId);
  if (!match) return null;
  const ext = match[1]?.toLowerCase();
  const mimeType = ext ? MIME_BY_EXTENSION[ext] : undefined;
  if (!mimeType) return null;
  return { id: attachmentId, mimeType };
}

/**
 * Persists a validated GUI image attachment under `<dataRoot>/sessions/agent-sessions/<id>/attachments/<uuid>.<ext>`
 * so ADR 0010 session GC reclaims it automatically when the session row is deleted.
 */
export function saveGuiAttachment(input: {
  readonly dataRoot: string;
  readonly agentSessionId: number;
  readonly bytes: Uint8Array;
  readonly mediaType: string;
  readonly filename?: string | undefined;
}): Effect.Effect<AttachmentRefWire, GuiAttachmentError> {
  return Effect.gen(function* () {
    if (!isGuiAttachmentMimeType(input.mediaType)) {
      return yield* new GuiAttachmentError({
        code: 'invalid_attachment',
        message: `Unsupported attachment media type: ${input.mediaType}.`,
      });
    }
    if (input.bytes.byteLength === 0 || input.bytes.byteLength > guiAttachmentMaxBytes) {
      return yield* new GuiAttachmentError({
        code: 'invalid_attachment',
        message: 'Attachment size is outside allowed bounds.',
      });
    }
    if (!hasValidImageMagicBytes(input.mediaType, input.bytes)) {
      return yield* new GuiAttachmentError({
        code: 'invalid_attachment',
        message: `Attachment bytes do not match declared media type ${input.mediaType}.`,
      });
    }

    const ext = EXTENSION_BY_MIME[input.mediaType];
    const id = `${randomUUID()}.${ext}`;
    const dir = guiAttachmentsDirectory(input.dataRoot, input.agentSessionId);
    const targetPath = join(dir, id);
    const tmpPath = join(dir, `.${id}.tmp`);

    yield* Effect.try({
      try: () => {
        mkdirSync(dir, { recursive: true });
        writeFileSync(tmpPath, input.bytes);
        renameSync(tmpPath, targetPath);
      },
      catch: (cause) =>
        new GuiAttachmentError({
          code: 'attachment_write_failed',
          message: `Failed to store attachment: ${describeOperationalCause(cause)}`,
        }),
    });

    return {
      id,
      filename: sanitizeFilename(input.filename, id),
      mimeType: input.mediaType,
      byteSize: input.bytes.byteLength,
      previewUrl: guiAttachmentPreviewUrl(input.agentSessionId, id),
    };
  });
}

/** Resolves an existing attachment id for an agent session into a `ResolvedAttachment` with `diskPath`. */
export function resolveGuiAttachment(input: {
  readonly dataRoot: string;
  readonly agentSessionId: number;
  readonly attachmentId: string;
}): Effect.Effect<ResolvedAttachment, GuiAttachmentError> {
  return Effect.gen(function* () {
    const parsed = parseAttachmentId(input.attachmentId);
    if (!parsed) {
      return yield* new GuiAttachmentError({
        code: 'invalid_attachment',
        message: `Invalid attachment id: ${input.attachmentId}.`,
      });
    }
    const diskPath = join(guiAttachmentsDirectory(input.dataRoot, input.agentSessionId), parsed.id);
    const stats = yield* Effect.try({
      try: () => statSync(diskPath),
      catch: () =>
        new GuiAttachmentError({
          code: 'invalid_attachment',
          message: `Attachment ${input.attachmentId} was not found for agent session ${input.agentSessionId}.`,
        }),
    });
    if (!stats.isFile()) {
      return yield* new GuiAttachmentError({
        code: 'invalid_attachment',
        message: `Attachment ${input.attachmentId} is not a file.`,
      });
    }
    return {
      id: parsed.id,
      filename: parsed.id,
      mimeType: parsed.mimeType,
      byteSize: stats.size,
      previewUrl: guiAttachmentPreviewUrl(input.agentSessionId, parsed.id),
      diskPath,
    };
  });
}

/** Opens a read stream for serving an attachment over `GET /gui/attachments/:attachmentId`. */
export function openGuiAttachmentContent(input: {
  readonly dataRoot: string;
  readonly agentSessionId: number;
  readonly attachmentId: string;
}): Effect.Effect<
  {
    readonly stream: Readable;
    readonly mediaType: GuiAttachmentMimeType;
    readonly byteSize: number;
    readonly filename: string;
  },
  GuiAttachmentError
> {
  return Effect.gen(function* () {
    const parsed = parseAttachmentId(input.attachmentId);
    if (!parsed) {
      return yield* new GuiAttachmentError({
        code: 'attachment_not_found',
        message: `Attachment ${input.attachmentId} was not found.`,
      });
    }
    const diskPath = join(guiAttachmentsDirectory(input.dataRoot, input.agentSessionId), parsed.id);
    const stats = yield* Effect.try({
      try: () => statSync(diskPath),
      catch: () =>
        new GuiAttachmentError({
          code: 'attachment_not_found',
          message: `Attachment ${input.attachmentId} was not found.`,
        }),
    });
    if (!stats.isFile()) {
      return yield* new GuiAttachmentError({
        code: 'attachment_not_found',
        message: `Attachment ${input.attachmentId} was not found.`,
      });
    }
    return {
      stream: createReadStream(diskPath),
      mediaType: parsed.mimeType,
      byteSize: stats.size,
      filename: parsed.id,
    };
  });
}
