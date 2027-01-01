import { Gauge, SquareChevronRight, X } from 'lucide-react';

import { SideDrawer } from '../../../components/phone/index.js';
import { phoneShellCopy } from '../../../copy/index.js';
import type { IconType } from '../../../lib/icon.js';
import { TouchRail } from '../Rail.js';

/** The rail in a drawer, with the two things the desktop keeps in its status bar at the foot. */
export function PhoneSidebar({
  open,
  onClose,
  onOpenCommands,
  onOpenQuotas,
}: {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onOpenCommands: () => void;
  readonly onOpenQuotas: () => void;
}) {
  return (
    <SideDrawer open={open} onClose={onClose} side="left" ariaLabel={phoneShellCopy.sidebar}>
      <TouchRail
        onLeave={onClose}
        headerAction={
          <button
            type="button"
            aria-label={phoneShellCopy.close}
            onClick={onClose}
            className="grid size-11 place-items-center rounded-sm text-fg-muted active:bg-tint/8"
          >
            <X size={18} />
          </button>
        }
        footer={
          <div className="flex flex-none gap-1 px-2 py-1.5">
            <FooterButton
              label={phoneShellCopy.commands}
              icon={SquareChevronRight}
              onClick={onOpenCommands}
            />
            <FooterButton label={phoneShellCopy.quotas} icon={Gauge} onClick={onOpenQuotas} />
          </div>
        }
      />
    </SideDrawer>
  );
}

function FooterButton({
  label,
  icon: Icon,
  onClick,
}: {
  readonly label: string;
  readonly icon: IconType;
  readonly onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex min-h-11 items-center gap-2 rounded-sm px-2.5 text-[13.5px] text-fg-subtle active:bg-tint/8"
    >
      <Icon size={15} />
      {label}
    </button>
  );
}
