import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  OFFRAMP_CREATE_BLOCKED_CODE,
  OFFRAMP_CREATE_IN_PROGRESS_CODE,
  RampApiError,
  createOfframp,
  rampApiErrorDetails,
} from './offrampClient';

const BODY = {
  cryptoAmount: 10,
  currency: 'ZAR',
  channelType: 'bank',
  customer: { name: 'Thandi Mokoena', country: 'ZA' },
  destination: {
    accountName: 'Smith Jr.',
    accountNumber: '123',
    accountType: 'bank' as const,
    networkId: 'n1',
    country: 'ZA',
  },
};

async function createError(status: number, json: unknown, headers?: Record<string, string>): Promise<RampApiError> {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify(json), { status, headers })),
  );
  const err = await createOfframp(BODY, 'bearer').then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(RampApiError);
  return err as RampApiError;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('worker error `field` — allow-listed', () => {
  it('keeps destination.accountName on invalid_account_name (400)', async () => {
    const err = await createError(400, {
      error: 'Bad Request',
      code: 'invalid_account_name',
      message: 'destination.accountName is invalid',
      field: 'destination.accountName',
      status: 400,
    });
    expect(err.code).toBe('invalid_account_name');
    expect(err.field).toBe('destination.accountName');
    expect(rampApiErrorDetails(err)?.field).toBe('destination.accountName');
  });

  it('keeps destination.accountName on payment_details_invalid (422) and never carries `detail`', async () => {
    const err = await createError(422, {
      error: 'Payment details invalid',
      code: 'payment_details_invalid',
      message: 'The account name was refused',
      field: 'destination.accountName',
      detail: 'YC: destination accountName must match the required pattern',
      status: 422,
    });
    expect(err.code).toBe('payment_details_invalid');
    expect(err.field).toBe('destination.accountName');
    expect(JSON.stringify(rampApiErrorDetails(err))).not.toContain('required pattern');
  });

  it.each([['customer.name'], ['__proto__'], [42], [null], [{ path: 'destination.accountName' }]])(
    'drops any other field value (%j)',
    async (field) => {
      const err = await createError(422, { code: 'payment_details_invalid', message: 'x', field });
      expect(err.field).toBeUndefined();
      expect(rampApiErrorDetails(err)?.field).toBeUndefined();
    },
  );

  it('is undefined when the body has no field', async () => {
    const err = await createError(403, { code: 'kyc_required', message: 'Please verify your identity first.' });
    expect(err.field).toBeUndefined();
  });
});

describe('409 create_in_progress / create_blocked', () => {
  it('reads the code and the body’s retryAfterSec (it wins over the header)', async () => {
    const err = await createError(
      409,
      {
        error: 'Create in progress',
        code: OFFRAMP_CREATE_IN_PROGRESS_CODE,
        message: 'An earlier attempt is still being finished.',
        retryAfterSec: 20,
        status: 409,
      },
      { 'Retry-After': '45' },
    );
    expect(err.status).toBe(409);
    expect(err.code).toBe('create_in_progress');
    expect(err.retryAfterSec).toBe(20);
    expect(rampApiErrorDetails(err)?.retryAfterSec).toBe(20);
  });

  it('falls back to the Retry-After header when the body has no retryAfterSec', async () => {
    const err = await createError(
      409,
      { error: 'Create in progress', code: OFFRAMP_CREATE_IN_PROGRESS_CODE, message: 'x', status: 409 },
      { 'Retry-After': '15' },
    );
    expect(err.code).toBe('create_in_progress');
    expect(err.retryAfterSec).toBe(15);
  });

  it('reads create_blocked, with no wait', async () => {
    const err = await createError(409, {
      error: 'Create blocked',
      code: OFFRAMP_CREATE_BLOCKED_CODE,
      message: 'x',
      status: 409,
    });
    expect(err.code).toBe('create_blocked');
    expect(err.retryAfterSec).toBeUndefined();
  });
});
