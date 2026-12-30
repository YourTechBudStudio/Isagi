import { statSync } from 'node:fs';
import { extname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { Effect } from 'effect';

import type { ArtifactDescriptorWire } from '@isagi/shared/contracts';

import { normalizeHomePath } from '../../platform/fs/index.js';
import { BrowserRejected } from '../errors.js';

const ALLOWED_PROTOCOLS = new Set(['http:', 'https:', 'file:']);
const EXPLICIT_SCHEME_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const LOOPBACK_OR_IP_OR_PORT_PATTERN =
  /^(?:localhost(?::\d{1,5})?|127(?:\.\d{1,3}){3}(?::\d{1,5})?|0\.0\.0\.0(?::\d{1,5})?|\[::1\](?::\d{1,5})?|(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?|[^/\s:]+:\d{1,5})(?:[/?#]|$)/i;
const BARE_DOMAIN_PATTERN = /^[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+(?:[/?#]|$)/;

export function isPersistableBrowserUrl(url: string | null | undefined): url is string {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return ALLOWED_PROTOCOLS.has(parsed.protocol);
  } catch {
    return false;
  }
}

export function isFileUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  try {
    return new URL(url).protocol === 'file:';
  } catch {
    return false;
  }
}

/**
 * Checks whether a popup target URL is allowed to be adopted as a new browser surface.
 * Allows `http:`, `https:`, `blob:`, `about:blank` / empty (deliberate blank popup),
 * and `file:` ONLY when the opener itself is a `file:` page.
 * Rejects `javascript:`, `data:`, `mailto:`, `chrome:`, `devtools:`, and unknown schemes.
 */
export function isAllowedPopupUrl(
  rawUrl: string | null | undefined,
  openerUrl: string | null | undefined,
): boolean {
  if (!rawUrl || rawUrl.trim() === '' || rawUrl === 'about:blank') {
    return true;
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'blob:') {
    return true;
  }
  if (parsed.protocol === 'file:') {
    return isFileUrl(openerUrl);
  }
  return false;
}

/**
 * Checks whether a URL from a sidebar popup may be loaded in place via `Page.navigate`.
 * A web page can never use sidebar load-in-place to reach a `file:` address.
 */
export function isAllowedSidebarLoadInPlaceUrl(
  rawUrl: string | null | undefined,
  openerUrl: string | null | undefined,
): boolean {
  if (!rawUrl || rawUrl.trim() === '') return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    return true;
  }
  if (parsed.protocol === 'file:') {
    return isFileUrl(openerUrl);
  }
  return false;
}

export interface FileCheck {
  readonly isExistingRegularFile: (filePath: string) => boolean;
}

const defaultFileCheck: FileCheck = {
  isExistingRegularFile: (filePath) => {
    try {
      return statSync(filePath).isFile();
    } catch {
      return false;
    }
  },
};

/**
 * Validates and canonicalizes a user-entered URL or local filesystem path per program design §4.3:
 * - Absolute paths (`/…`) and home paths (`~/…`) convert via `pathToFileURL` on the runtime host.
 * - Scheme-less loopback/IP/port-bearing hosts default to `http://`; bare domains default to `https://`.
 * - Only `http:`, `https:`, and `file:` are accepted; other schemes fail with `scheme_not_allowed`.
 * - Any `file:` URL must resolve to an existing regular file on the runtime host (`file_not_found`),
 *   preserving any `?query` and `#fragment`.
 */
export function canonicalizeUserBrowserUrl(
  rawInput: string,
  fileCheck: FileCheck = defaultFileCheck,
): Effect.Effect<string, BrowserRejected> {
  return Effect.suspend(() => {
    const trimmed = rawInput.trim();
    if (trimmed.length === 0) {
      return Effect.fail(
        new BrowserRejected({
          reason: 'invalid_url',
          message: 'URL must not be empty.',
        }),
      );
    }

    let candidate: string;
    if (trimmed.startsWith('/') || trimmed === '~' || trimmed.startsWith('~/')) {
      const normalized = resolve(normalizeHomePath(trimmed));
      candidate = pathToFileURL(normalized).href;
    } else if (LOOPBACK_OR_IP_OR_PORT_PATTERN.test(trimmed)) {
      candidate = `http://${trimmed}`;
    } else if (EXPLICIT_SCHEME_PATTERN.test(trimmed)) {
      candidate = trimmed;
    } else if (BARE_DOMAIN_PATTERN.test(trimmed)) {
      candidate = `https://${trimmed}`;
    } else {
      return Effect.fail(
        new BrowserRejected({
          reason: 'invalid_url',
          message: 'Could not parse browser URL.',
        }),
      );
    }

    let parsed: URL;
    try {
      parsed = new URL(candidate);
    } catch {
      return Effect.fail(
        new BrowserRejected({
          reason: 'invalid_url',
          message: 'Could not parse browser URL.',
        }),
      );
    }

    if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
      return Effect.fail(
        new BrowserRejected({
          reason: 'scheme_not_allowed',
          message: `Browser URL scheme ${parsed.protocol} is not allowed.`,
        }),
      );
    }

    if (parsed.protocol === 'file:') {
      let filePath: string;
      try {
        filePath = fileURLToPath(parsed);
      } catch {
        return Effect.fail(
          new BrowserRejected({
            reason: 'invalid_url',
            message: 'Invalid file URL.',
          }),
        );
      }
      if (!fileCheck.isExistingRegularFile(filePath)) {
        return Effect.fail(
          new BrowserRejected({
            reason: 'file_not_found',
            message: 'The requested local file does not exist.',
          }),
        );
      }
      const normalizedUrl = pathToFileURL(resolve(filePath));
      normalizedUrl.search = parsed.search;
      normalizedUrl.hash = parsed.hash;
      return Effect.succeed(normalizedUrl.href);
    }

    return Effect.succeed(parsed.href);
  });
}

const HTML_EXTENSIONS = new Set(['.html', '.htm']);

/**
 * The address a chat artifact opens at: the web page itself, or the HTML file as `file://`. `fragment` is set through
 * `URL.hash`, so it can never change the host, path or file. With `live`, a file that is gone is accepted: the caller
 * already has its page open and only needs an address for it.
 */
export function artifactBrowserUrl(
  artifact: ArtifactDescriptorWire,
  options: { readonly fragment?: string | undefined; readonly live?: boolean } = {},
  fileCheck: FileCheck = defaultFileCheck,
): Effect.Effect<string, BrowserRejected> {
  const supported =
    artifact.source === 'url'
      ? /^https?:/iu.test(artifact.location)
      : artifact.format === 'html' &&
        isAbsolute(artifact.location) &&
        HTML_EXTENSIONS.has(extname(artifact.location).toLowerCase());
  if (!supported) {
    return Effect.fail(
      new BrowserRejected({
        reason: 'artifact_unsupported',
        message: 'Only web pages and HTML files open in a browser.',
      }),
    );
  }
  return canonicalizeUserBrowserUrl(
    artifact.location,
    options.live === true ? { isExistingRegularFile: () => true } : fileCheck,
  ).pipe(
    Effect.map((canonical) => {
      if (options.fragment === undefined) return canonical;
      const url = new URL(canonical);
      url.hash = options.fragment;
      return url.href;
    }),
  );
}
