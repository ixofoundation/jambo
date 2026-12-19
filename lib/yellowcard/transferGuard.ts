import { type RowFundingBlock, FUNDING_EXPIRY_MARGIN_MS, rowFundingBlock } from 'lib/yellowcard/fundingPermit';
import type { OfframpTransaction } from 'lib/yellowcard/offrampClient';
import { DEPOSIT_NOT_FOUND_AFTER_MS } from 'lib/yellowcard/pendingDeposit';
import type { IxoTxLookup } from '@utils/ixoTxLookup';

/**
 * The rules that keep a withdrawal from being bridged twice (hooks/useOfframp). Pure;
 * unit-tested in transferGuard.test.ts.
 *
 * Incident, 14 Dec 2026 (mainnet): the first transfer was recorded by the background retry, but
 * the history list on screen was older than that, so "Complete" was offered and a second,
 * identical transfer was signed. It only failed because the wallet was already empty.
 * From then on a re-send needs BOTH:
 *  - the withdrawal as the worker has it NOW (`GET /offramp/{id}`) to still wait for its transfer
 *    (`resendBlock`), and
 *  - any transfer this browser signed for it to be provably not through on chain
 *    (`judgeTransfer` → `failed` / `never_sent`).
 *
 * These are the local first line only. Since the funding permit (lib/yellowcard/fundingPermit),
 * every signature of a funding transfer also needs the worker's permit (`POST /offramp/{id}/fund`),
 * which decides from chain state for every device and app; the row rules here follow the worker's
 * `funding.state` so they never refuse what the permit would allow on a fundable row (an unfunded
 * `pending_settlement` row included).
 */

/** A YellowCard settlement this close to its deadline gets no new transfer: the worker's `/fund`
 *  refuses one (`not_fundable`, `expiring`) and shows the row `closed` 150 s before `expires_at`. */
export const RESEND_EXPIRY_MARGIN_MS = FUNDING_EXPIRY_MARGIN_MS;

/**
 * Why a withdrawal must NOT get a new bridge transfer, from the worker's current row; null when
 * it still waits for its first one (and the permit decides):
 *  - `recorded`: the worker holds a transfer for it (it follows that one to its end);
 *  - `unclear`: a transfer that may be its own is being checked (`funding.state` `blocked`);
 *  - `moved_on`: it is past waiting for its transfer (lib/yellowcard/fundingPermit
 *    `rowFundingBlock`: `funding.state` `open` / `claimed` in `created`, `pending_settlement` or
 *    `pending_approval` waits; without `funding`, only `created` does, as before);
 *  - `expiring`: the settlement deadline is (nearly) over;
 *  - `no_address`: there is nowhere to send to.
 */
export type ResendBlock = RowFundingBlock | 'expiring' | 'no_address';

export function resendBlock(row: OfframpTransaction, nowMs: number): ResendBlock | null {
  const block = rowFundingBlock(row);
  if (block) return block;
  if (!row.deposit_address) return 'no_address';
  if (row.expires_at == null || row.expires_at * 1000 - nowMs <= RESEND_EXPIRY_MARGIN_MS) return 'expiring';
  return null;
}

/**
 * Why a NEW withdrawal (hooks/useOfframp `withdraw`) must not be bridged right after its create
 * answered, or null when it may (the permit then decides). A defensive check before signing: the
 * worker only answers a create with a row it just created (or a payment no client has seen), so
 * normally this is null. It is checked under the per-id lock and blocks when:
 *  - `locked`: another send or registration on this device holds that id's lock;
 *  - `signed_here`: this device has a transfer signed for it that the worker has not recorded;
 *  - `recorded` / `unclear` / `moved_on`: a row known for it says so (lib/yellowcard/fundingPermit
 *    `rowFundingBlock`).
 * `rows`: the create answer (which carries `status` and `funding` but no `skip_tx_hash` /
 * `skip_status` today) and the list row for that id, when there is one.
 */
export type FundingBlock = 'locked' | 'signed_here' | RowFundingBlock;

export function fundingBlock(params: {
  rows: ReadonlyArray<
    | (Pick<OfframpTransaction, 'status' | 'funding'> & {
        skip_tx_hash?: string | null;
        skip_status?: string | null;
      })
    | undefined
  >;
  signedHere: boolean;
  /** Held by someone else (the caller's own lock does not count). */
  locked: boolean;
}): FundingBlock | null {
  if (params.locked) return 'locked';
  if (params.signedHere) return 'signed_here';
  for (const row of params.rows) {
    if (!row) continue;
    const block = rowFundingBlock({
      status: row.status,
      skip_tx_hash: row.skip_tx_hash ?? null,
      skip_status: row.skip_status ?? null,
      funding: row.funding,
    });
    if (block) return block;
  }
  return null;
}

/**
 * What the chain says about a transfer this browser signed (`signedAt`: ms since epoch):
 *  - `success`: in a block with code 0 — the money moved; never send again, register this hash;
 *  - `failed`: in a block with a failure code — nothing moved (except the fee); may be sent again;
 *  - `never_sent`: still unknown to the chain long after signing — it never went out (and it
 *    cannot land next to a later send: a signed transaction is only valid at its own account
 *    sequence, which the later send uses up);
 *  - `unknown`: not in a block yet, or the chain could not be asked — wait and ask again.
 */
export type TransferVerdict = 'success' | 'failed' | 'never_sent' | 'unknown';

export function judgeTransfer(lookup: IxoTxLookup, signedAt: number, nowMs: number): TransferVerdict {
  if (lookup?.found) return lookup.code === 0 ? 'success' : 'failed';
  if (lookup && !lookup.found && nowMs - signedAt > DEPOSIT_NOT_FOUND_AFTER_MS) return 'never_sent';
  return 'unknown';
}

/** How long to keep asking the chain about a transfer whose broadcast confirmation timed out,
 *  before handing it to the background check. */
export const CONFIRM_WAIT_MS = 30_000;
export const CONFIRM_POLL_EVERY_MS = 3_000;

/**
 * Asks the chain about `txHash` until it is in a block (`success` / `failed`) or `waitMs` has
 * passed (`unknown`). Never decides `never_sent`: that needs the much longer wait of
 * `judgeTransfer`, done by the background check.
 */
export async function waitForTransfer(params: {
  txHash: string;
  lookup: (txHash: string) => Promise<IxoTxLookup>;
  waitMs?: number;
  everyMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}): Promise<'success' | 'failed' | 'unknown'> {
  const waitMs = params.waitMs ?? CONFIRM_WAIT_MS;
  const everyMs = params.everyMs ?? CONFIRM_POLL_EVERY_MS;
  const sleep = params.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = params.now ?? Date.now;
  const until = now() + waitMs;
  for (;;) {
    const found = await params.lookup(params.txHash);
    if (found?.found) return found.code === 0 ? 'success' : 'failed';
    if (now() + everyMs > until) return 'unknown';
    await sleep(everyMs);
  }
}
