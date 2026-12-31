import { browserCopy } from '../../copy/index.js';

export interface BrowserErrorMessage {
  readonly title: string;
  readonly body: string;
  readonly missingLibraries?: readonly string[] | undefined;
  readonly diagnostic?: string | null | undefined;
}

/** Everything the card says, as plain text to paste into a report. */
export function browserErrorText({
  title,
  body,
  missingLibraries = [],
  diagnostic,
}: BrowserErrorMessage): string {
  return [
    `${title}\n${body}`,
    missingLibraries.length > 0 &&
      [`${browserCopy.missingLibrariesLabel}:`, ...missingLibraries].join('\n'),
    diagnostic && `${browserCopy.diagnosticLabel}:\n${diagnostic}`,
  ]
    .filter(Boolean)
    .join('\n\n');
}
