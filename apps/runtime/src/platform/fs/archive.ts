import { Buffer } from 'node:buffer';
import { createReadStream, createWriteStream } from 'node:fs';
import { chmod, mkdir, open, writeFile, type FileHandle } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';
import { createInflateRaw, crc32 } from 'node:zlib';

import { Data, Effect } from 'effect';

import { execCommand } from '../process/index.js';

const maxOutputBytes = 2_048;

const sigEocd = 0x06054b50;
const sigZip64Locator = 0x07064b50;
const sigCentralDir = 0x02014b50;
const sigLocalHeader = 0x04034b50;

const sIfmt = 0o170000;
const sIfdir = 0o040000;
const sIfreg = 0o100000;
const sIflnk = 0o120000;

export class ArchiveExtractError extends Data.TaggedError('ArchiveExtractError')<{
  readonly output: string | null;
  readonly cause: unknown;
}> {}

export interface ExtractArchiveInput {
  readonly archive: string;
  readonly into: string;
  readonly stripComponents: number;
}

type ArchiveFormat = 'tar_gz' | 'tar' | 'zip';

/**
 * Extracts a `.tar.gz`, `.tar`, or `.zip` archive into `into`, detecting the
 * format from the archive's magic bytes rather than its filename.
 *
 * Tarballs delegate to the system `tar` through `execCommand`; ZIP archives use
 * a pure-Node async stream reader that preserves Unix permissions and rejects
 * unsafe entries (traversal, symlinks, duplicates, ZIP64, unknown compression,
 * and CRC/size mismatches).
 */
export const extractArchive = Effect.fn('PlatformFs.extractArchive')(function* (
  input: ExtractArchiveInput,
): Effect.fn.Return<void, ArchiveExtractError> {
  const format = yield* Effect.tryPromise({
    try: () => detectArchiveFormat(input.archive),
    catch: (cause) =>
      new ArchiveExtractError({
        output: formatErrorOutput(cause),
        cause,
      }),
  });

  if (format === 'tar_gz' || format === 'tar') {
    const flag = format === 'tar_gz' ? '-xzf' : '-xf';
    yield* execCommand(
      'tar',
      [flag, input.archive, '-C', input.into, '--strip-components', String(input.stripComponents)],
      { maxBuffer: 1024 * 1024 },
    ).pipe(
      Effect.mapError(
        (cause) =>
          new ArchiveExtractError({
            output: boundedOutput(cause.stderr),
            cause,
          }),
      ),
    );
    return;
  }

  yield* Effect.tryPromise({
    try: (signal) => extractZip(input.archive, input.into, input.stripComponents, signal),
    catch: (cause) =>
      new ArchiveExtractError({
        output: formatErrorOutput(cause),
        cause,
      }),
  });
});

async function detectArchiveFormat(archivePath: string): Promise<ArchiveFormat> {
  const fh = await open(archivePath, 'r');
  try {
    const header = Buffer.alloc(262);
    const { bytesRead } = await fh.read(header, 0, header.length, 0);
    if (bytesRead >= 2 && header[0] === 0x1f && header[1] === 0x8b) {
      return 'tar_gz';
    }
    if (
      bytesRead >= 4 &&
      header[0] === 0x50 &&
      header[1] === 0x4b &&
      header[2] === 0x03 &&
      header[3] === 0x04
    ) {
      return 'zip';
    }
    if (bytesRead >= 262 && header.subarray(257, 262).toString('ascii') === 'ustar') {
      return 'tar';
    }
    throw new Error('Unrecognized archive format.');
  } finally {
    await fh.close();
  }
}

interface ZipEntry {
  readonly fileName: string;
  readonly hostOs: number;
  readonly flags: number;
  readonly compressionMethod: number;
  readonly crc32: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly unixMode: number;
  readonly unixPermBits: number;
  readonly isDirectory: boolean;
  readonly localHeaderOffset: number;
}

async function readExact(fh: FileHandle, length: number, position: number): Promise<Buffer> {
  const buf = Buffer.allocUnsafe(length);
  let totalRead = 0;
  while (totalRead < length) {
    const { bytesRead } = await fh.read(buf, totalRead, length - totalRead, position + totalRead);
    if (bytesRead === 0) {
      throw new Error(`Unexpected EOF reading ${length} bytes at offset ${position}.`);
    }
    totalRead += bytesRead;
  }
  return buf;
}

async function readZipDirectory(fh: FileHandle, fileSize: number): Promise<readonly ZipEntry[]> {
  if (fileSize < 22) {
    throw new Error(`Invalid ZIP archive: file too small (${fileSize} bytes).`);
  }

  const searchLen = Math.min(fileSize, 65535 + 22);
  const tailOffset = fileSize - searchLen;
  const tailBuf = await readExact(fh, searchLen, tailOffset);

  let eocdPosInTail = -1;
  for (let i = searchLen - 22; i >= 0; i--) {
    if (tailBuf.readUInt32LE(i) === sigEocd) {
      const commentLen = tailBuf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === searchLen) {
        eocdPosInTail = i;
        break;
      }
    }
  }
  if (eocdPosInTail === -1) {
    throw new Error('Invalid ZIP archive: End of Central Directory record not found.');
  }

  const eocdFileOffset = tailOffset + eocdPosInTail;
  const diskNumber = tailBuf.readUInt16LE(eocdPosInTail + 4);
  const cdStartDisk = tailBuf.readUInt16LE(eocdPosInTail + 6);
  const totalEntries = tailBuf.readUInt16LE(eocdPosInTail + 10);
  const cdSize = tailBuf.readUInt32LE(eocdPosInTail + 12);
  const cdOffset = tailBuf.readUInt32LE(eocdPosInTail + 16);

  if (
    totalEntries === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff ||
    diskNumber === 0xffff ||
    cdStartDisk === 0xffff
  ) {
    throw new Error('ZIP64 archives are not supported.');
  }

  if (eocdFileOffset >= 20) {
    const locatorBuf = await readExact(fh, 20, eocdFileOffset - 20);
    if (locatorBuf.readUInt32LE(0) === sigZip64Locator) {
      throw new Error('ZIP64 archives are not supported.');
    }
  }

  if (diskNumber !== 0 || cdStartDisk !== 0) {
    throw new Error('Multi-disk ZIP archives are not supported.');
  }
  if (cdOffset + cdSize > fileSize) {
    throw new Error('Invalid ZIP archive: Central Directory extends past EOF.');
  }

  const cdBuf = await readExact(fh, cdSize, cdOffset);
  const entries: ZipEntry[] = [];
  let pos = 0;

  for (let idx = 0; idx < totalEntries; idx++) {
    if (pos + 46 > cdBuf.length) {
      throw new Error(`Truncated Central Directory at entry ${idx}.`);
    }
    if (cdBuf.readUInt32LE(pos) !== sigCentralDir) {
      throw new Error(`Invalid Central Directory signature at entry ${idx}.`);
    }

    const versionMadeBy = cdBuf.readUInt16LE(pos + 4);
    const hostOs = versionMadeBy >>> 8;
    const flags = cdBuf.readUInt16LE(pos + 8);
    const compressionMethod = cdBuf.readUInt16LE(pos + 10);
    const entryCrc32 = cdBuf.readUInt32LE(pos + 16);
    const compressedSize = cdBuf.readUInt32LE(pos + 20);
    const uncompressedSize = cdBuf.readUInt32LE(pos + 24);
    const nameLen = cdBuf.readUInt16LE(pos + 28);
    const extraLen = cdBuf.readUInt16LE(pos + 30);
    const commentLen = cdBuf.readUInt16LE(pos + 32);
    const externalAttrs = cdBuf.readUInt32LE(pos + 38);
    const localHeaderOffset = cdBuf.readUInt32LE(pos + 42);

    const headerEnd = pos + 46 + nameLen + extraLen + commentLen;
    if (headerEnd > cdBuf.length) {
      throw new Error(`Truncated Central Directory entry ${idx}.`);
    }

    const fileName = cdBuf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    const extraBuf = cdBuf.subarray(pos + 46 + nameLen, pos + 46 + nameLen + extraLen);

    if (
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff ||
      hasZip64ExtraField(extraBuf)
    ) {
      throw new Error(`ZIP64 entry is not supported: ${fileName}`);
    }

    const unixMode = externalAttrs >>> 16;
    const fileTypeBits = unixMode & sIfmt;
    const isDirectory = fileName.endsWith('/') || (hostOs === 3 && fileTypeBits === sIfdir);

    entries.push({
      fileName,
      hostOs,
      flags,
      compressionMethod,
      crc32: entryCrc32,
      compressedSize,
      uncompressedSize,
      unixMode,
      unixPermBits: unixMode & 0o777,
      isDirectory,
      localHeaderOffset,
    });

    pos = headerEnd;
  }

  return entries;
}

function hasZip64ExtraField(extraBuf: Buffer): boolean {
  let offset = 0;
  while (offset + 4 <= extraBuf.length) {
    const headerId = extraBuf.readUInt16LE(offset);
    const dataSize = extraBuf.readUInt16LE(offset + 2);
    offset += 4;
    if (offset + dataSize > extraBuf.length) break;
    if (headerId === 0x0001) return true;
    offset += dataSize;
  }
  return false;
}

function resolveSafeEntryPath(
  rawName: string,
  isDirectory: boolean,
  stripComponents: number,
  resolvedDestDir: string,
): { readonly relPath: string; readonly targetPath: string } | null {
  if (rawName.includes('\0')) {
    throw new Error(`Unsafe ZIP entry name contains NUL byte: ${JSON.stringify(rawName)}`);
  }
  if (rawName.includes('\\')) {
    throw new Error(`Unsafe ZIP entry name contains backslash: ${JSON.stringify(rawName)}`);
  }
  if (rawName.startsWith('/') || /^[A-Za-z]:/.test(rawName)) {
    throw new Error(`Unsafe absolute ZIP entry path: ${JSON.stringify(rawName)}`);
  }

  const trimmed = isDirectory ? rawName.replace(/\/+$/, '') : rawName;
  const segments = trimmed.length === 0 ? [] : trimmed.split('/');

  for (const seg of segments) {
    if (seg === '' || seg === '.' || seg === '..') {
      throw new Error(`Unsafe ZIP entry path traversal segment: ${JSON.stringify(rawName)}`);
    }
  }

  if (segments.length <= stripComponents) {
    if (isDirectory) return null;
    throw new Error(
      `ZIP file entry ${JSON.stringify(rawName)} has too few path components for stripComponents=${stripComponents}.`,
    );
  }

  const strippedSegments = segments.slice(stripComponents);
  const relPath = strippedSegments.join('/');
  const targetPath = resolve(resolvedDestDir, ...strippedSegments);
  const destPrefix = resolvedDestDir.endsWith(sep) ? resolvedDestDir : `${resolvedDestDir}${sep}`;

  if (!targetPath.startsWith(destPrefix)) {
    throw new Error(`ZIP entry escapes destination directory: ${JSON.stringify(rawName)}`);
  }

  return { relPath, targetPath };
}

function extractEntryStream(
  zipPath: string,
  dataOffset: number,
  entry: ZipEntry,
  targetPath: string,
  fileMode: number,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(new Error('ZIP extraction aborted.'));
  }

  if (entry.compressionMethod === 0 && entry.compressedSize === 0) {
    if (entry.uncompressedSize !== 0 || entry.crc32 !== 0) {
      return Promise.reject(
        new Error(`Corrupt empty STORED entry ${entry.fileName}: size/CRC mismatch.`),
      );
    }
    return writeFile(targetPath, Buffer.alloc(0), { mode: fileMode });
  }

  if (entry.compressionMethod === 0 && entry.compressedSize !== entry.uncompressedSize) {
    return Promise.reject(
      new Error(
        `Corrupt STORED entry ${entry.fileName}: compressedSize (${entry.compressedSize}) !== uncompressedSize (${entry.uncompressedSize}).`,
      ),
    );
  }

  return new Promise<void>((resolvePromise, rejectPromise) => {
    let settled = false;
    let actualBytes = 0;
    let runningCrc = 0;

    const rs = createReadStream(zipPath, {
      start: dataOffset,
      end: dataOffset + entry.compressedSize - 1,
      highWaterMark: 256 * 1024,
    });
    const ws = createWriteStream(targetPath, { mode: fileMode });
    const inflate =
      entry.compressionMethod === 8 ? createInflateRaw({ chunkSize: 256 * 1024 }) : null;
    const source = inflate ? rs.pipe(inflate) : rs;

    const cleanup = () => {
      signal.removeEventListener('abort', onAbort);
    };

    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      rs.destroy();
      inflate?.destroy();
      ws.destroy();
      rejectPromise(err);
    };

    const onAbort = () => fail(new Error('ZIP extraction aborted.'));
    signal.addEventListener('abort', onAbort, { once: true });

    rs.on('error', fail);
    inflate?.on('error', fail);
    ws.on('error', fail);

    source.on('data', (chunk: Buffer) => {
      actualBytes += chunk.length;
      if (actualBytes > entry.uncompressedSize) {
        fail(
          new Error(
            `ZIP entry ${entry.fileName} exceeded declared uncompressedSize (${entry.uncompressedSize}).`,
          ),
        );
        return;
      }
      runningCrc = crc32(chunk, runningCrc);
      if (!ws.write(chunk)) {
        source.pause();
        ws.once('drain', () => {
          if (!settled) source.resume();
        });
      }
    });

    source.on('end', () => {
      if (!settled) ws.end();
    });

    ws.on('finish', () => {
      if (settled) return;
      if (actualBytes !== entry.uncompressedSize) {
        fail(
          new Error(
            `ZIP entry ${entry.fileName} size mismatch: expected ${entry.uncompressedSize}, got ${actualBytes}.`,
          ),
        );
        return;
      }
      if (runningCrc >>> 0 !== entry.crc32 >>> 0) {
        fail(
          new Error(
            `ZIP entry ${entry.fileName} CRC-32 mismatch: expected 0x${entry.crc32.toString(16)}, got 0x${(runningCrc >>> 0).toString(16)}.`,
          ),
        );
        return;
      }
      settled = true;
      cleanup();
      resolvePromise();
    });
  });
}

async function extractZip(
  zipPath: string,
  destDir: string,
  stripComponents: number,
  signal: AbortSignal,
): Promise<void> {
  const resolvedDestDir = resolve(destDir);
  await mkdir(resolvedDestDir, { recursive: true });

  const fh = await open(zipPath, 'r');
  try {
    const stat = await fh.stat();
    const entries = await readZipDirectory(fh, stat.size);
    const seenPaths = new Set<string>();
    const plan: Array<{
      readonly entry: ZipEntry;
      readonly relPath: string;
      readonly targetPath: string;
    }> = [];

    // Pass 1: validate every entry before writing anything to disk.
    for (const entry of entries) {
      if ((entry.flags & 0x1) !== 0) {
        throw new Error(`Encrypted ZIP entry is not supported: ${entry.fileName}`);
      }
      if (entry.compressionMethod !== 0 && entry.compressionMethod !== 8) {
        throw new Error(
          `Unsupported ZIP compression method ${entry.compressionMethod} for ${entry.fileName}.`,
        );
      }

      const fileTypeBits = entry.unixMode & sIfmt;
      if (fileTypeBits === sIflnk) {
        throw new Error(`ZIP symlink entry rejected: ${entry.fileName}`);
      }
      if (fileTypeBits !== 0 && fileTypeBits !== sIfreg && fileTypeBits !== sIfdir) {
        throw new Error(`Unsupported ZIP special file type rejected: ${entry.fileName}`);
      }

      const resolved = resolveSafeEntryPath(
        entry.fileName,
        entry.isDirectory,
        stripComponents,
        resolvedDestDir,
      );
      if (!resolved) continue;

      if (seenPaths.has(resolved.relPath)) {
        throw new Error(`Duplicate ZIP entry path rejected: ${resolved.relPath}`);
      }
      seenPaths.add(resolved.relPath);
      plan.push({ entry, ...resolved });
    }

    // Pass 2: extract validated entries. Directory permissions are deferred
    // until after all files are written (deepest first) so a read-only
    // directory (e.g. 0555) does not block creating files inside it.
    const deferredDirModes: Array<{
      readonly targetPath: string;
      readonly mode: number;
      readonly depth: number;
    }> = [];

    for (const { entry, relPath, targetPath } of plan) {
      if (signal.aborted) {
        throw new Error('ZIP extraction aborted.');
      }

      if (entry.isDirectory) {
        await mkdir(targetPath, { recursive: true });
        if (entry.hostOs === 3 && entry.unixPermBits !== 0) {
          deferredDirModes.push({
            targetPath,
            mode: entry.unixPermBits,
            depth: relPath.split('/').length,
          });
        }
        continue;
      }

      await mkdir(dirname(targetPath), { recursive: true });

      const localHeader = await readExact(fh, 30, entry.localHeaderOffset);
      if (localHeader.readUInt32LE(0) !== sigLocalHeader) {
        throw new Error(`Invalid Local File Header signature for ${entry.fileName}.`);
      }
      const localNameLen = localHeader.readUInt16LE(26);
      const localExtraLen = localHeader.readUInt16LE(28);
      const dataOffset = entry.localHeaderOffset + 30 + localNameLen + localExtraLen;
      if (dataOffset + entry.compressedSize > stat.size) {
        throw new Error(`ZIP entry data extends past EOF: ${entry.fileName}`);
      }

      const hasUnixPerms = entry.hostOs === 3 && entry.unixPermBits !== 0;
      const fileMode = hasUnixPerms ? entry.unixPermBits : 0o644;

      await extractEntryStream(zipPath, dataOffset, entry, targetPath, fileMode, signal);
      if (hasUnixPerms) {
        // Explicit chmod bypasses process umask so exact archive mode bits are preserved.
        await chmod(targetPath, entry.unixPermBits);
      }
    }

    deferredDirModes.sort((a, b) => b.depth - a.depth);
    for (const { targetPath, mode } of deferredDirModes) {
      await chmod(targetPath, mode);
    }
  } finally {
    await fh.close();
  }
}

function formatErrorOutput(cause: unknown): string | null {
  if (cause instanceof Error && cause.message) {
    return boundedOutput(cause.message);
  }
  return null;
}

function boundedOutput(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const bytes = Buffer.from(trimmed, 'utf8');
  if (bytes.byteLength <= maxOutputBytes) return trimmed;
  return bytes
    .subarray(bytes.byteLength - maxOutputBytes)
    .toString('utf8')
    .replace(/^\uFFFD+/, '');
}
