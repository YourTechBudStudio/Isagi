import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { renderToStaticMarkup } from 'react-dom/server';

import type { ToolProvisioningFailureReason } from '@isagi/shared/contracts';

import { toolProvisioningCopy } from '../../copy/index.js';
import { BootSurface } from './StartupSurfaces.js';
import { ToolProvisioningNotice, type ToolProvisioningStep } from './ToolProvisioningNotice.js';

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
          step={failedStep(reason, { diagnostic: 'detail from runtime' })}
          showHeading={false}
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
        step={failedStep('download_failed', {
          retrying: true,
          retryError: 'The download is already retrying.',
        })}
        showHeading={false}
      />,
    );
    assert.ok(html.includes('The download is already retrying.'));
    assert.ok(html.includes(toolProvisioningCopy.retrying));
    assert.ok(html.includes('disabled=""'));
  });

  test('single-tool BootSurface keeps loading layout for transient states and omits step heading on failure', () => {
    for (const status of ['checking', 'downloading', 'verifying', 'extracting'] as const) {
      const markup = renderToStaticMarkup(
        <BootSurface view={{ kind: 'tools_provisioning', steps: [transientStep(status)] }} />,
      );
      assert.ok(markup.includes('data-boot-layout="loading"'), status);
      assert.ok(markup.includes(codeServerCopy.status[status]), status);
    }

    const failedMarkup = renderToStaticMarkup(
      <BootSurface view={{ kind: 'tools_provisioning', steps: [failedStep('download_failed')] }} />,
    );
    assert.ok(failedMarkup.includes('data-boot-layout="centered"'));
    assert.ok(!failedMarkup.includes(codeServerCopy.label), 'single tool omits step heading');
  });

  test('multi-tool BootSurface shows one step per tool with headings and keeps track live while another moves', () => {
    const steps: readonly ToolProvisioningStep[] = [
      failedStep('download_failed', { id: 'toolA', label: 'Code Server', diagnostic: 'HTTP 500' }),
      transientStep('downloading', { id: 'toolB', label: 'Chromium' }),
    ];
    const markup = renderToStaticMarkup(
      <BootSurface view={{ kind: 'tools_provisioning', steps }} />,
    );
    assert.ok(markup.includes('data-boot-layout="centered"'));
    assert.ok(markup.includes('Code Server'));
    assert.ok(markup.includes('Chromium'));
    assert.ok(markup.includes('HTTP 500'));
    assert.ok(markup.includes(toolProvisioningCopy.retry));
    // Track stays running/live while the second tool is still downloading.
    assert.ok(markup.includes('animate-ray'));
  });

  test('multi-tool BootSurface renders ready alongside a failed step and freezes track in error tone', () => {
    const steps: readonly ToolProvisioningStep[] = [
      readyStep('toolA', 'Code Server'),
      failedStep('extract_failed', { id: 'toolB', label: 'Chromium', diagnostic: 'corrupt zip' }),
    ];
    const markup = renderToStaticMarkup(
      <BootSurface view={{ kind: 'tools_provisioning', steps }} />,
    );
    assert.ok(markup.includes('Code Server'));
    assert.ok(markup.includes(toolProvisioningCopy.ready));
    assert.ok(markup.includes('Chromium'));
    assert.ok(markup.includes('corrupt zip'));
    assert.ok(!markup.includes('animate-ray'));
  });
});
