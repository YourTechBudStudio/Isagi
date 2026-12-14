// Throwaway pasted-image model for /__mock/chat (Issue #108). Images upload as raw bytes to
// `POST .../gui/attachments` (png, jpeg, webp, gif; 10 MiB cap → 413 attachment_too_large), and the
// prompt carries their ids. Nothing leaves the browser here.
export const ATTACHMENT_LIMIT_BYTES = 10 * 1024 * 1024;
const ACCEPTED = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
// crypto.randomUUID needs a secure context, and the mock is also served over plain http on Tailscale.
let nextId = 0;
const newId = () => `att-${(nextId += 1)}`;

export interface Attachment {
  readonly id: string;
  readonly name: string;
  readonly bytes: number;
  readonly url: string;
  readonly status: 'uploading' | 'ready' | 'too-large' | 'invalid';
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export function attachmentFromFile(file: File): Attachment {
  const status = !ACCEPTED.includes(file.type)
    ? 'invalid'
    : file.size > ATTACHMENT_LIMIT_BYTES
      ? 'too-large'
      : 'uploading';
  return {
    id: newId(),
    name: file.name || 'pasted-image.png',
    bytes: file.size,
    url: URL.createObjectURL(file),
    status,
  };
}

/** A fake screenshot, so the mock can paste without a clipboard. */
export function fakeScreenshot(large: boolean): Attachment {
  const canvas = document.createElement('canvas');
  canvas.width = 320;
  canvas.height = 200;
  const context = canvas.getContext('2d');
  if (context) {
    const styles = getComputedStyle(document.documentElement);
    const token = (name: string) => styles.getPropertyValue(name).trim() || '#888';
    context.fillStyle = token('--color-canvas');
    context.fillRect(0, 0, 320, 200);
    context.fillStyle = token('--color-elevated');
    context.fillRect(0, 0, 320, 22);
    ['--color-error', '--color-amber', '--color-green'].forEach((name, index) => {
      context.fillStyle = token(name);
      context.beginPath();
      context.arc(12 + index * 12, 11, 3.5, 0, Math.PI * 2);
      context.fill();
    });
    const rows: readonly [string, number, number][] = [
      ['--color-blue', 18, 140],
      ['--color-fg-subtle', 18, 220],
      ['--color-fg-subtle', 34, 180],
      ['--color-cyan', 34, 120],
      ['--color-fg-subtle', 18, 200],
      ['--color-error', 18, 160],
    ];
    rows.forEach(([name, x, width], index) => {
      context.fillStyle = token(name);
      context.globalAlpha = 0.75;
      context.fillRect(x, 38 + index * 22, width, 7);
    });
    context.globalAlpha = 1;
  }
  return {
    id: newId(),
    name: large ? 'screen-recording-frame.png' : 'Screenshot 2026-12-13 at 18.02.41.png',
    bytes: large ? 12_900_000 : 418_000,
    url: canvas.toDataURL('image/png'),
    status: large ? 'too-large' : 'uploading',
  };
}
