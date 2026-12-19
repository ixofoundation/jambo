import { useCallback, useEffect, useRef, useState } from 'react';
import { prefetchSigner } from 'lib/chain/prefetchSigner';
import { withReloadHeld } from 'lib/chunkRecovery';

import { DefaultChainNetwork } from '@constants/common';
import { INJECTIVE_USDC_DENOM } from '@constants/usdc';
import { OFFRAMP_DESTINATION } from '@constants/yellowcard';
import { useAuth } from '@hooks/useAuth';
import { SignBroadcastError } from 'lib/authHub/signBroadcastError';
import {
  completeChainAddresses,
  resolvePreSellChainAddresses,
  routeNeedsRecoveryAddresses,
} from 'lib/skip/chainAddresses';
import { BridgeBuildError, type BridgeRoute, buildBridgeTx, getBridgeRoute, trackTx } from 'lib/skip/skipBridge';
import {
  type DepositStore,
  type PendingDeposits,
  DEPOSIT_RETRY_BUDGET_MS,
  DEPOSIT_RETRY_EVERY_MS,
  classifyDepositError,
  loadPendingDeposits,
  savePendingDeposits,
  withDeposit,
  withoutDeposit,
} from 'lib/yellowcard/pendingDeposit';
import {
  type ResendBlock,
  fundingBlock,
  judgeTransfer,
  resendBlock,
  waitForTransfer,
} from 'lib/yellowcard/transferGuard';
import {
  FUNDING_ALREADY_FUNDED_MESSAGE,
  FUNDING_CANNOT_FINISH_MESSAGE,
  FUNDING_CLOSED_MESSAGE,
  FUNDING_MOVED_ON_MESSAGE,
  FUNDING_UNCLEAR_MESSAGE,
  type FundingRefusal,
  FundingRefusedError,
  TIMEOUT_HEIGHT_CODE,
  WITHDRAW_MEMO,
  fundingRefusalView,
  isTimeoutHeightRefusal,
  newFundingHolder,
  permitDecision,
} from 'lib/yellowcard/fundingPermit';
import { displayToBase } from '@utils/denomAmount';
import { lookupIxoTx } from '@utils/ixoTxLookup';
import { getWalletBalances } from '@utils/usdcBalance';
import {
  type CreateResult,
  type OfframpCustomer,
  type OfframpDestination,
  type OfframpTransaction,
  type QuoteResult,
  type RampApiErrorDetails,
  OFFRAMP_CREATE_IN_PROGRESS_CODE,
  OfframpCreateConnectionLostError,
  RampApiError,
  createOfframp,
  getBridgeReceiver,
  fetchOfframpConfig,
  fetchPaymentRecordPdf,
  getOfframp,
  listOfframps,
  notifyDeposit,
  quoteOfframp,
  rampApiErrorDetails,
  requestFundingPermit,
  type FundingAnswer,
} from 'lib/yellowcard/offrampClient';
import {
  OFFRAMP_ALREADY_UNDER_WAY,
  OFFRAMP_DEPOSIT_RECORDED_ELSEWHERE,
  OFFRAMP_DEPOSIT_UNCONFIRMED,
  OFFRAMP_NOT_THROUGH,
  isEarlierAttemptRefusal,
  isNetworkFailure,
  offrampDecisionView,
  offrampErrorMessage,
} from 'lib/yellowcard/offrampDecision';
import { mintOfframpBearer } from '@utils/ucanYellowcard';

const USDC_DECIMALS = 6;

/** Whole USDC → base units, exactly (decimal string math, no float multiply). The worker
 *  compares the chain amount with the stored send amount to the micro. */
function toMicro(amount: number): string {
  const exact = displayToBase(String(amount), USDC_DECIMALS);
  if (exact == null) throw new Error(`Unsupported withdrawal amount ${amount}`);
  return exact;
}

/** Browser storage, or null where it is unavailable (SSR, blocked site data). */
function browserStore(): DepositStore | null {
  try {
    return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

/** The ONE USDC every withdrawal bridges. Legacy USDC is upgraded first
 *  (hooks/useUsdcUpgrade), never withdrawn. */
const SOURCE_DENOM = INJECTIVE_USDC_DENOM;

/** A priced Skip route plus every address it needs except Base's (the YellowCard
 *  deposit address, known only once the sell exists). See lib/skip/chainAddresses:
 *  ixo + `1776` (the worker's refund wallet, from `GET /offramp/config`) + Base.
 *  Anything else throws. */
interface PreparedRoute {
  route: BridgeRoute;
  preSell: Record<string, string>;
}

/** What became of a signed transfer once the chain and the worker were asked. */
type TransferOutcome = 'recorded' | 'retry' | 'not_through' | 'never_sent' | 'refused' | 'elsewhere' | 'checking';

/** What "Complete" did: `sent` (a new transfer went out), `registered` (this browser's earlier
 *  transfer went through and was recorded), `checking` (an earlier transfer is not settled on
 *  chain yet: nothing new was sent), `in_progress` (the worker already holds a transfer, or the
 *  withdrawal moved on: nothing was sent), `busy` (a send or registration for it is under way). */
export type RetryResult = 'sent' | 'registered' | 'checking' | 'in_progress' | 'busy';

/** The fresh USDC read right before signing showed less than the transfer. The wording keeps
 *  "insufficient funds" so `offrampErrorMessage` gives the customer copy. */
class InsufficientUsdcError extends Error {
  constructor() {
    super('insufficient funds: the wallet holds less USDC than this withdrawal (read just before signing)');
    Object.setPrototypeOf(this, InsufficientUsdcError.prototype);
    this.name = 'InsufficientUsdcError';
  }
}

/** What the history shows under one withdrawal after "Complete" (or the first send) was refused
 *  or stopped: Jambo's own line, whether trying again is the next step, and from when (ms since
 *  epoch; null = now). Nothing was signed whenever one is set. */
export interface FundingNotice {
  message: string;
  retry: boolean;
  retryAt: number | null;
}

/** The line for a local "Complete" refusal (transferGuard `resendBlock`): nothing was sent. */
const RESEND_BLOCK_NOTICE: Record<ResendBlock, string> = {
  recorded: FUNDING_ALREADY_FUNDED_MESSAGE,
  unclear: FUNDING_UNCLEAR_MESSAGE,
  moved_on: FUNDING_MOVED_ON_MESSAGE,
  expiring: FUNDING_CLOSED_MESSAGE,
  no_address: FUNDING_CANNOT_FINISH_MESSAGE,
};

/** Added to the form's line when the FIRST send of a new withdrawal was stopped before signing
 *  and trying again is the next step: the withdrawal exists, so "Withdraw" again would start a
 *  second one; its "Complete" finishes this one. */
export const FUNDING_FINISH_FROM_LIST_NOTE = 'You can finish it from “Your withdrawals” below.';

/** In-flight stage of a withdrawal, for UI feedback. */
export type OfframpStage = 'idle' | 'authorizing' | 'creating' | 'bridging' | 'notifying' | 'submitted' | 'error';

export interface WithdrawParams {
  /** Whole USDC the user SENDS from ixo (bridged via Skip). The YC sell is
   *  created for the amount that ACTUALLY arrives, recomputed at withdraw time
   *  (the user may have waited after quoting). */
  amountUsdc: number;
  currency: string;
  /** Payout rail (bank|momo) — YC auto-routes to the best channel. */
  channelType: string;
  customer: OfframpCustomer;
  destination: OfframpDestination;
  /** The user's KYC SD-JWT presentation, when they hold one — the worker
   *  verifies it against our oracle and binds it to the caller's DID. Optional:
   *  below the worker's volume threshold no credential is needed; leave it
   *  undefined (never '') and the field is omitted from the request. */
  kycCredential?: string;
  /** TEMP (testnet): create the YC sell only — skip the Skip Go bridge + deposit
   *  notify (no USDC on testnet). The amount is used as-is (no bridge fee). */
  skipBridge?: boolean;
}

/** Preview combining BOTH legs: the Skip bridge (ixo→Base) fee and the YC
 *  quote, taken on the amount that actually ARRIVES after the bridge. */
export interface WithdrawalPreview {
  quote: QuoteResult;
  sendUsdc: number;
  bridgedUsdc: number;
  skipFeeUsd: number;
}

/**
 * YellowCard off-ramp orchestration for jambo. Uses the auth-hub session-key
 * signer (`useAuth().onSign`) for the single bridge transaction — jambo has
 * one signing path, so there's no passkey/SignX branching. Each worker call is
 * authorised with a freshly-minted UCAN invocation (no PIN prompt: the Ed25519
 * key is already in secure storage post-login).
 */
export default function useOfframp() {
  // This screen has a signing button: load the signer at idle, not on the first press.
  useEffect(() => prefetchSigner(), []);
  const { address, did, onSign } = useAuth();

  const [stage, setStage] = useState<OfframpStage>('idle');
  const [error, setError] = useState<string | null>(null);
  // Machine-readable side of `error` when the worker rejected the call (status,
  // `code` such as 'kyc_required' | 'expired' | …, and the copy-only threshold
  // fields). Null for non-worker failures (network, signing, bridge). Set and
  // cleared together with `error`.
  const [errorDetails, setErrorDetails] = useState<RampApiErrorDetails | null>(null);
  const [transactions, setTransactions] = useState<OfframpTransaction[]>([]);
  const [active, setActive] = useState<CreateResult | null>(null);
  const [bridgeRoute, setBridgeRoute] = useState<BridgeRoute | null>(null);
  // Transfers signed here but not yet recorded by the worker (lib/yellowcard/pendingDeposit),
  // keyed by off-ramp id — mirrored in storage BEFORE each broadcast.
  const [pendingDeposits, setPendingDepositsState] = useState<PendingDeposits>({});
  const pendingDepositsRef = useRef<PendingDeposits>({});
  // Records the worker would not confirm for 15 minutes in THIS visit (kept: the next visit retries).
  const [stalledDeposits, setStalledDeposits] = useState<Record<string, true>>({});
  // Per record, this visit: when it was last sent to the worker, and since when it keeps failing.
  const depositAttemptsRef = useRef<Record<string, { lastAt: number; failingSince: number | null }>>({});
  // Withdrawals with a send or a deposit registration under way, by off-ramp id. The ref is the
  // lock (checked and taken synchronously, so a second tap or a re-render cannot slip past it);
  // the state mirrors it so the screen can disable the buttons.
  const busyIdsRef = useRef<Set<string>>(new Set());
  const [busyIds, setBusyIds] = useState<Record<string, true>>({});
  // A new withdrawal (no off-ramp id yet) under way: a second "Withdraw" does nothing.
  const withdrawingRef = useRef(false);
  // Withdrawals whose own signed transfer the chain has not settled yet: never sent again,
  // shown as "checking your transfer" while the background check keeps asking.
  const [checking, setChecking] = useState<Record<string, true>>({});
  // Per withdrawal, why the last send / "Complete" signed nothing (the permit was refused, the
  // row moved on, the chain refused the tx for its height): shown under the row.
  const [fundingNotices, setFundingNotices] = useState<Record<string, FundingNotice>>({});
  const setFundingNotice = useCallback((id: string, notice: FundingNotice | null) => {
    setFundingNotices((s) => {
      if (!notice && !s[id]) return s;
      const next = { ...s };
      if (notice) next[id] = notice;
      else delete next[id];
      return next;
    });
  }, []);
  // Hashes the chain confirmed (code 0) this visit: registered again without asking the chain.
  const confirmedRef = useRef<Set<string>>(new Set());
  // Rows taken from a single-row answer (deposit registration, `GET /offramp/{id}`) are newer
  // than any list request started before them: `refreshTransactions` keeps them.
  const listGenRef = useRef(0);
  const rowGenRef = useRef<Record<string, number>>({});
  // The list as last rendered, for the check right before a new withdrawal is signed.
  const transactionsRef = useRef<OfframpTransaction[]>([]);
  useEffect(() => {
    transactionsRef.current = transactions;
  }, [transactions]);
  // One later read of the list when a `create_in_progress` wait ends (an earlier attempt still
  // being finished). Replaced by the next withdrawal; gone on unmount or an account change.
  const relistTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelRelist = useCallback(() => {
    if (relistTimerRef.current != null) clearTimeout(relistTimerRef.current);
    relistTimerRef.current = null;
  }, []);
  // Also when the signed-in account changes: a pending read belongs to the previous one.
  useEffect(() => cancelRelist, [cancelRelist, did, address]);

  const lockId = useCallback((id: string): boolean => {
    if (busyIdsRef.current.has(id)) return false;
    busyIdsRef.current.add(id);
    setBusyIds((s) => ({ ...s, [id]: true }));
    return true;
  }, []);
  const unlockId = useCallback((id: string) => {
    busyIdsRef.current.delete(id);
    setBusyIds((s) => {
      if (!s[id]) return s;
      const next = { ...s };
      delete next[id];
      return next;
    });
  }, []);
  const setCheckingFor = useCallback((id: string, on: boolean) => {
    setChecking((s) => {
      if (!!s[id] === on) return s;
      const next = { ...s };
      if (on) next[id] = true;
      else delete next[id];
      return next;
    });
  }, []);

  /** Put one row, as the worker just answered it, into the list (newest first when new). */
  const mergeTransaction = useCallback((row: OfframpTransaction) => {
    rowGenRef.current[row.id] = ++listGenRef.current;
    setTransactions((prev) => {
      const i = prev.findIndex((t) => t.id === row.id);
      if (i < 0) return [row, ...prev];
      const next = prev.slice();
      next[i] = row;
      return next;
    });
  }, []);

  const setPendingDeposits = useCallback(
    (next: PendingDeposits) => {
      pendingDepositsRef.current = next;
      setPendingDepositsState(next);
      if (address) savePendingDeposits(browserStore(), address, next);
    },
    [address],
  );

  useEffect(() => {
    const loaded = address ? loadPendingDeposits(browserStore(), address) : {};
    pendingDepositsRef.current = loaded;
    setPendingDepositsState(loaded);
  }, [address]);

  const mintBearer = useCallback(async (): Promise<string> => {
    if (!did) throw new Error('Not signed in');
    return mintOfframpBearer(did);
  }, [did]);

  const refreshTransactions = useCallback(async () => {
    const gen = ++listGenRef.current;
    const bearer = await mintBearer();
    const res = await listOfframps(bearer);
    // A row the worker answered on its own after this list was asked for is newer: keep it.
    setTransactions((prev) =>
      res.transactions.map((row) =>
        (rowGenRef.current[row.id] ?? 0) > gen ? prev.find((p) => p.id === row.id) ?? row : row,
      ),
    );
    return res.transactions;
  }, [mintBearer]);

  /** Read the list now and, when `laterMs` is given, once more after it: a withdrawal the app
   *  never saw an answer for may exist. Only the list is read; the create is never retried. */
  const relistNowAndAfter = useCallback(
    (laterMs: number | null) => {
      cancelRelist();
      void refreshTransactions().catch(() => undefined);
      if (laterMs == null) return;
      relistTimerRef.current = setTimeout(() => {
        relistTimerRef.current = null;
        void refreshTransactions().catch(() => undefined);
      }, laterMs);
    },
    [cancelRelist, refreshTransactions],
  );

  /** Forget this browser's record of a transfer — always together with a fresh look at the row,
   *  so the screen never decides on a list from before. */
  const dropPending = useCallback(
    (offrampId: string) => {
      setPendingDeposits(withoutDeposit(pendingDepositsRef.current, offrampId));
      setCheckingFor(offrampId, false);
      delete depositAttemptsRef.current[offrampId];
      void refreshTransactions().catch(() => undefined);
    },
    [setPendingDeposits, setCheckingFor, refreshTransactions],
  );

  /**
   * Tell the worker about a transfer the chain CONFIRMED (code 0) — `POST /offramp/{id}/deposit`.
   * Never called for a transfer that is unknown or failed on chain. Recorded → the row the worker
   * answers goes into the list before the record goes, then the list is read again; failed on
   * chain (worker's view) → the record goes; refused → kept as "couldn't confirm" (never re-sent);
   * not reachable / not indexed yet → kept and tried again later. Returns what happened.
   */
  const registerDeposit = useCallback(
    async (offrampId: string, txHash: string): Promise<TransferOutcome> => {
      const attempts = depositAttemptsRef.current;
      const now = Date.now();
      attempts[offrampId] = { lastAt: now, failingSince: attempts[offrampId]?.failingSince ?? null };
      try {
        const res = await notifyDeposit(
          offrampId,
          { skipTxHash: txHash, skipStatus: 'broadcast', sourceDenom: SOURCE_DENOM },
          await mintBearer(),
        );
        // The screen sees the recorded transfer in the same render the record goes.
        if (res?.transaction?.id === offrampId) mergeTransaction(res.transaction);
        dropPending(offrampId);
        return 'recorded';
      } catch (err) {
        const failure = classifyDepositError(err);
        console.warn('[offramp] deposit not recorded yet', err);
        if (failure.kind === 'tx_failed') {
          dropPending(offrampId);
          return 'not_through';
        }
        if (failure.kind === 'refused' || failure.kind === 'already_recorded') {
          const entry = pendingDepositsRef.current[offrampId];
          if (entry) setPendingDeposits(withDeposit(pendingDepositsRef.current, { ...entry, state: 'unconfirmed' }));
          setCheckingFor(offrampId, false);
          void refreshTransactions().catch(() => undefined);
          return failure.kind === 'refused' ? 'refused' : 'elsewhere';
        }
        const a = attempts[offrampId];
        if (a) a.failingSince = a.failingSince ?? now;
        return 'retry';
      }
    },
    [mintBearer, mergeTransaction, dropPending, setPendingDeposits, setCheckingFor, refreshTransactions],
  );

  /**
   * Settle a transfer this browser signed: ask the chain first, and only a confirmed success is
   * registered with the worker. Failed on chain / never sent → the record goes (the withdrawal
   * may then be sent again); not settled yet → kept, shown as "checking", asked again later.
   */
  const settleSigned = useCallback(
    async (offrampId: string, txHash: string, signedAt: number): Promise<TransferOutcome> => {
      const verdict = confirmedRef.current.has(txHash)
        ? 'success'
        : judgeTransfer(await lookupIxoTx(txHash), signedAt, Date.now());
      if (verdict === 'success') {
        confirmedRef.current.add(txHash);
        setCheckingFor(offrampId, false);
        return registerDeposit(offrampId, txHash);
      }
      if (verdict === 'failed' || verdict === 'never_sent') {
        dropPending(offrampId);
        return verdict === 'failed' ? 'not_through' : 'never_sent';
      }
      setCheckingFor(offrampId, true);
      return 'checking';
    },
    [registerDeposit, dropPending, setCheckingFor],
  );

  /**
   * Right after `sendBridge`: a confirmed transfer is registered; one whose confirmation timed
   * out is watched on chain for a while (never sent again) — success → registered, failed →
   * not through, still unknown → left to the background check.
   */
  const finishSent = useCallback(
    async (offrampId: string, sent: { hash: string; confirmed: boolean }): Promise<TransferOutcome> => {
      if (sent.confirmed) {
        confirmedRef.current.add(sent.hash);
        return registerDeposit(offrampId, sent.hash);
      }
      setCheckingFor(offrampId, true);
      const verdict = await waitForTransfer({ txHash: sent.hash, lookup: lookupIxoTx });
      if (verdict === 'success') {
        confirmedRef.current.add(sent.hash);
        setCheckingFor(offrampId, false);
        return registerDeposit(offrampId, sent.hash);
      }
      if (verdict === 'failed') {
        dropPending(offrampId);
        return 'not_through';
      }
      return 'checking';
    },
    [registerDeposit, dropPending, setCheckingFor],
  );

  /** Price the Skip bridge (ixo→Base) — how much USDC survives the hop. */
  const quoteBridge = useCallback(async (amountUsdc: number): Promise<BridgeRoute> => {
    const r = await getBridgeRoute({ amountInMicro: toMicro(amountUsdc) });
    setBridgeRoute(r);
    return r;
  }, []);

  /** Price the route AND resolve every address it needs except the deposit
   *  address. Throws for an unexpected chain — always called BEFORE a YellowCard
   *  sell is created, so nothing is left orphaned. */
  const prepareRoute = useCallback(
    async (amountUsdc: number): Promise<PreparedRoute> => {
      if (!address) throw new Error('Wallet address not available');
      const route = await quoteBridge(amountUsdc);
      // The worker's config is only fetched when the route asks for a recovery chain.
      const recoveryAddresses = routeNeedsRecoveryAddresses(route.requiredChainAddresses)
        ? (await fetchOfframpConfig()).skip_chain_addresses
        : undefined;
      const preSell = resolvePreSellChainAddresses({
        requiredChainAddresses: route.requiredChainAddresses,
        ixoAddress: address,
        recoveryAddresses,
      });
      return { route, preSell };
    },
    [address, quoteBridge],
  );

  /**
   * Ask the worker for the funding permit (`POST /offramp/{id}/fund`) with a fresh holder made for
   * this ONE signing attempt. A lost answer (network failure, the 15 s limit) is asked again ONCE
   * with the same holder — nothing has been signed at that point; lost twice → "couldn't check".
   * Never called by a background loop: only right before a signature the person started.
   */
  const askFundingPermit = useCallback(
    async (offrampId: string): Promise<FundingAnswer> => {
      const holder = newFundingHolder();
      for (let attempt = 1; ; attempt += 1) {
        try {
          return await requestFundingPermit(offrampId, { holder, signer: 'local' }, await mintBearer());
        } catch (err) {
          if (!isNetworkFailure(err)) throw err;
          console.warn('[offramp] funding permit answer lost', { offrampId, attempt }, err);
          if (attempt >= 2) return { kind: 'refused', status: 0, code: 'funding_check_unavailable' };
        }
      }
    },
    [mintBearer],
  );

  /** Build + check the Skip messages, read the USDC balance afresh, ask the worker for the funding
   *  permit, sign bound to it (TX memo marker + `TxBody.timeout_height`), remember the hash for
   *  this off-ramp BEFORE broadcast, broadcast via the session-key signer, then register it with
   *  Skip's relay. `onSigning` fires right before the signature (from then on money may move).
   *  Returns the ixo source tx hash and whether the chain confirmed it (code 0); a broadcast
   *  whose confirmation timed out (it may still land) comes back with `confirmed: false`.
   *  Throws `FundingRefusedError` when the permit was refused or unusable (nothing signed), or
   *  when the chain refused the tx because the permit's height had passed (nothing sent). */
  const sendBridge = useCallback(
    async (params: {
      offrampId: string;
      amountUsdc: number;
      destinationAddress: string;
      prepared?: PreparedRoute;
      /** The create response's `bridge_receiver`; asked for again when missing. */
      bridgeReceiver?: string | null;
      onSigning: () => void;
      /** The row the worker sent with its `/fund` answer. */
      onRow?: (row: OfframpTransaction) => void;
    }): Promise<{ hash: string; confirmed: boolean }> =>
      // A payment in flight: a failed code download shows the notice, never a reload.
      withReloadHeld(async () => {
        if (!address) throw new Error('Wallet address not available');
        const amountInMicro = toMicro(params.amountUsdc);

        // The exact first-hop account this withdrawal may pay into, from the worker —
        // never taken from the route reply (which could be tampered with).
        const expectedReceiver =
          params.bridgeReceiver ?? (await getBridgeReceiver(params.offrampId, await mintBearer())).bridge_receiver;
        if (!expectedReceiver) throw new BridgeBuildError('the worker named no bridge receiver');

        const { route: r, preSell } = params.prepared ?? (await prepareRoute(params.amountUsdc));
        const chainIdsToAddresses = completeChainAddresses({
          requiredChainAddresses: r.requiredChainAddresses,
          preSell,
          destinationAddress: params.destinationAddress,
        });

        const { chainId, msgs } = await buildBridgeTx({
          amountInMicro,
          quotedAmountOutMicro: r.amountOutMicro,
          userAddress: address,
          chainIdsToAddresses,
          expectedReceiver,
        });

        // The USDC this transfer spends, read from the chain NOW — never the screen's earlier figure
        // (on 14 Dec 2026 a stale one let a second, identical transfer be signed). Unreadable → no send.
        const balance = await getWalletBalances(address, { usdc: SOURCE_DENOM, legacy: [] });
        if (!balance.complete) throw new Error('Could not read the USDC balance before sending');
        if (balance.usdc.usdcMicro < BigInt(amountInMicro)) throw new InsufficientUsdcError();

        // The funding permit, LAST before the signature (nothing a person does sits between the
        // worker's answer and the signature; Jambo's signer has no PIN or review step). Only a
        // permit for the receiver this transfer was built for is signed under; any other answer
        // signs nothing (a worker without the route answers 404: refused too, never "go ahead").
        const answer = await askFundingPermit(params.offrampId);
        if (answer.transaction?.id === params.offrampId) params.onRow?.(answer.transaction);
        const decision = permitDecision(answer, {
          offrampId: params.offrampId,
          bridgeReceiver: expectedReceiver,
          network: DefaultChainNetwork,
        });
        if (decision.kind === 'refused') throw new FundingRefusedError(decision.refusal);
        const bound = decision.kind === 'bound' ? decision : null;

        // jambo's session-key signer wraps the messages with the smart-account
        // TxExtension and broadcasts; the auth provider shows the signing modal.
        params.onSigning();
        // Set by `onSigned` (inside the signer), before broadcast.
        const signed: { hash: string | null } = { hash: null };
        let confirmed = false;
        try {
          const result = await onSign(msgs, 'Withdraw USDC', {
            // Under a permit: `Withdraw USDC yc:<id>` and the permit's height as the TX's own
            // timeout height (never the IBC packet's). Without one (testnet): as before.
            memo: bound ? bound.memo : WITHDRAW_MEMO,
            ...(bound ? { timeoutHeight: bound.timeoutHeight } : {}),
            onSigned: (txHash) => {
              signed.hash = txHash;
              // The caller tells the worker right after broadcast; the background retry waits.
              depositAttemptsRef.current[params.offrampId] = { lastAt: Date.now(), failingSince: null };
              setPendingDeposits(
                withDeposit(pendingDepositsRef.current, {
                  v: 1,
                  offrampId: params.offrampId,
                  txHash,
                  signedAt: Date.now(),
                  state: 'pending',
                }),
              );
            },
          });
          signed.hash = result?.transactionHash?.toUpperCase() ?? signed.hash;
          // The signer resolves only for a transaction in a block with code 0 (assertIsDeliverTxSuccess).
          confirmed = result?.code === 0;
        } catch (err) {
          // Nothing went out (refused, or failed in its block): forget it so it can be sent again.
          if (!(err instanceof SignBroadcastError && err.stage === 'maybe_sent' && signed.hash)) {
            if (pendingDepositsRef.current[params.offrampId]) dropPending(params.offrampId);
            // The chain refused it because the permit's height had passed (SDK code 30): nothing
            // was sent; the person may try again (the worker grants a new permit once that
            // height is behind it).
            if (isTimeoutHeightRefusal(err)) {
              throw new FundingRefusedError({ kind: 'refused', status: 0, code: TIMEOUT_HEIGHT_CODE });
            }
            throw err;
          }
          // Accepted for broadcast but not seen in a block yet: it may still land — keep it, and
          // never send again until the chain says it failed.
          console.warn('[offramp] broadcast not confirmed yet; tracking it', err);
        }
        const hash = signed.hash;
        if (!hash) throw new Error('No transaction hash returned from signing');

        void trackTx(chainId, hash).catch(() => undefined);
        return { hash, confirmed };
      }),
    [address, onSign, prepareRoute, dropPending, setPendingDeposits, mintBearer, askFundingPermit],
  );

  /** A funding transfer was not signed because the worker refused the permit (or the chain refused
   *  the tx for its height): the row's notice, the row the worker sent, and a fresh list. */
  const noteFundingRefusal = useCallback(
    (offrampId: string, refusal: FundingRefusal) => {
      const view = fundingRefusalView(refusal);
      setFundingNotice(offrampId, {
        message: view.message,
        retry: view.retry,
        retryAt: view.retry && view.retryAfterSec > 0 ? Date.now() + view.retryAfterSec * 1000 : null,
      });
      if (refusal.transaction?.id === offrampId) mergeTransaction(refusal.transaction);
      void refreshTransactions().catch(() => undefined);
    },
    [setFundingNotice, mergeTransaction, refreshTransactions],
  );

  /** Preview a withdrawal end-to-end: price the bridge, then quote YC on the
   *  amount that actually arrives so `fiatReceived` is net of both fees. */
  const previewWithdrawal = useCallback(
    async (params: {
      amountUsdc: number;
      currency: string;
      channelType: string;
      country: string;
      skipBridge?: boolean;
    }): Promise<WithdrawalPreview> => {
      // TEMP (testnet): no Skip route exists for sandbox USDC — quote YC directly
      // on the entered amount (no bridge leg, no bridge fee).
      let bridgedUsdc = params.amountUsdc;
      let skipFeeUsd = 0;
      if (!params.skipBridge) {
        const route = await quoteBridge(params.amountUsdc);
        bridgedUsdc = Number(route.amountOutMicro) / 1e6;
        skipFeeUsd =
          route.usdAmountIn != null && route.usdAmountOut != null
            ? Math.max(0, Number(route.usdAmountIn) - Number(route.usdAmountOut))
            : Math.max(0, params.amountUsdc - bridgedUsdc);
      }
      const bearer = await mintBearer();
      const quote = await quoteOfframp(
        {
          cryptoAmount: bridgedUsdc,
          currency: params.currency,
          channelType: params.channelType,
          country: params.country,
          network: OFFRAMP_DESTINATION.cryptoNetwork,
        },
        bearer,
      );
      return { quote, sendUsdc: params.amountUsdc, bridgedUsdc, skipFeeUsd };
    },
    [quoteBridge, mintBearer],
  );

  /**
   * Full off-ramp:
   *  1. price the Skip route (always the withdrawable USDC) and resolve its
   *     addresses (throws for an unroutable route — before anything is created);
   *  2. authorize (UCAN) + create the YC sell (with `sourceDenom`) → get the
   *     crypto deposit address;
   *  3. bridge the user's ixo USDC to that address via Skip (user signs);
   *  4. once the chain confirms the transfer, notify the worker of it (+ `sourceDenom`) so it
   *     can track to completion.
   * One at a time: a second call while one runs is refused without touching any state.
   */
  const withdraw = useCallback(
    async (params: WithdrawParams): Promise<CreateResult> => {
      if (withdrawingRef.current) throw new Error('A withdrawal is already being sent');
      withdrawingRef.current = true;
      // The new withdrawal's id, locked against "Complete" and the background check while it is sent.
      let lockedId: string | null = null;
      cancelRelist();
      setError(null);
      setErrorDetails(null);
      // Flips once the user is asked to sign the bridge transfer. Before that
      // nothing has left their wallet — a create refusal (incl. the decision
      // rail's 403/503s) never got past the worker — so the error copy may say
      // so; after it, it must not.
      let fundsMayHaveMoved = false;
      const sourceDenom = SOURCE_DENOM;
      try {
        setStage('authorizing');
        const createBearer = await mintBearer();

        // Re-price the Skip bridge NOW so the YC sell is created for the amount
        // that will ACTUALLY arrive, and resolve every address the route needs
        // BEFORE creating the sell — an unexpected chain throws here and never leaves an orphaned sell. The same route is reused
        // for the broadcast below — no drift between what YC expects and what we send.
        setStage('creating');
        // TEMP (testnet): skip the Skip bridge — use the entered amount directly
        // with no bridge fee, and don't price a route.
        let arrivingUsdc = params.amountUsdc;
        let skipFeeUsd = 0;
        let prepared: PreparedRoute | undefined;
        if (!params.skipBridge) {
          prepared = await prepareRoute(params.amountUsdc);
          const route = prepared.route;
          arrivingUsdc = Number(route.amountOutMicro) / 1e6;
          skipFeeUsd =
            route.usdAmountIn != null && route.usdAmountOut != null
              ? Math.max(0, Number(route.usdAmountIn) - Number(route.usdAmountOut))
              : Math.max(0, params.amountUsdc - arrivingUsdc);
        }

        const created = await createOfframp(
          {
            cryptoAmount: arrivingUsdc,
            sendAmountUsdc: params.amountUsdc,
            skipFeeUsd,
            currency: params.currency,
            channelType: params.channelType,
            network: OFFRAMP_DESTINATION.cryptoNetwork,
            customer: params.customer,
            destination: params.destination,
            // Only when we actually hold one — never an empty string.
            ...(params.kycCredential ? { kycCredential: params.kycCredential } : {}),
            // Not in testnet test mode: nothing is bridged there, and the stand-in
            // denom is not one the worker accepts.
            ...(params.skipBridge ? {} : { sourceDenom }),
          },
          createBearer,
        ).catch((err: unknown) => {
          // No worker answer was read: the worker may still create it (see the error's doc).
          throw err instanceof RampApiError ? err : new OfframpCreateConnectionLostError(err);
        });
        setActive(created);
        void refreshTransactions().catch(() => undefined);

        // TEMP (testnet): the YC sell is created — stop here (no bridge, no
        // deposit notify). Lets us verify the create/KYC/momo destination flow.
        if (params.skipBridge) {
          setStage('submitted');
          await refreshTransactions().catch(() => undefined);
          return created;
        }

        if (!created.deposit_address) {
          throw new Error('YellowCard did not return a deposit address for this sell. Check the worker logs.');
        }

        // Defensive, before signing: never bridge a withdrawal that is (or may be) funded or being
        // funded — locked by "Complete", signed on this device, or not `created` by the create
        // answer or the list (lib/yellowcard/transferGuard `fundingBlock`). Checked under the lock.
        const locked = !lockId(created.id);
        if (!locked) lockedId = created.id;
        const underWay = fundingBlock({
          // The create answer has no funding fields of its own today: the list row adds them.
          rows: [created, transactionsRef.current.find((t) => t.id === created.id)],
          signedHere: !!pendingDepositsRef.current[created.id],
          locked,
        });
        if (underWay) {
          console.warn('[offramp] the created withdrawal is already under way; nothing is signed', {
            id: created.id,
            why: underWay,
          });
          setStage('error');
          setError(OFFRAMP_ALREADY_UNDER_WAY);
          setErrorDetails(null);
          await refreshTransactions().catch(() => undefined);
          return created;
        }

        setStage('bridging');
        const sent = await sendBridge({
          offrampId: created.id,
          amountUsdc: params.amountUsdc,
          destinationAddress: created.deposit_address,
          prepared,
          bridgeReceiver: created.bridge_receiver,
          // Only from the signature on may money have moved (not while the route is checked).
          onSigning: () => {
            fundsMayHaveMoved = true;
          },
          onRow: mergeTransaction,
        });

        setStage('notifying');
        const recorded = await finishSent(created.id, sent);
        // `retry`: the transfer went through and is remembered here; the worker is told again
        // shortly (the history shows it as sending). `checking`: the chain has not settled it yet —
        // it is watched, never sent again. The others need the customer to know.
        if (recorded === 'not_through' || recorded === 'refused' || recorded === 'elsewhere') {
          setStage('error');
          setError(
            recorded === 'not_through'
              ? OFFRAMP_NOT_THROUGH
              : recorded === 'refused'
              ? OFFRAMP_DEPOSIT_UNCONFIRMED
              : OFFRAMP_DEPOSIT_RECORDED_ELSEWHERE,
          );
          setErrorDetails(null);
          await refreshTransactions().catch(() => undefined);
          return created;
        }

        setStage('submitted');
        await refreshTransactions().catch(() => undefined);
        return created;
      } catch (err) {
        // `active` stays as it was and the caller's form keeps its values, so the same withdrawal
        // can be sent again — which is how a `decision_pending` / `decision_in_review` /
        // `create_in_progress` resumes. A worker refusal created nothing. A create cut off before
        // its answer may or may not have been created, and a `create_in_progress` /
        // `create_blocked` is about an earlier attempt: the list is read again now (and, for
        // `create_in_progress`, when its wait ends), so what exists shows before the user acts.
        setStage('error');
        if (err instanceof FundingRefusedError && lockedId) {
          // The withdrawal exists, its transfer was not signed: the line goes under its row too,
          // and "Complete" there (not "Withdraw" again) is how it is finished.
          noteFundingRefusal(lockedId, err.refusal);
          const view = fundingRefusalView(err.refusal);
          setError(view.retry ? `${view.message} ${FUNDING_FINISH_FROM_LIST_NOTE}` : view.message);
          setErrorDetails(null);
          throw err;
        }
        setError(offrampErrorMessage(err, { fundsMayHaveMoved }));
        const details = rampApiErrorDetails(err);
        setErrorDetails(details);
        if (err instanceof OfframpCreateConnectionLostError) {
          relistNowAndAfter(null);
        } else if (isEarlierAttemptRefusal(details)) {
          // Again when the waiting notice's countdown ends (the same seconds the screen counts).
          const view = details?.code === OFFRAMP_CREATE_IN_PROGRESS_CODE ? offrampDecisionView(details) : null;
          relistNowAndAfter(view && view.kind === 'pending' ? view.retryAfterSec * 1000 : null);
        }
        throw err;
      } finally {
        withdrawingRef.current = false;
        if (lockedId) unlockId(lockedId);
      }
    },
    [
      mintBearer,
      prepareRoute,
      sendBridge,
      finishSent,
      refreshTransactions,
      relistNowAndAfter,
      cancelRelist,
      lockId,
      unlockId,
      mergeTransaction,
      noteFundingRefusal,
    ],
  );

  /** Re-run ONLY the bridge leg for an existing sell whose YC settlement is still open (deposit
   *  address unchanged), for when the first attempt never went through. Always bridges the
   *  withdrawable USDC. A new transfer is signed only when ALL of these hold:
   *   - nothing is being sent or registered for this withdrawal right now (per-id lock);
   *   - any transfer this browser signed for it is provably not through on chain (in a block
   *     with a failure code, or never seen): one that went through is registered instead, one
   *     not settled yet is watched ("checking") — never sent again;
   *   - the withdrawal as the worker has it NOW (`GET /offramp/{id}`, not the list on screen)
   *     still waits for its first transfer (lib/yellowcard/transferGuard `resendBlock`, by the
   *     row's `funding.state`: an unfunded `pending_settlement` row waits too);
   *   - the wallet's USDC, read just before signing, covers it (`sendBridge`);
   *   - the worker grants the funding permit (`sendBridge`): it decides from chain state, for
   *     every device and app.
   *  Whenever nothing is signed for a reason the person should know, the row gets a notice
   *  (`fundingNotices`): a refused "Complete" never ends silently. */
  const retryBridge = useCallback(
    async (tx: OfframpTransaction): Promise<RetryResult> => {
      if (!lockId(tx.id)) return 'busy';
      setError(null);
      setErrorDetails(null);
      setFundingNotice(tx.id, null);
      let fundsMayHaveMoved = false;
      try {
        // 1. A transfer this browser signed for this withdrawal: the chain decides.
        const entry = pendingDepositsRef.current[tx.id];
        if (entry) {
          if (entry.state === 'unconfirmed') return 'in_progress';
          const settled = await settleSigned(tx.id, entry.txHash, entry.signedAt);
          // Not settled yet: watched (the row says "checking"), never sent again.
          if (settled === 'checking') return 'checking';
          if (settled === 'refused') {
            setError(OFFRAMP_DEPOSIT_UNCONFIRMED);
            return 'in_progress';
          }
          if (settled === 'elsewhere') {
            setError(OFFRAMP_DEPOSIT_RECORDED_ELSEWHERE);
            return 'in_progress';
          }
          if (settled === 'recorded' || settled === 'retry') return 'registered';
          // `not_through` / `never_sent`: nothing moved — a new transfer may go, if the worker agrees.
        }

        // 2. The withdrawal as the worker has it now. Unreachable → nothing is sent.
        const fresh = (await getOfframp(tx.id, await mintBearer())).transaction;
        mergeTransaction(fresh);
        const legacy = !!fresh.source_denom && fresh.source_denom !== SOURCE_DENOM;
        const block = legacy ? 'no_address' : resendBlock(fresh, Date.now());
        if (block !== null) {
          setFundingNotice(tx.id, {
            message: legacy ? FUNDING_CANNOT_FINISH_MESSAGE : RESEND_BLOCK_NOTICE[block],
            retry: false,
            retryAt: null,
          });
          return 'in_progress';
        }
        const amountUsdc = fresh.send_amount_usdc ?? fresh.amount_usd;
        if (amountUsdc == null || !fresh.deposit_address) throw new Error('Unknown send amount for this withdrawal.');

        // 3. Send (the balance is read again right before signing).
        const prepared = await prepareRoute(amountUsdc);
        const sent = await sendBridge({
          offrampId: fresh.id,
          amountUsdc,
          destinationAddress: fresh.deposit_address,
          prepared,
          onSigning: () => {
            fundsMayHaveMoved = true;
          },
          onRow: mergeTransaction,
        });
        const recorded = await finishSent(fresh.id, sent);
        if (recorded === 'not_through') setError(OFFRAMP_NOT_THROUGH);
        else if (recorded === 'refused') setError(OFFRAMP_DEPOSIT_UNCONFIRMED);
        else if (recorded === 'elsewhere') setError(OFFRAMP_DEPOSIT_RECORDED_ELSEWHERE);
        return 'sent';
      } catch (err) {
        if (err instanceof FundingRefusedError) {
          // Nothing was signed: the row says why (and when trying again is worth it).
          noteFundingRefusal(tx.id, err.refusal);
          setError(fundingRefusalView(err.refusal).message);
          setErrorDetails(null);
          throw err;
        }
        setError(offrampErrorMessage(err, { fundsMayHaveMoved }));
        setErrorDetails(rampApiErrorDetails(err));
        throw err;
      } finally {
        unlockId(tx.id);
        void refreshTransactions().catch(() => undefined);
      }
    },
    [
      lockId,
      unlockId,
      settleSigned,
      mintBearer,
      mergeTransaction,
      prepareRoute,
      sendBridge,
      finishSent,
      refreshTransactions,
      setFundingNotice,
      noteFundingRefusal,
    ],
  );

  // Signed transfers the worker has not recorded yet (every 15 s at most per record): ask the
  // chain, register the ones that went through (told again for up to 15 min of failures per
  // visit), drop the ones that failed or never went out (with a fresh list), keep watching the rest.
  useEffect(() => {
    const entries = Object.values(pendingDeposits);
    if (!did || entries.length === 0) return;
    let cancelled = false;
    const run = async () => {
      for (const entry of entries) {
        if (cancelled) return;
        const id = entry.offrampId;
        const row = transactions.find((t) => t.id === id);
        if (row?.skip_tx_hash && row.skip_tx_hash.toUpperCase() === entry.txHash) {
          // The list on screen already shows the worker holding this very transfer.
          setPendingDeposits(withoutDeposit(pendingDepositsRef.current, id));
          setCheckingFor(id, false);
          continue;
        }
        if (entry.state !== 'pending' || stalledDeposits[id]) continue;
        const a = depositAttemptsRef.current[id];
        const now = Date.now();
        if (a && now - a.lastAt < DEPOSIT_RETRY_EVERY_MS) continue;
        if (a?.failingSince != null && now - a.failingSince >= DEPOSIT_RETRY_BUDGET_MS) {
          // Through on chain, but the worker would not record it for 15 minutes: "couldn't confirm".
          setStalledDeposits((s) => ({ ...s, [id]: true }));
          continue;
        }
        // A send or a registration for it is under way: that one settles it.
        if (!lockId(id)) continue;
        try {
          depositAttemptsRef.current[id] = { lastAt: now, failingSince: a?.failingSince ?? null };
          await settleSigned(id, entry.txHash, entry.signedAt);
        } finally {
          unlockId(id);
        }
      }
    };
    void run();
    const timer = setInterval(() => void run(), DEPOSIT_RETRY_EVERY_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [
    did,
    pendingDeposits,
    stalledDeposits,
    transactions,
    settleSigned,
    setPendingDeposits,
    setCheckingFor,
    lockId,
    unlockId,
  ]);

  // What the history shows per withdrawal: still being recorded, or "couldn't confirm".
  const depositStates: Record<string, 'pending' | 'unconfirmed'> = {};
  for (const entry of Object.values(pendingDeposits)) {
    depositStates[entry.offrampId] = stalledDeposits[entry.offrampId] ? 'unconfirmed' : entry.state;
  }

  const pollTransaction = useCallback(
    async (id: string): Promise<OfframpTransaction> => {
      const bearer = await mintBearer();
      const res = await getOfframp(id, bearer);
      return res.transaction;
    },
    [mintBearer],
  );

  const downloadPaymentRecord = useCallback(
    async (id: string): Promise<Blob> => {
      const bearer = await mintBearer();
      return fetchPaymentRecordPdf(id, bearer);
    },
    [mintBearer],
  );

  const clearError = useCallback(() => {
    setError(null);
    setErrorDetails(null);
  }, []);

  return {
    stage,
    error,
    errorDetails,
    active,
    transactions,
    /** Transfers signed for these withdrawals but not recorded by the worker yet (by off-ramp
     *  id): never offer to send these again. `unconfirmed` = the worker could not confirm it. */
    depositStates,
    /** Withdrawals with a send or a deposit registration under way (by off-ramp id): their
     *  buttons stay disabled. */
    inFlight: busyIds,
    /** Withdrawals whose own transfer the chain has not settled yet (by off-ramp id): "checking
     *  your transfer", never sent again. */
    checking,
    /** Why the last send / "Complete" of a withdrawal signed nothing (by off-ramp id). */
    fundingNotices,
    bridgeRoute,
    previewWithdrawal,
    withdraw,
    retryBridge,
    refreshTransactions,
    pollTransaction,
    downloadPaymentRecord,
    clearError,
  };
}
