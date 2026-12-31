(() => {
  const CHANNEL = __ISAGI_CLIPBOARD_CHANNEL__;
  const BINDING = __ISAGI_CLIPBOARD_BINDING__;
  const MAX_CHARS = 1048576;

  const emit = (text) => {
    if (typeof text !== 'string' || text.length === 0 || text.length > MAX_CHARS) return;
    try {
      const fn = globalThis[BINDING];
      if (typeof fn === 'function') fn(text);
    } catch {
      // ignore binding error
    }
  };

  const readSelection = () => {
    try {
      const active = document.activeElement;
      if (
        active &&
        typeof active.selectionStart === 'number' &&
        typeof active.selectionEnd === 'number' &&
        typeof active.value === 'string'
      ) {
        return active.value.slice(active.selectionStart, active.selectionEnd);
      }
      const sel = window.getSelection();
      return sel ? String(sel) : '';
    } catch {
      return '';
    }
  };

  const scheduleFallback = (fn) => {
    try {
      const channel = new MessageChannel();
      channel.port1.onmessage = () => {
        channel.port1.close();
        channel.port2.close();
        fn();
      };
      channel.port2.postMessage(0);
    } catch {
      // MessageChannel is always present in Chromium; no-op if unavailable.
    }
  };

  document.addEventListener(CHANNEL, (event) => {
    if (!navigator.userActivation?.isActive) return;
    const data = event && typeof event.data === 'string' ? event.data : '';
    emit(data);
  });

  const entries = new WeakMap();
  for (const eventType of ['copy', 'cut']) {
    window.addEventListener(
      eventType,
      (event) => {
        if (!(event.isTrusted || navigator.userActivation?.isActive)) return;
        const entry = { text: readSelection(), emitted: false };
        entries.set(event, entry);
        scheduleFallback(() => {
          if (entry.emitted) return;
          entry.emitted = true;
          emit(entry.text);
        });
      },
      true,
    );

    window.addEventListener(eventType, (event) => {
      const entry = entries.get(event);
      if (!entry || entry.emitted) return;
      entry.emitted = true;
      const text = event.defaultPrevented
        ? (event.clipboardData?.getData('text/plain') ?? '')
        : entry.text;
      emit(text);
    });
  }
})();
