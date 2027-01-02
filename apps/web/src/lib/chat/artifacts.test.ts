import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { ArtifactDescriptorWire } from '@isagi/shared/contracts';
import { RuntimeApiError } from '@isagi/shared/runtime-client';

import {
  artifactReadFailure,
  extractArtifactCandidates,
  linkCandidate,
  linkFragment,
  probeBatches,
  replyArtifacts,
  probeRequest,
  withProbeResults,
  type ArtifactProbeEntry,
} from './artifacts.js';

const artifact = (key: string, overrides: Partial<ArtifactDescriptorWire> = {}) =>
  ({
    key,
    source: 'file',
    format: 'markdown',
    name: key.split('/').at(-1) ?? key,
    displayPath: key,
    location: key,
    ...overrides,
  }) satisfies ArtifactDescriptorWire;

describe('extractArtifactCandidates', () => {
  test('takes markdown link targets, decoding file: URLs the way the rendered link does', () => {
    assert.deepEqual(
      extractArtifactCandidates(
        'See [doc](docs/a.md), [file](file:///tmp/b%20c.html) and [page](https://example.com/x).',
      ),
      ['docs/a.md', '/tmp/b c.html', 'https://example.com/x'],
    );
  });

  test('finds bare relative, absolute, home and file:// paths in prose', () => {
    assert.deepEqual(
      extractArtifactCandidates(
        'Wrote docs/plan.md, /tmp/report.html and ~/notes/today.htm (also ./README.md). Then file:///tmp/x.md.',
      ),
      ['docs/plan.md', '/tmp/report.html', '~/notes/today.htm', './README.md', '/tmp/x.md'],
    );
  });

  test('takes http(s) URLs, linkified or not, without trailing punctuation', () => {
    assert.deepEqual(
      extractArtifactCandidates('Open https://example.com/a.html. Or http://localhost:5173/!'),
      ['https://example.com/a.html', 'http://localhost:5173/'],
    );
  });

  test('takes a code span only when it is wholly one path or URL', () => {
    assert.deepEqual(
      extractArtifactCandidates('Edit `docs/a.md` but not `cat docs/b.md` or `*.md`.'),
      ['docs/a.md'],
    );
  });

  test('skips fenced and indented code blocks', () => {
    const source = [
      'Intro mentions real.md.',
      '',
      '```sh',
      'cat fenced.md https://fenced.example.com',
      '```',
      '',
      '    indented.html',
      '',
      'Outro.',
    ].join('\n');
    assert.deepEqual(extractArtifactCandidates(source), ['real.md']);
  });

  test('ignores files that are not Markdown or HTML', () => {
    assert.deepEqual(
      extractArtifactCandidates('Changed src/a.ts, logo.png, data.json and [cfg](config.yaml).'),
      [],
    );
  });

  test('dedupes within a reply, a link and its bare twin included', () => {
    assert.deepEqual(
      extractArtifactCandidates('[plan](docs/plan.md) — docs/plan.md, again `docs/plan.md`.'),
      ['docs/plan.md'],
    );
  });

  test('drops an editor :line[:column] suffix, in prose and in link targets', () => {
    assert.deepEqual(
      extractArtifactCandidates('See docs/plan.md:12, `notes.md:3:4` and [x](docs/b.md:7).'),
      ['docs/plan.md', 'notes.md', 'docs/b.md'],
    );
    assert.equal(linkCandidate({ kind: 'file', path: 'docs/b.md:7' }), 'docs/b.md');
  });

  test('keeps underscores and asterisks that are part of a name', () => {
    assert.deepEqual(extractArtifactCandidates('Edit `_index.md` and _drafts/_post.md'), [
      '_index.md',
      '_drafts/_post.md',
    ]);
  });

  test('drops a #fragment from file links so they match the rendered label', () => {
    assert.deepEqual(extractArtifactCandidates('[s](docs/a.md#setup)'), ['docs/a.md']);
    assert.equal(linkCandidate({ kind: 'file', path: 'docs/a.md#setup' }), 'docs/a.md');
    assert.equal(linkCandidate({ kind: 'file', path: 'src/a.ts' }), null);
    assert.equal(linkCandidate({ kind: 'web', href: 'mailto:a@b.c' }), null);
  });
});

describe('probe cache', () => {
  test('asks once per new reply, newest first, skipping known artifacts and requests in flight', () => {
    const plan = artifact('/w/docs/plan.md');
    const cache = new Map<string, ArtifactProbeEntry | null>([
      ['docs/plan.md', { artifact: plan }],
      ['gone.md', null],
    ]);
    const replies = [
      { id: 'r0', candidates: ['old.md', 'docs/plan.md'] },
      { id: 'r1', candidates: ['gone.md', 'c.md', 'new.md'] },
    ];
    assert.deepEqual(probeRequest(replies, new Set(), cache, new Set(['c.md'])), {
      replyIds: ['r1', 'r0'],
      candidates: ['gone.md', 'new.md', 'old.md'],
      deferred: new Set(['c.md']),
    });
    assert.deepEqual(probeRequest(replies, new Set(['r0', 'r1']), cache, new Set()), {
      replyIds: [],
      candidates: [],
      deferred: new Set(),
    });
  });

  test('a file missing when one reply named it is asked again when a later reply names it', () => {
    const asked = new Set<string>();
    const first = [{ id: 'r0', candidates: ['docs/plan.md'] }];
    const ask = (replies: typeof first, cache: Map<string, ArtifactProbeEntry | null>) => {
      const request = probeRequest(replies, asked, cache, new Set());
      for (const id of request.replyIds) asked.add(id);
      return request.candidates;
    };
    let cache = new Map<string, ArtifactProbeEntry | null>();
    assert.deepEqual(ask(first, cache), ['docs/plan.md']);
    cache = new Map(withProbeResults(cache, ['docs/plan.md'], []));
    // Re-rendering the same reply asks nothing.
    assert.deepEqual(ask(first, cache), []);
    // The agent wrote the file and names it again: one more probe, and this time it is there.
    const second = [...first, { id: 'r1', candidates: ['docs/plan.md'] }];
    assert.deepEqual(ask(second, cache), ['docs/plan.md']);
    const plan = artifact('/w/docs/plan.md');
    cache = new Map(
      withProbeResults(cache, ['docs/plan.md'], [{ candidate: 'docs/plan.md', artifact: plan }]),
    );
    assert.equal(replyArtifacts(['docs/plan.md'], cache)?.artifacts[0], plan);
    // Once verified, a later mention never asks again.
    assert.deepEqual(ask([...second, { id: 'r2', candidates: ['docs/plan.md'] }], cache), []);
  });

  test('an unconfirmed loopback fallback is re-probed on a later mention and corrected to rejection or markdown', () => {
    const asked = new Set<string>();
    const ask = (
      replies: readonly { readonly id: string; readonly candidates: readonly string[] }[],
      cache: Map<string, ArtifactProbeEntry | null>,
    ) => {
      const request = probeRequest(replies, asked, cache, new Set());
      for (const id of request.replyIds) asked.add(id);
      return request.candidates;
    };
    const apiUrl = 'http://localhost:3000/api/users';
    const mdUrl = 'http://localhost:3000/notes.md';
    const apiFallback = artifact(apiUrl, { source: 'url', format: 'html', name: 'users' });
    const mdFallback = artifact(mdUrl, { source: 'url', format: 'html', name: 'notes.md' });
    const mdConfirmed = artifact(mdUrl, { source: 'url', format: 'markdown', name: 'notes.md' });

    const first = [{ id: 'r0', candidates: [apiUrl, mdUrl] }];
    let cache = new Map<string, ArtifactProbeEntry | null>();
    assert.deepEqual(ask(first, cache), [apiUrl, mdUrl]);
    cache = new Map(
      withProbeResults(
        cache,
        [apiUrl, mdUrl],
        [
          { candidate: apiUrl, artifact: apiFallback, unconfirmed: true },
          { candidate: mdUrl, artifact: mdFallback, unconfirmed: true },
        ],
      ),
    );
    assert.equal(replyArtifacts([apiUrl, mdUrl], cache)?.artifacts.length, 2);
    // Same reply does not re-probe.
    assert.deepEqual(ask(first, cache), []);

    // Later reply mentions both once the server is up: both unconfirmed fallbacks are re-probed.
    const second = [...first, { id: 'r1', candidates: [apiUrl, mdUrl] }];
    assert.deepEqual(ask(second, cache), [apiUrl, mdUrl]);
    // Server rejects apiUrl (JSON -> omitted) and confirms mdUrl as markdown.
    cache = new Map(
      withProbeResults(cache, [apiUrl, mdUrl], [{ candidate: mdUrl, artifact: mdConfirmed }]),
    );
    assert.equal(replyArtifacts([apiUrl], cache), null);
    assert.equal(replyArtifacts([mdUrl], cache)?.artifacts[0]?.format, 'markdown');
    // Once confirmed, mdUrl is never probed again on a third reply; rejected apiUrl still can be.
    const third = [...second, { id: 'r2', candidates: [apiUrl, mdUrl] }];
    assert.deepEqual(ask(third, cache), [apiUrl]);
  });

  test('a mention made while its candidate is in flight is asked again once that answer lands', () => {
    const asked = new Set(['r0']);
    const replies = [
      { id: 'r0', candidates: ['docs/plan.md'] },
      { id: 'r1', candidates: ['docs/plan.md'] },
    ];
    const pending = new Set(['docs/plan.md']);
    const during = probeRequest(replies, asked, new Map(), pending);
    assert.deepEqual(during.candidates, []);
    assert.deepEqual([...during.deferred], ['docs/plan.md']);
    for (const id of during.replyIds) asked.add(id);
    // The in-flight answer was "no": the deferred mention asks once more, then never again.
    const landed = new Map<string, ArtifactProbeEntry | null>([['docs/plan.md', null]]);
    const after = probeRequest(replies, asked, landed, new Set(), during.deferred);
    assert.deepEqual(after.candidates, ['docs/plan.md']);
    assert.equal(after.deferred.size, 0);
    assert.deepEqual(
      probeRequest(replies, asked, landed, new Set(), after.deferred).candidates,
      [],
    );
    // Had it been verified, the deferred mention would ask nothing.
    const verified = new Map<string, ArtifactProbeEntry | null>([
      ['docs/plan.md', { artifact: artifact('/w/docs/plan.md') }],
    ]);
    assert.deepEqual(
      probeRequest(replies, asked, verified, new Set(), during.deferred).candidates,
      [],
    );
  });

  test('splits large sets into endpoint-sized batches', () => {
    const many = Array.from({ length: 130 }, (_, index) => `f${index}.md`);
    assert.deepEqual(
      probeBatches(many).map((batch) => batch.length),
      [64, 64, 2],
    );
  });

  test('records misses as null and matches as their artifact', () => {
    const plan = artifact('/w/docs/plan.md');
    const cache = withProbeResults(
      new Map(),
      ['docs/plan.md', 'gone.md'],
      [{ candidate: 'docs/plan.md', artifact: plan }],
    );
    assert.deepEqual(cache.get('docs/plan.md'), { artifact: plan });
    assert.equal(cache.get('gone.md'), null);
    assert.equal(cache.has('other.md'), false);
  });

  test("a reply's chips are distinct by key while every spelling maps for links", () => {
    const plan = artifact('/w/docs/plan.md');
    const cache = new Map<string, ArtifactProbeEntry | null>([
      ['docs/plan.md', { artifact: plan }],
      ['/w/docs/plan.md', { artifact: plan }],
      ['gone.md', null],
    ]);
    const found = replyArtifacts(['docs/plan.md', 'gone.md', '/w/docs/plan.md'], cache);
    assert.deepEqual(found?.artifacts, [plan]);
    assert.equal(found?.byCandidate.get('/w/docs/plan.md'), plan);
    assert.equal(replyArtifacts(['gone.md', 'unknown.md'], cache), null);
  });
});

describe('artifactReadFailure', () => {
  const apiFailure = (apiError: Record<string, unknown>) =>
    new RuntimeApiError({
      endpointId: 'gui.artifacts.read',
      apiError: apiError as unknown as ConstructorParameters<typeof RuntimeApiError>[0]['apiError'],
    });

  test('maps each read error to its recovery state', () => {
    assert.deepEqual(
      artifactReadFailure(apiFailure({ code: 'artifact_not_found', message: 'gone' })),
      { kind: 'not_found' },
    );
    assert.deepEqual(
      artifactReadFailure(
        apiFailure({ code: 'artifact_too_large', message: 'big', data: { maxBytes: 10 } }),
      ),
      { kind: 'too_large', maxBytes: 10 },
    );
    assert.deepEqual(
      artifactReadFailure(
        apiFailure({ code: 'artifact_unreadable', message: 'x', data: { reason: 'timeout' } }),
      ),
      { kind: 'unreadable', reason: 'timeout' },
    );
    assert.equal(artifactReadFailure(new Error('offline')).kind, 'failed');
  });
});

describe('linkFragment', () => {
  test('is what follows the #, and one too long for the runtime is dropped', () => {
    assert.equal(linkFragment({ kind: 'file', path: 'a.html#set%20up' }), 'set%20up');
    assert.equal(
      linkFragment({ kind: 'web', href: 'https://x.test/a#/route?b=1#c' }),
      '/route?b=1#c',
    );
    assert.equal(linkFragment({ kind: 'web', href: 'https://x.test/a' }), null);
    assert.equal(linkFragment({ kind: 'file', path: 'a.html#' }), null);
    assert.equal(linkFragment({ kind: 'file', path: `a.html#${'x'.repeat(2_049)}` }), null);
  });
});
