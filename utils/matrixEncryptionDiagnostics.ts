// The encryption-setup error and its report, apart from the repair code so the app shell can show a
// report without loading the repair (utils/matrixEncryptionRepair re-exports everything here).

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
export function toPhaseDiagnostic(phase: string, step: string | undefined, err: unknown): PhaseDiagnostic {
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
      ? `crossSigning=${s.crossSigningReady} secretStorage=${s.secretStorageReady} keyBackup=${
          s.keyBackupVersion ?? 'none'
        }`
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
