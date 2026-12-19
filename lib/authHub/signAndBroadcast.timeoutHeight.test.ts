/**
 * Offline proof for the off-ramp's funding permit (lib/yellowcard/fundingPermit): a transfer signed
 * through Jambo's ONE signer path — the session key, SIGN_MODE_DIRECT, the smart-account
 * TxExtension (lib/authHub/signAndBroadcast `signAndBroadcastWithSessionKey`) — is signed over
 * exactly the TX memo marker and the TX-level `timeout_height` it was given, and the signature
 * verifies against the sign bytes. The REAL SDK signing client (`SigningStargateClient.offline`)
 * and the real session wallet sign here; only the chain edge (sequence, chain id, simulation,
 * broadcast) is stubbed. Nothing touches a network; nothing is broadcast.
 *
 * Jambo has no amino, passkey or remote (SignX) signer: `SessionKeySigner` is a direct signer
 * only, so `client.sign` always takes the direct branch with the body bytes Jambo encoded.
 */
import { Secp256k1, Secp256k1Signature, sha256 } from '@cosmjs/crypto';
import { toHex } from '@cosmjs/encoding';
import { DirectSecp256k1HdWallet, isOfflineDirectSigner, makeSignBytes } from '@cosmjs/proto-signing';
import { BroadcastTxError } from '@cosmjs/stargate';
import { cosmos } from '@ixo/impactxclient-sdk';
import { TxExtension } from '@ixo/impactxclient-sdk/codegen/ixo/smartaccount/v1beta1/tx';
import { MsgTransfer } from '@ixo/impactxclient-sdk/codegen/ibc/applications/transfer/v1/tx';
import Long from 'long';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { toTrxMsg } from 'lib/skip/skipBridge';
import { isTimeoutHeightRefusal } from 'lib/yellowcard/fundingPermit';
// Live, read-only Skip /v2/fungible/msgs_direct answer (30 Oct 2026, 20 USDC → Base), dummy addresses.
import FX from 'lib/skip/__fixtures__/skip-offramp-20usdc.json';

const ACCOUNT_NUMBER = 82068;
const SEQUENCE = 204;
const CHAIN_ID = 'ixo-5';

const mocks = vi.hoisted(() => ({
  simulate: vi.fn(),
  broadcastTx: vi.fn(),
  sign: null as null | ((...args: unknown[]) => Promise<unknown>),
}));

vi.mock('lib/chain/sdkNetwork', async () => {
  const { createRegistry } = await import('@ixo/impactxclient-sdk');
  const { SigningStargateClient } = await import('@ixo/impactxclient-sdk/stargate_client/customClient');
  return {
    // The real SDK client, offline: its own `sign` (the one production uses) signs here.
    createSigningClient: async (_rpc: string, signer: any) => {
      const client: any = await SigningStargateClient.offline(signer, { registry: createRegistry() } as any);
      const realSign = client.sign.bind(client);
      mocks.sign = vi.fn(realSign);
      return Object.assign(client, {
        sign: mocks.sign,
        getSequence: async () => ({ accountNumber: BigInt(ACCOUNT_NUMBER), sequence: SEQUENCE }),
        getChainId: async () => CHAIN_ID,
        broadcastTx: mocks.broadcastTx,
        broadcastTimeoutMs: 60_000,
        broadcastPollIntervalMs: 3_000,
      });
    },
    createQueryClient: async () => ({
      cosmos: {
        tx: { v1beta1: { simulate: mocks.simulate } },
        feegrant: { v1beta1: { allowances: async () => ({ allowances: [] }) } },
      },
    }),
  };
});

import { SignBroadcastError, SimulationRejectedError, signAndBroadcastWithSessionKey } from './signAndBroadcast';
import { SessionKeySigner } from './sessionSigner';

// The public BIP-39 test vector: a throwaway key, never funded.
const TEST_MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const PAYOUT_ID = '3f0c2a1e-6f0b-4a53-9b61-0e4f0a1c2d3e';
const MEMO = `Withdraw USDC yc:${PAYOUT_ID}`;
const TIMEOUT_HEIGHT = '20617530';

/** The Skip-built MsgTransfer exactly as Jambo signs it (lib/skip/skipBridge `toTrxMsg`). */
const TRANSFER = toTrxMsg(FX.msgs.txs[0].cosmos_tx.msgs[0] as any);
const WIRE = JSON.parse(FX.msgs.txs[0].cosmos_tx.msgs[0].msg);

async function sessionPubkey(): Promise<Uint8Array> {
  const wallet = await DirectSecp256k1HdWallet.fromMnemonic(TEST_MNEMONIC, { prefix: 'ixo' });
  const [account] = await wallet.getAccounts();
  return account.pubkey;
}

function send(over: Record<string, unknown> = {}) {
  const onSigned = vi.fn();
  const run = signAndBroadcastWithSessionKey({
    address: WIRE.sender,
    messages: [TRANSFER],
    sessionMnemonic: TEST_MNEMONIC,
    sessionAuthenticatorId: '27200',
    memo: MEMO,
    timeoutHeight: TIMEOUT_HEIGHT,
    onSigned,
    ...over,
  });
  return { run, onSigned };
}

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  mocks.simulate.mockReset();
  mocks.broadcastTx.mockReset();
  mocks.simulate.mockResolvedValue({ gasInfo: { gasWanted: Long.fromNumber(0), gasUsed: Long.fromNumber(104_499) } });
  mocks.broadcastTx.mockResolvedValue({
    code: 0,
    height: 1,
    transactionHash: 'AB',
    gasUsed: 1,
    gasWanted: 1,
    events: [],
  });
});

describe('session-key signer (SIGN_MODE_DIRECT, smart account): the permit binds what is signed', () => {
  it('the signed TxBody carries the memo marker and timeout_height; the IBC packet is as Skip built it', async () => {
    const { run, onSigned } = send();
    await expect(run).resolves.toMatchObject({ code: 0 });

    expect(mocks.broadcastTx).toHaveBeenCalledTimes(1);
    const txBytes: Uint8Array = mocks.broadcastTx.mock.calls[0][0];
    const raw = cosmos.tx.v1beta1.TxRaw.decode(txBytes);
    const body = cosmos.tx.v1beta1.TxBody.decode(raw.bodyBytes);

    // The TX level: memo with the marker as its own word, and the permit's height.
    expect(body.memo).toBe(MEMO);
    expect(body.memo.split(/\s+/)).toContain(`yc:${PAYOUT_ID}`);
    expect(Long.fromValue(body.timeoutHeight).toString()).toBe(TIMEOUT_HEIGHT);
    // The smart-account extension is still there (the chain picks the session authenticator by it).
    expect(body.nonCriticalExtensionOptions.map((o) => o.typeUrl)).toEqual(['/ixo.smartaccount.v1beta1.TxExtension']);
    expect(
      TxExtension.decode(body.nonCriticalExtensionOptions[0].value).selectedAuthenticators.map((a) =>
        Long.fromValue(a).toString(),
      ),
    ).toEqual(['27200']);

    // The packet: untouched — empty memo, no packet timeout height, Skip's timeout timestamp.
    expect(body.messages).toHaveLength(1);
    expect(body.messages[0].typeUrl).toBe('/ibc.applications.transfer.v1.MsgTransfer');
    const transfer = MsgTransfer.decode(body.messages[0].value);
    expect(transfer.memo).toBe('');
    expect(Long.fromValue(transfer.timeoutHeight?.revisionHeight ?? 0).toString()).toBe('0');
    expect(Long.fromValue(transfer.timeoutHeight?.revisionNumber ?? 0).toString()).toBe('0');
    // (`toTrxMsg` reads Skip's JSON number, so the timestamp is Skip's to within float precision —
    // as before the permit; compared with what it produced.)
    expect(Long.fromValue(transfer.timeoutTimestamp).toString()).toBe(
      Long.fromValue((TRANSFER.value as any).timeoutTimestamp).toString(),
    );
    expect(transfer.receiver).toBe(WIRE.receiver);
    expect(transfer.sourceChannel).toBe('channel-31');

    // The hash told to the caller before broadcast is the hash of exactly these bytes.
    expect(onSigned).toHaveBeenCalledTimes(1);
    expect(onSigned.mock.calls[0][0]).toBe(toHex(sha256(txBytes)).toUpperCase());
  });

  it('the signature verifies over the sign doc of those body bytes — and not over a body with another height or memo', async () => {
    const { run } = send();
    await run;
    const raw = cosmos.tx.v1beta1.TxRaw.decode(mocks.broadcastTx.mock.calls[0][0]);
    const pubkey = await sessionPubkey();
    const signBytes = (bodyBytes: Uint8Array) =>
      makeSignBytes({
        bodyBytes,
        authInfoBytes: raw.authInfoBytes,
        chainId: CHAIN_ID,
        accountNumber: BigInt(ACCOUNT_NUMBER),
      });

    expect(raw.signatures).toHaveLength(1);
    const signature = Secp256k1Signature.fromFixedLength(raw.signatures[0]);
    expect(await Secp256k1.verifySignature(signature, sha256(signBytes(raw.bodyBytes)), pubkey)).toBe(true);

    // The same body with another timeout height, or without the marker: the signature does not cover it.
    const body = cosmos.tx.v1beta1.TxBody.decode(raw.bodyBytes);
    const otherHeight = cosmos.tx.v1beta1.TxBody.encode({
      ...body,
      timeoutHeight: Long.fromString('20617531', true),
    }).finish();
    const noHeight = cosmos.tx.v1beta1.TxBody.encode({ ...body, timeoutHeight: Long.UZERO }).finish();
    const otherMemo = cosmos.tx.v1beta1.TxBody.encode({ ...body, memo: 'Withdraw USDC' }).finish();
    for (const tampered of [otherHeight, noHeight, otherMemo]) {
      expect(await Secp256k1.verifySignature(signature, sha256(signBytes(tampered)), pubkey)).toBe(false);
    }

    // The sign doc names this account and chain, and SIGN_MODE_DIRECT; the fee is in the auth info.
    const authInfo = cosmos.tx.v1beta1.AuthInfo.decode(raw.authInfoBytes);
    expect(authInfo.signerInfos[0].modeInfo?.single?.mode).toBe(cosmos.tx.signing.v1beta1.SignMode.SIGN_MODE_DIRECT);
    expect(Long.fromValue(authInfo.signerInfos[0].sequence).toNumber()).toBe(SEQUENCE);
  });

  it('the simulated body is byte-for-byte the signed body (the height and memo were simulated too)', async () => {
    const { run } = send();
    await run;
    const signed = cosmos.tx.v1beta1.TxRaw.decode(mocks.broadcastTx.mock.calls[0][0]);
    const simulated = cosmos.tx.v1beta1.Tx.decode(mocks.simulate.mock.calls[0][0].txBytes);
    expect(cosmos.tx.v1beta1.TxBody.encode(simulated.body!).finish()).toEqual(signed.bodyBytes);
  });

  it('the SDK client is handed the body bytes Jambo encoded (it never re-encodes the messages)', async () => {
    const { run } = send();
    await run;
    expect(mocks.sign).toHaveBeenCalledTimes(1);
    const [, messages, , , , bodyBytes] = (mocks.sign as any).mock.calls[0];
    expect(messages).toEqual([]);
    expect(Long.fromValue(cosmos.tx.v1beta1.TxBody.decode(bodyBytes).timeoutHeight).toString()).toBe(TIMEOUT_HEIGHT);
  });

  it('the session signer is a direct signer only: there is no amino path to drop the field', async () => {
    const wallet = await DirectSecp256k1HdWallet.fromMnemonic(TEST_MNEMONIC, { prefix: 'ixo' });
    const signer = new SessionKeySigner(wallet, WIRE.sender);
    expect(isOfflineDirectSigner(signer)).toBe(true);
    expect('signAmino' in signer).toBe(false);
  });

  it('without a timeout height the body has none (0), as before the permit', async () => {
    const { run } = send({ timeoutHeight: undefined, memo: 'Withdraw USDC' });
    await run;
    const body = cosmos.tx.v1beta1.TxBody.decode(
      cosmos.tx.v1beta1.TxRaw.decode(mocks.broadcastTx.mock.calls[0][0]).bodyBytes,
    );
    expect(Long.fromValue(body.timeoutHeight).toString()).toBe('0');
    expect(body.memo).toBe('Withdraw USDC');
  });

  it.each(['0', '', 'abc', '-5', '1e9', '00123', '18446744073709551616', ' 123'])(
    'a malformed timeout height (%j) is never signed or turned into "no timeout"',
    async (bad) => {
      const { run, onSigned } = send({ timeoutHeight: bad });
      const err = await run.catch((e: unknown) => e);
      expect(err).toBeInstanceOf(SignBroadcastError);
      expect((err as SignBroadcastError).stage).toBe('not_sent');
      expect(mocks.simulate).not.toHaveBeenCalled();
      expect(onSigned).not.toHaveBeenCalled();
      expect(mocks.broadcastTx).not.toHaveBeenCalled();
    },
  );
});

describe('the chain refuses a tx past its timeout height (SDK code 30): nothing was sent', () => {
  it('refused in simulation (the text the mainnet node gave on 19 Dec 2026): not signed, not_sent, recognised', async () => {
    // abci_query /cosmos.tx.v1beta1.Service/Simulate on impacthub.ixo.world, timeout_height 5 blocks behind.
    mocks.simulate.mockRejectedValue(
      new Error(
        "Query failed with (6): rpc error: code = Unknown desc = block height: 20617790, timeout height: 20617785: tx timeout height [cosmos/cosmos-sdk@v0.50.10/x/auth/ante/basic.go:211] with gas used: '0': unknown request",
      ),
    );
    const { run, onSigned } = send();
    const err = await run.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SignBroadcastError);
    expect((err as SignBroadcastError).stage).toBe('not_sent');
    expect((err as SignBroadcastError).original).toBeInstanceOf(SimulationRejectedError);
    expect(isTimeoutHeightRefusal(err)).toBe(true);
    expect(onSigned).not.toHaveBeenCalled();
    expect(mocks.broadcastTx).not.toHaveBeenCalled();
  });

  it('refused at CheckTx (code 30, codespace sdk): not_sent, recognised', async () => {
    mocks.broadcastTx.mockRejectedValue(
      new BroadcastTxError(30, 'sdk', 'block height: 20617600, timeout height: 20617530: tx timeout height'),
    );
    const { run } = send();
    const err = await run.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SignBroadcastError);
    expect((err as SignBroadcastError).stage).toBe('not_sent');
    expect(isTimeoutHeightRefusal(err)).toBe(true);
  });

  it('other refusals are not mistaken for it', () => {
    expect(
      isTimeoutHeightRefusal(
        new SignBroadcastError('not_sent', null, new BroadcastTxError(5, 'sdk', 'insufficient funds')),
      ),
    ).toBe(false);
    // An inclusion wait that timed out may still land: never "nothing was sent".
    expect(isTimeoutHeightRefusal(new SignBroadcastError('maybe_sent', 'AB', new Error('tx timeout height')))).toBe(
      false,
    );
    expect(isTimeoutHeightRefusal(new Error('tx timeout height'))).toBe(false);
  });
});
