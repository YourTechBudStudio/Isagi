import { useAtomValue } from '@effect/atom-react';
import { Pencil, Play, Trash2 } from 'lucide-react';
import { useState } from 'react';

import type { ContextMenuItem } from '../../../src/components/ContextMenu.js';
import { ActionSheet, BottomSheet, SideDrawer } from '../../../src/components/phone/index.js';
import { usePhoneViewport } from '../../../src/lib/shell/index.js';
import { useRegistry } from '../../../src/lib/state/registry.js';
import { paneFocusAllowed } from '../../../src/lib/workspace/activation.js';
import { phoneOverlayCountAtom } from '../../../src/lib/workspace/store.js';

export function PhoneContainersApp() {
  const registry = useRegistry();
  // Subscribe to overlay count so paneFocusAllowed re-renders as layers open/close.
  useAtomValue(phoneOverlayCountAtom);
  const focusAllowed = paneFocusAllowed(registry);
  const viewport = usePhoneViewport();

  const [sheetOpen, setSheetOpen] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState<'left' | 'right' | null>(null);
  const [actionOpen, setActionOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [lastAction, setLastAction] = useState<string>('none');

  const actionItems: readonly ContextMenuItem[] = [
    {
      label: 'Run action',
      icon: Play,
      onSelect: () => setLastAction('run'),
    },
    {
      label: 'Disabled action',
      icon: Pencil,
      disabled: true,
      onSelect: () => setLastAction('disabled'),
    },
    {
      label: 'Delete item',
      icon: Trash2,
      danger: true,
      keepsMenuOpen: true,
      pending,
      onSelect: () => {
        setLastAction('delete-started');
        setActionError(null);
        setPending(true);
      },
    },
  ];

  return (
    <div
      data-phone-containers-fixture
      data-pane-focus-allowed={String(focusAllowed)}
      data-viewport-height={String(viewport.height ?? '')}
      data-keyboard-open={String(viewport.keyboardOpen)}
      data-last-action={lastAction}
      className="flex min-h-dvh flex-col gap-3 bg-canvas p-4 text-fg"
    >
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          data-open-sheet
          onClick={() => setSheetOpen(true)}
          className="rounded-md border border-line/30 bg-elevated px-3 py-2 text-sm"
        >
          Open Sheet
        </button>
        <button
          type="button"
          data-open-left-drawer
          onClick={() => setDrawerOpen('left')}
          className="rounded-md border border-line/30 bg-elevated px-3 py-2 text-sm"
        >
          Open Left Drawer
        </button>
        <button
          type="button"
          data-open-right-drawer
          onClick={() => setDrawerOpen('right')}
          className="rounded-md border border-line/30 bg-elevated px-3 py-2 text-sm"
        >
          Open Right Drawer
        </button>
        <button
          type="button"
          data-open-action-sheet
          onClick={() => setActionOpen(true)}
          className="rounded-md border border-line/30 bg-elevated px-3 py-2 text-sm"
        >
          Open Action Sheet
        </button>
      </div>

      <div className="flex gap-2">
        <input
          type="text"
          data-viewport-input-1
          placeholder="First field"
          className="w-36 rounded-md border border-line/30 bg-subtle px-2 py-1 text-xs text-fg"
        />
        <input
          type="text"
          data-viewport-input-2
          placeholder="Second field"
          className="w-36 rounded-md border border-line/30 bg-subtle px-2 py-1 text-xs text-fg"
        />
      </div>

      <div className="flex gap-2">
        <button
          type="button"
          data-settle-success
          onClick={() => {
            setPending(false);
            setActionError(null);
          }}
          className="rounded-md border border-line/30 bg-subtle px-2.5 py-1 text-xs"
        >
          Settle Success
        </button>
        <button
          type="button"
          data-settle-error
          onClick={() => {
            setPending(false);
            setActionError('Delete failed in fixture');
          }}
          className="rounded-md border border-line/30 bg-subtle px-2.5 py-1 text-xs"
        >
          Settle Error
        </button>
      </div>

      <BottomSheet open={sheetOpen} onClose={() => setSheetOpen(false)} title="Scrollable sheet">
        <div data-sheet-scroll-content className="flex flex-col gap-2 p-4">
          <button
            type="button"
            data-sheet-first-btn
            onClick={() => setActionOpen(true)}
            className="rounded-md border border-line/30 bg-subtle px-3 py-2 text-left text-sm"
          >
            Open Nested Action Sheet
          </button>
          {Array.from({ length: 30 }, (_, index) => (
            <div key={index} className="rounded-sm bg-subtle/60 px-3 py-3 text-sm text-fg-muted">
              Row {index + 1}
            </div>
          ))}
          <button
            type="button"
            data-sheet-last-btn
            onClick={() => setSheetOpen(false)}
            className="rounded-md border border-line/30 bg-subtle px-3 py-2 text-left text-sm"
          >
            Close Sheet
          </button>
        </div>
      </BottomSheet>

      <SideDrawer
        open={drawerOpen !== null}
        onClose={() => setDrawerOpen(null)}
        side={drawerOpen ?? 'left'}
        ariaLabel="Navigation drawer"
      >
        <div className="flex flex-col gap-2 p-4">
          <button
            type="button"
            data-drawer-open-actions
            onClick={() => setActionOpen(true)}
            className="rounded-md border border-line/30 bg-subtle px-3 py-2 text-left text-sm"
          >
            Open Nested Action Sheet
          </button>
          {Array.from({ length: 30 }, (_, index) => (
            <div key={index} className="rounded-sm bg-subtle/60 px-3 py-3 text-sm text-fg-muted">
              Drawer item {index + 1}
            </div>
          ))}
        </div>
      </SideDrawer>

      <ActionSheet
        open={actionOpen}
        onClose={() => setActionOpen(false)}
        title="Item actions"
        items={actionItems}
        error={actionError}
        onResultDismissed={() => setActionError(null)}
      />
    </div>
  );
}
