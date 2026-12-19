import { SignBroadcastError } from 'lib/authHub/signBroadcastError';
import type { FundingAnswer, FundingPermit, OfframpTransaction } from 'lib/yellowcard/offrampClient';

/**
 * The funding permit (yellowcard-worker README "CLIENT CONTRACT (funding permit)"): Jambo signs a
 * withdrawal's funding transfer only while it holds a permit from the worker for it, and binds the
 * transaction to it — the permit's `yc:<payout id>` marker as a word of the TX memo, and the
 * permit's height as the TX-level `TxBody.timeout_height` (the chain refuses the tx after that
 * height, so the worker can prove from chain state that no earlier attempt can still land). The
 * IBC packet's own timeout fields and its (empty) memo stay as Skip built them.
 *
 * Pure parts; hooks/useOfframp drives them. Unit-tested in fundingPermit.test.ts.
 *
 * Why: YellowCard hands out deposit addresses from a small pool, so a withdrawal's bridge receiver
 * is shared with other people's withdrawals (92% of mainnet transfers) — "a transfer to this
 * receiver exists" never says THIS withdrawal was funded. Only the worker, which serialises the
 * decision for every device and app, can say so.
 */

/** Worker statuses a funding transfer may still go to (the worker's own list). */
export const FUNDABLE_STATUSES: ReadonlySet<string> = new Set(['created', 'pending_settlement', 'pending_approval']);

/** "Complete" is not offered (and a new transfer not signed) this close to the deadline: the
 *  worker turns a row `closed` and refuses `/fund` (`not_fundable`, `expiring`) 150 s before it. */
export const FUNDING_EXPIRY_MARGIN_MS = 150_000;

/** The most blocks a permit may run ahead of the height the worker read. The worker grants 30
 *  (110 for a remote signer, which Jambo never asks for); anything far beyond would weaken the
 *  bound the permit exists for, so it is refused. */
export const MAX_PERMIT_BLOCKS = 200;

const MARKER_RE = /^yc:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// uint64 as a decimal string, no leading zero, never 0 (0 means "no timeout").
const HEIGHT_RE = /^[1-9][0-9]{0,19}$/;
const UINT64_MAX = BigInt('18446744073709551615');

/** The TX memo Jambo signs funding transfers with when there is no permit (testnet), and the
 *  first word of the memo when there is. */
export const WITHDRAW_MEMO = 'Withdraw USDC';

/** A permit, checked: what the transfer is signed with. */
export interface CheckedPermit {
  memo: string;
  timeoutHeight: string;
  bridgeReceiver: string;
}

/**
 * The permit's fields, checked against the transfer about to be signed; null when any of them is
 * not usable — then nothing is signed:
 *  - `bridge_receiver` equals the receiver the transfer was built for;
 *  - `memo` is exactly `yc:<this withdrawal's id>` (one word, a UUID);
 *  - `timeout_height` is a positive uint64 decimal string above `chain_height`, by at most
 *    `MAX_PERMIT_BLOCKS`.
 */
export function checkPermit(
  permit: FundingPermit,
  expected: { offrampId: string; bridgeReceiver: string },
): CheckedPermit | null {
  if (!permit || typeof permit !== 'object') return null;
  const { bridge_receiver: receiver, memo, timeout_height: timeoutHeight, chain_height: chainHeight } = permit;
  if (typeof receiver !== 'string' || receiver !== expected.bridgeReceiver) return null;
  if (typeof memo !== 'string' || !MARKER_RE.test(memo)) return null;
  if (memo.slice(3).toLowerCase() !== expected.offrampId.toLowerCase()) return null;
  if (typeof timeoutHeight !== 'string' || !HEIGHT_RE.test(timeoutHeight)) return null;
  if (typeof chainHeight !== 'string' || !HEIGHT_RE.test(chainHeight)) return null;
  const t = BigInt(timeoutHeight);
  const h = BigInt(chainHeight);
  if (t > UINT64_MAX || t <= h || t - h > BigInt(MAX_PERMIT_BLOCKS)) return null;
  return { memo, timeoutHeight, bridgeReceiver: receiver };
}

/** The TX memo for a transfer signed under `permit`: the usual words, then the marker as its own
 *  whitespace-separated word. */
export function permitMemo(permit: Pick<CheckedPermit, 'memo'>): string {
  return `${WITHDRAW_MEMO} ${permit.memo}`;
}

/**
 * A fresh `holder` for ONE signing attempt (16 to 64 of `A-Z a-z 0-9 _ -`). `crypto.randomUUID`
 * where the browser has it; older browsers inside the supported floor (Chrome 85, Safari 14.1)
 * lack it, so a v4 UUID is made from `crypto.getRandomValues`. No crypto at all → throws (nothing
 * is signed).
 */
export function newFundingHolder(c: Pick<Crypto, 'getRandomValues'> & { randomUUID?: () => string } = crypto): string {
  if (typeof c?.randomUUID === 'function') return c.randomUUID();
  if (typeof c?.getRandomValues !== 'function') throw new Error('No secure random source for the funding holder');
  const b = c.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const hex = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Client-side refusal code: the permit named another receiver, or its fields were not usable. */
export const PERMIT_MISMATCH_CODE = 'permit_mismatch';
/** Client-side refusal code: the chain refused the tx because its `timeout_height` had passed. */
export const TIMEOUT_HEIGHT_CODE = 'tx_timeout_height';

/** A refusal of `/fund` (or a permit that failed `checkPermit`): nothing was signed. */
export type FundingRefusal = Extract<FundingAnswer, { kind: 'refused' }>;

/**
 * What to sign with, from the `/fund` answer — or why nothing may be signed:
 *  - `bound`: a permit that passed `checkPermit` → sign with its memo and timeout height;
 *  - `unbound`: `permit: null`, `funding.state: 'not_applicable'` (a network without a USDC route,
 *    testnet / devnet) → sign as that network always did. Never on mainnet, where the worker
 *    always binds: there it is refused (`funding_check_unavailable`), as a misconfigured worker;
 *  - `refused`: anything else → sign NOTHING.
 */
export type PermitDecision =
  | { kind: 'bound'; memo: string; timeoutHeight: string }
  | { kind: 'unbound' }
  | { kind: 'refused'; refusal: FundingRefusal };

export function permitDecision(
  answer: FundingAnswer,
  expected: { offrampId: string; bridgeReceiver: string; network: string },
): PermitDecision {
  if (answer.kind === 'refused') return { kind: 'refused', refusal: answer };
  if (answer.kind === 'not_applicable') {
    return expected.network === 'mainnet'
      ? {
          kind: 'refused',
          refusal: { kind: 'refused', status: 200, code: 'funding_check_unavailable', transaction: answer.transaction },
        }
      : { kind: 'unbound' };
  }
  const checked = checkPermit(answer.permit, expected);
  if (!checked) {
    return { kind: 'refused', refusal: { kind: 'refused', status: 200, code: PERMIT_MISMATCH_CODE } };
  }
  return { kind: 'bound', memo: permitMemo(checked), timeoutHeight: checked.timeoutHeight };
}

/** Thrown by hooks/useOfframp when the permit was refused or unusable: NOTHING was signed. */
export class FundingRefusedError extends Error {
  readonly refusal: FundingRefusal;

  constructor(refusal: FundingRefusal) {
    super(`The withdrawal service did not allow this transfer (${refusal.code}); nothing was signed`);
    Object.setPrototypeOf(this, FundingRefusedError.prototype);
    this.name = 'FundingRefusedError';
    this.refusal = refusal;
  }
}

// --- Customer copy (Jambo's own words; the worker's `message` is never shown) ---

export const FUNDING_ALREADY_FUNDED_MESSAGE = 'This withdrawal is already on its way.';
export const FUNDING_UNCLEAR_MESSAGE =
  'A transfer may already have been sent for this withdrawal. We’re checking it. Please don’t send again; message support if it isn’t resolved soon.';
export const FUNDING_CLOSED_MESSAGE =
  'This withdrawal has closed, so nothing was sent. Your USDC is still in your wallet. Please start a new withdrawal.';
export const FUNDING_CANNOT_FINISH_MESSAGE =
  'This withdrawal can’t be finished here, so nothing was sent. Your USDC is still in your wallet. Please start a new withdrawal.';
export const FUNDING_CHECK_UNAVAILABLE_MESSAGE =
  'We couldn’t check this withdrawal just now. Nothing was sent. Try again in a moment.';
export const FUNDING_UNSUPPORTED_ACCOUNT_MESSAGE =
  'This account can’t send withdrawals from here. Nothing was sent. Your USDC is still in your wallet.';
export const FUNDING_TOO_SLOW_MESSAGE =
  'That took a little too long, so nothing was sent. Your USDC is still in your wallet. Please try again.';
export const FUNDING_NOT_PREPARED_MESSAGE =
  'We couldn’t prepare your transfer, so nothing was sent. Your USDC is safe in your wallet. Please try again.';
export const FUNDING_RATE_LIMITED_MESSAGE =
  'Too many attempts at once. Nothing was sent. Please try again in a minute.';
/** "Complete" found the withdrawal past waiting for its transfer (its status moved on). */
/** `/fund` answered 400 (bad body, unknown row, not this account's row): nothing was sent. */
export const FUNDING_BAD_REQUEST_MESSAGE = 'This withdrawal can’t be finished from here. Check “Your withdrawals”.';
/** The worker did not accept this session (401), as for every other call: sign in again. */
export const SESSION_ENDED_MESSAGE = 'Your session has ended. Please sign in again — nothing was sent.';
export const FUNDING_MOVED_ON_MESSAGE =
  'This withdrawal is no longer waiting for a transfer, so nothing was sent. Its status above shows where it is.';

export function fundingInProgressMessage(retryAfterSec: number | undefined): string {
  const minutes = Math.max(1, Math.ceil((retryAfterSec ?? 60) / 60));
  // True whether another screen holds the permit or this one's own earlier attempt does (an answer
  // that was lost after the worker granted it, a signature that failed before it was made, a tx
  // refused for its height): the worker cannot tell them apart.
  return `This withdrawal is still being finished. Try again in about ${minutes} minute${
    minutes === 1 ? '' : 's'
  }. Nothing was sent from this screen.`;
}

/** The waits the contract gives when the body carries none (the worker always sends one). */
const DEFAULT_WAIT_SEC: Record<string, number> = {
  funding_in_progress: 180,
  funding_check_unavailable: 5,
  verification_unavailable: 10,
  rate_limited: 60,
};

/** What a refusal means for the person: the line to show, whether trying again is the next step
 *  (and after how long), and whether the row should be shown as it is now (already funded). */
export interface FundingRefusalView {
  message: string;
  /** Trying "Complete" again is the next step. */
  retry: boolean;
  /** Seconds before trying again is worth it (0 = now). */
  retryAfterSec: number;
}

export function fundingRefusalView(
  refusal: Pick<FundingRefusal, 'code' | 'reason' | 'retryAfterSec' | 'status'>,
): FundingRefusalView {
  const wait = (code: string) => Math.max(0, Math.ceil(refusal.retryAfterSec ?? DEFAULT_WAIT_SEC[code] ?? 0));
  switch (refusal.code) {
    case 'already_funded':
      return { message: FUNDING_ALREADY_FUNDED_MESSAGE, retry: false, retryAfterSec: 0 };
    case 'funding_in_progress':
      return {
        message: fundingInProgressMessage(wait('funding_in_progress')),
        retry: true,
        retryAfterSec: wait('funding_in_progress'),
      };
    case 'funding_unclear':
      return { message: FUNDING_UNCLEAR_MESSAGE, retry: false, retryAfterSec: 0 };
    case 'not_fundable':
      return {
        message:
          refusal.reason === 'legacy' || refusal.reason === 'no_deposit_address'
            ? FUNDING_CANNOT_FINISH_MESSAGE
            : FUNDING_CLOSED_MESSAGE,
        retry: false,
        retryAfterSec: 0,
      };
    case 'unsupported_account':
      return { message: FUNDING_UNSUPPORTED_ACCOUNT_MESSAGE, retry: false, retryAfterSec: 0 };
    case TIMEOUT_HEIGHT_CODE:
      return { message: FUNDING_TOO_SLOW_MESSAGE, retry: true, retryAfterSec: 0 };
    case PERMIT_MISMATCH_CODE:
      return { message: FUNDING_NOT_PREPARED_MESSAGE, retry: true, retryAfterSec: 0 };
    case 'rate_limited':
      return { message: FUNDING_RATE_LIMITED_MESSAGE, retry: true, retryAfterSec: wait('rate_limited') };
    case 'bad_request':
      return { message: FUNDING_BAD_REQUEST_MESSAGE, retry: false, retryAfterSec: 0 };
    case 'unauthorized':
      return { message: SESSION_ENDED_MESSAGE, retry: false, retryAfterSec: 0 };
    case 'funding_check_unavailable':
    case 'verification_unavailable':
      return { message: FUNDING_CHECK_UNAVAILABLE_MESSAGE, retry: true, retryAfterSec: wait(refusal.code) };
    default:
      // Anything else (an unknown code): nothing was signed. A 400 / 401 that carried a code of
      // its own reads as the status says; everything else: try again.
      if (refusal.status === 400) return { message: FUNDING_BAD_REQUEST_MESSAGE, retry: false, retryAfterSec: 0 };
      if (refusal.status === 401) return { message: SESSION_ENDED_MESSAGE, retry: false, retryAfterSec: 0 };
      if (refusal.status === 429) {
        return { message: FUNDING_RATE_LIMITED_MESSAGE, retry: true, retryAfterSec: wait('rate_limited') };
      }
      return {
        message: FUNDING_CHECK_UNAVAILABLE_MESSAGE,
        retry: true,
        retryAfterSec: wait('funding_check_unavailable'),
      };
  }
}

// --- The chain refused the tx because its timeout height had passed (SDK code 30) ---

const TX_TIMEOUT_HEIGHT_RE = /tx timeout height/i;

/**
 * The chain refused a transaction because its `TxBody.timeout_height` had passed (cosmos-sdk
 * `ErrTxTimeoutHeight`, codespace `sdk`, code 30, "tx timeout height"; raised by the ante
 * handler's TxTimeoutHeightDecorator in simulation and at CheckTx). Only for a failure that the
 * signer says did not go out (`stage` not `maybe_sent`): nothing was sent.
 */
export function isTimeoutHeightRefusal(err: unknown): boolean {
  if (!(err instanceof SignBroadcastError) || err.stage === 'maybe_sent') return false;
  // cosmjs `BroadcastTxError` (CheckTx) carries `code` / `codespace` / `log`; the signer's
  // `SimulationRejectedError` carries the chain's text as `chainLog`.
  const original = err.original as {
    code?: unknown;
    codespace?: unknown;
    log?: unknown;
    message?: unknown;
    chainLog?: unknown;
  } | null;
  if (original && original.code === 30 && original.codespace === 'sdk') return true;
  const texts = [err.message, original?.message, original?.log, original?.chainLog];
  return texts.some((t) => typeof t === 'string' && TX_TIMEOUT_HEIGHT_RE.test(t));
}

// --- Rows: may a funding transfer still go to this withdrawal? ---

/**
 * Why a withdrawal must NOT get a funding transfer from this device, from a row of the worker; null
 * when it may (the worker's `/fund` still decides — this is only the first line):
 *  - `recorded`: the worker holds its transfer (`skip_tx_hash`, or `funding.state` `funded`);
 *  - `unclear`: a transfer that may be its own is being checked (`funding.state` `blocked`);
 *  - `moved_on`: it is past waiting for its transfer (a bridge status is set; `funding.state`
 *    `closed` or unknown; with `open` / `claimed` a status outside `FUNDABLE_STATUSES`; without
 *    a `funding` field — a worker without the permit — or with `not_applicable`, any status other
 *    than `created`, as before the permit).
 */
export type RowFundingBlock = 'recorded' | 'unclear' | 'moved_on';

export function rowFundingBlock(
  row: Pick<OfframpTransaction, 'status' | 'skip_tx_hash' | 'skip_status' | 'funding'>,
): RowFundingBlock | null {
  if (row.skip_tx_hash) return 'recorded';
  if (row.skip_status) return 'moved_on';
  const state = row.funding?.state;
  if (state === 'funded') return 'recorded';
  if (state === 'blocked') return 'unclear';
  if (state === 'open' || state === 'claimed') return FUNDABLE_STATUSES.has(row.status) ? null : 'moved_on';
  if (state === undefined || state === 'not_applicable') return row.status === 'created' ? null : 'moved_on';
  // `closed`, or a state this app does not know: fail closed.
  return 'moved_on';
}

/** Whether the history offers "Complete" for this row (screens/offramp): it waits for its
 *  transfer by `rowFundingBlock` and more than `FUNDING_EXPIRY_MARGIN_MS` are left. With
 *  `funding.state` the worker already turns a row `closed` 150 s before `expires_at`; the same 150 s
 *  here keeps "Complete" away from a row the worker would only refuse. The screen adds its own local
 *  conditions (a transfer signed on this device, a send under way, legacy USDC). */
export function completeOffered(
  row: Pick<
    OfframpTransaction,
    'status' | 'skip_tx_hash' | 'skip_status' | 'funding' | 'expires_at' | 'deposit_address'
  >,
  nowMs: number,
): boolean {
  if (rowFundingBlock(row) !== null) return false;
  if (!row.deposit_address) return false;
  return row.expires_at != null && row.expires_at * 1000 - nowMs > FUNDING_EXPIRY_MARGIN_MS;
}

/** The history's status word for a row that waits for the person's transfer, or for one whose
 *  transfer is being checked; null to use the payout status as before. An unfunded
 *  `pending_settlement` / `pending_approval` row reads as waiting for the transfer. */
export function fundingStatusLabel(
  row: Pick<OfframpTransaction, 'status' | 'skip_tx_hash' | 'funding'>,
): string | null {
  if (row.skip_tx_hash) return null;
  const state = row.funding?.state;
  if (state === 'blocked') return 'Being checked';
  if ((state === 'open' || state === 'claimed') && FUNDABLE_STATUSES.has(row.status))
    return 'Waiting for your transfer';
  return null;
}
