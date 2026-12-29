import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { renderToStaticMarkup } from 'react-dom/server';

import { PaneActionCluster } from '../../components/PaneActionCluster.js';
import { PaneFrame } from './PaneFrame.js';

const noop = () => undefined;

function render(overrides: Partial<Parameters<typeof PaneFrame>[0]> = {}) {
  return renderToStaticMarkup(
    <PaneFrame
      sectionRef={null}
      title="claude — main"
      tool="claude"
      attention="idle"
      statusLabel=""
      focused
      locked={false}
      onFocus={noop}
      withPaneMenu={(children) => children}
      cluster={<PaneActionCluster onSplitRight={noop} onSplitDown={noop} onDelete={noop} />}
      {...overrides}
    >
      <div data-body>body</div>
    </PaneFrame>,
  );
}

describe('PaneFrame', () => {
  it('docks the action cluster inside the header before the pane body', () => {
    const markup = render();
    const clusterIndex = markup.indexOf('data-pane-action-cluster');
    const bodyIndex = markup.indexOf('data-body');

    assert.notEqual(clusterIndex, -1);
    assert.notEqual(bodyIndex, -1);
    assert.ok(clusterIndex < bodyIndex, 'cluster should render inside the header, before body');
  });

  it('omits empty status labels and renders non-routine status labels beside the cluster', () => {
    const quiet = render({ statusLabel: '' });
    const faulted = render({ statusLabel: 'Reconnecting' });

    assert.doesNotMatch(quiet, /text-\[10\.5px\] text-fg-subtle/);
    assert.match(faulted, /Reconnecting/);
  });
});
