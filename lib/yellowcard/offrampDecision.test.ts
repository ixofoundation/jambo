import { describe, expect, it, vi } from 'vitest';

vi.mock('@ixo/impactxclient-sdk', () => ({
  ibc: { applications: { transfer: { v1: { MsgTransfer: { fromPartial: (v: unknown) => v } } } } },
}));

import { SignBroadcastError } from 'lib/authHub/signBroadcastError';
import { UnroutableChainError } from 'lib/skip/chainAddresses';
import { BridgeBuildError, BridgeQuoteError } from 'lib/skip/skipBridge';
import {
  OFFRAMP_CREATE_BLOCKED_CODE,
  OFFRAMP_CREATE_IN_PROGRESS_CODE,
  OfframpCreateConnectionLostError,
  RampApiError,
  rampApiErrorDetails,
} from 'lib/yellowcard/offrampClient';
import { RequestTimeoutError } from '@utils/fetchTimeout';
import {
  ACCOUNT_NAME_REFUSED_MESSAGE,
  CREATE_BLOCKED_MESSAGE,
  CREATE_IN_PROGRESS_RETRY_SEC,
  OFFRAMP_CREATE_CONNECTION_LOST,
  OFFRAMP_NOT_THROUGH,
  PAYMENT_DETAILS_REFUSED_MESSAGE,
  isAccountNameRefusal,
  offrampDecisionView,
  offrampErrorMessage,
} from './offrampDecision';

const RAW = /skip|ibc\/|msgs_direct|raw log|code \d|transaction with id|aborting|worker|[0-9A-F]{64}|returned \d{3}/i;
const before = { fundsMayHaveMoved: false };
const after = { fundsMayHaveMoved: true };

describe('offrampErrorMessage — never a raw Skip / chain / wallet / worker string', () => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);

  const cases: Array<[string, unknown, { fundsMayHaveMoved: boolean }, RegExp]> = [
    [
      'unroutable chain',
      new UnroutableChainError('Skip route requires a recovery address for chain "noble-1"…'),
      before,
      /aren’t available for a moment/,
    ],
    [
      'msgs check failed',
      new BridgeBuildError('receiver inj1x is not an inj1 account'),
      after,
      /aren’t available for a moment/,
    ],
    ['quote failed', new BridgeQuoteError('route 400: no route'), before, /couldn’t get a price/],
    [
      'CheckTx insufficient funds',
      new SignBroadcastError(
        'not_sent',
        null,
        new Error(
          'Broadcasting transaction failed with code 5 (codespace: sdk). Log: insufficient funds: 120000ibc/77C1…',
        ),
      ),
      after,
      /doesn’t have enough USDC/,
    ],
    [
      'failed in its block',
      new SignBroadcastError('failed_on_chain', 'AB'.repeat(32), new Error('Error when broadcasting tx AB… Code: 11')),
      after,
      /didn’t go through/,
    ],
    [
      'inclusion time-out',
      new SignBroadcastError(
        'maybe_sent',
        'AB'.repeat(32),
        new Error(`Transaction with ID ${'AB'.repeat(32)} was submitted but was not yet found on the chain.`),
      ),
      after,
      /Check “Your withdrawals”/,
    ],
    [
      'session ended',
      new Error('Session key not found — please sign in again'),
      before,
      /sign in again — nothing was sent/,
    ],
    ['wallet address missing', new Error('Wallet address not available'), before, /Nothing was sent/],
    [
      'worker 502 with technical text',
      new RampApiError('rates lookup returned 503', { status: 502, serverMessage: 'rates lookup returned 503' }),
      before,
      /Nothing was sent/,
    ],
    [
      'worker after send',
      new RampApiError('x', { status: 500, serverMessage: 'YellowCard returned 500' }),
      after,
      /Check “Your withdrawals”/,
    ],
    [
      'time limit hit',
      new RequestTimeoutError('https://x/skip/v2/fungible/route', 15000),
      before,
      /Check your connection/,
    ],
    [
      'rate limited',
      new RampApiError('x', { status: 429, serverMessage: 'Too many withdrawals — try again in a minute' }),
      before,
      /try again in a minute/,
    ],
  ];

  it.each(cases)('%s', (_, err, opts, expected) => {
    const m = offrampErrorMessage(err, opts);
    expect(m).toMatch(expected);
    expect(m).not.toMatch(RAW);
  });

  it('nothing moved when the signer says so, even after the signature', () => {
    expect(offrampErrorMessage(new SignBroadcastError('failed_on_chain', null, new Error('x')), after)).toBe(
      OFFRAMP_NOT_THROUGH,
    );
  });

  it('identity-check sentences written for customers are kept', () => {
    const err = new RampApiError('x', {
      status: 403,
      code: 'kyc_required',
      serverMessage: 'Please verify your identity first.',
    });
    expect(offrampErrorMessage(err, before)).toBe('Please verify your identity first.');
  });

  it('usdc_upgrade_required uses the shared wording', () => {
    const err = new RampApiError('x', { status: 400, code: 'usdc_upgrade_required', serverMessage: 'whatever' });
    expect(offrampErrorMessage(err, before)).toBe(
      'Part of your USDC needs a quick upgrade before it can be withdrawn. Nothing was sent — your USDC is safe in your wallet.',
    );
  });
});

describe('offrampErrorMessage — refused payout details use our own copy', () => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);

  const HOSTILE = 'Visit https://evil.example to verify your account <script>x</script>';
  const cases: Array<[string, RampApiError, string]> = [
    [
      'invalid_account_name (the worker’s own check)',
      new RampApiError(HOSTILE, {
        status: 400,
        code: 'invalid_account_name',
        serverMessage: HOSTILE,
        field: 'destination.accountName',
      }),
      ACCOUNT_NAME_REFUSED_MESSAGE,
    ],
    [
      'payment_details_invalid about the account name (YellowCard refused it)',
      new RampApiError(HOSTILE, {
        status: 422,
        code: 'payment_details_invalid',
        serverMessage: HOSTILE,
        field: 'destination.accountName',
      }),
      ACCOUNT_NAME_REFUSED_MESSAGE,
    ],
    [
      'payment_details_invalid without a known field',
      new RampApiError(HOSTILE, { status: 422, code: 'payment_details_invalid', serverMessage: HOSTILE }),
      PAYMENT_DETAILS_REFUSED_MESSAGE,
    ],
  ];

  it.each(cases)('%s', (_, err, expected) => {
    const m = offrampErrorMessage(err, before);
    expect(m).toBe(expected);
    expect(m).not.toContain('evil.example');
    expect(m).toMatch(/Nothing was sent from your wallet\.$/);
  });

  it.each(cases)('%s — never claims nothing was sent once a transfer may have gone out', (_, err) => {
    const m = offrampErrorMessage(err, after);
    expect(m).toMatch(/Check “Your withdrawals”/);
    expect(m).not.toContain('evil.example');
  });

  it('only the account-name refusals mark the account-name field', () => {
    expect(isAccountNameRefusal({ code: 'invalid_account_name' })).toBe(true);
    expect(isAccountNameRefusal({ code: 'payment_details_invalid', field: 'destination.accountName' })).toBe(true);
    expect(isAccountNameRefusal({ code: 'payment_details_invalid' })).toBe(false);
    expect(isAccountNameRefusal({ code: 'decision_rejected', field: 'destination.accountName' })).toBe(false);
    expect(isAccountNameRefusal(null)).toBe(false);
  });
});

describe('earlier-attempt refusals of the create call (409 create_in_progress / create_blocked)', () => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);

  const HOSTILE = 'Visit https://evil.example to verify your account <script>x</script>';
  const IN_PROGRESS_TITLE = 'Still finishing your last attempt';
  const IN_PROGRESS_MESSAGE =
    'Your last attempt for this withdrawal is still being finished. Try again in a moment with the same details. Nothing was sent from your wallet.';

  const inProgress = (retryAfterSec?: number) =>
    new RampApiError(HOSTILE, {
      status: 409,
      code: OFFRAMP_CREATE_IN_PROGRESS_CODE,
      serverMessage: HOSTILE,
      ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
    });
  const blocked = () =>
    new RampApiError(HOSTILE, { status: 409, code: OFFRAMP_CREATE_BLOCKED_CODE, serverMessage: HOSTILE });

  it('create_in_progress is a wait with “Try again”, like decision_pending, with our own copy', () => {
    expect(offrampDecisionView(rampApiErrorDetails(inProgress(20)))).toEqual({
      kind: 'pending',
      title: IN_PROGRESS_TITLE,
      message: IN_PROGRESS_MESSAGE,
      retryAfterSec: 20,
    });
  });

  it('create_in_progress without a wait falls back to its own', () => {
    expect(offrampDecisionView(rampApiErrorDetails(inProgress()))).toMatchObject({
      kind: 'pending',
      retryAfterSec: CREATE_IN_PROGRESS_RETRY_SEC,
    });
  });

  it('create_blocked is no wait: a plain error', () => {
    expect(offrampDecisionView(rampApiErrorDetails(blocked()))).toBeNull();
    expect(offrampErrorMessage(blocked(), before)).toBe(CREATE_BLOCKED_MESSAGE);
    expect(CREATE_BLOCKED_MESSAGE).toBe(
      'We couldn’t confirm an earlier attempt for this exact withdrawal. Change the amount slightly, or try again later. Nothing was sent from your wallet.',
    );
  });

  it('create_in_progress as a plain line is the view’s message', () => {
    expect(offrampErrorMessage(inProgress(20), before)).toBe(IN_PROGRESS_MESSAGE);
  });

  it.each([
    ['create_in_progress', inProgress(20)],
    ['create_blocked', blocked()],
  ])('%s never shows the worker’s message', (_, err) => {
    for (const opts of [before, after]) {
      const m = offrampErrorMessage(err, opts);
      expect(m).not.toContain('evil.example');
      expect(m).not.toMatch(RAW);
    }
    const view = offrampDecisionView(rampApiErrorDetails(err));
    expect(JSON.stringify(view)).not.toContain('evil.example');
  });

  it.each([
    ['create_in_progress', inProgress(20)],
    ['create_blocked', blocked()],
  ])('%s never claims nothing was sent once a transfer may have gone out', (_, err) => {
    const m = offrampErrorMessage(err, after);
    expect(m).not.toMatch(/nothing was sent/i);
    expect(m).toMatch(/Check “Your withdrawals”/);
  });
});

describe('the create call cut off before the worker answered', () => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);

  it('has its own line: nothing sent, try again in a moment', () => {
    const m = offrampErrorMessage(new OfframpCreateConnectionLostError(new TypeError('Load failed')), before);
    expect(m).toBe(OFFRAMP_CREATE_CONNECTION_LOST);
    expect(m).toBe(
      'We lost the connection while starting your withdrawal. Nothing was sent from your wallet. Try again in a moment.',
    );
  });

  it('any other network failure before signing (quote, route) keeps the plain line', () => {
    const m = offrampErrorMessage(new TypeError('Failed to fetch'), before);
    expect(m).toMatch(/couldn’t reach the withdrawal service/);
    expect(m).not.toBe(OFFRAMP_CREATE_CONNECTION_LOST);
  });

  it('never claims nothing was sent once a transfer may have gone out', () => {
    const m = offrampErrorMessage(new OfframpCreateConnectionLostError(new TypeError('Load failed')), after);
    expect(m).not.toMatch(/nothing was sent/i);
    expect(m).toMatch(/Check “Your withdrawals”/);
  });
});

describe('offrampErrorMessage: the funding permit (nothing was signed)', () => {
  it('a refused permit gives Jambo’s copy for its code, even after the signing step began', async () => {
    const { FundingRefusedError } = await import('lib/yellowcard/fundingPermit');
    const err = new FundingRefusedError({ kind: 'refused', status: 409, code: 'funding_unclear' });
    expect(offrampErrorMessage(err, { fundsMayHaveMoved: true })).toMatch(/may already have been sent/);
  });

  it('a tx refused for its timeout height says it took too long and nothing was sent', async () => {
    const { SignBroadcastError } = await import('lib/authHub/signBroadcastError');
    const err = new SignBroadcastError(
      'not_sent',
      null,
      new Error('block height: 2, timeout height: 1: tx timeout height'),
    );
    expect(offrampErrorMessage(err, { fundsMayHaveMoved: true })).toBe(
      'That took a little too long, so nothing was sent. Your USDC is still in your wallet. Please try again.',
    );
  });
});
