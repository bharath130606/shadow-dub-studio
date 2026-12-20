export const cancelled = () => new DOMException("Activity cancelled.", "AbortError");

export function abortable(promise, signal) {
  if (signal.aborted) return Promise.reject(cancelled());
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(cancelled());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

export function waitForEvent(target, success, { signal, timeout = 12000, error, action } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(cancelled());
    function finish(callback, value) {
      clearTimeout(timer);
      target.removeEventListener(success, onSuccess);
      target.removeEventListener("error", onError);
      signal?.removeEventListener("abort", onAbort);
      callback(value);
    }
    const onSuccess = event => finish(resolve, event);
    const onError = () => finish(reject, new Error(error ?? "Media could not be loaded."));
    const onAbort = () => finish(reject, cancelled());
    const timer = timeout === null ? undefined : setTimeout(onError, timeout);
    target.addEventListener(success, onSuccess);
    target.addEventListener("error", onError);
    signal?.addEventListener("abort", onAbort);
    try {
      action?.();
    } catch (cause) {
      finish(reject, cause);
    }
  });
}

export function seekTo(video, time, signal) {
  if (signal.aborted) return Promise.reject(cancelled());
  if (!video.seeking && Math.abs(video.currentTime - time) < 0.001) return Promise.resolve();
  return waitForEvent(video, "seeked", {
    signal, error: "The browser could not seek to this segment.",
    action: () => { video.currentTime = time; },
  });
}

export const browserClock = {
  now: () => performance.now(),
  set: (callback, delay) => setTimeout(callback, delay),
  clear: id => clearTimeout(id),
};
