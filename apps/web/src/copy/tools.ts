import type { ToolId, ToolProvisioningFailureReason } from '@isagi/shared/contracts';

export interface ToolCopyEntry {
  readonly label: string;
  readonly status: {
    readonly checking: string;
    readonly downloading: string;
    readonly verifying: string;
    readonly extracting: string;
  };
  readonly failure: {
    readonly title: Record<ToolProvisioningFailureReason, string>;
    readonly body: Record<ToolProvisioningFailureReason, string>;
  };
}

/**
 * Boot-surface copy for runtime-provisioned tools. `title`/`body` are sentence
 * case because they render as a blocker's heading and paragraph.
 */
export const toolProvisioningCopy = {
  byTool: {
    codeServer: {
      label: 'Code Server',
      status: {
        checking: 'Checking for the editor…',
        downloading: 'Fetching the editor…',
        verifying: 'Verifying the editor download…',
        extracting: 'Unpacking the editor…',
      },
      failure: {
        title: {
          unsupported_platform: 'No editor build for this machine.',
          release_unavailable: "Couldn't reach the editor download.",
          download_failed: "The editor download didn't finish.",
          integrity_mismatch: "The editor download didn't match its checksum.",
          extract_failed: "Couldn't unpack the editor.",
          install_unusable: "The editor installed, but won't run.",
        },
        body: {
          unsupported_platform:
            "Isagi ships Code Server for macOS on Apple silicon and Intel, and for Linux x64. This machine isn't one of those, so there is nothing to retry.",
          release_unavailable:
            "The pinned Code Server release didn't come back. Usually the network; occasionally the other end.",
          download_failed:
            'The transfer broke partway through. Nothing was installed, so a retry starts clean.',
          integrity_mismatch:
            "What arrived isn't the release Isagi pinned, so it was thrown away rather than installed. A retry downloads it again.",
          extract_failed:
            "The archive arrived intact but wouldn't extract. Disk space and permissions on Isagi's tools directory are the usual causes.",
          install_unusable:
            "Unpacking finished and the Code Server binary still isn't where it should be, or won't execute.",
        },
      },
    },
    chromium: {
      label: 'Chromium',
      status: {
        checking: 'Checking for the browser…',
        downloading: 'Fetching the browser…',
        verifying: 'Verifying the browser download…',
        extracting: 'Unpacking the browser…',
      },
      failure: {
        title: {
          unsupported_platform: 'No browser build for this machine.',
          release_unavailable: "Couldn't reach the browser download.",
          download_failed: "The browser download didn't finish.",
          integrity_mismatch: "The browser download didn't match its checksum.",
          extract_failed: "Couldn't unpack the browser.",
          install_unusable: "The browser installed, but won't run.",
        },
        body: {
          unsupported_platform:
            "Isagi ships Chromium for macOS on Apple silicon and Intel, and for Linux x64. This machine isn't one of those, so there is nothing to retry.",
          release_unavailable:
            "The pinned Chromium release didn't come back. Usually the network; occasionally the other end.",
          download_failed:
            'The transfer broke partway through. Nothing was installed, so a retry starts clean.',
          integrity_mismatch:
            "What arrived isn't the release Isagi pinned, so it was thrown away rather than installed. A retry downloads it again.",
          extract_failed:
            "The archive arrived intact but wouldn't extract. Disk space and permissions on Isagi's tools directory are the usual causes.",
          install_unusable:
            "Unpacking finished and the Chromium binary still isn't where it should be, or won't execute.",
        },
      },
    },
  } satisfies Record<ToolId, ToolCopyEntry>,
  /** The status line while every tool is in the same phase; otherwise the one furthest behind speaks. */
  together: {
    checking: 'Checking for the editor and browser…',
    downloading: 'Fetching the editor and browser…',
    verifying: 'Verifying the downloads…',
    extracting: 'Unpacking the editor and browser…',
  } satisfies ToolCopyEntry['status'],
  aside: '// a few hundred MB, once per version',
  severalFailed: "The editor and browser aren't ready.",
  /**
   * Only a failure the user can actually change the outcome of gets a retry. An
   * unsupported platform would fail identically forever, so it is stated and
   * left alone.
   */
  retryable: {
    unsupported_platform: false,
    release_unavailable: true,
    download_failed: true,
    integrity_mismatch: true,
    extract_failed: true,
    install_unusable: true,
  } satisfies Record<ToolProvisioningFailureReason, boolean>,
  retry: 'Try again',
  retrying: 'Trying again…',
  /**
   * The retry *request* failed — a dropped connection, or a runtime that refused
   * it. Distinct from the provisioning failure still on screen, which describes
   * the download rather than this attempt to restart it.
   */
  retryFailed: "The retry didn't go through.",
} as const;
