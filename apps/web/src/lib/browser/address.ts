/** How the address bar spells a page's URL. Pure, so its round trips can be tested. */

/** The address as it can be edited and copied: a plain path for files, the full URL for everything else. */
export function editableAddress(url: string): string {
  if (!url.startsWith('file:')) return url;
  try {
    return decodeURIComponent(new URL(url).pathname);
  } catch {
    return url;
  }
}

export interface AddressParts {
  /** The scheme, left out for `http://`. */
  readonly before: string;
  readonly emphasis: string;
  readonly after: string;
}

/** The address at rest: no `http://`, and the host (or a file's whole path) emphasized. */
export function addressParts(url: string): AddressParts {
  if (url.startsWith('file:')) return { before: '', emphasis: editableAddress(url), after: '' };
  try {
    const parsed = new URL(url);
    if (parsed.host === '') return { before: '', emphasis: url, after: '' };
    return {
      before: parsed.protocol === 'http:' ? '' : `${parsed.protocol}//`,
      emphasis: parsed.host,
      after: `${parsed.pathname}${parsed.search}${parsed.hash}`,
    };
  } catch {
    return { before: '', emphasis: url, after: '' };
  }
}

/** Whether the text names a file on the runtime's machine, which is when paths are suggested. */
export function isPathAddress(text: string): boolean {
  return text.startsWith('/') || text.startsWith('~/');
}
