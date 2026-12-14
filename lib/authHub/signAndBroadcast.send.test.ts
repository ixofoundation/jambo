/**
 * signAndBroadcastWithSessionKey end to end with the chain stubbed: a transaction the chain
 * refuses in simulation is never signed or broadcast; an RPC outage still falls back to the
 * fixed gas. Nothing touches a network.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  simulate: vi.fn(),
  sign: vi.fn(),
  broadcastTx: vi.fn(),
}));

vi.mock('@ixo/impactxclient-sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@ixo/impactxclient-sdk')>();
  return {
    ...actual,
    createSigningClient: async () => ({
      registry: actual.createRegistry(),
      getSequence: async () => ({ accountNumber: 7, sequence: 11 }),
      getChainId: async () => 'ixo-5',
      sign: mocks.sign,
      broadcastTx: mocks.broadcastTx,
      broadcastTimeoutMs: 60_000,
      broadcastPollIntervalMs: 3_000,
    }),
    createQueryClient: async () => ({
      cosmos: {
        tx: { v1beta1: { simulate: mocks.simulate } },
        feegrant: { v1beta1: { allowances: async () => ({ allowances: [] }) } },
      },
    }),
  };
});

import { SignBroadcastError, SimulationRejectedError, signAndBroadcastWithSessionKey } from './signAndBroadcast';

// The public BIP-39 test vector: a throwaway key, never funded.
const TEST_MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

const SEND = {
  address: 'ixo1testwallet',
  messages: [
    {
      typeUrl: '/cosmos.bank.v1beta1.MsgSend',
      value: { fromAddress: 'ixo1testwallet', toAddress: 'ixo1other', amount: [] },
    },
  ],
  sessionMnemonic: TEST_MNEMONIC,
  sessionAuthenticatorId: '1',
  memo: 'Withdraw USDC',
};

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  mocks.simulate.mockReset();
  mocks.sign.mockReset();
  mocks.broadcastTx.mockReset();
  mocks.sign.mockResolvedValue({
    bodyBytes: new Uint8Array([1]),
    authInfoBytes: new Uint8Array([2]),
    signatures: [new Uint8Array([3])],
  });
  mocks.broadcastTx.mockResolvedValue({
    code: 0,
    height: 1,
    transactionHash: 'AB',
    gasUsed: 1,
    gasWanted: 1,
    events: [],
  });
});

describe('signAndBroadcastWithSessionKey', () => {
  it('insufficient funds in simulation: nothing is signed or broadcast, the error says not_sent', async () => {
    mocks.simulate.mockRejectedValue(
      new Error(
        "Query failed with (6): rpc error: code = Unknown desc = failed to execute message; message index: 0: spendable balance 0ibc/USDC is smaller than 130940000ibc/USDC: insufficient funds [cosmos/cosmos-sdk@v0.50.10/x/bank/keeper/send.go:279] with gas used: '37871': unknown request",
      ),
    );
    const onSigned = vi.fn();
    const err = await signAndBroadcastWithSessionKey({ ...SEND, onSigned }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SignBroadcastError);
    expect((err as SignBroadcastError).stage).toBe('not_sent');
    expect((err as SignBroadcastError).original).toBeInstanceOf(SimulationRejectedError);
    expect((err as Error).message).toMatch(/insufficient funds/i);
    expect(mocks.sign).not.toHaveBeenCalled();
    expect(onSigned).not.toHaveBeenCalled();
    expect(mocks.broadcastTx).not.toHaveBeenCalled();
  });

  it('simulation unreachable: still signed and broadcast on the fixed gas', async () => {
    mocks.simulate.mockRejectedValue(new TypeError('fetch failed'));
    await expect(signAndBroadcastWithSessionKey(SEND)).resolves.toMatchObject({ code: 0 });
    expect(mocks.sign).toHaveBeenCalledTimes(1);
    const fee = mocks.sign.mock.calls[0][2];
    expect(fee.gas).toBe('425000');
    expect(mocks.broadcastTx).toHaveBeenCalledTimes(1);
  });
});
