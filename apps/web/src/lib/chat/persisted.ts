/**
 * Browser storage for a Chat UI pane's kept work (its draft and outbox). The runtime owns the
 * conversation; what the user typed but has not handed over yet is the page's, so it lives in
 * `localStorage` and survives pane screens, remounts and reloads. A missing or broken storage
 * (private mode, quota, a node test) degrades to memory only.
 */
import { Schema } from 'effect';
import { Atom } from 'effect/reactivity';

export interface KeptStorage {
  readonly get: (key: string) => string | null;
  readonly set: (key: string, value: string) => void;
  readonly remove: (key: string) => void;
}

const memory = new Map<string, string>();

/** `localStorage` when the page has one, else a per-page memory map. */
export const browserKeptStorage: KeptStorage = {
  get: (key) => {
    try {
      return globalThis.localStorage?.getItem(key) ?? memory.get(key) ?? null;
    } catch {
      return memory.get(key) ?? null;
    }
  },
  set: (key, value) => {
    memory.set(key, value);
    try {
      globalThis.localStorage?.setItem(key, value);
    } catch {
      // Memory keeps it for this page; a full or blocked storage is not worth an error.
    }
  },
  remove: (key) => {
    memory.delete(key);
    try {
      globalThis.localStorage?.removeItem(key);
    } catch {
      // As above.
    }
  },
};

/** The storage kept work goes to. Tests seed an in-memory one through the registry. */
export const keptStorageAtom = Atom.make<KeptStorage>(browserKeptStorage).pipe(Atom.keepAlive);

/** Reads one stored value, or `fallback` when it is absent or no longer decodes. */
export function readKept<S extends Schema.Top>(
  storage: KeptStorage,
  key: string,
  schema: S,
  fallback: S['Type'],
): S['Type'] {
  const raw = storage.get(key);
  if (raw === null) return fallback;
  try {
    const decoded = Schema.decodeUnknownOption(schema as never)(JSON.parse(raw));
    return decoded._tag === 'Some' ? (decoded.value as S['Type']) : fallback;
  } catch {
    return fallback;
  }
}

export function writeKept(storage: KeptStorage, key: string, value: unknown, empty: boolean): void {
  if (empty) storage.remove(key);
  else storage.set(key, JSON.stringify(value));
}
