// cspell:ignore megolm falsey decryptable
import type { MatrixClient, SecretStorageAccountDataEvents } from 'matrix-js-sdk';
import { loadMatrixRuntime } from 'lib/matrix/runtimeLoader';
import { withReloadHeld } from 'lib/chunkRecovery';

import {
  generatePasswordFromMnemonic,
  generateRecoveryPhraseFromMnemonic,
  getAuthId,
} from '@utils/matrix';
import { setSecurityPhrase, storePrivateKey } from '@utils/secretStorageKeys';

export interface MatrixEncryptionState {
  ready: boolean;
  crossSigningReady: boolean;
  secretStorageReady: boolean;
  keyBackupVersion: string | null;
}

export interface PhaseDiagnostic {
  phase: string;
  step?: string;
  error: string;
  name?: string;
  stack?: string;
}

export interface MatrixEncryptionDiagnostics {
  stage?: 'login' | 'reattach' | 'recovery';
  timestamp: string;
  userId: string | null;
  deviceId: string | null;
  stateBefore: MatrixEncryptionState | null;
  stateAfter: MatrixEncryptionState;
  phaseErrors: PhaseDiagnostic[];
  /** Where each required secret is stored in 4S relative to the default key. */
  secretPlacement?: string[];
}

/** Error thrown when encryption setup is left incomplete. Carries the per-phase
 *  failures and surrounding state so the UI can render a detailed report. */
export class MatrixEncryptionError extends Error {
  diagnostics: MatrixEncryptionDiagnostics;

  constructor(message: string, diagnostics: MatrixEncryptionDiagnostics) {
    super(message);
    this.name = 'MatrixEncryptionError';
    this.diagnostics = diagnostics;
  }
}

/** Normalize any thrown value into a `PhaseDiagnostic`. */
function toPhaseDiagnostic(phase: string, step: string | undefined, err: unknown): PhaseDiagnostic {
  if (err instanceof Error) {
    return { phase, step, error: err.message, name: err.name, stack: err.stack };
  }
  return { phase, step, error: typeof err === 'string' ? err : JSON.stringify(err) };
}

/** Render a human-readable multi-line diagnostics report from any caught error.
 *  Produces the full per-phase breakdown for a `MatrixEncryptionError`, and
 *  degrades gracefully (stage + timestamp + message + stack) for any other error. */
export function formatEncryptionDiagnostics(
  err: unknown,
  extra?: { stage?: MatrixEncryptionDiagnostics['stage'] },
): string {
  const lines: string[] = [];
  const fmtState = (s: MatrixEncryptionState | null): string =>
    s
      ? `crossSigning=${s.crossSigningReady} secretStorage=${s.secretStorageReady} keyBackup=${s.keyBackupVersion ?? 'none'}`
      : 'unknown';

  if (err instanceof MatrixEncryptionError) {
    const d = err.diagnostics;
    lines.push(`Stage: ${extra?.stage ?? d.stage ?? 'unknown'}`);
    lines.push(`Time: ${d.timestamp}`);
    lines.push(`User: ${d.userId ?? 'unknown'}`);
    lines.push(`Device: ${d.deviceId ?? 'unknown'}`);
    lines.push(`State before: ${fmtState(d.stateBefore)}`);
    lines.push(`State after: ${fmtState(d.stateAfter)}`);
    if (d.secretPlacement?.length) {
      lines.push('');
      lines.push('Secret storage placement:');
      d.secretPlacement.forEach((p) => lines.push(`  ${p}`));
    }
    lines.push('');
    lines.push(`Summary: ${err.message}`);
    if (d.phaseErrors.length) {
      lines.push('');
      lines.push(`Phase errors (${d.phaseErrors.length}):`);
      d.phaseErrors.forEach((p, i) => {
        const where = p.step ? `${p.phase} › ${p.step}` : p.phase;
        lines.push(`  ${i + 1}. [${where}] ${p.name ? p.name + ': ' : ''}${p.error}`);
        if (p.stack) {
          p.stack
            .split('\n')
            .slice(0, 6)
            .forEach((sl) => lines.push(`       ${sl.trim()}`));
        }
      });
    } else {
      lines.push('');
      lines.push('No individual phase threw — bootstrap calls succeeded but the');
      lines.push('final readiness check still reported incomplete encryption.');
    }
    return lines.join('\n');
  }

  // Generic error (login failure, mnemonic fetch failure, recovery cancelled, etc.)
  lines.push(`Stage: ${extra?.stage ?? 'unknown'}`);
  lines.push(`Time: ${new Date().toISOString()}`);
  if (err instanceof Error) {
    lines.push(`Error: ${err.name}: ${err.message}`);
    if (err.stack) {
      lines.push('');
      lines.push('Stack:');
      err.stack
        .split('\n')
        .slice(0, 10)
        .forEach((sl) => lines.push(`  ${sl.trim()}`));
    }
  } else {
    lines.push(`Error: ${typeof err === 'string' ? err : JSON.stringify(err)}`);
  }
  return lines.join('\n');
}

export async function isMatrixEncryptionReady(mxClient: MatrixClient): Promise<MatrixEncryptionState> {
  const crypto = mxClient.getCrypto();
  if (!crypto) {
    return { ready: false, crossSigningReady: false, secretStorageReady: false, keyBackupVersion: null };
  }

  const [crossSigningReady, secretStorageReady, keyBackupVersion] = await Promise.all([
    crypto.isCrossSigningReady(),
    crypto.isSecretStorageReady(),
    crypto.getActiveSessionBackupVersion(),
  ]);

  return {
    ready: crossSigningReady && secretStorageReady && !!keyBackupVersion,
    crossSigningReady,
    secretStorageReady,
    keyBackupVersion,
  };
}

/**
 * If a default secret-storage key already exists on the account, derive the key bytes
 * from the security phrase and seed our in-memory cache so the matrix-js-sdk
 * `getSecretStorageKey` callback can return them when bootstrap re-runs.
 *
 * Without this, bootstrapping fails with "getSecretStorageKey callback returned falsey"
 * because the cache is empty on a fresh page load.
 */
async function primeExistingSecretStorageKey(mxClient: MatrixClient, securityPhrase: string): Promise<void> {
  const defaultKeyEvent = mxClient.getAccountData('m.secret_storage.default_key');
  const defaultKeyId = defaultKeyEvent?.getContent()?.key as string | undefined;
  if (!defaultKeyId) return;

  const keyInfoEvent = mxClient.getAccountData(`m.secret_storage.key.${defaultKeyId}`);
  const keyInfo = keyInfoEvent?.getContent() as
    | { passphrase?: { algorithm: string; salt: string; iterations: number; bits?: number } }
    | undefined;
  const pass = keyInfo?.passphrase;
  if (!pass?.salt || !pass?.iterations) return;

  try {
    const { deriveRecoveryKeyFromPassphrase } = await loadMatrixRuntime();
    const keyBytes = await deriveRecoveryKeyFromPassphrase(securityPhrase, pass.salt, pass.iterations, pass.bits);
    storePrivateKey(defaultKeyId, keyBytes);
  } catch (err) {
    console.warn('Failed to derive existing secret storage key from passphrase:', err);
  }
}

/**
 * After a backup version exists server-side the local engine may not have picked it up yet.
 * Force a recheck and poll briefly until the active session backup version is reported.
 */
async function waitForActiveKeyBackup(
  mxClient: MatrixClient,
  phaseErrors?: PhaseDiagnostic[],
  timeoutMs = 4000,
): Promise<string | null> {
  const crypto = mxClient.getCrypto();
  if (!crypto) return null;

  const deadline = Date.now() + timeoutMs;
  let version: string | null = null;
  while (Date.now() < deadline) {
    try {
      await crypto.checkKeyBackupAndEnable();
    } catch (err) {
      console.warn('checkKeyBackupAndEnable failed:', err);
      phaseErrors?.push(toPhaseDiagnostic('key-backup', 'waitForActiveKeyBackup/checkKeyBackupAndEnable', err));
    }
    version = await crypto.getActiveSessionBackupVersion();
    if (version) return version;
    await new Promise((r) => setTimeout(r, 250));
  }
  return version;
}

/** The secrets `isSecretStorageReady` requires to be stored under the default 4S key:
 *  the three cross-signing keys, plus the megolm backup key when a backup is active. */
/** Secret-storage secret names as the SDK types them (matrix-js-sdk ≥ 41 keys `isStored`/`get`/`store` on this). */
type SecretName = keyof SecretStorageAccountDataEvents;

async function getRequiredSecretNames(mxClient: MatrixClient): Promise<SecretName[]> {
  const names: SecretName[] = ['m.cross_signing.master', 'm.cross_signing.user_signing', 'm.cross_signing.self_signing'];
  const backupActive = await mxClient.getCrypto()?.getActiveSessionBackupVersion();
  if (backupActive) names.push('m.megolm_backup.v1');
  return names;
}

/**
 * `isSecretStorageReady` requires every required secret to be stored in 4S **under the
 * current default key**. A secret can be readable yet fail this — e.g. it was encrypted
 * under an older secret-storage key that is no longer the default. `bootstrapSecretStorage`
 * re-exports the cross-signing keys but never touches the backup key, so such a secret
 * stays under the stale key and readiness never flips to true.
 *
 * This migrates any required secret not under the default key: read its plaintext
 * (decryptable via any accessible key — our on-demand `getSecretStorageKey` derives the
 * stale key from the passphrase) and re-store it, which re-encrypts under the default key.
 * Non-destructive: the secret value is unchanged, only the key it's wrapped with.
 */
async function ensureSecretsUnderDefaultKey(mxClient: MatrixClient, phaseErrors: PhaseDiagnostic[]): Promise<void> {
  const ss = mxClient.secretStorage;
  const defaultKeyId = await ss.getDefaultKeyId();
  if (!defaultKeyId) {
    phaseErrors.push({ phase: 'secret-storage', step: 'ensureUnderDefaultKey', error: 'no default secret-storage key set' });
    return;
  }

  for (const name of await getRequiredSecretNames(mxClient)) {
    try {
      const record = (await ss.isStored(name)) || {};
      if (defaultKeyId in record) continue; // already under the default key

      const plaintext = await ss.get(name);
      if (!plaintext) {
        phaseErrors.push({ phase: 'secret-storage', step: `migrate/${String(name)}`, error: 'secret not retrievable to migrate under default key' });
        continue;
      }
      // No keys arg → encrypts and stores under the default key.
      await ss.store(name, plaintext);
    } catch (err) {
      console.warn(`Failed to migrate secret ${String(name)} under default key:`, err);
      phaseErrors.push(toPhaseDiagnostic('secret-storage', `migrate/${String(name)}`, err));
    }
  }
}

/** Snapshot of where each required secret is stored vs the default key — included in the
 *  diagnostics report so an incomplete result tells us exactly which secret is misplaced. */
async function collectSecretPlacement(mxClient: MatrixClient): Promise<string[]> {
  try {
    const ss = mxClient.secretStorage;
    const defaultKeyId = await ss.getDefaultKeyId();
    const lines = [`defaultKeyId=${defaultKeyId ?? 'none'}`];
    for (const name of await getRequiredSecretNames(mxClient)) {
      const record = (await ss.isStored(name)) || {};
      const keyIds = Object.keys(record);
      const underDefault = !!defaultKeyId && defaultKeyId in record;
      lines.push(`${String(name)}: ${keyIds.length ? keyIds.join(',') : 'not stored'}${underDefault ? '' : ' [NOT under default]'}`);
    }
    return lines;
  } catch (err) {
    return [`secret placement unavailable: ${err instanceof Error ? err.message : String(err)}`];
  }
}

/**
 * Non-destructive repair: only creates what's missing, never resets existing keys/backups.
 *
 * - Secret storage: `setupNewSecretStorage: false` preserves any existing default key. The
 *   `createSecretStorageKey` callback is only invoked when no default key exists.
 * - Cross-signing: `setupNewCrossSigning: false` preserves existing master/self/user keys.
 *   bootstrapCrossSigning is a no-op when keys are already present and trusted.
 * - Key backup: only call `resetKeyBackup()` when no backup version exists on the server.
 *   If a backup already exists, we enable it locally via `checkKeyBackupAndEnable()` so
 *   the running session uploads to (and decrypts from) the existing version — preserving
 *   any keys that were already backed up.
 */
export async function repairMatrixEncryption(mxClient: MatrixClient, mnemonic: string): Promise<void> {
  // Encryption setup / PIN recovery writes keys to the server in several steps: a failed code
  // chunk must not reload the page in the middle of it (the chunk message is shown instead).
  return withReloadHeld(() => repairMatrixEncryptionNow(mxClient, mnemonic));
}

async function repairMatrixEncryptionNow(mxClient: MatrixClient, mnemonic: string): Promise<void> {
  const crypto = mxClient.getCrypto();
  if (!crypto) throw new Error('Crypto API unavailable');

  const password = generatePasswordFromMnemonic(mnemonic);
  const securityPhrase = generateRecoveryPhraseFromMnemonic(mnemonic);

  // Register the phrase so `getSecretStorageKey` can derive the secret-storage key
  // on demand if the in-memory cache misses (resilient against a cold prime).
  setSecurityPhrase(securityPhrase);

  // Collect every per-phase failure so an incomplete result can be diagnosed
  // remotely. Phases stay isolated (best-effort), but the errors are no longer lost.
  const phaseErrors: PhaseDiagnostic[] = [];
  const record = (phase: string, step: string | undefined, err: unknown) => {
    phaseErrors.push(toPhaseDiagnostic(phase, step, err));
  };

  const stateBefore = await isMatrixEncryptionReady(mxClient).catch(() => null);

  await primeExistingSecretStorageKey(mxClient, securityPhrase);

  // Before any bootstrap, force the device to finish its initial `/keys/query` so
  // the user's cross-signing public identity is loaded. Without this, on a fresh
  // device the client reaches `PREPARED` (initial sync done) before /keys/query
  // returns, and `bootstrapCrossSigning` fails with
  //   "the signing key is missing from the object that signed the message" /
  //   "No public identity found while importing cross-signing keys"
  // because there's nothing to verify the existing signatures against.
  try {
    const userId = mxClient.getUserId();
    if (userId) {
      await crypto.userHasCrossSigningKeys(userId, true);
    }
  } catch (err) {
    console.warn('userHasCrossSigningKeys pre-flight failed:', err);
    record('pre-flight', 'userHasCrossSigningKeys', err);
  }

  // Each phase is isolated so a transient verification failure in one (e.g. stale
  // device signatures during cross-signing verification on a fresh device) doesn't
  // abort the whole repair. The final readiness check decides success/failure.

  // Derive the recovery key once; reused by both secret-storage bootstrap passes below.
  let recoveryKey: Awaited<ReturnType<typeof crypto.createRecoveryKeyFromPassphrase>> | null = null;
  try {
    recoveryKey = await crypto.createRecoveryKeyFromPassphrase(securityPhrase);
  } catch (err) {
    console.warn('createRecoveryKeyFromPassphrase failed:', err);
    record('secret-storage', 'createRecoveryKeyFromPassphrase', err);
  }

  // Runs secret-storage bootstrap (non-destructive). On the first pass it ensures a
  // default key exists; on a later pass it exports whatever cross-signing private keys
  // are now cached locally into 4S. No-op when everything is already in place.
  const runBootstrapSecretStorage = async (step: string) => {
    if (!recoveryKey) return;
    try {
      await crypto.bootstrapSecretStorage({
        createSecretStorageKey: async () => recoveryKey!,
        setupNewSecretStorage: false,
      });
    } catch (err) {
      console.warn(`bootstrapSecretStorage (${step}) failed:`, err);
      record('secret-storage', `bootstrapSecretStorage/${step}`, err);
    }
  };

  // Phase 1: secret storage. Preserves existing default key; createSecretStorageKey
  // only fires when no default key exists on the account.
  await runBootstrapSecretStorage('initial');

  // Phase 2: cross-signing. Preserves existing keys. No-op when already healthy.
  // Failures here (often "signing key is missing from the object that signed the
  // message" when stale device signatures exist) are surfaced via the final check.
  try {
    const userId = mxClient.getUserId()!;
    await crypto.bootstrapCrossSigning({
      authUploadDeviceSigningKeys: async (makeRequest) => {
        await makeRequest(getAuthId({ userId, password }));
      },
      setupNewCrossSigning: false,
    });
  } catch (err) {
    console.warn('bootstrapCrossSigning failed:', err);
    record('cross-signing', 'bootstrapCrossSigning', err);
  }

  // Phase 3: key backup. Non-destructive — only create a new version when none exists.
  try {
    const existingBackup = await crypto.getKeyBackupInfo();
    if (existingBackup) {
      // Pull the megolm backup decryption key from secret storage into the local
      // crypto store. Without this `restoreKeyBackup` fails with
      // "No decryption key found in crypto store" — the key only lives on the server
      // (encrypted with our secret-storage key) until this method runs.
      try {
        await crypto.loadSessionBackupPrivateKeyFromSecretStorage();
      } catch (err) {
        console.warn('loadSessionBackupPrivateKeyFromSecretStorage failed:', err);
        record('key-backup', 'loadSessionBackupPrivateKeyFromSecretStorage', err);
      }
      try {
        await crypto.checkKeyBackupAndEnable();
      } catch (err) {
        console.warn('checkKeyBackupAndEnable failed:', err);
        record('key-backup', 'checkKeyBackupAndEnable', err);
      }
      // Best-effort: import historical room keys. Failures here are common when the
      // backup contains keys signed by a device that no longer exists — non-fatal.
      try {
        await crypto.restoreKeyBackup();
      } catch (err) {
        console.warn('restoreKeyBackup (existing) failed:', err);
        record('key-backup', 'restoreKeyBackup', err);
      }
    } else {
      await crypto.resetKeyBackup();
    }
  } catch (err) {
    console.warn('Key backup setup failed:', err);
    record('key-backup', 'resetKeyBackup/getKeyBackupInfo', err);
  }

  // Phase 4: re-export secrets into secret storage. The first secret-storage pass
  // (Phase 1) skips exporting the cross-signing private keys when they aren't cached
  // locally yet — which is the case on a fresh device, since they only get loaded
  // during cross-signing bootstrap (Phase 2). Running it again now that the keys are
  // present writes `m.cross_signing.*` into 4S, which `isSecretStorageReady` requires.
  // Without this the repair leaves crossSigning=true but secretStorage=false.
  await runBootstrapSecretStorage('export-cross-signing');

  // Phase 5: migrate any required secret that's stored under a stale (non-default)
  // secret-storage key onto the current default key. This covers the case bootstrap
  // can't — notably a megolm backup key left under an old key — which otherwise leaves
  // the repair stuck at crossSigning=true but secretStorage=false.
  await ensureSecretsUnderDefaultKey(mxClient, phaseErrors);

  await waitForActiveKeyBackup(mxClient, phaseErrors);

  const after = await isMatrixEncryptionReady(mxClient);
  if (!after.ready) {
    throw new MatrixEncryptionError(
      `Matrix encryption setup incomplete: crossSigning=${after.crossSigningReady} secretStorage=${after.secretStorageReady} keyBackup=${after.keyBackupVersion ?? 'none'}`,
      {
        timestamp: new Date().toISOString(),
        userId: mxClient.getUserId(),
        deviceId: mxClient.getDeviceId(),
        stateBefore,
        stateAfter: after,
        phaseErrors,
        secretPlacement: await collectSecretPlacement(mxClient),
      },
    );
  }
}
