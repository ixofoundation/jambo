/**
 * One claim per press of Submit, also when a broadcast could not be confirmed.
 *
 * A claim's id is the CID the claims service gives the signed credential. Signing again makes a new
 * credential (new `issuanceDate`), so a new id: sending that while the first one may still land would
 * make two claims. So before anything is broadcast, the submission is remembered (`PendingClaim`), and
 * the next Submit (or the next time the form opens) first finds out what happened to it:
 *
 *  - it is on chain (the claim, read from chain state, by id): done, nothing is sent;
 *  - it certainly is not, and the answers are the same: send the SAME claim id again. The chain
 *    refuses a second claim with one id (ixo claims `ErrClaimDuplicate`, code 1105), so this can
 *    never make two;
 *  - it may still arrive (sent, not seen in a block) and the answers are the same: the same again;
 *  - it certainly did not land and the answers were changed: forget it, sign the new answers;
 *  - it may still arrive and the answers were changed: wait (never send the old answers unasked,
 *    never make a second claim);
 *  - the check itself fails (offline): say so; never fall through to a new claim.
 *
 * The record lives in its own localStorage key per collection, not inside the persisted Redux
 * draft: redux-persist writes the whole saved state from every tab, so another open tab would erase
 * it, and its writes are not done before the broadcast. It holds ids, hashes and a fingerprint of the
 * answers only, and is cleared with the draft (sent, discarded) and on sign-out
 * (lib/session/signOutClear `CLAIM_PENDING_KEY_PREFIX`).
 */
import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';
import { QueryClaimRequest, QueryClaimResponse } from '@ixo/impactxclient-sdk/codegen/ixo/claims/v1beta1/query';
import { QueryAccountRequest, QueryAccountResponse } from '@ixo/impactxclient-sdk/codegen/cosmos/auth/v1beta1/query';
import { BaseAccount } from '@ixo/impactxclient-sdk/codegen/cosmos/auth/v1beta1/auth';
import { fromBase64, toHex } from '@cosmjs/encoding';

import { CHAIN_ID, CHAIN_RPC_URL } from '@constants/common';
import type { BroadcastStage } from 'lib/authHub/signBroadcastError';
import type { IxoTxLookup } from '@utils/ixoTxLookup';

// ---------------------------------------------------------------- user texts

export const CLAIM_CHECKING_LABEL = 'Checking your last claim...';
/** Sent, but not seen in a block in time. */
export const CLAIM_NOT_CONFIRMED =
  'Your claim was sent but isn’t confirmed yet. Tap “Try again” to check — it won’t be sent twice.';
/** The form opens with a claim that may still arrive. */
export const CLAIM_NOT_CONFIRMED_ON_OPEN =
  'Your last claim isn’t confirmed yet. Tap Submit to check — it won’t be sent twice.';
export const CLAIM_CHECK_FAILED = 'We couldn’t check your last claim. Check your connection and try again.';
/** Answers were changed while the earlier claim may still arrive. */
export const CLAIM_WAIT_EARLIER = 'Your earlier claim may still go through. Please try again in a minute.';
export const CLAIM_ALREADY_SUBMITTED = 'Your claim was already submitted.';
export const CLAIM_ALREADY_SUBMITTED_EARLIER = 'Your claim was already submitted with your earlier answers.';
/** Changed answers, the earlier claim has not arrived after a while: offered as a choice. */
export const CLAIM_OFFER_RESEND_TITLE = 'Your earlier claim hasn’t arrived';
export const CLAIM_OFFER_RESEND =
  'Send your earlier answers again to finish it? Your changes won’t be sent. You can make a new claim afterwards.';
export const CLAIM_OFFER_RESEND_BUTTON = 'Send earlier answers';
export const CLAIM_SENT_EARLIER = 'Your claim was sent with your earlier answers.';

// ---------------------------------------------------------------- the record

export interface PendingClaim {
  v: 1;
  /** On-chain claim id = CID of the signed credential in the claims service. */
  claimId: string;
  collectionId: string;
  /** The submitting account. */
  address: string;
  /** Chain id the claim is sent to. */
  network: string;
  /** `answersFingerprint` of the answers that were signed. */
  answersHash: string;
  /** Broadcasts that may have reached the chain (hash known before broadcast). */
  txHashes: string[];
  /** Sub-claims: the base claim, and whether the worker linkage was registered. */
  parentClaimId?: string;
  parentCollectionId?: string;
  linked?: boolean;
  /**
   * The highest account sequence the sends were signed with. A send can only land while the chain's
   * sequence for the account is at its own: once the chain is past this one and the claim is not there,
   * none of them can land. Absent when a send's sequence is not known (older records): never certain then.
   */
  sequence?: number;
  sequenceUnknown?: boolean;
  /** When the last send was signed. */
  lastSentAt?: number;
  /** The draft this was submitted from (claimDraftsSlice `draftId`), for other tabs. */
  draftId?: string;
  createdAt: number;
}

/** Keep in step with lib/session/signOutClear CLAIM_PENDING_KEY_PREFIX (a test checks it). */
const KEY_PREFIX = 'jambo_claim_pending:';

function store(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

function isPendingClaim(x: any): x is PendingClaim {
  return (
    !!x &&
    x.v === 1 &&
    typeof x.claimId === 'string' &&
    x.claimId !== '' &&
    typeof x.collectionId === 'string' &&
    typeof x.address === 'string' &&
    typeof x.network === 'string' &&
    typeof x.answersHash === 'string' &&
    Array.isArray(x.txHashes) &&
    x.txHashes.every((h: unknown) => typeof h === 'string')
  );
}

/**
 * The pending submission of this account for this collection, read fresh from storage (so a
 * submission started in another tab is seen too). A record of another account or network is not
 * this person's claim on this chain: it is removed.
 */
export function loadPendingClaim(collectionId: string, address: string): PendingClaim | null {
  const s = store();
  if (!s || !collectionId || !address) return null;
  let raw: string | null = null;
  try {
    raw = s.getItem(KEY_PREFIX + collectionId);
  } catch {
    return null;
  }
  if (!raw) return null;
  let rec: unknown;
  try {
    rec = JSON.parse(raw);
  } catch {
    rec = null;
  }
  if (
    !isPendingClaim(rec) ||
    rec.collectionId !== collectionId ||
    rec.address !== address ||
    rec.network !== CHAIN_ID
  ) {
    clearPendingClaim(collectionId);
    return null;
  }
  return rec;
}

/** Throws when it cannot be saved: the caller must then not broadcast. */
export function savePendingClaim(rec: PendingClaim): void {
  const s = store();
  if (!s) throw new Error('Could not save the claim on this device');
  s.setItem(KEY_PREFIX + rec.collectionId, JSON.stringify(rec));
}

export function clearPendingClaim(collectionId: string): void {
  try {
    store()?.removeItem(KEY_PREFIX + collectionId);
  } catch {
    // best effort, as the other per-account caches
  }
}

// ---------------------------------------------------------------- submitted drafts (other tabs)

/**
 * Drafts whose claim is on chain, per collection, so that another tab holding the same draft says
 * "already submitted" instead of sending it again. Keyed by the draft's id: a claim started afresh
 * has a new id, so separate claims in one collection still work in every tab. Same prefix as the
 * pending records, so sign-out clears it too.
 */
interface SubmittedDraft {
  address: string;
  draftId: string;
  claimId: string;
  at: number;
}
const DONE_MAX = 20;
const DONE_MAX_AGE_MS = 30 * 24 * 3600 * 1000;

export function submittedDraftsKey(collectionId: string): string {
  return `${KEY_PREFIX}${collectionId}:done`;
}

function readSubmitted(collectionId: string): SubmittedDraft[] {
  try {
    const list = JSON.parse(store()?.getItem(submittedDraftsKey(collectionId)) || '[]');
    return Array.isArray(list) ? list.filter((e) => e && typeof e.draftId === 'string') : [];
  } catch {
    return [];
  }
}

export function markDraftSubmitted(
  collectionId: string,
  address: string,
  draftId: string | undefined,
  claimId: string,
  now: number = Date.now(),
): void {
  if (!draftId) return;
  const list = readSubmitted(collectionId).filter((e) => e.draftId !== draftId && now - e.at < DONE_MAX_AGE_MS);
  list.push({ address, draftId, claimId, at: now });
  try {
    store()?.setItem(submittedDraftsKey(collectionId), JSON.stringify(list.slice(-DONE_MAX)));
  } catch {
    // best effort: without it another tab checks the chain as before
  }
}

/** The claim id when this account's draft was already submitted (in this or another tab). */
export function submittedClaimOf(collectionId: string, address: string, draftId: string | undefined): string | null {
  if (!draftId) return null;
  return readSubmitted(collectionId).find((e) => e.draftId === draftId && e.address === address)?.claimId ?? null;
}

// ---------------------------------------------------------------- answers

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = stable(v);
    }
    return out;
  }
  return value;
}

/** Same answers (in any key order) give the same fingerprint; any changed answer a different one. */
export function answersFingerprint(answers: Record<string, unknown>): string {
  return bytesToHex(sha256(utf8ToBytes(JSON.stringify(stable(answers ?? {})))));
}

// ---------------------------------------------------------------- what the chain says

/** Same limit as the tx lookup (utils/ixoTxLookup, PRE_SIGN_TIMEOUT_MS). */
const CHECK_TIMEOUT_MS = 15_000;

/** A local timeout: utils/fetchTimeout would add its Error subclass to the claim form's first load. */
function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms / 1000}s`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export type ChainClaim =
  | { found: false; height?: number }
  | { found: true; agentAddress: string; collectionId: string; height?: number };

let nextId = 1;
/** One `abci_query` with the height it was answered at (lib/chain/query's helper drops the height). */
async function abciAt(
  rpcUrl: string,
  path: string,
  data: Uint8Array,
): Promise<{ code: number; log: string; value: Uint8Array; height: number }> {
  const response = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: nextId++,
      method: 'abci_query',
      params: { path, data: toHex(data), prove: false },
    }),
  });
  if (!response.ok) throw new Error(`Bad status on response: ${response.status}`);
  const answer = (await response.json())?.result?.response;
  const height = Number(answer?.height);
  if (!answer || typeof answer !== 'object' || !Number.isFinite(height) || height <= 0) {
    throw new Error('Invalid abci_query response');
  }
  return {
    code: Number(answer.code) || 0,
    log: String(answer.log ?? ''),
    value: fromBase64(answer.value ?? ''),
    height,
  };
}

/**
 * The claim by id, from chain state (not the indexer, which can lag), with the height it was read at.
 * `null` = the chain could not be asked. A missing claim is answered by the chain as `claim not found`
 * (code 6 "unknown request" on the current chain, which wraps the claims module's 1100).
 */
export async function readChainClaim(claimId: string, rpcUrl: string = CHAIN_RPC_URL): Promise<ChainClaim | null> {
  try {
    const a = await within(
      abciAt(rpcUrl, '/ixo.claims.v1beta1.Query/Claim', QueryClaimRequest.encode({ id: claimId }).finish()),
      CHECK_TIMEOUT_MS,
    );
    if (a.code)
      return (a.code === 6 || a.code === 1100) && /claim not found/.test(a.log)
        ? { found: false, height: a.height }
        : null;
    const claim = QueryClaimResponse.decode(a.value).claim;
    if (!claim || claim.claimId !== claimId) return null;
    return { found: true, agentAddress: claim.agentAddress, collectionId: claim.collectionId, height: a.height };
  } catch {
    return null;
  }
}

/** The account's sequence on chain and the height it was read at; `null` = unknown. */
export async function readAccountSequence(
  address: string,
  rpcUrl: string = CHAIN_RPC_URL,
): Promise<{ sequence: number; height: number } | null> {
  try {
    const a = await within(
      abciAt(rpcUrl, '/cosmos.auth.v1beta1.Query/Account', QueryAccountRequest.encode({ address }).finish()),
      CHECK_TIMEOUT_MS,
    );
    if (a.code) return null;
    const any = QueryAccountResponse.decode(a.value).account;
    if (any?.typeUrl !== '/cosmos.auth.v1beta1.BaseAccount') return null;
    const sequence = Number(BaseAccount.decode(any.value).sequence?.toString());
    return Number.isSafeInteger(sequence) ? { sequence, height: a.height } : null;
  } catch {
    return null;
  }
}

/** Loaded on use: the tx lookup brings the cosmjs query client, needed only after an unconfirmed send. */
async function lookupTx(txHash: string): Promise<IxoTxLookup> {
  try {
    const { lookupIxoTx } = await import('@utils/ixoTxLookup');
    return await lookupIxoTx(txHash);
  } catch {
    return null;
  }
}

export type PendingOutcome =
  /** On chain, and it is this person's claim in this collection. */
  | 'landed'
  /** Certainly not on chain and nothing can still arrive (never sent, or failed in its block). */
  | 'not_landed'
  /** Sent, not on chain yet: may still arrive. */
  | 'unknown'
  /** Could not be checked (offline, RPC down), or the answers disagree. */
  | 'unavailable';

export interface CheckDeps {
  lookupTx: (txHash: string) => Promise<IxoTxLookup>;
  readClaim: (claimId: string) => Promise<ChainClaim | null>;
  readSequence: (address: string) => Promise<{ sequence: number; height: number } | null>;
}

export const defaultCheckDeps: CheckDeps = {
  lookupTx,
  readClaim: (id) => readChainClaim(id),
  readSequence: (address) => readAccountSequence(address),
};

function ours(claim: ChainClaim, rec: PendingClaim): boolean {
  return claim.found && claim.agentAddress === rec.address && claim.collectionId === rec.collectionId;
}

/**
 * What happened to a pending submission. Read in this order: the account sequence, the transactions,
 * then the claim, so a claim from anything seen earlier is in the state read last. A sequence past the
 * one the sends were signed with proves they can never land, but only with the claim read at the same
 * height or later (a node that lags behind gives no proof).
 */
export async function checkPendingClaim(
  rec: PendingClaim,
  deps: CheckDeps = defaultCheckDeps,
): Promise<PendingOutcome> {
  const seq = rec.sequence !== undefined && !rec.sequenceUnknown ? await deps.readSequence(rec.address) : null;
  const lookups = await Promise.all(rec.txHashes.map((h) => deps.lookupTx(h)));
  const claim = await deps.readClaim(rec.claimId);
  if (!claim) return 'unavailable';
  // A claim id is the CID of a credential this person signed: another owner cannot have it. If the
  // chain says otherwise, nothing here is safe to do.
  if (claim.found) return ours(claim, rec) ? 'landed' : 'unavailable';
  if (lookups.some((l) => l === null)) return 'unavailable';
  // Succeeded in its block but no claim: the answers disagree; check again rather than guess.
  if (lookups.some((l) => l?.found && l.code === 0)) return 'unavailable';
  // The chain's sequence moved past every send and the claim is not there at that height or later.
  if (
    seq &&
    rec.sequence !== undefined &&
    seq.sequence > rec.sequence &&
    claim.height !== undefined &&
    claim.height >= seq.height
  ) {
    return 'not_landed';
  }
  // Every send failed in its block (or none was ever sent).
  if (lookups.every((l) => l?.found)) return 'not_landed';
  return 'unknown';
}

export type NextStep = 'done' | 'resend' | 'sign_new' | 'wait' | 'offer_resend' | 'check_failed';

/** After this long without an answer, changed answers get the choice to send the earlier ones again. */
export const OFFER_RESEND_AFTER_MS = 60_000;

/**
 * `waited`: the last send is at least OFFER_RESEND_AFTER_MS old. `resendEarlier`: the person chose to
 * send the earlier answers again (same claim id), which settles it: it lands, or the sequence moves on.
 */
export function nextStep(
  outcome: PendingOutcome,
  answersChanged: boolean,
  opts: { waited?: boolean; resendEarlier?: boolean } = {},
): NextStep {
  switch (outcome) {
    case 'landed':
      return 'done';
    case 'not_landed':
      return answersChanged ? 'sign_new' : 'resend';
    case 'unknown':
      if (!answersChanged || opts.resendEarlier) return 'resend';
      return opts.waited ? 'offer_resend' : 'wait';
    default:
      return 'check_failed';
  }
}

/**
 * The chain's refusal of a second claim with the same id, exactly: failed in its block with the
 * claims module's `ErrClaimDuplicate` (code 1105, "claim with id already exists") for this id.
 * Seen on the chain as `Code: 1105; Raw log: failed to execute message; … : id <claimId>: claim with
 * id already exists` (the probe in reports/2026-12-16-jambo-slim/results/double-claim.md).
 * The signer simulates first, so the refusal normally comes from the simulation: the same text,
 * wrapped by the node in its own code.
 */
export function isClaimDuplicateError(err: unknown, claimId: string): boolean {
  const simulated = simulationRefusal(err);
  if (simulated !== null) return simulated.includes(`id ${claimId}: claim with id already exists`);
  if (!isSignBroadcastError(err) || err.stage !== 'failed_on_chain') return false;
  const message = err.message;
  return /\bCode: 1105;/.test(message) && message.includes(`id ${claimId}: claim with id already exists`);
}

/** CheckTx refused the resend because an earlier send of this account is still waiting in the mempool. */
function isSequenceMismatch(err: unknown): boolean {
  return (
    isSignBroadcastError(err) &&
    err.stage === 'not_sent' &&
    /account sequence mismatch/i.test(simulationRefusal(err) ?? err.message)
  );
}

/**
 * The chain's own text when it refused the transaction in the simulation, before anything was
 * signed (`SimulationRejectedError` in lib/authHub/signAndBroadcast, by name for the same reason as
 * `SignBroadcastErrorLike`), else null.
 */
function simulationRefusal(err: unknown): string | null {
  if (!isSignBroadcastError(err) || err.stage !== 'not_sent') return null;
  const original = (err as { original?: unknown }).original as
    | { name?: unknown; chainLog?: unknown }
    | null
    | undefined;
  return original?.name === 'SimulationRejectedError' ? String(original.chainLog ?? '') : null;
}

// ---------------------------------------------------------------- one submission

/**
 * A `SignBroadcastError` (lib/authHub/signBroadcastError), recognised by its name and stage rather than
 * `instanceof`: importing the class would bring the transpiled Error-subclass helpers into the claim
 * form's first load for one check.
 */
type SignBroadcastErrorLike = Error & { stage: BroadcastStage; txHash: string | null };
const STAGES: readonly string[] = ['not_sent', 'failed_on_chain', 'maybe_sent'];
function isSignBroadcastError(err: unknown): err is SignBroadcastErrorLike {
  return err instanceof Error && err.name === 'SignBroadcastError' && STAGES.includes((err as any).stage);
}

export type ClaimNoticeKind = 'not_confirmed' | 'check_failed' | 'wait' | 'offer_resend';
/** A failure the person is told about in plain words (`message`); `original` is the underlying error, if any. */
export type ClaimSubmitNotice = Error & { kind: ClaimNoticeKind; original?: unknown };

function notice(kind: ClaimNoticeKind, original?: unknown): ClaimSubmitNotice {
  const message =
    kind === 'not_confirmed'
      ? CLAIM_NOT_CONFIRMED
      : kind === 'wait'
      ? CLAIM_WAIT_EARLIER
      : kind === 'offer_resend'
      ? CLAIM_OFFER_RESEND
      : CLAIM_CHECK_FAILED;
  return Object.assign(new Error(message), { name: 'ClaimSubmitNotice', kind, original });
}

export function isClaimSubmitNotice(err: unknown): err is ClaimSubmitNotice {
  return err instanceof Error && err.name === 'ClaimSubmitNotice';
}

export interface NewClaim {
  claimId: string;
  parentClaimId?: string;
  parentCollectionId?: string;
}

export interface SubmitClaimInput {
  collectionId: string;
  address: string;
  /** `answersFingerprint` of the answers on screen. */
  answersHash: string;
  /** Signs the answers and saves the credential in the claims service; only called for a new claim. */
  newClaim: () => Promise<NewClaim>;
  /** Registers a sub-claim with its base claim (true = registered). */
  link?: (rec: PendingClaim) => Promise<boolean>;
  /** Broadcasts MsgSubmitClaim for `claimId`; `onSigned` gets the hash before broadcast (onSign options). */
  broadcast: (claimId: string, onSigned: (txHash: string, signed?: { sequence: number }) => void) => Promise<unknown>;
  /** The draft being submitted (claimDraftsSlice `draftId`): checked against other tabs' submissions. */
  draftId?: string;
  /** The person chose to send the earlier answers again (after `offer_resend`). */
  resendEarlier?: boolean;
  /** Called before the pending submission is checked (to show "Checking..."). */
  onChecking?: () => void;
  deps?: Partial<CheckDeps> & {
    load?: typeof loadPendingClaim;
    save?: typeof savePendingClaim;
    clear?: typeof clearPendingClaim;
    now?: () => number;
  };
}

export interface SubmitClaimResult {
  claimId: string;
  /** It was already on chain: nothing new was sent. */
  already: boolean;
  /** The answers on screen differ from the ones in that claim. */
  answersChanged: boolean;
  parentClaimId?: string;
  /** Another tab had already submitted this draft. */
  otherTab?: boolean;
}

export async function submitClaimOnce(input: SubmitClaimInput): Promise<SubmitClaimResult> {
  const { collectionId, address, answersHash } = input;
  const d = input.deps ?? {};
  const checkDeps: CheckDeps = {
    lookupTx: d.lookupTx ?? defaultCheckDeps.lookupTx,
    readClaim: d.readClaim ?? defaultCheckDeps.readClaim,
    readSequence: d.readSequence ?? defaultCheckDeps.readSequence,
  };
  const load = d.load ?? loadPendingClaim;
  const save = d.save ?? savePendingClaim;
  const clear = d.clear ?? clearPendingClaim;
  const now = d.now ?? Date.now;

  // Another tab already submitted this very draft (checked at the moment of submitting).
  const doneElsewhere = submittedClaimOf(collectionId, address, input.draftId);
  if (doneElsewhere) return { claimId: doneElsewhere, already: true, answersChanged: false, otherTab: true };
  const finish = (r: SubmitClaimResult): SubmitClaimResult => {
    clear(collectionId);
    markDraftSubmitted(collectionId, address, input.draftId, r.claimId, now());
    return r;
  };

  let rec = load(collectionId, address);
  const resend = !!rec;
  let earlierAnswers = false;
  if (rec) {
    input.onChecking?.();
    const answersChanged = rec.answersHash !== answersHash;
    const waited = now() - (rec.lastSentAt ?? rec.createdAt) >= OFFER_RESEND_AFTER_MS;
    const step = nextStep(await checkPendingClaim(rec, checkDeps), answersChanged, {
      waited,
      resendEarlier: input.resendEarlier,
    });
    if (step === 'done') {
      return finish({ claimId: rec.claimId, already: true, answersChanged, parentClaimId: rec.parentClaimId });
    }
    if (step === 'check_failed') throw notice('check_failed');
    if (step === 'wait') throw notice('wait');
    if (step === 'offer_resend') throw notice('offer_resend');
    earlierAnswers = step === 'resend' && answersChanged;
    if (step === 'sign_new') {
      clear(collectionId);
      rec = null;
    }
  }

  if (!rec) {
    const created = await input.newClaim();
    rec = {
      v: 1,
      claimId: created.claimId,
      collectionId,
      address,
      network: CHAIN_ID,
      answersHash,
      txHashes: [],
      ...(input.draftId ? { draftId: input.draftId } : {}),
      ...(created.parentClaimId && created.parentCollectionId
        ? { parentClaimId: created.parentClaimId, parentCollectionId: created.parentCollectionId, linked: false }
        : {}),
      createdAt: now(),
    };
    // Before anything is broadcast. If it cannot be saved, nothing is sent.
    save(rec);
  }

  if (input.link && rec.parentClaimId && rec.parentCollectionId && !rec.linked) {
    if (await input.link(rec)) {
      rec = { ...rec, linked: true };
      save(rec);
    }
  }

  const sent: PendingClaim = rec;
  let current: PendingClaim = rec;
  try {
    await input.broadcast(sent.claimId, (txHash, signed) => {
      const known = typeof signed?.sequence === 'number' && !current.sequenceUnknown;
      current = {
        ...current,
        txHashes: current.txHashes.includes(txHash) ? current.txHashes : [...current.txHashes, txHash],
        sequence: known ? Math.max(current.sequence ?? -1, signed!.sequence) : undefined,
        sequenceUnknown: !known,
        lastSentAt: now(),
      };
      // Inside the signer, before broadcast: if this throws, nothing is broadcast (`not_sent`).
      save(current);
    });
  } catch (err) {
    if (isSignBroadcastError(err)) {
      // The chain refused it. If that is because a claim with this id is already there (the
      // duplicate error, or — on a resend — no authorization left because the first one used up the
      // person's quota), it counts only once the claim is confirmed on chain as this person's.
      const refused = err.stage === 'failed_on_chain' || simulationRefusal(err) !== null;
      if (refused && (isClaimDuplicateError(err, sent.claimId) || resend)) {
        const claim = await checkDeps.readClaim(sent.claimId);
        if (claim && ours(claim, current)) {
          return finish({
            claimId: sent.claimId,
            already: true,
            answersChanged: earlierAnswers,
            parentClaimId: sent.parentClaimId,
          });
        }
        if (isClaimDuplicateError(err, sent.claimId)) throw notice('check_failed', err);
      }
      if (err.stage === 'maybe_sent') throw notice('not_confirmed', err);
      // Never reached a block, or failed in it: that send can no longer create the claim.
      if (err.txHash) {
        const h = err.txHash;
        current = { ...current, txHashes: current.txHashes.filter((x) => x !== h) };
        try {
          save(current);
        } catch {
          // the record still lists a hash the check will find failed or absent
        }
      }
      // A resend refused because the earlier send is still in the mempool: it is still on its way.
      if (resend && isSequenceMismatch(err) && current.txHashes.length > 0) throw notice('not_confirmed', err);
    }
    throw err;
  }

  return finish({
    claimId: sent.claimId,
    already: false,
    answersChanged: earlierAnswers,
    parentClaimId: sent.parentClaimId,
  });
}
