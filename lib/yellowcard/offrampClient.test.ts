import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  OFFRAMP_CREATE_BLOCKED_CODE,
  OFFRAMP_CREATE_IN_PROGRESS_CODE,
  RampApiError,
  createOfframp,
  getBridgeReceiver,
  rampApiErrorDetails,
  requestFundingPermit,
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

describe('funding permit (yellowcard-worker CLIENT CONTRACT)', () => {
  const ID = '3f0c2a1e-6f0b-4a53-9b61-0e4f0a1c2d3e';
  const PERMIT = {
    id: '0b6c1f0e-6f0b-4a53-9b61-0e4f0a1c2d3e',
    bridge_receiver: 'inj1receiver',
    memo: `yc:${ID}`,
    timeout_height: '20617530',
    chain_height: '20617500',
    expires_in_sec: 168,
  };

  function answer(status: number, json: unknown, headers?: Record<string, string>) {
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response(typeof json === 'string' ? json : JSON.stringify(json), { status, headers }),
    );
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  it('POSTs /offramp/{id}/fund with the holder and signer, bearer-authorised', async () => {
    const fetchMock = answer(200, { success: true, permit: PERMIT, transaction: { id: ID, status: 'created' } });
    const res = await requestFundingPermit(ID, { holder: 'h'.repeat(20), signer: 'local' }, 'bearer');
    expect(res).toEqual({ kind: 'permit', permit: PERMIT, transaction: { id: ID, status: 'created' } });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toMatch(new RegExp(`/offramp/${ID}/fund$`));
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual({ holder: 'h'.repeat(20), signer: 'local' });
    expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer bearer');
  });

  it('200 permit:null + not_applicable → not_applicable', async () => {
    answer(200, { success: true, permit: null, funding: { state: 'not_applicable' }, transaction: { id: ID } });
    expect((await requestFundingPermit(ID, { holder: 'h'.repeat(20), signer: 'local' }, 'b')).kind).toBe(
      'not_applicable',
    );
  });

  it.each([
    ['permit:null without not_applicable', { success: true, permit: null }],
    ['no success flag', { permit: PERMIT }],
    ['not JSON', '<html>oops</html>'],
  ])('a 200 that is %s is never "go ahead"', async (_, json) => {
    answer(200, json);
    expect(await requestFundingPermit(ID, { holder: 'h'.repeat(20), signer: 'local' }, 'b')).toMatchObject({
      kind: 'refused',
      code: 'funding_check_unavailable',
    });
  });

  it('a worker without the route (404) → funding_check_unavailable', async () => {
    answer(404, '404 Not Found');
    expect(await requestFundingPermit(ID, { holder: 'h'.repeat(20), signer: 'local' }, 'b')).toMatchObject({
      kind: 'refused',
      status: 404,
      code: 'funding_check_unavailable',
    });
  });

  it('refusals keep code, reason, retryAfterSec (body, else Retry-After) and the row', async () => {
    answer(409, { error: 'not_fundable', code: 'not_fundable', reason: 'expiring', message: 'x', status: 409 });
    expect(await requestFundingPermit(ID, { holder: 'h'.repeat(20), signer: 'local' }, 'b')).toMatchObject({
      kind: 'refused',
      code: 'not_fundable',
      reason: 'expiring',
    });
    answer(409, { error: 'funding_in_progress', code: 'funding_in_progress', message: 'x', retryAfterSec: 120 });
    expect(await requestFundingPermit(ID, { holder: 'h'.repeat(20), signer: 'local' }, 'b')).toMatchObject({
      code: 'funding_in_progress',
      retryAfterSec: 120,
    });
    answer(
      503,
      { error: 'funding_check_unavailable', code: 'funding_check_unavailable', message: 'x' },
      { 'Retry-After': '5' },
    );
    expect(await requestFundingPermit(ID, { holder: 'h'.repeat(20), signer: 'local' }, 'b')).toMatchObject({
      code: 'funding_check_unavailable',
      retryAfterSec: 5,
    });
    answer(409, {
      error: 'already_funded',
      code: 'already_funded',
      message: 'x',
      transaction: { id: ID, skip_tx_hash: 'AB' },
    });
    expect(await requestFundingPermit(ID, { holder: 'h'.repeat(20), signer: 'local' }, 'b')).toMatchObject({
      code: 'already_funded',
      transaction: { id: ID, skip_tx_hash: 'AB' },
    });
  });

  it('a lost answer throws (the caller may repeat it once with the same holder)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Promise.reject(new TypeError('Failed to fetch'))),
    );
    await expect(requestFundingPermit(ID, { holder: 'h'.repeat(20), signer: 'local' }, 'b')).rejects.toThrow(TypeError);
  });

  it('the receiver is read with ?funding=permit', async () => {
    const fetchMock = answer(200, { success: true, bridge_receiver: 'inj1receiver' });
    await getBridgeReceiver(ID, 'b');
    expect(fetchMock.mock.calls[0][0]).toMatch(new RegExp(`/offramp/${ID}/bridge-receiver\\?funding=permit$`));
  });

  it('create sends fundingProtocol: "permit"', async () => {
    const fetchMock = answer(200, { success: true, id: ID });
    await createOfframp(BODY, 'bearer');
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body)).fundingProtocol).toBe('permit');
  });
});

describe('funding permit: statuses without a code, and the 15 s limit on the whole answer', () => {
  const ID = '3f0c2a1e-6f0b-4a53-9b61-0e4f0a1c2d3e';
  const BODYF = { holder: 'h'.repeat(20), signer: 'local' as const };

  it.each<[number, unknown, string]>([
    [429, 'Too Many Requests', 'rate_limited'],
    [429, { error: 'rate_limited', message: 'slow down', status: 429 }, 'rate_limited'],
    [400, { error: 'Bad Request', message: 'Off-ramp not found', status: 400 }, 'bad_request'],
    [401, { error: 'Unauthorized', message: 'invalid invocation' }, 'unauthorized'],
    [401, 'Unauthorized', 'unauthorized'],
    [502, '<html>Bad gateway</html>', 'funding_check_unavailable'],
  ])('%i %j → %s', async (status, json, code) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(typeof json === 'string' ? json : JSON.stringify(json), { status })),
    );
    expect(await requestFundingPermit(ID, BODYF, 'b')).toMatchObject({ kind: 'refused', status, code });
  });

  it('a raw 429 reads as "too many attempts" with its wait (Retry-After)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('Too Many Requests', { status: 429, headers: { 'Retry-After': '30' } })),
    );
    const answer = await requestFundingPermit(ID, BODYF, 'b');
    expect(answer).toMatchObject({ code: 'rate_limited', retryAfterSec: 30 });
    const { fundingRefusalView } = await import('./fundingPermit');
    expect(fundingRefusalView(answer as any)).toEqual({
      message: 'Too many attempts at once. Nothing was sent. Please try again in a minute.',
      retry: true,
      retryAfterSec: 30,
    });
  });

  it('a body that stalls after the headers is a lost answer after 15 s (RequestTimeoutError), and the request is aborted', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let signal: AbortSignal | undefined;
      vi.stubGlobal(
        'fetch',
        vi.fn(async (_url: string, init?: RequestInit) => {
          signal = init?.signal ?? undefined;
          // Headers at once, then a body that never ends.
          return new Response(new ReadableStream({ start() {} }), { status: 200 });
        }),
      );
      const pending = requestFundingPermit(ID, BODYF, 'b').then(
        () => 'answered',
        (e: unknown) => e,
      );
      await vi.advanceTimersByTimeAsync(14_999);
      await vi.advanceTimersByTimeAsync(1);
      const outcome = await pending;
      const { RequestTimeoutError } = await import('@utils/fetchTimeout');
      expect(outcome).toBeInstanceOf(RequestTimeoutError);
      expect(signal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
