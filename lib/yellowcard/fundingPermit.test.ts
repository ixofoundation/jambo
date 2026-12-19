import { describe, expect, it } from 'vitest';

import type { FundingPermit, OfframpTransaction } from 'lib/yellowcard/offrampClient';
import {
  FUNDING_ALREADY_FUNDED_MESSAGE,
  FUNDING_CANNOT_FINISH_MESSAGE,
  FUNDING_CHECK_UNAVAILABLE_MESSAGE,
  FUNDING_CLOSED_MESSAGE,
  FUNDING_NOT_PREPARED_MESSAGE,
  FUNDING_TOO_SLOW_MESSAGE,
  FUNDING_UNCLEAR_MESSAGE,
  FUNDING_UNSUPPORTED_ACCOUNT_MESSAGE,
  PERMIT_MISMATCH_CODE,
  TIMEOUT_HEIGHT_CODE,
  checkPermit,
  completeOffered,
  fundingInProgressMessage,
  fundingRefusalView,
  fundingStatusLabel,
  newFundingHolder,
  permitDecision,
  rowFundingBlock,
} from './fundingPermit';

const ID = '3f0c2a1e-6f0b-4a53-9b61-0e4f0a1c2d3e';
const RECEIVER = 'inj1receiver';
const NOW = Date.UTC(2026, 11, 19, 12, 0, 0);

function permit(over: Partial<FundingPermit> = {}): FundingPermit {
  return {
    id: '0b6c1f0e-6f0b-4a53-9b61-0e4f0a1c2d3e',
    bridge_receiver: RECEIVER,
    memo: `yc:${ID}`,
    timeout_height: '20617530',
    chain_height: '20617500',
    expires_in_sec: 168,
    ...over,
  };
}

const expected = { offrampId: ID, bridgeReceiver: RECEIVER };

describe('checkPermit', () => {
  it('accepts the worker permit for this withdrawal and receiver', () => {
    expect(checkPermit(permit(), expected)).toEqual({
      memo: `yc:${ID}`,
      timeoutHeight: '20617530',
      bridgeReceiver: RECEIVER,
    });
  });

  it.each<[string, Partial<FundingPermit>]>([
    ['another receiver', { bridge_receiver: 'inj1other' }],
    ['a marker for another withdrawal', { memo: 'yc:00000000-0000-4000-8000-000000000000' }],
    ['a marker that is not one word', { memo: `yc:${ID} extra` }],
    ['no marker', { memo: '' }],
    ['timeout height 0 (no timeout)', { timeout_height: '0' }],
    ['timeout height not decimal', { timeout_height: '0x10' }],
    ['timeout height with a leading zero', { timeout_height: '020617530' }],
    ['timeout height at the read height', { timeout_height: '20617500' }],
    ['timeout height below the read height', { timeout_height: '20617499' }],
    ['timeout height far ahead', { timeout_height: '20617701' }],
    ['timeout height past uint64', { timeout_height: '18446744073709551616', chain_height: '18446744073709551600' }],
    ['no chain height', { chain_height: undefined as unknown as string }],
    ['a number instead of a string', { timeout_height: 20617530 as unknown as string }],
  ])('refuses %s', (_, over) => {
    expect(checkPermit(permit(over), expected)).toBeNull();
  });

  it('the marker id is compared case-insensitively (the worker lower-cases ids)', () => {
    expect(checkPermit(permit({ memo: `yc:${ID.toUpperCase()}` }), expected)).not.toBeNull();
  });

  it('accepts up to 200 blocks ahead (the worker grants 30)', () => {
    expect(checkPermit(permit({ timeout_height: '20617700' }), expected)).not.toBeNull();
  });
});

describe('permitDecision', () => {
  it('permit → bound: `Withdraw USDC yc:<id>` and the permit height', () => {
    expect(permitDecision({ kind: 'permit', permit: permit() }, { ...expected, network: 'mainnet' })).toEqual({
      kind: 'bound',
      memo: `Withdraw USDC yc:${ID}`,
      timeoutHeight: '20617530',
    });
  });

  it('a permit for another receiver → refused, nothing to sign', () => {
    expect(
      permitDecision(
        { kind: 'permit', permit: permit({ bridge_receiver: 'inj1x' }) },
        { ...expected, network: 'mainnet' },
      ),
    ).toEqual({ kind: 'refused', refusal: { kind: 'refused', status: 200, code: PERMIT_MISMATCH_CODE } });
  });

  it('not_applicable → unbound off mainnet, refused on mainnet', () => {
    expect(permitDecision({ kind: 'not_applicable' }, { ...expected, network: 'testnet' })).toEqual({
      kind: 'unbound',
    });
    expect(permitDecision({ kind: 'not_applicable' }, { ...expected, network: 'devnet' })).toEqual({ kind: 'unbound' });
    const onMainnet = permitDecision({ kind: 'not_applicable' }, { ...expected, network: 'mainnet' });
    expect(onMainnet.kind).toBe('refused');
    expect(onMainnet.kind === 'refused' && onMainnet.refusal.code).toBe('funding_check_unavailable');
  });

  it('a refusal stays a refusal', () => {
    const refusal = { kind: 'refused' as const, status: 409, code: 'already_funded' };
    expect(permitDecision(refusal, { ...expected, network: 'mainnet' })).toEqual({ kind: 'refused', refusal });
  });
});

describe('fundingRefusalView: Jambo’s own copy per code', () => {
  it.each([
    ['already_funded', undefined, FUNDING_ALREADY_FUNDED_MESSAGE, false],
    ['funding_unclear', undefined, FUNDING_UNCLEAR_MESSAGE, false],
    ['not_fundable', 'status', FUNDING_CLOSED_MESSAGE, false],
    ['not_fundable', 'expiring', FUNDING_CLOSED_MESSAGE, false],
    ['not_fundable', 'legacy', FUNDING_CANNOT_FINISH_MESSAGE, false],
    ['not_fundable', 'no_deposit_address', FUNDING_CANNOT_FINISH_MESSAGE, false],
    ['unsupported_account', undefined, FUNDING_UNSUPPORTED_ACCOUNT_MESSAGE, false],
    ['funding_check_unavailable', undefined, FUNDING_CHECK_UNAVAILABLE_MESSAGE, true],
    ['verification_unavailable', undefined, FUNDING_CHECK_UNAVAILABLE_MESSAGE, true],
    [TIMEOUT_HEIGHT_CODE, undefined, FUNDING_TOO_SLOW_MESSAGE, true],
    [PERMIT_MISMATCH_CODE, undefined, FUNDING_NOT_PREPARED_MESSAGE, true],
    ['something_new', undefined, FUNDING_CHECK_UNAVAILABLE_MESSAGE, true],
  ])('%s (%s)', (code, reason, message, retry) => {
    const view = fundingRefusalView({ code, reason, status: 409 });
    expect(view.message).toBe(message);
    expect(view.retry).toBe(retry);
  });

  it('funding_in_progress: minutes from retryAfterSec, rounded up, and the wait', () => {
    const view = fundingRefusalView({ code: 'funding_in_progress', retryAfterSec: 150, status: 409 });
    expect(view.message).toBe(
      'This withdrawal is still being finished. Try again in about 3 minutes. Nothing was sent from this screen.',
    );
    expect(view.retryAfterSec).toBe(150);
    expect(fundingInProgressMessage(20)).toContain('about 1 minute.');
  });

  it('the waits the worker gives are kept; without one, the contract’s', () => {
    expect(fundingRefusalView({ code: 'funding_check_unavailable', retryAfterSec: 5, status: 503 }).retryAfterSec).toBe(
      5,
    );
    expect(fundingRefusalView({ code: 'verification_unavailable', status: 503 }).retryAfterSec).toBe(10);
    expect(fundingRefusalView({ code: 'rate_limited', status: 429 }).retryAfterSec).toBe(60);
  });

  it('the in-progress line is true whether this screen or another holds the permit', () => {
    const { message } = fundingRefusalView({ code: 'funding_in_progress', retryAfterSec: 60, status: 409 });
    expect(message).toBe(
      'This withdrawal is still being finished. Try again in about 1 minute. Nothing was sent from this screen.',
    );
    expect(message).not.toMatch(/Another screen/);
  });

  it('400 (bad_request, or any 400): the calm "can’t be finished from here" line, no retry, no wait', () => {
    for (const r of [
      { code: 'bad_request', status: 400 },
      { code: 'some_code', status: 400 },
    ]) {
      expect(fundingRefusalView(r)).toEqual({
        message: 'This withdrawal can’t be finished from here. Check “Your withdrawals”.',
        retry: false,
        retryAfterSec: 0,
      });
    }
  });

  it('401 (unauthorized, or any 401): the session line the other calls use, no retry, no wait', () => {
    for (const r of [
      { code: 'unauthorized', status: 401 },
      { code: 'invalid_ucan', status: 401 },
    ]) {
      expect(fundingRefusalView(r)).toEqual({
        message: 'Your session has ended. Please sign in again — nothing was sent.',
        retry: false,
        retryAfterSec: 0,
      });
    }
  });

  it('no copy ever repeats the worker’s message', () => {
    for (const code of ['already_funded', 'funding_in_progress', 'funding_unclear', 'not_fundable']) {
      expect(fundingRefusalView({ code, status: 409 }).message).not.toMatch(/You don’t need to send it again/);
    }
  });
});

function row(over: Partial<OfframpTransaction> = {}): OfframpTransaction {
  return {
    id: ID,
    status: 'pending_settlement',
    yc_payment_id: 'yc-1',
    crypto_currency: 'USDC',
    crypto_network: 'BASE',
    deposit_address: '0xdeposit',
    send_amount_usdc: 10,
    skip_fee_usd: 0.1,
    amount_usd: 9.9,
    local_currency: 'KES',
    local_amount: 1200,
    converted_amount: null,
    service_fee_usd: 0,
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
    funding: { state: 'open' },
    created_at: Math.floor(NOW / 1000),
    updated_at: Math.floor(NOW / 1000),
    ...over,
  };
}

describe('rowFundingBlock / completeOffered: "Complete" follows funding.state', () => {
  it.each(['created', 'pending_settlement', 'pending_approval'])('open / claimed in %s: offered', (status) => {
    for (const state of ['open', 'claimed']) {
      expect(rowFundingBlock(row({ status, funding: { state } }))).toBeNull();
      expect(completeOffered(row({ status, funding: { state } }), NOW)).toBe(true);
    }
  });

  it.each<[string, Partial<OfframpTransaction>, string]>([
    ['funded', { funding: { state: 'funded' } }, 'recorded'],
    ['a recorded hash', { skip_tx_hash: 'AB'.repeat(32) }, 'recorded'],
    ['blocked', { funding: { state: 'blocked' } }, 'unclear'],
    ['closed', { funding: { state: 'closed' } }, 'moved_on'],
    ['an unknown state', { funding: { state: 'mystery' } }, 'moved_on'],
    ['open but deposit_submitted', { status: 'deposit_submitted' }, 'moved_on'],
    ['a bridge status', { skip_status: 'returning_to_ixo' }, 'moved_on'],
    ['no funding field and pending_settlement (worker before the permit)', { funding: undefined }, 'moved_on'],
    ['not_applicable and pending_settlement', { funding: { state: 'not_applicable' } }, 'moved_on'],
  ])('%s: not offered', (_, over, block) => {
    expect(rowFundingBlock(row(over))).toBe(block);
    expect(completeOffered(row(over), NOW)).toBe(false);
  });

  it('no funding field (or not_applicable) and created: offered as before the permit', () => {
    expect(completeOffered(row({ status: 'created', funding: undefined }), NOW)).toBe(true);
    expect(completeOffered(row({ status: 'created', funding: { state: 'not_applicable' } }), NOW)).toBe(true);
  });

  it('150 s or less before it expires (the worker refuses then), or no deadline, or no deposit address: not offered', () => {
    expect(completeOffered(row({ expires_at: Math.floor(NOW / 1000) + 150 }), NOW)).toBe(false);
    expect(completeOffered(row({ expires_at: Math.floor(NOW / 1000) + 120 }), NOW)).toBe(false);
    expect(completeOffered(row({ expires_at: Math.floor(NOW / 1000) + 151 }), NOW)).toBe(true);
    expect(completeOffered(row({ expires_at: null }), NOW)).toBe(false);
    expect(completeOffered(row({ deposit_address: null }), NOW)).toBe(false);
  });
});

describe('fundingStatusLabel', () => {
  it('an unfunded pending_settlement row waits for the person’s transfer', () => {
    expect(fundingStatusLabel(row())).toBe('Waiting for your transfer');
    expect(fundingStatusLabel(row({ status: 'pending_approval', funding: { state: 'claimed' } }))).toBe(
      'Waiting for your transfer',
    );
  });

  it('blocked reads as being checked; funded / closed / no funding: the payout status as before', () => {
    expect(fundingStatusLabel(row({ funding: { state: 'blocked' } }))).toBe('Being checked');
    expect(fundingStatusLabel(row({ funding: { state: 'funded' }, skip_tx_hash: 'AB' }))).toBeNull();
    expect(fundingStatusLabel(row({ funding: { state: 'closed' } }))).toBeNull();
    expect(fundingStatusLabel(row({ funding: undefined }))).toBeNull();
  });
});

describe('newFundingHolder', () => {
  const HOLDER_RE = /^[A-Za-z0-9_-]{16,64}$/;

  it('uses crypto.randomUUID where there is one', () => {
    expect(
      newFundingHolder({
        randomUUID: () => '11111111-2222-4333-8444-555555555555',
        getRandomValues: <T>(a: T) => a,
      } as any),
    ).toBe('11111111-2222-4333-8444-555555555555');
  });

  it('older browsers: a v4 UUID from getRandomValues, valid for the worker', () => {
    const holder = newFundingHolder({
      getRandomValues: <T extends ArrayBufferView | null>(a: T) => globalThis.crypto.getRandomValues(a as any) as T,
    });
    expect(holder).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(holder).toMatch(HOLDER_RE);
  });

  it('fresh every time', () => {
    expect(newFundingHolder()).not.toBe(newFundingHolder());
    expect(newFundingHolder()).toMatch(HOLDER_RE);
  });

  it('no random source: throws (nothing is signed)', () => {
    expect(() => newFundingHolder({} as any)).toThrow();
  });
});
