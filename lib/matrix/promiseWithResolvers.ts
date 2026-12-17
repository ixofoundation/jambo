/**
 * `Promise.withResolvers` (ES2024: Chrome 119, Safari 17.4, Firefox 121) for older browsers.
 *
 * matrix-js-sdk calls it when the sync object is created, on reconnect, for queued to-device
 * sends and for overlapping outgoing requests, and ships no polyfill. Jambo's floor is Chrome 85 /
 * Safari 14.1 / Firefox 79, so this must run before any Matrix SDK module is evaluated: it is the
 * first import of `lib/matrix/runtime` (the only way the app loads the SDK) and of `@utils/matrix`.
 * Same shape as the spec: `{ promise, resolve, reject }`. Never replaces a native implementation.
 */
type WithResolvers<T> = {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
};

const PromiseCtor = Promise as unknown as { withResolvers?: <T>() => WithResolvers<T> };

if (typeof PromiseCtor.withResolvers !== 'function') {
  PromiseCtor.withResolvers = function withResolvers<T>(): WithResolvers<T> {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };
}

export {};
