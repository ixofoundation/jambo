import { afterEach, describe, expect, it, vi } from 'vitest';

type WithResolvers = <T>() => { promise: Promise<T>; resolve: (v: T) => void; reject: (e?: unknown) => void };
const P = Promise as unknown as { withResolvers?: WithResolvers };
const native = P.withResolvers;

afterEach(() => {
  P.withResolvers = native;
  vi.resetModules();
});

describe('Promise.withResolvers polyfill', () => {
  it('adds a working implementation when the browser has none', async () => {
    delete P.withResolvers;
    await import('./promiseWithResolvers');
    expect(typeof P.withResolvers).toBe('function');
    const a = P.withResolvers!<number>();
    a.resolve(7);
    await expect(a.promise).resolves.toBe(7);
    const b = P.withResolvers!<number>();
    b.reject(new Error('no'));
    await expect(b.promise).rejects.toThrow('no');
  });

  it('never replaces a native implementation', async () => {
    const own: WithResolvers = () => ({ promise: Promise.resolve(undefined as never), resolve: () => {}, reject: () => {} });
    P.withResolvers = own;
    await import('./promiseWithResolvers');
    expect(P.withResolvers).toBe(own);
  });
});
