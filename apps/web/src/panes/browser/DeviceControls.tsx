import { Check, ChevronDown, RotateCcwSquare, X } from 'lucide-react';
import { useEffect, useState } from 'react';

import { PointContextMenu, type ContextMenuPoint } from '../../components/ContextMenu.js';
import { Tooltip } from '../../components/Tooltip.js';
import { browserCopy } from '../../copy/index.js';
import { DEVICE_PRESETS, isCustomSize } from '../../lib/browser/device.js';
import type { BrowserDevice } from './useBrowserDevice.js';

const buttonClass =
  'grid h-6 flex-none place-items-center rounded-sm px-1.5 text-fg-muted transition duration-micro ease-expo hover:bg-tint/8 hover:text-fg';
const copy = browserCopy.device;

/** Preset, size, rotate, zoom and close, in the row under the toolbar. */
export function DeviceControls({
  device,
  scale,
  fit,
  onToggleFit,
}: {
  readonly device: BrowserDevice & { readonly view: NonNullable<BrowserDevice['view']> };
  /** The scale the device is drawn at. */
  readonly scale: number;
  readonly fit: boolean;
  readonly onToggleFit: () => void;
}) {
  const [menu, setMenu] = useState<ContextMenuPoint | null>(null);
  const { view } = device;
  const custom = isCustomSize(view);
  const zoomLabel = fit ? copy.showFullSize : copy.shrinkToFit;
  return (
    <div
      data-browser-device-controls
      className="flex items-center gap-1 font-mono text-[11px] text-fg-muted"
    >
      <button
        type="button"
        aria-label={copy.preset}
        aria-haspopup="menu"
        className={`${buttonClass} grid-flow-col gap-1`}
        onClick={(event) => {
          const rect = event.currentTarget.getBoundingClientRect();
          setMenu({ x: rect.left, y: rect.bottom + 6 });
        }}
      >
        <span className="whitespace-nowrap">
          {custom ? copy.custom : copy.presets[view.presetId]}
        </span>
        <ChevronDown size={11} />
      </button>
      <span className="flex items-center gap-1">
        <SizeField
          label={copy.width}
          value={view.width}
          onCommit={(width) => device.resize({ width, height: view.height })}
        />
        <span className="text-fg-subtle">×</span>
        <SizeField
          label={copy.height}
          value={view.height}
          onCommit={(height) => device.resize({ width: view.width, height })}
        />
      </span>
      <Tooltip label={copy.rotate}>
        <button
          type="button"
          aria-label={copy.rotate}
          className={buttonClass}
          onClick={device.rotate}
        >
          <RotateCcwSquare size={13} />
        </button>
      </Tooltip>
      <Tooltip label={zoomLabel}>
        <button
          type="button"
          aria-label={zoomLabel}
          className={`${buttonClass} min-w-11 tabular-nums`}
          onClick={onToggleFit}
        >
          {Math.round(scale * 100)}%
        </button>
      </Tooltip>
      <Tooltip label={copy.off}>
        <button type="button" aria-label={copy.off} className={buttonClass} onClick={device.off}>
          <X size={13} />
        </button>
      </Tooltip>
      <PointContextMenu
        point={menu}
        onClose={() => setMenu(null)}
        items={DEVICE_PRESETS.map((preset) => ({
          label: `${copy.presets[preset.id]} · ${preset.width} × ${preset.height}`,
          ...(preset.id === view.presetId && !custom ? { icon: Check } : {}),
          onSelect: () => device.choose(preset.id),
        }))}
      />
    </div>
  );
}

function SizeField({
  label,
  value,
  onCommit,
}: {
  readonly label: string;
  readonly value: number;
  readonly onCommit: (value: number) => Promise<void>;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  // The page took a size, from here or from another viewer: show that one.
  useEffect(() => setDraft(null), [value]);
  const commit = () => {
    if (draft === null) return;
    const next = Number(draft);
    if (draft.trim() === '' || next === value) {
      setDraft(null);
      return;
    }
    // Shows the kept size again when the entry was refused, or clamped back to it.
    void onCommit(next).finally(() => setDraft((latest) => (latest === draft ? null : latest)));
  };
  return (
    <input
      aria-label={label}
      inputMode="numeric"
      value={draft ?? String(value)}
      onFocus={(event) => event.currentTarget.select()}
      onChange={(event) => setDraft(event.target.value.replace(/\D/gu, ''))}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === 'Enter') event.currentTarget.blur();
        else if (event.key === 'Escape') setDraft(null);
      }}
      className="h-5.5 w-11 rounded-md border border-line/20 bg-scrim/35 text-center text-[11px] text-fg tabular-nums outline-none hover:border-line/40 focus:border-blue/40"
    />
  );
}
