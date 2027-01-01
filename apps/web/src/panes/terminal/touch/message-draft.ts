import { Atom } from 'effect/reactivity';

/** What is written but not sent in a terminal pane's message box, kept while the page is open. */
export const messageDraftAtom = Atom.family((_paneId: number) =>
  Atom.make('').pipe(Atom.keepAlive),
);
