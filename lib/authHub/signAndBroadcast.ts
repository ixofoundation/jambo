import { pubkeyType } from '@cosmjs/amino';
import { DirectSecp256k1HdWallet, encodePubkey, makeAuthInfoBytes } from '@cosmjs/proto-signing';
import { toBase64, toHex } from '@cosmjs/encoding';
import { TxRaw } from '@ixo/impactxclient-sdk/codegen/cosmos/tx/v1beta1/tx';
import { TxExtension } from '@ixo/impactxclient-sdk/codegen/ixo/smartaccount/v1beta1/tx';
import { accountNumberToNumber } from '@ixo/impactxclient-sdk/stargate_client/storeTypes';
import { createQueryClient, createSigningClient } from 'lib/chain/sdkNetwork';
import { decodeFeeAllowance } from 'lib/chain/query';
import { assertIsDeliverTxSuccess, BroadcastTxError, DeliverTxResponse, GasPrice, StdFee } from '@cosmjs/stargate';
import Long from 'long';

import { CHAIN_RPC_URL } from '@constants/common';
import { fallbackGas, feeForGas, gasFromSimulation } from './gasFee';
import { SessionKeySigner } from './sessionSigner';
import { SignBroadcastError } from './signBroadcastError';

type QueryClient = Awaited<ReturnType<typeof createQueryClient>>;

type SignAndBroadcastParams = {
  address: string;
  messages: any[];
  sessionMnemonic: string;
  sessionAuthenticatorId: string;
  feegrantGranter?: string;
  memo?: string;
  /**
   * Gas limit to use ONLY if simulating the transaction fails (the limit is
   * normally the simulated gas plus headroom). Without it the fallback is a
   * fixed estimate per message. The fee follows from the limit at the app's
   * gas price either way.
   */
  gas?: number;
  /**
   * Called with the tx hash (upper-case hex of sha256(TxRaw bytes)) once the tx
   * is signed and BEFORE it is broadcast, so a caller can remember it first: a
   * reload, a closed tab or a lost connection during the inclusion wait can
   * then never leave a broadcast transfer unknown. If it throws, nothing is
   * broadcast.
   */
  /** Called with the hash, and the account sequence the tx was signed with, before broadcast. */
  onSigned?: (txHash: string, signed?: { sequence: number }) => void | Promise<void>;
  /**
   * The TX-level `TxBody.timeout_height` (a positive decimal string): the chain refuses the tx
   * at any later height (cosmos-sdk `ErrTxTimeoutHeight`, code 30). Encoded into the very body
   * bytes that are simulated, signed and broadcast. Omitted or undefined: no timeout height (0),
   * as before. The off-ramp's funding permit sets it (lib/yellowcard/fundingPermit).
   */
  timeoutHeight?: string;
};

export { SignBroadcastError, type BroadcastStage } from './signBroadcastError';

/** The Tendermint tx hash: sha256 of the encoded TxRaw, upper-case hex. Web Crypto (browsers, Node ≥ 18). */
export async function txHashOf(txBytes: Uint8Array): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error('Web Crypto is not available to compute the transaction hash');
  const digest = await subtle.digest('SHA-256', txBytes);
  return toHex(new Uint8Array(digest)).toUpperCase();
}

/**
 * Find a valid feegrant granter for the given address.
 */
async function findFeegrantGranter(queryClient: QueryClient | null, userAddress: string): Promise<string | undefined> {
  if (!queryClient) return undefined;
  try {
    const resp = await queryClient.cosmos.feegrant.v1beta1.allowances({
      grantee: userAddress,
    });
    const grants = resp?.allowances;
    if (!grants?.length) return undefined;


    for (const grant of grants) {
      if (!grant.allowance || !grant.granter) continue;
      try {
        const decoded = decodeFeeAllowance(grant.allowance);
        const expiration = decoded.expiration || decoded.basic?.expiration;
        if (expiration) {
          const expMs =
            typeof expiration === 'number'
              ? expiration
              : (expiration.seconds?.toNumber?.() || Number(expiration.seconds)) * 1000;
          if (expMs < Date.now()) continue;
        }
        const spendLimit = decoded.spendLimit || decoded.basic?.spendLimit;
        if (spendLimit && Array.isArray(spendLimit)) {
          const ixoLimit = spendLimit.find((c: any) => c.denom === 'uixo');
          if (ixoLimit && Number(ixoLimit.amount) <= 500) continue;
        }
        return grant.granter;
      } catch {
        continue;
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/** The part of the query client the simulation uses (exported for the tests). */
export type TxSimulator = {
  cosmos: { tx: { v1beta1: { simulate: QueryClient['cosmos']['tx']['v1beta1']['simulate'] } } };
};

/**
 * Simulate the EXACT transaction about to be signed — the encoded TxBody with
 * the smart-account TxExtension, the session signer's pubkey and the account's
 * sequence, an empty signature — and return the gas it used. The SDK's own
 * `simulate` re-encodes the messages into a plain TxBody, which drops the
 * TxExtension, so the request is built here from the body bytes. The chain's
 * authenticators skip signature checks under simulation but still charge for
 * them, so the figure includes the authenticator's own cost.
 */
export async function simulateGas(
  queryClient: TxSimulator,
  signer: Pick<SessionKeySigner, 'getAccounts'>,
  txBodyBytes: Uint8Array,
  sequence: number,
): Promise<number> {
  const [account] = await signer.getAccounts();
  const pubkey = encodePubkey({ type: pubkeyType.secp256k1, value: toBase64(account.pubkey) });
  const authInfoBytes = makeAuthInfoBytes([{ pubkey, sequence }], [], 0, undefined, undefined);
  const txBytes = TxRaw.encode(
    TxRaw.fromPartial({ bodyBytes: txBodyBytes, authInfoBytes, signatures: [new Uint8Array()] }),
  ).finish();
  const { gasInfo } = await queryClient.cosmos.tx.v1beta1.simulate({ txBytes });
  if (!gasInfo) throw new Error('Simulation returned no gas info');
  return Long.fromValue(gasInfo.gasUsed).toNumber();
}

/**
 * The chain ran the simulation of this exact transaction and refused it, so a
 * broadcast would fail the same way: it is never sent. `reason` is
 * `insufficient_funds` when the chain said so (the message then contains
 * "insufficient funds", which callers already map to their own copy).
 * `chainLog` is the chain's own text, for the console only.
 */
export class SimulationRejectedError extends Error {
  readonly reason: 'insufficient_funds' | 'rejected';
  readonly abciCode: number;
  readonly chainLog: string;

  constructor(reason: 'insufficient_funds' | 'rejected', abciCode: number, chainLog: string) {
    super(
      reason === 'insufficient_funds'
        ? 'Insufficient funds: the balance does not cover this transaction. Nothing was sent.'
        : `The network refused this transaction before it was sent (code ${abciCode}). Nothing was sent.`,
    );
    Object.setPrototypeOf(this, SimulationRejectedError.prototype);
    this.name = 'SimulationRejectedError';
    this.reason = reason;
    this.abciCode = abciCode;
    this.chainLog = chainLog;
  }
}

// cosmjs `QueryClient.queryAbci` throws exactly this when the node answered the ABCI query with a
// non-zero code, i.e. the chain itself ran the request. For `Simulate`, the SDK wraps the
// transaction's own error (codespace sdk, code 6 "unknown request"), e.g. on ixo-5 / pandora-8
// (cosmos-sdk v0.50.10): "Query failed with (6): rpc error: code = Unknown desc = failed to execute
// message; message index: 0: spendable balance 0uixo is smaller than …: insufficient funds […]".
const ABCI_QUERY_FAILED_RE = /^Query failed with \((\d+)\): ([\s\S]*)$/;
// The node answered, but it cannot simulate at all (no such query route): an outage, not a refusal.
const SIMULATE_UNSUPPORTED_RE = /unknown query path|no route for|unimplemented|not implemented/i;
const INSUFFICIENT_FUNDS_RE = /insufficient funds/i;

/**
 * A simulation failure the chain reported for the transaction itself (it ran it and refused:
 * insufficient funds, a wrong sequence, an invalid message, …) — or null when the simulation
 * could not be run (RPC unreachable / timed out / HTTP or JSON-RPC error, no gas info in the
 * answer, the node lacks the route), which is when the fixed-gas fallback still applies.
 */
export function simulationRejection(err: unknown): SimulationRejectedError | null {
  const message = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  const match = ABCI_QUERY_FAILED_RE.exec(message);
  if (!match) return null;
  const code = Number(match[1]);
  const log = match[2];
  if (!Number.isFinite(code) || code === 0 || SIMULATE_UNSUPPORTED_RE.test(log)) return null;
  return new SimulationRejectedError(INSUFFICIENT_FUNDS_RE.test(log) ? 'insufficient_funds' : 'rejected', code, log);
}

/**
 * The fee for the transaction: from a simulation of it when the chain answers,
 * else (no query client, the simulation could not be run, or it reported
 * nothing) from the caller's limit or the fixed per-message estimate.
 *
 * Throws `SimulationRejectedError` when the chain ran the simulation and
 * refused the transaction (insufficient funds and every other deterministic
 * failure): nothing is signed or broadcast then.
 */
export async function estimateFee(
  queryClient: TxSimulator | null,
  signer: Pick<SessionKeySigner, 'getAccounts'>,
  txBodyBytes: Uint8Array,
  sequence: number,
  messageCount: number,
  gasLimit?: number,
): Promise<StdFee> {
  try {
    if (!queryClient) throw new Error('No query client');
    const gasUsed = await simulateGas(queryClient, signer, txBodyBytes, sequence);
    return feeForGas(gasFromSimulation(gasUsed));
  } catch (err) {
    const rejected = simulationRejection(err);
    if (rejected) {
      console.warn(
        'signAndBroadcast: the chain refused the transaction in simulation; not sending it',
        rejected.chainLog,
      );
      throw rejected;
    }
    console.warn('signAndBroadcast: gas simulation unavailable, using the fixed estimate', err);
    return feeForGas(fallbackGas(messageCount, gasLimit));
  }
}

/**
 * Sign and broadcast a transaction using a session key mnemonic.
 * Uses the smart account TxExtension to select the session authenticator.
 */
export async function signAndBroadcastWithSessionKey({
  address,
  messages,
  sessionMnemonic,
  sessionAuthenticatorId,
  feegrantGranter,
  memo = '',
  gas,
  onSigned,
  timeoutHeight,
}: SignAndBroadcastParams): Promise<DeliverTxResponse> {
  // Checked before anything is built: a malformed height must never turn into "no timeout".
  let timeoutHeightValue: bigint | undefined;
  if (timeoutHeight !== undefined) {
    if (typeof timeoutHeight !== 'string' || !/^[1-9][0-9]{0,19}$/.test(timeoutHeight)) {
      throw new SignBroadcastError('not_sent', null, new Error(`Invalid timeout height: ${String(timeoutHeight)}`));
    }
    timeoutHeightValue = BigInt(timeoutHeight);
    if (timeoutHeightValue > BigInt('18446744073709551615')) {
      throw new SignBroadcastError('not_sent', null, new Error(`Invalid timeout height: ${timeoutHeight}`));
    }
  }

  const sessionWallet = await DirectSecp256k1HdWallet.fromMnemonic(sessionMnemonic, { prefix: 'ixo' });
  const signer = new SessionKeySigner(sessionWallet, address);

  const client = await createSigningClient(CHAIN_RPC_URL, signer as any, false, {
    gasPrice: GasPrice.fromString('0.025uixo'),
  });

  const sigAuthId = Long.fromString(sessionAuthenticatorId);

  // Encode TxBody with smart account TxExtension in nonCriticalExtensionOptions. These exact bytes
  // are simulated and signed (`client.sign` uses the given body bytes as they are: its own `memo`
  // argument is then not used), so the memo and the timeout height are those set here.
  const txBodyBytes = client.registry.encodeTxBody({
    messages,
    memo,
    ...(timeoutHeightValue !== undefined ? { timeoutHeight: timeoutHeightValue } : {}),
    nonCriticalExtensionOptions: [
      {
        typeUrl: '/ixo.smartaccount.v1beta1.TxExtension',
        value: TxExtension.encode({
          selectedAuthenticators: messages.map(() => sigAuthId),
        }).finish(),
      },
    ],
  });

  // Sign with the session key (txBodyBytes carry the TxExtension; messages empty), hash, let
  // the caller remember the hash, THEN broadcast — the same steps as the client's own
  // signAndBroadcast, split so nothing is broadcast before the hash is known.
  let txHash: string | null = null;
  let txBytes: Uint8Array;
  try {
    // The signer data is fetched once, so the simulation and the signature share one sequence.
    // Without a query client (RPC down) the tx is still signed, on the fallback gas and without
    // a granter — as before the simulation.
    const [{ accountNumber, sequence }, chainId, queryClient] = await Promise.all([
      client.getSequence(address),
      client.getChainId(),
      createQueryClient(CHAIN_RPC_URL).catch((err): null => {
        console.warn('signAndBroadcast: no query client, skipping simulation and feegrant lookup', err);
        return null;
      }),
    ]);
    const [simulated, granter] = await Promise.all([
      estimateFee(queryClient, signer, txBodyBytes, sequence, messages.length, gas),
      feegrantGranter ?? findFeegrantGranter(queryClient, address),
    ]);
    const fee: StdFee = granter ? { ...simulated, granter } : simulated;

    // cosmjs 0.39 gives the account number as a bigint; the SDK's signer data takes a number
    // (the SDK converts the same way on its own path, and throws past 2^53 - 1).
    const txRaw = await client.sign(
      address,
      [],
      fee,
      memo,
      { accountNumber: accountNumberToNumber(accountNumber), sequence, chainId },
      txBodyBytes,
    );
    txBytes = TxRaw.encode(txRaw).finish();
    txHash = await txHashOf(txBytes);
    if (onSigned) await onSigned(txHash, { sequence });
  } catch (err) {
    throw new SignBroadcastError('not_sent', txHash, err);
  }

  let result: DeliverTxResponse;
  try {
    result = await client.broadcastTx(txBytes, client.broadcastTimeoutMs, client.broadcastPollIntervalMs);
  } catch (err) {
    // CheckTx refused it (BroadcastTxError): never entered the mempool. Anything else (the
    // inclusion wait timed out, the RPC failed while polling) may still land.
    throw new SignBroadcastError(err instanceof BroadcastTxError ? 'not_sent' : 'maybe_sent', txHash, err);
  }
  try {
    assertIsDeliverTxSuccess(result);
  } catch (err) {
    throw new SignBroadcastError('failed_on_chain', txHash, err);
  }
  return result;
}
