import { basename } from 'node:path';

import {
  BROWSER_UPLOAD_MAX_BYTES,
  BROWSER_UPLOAD_MAX_FILES,
  type BrowserDialogType,
  type BrowserDownloadState,
  type BrowserSelectOption,
} from '@isagi/shared/contracts';

import { BrowserRejected, BrowserUploadTooLarge } from '../errors.js';

export const SELECT_OPTION_LIMIT = 500;
export const SELECT_LABEL_LIMIT = 200;
export const UPLOAD_MULTIPART_BODY_LIMIT = 50 * 1024 * 1024;

export interface ParsedUploadFile {
  readonly name: string;
  readonly mimeType: string;
  readonly buffer: Buffer;
}

export interface OpenDialogState {
  readonly dialogId: string;
  readonly dialogType: BrowserDialogType;
  readonly message: string;
  readonly defaultPrompt: string;
}

export interface OpenSelectMenuState {
  readonly selectId: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly selectedIndex: number;
  readonly options: readonly BrowserSelectOption[];
}

export interface OpenFileChooserState {
  readonly chooserId: string;
  readonly multiple: boolean;
  readonly accept: readonly string[];
}

export interface TrackedDownloadState {
  readonly downloadId: string;
  readonly fileName: string;
  readonly state: BrowserDownloadState;
  readonly receivedBytes: number;
  readonly totalBytes: number;
}

/**
 * Strips path separators, control characters, and empty segments from Chromium's suggested
 * download filename so `Content-Disposition: attachment` never carries path traversal or headers.
 */
export function sanitizeDownloadFilename(raw: string | null | undefined): string {
  if (!raw) return 'download';
  const normalized = raw.replaceAll('\\', '/');
  let sanitized = '';
  for (const ch of basename(normalized)) {
    const code = ch.charCodeAt(0);
    sanitized += code < 0x20 || code === 0x7f || ch === '"' || ch === '\\' || ch === ';' ? '_' : ch;
  }
  const base = sanitized.trim();
  if (base.length === 0 || base === '.' || base === '..') {
    return 'download';
  }
  return base.slice(0, 255);
}

/**
 * Parses a `multipart/form-data` upload body using Node's built-in Fetch/FormData parser
 * (no third-party multipart dependency, per program design §4.5) and enforces both the file count
 * (<= 20) and total file byte size (<= 48 MiB) limits before Playwright `setFiles` is called.
 */
export async function parseMultipartUpload(
  body: Buffer,
  contentType: string,
): Promise<readonly ParsedUploadFile[]> {
  let formData: FormData;
  try {
    const response = new Response(new Uint8Array(body), {
      headers: { 'content-type': contentType },
    });
    formData = await response.formData();
  } catch {
    throw new BrowserRejected({
      reason: 'file_chooser_not_open',
      message: 'Could not parse multipart upload payload.',
    });
  }

  const files: ParsedUploadFile[] = [];
  let totalBytes = 0;

  for (const [, value] of formData.entries()) {
    if (typeof value === 'string') continue;
    if (files.length >= BROWSER_UPLOAD_MAX_FILES) {
      throw new BrowserUploadTooLarge({
        maxBytes: BROWSER_UPLOAD_MAX_BYTES,
        maxFiles: BROWSER_UPLOAD_MAX_FILES,
        message: `Uploads are limited to ${BROWSER_UPLOAD_MAX_FILES} files.`,
      });
    }
    const bytes = Buffer.from(await value.arrayBuffer());
    totalBytes += bytes.byteLength;
    if (totalBytes > BROWSER_UPLOAD_MAX_BYTES) {
      throw new BrowserUploadTooLarge({
        maxBytes: BROWSER_UPLOAD_MAX_BYTES,
        maxFiles: BROWSER_UPLOAD_MAX_FILES,
        message: `Uploads are limited to ${BROWSER_UPLOAD_MAX_BYTES} bytes total.`,
      });
    }
    files.push({
      name: sanitizeDownloadFilename(value.name),
      mimeType: value.type || 'application/octet-stream',
      buffer: bytes,
    });
  }

  return files;
}
