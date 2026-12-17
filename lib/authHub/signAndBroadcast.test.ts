import { cosmos } from '@ixo/impactxclient-sdk';
import Long from 'long';
import { describe, expect, it, vi } from 'vitest';

import { SimulationRejectedError, estimateFee, simulateGas, type TxSimulator } from './signAndBroadcast';

const SEQUENCE = 42;
const signer = {
  getAccounts: async () => [{ address: 'ixo1user', algo: 'secp256k1' as const, pubkey: new Uint8Array() }],
};

/** A TxBody with a message and the smart-account extension, as the signer encodes it. */
const txBodyBytes = cosmos.tx.v1beta1.TxBody.encode(
  cosmos.tx.v1beta1.TxBody.fromPartial({
    messages: [{ typeUrl: '/cosmos.bank.v1beta1.MsgSend', value: new Uint8Array([1, 2, 3]) }],
    memo: 'Airtime swap',
    nonCriticalExtensionOptions: [{ typeUrl: '/ixo.smartaccount.v1beta1.TxExtension', value: new Uint8Array([8, 7]) }],
  }),
).finish();

function simulator(gasUsed: number | Error) {
  const simulate = vi.fn(async (_request: { txBytes: Uint8Array }) => {
    if (gasUsed instanceof Error) throw gasUsed;
    return { gasInfo: { gasWanted: Long.fromNumber(0), gasUsed: Long.fromNumber(gasUsed) } } as any;
  });
  const client: TxSimulator = { cosmos: { tx: { v1beta1: { simulate } } } };
  return { client, simulate };
}

describe('simulateGas', () => {
  it('simulates the exact TxBody with the signer pubkey, the sequence and an empty signature', async () => {
    const { client, simulate } = simulator(123_456);

    await expect(simulateGas(client, signer, txBodyBytes, SEQUENCE)).resolves.toBe(123_456);

    const { txBytes } = simulate.mock.calls[0][0];
    const tx = cosmos.tx.v1beta1.Tx.decode(txBytes);
    // The body goes through untouched: the TxExtension is what the chain's ante handler keys on.
    expect(cosmos.tx.v1beta1.TxBody.encode(tx.body!).finish()).toEqual(txBodyBytes);
    expect(tx.body!.nonCriticalExtensionOptions.map((o) => o.typeUrl)).toEqual([
      '/ixo.smartaccount.v1beta1.TxExtension',
    ]);
    // One signer, one (empty) signature: the authenticators skip verification under simulation.
    expect(tx.authInfo!.signerInfos).toHaveLength(1);
    expect(tx.signatures.map((sig) => sig.length)).toEqual([0]);
    const [signerInfo] = tx.authInfo!.signerInfos;
    expect(Long.fromValue(signerInfo.sequence).toNumber()).toBe(SEQUENCE);
    // The session signer's pubkey is empty on purpose (the chain verifies via the authenticator).
    expect(signerInfo.publicKey?.typeUrl).toBe('/cosmos.crypto.secp256k1.PubKey');
    expect(cosmos.crypto.secp256k1.PubKey.decode(signerInfo.publicKey!.value).key.length).toBe(0);
    expect(signerInfo.modeInfo?.single?.mode).toBe(cosmos.tx.signing.v1beta1.SignMode.SIGN_MODE_DIRECT);
    // No fee in the request: the limit is what the simulation is for.
    expect(tx.authInfo!.fee?.amount).toEqual([]);
  });

  it('refuses an answer without gas info', async () => {
    const simulate = vi.fn(async () => ({} as any));
    const client: TxSimulator = { cosmos: { tx: { v1beta1: { simulate } } } };
    await expect(simulateGas(client, signer, txBodyBytes, SEQUENCE)).rejects.toThrow(/no gas info/);
  });
});

describe('estimateFee', () => {
  it('uses the simulated gas with headroom', async () => {
    const { client } = simulator(200_000);
    await expect(estimateFee(client, signer, txBodyBytes, SEQUENCE, 1, 600_000)).resolves.toEqual({
      amount: [{ denom: 'uixo', amount: '10500' }],
      gas: '300000',
    });
  });

  it("falls back to the caller's limit when the simulation fails", async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { client } = simulator(new Error('rpc down'));
    await expect(estimateFee(client, signer, txBodyBytes, SEQUENCE, 1, 600_000)).resolves.toEqual({
      amount: [{ denom: 'uixo', amount: '21000' }],
      gas: '600000',
    });
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it('falls back on an RPC outage (fetch failure, HTTP / JSON-RPC errors, a missing route)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const outages = [
      new TypeError('fetch failed'),
      new Error('Bad status on response: 503'),
      new Error('Request timed out'),
      new Error('Query failed with (6): unknown query path'),
    ];
    for (const outage of outages) {
      const { client } = simulator(outage);
      await expect(estimateFee(client, signer, txBodyBytes, SEQUENCE, 1)).resolves.toEqual({
        amount: [{ denom: 'uixo', amount: '14875' }],
        gas: '425000',
      });
    }
    warn.mockRestore();
  });

  it('never falls back when the chain ran the simulation and found insufficient funds', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // The exact shape ixo-5 returns (read-only simulate probe, 14 Dec 2026).
    const { client } = simulator(
      new Error(
        "Query failed with (6): rpc error: code = Unknown desc = failed to execute message; message index: 0: spendable balance 0ibc/USDC is smaller than 130940000ibc/USDC: insufficient funds [cosmos/cosmos-sdk@v0.50.10/x/bank/keeper/send.go:279] with gas used: '37871': unknown request",
      ),
    );
    const err = await estimateFee(client, signer, txBodyBytes, SEQUENCE, 1).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SimulationRejectedError);
    expect((err as SimulationRejectedError).reason).toBe('insufficient_funds');
    expect((err as Error).message).toMatch(/insufficient funds/i);
    warn.mockRestore();
  });

  it('never falls back on any other refusal the chain reports (wrong sequence, invalid tx)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { client } = simulator(
      new Error(
        "Query failed with (6): rpc error: code = Unknown desc = account sequence mismatch, expected 1, got 0: incorrect account sequence [cosmos/cosmos-sdk@v0.50.10/x/auth/ante/sigverify.go:290] with gas used: '16427': unknown request",
      ),
    );
    const err = await estimateFee(client, signer, txBodyBytes, SEQUENCE, 1).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SimulationRejectedError);
    expect((err as SimulationRejectedError).reason).toBe('rejected');
    expect((err as Error).message).not.toMatch(/insufficient funds/i);
    warn.mockRestore();
  });

  it('falls back to the per-message estimate without a query client or a limit', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(estimateFee(null, signer, txBodyBytes, SEQUENCE, 2)).resolves.toEqual({
      amount: [{ denom: 'uixo', amount: '29750' }],
      gas: '850000',
    });
    warn.mockRestore();
  });
});
