/** One step of writing a prompt into a terminal: bytes to write, or a pause before the next write. */
export type InputStep = { readonly write: string } | { readonly pauseMs: number };

/** How text reaches a harness's terminal (ADR 0007 input encoding). */
export interface HarnessInput {
  /** The byte the composer sends for a newline that does not submit. */
  readonly newline: string;
  readonly prepareInput: (text: string) => readonly InputStep[];
  readonly promptToken: (kind: 'skill' | 'command', name: string) => string;
}

export const rawNewline = '\n';

/** One bracketed paste, a 250 ms pause, then Enter: the prompt encoding every terminal harness uses today. */
export const bracketedPrompt = (text: string): readonly InputStep[] => [
  { write: `\x1b[200~${text.replace(/\r\n/g, '\n')}\x1b[201~` },
  { pauseMs: 250 },
  { write: '\r' },
];
