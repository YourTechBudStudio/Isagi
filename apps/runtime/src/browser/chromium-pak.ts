/** Chromium's `.pak` resource archive, format version 5: a header, an id/offset table, aliases, then the bytes. */

import { describeSafely, type SafeDiagnostic } from '../platform/diagnostics/index.js';

const PAK_VERSION = 5;
const HEADER_BYTES = 12;
const ENTRY_BYTES = 6;
const ALIAS_BYTES = 4;

export class PakFormatError extends Error implements SafeDiagnostic {
  constructor(readonly reason: 'unsupported version' | 'corrupt offsets' | 'corrupt aliases') {
    super(`Chromium resource file: ${reason}`);
  }

  [describeSafely]() {
    return { label: `Chromium resource file: ${this.reason}`, cause: null };
  }
}

export interface PakResource {
  readonly id: number;
  readonly data: Buffer;
}

interface Pak {
  readonly encoding: number;
  /** Sorted by id, as Chromium's lookup requires. */
  readonly resources: readonly PakResource[];
  readonly aliases: readonly { readonly id: number; readonly targetId: number }[];
}

export function decodePak(bytes: Buffer): Pak {
  if (bytes.readUInt32LE(0) !== PAK_VERSION) throw new PakFormatError('unsupported version');
  const count = bytes.readUInt16LE(8);
  const aliasCount = bytes.readUInt16LE(10);
  const offsetAt = (index: number) => bytes.readUInt32LE(HEADER_BYTES + ENTRY_BYTES * index + 2);

  const resources = Array.from({ length: count }, (_, index) => {
    const start = offsetAt(index);
    const end = offsetAt(index + 1);
    if (start > end || end > bytes.length) throw new PakFormatError('corrupt offsets');
    return {
      id: bytes.readUInt16LE(HEADER_BYTES + ENTRY_BYTES * index),
      data: bytes.subarray(start, end),
    };
  });
  const aliasStart = HEADER_BYTES + ENTRY_BYTES * (count + 1);
  const aliases = Array.from({ length: aliasCount }, (_, index) => {
    const at = aliasStart + ALIAS_BYTES * index;
    const target = resources[bytes.readUInt16LE(at + 2)];
    if (!target) throw new PakFormatError('corrupt aliases');
    return { id: bytes.readUInt16LE(at), targetId: target.id };
  });
  return { encoding: bytes.readUInt8(4), resources, aliases };
}

function encodePak({ encoding, resources, aliases }: Pak): Buffer {
  const tableEnd = HEADER_BYTES + ENTRY_BYTES * (resources.length + 1);
  const head = Buffer.alloc(tableEnd + ALIAS_BYTES * aliases.length);
  head.writeUInt32LE(PAK_VERSION, 0);
  head.writeUInt8(encoding, 4);
  head.writeUInt16LE(resources.length, 8);
  head.writeUInt16LE(aliases.length, 10);

  let offset = head.length;
  resources.forEach(({ id, data }, index) => {
    head.writeUInt16LE(id, HEADER_BYTES + ENTRY_BYTES * index);
    head.writeUInt32LE(offset, HEADER_BYTES + ENTRY_BYTES * index + 2);
    offset += data.length;
  });
  // The sentinel entry (id 0) marks where the last resource ends.
  head.writeUInt32LE(offset, tableEnd - ENTRY_BYTES + 2);

  // Aliases name their target by table position, which moves when a resource is inserted.
  const positions = new Map(resources.map(({ id }, index) => [id, index]));
  aliases.forEach(({ id, targetId }, index) => {
    head.writeUInt16LE(id, tableEnd + ALIAS_BYTES * index);
    head.writeUInt16LE(positions.get(targetId)!, tableEnd + ALIAS_BYTES * index + 2);
  });
  return Buffer.concat([head, ...resources.map(({ data }) => data)]);
}

/** The archive with `resource` added or replaced, or `null` when it already holds exactly those bytes. */
export function withPakResource(bytes: Buffer, resource: PakResource): Buffer | null {
  const pak = decodePak(bytes);
  if (pak.resources.some(({ id, data }) => id === resource.id && data.equals(resource.data))) {
    return null;
  }
  const resources = [...pak.resources.filter(({ id }) => id !== resource.id), resource].sort(
    (left, right) => left.id - right.id,
  );
  return encodePak({ ...pak, resources });
}
