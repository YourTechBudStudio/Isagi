import { Check } from 'lucide-react';
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactElement,
} from 'react';

import { browserCopy } from '../../copy/index.js';
import type { BrowserStreamSelectMenuMessage } from '../../lib/browser/stream-client.js';

const EDGE_MARGIN = 6;
const MAX_MENU_HEIGHT = 240;
const MIN_MENU_WIDTH = 140;
const ROW_HEIGHT = 30;
const TOUCH_ROW_HEIGHT = 44;

export interface SelectMenuAnchorRect {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
  readonly hostWidth: number;
  readonly hostHeight: number;
}

export function SelectMenuOverlay({
  menu,
  anchor,
  autoFocus = true,
  touch = false,
  onSelect,
  onDismiss,
}: {
  readonly menu: BrowserStreamSelectMenuMessage;
  readonly anchor: SelectMenuAnchorRect;
  readonly autoFocus?: boolean;
  /** Rows are sized for a finger. */
  readonly touch?: boolean;
  readonly onSelect: (index: number) => void;
  readonly onDismiss: () => void;
}): ReactElement {
  const rowHeight = touch ? TOUCH_ROW_HEIGHT : ROW_HEIGHT;
  const listRef = useRef<HTMLDivElement | null>(null);
  const firstEnabled = () => {
    if (
      menu.selectedIndex >= 0 &&
      menu.selectedIndex < menu.options.length &&
      !menu.options[menu.selectedIndex]?.disabled
    ) {
      return menu.selectedIndex;
    }
    return menu.options.findIndex((o) => !o.disabled);
  };
  const [highlighted, setHighlighted] = useState<number>(firstEnabled);

  useEffect(() => {
    setHighlighted(firstEnabled());
  }, [menu.selectId]);

  useLayoutEffect(() => {
    if (!autoFocus) return;
    listRef.current?.focus({ preventScroll: true });
  }, [autoFocus, menu.selectId]);

  useEffect(() => {
    const active = listRef.current?.querySelector<HTMLElement>('[data-highlighted="true"]');
    active?.scrollIntoView?.({ block: 'nearest' });
  }, [highlighted]);

  const moveHighlight = (delta: 1 | -1) => {
    const count = menu.options.length;
    if (count === 0) return;
    let cursor = highlighted;
    for (let step = 0; step < count; step++) {
      cursor = (cursor + delta + count) % count;
      if (!menu.options[cursor]?.disabled) {
        setHighlighted(cursor);
        return;
      }
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onDismiss();
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      event.stopPropagation();
      moveHighlight(1);
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      event.stopPropagation();
      moveHighlight(-1);
      return;
    }
    if (event.key === 'Home') {
      event.preventDefault();
      event.stopPropagation();
      const idx = menu.options.findIndex((o) => !o.disabled);
      if (idx >= 0) setHighlighted(idx);
      return;
    }
    if (event.key === 'End') {
      event.preventDefault();
      event.stopPropagation();
      for (let i = menu.options.length - 1; i >= 0; i--) {
        if (!menu.options[i]?.disabled) {
          setHighlighted(i);
          break;
        }
      }
      return;
    }
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      event.stopPropagation();
      if (highlighted >= 0 && !menu.options[highlighted]?.disabled) {
        onSelect(highlighted);
      }
    }
  };

  // Position anchored to the drawn canvas rect, clamped inside the overlay layer so it can
  // extend past a shrunk device edge without clipping off the pane.
  const availableWidth = Math.max(120, anchor.hostWidth - EDGE_MARGIN * 2);
  const menuMinWidth = Math.min(availableWidth, Math.max(MIN_MENU_WIDTH, Math.round(anchor.width)));
  const left = Math.max(
    EDGE_MARGIN,
    Math.min(anchor.hostWidth - menuMinWidth - EDGE_MARGIN, Math.round(anchor.left)),
  );
  const menuMaxWidth = Math.max(
    menuMinWidth,
    Math.min(Math.max(280, menuMinWidth), anchor.hostWidth - left - EDGE_MARGIN),
  );

  const spaceBelow = anchor.hostHeight - (anchor.top + anchor.height) - EDGE_MARGIN;
  const spaceAbove = anchor.top - EDGE_MARGIN;
  const openAbove = spaceBelow < 120 && spaceAbove > spaceBelow;
  const maxHeight = Math.max(
    72,
    Math.min(MAX_MENU_HEIGHT, Math.floor(openAbove ? spaceAbove : spaceBelow)),
  );
  const top = openAbove
    ? Math.max(
        EDGE_MARGIN,
        Math.round(anchor.top - Math.min(maxHeight, menu.options.length * rowHeight + 8)),
      )
    : Math.max(
        EDGE_MARGIN,
        Math.min(anchor.hostHeight - 72 - EDGE_MARGIN, Math.round(anchor.top + anchor.height + 2)),
      );

  return (
    <div
      data-browser-select-backdrop
      className="pointer-events-auto absolute inset-0 z-20"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) {
          event.preventDefault();
          event.stopPropagation();
          onDismiss();
        }
      }}
    >
      <div
        ref={listRef}
        role="listbox"
        tabIndex={0}
        aria-label={browserCopy.selectMenu.ariaLabel}
        aria-activedescendant={highlighted >= 0 ? `${menu.selectId}-opt-${highlighted}` : undefined}
        data-browser-select-menu={menu.selectId}
        onKeyDown={handleKeyDown}
        style={{ left, top, minWidth: menuMinWidth, maxWidth: menuMaxWidth, maxHeight }}
        className="absolute w-max overflow-y-auto rounded-md border border-line/40 bg-elevated py-1 shadow-lift outline-none transition-opacity duration-fast ease-expo"
      >
        {menu.options.map((option, index) => {
          const isSelected = index === menu.selectedIndex;
          const isHighlighted = index === highlighted;
          return (
            <button
              key={`${index}:${option.label}`}
              id={`${menu.selectId}-opt-${index}`}
              type="button"
              role="option"
              aria-selected={isSelected}
              disabled={option.disabled}
              data-highlighted={isHighlighted ? 'true' : undefined}
              onPointerEnter={() => {
                if (!option.disabled) setHighlighted(index);
              }}
              onPointerDown={(event) => {
                event.stopPropagation();
                // A finger may be about to scroll the list, so it chooses when it lifts.
                if (event.pointerType === 'touch') return;
                event.preventDefault();
                if (!option.disabled) onSelect(index);
              }}
              onClick={() => {
                if (!option.disabled) onSelect(index);
              }}
              className={`flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-[13px] leading-snug transition-colors duration-fast ease-expo ${touch ? 'min-h-11' : ''} ${
                option.disabled
                  ? 'cursor-not-allowed text-fg-muted/50'
                  : isHighlighted
                    ? 'bg-blue/15 text-fg'
                    : 'text-fg hover:bg-surface/80'
              }`}
            >
              <span className="flex w-3.5 shrink-0 items-center justify-center text-blue">
                {isSelected ? <Check size={12} aria-hidden /> : null}
              </span>
              <span className="truncate">{option.label}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
