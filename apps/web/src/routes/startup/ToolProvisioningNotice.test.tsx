import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { renderToStaticMarkup } from 'react-dom/server';

import type { ToolProvisioningFailureReason } from '@isagi/shared/contracts';

import { toolProvisioningCopy } from '../../copy/index.js';
import { BootSurface } from './StartupSurfaces.js';
import { provisioningStatus, type ToolProvisioningStep } from './tool-provisioning.js';
import { ToolProvisioningNotice } from './ToolProvisioningNotice.js';

const REASONS: readonly ToolProvisioningFailureReason[] = [
  'unsupported_platform',
  'release_unavailable',
  'download_failed',
  'integrity_mismatch',
  'extract_failed',
  'install_unusable',
];

const codeServerCopy = toolProvisioningCopy.byTool.codeServer;

const failedStep = (
  reason: ToolProvisioningFailureReason,
  options: {
    readonly id?: string;
    readonly label?: string;
    readonly diagnostic?: string | null;
    readonly retrying?: boolean;
    readonly retryError?: string | null;
  } = {},
): ToolProvisioningStep => ({
  id: options.id ?? 'codeServer',
  label: options.label ?? codeServerCopy.label,
  state: {
    status: 'failed',
    version: '4.135.0',
    reason,
    diagnostic: options.diagnostic ?? null,
  },
  statusText: null,
  failureTitle: codeServerCopy.failure.title[reason],
  failureBody: codeServerCopy.failure.body[reason],
  retryable: toolProvisioningCopy.retryable[reason],
  retrying: options.retrying ?? false,
  retryError: options.retryError ?? null,
  onRetry: () => {},
});

const transientStep = (
  status: 'checking' | 'downloading' | 'verifying' | 'extracting',
  options: { readonly id?: string; readonly label?: string } = {},
): ToolProvisioningStep => ({
  id: options.id ?? 'codeServer',
  label: options.label ?? codeServerCopy.label,
  state: { status, version: '4.135.0' },
  statusText: codeServerCopy.status[status],
  failureTitle: null,
  failureBody: null,
  retryable: false,
  retrying: false,
  retryError: null,
  onRetry: () => {},
});

const readyStep = (id: string, label: string): ToolProvisioningStep => ({
  id,
  label,
  state: { status: 'ready', version: '1.0.0' },
  statusText: null,
  failureTitle: null,
  failureBody: null,
  retryable: false,
  retrying: false,
  retryError: null,
  onRetry: () => {},
});

describe('ToolProvisioningNotice', () => {
  test('renders every modelled failure with its own copy, diagnostic chip, and retry affordance', () => {
    for (const reason of REASONS) {
      const html = renderToStaticMarkup(
        <ToolProvisioningNotice
          steps={[failedStep(reason, { diagnostic: 'detail from runtime' })]}
        />,
      );
      assert.ok(html.includes(codeServerCopy.failure.title[reason].replaceAll("'", '&#x27;')));
      assert.ok(html.includes('data-slot="diagnostic-chip"'));
      assert.ok(html.includes(reason));
      assert.ok(html.includes('detail from runtime'));
      assert.equal(
        html.includes(toolProvisioningCopy.retry),
        toolProvisioningCopy.retryable[reason],
        reason,
      );
    }
  });

  test('shows retryError beside the control and disables the button while retrying', () => {
    const html = renderToStaticMarkup(
      <ToolProvisioningNotice
        steps={[
          failedStep('download_failed', {
            retrying: true,
            retryError: 'The download is already retrying.',
          }),
        ]}
      />,
    );
    assert.ok(html.includes('The download is already retrying.'));
    assert.ok(html.includes(toolProvisioningCopy.retrying));
    assert.ok(html.includes('disabled=""'));
  });

  const boot = (steps: readonly ToolProvisioningStep[]) =>
    renderToStaticMarkup(<BootSurface view={{ kind: 'tools_provisioning', steps }} />);
  const chromium = { id: 'chromium', label: 'Chromium' };

  test('while nothing has failed it is the plain loader with one status line', () => {
    const markup = boot([transientStep('downloading'), transientStep('downloading', chromium)]);
    assert.ok(markup.includes('data-boot-layout="loading"'));
    assert.ok(markup.includes(toolProvisioningCopy.together.downloading));
    assert.ok(markup.includes(toolProvisioningCopy.aside));
    assert.ok(!markup.includes('<button'));
  });

  test('the status line follows the tool furthest behind', () => {
    const fetching = transientStep('downloading', chromium);
    assert.equal(provisioningStatus([transientStep('extracting'), fetching]), fetching.statusText);
    assert.equal(
      provisioningStatus([readyStep('codeServer', 'Code Server'), fetching]),
      fetching.statusText,
    );
  });

  test('a failure beside a moving tool shows the blocker, names the moving one, and keeps the track live', () => {
    const moving = transientStep('downloading', chromium);
    const markup = boot([failedStep('download_failed', { diagnostic: 'HTTP 500' }), moving]);
    assert.ok(markup.includes('data-boot-layout="centered"'));
    assert.ok(markup.includes('HTTP 500'));
    assert.ok(markup.includes(moving.statusText!));
    assert.ok(markup.includes('animate-ray'));
  });

  test('several failures name each tool, share one retry, and stop the track', () => {
    const markup = boot([
      failedStep('unsupported_platform', { diagnostic: 'no build' }),
      failedStep('extract_failed', { ...chromium, diagnostic: 'corrupt zip' }),
    ]);
    for (const text of ['Code Server', 'Chromium', 'no build', 'corrupt zip'])
      assert.ok(markup.includes(text), text);
    assert.equal(markup.split('<button').length - 1, 1);
    assert.ok(!markup.includes('animate-ray'));
  });
});
