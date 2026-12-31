import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { crc32, deflateRawSync } from 'node:zlib';

import { Cause, Effect, Exit, Option } from 'effect';

import { ArchiveExtractError, extractArchive } from './archive.js';

const sigEocd = 0x06054b50;
const sigZip64Locator = 0x07064b50;
const sigCentralDir = 0x02014b50;
const sigLocalHeader = 0x04034b50;

const sIfreg = 0o100000;
const sIfdir = 0o040000;
const sIflnk = 0o120000;
const sIfifo = 0o010000;

interface SyntheticZipEntry {
  readonly fileName: string;
  readonly content?: string | Buffer;
  readonly compressionMethod?: number;
  readonly hostOs?: number;
  readonly unixMode?: number;
  readonly flags?: number;
  readonly corruptCrc?: boolean;
  readonly extraField?: Buffer;
  readonly forceZip64EntrySentinel?: boolean;
}

function buildSyntheticZip(
  specs: readonly SyntheticZipEntry[],
  options: { readonly forceZip64EocdSentinel?: boolean; readonly addZip64Locator?: boolean } = {},
): Buffer {
  const localChunks: Buffer[] = [];
  const cdChunks: Buffer[] = [];
  let offset = 0;

  for (const spec of specs) {
    const nameBuf = Buffer.from(spec.fileName, 'utf8');
    const rawData = Buffer.isBuffer(spec.content)
      ? spec.content
      : Buffer.from(spec.content ?? '', 'utf8');
    const method = spec.compressionMethod ?? 0;
    const compData = method === 8 ? deflateRawSync(rawData) : rawData;
    const actualCrc = crc32(rawData) >>> 0;
    const entryCrc = spec.corruptCrc ? (actualCrc ^ 0xffffffff) >>> 0 : actualCrc;
    const hostOs = spec.hostOs ?? 3;
    const versionMadeBy = (hostOs << 8) | 30;
    const unixMode = spec.unixMode ?? sIfreg | 0o644;
    const externalAttrs = (unixMode << 16) >>> 0;
    const flags = spec.flags ?? 0x0800;
    const extraBuf = spec.extraField ?? Buffer.alloc(0);

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(sigLocalHeader, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(flags, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(entryCrc, 14);
    lfh.writeUInt32LE(compData.length, 18);
    lfh.writeUInt32LE(rawData.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    localChunks.push(lfh, nameBuf, compData);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(sigCentralDir, 0);
    cdh.writeUInt16LE(versionMadeBy, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(flags, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt32LE(entryCrc, 16);
    cdh.writeUInt32LE(spec.forceZip64EntrySentinel ? 0xffffffff : compData.length, 20);
    cdh.writeUInt32LE(rawData.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(extraBuf.length, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt32LE(externalAttrs, 38);
    cdh.writeUInt32LE(offset, 42);

    cdChunks.push(cdh, nameBuf, extraBuf);
    offset += lfh.length + nameBuf.length + compData.length;
  }

  const cdBuf = Buffer.concat(cdChunks);
  const locatorChunks: Buffer[] = [];
  if (options.addZip64Locator) {
    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(sigZip64Locator, 0);
    locatorChunks.push(locator);
  }

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(sigEocd, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(options.forceZip64EocdSentinel ? 0xffff : specs.length, 8);
  eocd.writeUInt16LE(options.forceZip64EocdSentinel ? 0xffff : specs.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, cdBuf, ...locatorChunks, eocd]);
}

describe('extractArchive', () => {
  const dirs: string[] = [];

  function tempDir() {
    const dir = mkdtempSync(join(tmpdir(), 'isagi-archive-test-'));
    dirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      try {
        chmodSync(join(dir, 'out', 'ro'), 0o755);
      } catch {
        // ignore
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('detects and extracts .tar.gz regardless of filename, preserving modes', async () => {
    const root = tempDir();
    const src = join(root, 'src');
    mkdirSync(join(src, 'top', 'bin'), { recursive: true });
    const binPath = join(src, 'top', 'bin', 'tool');
    writeFileSync(binPath, '#!/bin/sh\necho ok\n', 'utf8');
    chmodSync(binPath, 0o755);

    // Deliberately name the archive with no extension so format detection relies on bytes.
    const archive = join(root, 'artifact');
    execFileSync('tar', ['-czf', archive, '-C', src, 'top']);

    const into = join(root, 'out');
    mkdirSync(into, { recursive: true });
    await Effect.runPromise(extractArchive({ archive, into, stripComponents: 1 }));

    const extracted = join(into, 'bin', 'tool');
    assert.equal(readFileSync(extracted, 'utf8'), '#!/bin/sh\necho ok\n');
    assert.equal(statSync(extracted).mode & 0o777, 0o755);
  });

  it('detects and extracts plain .tar regardless of filename', async () => {
    const root = tempDir();
    const src = join(root, 'src');
    mkdirSync(join(src, 'pkg'), { recursive: true });
    writeFileSync(join(src, 'pkg', 'hello.txt'), 'plain tar', 'utf8');

    const archive = join(root, 'artifact.bin');
    execFileSync('tar', ['-cf', archive, '-C', src, 'pkg']);

    const into = join(root, 'out');
    mkdirSync(into, { recursive: true });
    await Effect.runPromise(extractArchive({ archive, into, stripComponents: 1 }));

    assert.equal(readFileSync(join(into, 'hello.txt'), 'utf8'), 'plain tar');
  });

  it('detects and extracts .zip (STORE and DEFLATE) regardless of filename and preserves Unix modes', async () => {
    const root = tempDir();
    const archive = join(root, 'artifact.unknown');
    writeFileSync(
      archive,
      buildSyntheticZip([
        { fileName: 'bundle/', unixMode: sIfdir | 0o755 },
        {
          fileName: 'bundle/bin/app',
          content: '#!/bin/sh\necho run\n',
          compressionMethod: 8,
          unixMode: sIfreg | 0o755,
        },
        {
          fileName: 'bundle/readme.txt',
          content: 'stored content',
          compressionMethod: 0,
          unixMode: sIfreg | 0o640,
        },
        {
          fileName: 'bundle/empty.txt',
          content: '',
          compressionMethod: 0,
          unixMode: sIfreg | 0o644,
        },
      ]),
    );

    const into = join(root, 'out');
    await Effect.runPromise(extractArchive({ archive, into, stripComponents: 1 }));

    assert.equal(readFileSync(join(into, 'bin', 'app'), 'utf8'), '#!/bin/sh\necho run\n');
    assert.equal(statSync(join(into, 'bin', 'app')).mode & 0o777, 0o755);
    assert.equal(readFileSync(join(into, 'readme.txt'), 'utf8'), 'stored content');
    assert.equal(statSync(join(into, 'readme.txt')).mode & 0o777, 0o640);
    assert.equal(readFileSync(join(into, 'empty.txt'), 'utf8'), '');
  });

  it('extracts a ZIP containing a read-only directory and applies its mode after writing children', async () => {
    const root = tempDir();
    const archive = join(root, 'readonly.zip');
    writeFileSync(
      archive,
      buildSyntheticZip([
        { fileName: 'top/ro/', unixMode: sIfdir | 0o555 },
        { fileName: 'top/ro/f', content: 'inside readonly dir', unixMode: sIfreg | 0o644 },
      ]),
    );

    const into = join(root, 'out');
    await Effect.runPromise(extractArchive({ archive, into, stripComponents: 1 }));

    assert.equal(readFileSync(join(into, 'ro', 'f'), 'utf8'), 'inside readonly dir');
    assert.equal(statSync(join(into, 'ro')).mode & 0o777, 0o555);
  });

  it('rejects a corrupt gzipped tar with bounded stderr from tar', async () => {
    const root = tempDir();
    const archive = join(root, 'corrupt.tar.gz');
    // Starts with gzip magic bytes (1f 8b) so detection routes to `tar -xzf`.
    writeFileSync(archive, Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0xde, 0xad, 0xbe, 0xef]));

    const into = join(root, 'out');
    mkdirSync(into, { recursive: true });
    const exit = await Effect.runPromiseExit(extractArchive({ archive, into, stripComponents: 1 }));
    assert.equal(Exit.isFailure(exit), true);
    const error = Exit.isFailure(exit) ? Option.getOrNull(Cause.findErrorOption(exit.cause)) : null;
    assert.ok(error instanceof ArchiveExtractError);
    assert.ok(error.output !== null && error.output.length > 0);
    assert.ok(Buffer.byteLength(error.output, 'utf8') <= 2_048);
  });

  it('rejects unrecognized archive bytes', async () => {
    const root = tempDir();
    const archive = join(root, 'artifact.tar.gz');
    writeFileSync(archive, 'not an archive at all', 'utf8');

    const exit = await Effect.runPromiseExit(
      extractArchive({ archive, into: join(root, 'out'), stripComponents: 0 }),
    );
    assert.equal(Exit.isFailure(exit), true);
    const error = Exit.isFailure(exit) ? Option.getOrNull(Cause.findErrorOption(exit.cause)) : null;
    assert.ok(error instanceof ArchiveExtractError);
    assert.match(error.output ?? '', /Unrecognized archive format/u);
  });

  const maliciousCases: ReadonlyArray<{
    readonly name: string;
    readonly expectedOutput: RegExp;
    readonly zip: () => Buffer;
  }> = [
    {
      name: 'path traversal (..)',
      expectedOutput: /traversal/i,
      zip: () => buildSyntheticZip([{ fileName: 'top/../escape.txt', content: 'bad' }]),
    },
    {
      name: 'absolute path',
      expectedOutput: /absolute/i,
      zip: () => buildSyntheticZip([{ fileName: '/etc/passwd', content: 'bad' }]),
    },
    {
      name: 'backslashes',
      expectedOutput: /backslash/i,
      zip: () => buildSyntheticZip([{ fileName: 'top\\sub\\file.txt', content: 'bad' }]),
    },
    {
      name: 'duplicate destinations',
      expectedOutput: /duplicate/i,
      zip: () =>
        buildSyntheticZip([
          { fileName: 'top/dup.txt', content: 'first' },
          { fileName: 'top/dup.txt', content: 'second' },
        ]),
    },
    {
      name: 'symlinks',
      expectedOutput: /symlink/i,
      zip: () =>
        buildSyntheticZip([
          { fileName: 'top/link', content: '/etc/passwd', unixMode: sIflnk | 0o777 },
        ]),
    },
    {
      name: 'special files (FIFO)',
      expectedOutput: /special file/i,
      zip: () =>
        buildSyntheticZip([{ fileName: 'top/fifo', content: '', unixMode: sIfifo | 0o644 }]),
    },
    {
      name: 'ZIP64 EOCD sentinel',
      expectedOutput: /ZIP64/i,
      zip: () =>
        buildSyntheticZip([{ fileName: 'top/file.txt', content: 'ok' }], {
          forceZip64EocdSentinel: true,
        }),
    },
    {
      name: 'ZIP64 EOCD locator',
      expectedOutput: /ZIP64/i,
      zip: () =>
        buildSyntheticZip([{ fileName: 'top/file.txt', content: 'ok' }], {
          addZip64Locator: true,
        }),
    },
    {
      name: 'ZIP64 entry sentinel',
      expectedOutput: /ZIP64/i,
      zip: () =>
        buildSyntheticZip([
          { fileName: 'top/file.txt', content: 'ok', forceZip64EntrySentinel: true },
        ]),
    },
    {
      name: 'ZIP64 extra field (0x0001)',
      expectedOutput: /ZIP64/i,
      zip: () => {
        const extra = Buffer.alloc(4);
        extra.writeUInt16LE(0x0001, 0);
        extra.writeUInt16LE(0, 2);
        return buildSyntheticZip([{ fileName: 'top/file.txt', content: 'ok', extraField: extra }]);
      },
    },
    {
      name: 'unknown compression method',
      expectedOutput: /compression method/i,
      zip: () =>
        buildSyntheticZip([{ fileName: 'top/file.txt', content: 'ok', compressionMethod: 93 }]),
    },
    {
      name: 'CRC-32 mismatch',
      expectedOutput: /CRC-32 mismatch/i,
      zip: () =>
        buildSyntheticZip([
          { fileName: 'top/file.txt', content: 'ok', compressionMethod: 8, corruptCrc: true },
        ]),
    },
  ];

  for (const testCase of maliciousCases) {
    it(`rejects ZIP with ${testCase.name}`, async () => {
      const root = tempDir();
      const archive = join(root, 'bad.zip');
      writeFileSync(archive, testCase.zip());

      const exit = await Effect.runPromiseExit(
        extractArchive({ archive, into: join(root, 'out'), stripComponents: 1 }),
      );
      assert.equal(Exit.isFailure(exit), true);
      const error = Exit.isFailure(exit)
        ? Option.getOrNull(Cause.findErrorOption(exit.cause))
        : null;
      assert.ok(error instanceof ArchiveExtractError);
      assert.match(error.output ?? '', testCase.expectedOutput);
    });
  }
});
