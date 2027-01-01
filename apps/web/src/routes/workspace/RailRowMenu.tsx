import { EllipsisVertical } from 'lucide-react';
import { useMemo, useState, type ReactElement } from 'react';

import { ContextMenu, type ContextMenuItem } from '../../components/ContextMenu.js';
import { ActionSheet } from '../../components/phone/index.js';
import { phoneShellCopy } from '../../copy/index.js';
import { useRailTouch } from './rail-touch.js';

/**
 * One rail row's actions: a right-click menu around the row, or, in a touch rail, a button beside
 * it that opens the same actions in a sheet. `touchItems` adds what the row otherwise offers only
 * on hover.
 */
export function RailRowMenu({
  name,
  items,
  touchItems = items,
  error = null,
  onResultDismissed,
  children,
}: {
  readonly name: string;
  readonly items: readonly ContextMenuItem[];
  readonly touchItems?: readonly ContextMenuItem[];
  readonly error?: string | null;
  readonly onResultDismissed?: () => void;
  readonly children: ReactElement;
}) {
  const touch = useRailTouch();
  const [open, setOpen] = useState(false);
  // An action that finishes in the sheet stays there; any other goes on somewhere the rail covers.
  const sheetItems = useMemo(
    () =>
      touch === null
        ? []
        : touchItems.map((item) =>
            item.keepsMenuOpen
              ? item
              : {
                  ...item,
                  onSelect: () => {
                    item.onSelect();
                    touch.onLeave();
                  },
                },
          ),
    [touch, touchItems],
  );

  if (touch === null) {
    return (
      <ContextMenu
        items={items}
        error={error}
        {...(onResultDismissed ? { onResultDismissed } : {})}
      >
        {children}
      </ContextMenu>
    );
  }
  return (
    <div className="flex items-center">
      <div className="min-w-0 flex-1">{children}</div>
      <button
        type="button"
        aria-label={phoneShellCopy.actionsFor(name)}
        aria-haspopup="menu"
        onClick={() => setOpen(true)}
        className="grid size-11 flex-none place-items-center rounded-sm text-fg-subtle active:bg-tint/8"
      >
        <EllipsisVertical size={16} />
      </button>
      <ActionSheet
        open={open}
        onClose={() => setOpen(false)}
        title={name}
        items={sheetItems}
        error={error}
        onResultDismissed={onResultDismissed}
      />
    </div>
  );
}
