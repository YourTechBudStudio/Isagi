import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { CommandPort } from '@isagi/shared/contracts';

import {
  commandBadgeId,
  commandEndpointsPresentation,
  commandPortsSignature,
  commandStripEndpoints,
  isPathlessCommandPort,
  pathlessCommandPortNumbers,
} from './command-ports.js';

function port(
  value: number,
  paths: readonly (readonly [string, string])[] = [],
  envVar: string | null = null,
): CommandPort {
  return {
    port: value,
    envVar,
    urls: paths.map(([label, path]) => ({
      label,
      path,
      url: `http://localhost:${value}${path}`,
    })),
  };
}

const WEB = port(5173, [['app', '/']]);
const API = port(
  51824,
  [
    ['docs', '/docs'],
    ['health', '/healthz'],
  ],
  'API_PORT',
);
const INSPECTOR = port(9229);

describe('isPathlessCommandPort', () => {
  it('is the one definition of "nothing to open"', () => {
    assert.equal(isPathlessCommandPort(INSPECTOR), true);
    assert.equal(isPathlessCommandPort(WEB), false);
  });
});

describe('commandEndpointsPresentation', () => {
  it('renders no toggle at all for an authoritative empty array', () => {
    // `[]` means this incarnation declared no ports. There is nothing to say, so
    // the header keeps exactly the shape it has for every other command.
    assert.equal(commandEndpointsPresentation([]), null);
  });

  it('keeps degraded metadata visible rather than collapsing it into silence', () => {
    // Amber, because the strip shows nothing in this state and the drawer is
    // the only channel left.
    assert.deepEqual(commandEndpointsPresentation(null), {
      ports: [],
      summary: { kind: 'unknown' },
      tone: 'attention',
    });
  });

  it('counts URLs, and ports only when none has a URL', () => {
    const summaryOf = (ports: readonly CommandPort[]) => {
      const view = commandEndpointsPresentation(ports);
      assert.equal(view?.tone, 'quiet');
      return view?.summary;
    };
    assert.deepEqual(summaryOf([API, INSPECTOR]), { kind: 'urls', count: 2 });
    assert.deepEqual(summaryOf([WEB]), { kind: 'urls', count: 1 });
    assert.deepEqual(summaryOf([INSPECTOR, port(5432)]), { kind: 'ports', count: 2 });
  });
});

describe('commandStripEndpoints', () => {
  it('emits one badge per URL and one raw token per pathless port, in declaration order', () => {
    assert.deepEqual(commandStripEndpoints([API, INSPECTOR]), [
      { kind: 'url', port: 51824, label: 'docs', url: 'http://localhost:51824/docs' },
      { kind: 'url', port: 51824, label: 'health', url: 'http://localhost:51824/healthz' },
      { kind: 'port', port: 9229 },
    ]);
  });

  it('shows nothing for degraded metadata', () => {
    assert.deepEqual(commandStripEndpoints(null), []);
    assert.deepEqual(commandStripEndpoints([]), []);
  });
});

describe('pathlessCommandPortNumbers', () => {
  it('offers the palette only ports that have no other representation', () => {
    // A port with paths already appears as a strip badge and a drawer row.
    assert.deepEqual(pathlessCommandPortNumbers([API, INSPECTOR]), [9229]);
    assert.deepEqual(pathlessCommandPortNumbers([WEB]), []);
    assert.deepEqual(pathlessCommandPortNumbers(null), []);
    assert.deepEqual(pathlessCommandPortNumbers([]), []);
  });
});

describe('commandBadgeId', () => {
  it('keeps tuples distinct when their parts contain the separator', () => {
    // Command names and URL labels are free-form config strings — only
    // surrounding whitespace is rejected — so a delimiter join is not injective.
    // These two are both valid configuration and both join to `a:5001:5002:x`.
    assert.notEqual(
      commandBadgeId('configured', 'a:5001', 5002, 'x'),
      commandBadgeId('configured', 'a', 5001, '5002:x'),
    );
  });

  it('keeps a number distinct from its digit string', () => {
    assert.notEqual(commandBadgeId(5173, 'app'), commandBadgeId('5173', 'app'));
  });

  it('is stable for the same tuple, so a badge keeps its identity across renders', () => {
    assert.equal(
      commandBadgeId('configured', 'api', 51_824, 'docs'),
      commandBadgeId('configured', 'api', 51_824, 'docs'),
    );
  });
});

describe('commandPortsSignature', () => {
  it('separates unknown from empty and notices a changed resolution', () => {
    assert.equal(commandPortsSignature(null), 'unknown');
    assert.notEqual(commandPortsSignature([]), commandPortsSignature(null));
    assert.notEqual(
      commandPortsSignature([WEB]),
      commandPortsSignature([port(5174, [['app', '/']])]),
    );
    assert.equal(commandPortsSignature([API]), commandPortsSignature([API]));
  });

  it('notices a path change that keeps the same port', () => {
    assert.notEqual(
      commandPortsSignature([WEB]),
      commandPortsSignature([port(5173, [['app', '/ui']])]),
    );
  });
});
