import { describe, expect, it, vi } from 'vitest';

// The provider module imports the app's Matrix and auth modules; only the pure rule is tested here.
vi.mock('@hooks/useAuth', () => ({ useAuth: () => ({}) }));
vi.mock('next/router', () => ({ useRouter: () => ({}) }));

import { mayDeferReattach } from './backgroundSetup';

/** Review finding 6: a screen that needs the Data Store on mount must not wait for idle. */
describe('mayDeferReattach', () => {
  it('defers only the first attempt, when nobody asked for the Data Store yet', () => {
    expect(mayDeferReattach({ firstAttempt: true, waiting: 0 })).toBe(true);
  });
  it('starts at once when a screen already waits (awaitCompletion on mount)', () => {
    expect(mayDeferReattach({ firstAttempt: true, waiting: 1 })).toBe(false);
  });
  it('Retry and "Use here" never wait', () => {
    expect(mayDeferReattach({ firstAttempt: false, waiting: 0 })).toBe(false);
  });
});
