/** The compact text buttons that hand control over: in the toolbar, on the page, and on a request. */
export const controlButtonClass =
  'h-6 phone:h-11 flex-none rounded-sm border px-2.5 text-[11.5px] font-medium whitespace-nowrap transition duration-micro ease-expo disabled:opacity-45';
export const controlPrimaryClass = 'border-blue/32 bg-blue/15 text-fg enabled:hover:bg-blue/25';

export const OFFER_WIDTH = 192;
/** Room the offer needs below the press it answers. */
const OFFER_DROP = 60;

export interface OfferAnchor {
  readonly x: number;
  readonly y: number;
}

/** Where a blocked press puts the Take control offer, kept inside the page area. */
export function offerAnchor(
  press: { readonly clientX: number; readonly clientY: number },
  area: Pick<DOMRect, 'left' | 'top' | 'width' | 'height'>,
): OfferAnchor {
  const inset = OFFER_WIDTH / 2 + 4;
  return {
    x: Math.max(inset, Math.min(press.clientX - area.left, area.width - inset)),
    y: Math.max(0, Math.min(press.clientY - area.top, area.height - OFFER_DROP)),
  };
}
