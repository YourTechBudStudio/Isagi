import process from 'node:process';

import type { BrowserViewportState } from '@isagi/shared/contracts';

/** What a page claims to run on. Sites choose the page they serve from it, so it changes with the device. */
export type DeviceKind = 'desktop' | 'phone' | 'tablet';

export type CdpCommand = readonly [method: string, params: Record<string, unknown>];

const DEVICE_KINDS = {
  responsive: 'desktop',
  mobile_standard: 'phone',
  mobile_compact: 'phone',
  tablet_standard: 'tablet',
  tablet_large: 'tablet',
} as const satisfies Record<BrowserViewportState['presetId'], DeviceKind>;

export function deviceKind(viewport: BrowserViewportState): DeviceKind {
  return DEVICE_KINDS[viewport.presetId];
}

export function stripHeadlessFromUserAgent(browserUserAgent: string): string {
  return browserUserAgent.replace(/HeadlessChrome\//g, 'Chrome/');
}

function userAgentFor(kind: DeviceKind, browserUserAgent: string): string {
  const desktopUserAgent = stripHeadlessFromUserAgent(browserUserAgent);
  if (kind === 'desktop') return desktopUserAgent;
  const major = /Chrome\/(\d+)/.exec(desktopUserAgent)?.[1] ?? '159';
  return `Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 ${kind === 'phone' ? 'Mobile ' : ''}Safari/537.36`;
}

/** The kind a request was sent as, or `null` for a user agent that is not ours, such as one set in DevTools. */
export function deviceKindOfUserAgent(
  userAgent: string,
  browserUserAgent: string,
): DeviceKind | null {
  const kinds: readonly DeviceKind[] = ['desktop', 'phone', 'tablet'];
  return kinds.find((kind) => userAgentFor(kind, browserUserAgent) === userAgent) ?? null;
}

/**
 * The user agent, its client hints and `navigator.platform`. They are always sent together, because sites read any of
 * them. Phones and tablets are Android Chrome, since the engine is Chromium. As on real devices, a tablet's user agent
 * has no `Mobile` token.
 */
function identityCommand(kind: DeviceKind, browserUserAgent: string): CdpCommand {
  const userAgent = userAgentFor(kind, browserUserAgent);
  const version = /Chrome\/((\d+)\.\d+\.\d+\.\d+)/.exec(
    stripHeadlessFromUserAgent(browserUserAgent),
  );
  const fullVersion = version?.[1] ?? '159.0.0.0';
  const major = version?.[2] ?? '159';
  const versions = {
    brands: [
      { brand: 'Chromium', version: major },
      { brand: 'Google Chrome', version: major },
      { brand: 'Not.A/Brand', version: '99' },
    ],
    fullVersionList: [
      { brand: 'Chromium', version: fullVersion },
      { brand: 'Google Chrome', version: fullVersion },
      { brand: 'Not.A/Brand', version: '99.0.0.0' },
    ],
    fullVersion,
  };
  if (kind === 'desktop') {
    return [
      'Emulation.setUserAgentOverride',
      {
        // Leaving out `platform` restores the host's own `navigator.platform`.
        userAgent,
        userAgentMetadata: {
          ...versions,
          platform: process.platform === 'darwin' ? 'macOS' : 'Linux',
          platformVersion: '',
          architecture: process.arch === 'arm64' ? 'arm' : 'x86',
          model: '',
          mobile: false,
          formFactors: ['Desktop'],
        },
      },
    ];
  }
  const phone = kind === 'phone';
  return [
    'Emulation.setUserAgentOverride',
    {
      userAgent,
      platform: 'Linux armv81',
      userAgentMetadata: {
        ...versions,
        platform: 'Android',
        platformVersion: '10.0.0',
        architecture: '',
        model: 'K',
        mobile: phone,
        formFactors: [phone ? 'Mobile' : 'Tablet'],
      },
    },
  ];
}

/** Everything that depends on the kind of device but not on its size. */
export function deviceIdentityCommands(
  kind: DeviceKind,
  browserUserAgent: string,
): readonly CdpCommand[] {
  return [
    identityCommand(kind, browserUserAgent),
    // Touch support only: `setEmitTouchEventsForMouse` leaves input commands pending, so clicks stay
    // mouse events.
    ['Emulation.setTouchEmulationEnabled', { enabled: kind !== 'desktop' }],
  ];
}

export function deviceMetricsCommand(viewport: BrowserViewportState): CdpCommand {
  return [
    'Emulation.setDeviceMetricsOverride',
    {
      width: viewport.width,
      height: viewport.height,
      deviceScaleFactor: viewport.deviceScaleFactor,
      mobile: viewport.mobile,
      // Omitted for a pane-sized page, which clears a device's orientation.
      ...(viewport.presetId === 'responsive'
        ? {}
        : {
            screenOrientation:
              viewport.orientation === 'landscape'
                ? { type: 'landscapePrimary', angle: 90 }
                : { type: 'portraitPrimary', angle: 0 },
          }),
    },
  ];
}
