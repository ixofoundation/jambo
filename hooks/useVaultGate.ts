import { useEffect, useState } from 'react';

import { useBackgroundSetup } from '@hooks/useBackgroundSetup';
import { isDeckPrefsHydrated, isDeckPrefsMatrixHydrated, subscribeDeckPrefs } from '@utils/deckPrefs';

/**
 * Session-level Vault gate shared by the deck and the dock.
 *
 * - `pending`: the Vault (Matrix) is still being opened — hold Vault-backed UI
 *   (deck contents, dock pill) so users never see state that hydration is
 *   about to replace.
 * - `failed`: setup errored, or never started within a grace window (sessions
 *   without Matrix credentials stay 'idle' forever) — stop holding and let the
 *   caller offer the log-out / continue-without choice.
 * - `hydrated`: the saved state can be shown: hydration settled at least once this session, or
 *   the early account-data read applied the server value.
 *
 * `failed` follows the Data Store itself, not the early read: a deck opened by the early read
 * still offers the choice when the Data Store then fails (its choices could not be written).
 */
export function vaultGateState(s: {
  shown: boolean;
  matrixHydrated: boolean;
  status: string;
  idleGraceOver: boolean;
}): { pending: boolean; failed: boolean; hydrated: boolean } {
  const failed = !s.matrixHydrated && (s.status === 'error' || (s.status === 'idle' && s.idleGraceOver));
  const pending = !s.shown && !failed;
  return { pending, failed, hydrated: s.shown };
}

export function useVaultGate(): { pending: boolean; failed: boolean; hydrated: boolean } {
  const { status } = useBackgroundSetup();
  const [shown, setShown] = useState(false);
  const [matrixHydrated, setMatrixHydrated] = useState(false);
  const [idleGraceOver, setIdleGraceOver] = useState(false);

  useEffect(() => {
    const sync = () => {
      setShown(isDeckPrefsHydrated());
      setMatrixHydrated(isDeckPrefsMatrixHydrated());
    };
    sync();
    return subscribeDeckPrefs(sync);
  }, []);

  useEffect(() => {
    const t = window.setTimeout(() => setIdleGraceOver(true), 8000);
    return () => window.clearTimeout(t);
  }, []);

  return vaultGateState({ shown, matrixHydrated, status, idleGraceOver });
}
