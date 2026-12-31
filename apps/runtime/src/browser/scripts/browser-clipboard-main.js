(() => {
  const CHANNEL = __ISAGI_CLIPBOARD_CHANNEL__;
  const MAX_CHARS = 1048576;

  const ClipboardProto = typeof Clipboard !== 'undefined' ? Clipboard.prototype : null;
  if (!ClipboardProto || typeof ClipboardProto.writeText !== 'function') return;

  const NativeDOMException = typeof DOMException !== 'undefined' ? DOMException : Error;
  const NativeInputEvent = typeof InputEvent !== 'undefined' ? InputEvent : null;
  const NativePromise = Promise;
  const NativeString = String;
  const nativeDispatchEvent = Document.prototype.dispatchEvent;
  const userActivationGetter =
    typeof UserActivation !== 'undefined'
      ? Object.getOwnPropertyDescriptor(UserActivation.prototype, 'isActive')?.get
      : undefined;

  const hasUserActivation = () => {
    try {
      const activation = navigator.userActivation;
      if (!activation) return false;
      if (userActivationGetter) return Boolean(userActivationGetter.call(activation));
      return Boolean(activation.isActive);
    } catch {
      return false;
    }
  };

  Object.defineProperty(ClipboardProto, 'writeText', {
    configurable: true,
    writable: true,
    value: function writeText(text) {
      if (!hasUserActivation()) {
        return NativePromise.reject(
          new NativeDOMException('Write permission denied.', 'NotAllowedError'),
        );
      }
      const value = NativeString(text ?? '');
      if (value.length > MAX_CHARS) {
        return NativePromise.reject(
          new NativeDOMException('Clipboard text exceeds 1 MiB limit.', 'QuotaExceededError'),
        );
      }
      if (NativeInputEvent) {
        try {
          nativeDispatchEvent.call(document, new NativeInputEvent(CHANNEL, { data: value }));
        } catch {
          // ignore dispatch error
        }
      }
      return NativePromise.resolve(undefined);
    },
  });
})();
