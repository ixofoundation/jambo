/**
 * The off-ramp must never bridge one withdrawal twice (incident 14 Dec 2026, mainnet): the first
 * deposit registration was cut off, a background retry recorded it, but the screen still had the
 * list from before and offered "Complete", which signed a second identical transfer.
 *
 * The real hook runs here (react-test-renderer, no DOM) with the worker, Skip, the signer and
 * the chain stubbed: no network, nothing signed or broadcast.
 */
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { installFakeBrowser } from 'lib/authHub/testing/fakeBrowser';
import { act, render, settle } from 'lib/authHub/testing/render';
import type { OfframpTransaction } from 'lib/yellowcard/offrampClient';

const HASH_1 = 'A1'.repeat(32);
const HASH_2 = 'B2'.repeat(32);
const ADDRESS = 'ixo1testwallet';
// A UUID, like the worker's row ids (the permit's memo marker is `yc:<id>`).
const OFFRAMP_ID = '3f0c2a1e-6f0b-4a53-9b61-0e4f0a1c2d3e';
const RECEIVER = 'inj1receiver';

// The signed-in account (switched by one test).
const account = vi.hoisted(() => ({ address: 'ixo1testwallet', did: 'did:ixo:ixo1testwallet' }));
// The app's chain network (the tests run as mainnet; one switches to testnet).
const network = vi.hoisted(() => ({ value: 'mainnet' }));
vi.mock('@constants/common', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@constants/common')>();
  return {
    ...actual,
    get DefaultChainNetwork() {
      return network.value;
    },
  };
});

const mocks = vi.hoisted(() => ({
  onSign: vi.fn(),
  createOfframp: vi.fn(),
  getOfframp: vi.fn(),
  listOfframps: vi.fn(),
  notifyDeposit: vi.fn(),
  getBridgeReceiver: vi.fn(),
  requestFundingPermit: vi.fn(),
  getBridgeRoute: vi.fn(),
  buildBridgeTx: vi.fn(),
  lookupIxoTx: vi.fn(),
  getWalletBalances: vi.fn(),
}));

vi.mock('@hooks/useAuth', () => ({
  useAuth: () => ({ address: account.address, did: account.did, onSign: mocks.onSign }),
}));
vi.mock('@utils/ucanYellowcard', () => ({ mintOfframpBearer: async () => 'bearer' }));
vi.mock('@utils/ixoTxLookup', () => ({ lookupIxoTx: mocks.lookupIxoTx }));
vi.mock('@utils/usdcBalance', () => ({ getWalletBalances: mocks.getWalletBalances }));
vi.mock('lib/skip/chainAddresses', async (importOriginal) => ({
  ...(await importOriginal<typeof import('lib/skip/chainAddresses')>()),
  routeNeedsRecoveryAddresses: () => false,
  resolvePreSellChainAddresses: () => ({}),
  completeChainAddresses: () => ({}),
}));
vi.mock('lib/skip/skipBridge', async (importOriginal) => ({
  ...(await importOriginal<typeof import('lib/skip/skipBridge')>()),
  getBridgeRoute: mocks.getBridgeRoute,
  buildBridgeTx: mocks.buildBridgeTx,
  trackTx: async () => undefined,
}));
vi.mock('lib/yellowcard/offrampClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('lib/yellowcard/offrampClient')>()),
  createOfframp: mocks.createOfframp,
  getOfframp: mocks.getOfframp,
  listOfframps: mocks.listOfframps,
  notifyDeposit: mocks.notifyDeposit,
  getBridgeReceiver: mocks.getBridgeReceiver,
  requestFundingPermit: mocks.requestFundingPermit,
  fetchOfframpConfig: async () => ({ skip_chain_addresses: {} }),
}));

import useOfframp from './useOfframp';
import { SignBroadcastError } from 'lib/authHub/signAndBroadcast';
import { RequestTimeoutError } from '@utils/fetchTimeout';
import { OfframpCreateConnectionLostError, RampApiError } from 'lib/yellowcard/offrampClient';
import {
  OFFRAMP_ALREADY_UNDER_WAY,
  OFFRAMP_CREATE_CONNECTION_LOST,
  OFFRAMP_NOT_THROUGH,
} from 'lib/yellowcard/offrampDecision';
import { DEPOSIT_RETRY_EVERY_MS, pendingDepositsKey } from 'lib/yellowcard/pendingDeposit';

type Hook = ReturnType<typeof useOfframp>;
let hook: Hook;
function Probe() {
  hook = useOfframp();
  return null;
}

const NOW = Date.UTC(2026, 11, 14, 12, 50, 0);

function row(over: Partial<OfframpTransaction> = {}): OfframpTransaction {
  return {
    id: OFFRAMP_ID,
    status: 'created',
    yc_payment_id: 'yc-1',
    crypto_currency: 'USDC',
    crypto_network: 'BASE',
    deposit_address: '0xdeposit',
    send_amount_usdc: 130.94,
    skip_fee_usd: 0.4,
    amount_usd: 130.5,
    local_currency: 'KES',
    local_amount: 16000,
    converted_amount: null,
    service_fee_usd: 1,
    partner_fee_usd: 0,
    rate: 128,
    expires_at: Math.floor(NOW / 1000) + 3600,
    destination: {},
    channel_id: null,
    channel_type: 'momo',
    refund_address: null,
    skip_tx_hash: null,
    skip_status: null,
    source_denom: null,
    error: null,
    error_detail: null,
    created_at: Math.floor(NOW / 1000),
    updated_at: Math.floor(NOW / 1000),
    ...over,
  };
}

/** The signer: remembers the hash (onSigned, before broadcast), then the chain's answer. */
function signerAnswers(...answers: Array<{ hash: string; outcome: 'ok' | SignBroadcastError['stage'] }>) {
  for (const a of answers) {
    mocks.onSign.mockImplementationOnce(
      async (_msgs: unknown, _label: string, opts: { onSigned?: (h: string) => void }) => {
        opts.onSigned?.(a.hash);
        if (a.outcome === 'ok') return { code: 0, transactionHash: a.hash };
        throw new SignBroadcastError(a.outcome, a.hash, new Error(`broadcast ${a.outcome}`));
      },
    );
  }
}

const WITHDRAW = {
  amountUsdc: 130.94,
  currency: 'KES',
  channelType: 'momo',
  customer: {} as never,
  destination: {} as never,
};

let browser: ReturnType<typeof installFakeBrowser>;

beforeEach(() => {
  network.value = 'mainnet';
  account.address = ADDRESS;
  account.did = `did:ixo:${ADDRESS}`;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  vi.setSystemTime(NOW);
  browser = installFakeBrowser('https://jambo.test/profile/offramp');
  (browser.window as unknown as { localStorage: Storage }).localStorage = browser.localStorage;
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.getBridgeRoute.mockResolvedValue({
    amountOutMicro: '130500000',
    requiredChainAddresses: [],
    usdAmountIn: '130.94',
    usdAmountOut: '130.5',
  });
  mocks.buildBridgeTx.mockResolvedValue({ chainId: 'ixo-5', msgs: [{ typeUrl: '/test.Msg', value: {} }] });
  mocks.getBridgeReceiver.mockResolvedValue({ bridge_receiver: 'inj1receiver' });
  // Plenty of USDC: had the guards not held, a second transfer would have gone out.
  mocks.getWalletBalances.mockResolvedValue({ usdc: { usdcMicro: BigInt(1_000_000_000) }, complete: true });
  mocks.createOfframp.mockResolvedValue({ ...row(), success: true, bridge_receiver: 'inj1receiver' });
  mocks.listOfframps.mockResolvedValue({ success: true, count: 1, transactions: [row()] });
  mocks.getOfframp.mockResolvedValue({ success: true, transaction: row() });
  mocks.lookupIxoTx.mockResolvedValue({ found: false });
  mocks.requestFundingPermit.mockImplementation(async () => granted());
});

/** The worker's 200 with a permit for this withdrawal (`POST /offramp/{id}/fund`). */
function granted(over: Record<string, unknown> = {}) {
  return {
    kind: 'permit' as const,
    permit: {
      id: '0b6c1f0e-6f0b-4a53-9b61-0e4f0a1c2d3e',
      bridge_receiver: RECEIVER,
      memo: `yc:${OFFRAMP_ID}`,
      timeout_height: '20617530',
      chain_height: '20617500',
      expires_in_sec: 168,
      ...over,
    },
    transaction: row(),
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function mount() {
  return render(createElement(Probe));
}

/** Lets the background check run once more (its 15 s cadence). */
async function nextBackgroundRound() {
  await act(async () => {
    vi.advanceTimersByTime(DEPOSIT_RETRY_EVERY_MS + 1);
  });
  await settle();
}

function storeMarker(txHash: string, signedAt = NOW) {
  browser.localStorage.setItem(
    pendingDepositsKey(ADDRESS),
    JSON.stringify({ [OFFRAMP_ID]: { v: 1, offrampId: OFFRAMP_ID, txHash, signedAt, state: 'pending' } }),
  );
}

describe('useOfframp: one withdrawal, one transfer', () => {
  it('registration cut off → background retry records it → "Complete" tapped: no second broadcast', async () => {
    await mount();
    signerAnswers({ hash: HASH_1, outcome: 'ok' });
    // The app's own POST was cut off on the phone ("canceled").
    mocks.notifyDeposit.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await act(async () => {
      await hook.withdraw(WITHDRAW);
    });
    expect(mocks.onSign).toHaveBeenCalledTimes(1);
    expect(hook.depositStates[OFFRAMP_ID]).toBe('pending');

    // The background retry gets through; the worker answers with the recorded row. The list
    // endpoint answers the same from then on.
    const recorded = row({ skip_tx_hash: HASH_1, skip_status: 'broadcast' });
    mocks.notifyDeposit.mockResolvedValueOnce({ success: true, transaction: recorded });
    mocks.listOfframps.mockResolvedValue({ success: true, count: 1, transactions: [recorded] });
    mocks.getOfframp.mockResolvedValue({ success: true, transaction: recorded });
    await nextBackgroundRound();

    expect(mocks.notifyDeposit).toHaveBeenCalledTimes(2);
    expect(mocks.notifyDeposit.mock.calls[1][1]).toMatchObject({ skipTxHash: HASH_1 });
    expect(hook.depositStates[OFFRAMP_ID]).toBeUndefined();

    // "Complete", tapped on a screen still showing the row from before: nothing is signed.
    let result: unknown;
    await act(async () => {
      result = await hook.retryBridge(row()).catch((e: unknown) => e);
    });
    expect(mocks.onSign).toHaveBeenCalledTimes(1);
    expect(result).toBe('in_progress');
    expect(mocks.getOfframp).toHaveBeenCalledTimes(1);
    // And the screen has the recorded transfer (so it does not offer "Complete" at all).
    expect(hook.transactions.find((t) => t.id === OFFRAMP_ID)?.skip_tx_hash).toBe(HASH_1);
  });

  it('after the background retry records it, the list shows it without waiting for the next poll', async () => {
    await mount();
    signerAnswers({ hash: HASH_1, outcome: 'ok' });
    mocks.notifyDeposit.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await act(async () => {
      await hook.withdraw(WITHDRAW);
    });
    // A list read started before the retry (the screen's 10 s poll) answers only after it,
    // with the row from before; reads started after it see the recorded transfer.
    const recorded = row({ skip_tx_hash: HASH_1 });
    let answerOldList: () => void = () => undefined;
    mocks.listOfframps.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answerOldList = () => resolve({ success: true, count: 1, transactions: [row()] });
        }),
    );
    mocks.listOfframps.mockResolvedValue({ success: true, count: 1, transactions: [recorded] });
    const oldList = hook.refreshTransactions();
    mocks.notifyDeposit.mockResolvedValueOnce({ success: true, transaction: recorded });
    await nextBackgroundRound();
    expect(hook.transactions.find((t) => t.id === OFFRAMP_ID)?.skip_tx_hash).toBe(HASH_1);
    await act(async () => {
      answerOldList();
      await oldList;
    });
    expect(hook.transactions.find((t) => t.id === OFFRAMP_ID)?.skip_tx_hash).toBe(HASH_1);
  });

  it('a stale "Complete" whose row the worker has since recorded sends nothing', async () => {
    await mount();
    // The list on screen is from before; the worker has recorded a transfer since.
    const recorded = row({ skip_tx_hash: HASH_1 });
    mocks.getOfframp.mockResolvedValue({ success: true, transaction: recorded });
    mocks.listOfframps.mockResolvedValue({ success: true, count: 1, transactions: [recorded] });
    let result: unknown;
    await act(async () => {
      result = await hook.retryBridge(row());
    });
    expect(result).toBe('in_progress');
    expect(mocks.onSign).not.toHaveBeenCalled();
    expect(hook.transactions[0]?.skip_tx_hash).toBe(HASH_1);
  });

  it('a row past "waiting for your transfer" is never sent again', async () => {
    await mount();
    for (const fresh of [row({ status: 'deposit_submitted' }), row({ skip_status: 'returning_to_ixo' })]) {
      mocks.getOfframp.mockResolvedValueOnce({ success: true, transaction: fresh });
      await act(async () => {
        await hook.retryBridge(row());
      });
    }
    expect(mocks.onSign).not.toHaveBeenCalled();
  });

  it("this browser's earlier transfer went through: it is registered, not sent again", async () => {
    storeMarker(HASH_1);
    // Not in a block yet when the page opens (the background check finds nothing)…
    mocks.lookupIxoTx.mockResolvedValue({ found: false });
    await mount();
    expect(hook.checking[OFFRAMP_ID]).toBe(true);
    // …then it lands, and the customer taps "Complete" before the next background round.
    mocks.lookupIxoTx.mockResolvedValue({ found: true, code: 0 });
    mocks.notifyDeposit.mockResolvedValue({ success: true, transaction: row({ skip_tx_hash: HASH_1 }) });
    let result: unknown;
    await act(async () => {
      result = await hook.retryBridge(row());
    });
    expect(result).toBe('registered');
    expect(mocks.onSign).not.toHaveBeenCalled();
    expect(mocks.notifyDeposit).toHaveBeenCalledWith(
      OFFRAMP_ID,
      expect.objectContaining({ skipTxHash: HASH_1 }),
      'bearer',
    );
  });

  it("this browser's earlier transfer is not settled on chain yet: checking, nothing sent or registered", async () => {
    storeMarker(HASH_1);
    mocks.lookupIxoTx.mockResolvedValue({ found: false });
    await mount();
    let result: unknown;
    await act(async () => {
      result = await hook.retryBridge(row());
    });
    expect(result).toBe('checking');
    expect(hook.checking[OFFRAMP_ID]).toBe(true);
    expect(mocks.onSign).not.toHaveBeenCalled();
    expect(mocks.notifyDeposit).not.toHaveBeenCalled();
    expect(hook.depositStates[OFFRAMP_ID]).toBe('pending');
  });

  it('the chain cannot be asked: nothing is sent', async () => {
    storeMarker(HASH_1);
    mocks.lookupIxoTx.mockResolvedValue(null);
    await mount();
    await act(async () => {
      await hook.retryBridge(row());
    });
    expect(mocks.onSign).not.toHaveBeenCalled();
    expect(mocks.notifyDeposit).not.toHaveBeenCalled();
  });

  it('an earlier transfer that failed on chain may be sent again — and the failed hash is never registered', async () => {
    storeMarker(HASH_1);
    mocks.lookupIxoTx.mockResolvedValue({ found: true, code: 5 });
    signerAnswers({ hash: HASH_2, outcome: 'ok' });
    mocks.notifyDeposit.mockResolvedValue({ success: true, transaction: row({ skip_tx_hash: HASH_2 }) });
    await mount();
    let result: unknown;
    await act(async () => {
      result = await hook.retryBridge(row());
    });
    expect(result).toBe('sent');
    expect(mocks.onSign).toHaveBeenCalledTimes(1);
    expect(mocks.notifyDeposit).toHaveBeenCalledTimes(1);
    expect(mocks.notifyDeposit.mock.calls[0][1]).toMatchObject({ skipTxHash: HASH_2 });
  });
});

describe('useOfframp: only confirmed transfers are registered', () => {
  it('failed in its block: not registered, reported as not through', async () => {
    await mount();
    signerAnswers({ hash: HASH_1, outcome: 'failed_on_chain' });
    await act(async () => {
      await hook.withdraw(WITHDRAW).catch(() => undefined);
    });
    expect(mocks.notifyDeposit).not.toHaveBeenCalled();
    expect(hook.error).toBe(OFFRAMP_NOT_THROUGH);
    expect(hook.depositStates[OFFRAMP_ID]).toBeUndefined();
  });

  it('confirmation timed out, then the chain shows it failed: not registered, reported as not through', async () => {
    await mount();
    signerAnswers({ hash: HASH_1, outcome: 'maybe_sent' });
    mocks.lookupIxoTx.mockResolvedValue({ found: true, code: 5 });
    await act(async () => {
      await hook.withdraw(WITHDRAW);
    });
    expect(mocks.notifyDeposit).not.toHaveBeenCalled();
    expect(hook.error).toBe(OFFRAMP_NOT_THROUGH);
    expect(hook.depositStates[OFFRAMP_ID]).toBeUndefined();
  });

  it('confirmation timed out and the chain does not know it yet: watched, never registered or sent again', async () => {
    await mount();
    signerAnswers({ hash: HASH_1, outcome: 'maybe_sent' });
    mocks.lookupIxoTx.mockResolvedValue({ found: false });
    await act(async () => {
      const pending = hook.withdraw(WITHDRAW);
      // Let the confirmation wait (polls every few seconds) run out.
      for (let i = 0; i < 20; i += 1) {
        await Promise.resolve();
        vi.advanceTimersByTime(3_000);
        await Promise.resolve();
      }
      await pending;
    });
    expect(mocks.notifyDeposit).not.toHaveBeenCalled();
    expect(hook.checking[OFFRAMP_ID]).toBe(true);
    expect(hook.depositStates[OFFRAMP_ID]).toBe('pending');

    // The background check keeps asking; "Complete" sends nothing meanwhile.
    await nextBackgroundRound();
    expect(mocks.notifyDeposit).not.toHaveBeenCalled();
    await act(async () => {
      await hook.retryBridge(row());
    });
    expect(mocks.onSign).toHaveBeenCalledTimes(1);

    // It lands: registered then.
    mocks.lookupIxoTx.mockResolvedValue({ found: true, code: 0 });
    mocks.notifyDeposit.mockResolvedValue({ success: true, transaction: row({ skip_tx_hash: HASH_1 }) });
    await nextBackgroundRound();
    expect(mocks.notifyDeposit).toHaveBeenCalledWith(
      OFFRAMP_ID,
      expect.objectContaining({ skipTxHash: HASH_1 }),
      'bearer',
    );
    expect(hook.checking[OFFRAMP_ID]).toBeUndefined();
  });
});

describe('useOfframp: double taps and the balance', () => {
  it('two "Complete" taps at once: one transfer', async () => {
    signerAnswers({ hash: HASH_1, outcome: 'ok' }, { hash: HASH_2, outcome: 'ok' });
    mocks.notifyDeposit.mockResolvedValue({ success: true, transaction: row({ skip_tx_hash: HASH_1 }) });
    await mount();
    const results: unknown[] = [];
    await act(async () => {
      const first = hook.retryBridge(row());
      const second = hook.retryBridge(row());
      results.push(await first, await second);
    });
    expect(results).toEqual(['sent', 'busy']);
    expect(mocks.onSign).toHaveBeenCalledTimes(1);
  });

  it('two "Withdraw" taps at once: one withdrawal, one transfer', async () => {
    signerAnswers({ hash: HASH_1, outcome: 'ok' }, { hash: HASH_2, outcome: 'ok' });
    mocks.notifyDeposit.mockResolvedValue({ success: true, transaction: row({ skip_tx_hash: HASH_1 }) });
    await mount();
    await act(async () => {
      const first = hook.withdraw(WITHDRAW);
      const second = hook.withdraw(WITHDRAW).catch((e: Error) => e);
      await first;
      expect(await second).toBeInstanceOf(Error);
    });
    expect(mocks.createOfframp).toHaveBeenCalledTimes(1);
    expect(mocks.onSign).toHaveBeenCalledTimes(1);
  });

  it('the USDC read just before signing does not cover it: nothing is signed', async () => {
    mocks.getWalletBalances.mockResolvedValue({ usdc: { usdcMicro: BigInt(0) }, complete: true });
    await mount();
    await act(async () => {
      await hook.retryBridge(row()).catch(() => undefined);
    });
    expect(mocks.onSign).not.toHaveBeenCalled();
    expect(hook.error).toMatch(/doesn’t have enough USDC/);
  });

  it('the balance cannot be read just before signing: nothing is signed', async () => {
    mocks.getWalletBalances.mockResolvedValue({ usdc: { usdcMicro: BigInt(1_000_000_000) }, complete: false });
    await mount();
    await act(async () => {
      await hook.retryBridge(row()).catch(() => undefined);
    });
    expect(mocks.onSign).not.toHaveBeenCalled();
    expect(hook.error).toMatch(/Nothing was sent/);
  });
});

describe('useOfframp: a create the app may not have seen', () => {
  async function withdrawOutcome() {
    let outcome: unknown;
    await act(async () => {
      outcome = await hook.withdraw(WITHDRAW).catch((e: unknown) => e);
    });
    return outcome;
  }

  async function advance(ms: number) {
    await act(async () => {
      vi.advanceTimersByTime(ms);
    });
    await settle();
  }

  it('cut off before the answer: its own line, nothing signed, the list read now (once)', async () => {
    await mount();
    mocks.createOfframp.mockRejectedValueOnce(new TypeError('Load failed'));

    expect(await withdrawOutcome()).toBeInstanceOf(OfframpCreateConnectionLostError);
    // The copy says nothing was sent: the failure came before any signature (fundsMayHaveMoved false).
    expect(hook.error).toBe(OFFRAMP_CREATE_CONNECTION_LOST);
    expect(hook.errorDetails).toBeNull();
    expect(mocks.onSign).not.toHaveBeenCalled();
    expect(mocks.listOfframps).toHaveBeenCalledTimes(1);

    // No later read (the worker no longer finishes a create after a disconnect), and the create
    // itself is never retried.
    await advance(120_000);
    expect(mocks.listOfframps).toHaveBeenCalledTimes(1);
    expect(mocks.createOfframp).toHaveBeenCalledTimes(1);
  });

  it('409 create_in_progress: the list is read now and again when the wait ends', async () => {
    await mount();
    mocks.createOfframp.mockRejectedValueOnce(
      new RampApiError('x', { status: 409, code: 'create_in_progress', serverMessage: 'x', retryAfterSec: 20 }),
    );
    expect(await withdrawOutcome()).toBeInstanceOf(RampApiError);
    expect(hook.errorDetails?.code).toBe('create_in_progress');
    expect(mocks.listOfframps).toHaveBeenCalledTimes(1);

    await advance(19_000);
    expect(mocks.listOfframps).toHaveBeenCalledTimes(1);
    await advance(1_000);
    expect(mocks.listOfframps).toHaveBeenCalledTimes(2);
    expect(mocks.createOfframp).toHaveBeenCalledTimes(1);
    expect(mocks.onSign).not.toHaveBeenCalled();
  });

  it('409 create_blocked: the list is read now (no wait to read it again after)', async () => {
    await mount();
    mocks.createOfframp.mockRejectedValueOnce(
      new RampApiError('x', { status: 409, code: 'create_blocked', serverMessage: 'x' }),
    );
    await withdrawOutcome();
    expect(mocks.listOfframps).toHaveBeenCalledTimes(1);
    await advance(120_000);
    expect(mocks.listOfframps).toHaveBeenCalledTimes(1);
    expect(mocks.createOfframp).toHaveBeenCalledTimes(1);
  });

  it('any other refusal of the create does not re-read the list', async () => {
    await mount();
    mocks.createOfframp.mockRejectedValueOnce(
      new RampApiError('x', { status: 503, code: 'decision_pending', serverMessage: 'x', retryAfterSec: 10 }),
    );
    await withdrawOutcome();
    await advance(60_000);
    expect(mocks.listOfframps).not.toHaveBeenCalled();
  });

  it('the answer is an existing withdrawal past "waiting for your transfer": never bridged', async () => {
    await mount();
    mocks.createOfframp.mockResolvedValueOnce({
      ...row({ status: 'deposit_submitted' }),
      success: true,
      bridge_receiver: 'inj1receiver',
    });
    await withdrawOutcome();
    expect(mocks.onSign).not.toHaveBeenCalled();
    expect(mocks.getWalletBalances).not.toHaveBeenCalled();
    expect(hook.error).toBe(OFFRAMP_ALREADY_UNDER_WAY);
    expect(hook.stage).toBe('error');
    expect(mocks.listOfframps).toHaveBeenCalled();
  });

  it('the list on screen shows a recorded transfer for the returned id: never bridged', async () => {
    mocks.listOfframps.mockResolvedValue({ success: true, count: 1, transactions: [row({ skip_tx_hash: HASH_1 })] });
    await mount();
    await act(async () => {
      await hook.refreshTransactions();
    });
    await withdrawOutcome();
    expect(mocks.onSign).not.toHaveBeenCalled();
    expect(hook.error).toBe(OFFRAMP_ALREADY_UNDER_WAY);
  });

  it('this device signed a transfer for the returned id: never bridged again', async () => {
    storeMarker(HASH_1);
    mocks.lookupIxoTx.mockResolvedValue({ found: false });
    await mount();
    await withdrawOutcome();
    expect(mocks.onSign).not.toHaveBeenCalled();
    expect(hook.error).toBe(OFFRAMP_ALREADY_UNDER_WAY);
  });

  it('"Complete" is sending the returned id right now: never bridged, and no "nothing was sent" line', async () => {
    let answerGet: (v: unknown) => void = () => undefined;
    mocks.getOfframp.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answerGet = resolve;
        }),
    );
    await mount();
    let completing: Promise<unknown> = Promise.resolve();
    await act(async () => {
      completing = hook.retryBridge(row());
    });
    expect(hook.inFlight[OFFRAMP_ID]).toBe(true);

    await withdrawOutcome();
    expect(mocks.onSign).not.toHaveBeenCalled();
    expect(hook.error).toBe(OFFRAMP_ALREADY_UNDER_WAY);
    // "Complete" keeps its own lock.
    expect(hook.inFlight[OFFRAMP_ID]).toBe(true);

    await act(async () => {
      answerGet({ success: true, transaction: row({ skip_tx_hash: HASH_1 }) });
      await completing;
    });
    expect(mocks.onSign).not.toHaveBeenCalled();
  });

  it('a new withdrawal (nothing known about the id) is still bridged once', async () => {
    signerAnswers({ hash: HASH_1, outcome: 'ok' });
    mocks.notifyDeposit.mockResolvedValue({ success: true, transaction: row({ skip_tx_hash: HASH_1 }) });
    mocks.listOfframps.mockResolvedValue({ success: true, count: 1, transactions: [row()] });
    await mount();
    await act(async () => {
      await hook.refreshTransactions();
    });
    await withdrawOutcome();
    expect(mocks.onSign).toHaveBeenCalledTimes(1);
    expect(hook.error).toBeNull();
  });
});

describe('useOfframp: the defensive check before a new withdrawal is signed is conservative', () => {
  it('a create answer that is not `created` (here `pending_settlement`) is never bridged', async () => {
    mocks.createOfframp.mockResolvedValueOnce({
      ...row({ status: 'pending_settlement' }),
      success: true,
      bridge_receiver: 'inj1receiver',
    });
    await mount();
    await act(async () => {
      await hook.withdraw(WITHDRAW);
    });
    expect(mocks.onSign).not.toHaveBeenCalled();
    expect(hook.error).toBe(OFFRAMP_ALREADY_UNDER_WAY);
    expect(mocks.listOfframps).toHaveBeenCalled();
  });

  it.each([
    ['a status other than `created`', { status: 'pending_settlement' }],
    ['a bridge status', { skip_status: 'returning_to_ixo' }],
  ])('a list row for the returned id with %s: never bridged', async (_, over) => {
    mocks.listOfframps.mockResolvedValue({ success: true, count: 1, transactions: [row(over)] });
    await mount();
    await act(async () => {
      await hook.refreshTransactions();
    });
    await act(async () => {
      await hook.withdraw(WITHDRAW);
    });
    expect(mocks.onSign).not.toHaveBeenCalled();
    expect(hook.error).toBe(OFFRAMP_ALREADY_UNDER_WAY);
  });

  it('a pending list read is dropped when the signed-in account changes', async () => {
    const rendered = await mount();
    mocks.createOfframp.mockRejectedValueOnce(
      new RampApiError('x', { status: 409, code: 'create_in_progress', serverMessage: 'x', retryAfterSec: 20 }),
    );
    await act(async () => {
      await hook.withdraw(WITHDRAW).catch(() => undefined);
    });
    expect(mocks.listOfframps).toHaveBeenCalledTimes(1);
    account.address = 'ixo1otherwallet';
    account.did = 'did:ixo:ixo1otherwallet';
    await act(async () => {
      rendered.renderer.update(createElement(Probe));
    });
    await settle();
    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });
    await settle();
    expect(mocks.listOfframps).toHaveBeenCalledTimes(1);
  });

  it('a pending list read is dropped by the next withdrawal', async () => {
    await mount();
    mocks.createOfframp.mockRejectedValueOnce(
      new RampApiError('x', { status: 409, code: 'create_in_progress', serverMessage: 'x', retryAfterSec: 20 }),
    );
    await act(async () => {
      await hook.withdraw(WITHDRAW).catch(() => undefined);
    });
    // The next withdrawal is refused by the decision rail (no list read of its own).
    mocks.createOfframp.mockRejectedValueOnce(
      new RampApiError('x', { status: 503, code: 'decision_pending', serverMessage: 'x', retryAfterSec: 10 }),
    );
    await act(async () => {
      await hook.withdraw(WITHDRAW).catch(() => undefined);
    });
    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });
    await settle();
    expect(mocks.listOfframps).toHaveBeenCalledTimes(1);
  });
});

describe('useOfframp: the funding permit (yellowcard-worker CLIENT CONTRACT)', () => {
  const HOLDER_RE = /^[A-Za-z0-9_-]{16,64}$/;

  function refused(code: string, extra: Record<string, unknown> = {}, status = 409) {
    return { kind: 'refused' as const, status, code, ...extra };
  }

  async function complete(tx: OfframpTransaction = row()) {
    let result: unknown;
    await act(async () => {
      result = await hook.retryBridge(tx).catch((e: unknown) => e);
    });
    return result;
  }

  it('first send: permit asked after the balance read, then ONE signature with the marker memo and the TX timeout height', async () => {
    signerAnswers({ hash: HASH_1, outcome: 'ok' });
    mocks.notifyDeposit.mockResolvedValue({ success: true, transaction: row({ skip_tx_hash: HASH_1 }) });
    await mount();
    await act(async () => {
      await hook.withdraw(WITHDRAW);
    });
    expect(mocks.requestFundingPermit).toHaveBeenCalledTimes(1);
    const [id, body, bearer] = mocks.requestFundingPermit.mock.calls[0];
    expect(id).toBe(OFFRAMP_ID);
    expect(body).toEqual({ holder: expect.stringMatching(HOLDER_RE), signer: 'local' });
    expect(bearer).toBe('bearer');
    // Order: balance read → permit → signature (nothing in between waits on the person).
    expect(mocks.getWalletBalances.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.requestFundingPermit.mock.invocationCallOrder[0],
    );
    expect(mocks.requestFundingPermit.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.onSign.mock.invocationCallOrder[0],
    );
    expect(mocks.onSign).toHaveBeenCalledTimes(1);
    const options = mocks.onSign.mock.calls[0][2];
    expect(options.memo).toBe(`Withdraw USDC yc:${OFFRAMP_ID}`);
    expect(options.timeoutHeight).toBe('20617530');
    expect(hook.error).toBeNull();
  });

  it.each<[string, ReturnType<typeof refused>, RegExp]>([
    ['already_funded', refused('already_funded', { transaction: row({ skip_tx_hash: HASH_1 }) }), /already on its way/],
    [
      'funding_in_progress',
      refused('funding_in_progress', { retryAfterSec: 150 }),
      /still being finished.*about 3 minutes.*Nothing was sent from this screen/,
    ],
    ['funding_unclear', refused('funding_unclear'), /may already have been sent.*don’t send again/],
    ['not_fundable expiring', refused('not_fundable', { reason: 'expiring' }), /has closed.*start a new withdrawal/],
    ['not_fundable status', refused('not_fundable', { reason: 'status' }), /has closed.*start a new withdrawal/],
    ['not_fundable legacy', refused('not_fundable', { reason: 'legacy' }), /can’t be finished here/],
    [
      'not_fundable no_deposit_address',
      refused('not_fundable', { reason: 'no_deposit_address' }),
      /can’t be finished here/,
    ],
    [
      'funding_check_unavailable',
      refused('funding_check_unavailable', { retryAfterSec: 5 }, 503),
      /couldn’t check this withdrawal.*Nothing was sent/,
    ],
    [
      'verification_unavailable',
      refused('verification_unavailable', { retryAfterSec: 10 }, 503),
      /couldn’t check this withdrawal.*Nothing was sent/,
    ],
    ['unsupported_account', refused('unsupported_account', {}, 403), /can’t send withdrawals from here/],
    ['a worker without /fund (404)', refused('funding_check_unavailable', {}, 404), /couldn’t check this withdrawal/],
    ['429 rate_limited', refused('rate_limited', { retryAfterSec: 60 }, 429), /Too many attempts/],
  ])(
    '"Complete" refused (%s): nothing signed, Jambo’s copy under the row, the row re-read',
    async (_, answer, copy) => {
      mocks.requestFundingPermit.mockResolvedValue(answer);
      await mount();
      mocks.listOfframps.mockClear();
      const result = await complete();
      expect(result).toBeInstanceOf(Error);
      expect(mocks.onSign).not.toHaveBeenCalled();
      expect(mocks.requestFundingPermit).toHaveBeenCalledTimes(1);
      expect(hook.fundingNotices[OFFRAMP_ID]?.message).toMatch(copy);
      expect(hook.error).toMatch(copy);
      // Never the worker's own sentence.
      expect(hook.error).not.toMatch(/You don’t need to send it again/);
      expect(mocks.listOfframps).toHaveBeenCalled();
      expect(hook.depositStates[OFFRAMP_ID]).toBeUndefined();
    },
  );

  it('already_funded: the row the worker sent shows its transfer at once', async () => {
    mocks.requestFundingPermit.mockResolvedValue(
      refused('already_funded', { transaction: row({ skip_tx_hash: HASH_1 }) }),
    );
    // The list read that follows is slow; the row from /fund is already there.
    mocks.listOfframps.mockImplementation(() => new Promise(() => undefined));
    await mount();
    await complete();
    expect(hook.transactions.find((t) => t.id === OFFRAMP_ID)?.skip_tx_hash).toBe(HASH_1);
  });

  it('funding_in_progress: the wait from retryAfterSec is kept for the countdown', async () => {
    mocks.requestFundingPermit.mockResolvedValue(refused('funding_in_progress', { retryAfterSec: 150 }));
    await mount();
    await complete();
    expect(hook.fundingNotices[OFFRAMP_ID]).toEqual({
      message: expect.stringMatching(/about 3 minutes/),
      retry: true,
      retryAt: NOW + 150_000,
    });
  });

  it('first send refused: nothing signed; the form says to finish it from the list (not to withdraw again)', async () => {
    mocks.requestFundingPermit.mockResolvedValue(refused('funding_check_unavailable', { retryAfterSec: 5 }, 503));
    await mount();
    await act(async () => {
      await hook.withdraw(WITHDRAW).catch(() => undefined);
    });
    expect(mocks.onSign).not.toHaveBeenCalled();
    expect(mocks.createOfframp).toHaveBeenCalledTimes(1);
    expect(hook.error).toBe(
      'We couldn’t check this withdrawal just now. Nothing was sent. Try again in a moment. You can finish it from “Your withdrawals” below.',
    );
    expect(hook.errorDetails).toBeNull();
    expect(hook.fundingNotices[OFFRAMP_ID]?.retryAt).toBe(NOW + 5_000);
    expect(hook.inFlight[OFFRAMP_ID]).toBeUndefined();
  });

  it('a lost /fund answer is asked again ONCE with the same holder, then signed once', async () => {
    mocks.requestFundingPermit.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    signerAnswers({ hash: HASH_1, outcome: 'ok' });
    mocks.notifyDeposit.mockResolvedValue({ success: true, transaction: row({ skip_tx_hash: HASH_1 }) });
    await mount();
    expect(await complete()).toBe('sent');
    expect(mocks.requestFundingPermit).toHaveBeenCalledTimes(2);
    const [first, second] = mocks.requestFundingPermit.mock.calls.map((c) => c[1].holder);
    expect(second).toBe(first);
    expect(mocks.onSign).toHaveBeenCalledTimes(1);
  });

  it('lost twice: nothing signed, "couldn’t check", no third ask', async () => {
    mocks.requestFundingPermit.mockRejectedValue(new TypeError('Failed to fetch'));
    await mount();
    await complete();
    expect(mocks.requestFundingPermit).toHaveBeenCalledTimes(2);
    expect(mocks.onSign).not.toHaveBeenCalled();
    expect(hook.fundingNotices[OFFRAMP_ID]?.message).toMatch(/couldn’t check this withdrawal/);
  });

  it('an answer that was read is never repeated, even a 503', async () => {
    mocks.requestFundingPermit.mockResolvedValue(refused('funding_check_unavailable', { retryAfterSec: 5 }, 503));
    await mount();
    await complete();
    expect(mocks.requestFundingPermit).toHaveBeenCalledTimes(1);
  });

  it('the permit names another receiver than the transfer was built for: nothing signed', async () => {
    mocks.requestFundingPermit.mockResolvedValue(granted({ bridge_receiver: 'inj1somebodyelse' }));
    await mount();
    await complete();
    expect(mocks.onSign).not.toHaveBeenCalled();
    expect(hook.fundingNotices[OFFRAMP_ID]?.message).toMatch(/couldn’t prepare your transfer, so nothing was sent/);
  });

  it.each([
    ['a marker for another withdrawal', { memo: 'yc:00000000-0000-4000-8000-000000000000' }],
    ['timeout height 0', { timeout_height: '0' }],
    ['a height far ahead of the chain', { timeout_height: '20699999' }],
  ])('a permit with %s: nothing signed', async (_, over) => {
    mocks.requestFundingPermit.mockResolvedValue(granted(over));
    await mount();
    await complete();
    expect(mocks.onSign).not.toHaveBeenCalled();
  });

  it('permit:null, not_applicable on testnet: signed as that network always did (no marker, no height)', async () => {
    network.value = 'testnet';
    mocks.requestFundingPermit.mockResolvedValue({ kind: 'not_applicable', transaction: row() });
    signerAnswers({ hash: HASH_1, outcome: 'ok' });
    mocks.notifyDeposit.mockResolvedValue({ success: true, transaction: row({ skip_tx_hash: HASH_1 }) });
    await mount();
    expect(await complete(row({ funding: { state: 'not_applicable' } }))).toBe('sent');
    expect(mocks.onSign).toHaveBeenCalledTimes(1);
    const options = mocks.onSign.mock.calls[0][2];
    expect(options.memo).toBe('Withdraw USDC');
    expect('timeoutHeight' in options).toBe(false);
  });

  it('permit:null, not_applicable from a worker on MAINNET: nothing signed (fail closed)', async () => {
    mocks.requestFundingPermit.mockResolvedValue({ kind: 'not_applicable', transaction: row() });
    await mount();
    await complete();
    expect(mocks.onSign).not.toHaveBeenCalled();
    expect(hook.fundingNotices[OFFRAMP_ID]?.message).toMatch(/couldn’t check this withdrawal/);
  });

  it('"Complete" on an unfunded pending_settlement row (funding open): asks the permit and signs once', async () => {
    const waiting = row({ status: 'pending_settlement', funding: { state: 'open' } });
    mocks.getOfframp.mockResolvedValue({ success: true, transaction: waiting });
    signerAnswers({ hash: HASH_1, outcome: 'ok' });
    mocks.notifyDeposit.mockResolvedValue({
      success: true,
      transaction: row({ status: 'pending_settlement', skip_tx_hash: HASH_1 }),
    });
    await mount();
    expect(await complete(waiting)).toBe('sent');
    expect(mocks.requestFundingPermit).toHaveBeenCalledTimes(1);
    expect(mocks.onSign).toHaveBeenCalledTimes(1);
    expect(mocks.onSign.mock.calls[0][2]).toMatchObject({
      memo: `Withdraw USDC yc:${OFFRAMP_ID}`,
      timeoutHeight: '20617530',
    });
    expect(hook.fundingNotices[OFFRAMP_ID]).toBeUndefined();
  });

  it('"Complete" on an unfunded pending_settlement row the worker refuses: a message, never a silent spin', async () => {
    const waiting = row({ status: 'pending_settlement', funding: { state: 'claimed' } });
    mocks.getOfframp.mockResolvedValue({ success: true, transaction: waiting });
    mocks.requestFundingPermit.mockResolvedValue(refused('funding_in_progress', { retryAfterSec: 120 }));
    await mount();
    await complete(waiting);
    expect(mocks.onSign).not.toHaveBeenCalled();
    expect(hook.fundingNotices[OFFRAMP_ID]?.message).toMatch(/This withdrawal is still being finished/);
    expect(hook.inFlight[OFFRAMP_ID]).toBeUndefined();
  });

  it.each<[string, Partial<OfframpTransaction>, RegExp]>([
    [
      'a worker before the permit (no funding field), pending_settlement',
      { status: 'pending_settlement' },
      /no longer waiting for a transfer/,
    ],
    ['funding closed', { funding: { state: 'closed' } }, /no longer waiting for a transfer/],
    ['funding blocked', { funding: { state: 'blocked' } }, /may already have been sent/],
    ['funding funded', { funding: { state: 'funded' } }, /already on its way/],
    ['expiring', { funding: { state: 'open' }, expires_at: Math.floor(NOW / 1000) + 60 }, /has closed/],
  ])(
    '"Complete" stopped by the local check (%s): nothing asked or signed, and the row says why',
    async (_, over, copy) => {
      mocks.getOfframp.mockResolvedValue({ success: true, transaction: row(over) });
      await mount();
      expect(await complete()).toBe('in_progress');
      expect(mocks.requestFundingPermit).not.toHaveBeenCalled();
      expect(mocks.onSign).not.toHaveBeenCalled();
      expect(hook.fundingNotices[OFFRAMP_ID]?.message).toMatch(copy);
    },
  );

  it('a new withdrawal whose create answer is pending_settlement with funding open is sent under the permit', async () => {
    mocks.createOfframp.mockResolvedValueOnce({
      ...row({ status: 'pending_settlement', funding: { state: 'open' } }),
      success: true,
      bridge_receiver: RECEIVER,
    });
    signerAnswers({ hash: HASH_1, outcome: 'ok' });
    mocks.notifyDeposit.mockResolvedValue({ success: true, transaction: row({ skip_tx_hash: HASH_1 }) });
    await mount();
    await act(async () => {
      await hook.withdraw(WITHDRAW);
    });
    expect(mocks.onSign).toHaveBeenCalledTimes(1);
    expect(mocks.requestFundingPermit).toHaveBeenCalledTimes(1);
  });

  it('background loops never ask for a permit', async () => {
    storeMarker(HASH_1);
    mocks.lookupIxoTx.mockResolvedValue({ found: false });
    await mount();
    for (let i = 0; i < 4; i += 1) await nextBackgroundRound();
    // It lands: registered, still without a permit.
    mocks.lookupIxoTx.mockResolvedValue({ found: true, code: 0 });
    mocks.notifyDeposit.mockResolvedValue({ success: true, transaction: row({ skip_tx_hash: HASH_1 }) });
    await nextBackgroundRound();
    expect(mocks.notifyDeposit).toHaveBeenCalled();
    expect(mocks.requestFundingPermit).not.toHaveBeenCalled();
    expect(mocks.onSign).not.toHaveBeenCalled();
  });

  it('the chain refused the tx for its timeout height: nothing sent, "took too long", and the next Complete asks with a NEW holder', async () => {
    mocks.onSign.mockImplementationOnce(async () => {
      throw new SignBroadcastError(
        'not_sent',
        null,
        new Error('block height: 20617600, timeout height: 20617530: tx timeout height'),
      );
    });
    await mount();
    await complete();
    expect(hook.fundingNotices[OFFRAMP_ID]?.message).toBe(
      'That took a little too long, so nothing was sent. Your USDC is still in your wallet. Please try again.',
    );
    expect(hook.error).toMatch(/took a little too long/);
    expect(hook.depositStates[OFFRAMP_ID]).toBeUndefined();

    signerAnswers({ hash: HASH_2, outcome: 'ok' });
    mocks.notifyDeposit.mockResolvedValue({ success: true, transaction: row({ skip_tx_hash: HASH_2 }) });
    expect(await complete()).toBe('sent');
    const holders = mocks.requestFundingPermit.mock.calls.map((c) => c[1].holder);
    expect(holders).toHaveLength(2);
    expect(holders[1]).not.toBe(holders[0]);
    expect(mocks.onSign).toHaveBeenCalledTimes(2);
  });

  it('after a signature whose outcome is unknown, nothing is signed again on its own — nor on "Complete" while unsettled', async () => {
    signerAnswers({ hash: HASH_1, outcome: 'maybe_sent' });
    mocks.lookupIxoTx.mockResolvedValue({ found: false });
    await mount();
    await act(async () => {
      const pending = hook.retryBridge(row());
      // Let the confirmation wait (polls every few seconds, 30 s) run out.
      await vi.advanceTimersByTimeAsync(40_000);
      await pending;
    });
    expect(mocks.onSign).toHaveBeenCalledTimes(1);
    expect(hook.depositStates[OFFRAMP_ID]).toBe('pending');
    for (let i = 0; i < 3; i += 1) await nextBackgroundRound();
    expect(await complete()).toBe('checking');
    expect(mocks.onSign).toHaveBeenCalledTimes(1);
    expect(mocks.requestFundingPermit).toHaveBeenCalledTimes(1);
  });

  it('every signing attempt has its own holder; one holder never signs twice', async () => {
    signerAnswers({ hash: HASH_1, outcome: 'failed_on_chain' }, { hash: HASH_2, outcome: 'ok' });
    mocks.notifyDeposit.mockResolvedValue({ success: true, transaction: row({ skip_tx_hash: HASH_2 }) });
    await mount();
    await complete();
    await complete();
    expect(mocks.onSign).toHaveBeenCalledTimes(2);
    const holders = mocks.requestFundingPermit.mock.calls.map((c) => c[1].holder);
    expect(new Set(holders).size).toBe(2);
  });

  it('400 on /fund: the calm "can’t be finished from here" line, no countdown, the list read again', async () => {
    mocks.requestFundingPermit.mockResolvedValue(refused('bad_request', {}, 400));
    await mount();
    mocks.listOfframps.mockClear();
    await complete();
    expect(mocks.onSign).not.toHaveBeenCalled();
    expect(hook.fundingNotices[OFFRAMP_ID]).toEqual({
      message: 'This withdrawal can’t be finished from here. Check “Your withdrawals”.',
      retry: false,
      retryAt: null,
    });
    expect(mocks.listOfframps).toHaveBeenCalled();
  });

  it('401 on /fund: the session line the other calls use, no countdown, nothing signed', async () => {
    mocks.requestFundingPermit.mockResolvedValue(refused('unauthorized', {}, 401));
    await mount();
    await complete();
    expect(mocks.onSign).not.toHaveBeenCalled();
    expect(hook.fundingNotices[OFFRAMP_ID]).toEqual({
      message: 'Your session has ended. Please sign in again — nothing was sent.',
      retry: false,
      retryAt: null,
    });
    expect(hook.error).toBe('Your session has ended. Please sign in again — nothing was sent.');
  });

  it('a /fund answer that stalls past its 15 s (headers or body) counts as lost: one repeat, then nothing signed and the lock released', async () => {
    mocks.requestFundingPermit.mockRejectedValue(new RequestTimeoutError('https://worker/offramp/x/fund', 15_000));
    await mount();
    await complete();
    expect(mocks.requestFundingPermit).toHaveBeenCalledTimes(2);
    expect(mocks.onSign).not.toHaveBeenCalled();
    expect(hook.inFlight[OFFRAMP_ID]).toBeUndefined();
    expect(hook.fundingNotices[OFFRAMP_ID]?.message).toMatch(/couldn’t check this withdrawal/);
  });

  it('failed_on_chain with code 30 (tx timeout height in its block): "took too long, nothing was sent", record dropped', async () => {
    mocks.onSign.mockImplementationOnce(async (_m: unknown, _l: string, opts: { onSigned?: (h: string) => void }) => {
      opts.onSigned?.(HASH_1);
      throw new SignBroadcastError(
        'failed_on_chain',
        HASH_1,
        new Error(
          `Error when broadcasting tx ${HASH_1} at height 20617531. Code: 30; Raw log: block height: 20617531, timeout height: 20617530: tx timeout height`,
        ),
      );
    });
    await mount();
    await complete();
    expect(hook.fundingNotices[OFFRAMP_ID]?.message).toBe(
      'That took a little too long, so nothing was sent. Your USDC is still in your wallet. Please try again.',
    );
    expect(hook.depositStates[OFFRAMP_ID]).toBeUndefined();
    expect(mocks.notifyDeposit).not.toHaveBeenCalled();
  });
});
