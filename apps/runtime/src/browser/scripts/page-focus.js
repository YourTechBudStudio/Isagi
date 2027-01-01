// Reports which editable element of the page has keyboard focus: its box in page coordinates and
// whether it is a password. Never its contents, name or label. Runs in an isolated world of every
// frame, but only the top frame reports; the others tell it to look again.
(() => {
  const BINDING = __ISAGI_PAGE_FOCUS_BINDING__;
  const CHECK = '__isagiCheckPageFocus';
  const RECHECK_MS = 250;
  const EDITABLE_INPUT_TYPES = new Set([
    'date',
    'datetime-local',
    'email',
    'month',
    'number',
    'password',
    'search',
    'tel',
    'text',
    'time',
    'url',
    'week',
  ]);

  const isTop = window === window.top;

  const isEditable = (element) => {
    if (element.tagName === 'INPUT' || element.tagName === 'TEXTAREA') {
      if (element.readOnly || element.matches(':disabled')) return false;
      return element.tagName === 'TEXTAREA' || EDITABLE_INPUT_TYPES.has(element.type);
    }
    return (
      element.isContentEditable === true ||
      element.ownerDocument.designMode === 'on' ||
      Boolean(element.editContext)
    );
  };

  /** The element's box as the top page sees it, through the frames around it. */
  const boxOf = (element, frames) => {
    let { left, top, width, height } = element.getBoundingClientRect();
    for (const frame of frames) {
      const rect = frame.getBoundingClientRect();
      const sx = frame.offsetWidth > 0 ? rect.width / frame.offsetWidth : 1;
      const sy = frame.offsetHeight > 0 ? rect.height / frame.offsetHeight : 1;
      const style = frame.ownerDocument.defaultView.getComputedStyle(frame);
      left = rect.left + (frame.clientLeft + parseFloat(style.paddingLeft) + left) * sx;
      top = rect.top + (frame.clientTop + parseFloat(style.paddingTop) + top) * sy;
      width *= sx;
      height *= sy;
    }
    return { x: left, y: top, width, height };
  };

  const read = () => {
    const frames = [];
    let element = document.activeElement;
    while (element) {
      const inner = element.shadowRoot?.activeElement;
      if (inner) {
        element = inner;
        continue;
      }
      if (element.tagName !== 'IFRAME' && element.tagName !== 'FRAME') break;
      let child = null;
      try {
        child = element.contentDocument;
      } catch {
        // another site's frame
      }
      // Another site's frame runs in its own process: it has focus, but not what inside it.
      if (!child) return { kind: 'frame', ...boxOf(element, frames) };
      frames.unshift(element);
      element = child.activeElement;
    }
    if (!element || !isEditable(element)) return null;
    return {
      kind: 'field',
      password: element.tagName === 'INPUT' && element.type === 'password',
      ...boxOf(element, frames),
    };
  };

  if (!isTop) {
    const check = () => {
      try {
        window.top[CHECK]?.();
      } catch {
        // The top page belongs to another site, which sees this frame only as a whole.
      }
    };
    window.addEventListener('focusin', check, true);
    window.addEventListener('focusout', () => window.setTimeout(check), true);
    return;
  }

  let timer = null;
  let element = null;
  let reported = 'null';
  let seen = 'null';

  const activeElement = () => {
    let active = document.activeElement;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    return active;
  };

  const check = (settling = false) => {
    let focus = null;
    try {
      focus = read();
    } catch {
      // A frame that is going away; the next check sees what is left.
    }
    const next = JSON.stringify(focus);
    const moved = focus !== null && element === activeElement() && reported !== 'null';
    // A field that is still moving, as while the page scrolls, is reported once it stops.
    if (next !== reported && (!settling || !moved || next === seen)) {
      reported = next;
      element = activeElement();
      globalThis[BINDING]?.(next);
    }
    seen = next;
    clearTimeout(timer);
    // While something has focus, it can move, change or disappear without any event.
    timer = focus === null ? null : window.setTimeout(() => check(true), RECHECK_MS);
  };

  globalThis[CHECK] = () => check();
  window.addEventListener('focusin', () => check(), true);
  window.addEventListener('focusout', () => window.setTimeout(check), true);
  // Focus that enters a frame leaves this window without an event on the frame itself.
  window.addEventListener('blur', () => window.setTimeout(check));
  window.addEventListener('focus', () => window.setTimeout(check));
  // The runtime forgets the field when the page is left, so one brought back reports it again.
  window.addEventListener('pageshow', (event) => {
    if (!event.persisted) return;
    reported = 'null';
    check();
  });
  check();
})();
