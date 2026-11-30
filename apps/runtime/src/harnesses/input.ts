/** One step of writing a prompt into a terminal: bytes to write, or a pause before the next write. */
export type InputStep = { readonly write: string } | { readonly pauseMs: number };

/** A skill or command the prompt invokes, named without the harness's sigil. */
export interface PromptInvocation {
  readonly kind: 'skill' | 'command';
  readonly name: string;
}

/**
 * A prompt as the harness receives it: its invocations apart from its text, so the harness decides how
 * both reach its composer (ADR 0007). `text` is verbatim, and absent when only invocations are sent.
 */
export interface HarnessPrompt {
  readonly invocations: readonly PromptInvocation[];
  readonly text: string | undefined;
}

/** How a prompt reaches a harness (ADR 0007 input encoding). */
export interface HarnessInput {
  /** The byte the composer sends for a newline that does not submit. */
  readonly newline: string;
  /** The composer encoding: the terminal writes and pauses that deliver and submit the prompt. */
  readonly prepareInput: (prompt: HarnessPrompt) => readonly InputStep[];
  /** The prompt as one string, where only a string fits: a headless argument, the operation log. */
  readonly promptText: (prompt: HarnessPrompt) => string;
}

export const rawNewline = '\n';

/** The pause after each invocation's paste, so the composer takes it apart from the next paste. */
export const invocationGapMs = 100;
/** The pause between the last paste and Enter. */
export const submitGapMs = 250;

const paste = (text: string): InputStep => ({
  write: `\x1b[200~${text.replace(/\r\n/g, '\n')}\x1b[201~`,
});

/**
 * The encoding every terminal harness uses today, given its own invocation token. Each invocation is
 * its own bracketed paste with a trailing space, which closes any slash or sigil suggestion menu, so
 * a composer that collapses a long paste into a placeholder still sees the invocation as typed input.
 * Then the text as one paste, a pause, and Enter. With no invocations it is one paste, a pause, Enter.
 */
export function pastedPrompt(
  token: (invocation: PromptInvocation) => string,
): Pick<HarnessInput, 'prepareInput' | 'promptText'> {
  return {
    prepareInput: ({ invocations, text }) => {
      const pastes = [
        ...invocations.map((invocation) => paste(`${token(invocation)} `)),
        ...(text === undefined ? [] : [paste(text)]),
      ];
      // The invocation gap separates one paste from the next; the last paste is followed by the submit gap.
      const steps: InputStep[] = pastes.flatMap((step, index) =>
        index === 0 ? [step] : [{ pauseMs: invocationGapMs }, step],
      );
      steps.push({ pauseMs: submitGapMs }, { write: '\r' });
      return steps;
    },
    promptText: ({ invocations, text }) => {
      const tokens = invocations.map(token).join(' ');
      if (text === undefined) return tokens;
      return tokens.length === 0 ? text : `${tokens} ${text}`;
    },
  };
}
