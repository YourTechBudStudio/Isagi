import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { renderToStaticMarkup } from 'react-dom/server';

import { ActionBarView } from './ActionBar.js';

const noop = () => undefined;

function render(props: Partial<Parameters<typeof ActionBarView>[0]> = {}) {
  return renderToStaticMarkup(
    <ActionBarView
      projectName="isagi"
      branch="main"
      surfaceTitle="agent-workspace"
      editorAvailable
      onOpenEditor={noop}
      onOpenCommands={noop}
      onEnterZen={noop}
      {...props}
    />,
  );
}

describe('ActionBarView', () => {
  it('renders project, branch, and surface breadcrumb with real actions', () => {
    const markup = render();

    assert.match(markup, />isagi<\/span>/);
    assert.match(markup, />main<\/span>/);
    assert.match(markup, />agent-workspace<\/span>/);
    const labels = [...markup.matchAll(/aria-label="([^"]+)"/g)].map((match) => match[1]);
    assert.deepEqual(labels, ['Open editor', 'Open commands', 'Focus mode']);
  });

  it('omits the branch segment for non-Git folder projects', () => {
    const markup = render({ branch: null });

    assert.match(markup, />isagi<\/span>/);
    assert.match(markup, />agent-workspace<\/span>/);
    // Only one `/` separator between project and surface.
    assert.equal(markup.match(/>\/<\/span>/g)?.length, 1);
  });

  it('hides Open editor when the editor is unavailable', () => {
    const markup = render({ editorAvailable: false });
    const labels = [...markup.matchAll(/aria-label="([^"]+)"/g)].map((match) => match[1]);

    assert.deepEqual(labels, ['Open commands', 'Focus mode']);
  });

  it('marks the bar as a drag region and only the action group as no-drag', () => {
    const markup = render();

    assert.match(markup, /<header[^>]*\[-webkit-app-region:drag\]/);
    assert.equal(markup.match(/\[-webkit-app-region:no-drag\]/g)?.length, 1);
  });
});
