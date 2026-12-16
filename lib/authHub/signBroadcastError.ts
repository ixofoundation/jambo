/**
 * The error of a failed sign-and-broadcast, in its own module so screens and
 * state machines can check it without loading the signing code
 * (`signAndBroadcast.ts` re-exports it, so both import paths give the same class).
 */

/**
 * Where a failed sign-and-broadcast left the money:
 *  - `not_sent`: refused before or at broadcast (signing failed, or CheckTx
 *    rejected it) — nothing moved;
 *  - `failed_on_chain`: included in a block with a non-zero code — nothing moved
 *    (except the network fee);
 *  - `maybe_sent`: accepted for broadcast, but inclusion could not be confirmed
 *    (timeout, RPC error while waiting) — it may still go through.
 * `message` is the underlying error's, so callers that only read it are unaffected.
 */
export type BroadcastStage = 'not_sent' | 'failed_on_chain' | 'maybe_sent';

export class SignBroadcastError extends Error {
  readonly stage: BroadcastStage;
  /** Known once the tx was signed. */
  readonly txHash: string | null;
  /** The underlying error (cosmjs / signer). */
  readonly original: unknown;

  constructor(stage: BroadcastStage, txHash: string | null, original: unknown) {
    super(original instanceof Error ? original.message : String(original));
    Object.setPrototypeOf(this, SignBroadcastError.prototype);
    this.name = 'SignBroadcastError';
    this.stage = stage;
    this.txHash = txHash;
    this.original = original;
  }
}
