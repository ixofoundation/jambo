import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toBase64 } from '@cosmjs/encoding';
import { QueryClaimResponse } from '@ixo/impactxclient-sdk/codegen/ixo/claims/v1beta1/query';

import { CHAIN_ID } from '@constants/common';
import { SignBroadcastError } from 'lib/authHub/signBroadcastError';
import { SimulationRejectedError } from 'lib/authHub/signAndBroadcast';
import {
  answersFingerprint,
  checkPendingClaim,
  clearPendingClaim,
  isClaimSubmitNotice,
  CLAIM_CHECK_FAILED,
  CLAIM_NOT_CONFIRMED,
  CLAIM_WAIT_EARLIER,
  isClaimDuplicateError,
  loadPendingClaim,
  markDraftSubmitted,
  nextStep,
  OFFER_RESEND_AFTER_MS,
  readAccountSequence,
  submittedClaimOf,
  readChainClaim,
  savePendingClaim,
  submitClaimOnce,
  type ChainClaim,
  type PendingClaim,
  type SubmitClaimInput,
} from './claimSubmission';

class MemoryStorage {
  map = new Map<string, string>();
  failWrites = false;
  get length() {
    return this.map.size;
  }
  key(i: number) {
    return Array.from(this.map.keys())[i] ?? null;
  }
  getItem(k: string) {
    return this.map.has(k) ? this.map.get(k)! : null;
  }
  setItem(k: string, v: string) {
    if (this.failWrites) throw new Error('QuotaExceededError');
    this.map.set(k, String(v));
  }
  removeItem(k: string) {
    this.map.delete(k);
  }
  clear() {
    this.map.clear();
  }
}

const ADDR = 'ixo1agent';
const COL = '29';
const KEY = `jambo_claim_pending:${COL}`;
const H1 = 'AA'.repeat(32);
const H2 = 'BB'.repeat(32);
let storage: MemoryStorage;

beforeEach(() => {
  storage = new MemoryStorage();
  vi.stubGlobal('localStorage', storage);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function rec(over: Partial<PendingClaim> = {}): PendingClaim {
  return {
    v: 1,
    claimId: 'bafkclaim1',
    collectionId: COL,
    address: ADDR,
    network: CHAIN_ID,
    answersHash: answersFingerprint({ a: 1 }),
    txHashes: [],
    createdAt: 1,
    ...over,
  };
}

const OURS: ChainClaim = { found: true, agentAddress: ADDR, collectionId: COL };
const ABSENT: ChainClaim = { found: false };

/** The rig chain's exact answer to the same claim id sent again (results/double-claim/dup-probe.mjs). */
function duplicateError(claimId: string, hash = H2) {
  return new SignBroadcastError(
    'failed_on_chain',
    hash,
    new Error(
      `Error when broadcasting tx ${hash} at height 198814. Code: 1105; Raw log: failed to execute message; message index: 0: failed to execute message; message collection_id:"29" claim_id:"${claimId}" agent_did:"did:ixo:${ADDR}" agent_address:"${ADDR}" admin_address:"ixo1admin" : id ${claimId}: claim with id already exists`,
    ),
  );
}
const maybeSent = (hash = H1) =>
  new SignBroadcastError(
    'maybe_sent',
    hash,
    new Error(`Transaction with ID ${hash} was submitted but was not yet found on the chain.`),
  );

// ---------------------------------------------------------------- answers

describe('answersFingerprint', () => {
  it('ignores key order (also nested) and undefined values', () => {
    const a = answersFingerprint({ site: 'A', count: 42, nested: { x: 1, y: [1, { b: 2, a: 1 }] }, gone: undefined });
    const b = answersFingerprint({ nested: { y: [1, { a: 1, b: 2 }], x: 1 }, count: 42, site: 'A' });
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });

  it('changes with any answer, array order and type', () => {
    const base = answersFingerprint({ site: 'A', count: 42, tags: [1, 2] });
    expect(answersFingerprint({ site: 'B', count: 42, tags: [1, 2] })).not.toBe(base);
    expect(answersFingerprint({ site: 'A', count: '42', tags: [1, 2] })).not.toBe(base);
    expect(answersFingerprint({ site: 'A', count: 42, tags: [2, 1] })).not.toBe(base);
    expect(answersFingerprint({ site: 'A', count: 42, tags: [1, 2], extra: '' })).not.toBe(base);
  });
});

// ---------------------------------------------------------------- the record

describe('pending record storage', () => {
  it('saves, loads and clears per collection', () => {
    savePendingClaim(rec({ txHashes: [H1] }));
    expect(storage.getItem(KEY)).toContain('bafkclaim1');
    expect(loadPendingClaim(COL, ADDR)).toEqual(rec({ txHashes: [H1] }));
    expect(loadPendingClaim('30', ADDR)).toBeNull();
    clearPendingClaim(COL);
    expect(loadPendingClaim(COL, ADDR)).toBeNull();
  });

  it('drops a record of another account, another network or an unreadable one', () => {
    savePendingClaim(rec({ address: 'ixo1other' }));
    expect(loadPendingClaim(COL, ADDR)).toBeNull();
    expect(storage.getItem(KEY)).toBeNull();

    savePendingClaim(rec({ network: 'pandora-8-not-this-chain' }));
    expect(loadPendingClaim(COL, ADDR)).toBeNull();
    expect(storage.getItem(KEY)).toBeNull();

    storage.setItem(KEY, '{not json');
    expect(loadPendingClaim(COL, ADDR)).toBeNull();
    expect(storage.getItem(KEY)).toBeNull();

    storage.setItem(KEY, JSON.stringify({ ...rec(), txHashes: 'x' }));
    expect(loadPendingClaim(COL, ADDR)).toBeNull();
  });

  it('a failed save throws (so the caller does not broadcast)', () => {
    storage.failWrites = true;
    expect(() => savePendingClaim(rec())).toThrow();
  });

  it('without storage: nothing loads, a save throws', () => {
    vi.stubGlobal('localStorage', undefined);
    expect(loadPendingClaim(COL, ADDR)).toBeNull();
    expect(() => savePendingClaim(rec())).toThrow();
  });
});

// ---------------------------------------------------------------- chain reads

describe('readChainClaim (chain state, abci_query)', () => {
  function answer(response: Record<string, unknown>) {
    return vi.fn(
      async () => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { response } }), { status: 200 }),
    );
  }

  it('found: owner and collection from the chain', async () => {
    const value = QueryClaimResponse.encode(
      QueryClaimResponse.fromPartial({
        claim: { claimId: 'bafkclaim1', agentAddress: ADDR, collectionId: COL } as any,
      }),
    ).finish();
    const fetchMock = answer({ code: 0, value: toBase64(value), height: '10' });
    vi.stubGlobal('fetch', fetchMock);
    expect(await readChainClaim('bafkclaim1', 'http://rpc')).toEqual({ ...OURS, height: 10 });
    const body = JSON.parse((fetchMock.mock.calls[0] as any)[1].body);
    expect(body.params.path).toBe('/ixo.claims.v1beta1.Query/Claim');
  });

  it('not found: the chain’s exact answer (code 6, "claim not found")', async () => {
    vi.stubGlobal(
      'fetch',
      answer({ code: 6, log: 'for nope: claim not found: unknown request', codespace: 'sdk', height: '198785' }),
    );
    expect(await readChainClaim('nope', 'http://rpc')).toEqual({ found: false, height: 198785 });
  });

  it('any other error, or no answer, is unknown (null), never "not found"', async () => {
    vi.stubGlobal('fetch', answer({ code: 6, log: 'collection not found: unknown request', height: '1' }));
    expect(await readChainClaim('x', 'http://rpc')).toBeNull();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('bad gateway', { status: 502 })),
    );
    expect(await readChainClaim('x', 'http://rpc')).toBeNull();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Promise.reject(new TypeError('Failed to fetch'))),
    );
    expect(await readChainClaim('x', 'http://rpc')).toBeNull();
  });
});

describe('readChainClaim timeout', () => {
  it('a chain that does not answer in 15 s is unknown (null)', async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal(
        'fetch',
        vi.fn(() => new Promise(() => {})),
      );
      const p = readChainClaim('x', 'http://rpc');
      await vi.advanceTimersByTimeAsync(15_001);
      expect(await p).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('checkPendingClaim', () => {
  const deps = (lookups: Record<string, any>, claim: ChainClaim | null, order: string[] = []) => ({
    lookupTx: vi.fn(async (h: string) => {
      order.push(`tx:${h}`);
      return lookups[h];
    }),
    readClaim: vi.fn(async () => {
      order.push('claim');
      return claim;
    }),
    readSequence: vi.fn(async () => {
      order.push('sequence');
      return null;
    }),
  });

  it('landed: the claim is on chain and is this person’s in this collection', async () => {
    expect(await checkPendingClaim(rec({ txHashes: [H1] }), deps({ [H1]: { found: false } }, OURS))).toBe('landed');
    // even when the tx index has not caught up
    expect(await checkPendingClaim(rec({ txHashes: [H1] }), deps({ [H1]: null }, OURS))).toBe('landed');
  });

  it('reads the transactions before the claim', async () => {
    const order: string[] = [];
    await checkPendingClaim(
      rec({ txHashes: [H1, H2] }),
      deps({ [H1]: { found: false }, [H2]: { found: false } }, ABSENT, order),
    );
    expect(order.indexOf('claim')).toBe(2);
  });

  it('a claim with this id of someone else or another collection: unavailable', async () => {
    expect(await checkPendingClaim(rec(), deps({}, { found: true, agentAddress: 'ixo1x', collectionId: COL }))).toBe(
      'unavailable',
    );
    expect(await checkPendingClaim(rec(), deps({}, { found: true, agentAddress: ADDR, collectionId: '1' }))).toBe(
      'unavailable',
    );
  });

  it('not_landed: never broadcast, or every send failed in its block', async () => {
    expect(await checkPendingClaim(rec(), deps({}, ABSENT))).toBe('not_landed');
    expect(
      await checkPendingClaim(
        rec({ txHashes: [H1, H2] }),
        deps({ [H1]: { found: true, code: 11 }, [H2]: { found: true, code: 5 } }, ABSENT),
      ),
    ).toBe('not_landed');
  });

  it('unknown: a send is not in a block yet', async () => {
    expect(await checkPendingClaim(rec({ txHashes: [H1] }), deps({ [H1]: { found: false } }, ABSENT))).toBe('unknown');
    expect(
      await checkPendingClaim(
        rec({ txHashes: [H1, H2] }),
        deps({ [H1]: { found: true, code: 11 }, [H2]: { found: false } }, ABSENT),
      ),
    ).toBe('unknown');
  });

  it('unavailable: the chain cannot be asked, or its answers disagree', async () => {
    expect(await checkPendingClaim(rec(), deps({}, null))).toBe('unavailable');
    expect(await checkPendingClaim(rec({ txHashes: [H1] }), deps({ [H1]: null }, ABSENT))).toBe('unavailable');
    expect(await checkPendingClaim(rec({ txHashes: [H1] }), deps({ [H1]: { found: true, code: 0 } }, ABSENT))).toBe(
      'unavailable',
    );
  });
});

describe('nextStep', () => {
  it.each([
    ['landed', false, 'done'],
    ['landed', true, 'done'],
    ['not_landed', false, 'resend'],
    ['not_landed', true, 'sign_new'],
    ['unknown', false, 'resend'],
    ['unknown', true, 'wait'],
    ['unavailable', false, 'check_failed'],
    ['unavailable', true, 'check_failed'],
  ] as const)('%s, answers changed %s -> %s', (outcome, changed, step) => {
    expect(nextStep(outcome, changed)).toBe(step);
  });
});

describe('isClaimDuplicateError', () => {
  it('exactly the chain’s duplicate refusal for this claim id', () => {
    expect(isClaimDuplicateError(duplicateError('bafkclaim1'), 'bafkclaim1')).toBe(true);
  });

  it('not: another id, another code, another stage, another error', () => {
    expect(isClaimDuplicateError(duplicateError('bafkclaim1'), 'bafkclaim2')).toBe(false);
    const quota = new SignBroadcastError(
      'failed_on_chain',
      H2,
      new Error(
        `Error when broadcasting tx ${H2} at height 5. Code: 1104; Raw log: collection for claim's quato has been reached`,
      ),
    );
    expect(isClaimDuplicateError(quota, 'bafkclaim1')).toBe(false);
    const sameTextOtherStage = new SignBroadcastError('not_sent', H2, duplicateError('bafkclaim1').original as Error);
    expect(isClaimDuplicateError(sameTextOtherStage, 'bafkclaim1')).toBe(false);
    expect(isClaimDuplicateError(duplicateError('bafkclaim1').original, 'bafkclaim1')).toBe(false);
  });
});

// ---------------------------------------------------------------- one submission

/**
 * A fake chain for submitClaimOnce: claims by id, broadcasts that land (or not), and what the
 * signer reports. `sends` lists every MsgSubmitClaim that was broadcast.
 */
function world() {
  const claims = new Map<string, ChainClaim>();
  const txs = new Map<string, any>();
  const sends: { claimId: string; hash: string }[] = [];
  let n = 0;
  let newClaims = 0;
  // The account's sequence on chain: every tx that reaches a block uses one up.
  let seq = 100;
  const w = {
    get seq() {
      return seq;
    },
    /** Another tx of the account lands (the sequence moves on). */
    otherTx() {
      seq += 1;
    },
    clock: 1_000_000,
    claims,
    txs,
    sends,
    get newClaims() {
      return newClaims;
    },
    /** What the next broadcast does. */
    next: 'land' as 'land' | 'maybe_sent_lands' | 'maybe_sent_lost' | 'not_sent' | 'failed' | 'seq_mismatch',
    readClaim: vi.fn(
      async (id: string): Promise<ChainClaim | null> => ({ ...(claims.get(id) ?? ABSENT), height: 500 }),
    ),
    readSequence: vi.fn(
      async (): Promise<{ sequence: number; height: number } | null> => ({ sequence: seq, height: 500 }),
    ),
    lookupTx: vi.fn(async (h: string) => txs.get(h) ?? { found: false }),
    input(over: Partial<SubmitClaimInput> = {}): SubmitClaimInput {
      return {
        collectionId: COL,
        address: ADDR,
        answersHash: answersFingerprint({ a: 1 }),
        newClaim: async () => {
          newClaims += 1;
          return { claimId: `bafknew${newClaims}` };
        },
        broadcast: async (claimId, onSigned) => {
          n += 1;
          const hash = `${n}`.padStart(64, '0');
          onSigned(hash, { sequence: seq });
          const mode = w.next;
          w.next = 'land';
          if (mode === 'not_sent') throw new SignBroadcastError('not_sent', hash, new Error('signing failed'));
          if (mode === 'seq_mismatch')
            throw new SignBroadcastError('not_sent', hash, new Error('account sequence mismatch, expected 8, got 7'));
          if (mode === 'maybe_sent_lost') {
            sends.push({ claimId, hash });
            throw maybeSent(hash);
          }
          sends.push({ claimId, hash });
          seq += 1; // in a block (failed or not)
          if (mode === 'failed') {
            txs.set(hash, { found: true, code: 11 });
            throw new SignBroadcastError('failed_on_chain', hash, new Error('Code: 11; Raw log: out of gas'));
          }
          if (claims.has(claimId)) {
            txs.set(hash, { found: true, code: 1105 });
            throw duplicateError(claimId, hash);
          }
          claims.set(claimId, OURS);
          txs.set(hash, { found: true, code: 0 });
          if (mode === 'maybe_sent_lands') throw maybeSent(hash);
        },
        deps: { readClaim: w.readClaim, lookupTx: w.lookupTx, readSequence: w.readSequence, now: () => w.clock },
        ...over,
      };
    },
  };
  return w;
}

const claimsOnChain = (w: ReturnType<typeof world>) => w.claims.size;

describe('submitClaimOnce', () => {
  it('a normal submit: one new claim, remembered before broadcast, cleared after', async () => {
    const w = world();
    const saved: string[] = [];
    const input = w.input();
    const broadcast = input.broadcast;
    input.broadcast = async (id, onSigned) => {
      saved.push(storage.getItem(KEY) ?? 'none');
      return broadcast(id, (h) => {
        onSigned(h);
        saved.push(storage.getItem(KEY) ?? 'none');
      });
    };
    const out = await submitClaimOnce(input);
    expect(out).toEqual({ claimId: 'bafknew1', already: false, answersChanged: false });
    expect(JSON.parse(saved[0]).claimId).toBe('bafknew1');
    expect(JSON.parse(saved[1]).txHashes).toHaveLength(1);
    expect(claimsOnChain(w)).toBe(1);
    expect(storage.getItem(KEY)).toBeNull();
  });

  it('(a) maybe_sent, then it lands: "Try again" shows success, nothing new is sent', async () => {
    const w = world();
    w.next = 'maybe_sent_lands';
    const err = await submitClaimOnce(w.input()).catch((e) => e);
    expect(isClaimSubmitNotice(err)).toBe(true);
    expect(err.kind).toBe('not_confirmed');
    expect(err.message).toBe(CLAIM_NOT_CONFIRMED);
    expect(loadPendingClaim(COL, ADDR)?.txHashes).toHaveLength(1);

    const checking = vi.fn();
    const out = await submitClaimOnce(w.input({ onChecking: checking }));
    expect(out).toMatchObject({ claimId: 'bafknew1', already: true, answersChanged: false });
    expect(checking).toHaveBeenCalledTimes(1);
    expect(w.newClaims).toBe(1);
    expect(w.sends).toHaveLength(1);
    expect(claimsOnChain(w)).toBe(1);
    expect(storage.getItem(KEY)).toBeNull();
  });

  it('(c) maybe_sent, never reached the chain: "Try again" sends the SAME claim id', async () => {
    const w = world();
    w.next = 'maybe_sent_lost';
    await expect(submitClaimOnce(w.input())).rejects.toThrow(CLAIM_NOT_CONFIRMED);
    const out = await submitClaimOnce(w.input());
    expect(out).toMatchObject({ claimId: 'bafknew1', already: false });
    expect(w.newClaims).toBe(1);
    expect(w.sends.map((s) => s.claimId)).toEqual(['bafknew1', 'bafknew1']);
    expect(claimsOnChain(w)).toBe(1);
  });

  it('a resend refused as a duplicate (the first landed meanwhile) counts once confirmed on chain', async () => {
    const w = world();
    w.next = 'maybe_sent_lost';
    await expect(submitClaimOnce(w.input())).rejects.toThrow();
    // The first one lands after the check but before the resend reaches a block.
    w.readClaim.mockImplementationOnce(async () => ABSENT);
    w.claims.set('bafknew1', OURS);
    const out = await submitClaimOnce(w.input());
    expect(out).toMatchObject({ claimId: 'bafknew1', already: true });
    expect(claimsOnChain(w)).toBe(1);
    expect(storage.getItem(KEY)).toBeNull();
  });

  it('a duplicate refusal that cannot be confirmed is never a success and never a new claim', async () => {
    const w = world();
    w.next = 'maybe_sent_lost';
    await expect(submitClaimOnce(w.input())).rejects.toThrow();
    w.readClaim.mockImplementationOnce(async () => ABSENT).mockImplementationOnce(async () => null);
    w.claims.set('bafknew1', OURS);
    await expect(submitClaimOnce(w.input())).rejects.toThrow(CLAIM_CHECK_FAILED);
    expect(loadPendingClaim(COL, ADDR)?.claimId).toBe('bafknew1');
    expect(w.newClaims).toBe(1);
  });

  it('a resend that fails another way after the first used up the quota: success once the claim is confirmed', async () => {
    const w = world();
    w.next = 'maybe_sent_lost';
    await expect(submitClaimOnce(w.input())).rejects.toThrow();
    w.readClaim.mockImplementationOnce(async () => ABSENT);
    w.claims.set('bafknew1', OURS);
    const input = w.input();
    input.broadcast = async (_id, onSigned) => {
      onSigned(H2);
      throw new SignBroadcastError('failed_on_chain', H2, new Error('Code: 4; Raw log: authorization not found'));
    };
    expect(await submitClaimOnce(input)).toMatchObject({ already: true });
  });

  it('a resend that fails in its block, claim not there: the chain’s error, the hash forgotten, the claim id kept', async () => {
    const w = world();
    w.next = 'maybe_sent_lost';
    await expect(submitClaimOnce(w.input())).rejects.toThrow();
    const first = loadPendingClaim(COL, ADDR)!.txHashes[0];
    w.next = 'failed';
    await expect(submitClaimOnce(w.input())).rejects.toThrow(/out of gas/);
    const kept = loadPendingClaim(COL, ADDR)!;
    expect(kept.claimId).toBe('bafknew1');
    expect(kept.txHashes).toEqual([first]);
  });

  it('a resend refused because the first is still in the mempool: "not confirmed yet"', async () => {
    const w = world();
    w.next = 'maybe_sent_lost';
    await expect(submitClaimOnce(w.input())).rejects.toThrow();
    w.next = 'seq_mismatch';
    await expect(submitClaimOnce(w.input())).rejects.toThrow(CLAIM_NOT_CONFIRMED);
    expect(loadPendingClaim(COL, ADDR)!.txHashes).toHaveLength(1);
    expect(w.newClaims).toBe(1);
  });

  describe('a resend the chain refuses in the simulation, before signing (SimulationRejectedError)', () => {
    const refusedInSimulation = (log: string) =>
      new SignBroadcastError('not_sent', null, new SimulationRejectedError('rejected', 6, log));
    /** First send unconfirmed; the check does not see the claim yet; then the resend is refused. */
    async function resendRefused(w: ReturnType<typeof world>, log: string, landed: boolean) {
      w.next = 'maybe_sent_lost';
      await expect(submitClaimOnce(w.input())).rejects.toThrow();
      w.readClaim.mockImplementationOnce(async () => ABSENT);
      if (landed) w.claims.set('bafknew1', OURS);
      const input = w.input();
      input.broadcast = async () => {
        throw refusedInSimulation(log);
      };
      return submitClaimOnce(input);
    }

    it.each([
      ['duplicate', 'rpc error: failed to execute message; id bafknew1: claim with id already exists [x/claims]'],
      ['quota used up by the first', 'rpc error: failed to execute message; authorization not found'],
    ])('%s: success once the claim is confirmed, never a new claim', async (_name, log) => {
      const w = world();
      expect(await resendRefused(w, log, true)).toMatchObject({ claimId: 'bafknew1', already: true });
      expect(w.newClaims).toBe(1);
      expect(claimsOnChain(w)).toBe(1);
    });

    it('duplicate, but the claim cannot be confirmed: not a success, the record stays', async () => {
      const w = world();
      const log = 'rpc error: id bafknew1: claim with id already exists';
      await expect(resendRefused(w, log, false)).rejects.toThrow(CLAIM_CHECK_FAILED);
      expect(loadPendingClaim(COL, ADDR)?.claimId).toBe('bafknew1');
      expect(w.newClaims).toBe(1);
    });

    it('the first is still in the mempool (sequence mismatch): "not confirmed yet"', async () => {
      const w = world();
      const log = 'rpc error: account sequence mismatch, expected 8, got 7: incorrect account sequence';
      await expect(resendRefused(w, log, false)).rejects.toThrow(CLAIM_NOT_CONFIRMED);
      expect(loadPendingClaim(COL, ADDR)?.claimId).toBe('bafknew1');
    });
  });

  it('(e) offline during the check: says so, sends nothing, keeps the record; works once back', async () => {
    const w = world();
    w.next = 'maybe_sent_lands';
    await expect(submitClaimOnce(w.input())).rejects.toThrow();
    w.readClaim.mockImplementationOnce(async () => null);
    await expect(submitClaimOnce(w.input())).rejects.toThrow(CLAIM_CHECK_FAILED);
    expect(w.sends).toHaveLength(1);
    expect(loadPendingClaim(COL, ADDR)).not.toBeNull();
    w.lookupTx.mockImplementationOnce(async () => null);
    w.readClaim.mockImplementationOnce(async () => ABSENT);
    await expect(submitClaimOnce(w.input())).rejects.toThrow(CLAIM_CHECK_FAILED);
    expect(await submitClaimOnce(w.input())).toMatchObject({ already: true });
    expect(w.newClaims).toBe(1);
    expect(claimsOnChain(w)).toBe(1);
  });

  it('changed answers, earlier one may still arrive: wait; nothing signed or sent', async () => {
    const w = world();
    w.next = 'maybe_sent_lost';
    await expect(submitClaimOnce(w.input())).rejects.toThrow();
    const changed = answersFingerprint({ a: 2 });
    await expect(submitClaimOnce(w.input({ answersHash: changed }))).rejects.toThrow(CLAIM_WAIT_EARLIER);
    expect(w.newClaims).toBe(1);
    expect(w.sends).toHaveLength(1);
    expect(loadPendingClaim(COL, ADDR)?.claimId).toBe('bafknew1');
  });

  it('changed answers, earlier one landed: success with the earlier answers, nothing new', async () => {
    const w = world();
    w.next = 'maybe_sent_lands';
    await expect(submitClaimOnce(w.input())).rejects.toThrow();
    const out = await submitClaimOnce(w.input({ answersHash: answersFingerprint({ a: 2 }) }));
    expect(out).toMatchObject({ claimId: 'bafknew1', already: true, answersChanged: true });
    expect(w.newClaims).toBe(1);
  });

  it('changed answers, earlier one certainly failed in its block: the new answers are signed', async () => {
    const w = world();
    w.next = 'failed';
    await expect(submitClaimOnce(w.input())).rejects.toThrow(/out of gas/);
    const out = await submitClaimOnce(w.input({ answersHash: answersFingerprint({ a: 2 }) }));
    expect(out).toMatchObject({ claimId: 'bafknew2', already: false });
    expect(claimsOnChain(w)).toBe(1);
  });

  it('same answers, earlier one failed in its block: the same claim id again (no new upload)', async () => {
    const w = world();
    w.next = 'failed';
    await expect(submitClaimOnce(w.input())).rejects.toThrow();
    expect(await submitClaimOnce(w.input())).toMatchObject({ claimId: 'bafknew1', already: false });
    expect(w.newClaims).toBe(1);
  });

  it('uploaded to the claims service but never broadcast: the same claim id is used, not a new upload', async () => {
    const w = world();
    w.next = 'not_sent';
    await expect(submitClaimOnce(w.input())).rejects.toThrow('signing failed');
    const kept = loadPendingClaim(COL, ADDR)!;
    expect(kept).toMatchObject({ claimId: 'bafknew1', txHashes: [] });
    expect(await submitClaimOnce(w.input())).toMatchObject({ claimId: 'bafknew1', already: false });
    expect(w.newClaims).toBe(1);
    expect(w.sends.map((s) => s.claimId)).toEqual(['bafknew1']);
  });

  it('nothing is broadcast when the record cannot be saved', async () => {
    const w = world();
    storage.failWrites = true;
    const broadcast = vi.fn();
    await expect(submitClaimOnce(w.input({ broadcast }))).rejects.toThrow();
    expect(broadcast).not.toHaveBeenCalled();
  });

  it('two tabs: the second sees the first one’s pending send and uses the same claim id', async () => {
    const w = world();
    w.next = 'maybe_sent_lost';
    await expect(submitClaimOnce(w.input())).rejects.toThrow(); // tab 1
    expect(await submitClaimOnce(w.input())).toMatchObject({ claimId: 'bafknew1' }); // tab 2, same storage
    expect(w.newClaims).toBe(1);
    expect(claimsOnChain(w)).toBe(1);
  });

  it('two tabs at once while the first is still waiting for its block: one claim id, one claim', async () => {
    const w = world();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const tab1 = w.input();
    const inner = tab1.broadcast;
    tab1.broadcast = async (id, onSigned) => {
      onSigned('F'.repeat(64)); // remembered before broadcast
      await gate;
      return inner(id, () => {});
    };
    const first = submitClaimOnce(tab1);
    await vi.waitFor(() => expect(loadPendingClaim(COL, ADDR)?.txHashes).toEqual(['F'.repeat(64)]));
    const second = submitClaimOnce(w.input()); // tab 2: unknown, same answers -> same id
    const out2 = await second;
    release();
    const out1 = await first.catch((e) => e);
    expect(out2.claimId).toBe('bafknew1');
    expect(w.newClaims).toBe(1);
    expect(claimsOnChain(w)).toBe(1);
    // tab 1's own send is refused as a duplicate and confirmed: also a success, not an error
    expect(out1).toMatchObject({ claimId: 'bafknew1', already: true });
  });

  it('sub-claims: linked once to the base claim, retried on a resend when it failed', async () => {
    const w = world();
    const link = vi.fn(async () => false);
    const newClaim = async () => ({ claimId: 'bafksub1', parentClaimId: 'bafkbase', parentCollectionId: '7' });
    w.next = 'maybe_sent_lost';
    await expect(submitClaimOnce(w.input({ newClaim, link }))).rejects.toThrow();
    expect(link).toHaveBeenCalledTimes(1);
    expect(loadPendingClaim(COL, ADDR)).toMatchObject({
      parentClaimId: 'bafkbase',
      parentCollectionId: '7',
      linked: false,
    });
    link.mockImplementation(async () => true);
    const out = await submitClaimOnce(w.input({ newClaim, link }));
    expect(out).toMatchObject({ claimId: 'bafksub1', parentClaimId: 'bafkbase' });
    expect(link).toHaveBeenCalledTimes(2);
    expect((link.mock.calls[1] as any)[0]).toMatchObject({ claimId: 'bafksub1', parentClaimId: 'bafkbase' });
    expect(claimsOnChain(w)).toBe(1);
  });

  it('sub-claims: an already linked claim is not linked again', async () => {
    const w = world();
    savePendingClaim(rec({ claimId: 'bafksub1', parentClaimId: 'b', parentCollectionId: '7', linked: true }));
    const link = vi.fn(async () => true);
    await submitClaimOnce(w.input({ link }));
    expect(link).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------- follow-up: no way out, stale second tab

describe('readAccountSequence', () => {
  it('the BaseAccount sequence and the height it was read at; anything else is unknown', async () => {
    const { QueryAccountResponse } = await import('@ixo/impactxclient-sdk/codegen/cosmos/auth/v1beta1/query');
    const { BaseAccount } = await import('@ixo/impactxclient-sdk/codegen/cosmos/auth/v1beta1/auth');
    const Long = (await import('long')).default;
    const acct = BaseAccount.encode(
      BaseAccount.fromPartial({ address: ADDR, sequence: Long.fromNumber(103, true) } as any),
    ).finish();
    const value = QueryAccountResponse.encode({
      account: { typeUrl: '/cosmos.auth.v1beta1.BaseAccount', value: acct },
    } as any).finish();
    const ok = vi.fn(
      async () =>
        new Response(JSON.stringify({ result: { response: { code: 0, value: toBase64(value), height: '77' } } })),
    );
    vi.stubGlobal('fetch', ok);
    expect(await readAccountSequence(ADDR, 'http://rpc')).toEqual({ sequence: 103, height: 77 });
    const other = QueryAccountResponse.encode({ account: { typeUrl: '/x.Other', value: acct } } as any).finish();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ result: { response: { code: 0, value: toBase64(other), height: '77' } } })),
      ),
    );
    expect(await readAccountSequence(ADDR, 'http://rpc')).toBeNull();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Promise.reject(new TypeError('Failed to fetch'))),
    );
    expect(await readAccountSequence(ADDR, 'http://rpc')).toBeNull();
  });
});

describe('checkPendingClaim: the account sequence proves a send can never land', () => {
  const deps = (seq: { sequence: number; height: number } | null, claim: ChainClaim | null, order: string[] = []) => ({
    readSequence: vi.fn(async () => {
      order.push('sequence');
      return seq;
    }),
    lookupTx: vi.fn(async () => {
      order.push('tx');
      return { found: false } as const;
    }),
    readClaim: vi.fn(async () => {
      order.push('claim');
      return claim;
    }),
  });
  const sent = rec({ txHashes: [H1], sequence: 7 });

  it('sequence past the one used, no tx, no claim at that height or later: certainly not landed', async () => {
    const order: string[] = [];
    expect(
      await checkPendingClaim(sent, deps({ sequence: 8, height: 100 }, { found: false, height: 100 }, order)),
    ).toBe('not_landed');
    expect(order).toEqual(['sequence', 'tx', 'claim']);
    expect(await checkPendingClaim(sent, deps({ sequence: 9, height: 100 }, { found: false, height: 104 }))).toBe(
      'not_landed',
    );
  });

  it('no proof: the claim read on a node that lags behind the sequence read', async () => {
    expect(await checkPendingClaim(sent, deps({ sequence: 8, height: 100 }, { found: false, height: 99 }))).toBe(
      'unknown',
    );
    expect(await checkPendingClaim(sent, deps({ sequence: 8, height: 100 }, { found: false }))).toBe('unknown');
  });

  it('no proof: the sequence is still at the one used, or unknown', async () => {
    expect(await checkPendingClaim(sent, deps({ sequence: 7, height: 100 }, { found: false, height: 100 }))).toBe(
      'unknown',
    );
    expect(await checkPendingClaim(sent, deps(null, { found: false, height: 100 }))).toBe('unknown');
  });

  it('the claim found wins over the sequence', async () => {
    expect(await checkPendingClaim(sent, deps({ sequence: 8, height: 100 }, { ...OURS, height: 100 }))).toBe('landed');
  });

  it('records without a stored sequence never ask for it', async () => {
    const d = deps({ sequence: 99, height: 100 }, { found: false, height: 100 });
    expect(await checkPendingClaim(rec({ txHashes: [H1] }), d)).toBe('unknown');
    expect(await checkPendingClaim(rec({ txHashes: [H1], sequence: 7, sequenceUnknown: true }), d)).toBe('unknown');
    expect(d.readSequence).not.toHaveBeenCalled();
  });
});

describe('nextStep: changed answers, earlier claim may still arrive', () => {
  it('wait first, then offer to send the earlier answers again; the choice resends the same id', () => {
    expect(nextStep('unknown', true)).toBe('wait');
    expect(nextStep('unknown', true, { waited: true })).toBe('offer_resend');
    expect(nextStep('unknown', true, { waited: true, resendEarlier: true })).toBe('resend');
    expect(nextStep('not_landed', true, { resendEarlier: true })).toBe('sign_new');
  });
});

describe('submitClaimOnce: dropped send, changed answers', () => {
  it('stores the sequence and time of each send', async () => {
    const w = world();
    w.next = 'maybe_sent_lost';
    await expect(submitClaimOnce(w.input())).rejects.toThrow();
    expect(loadPendingClaim(COL, ADDR)).toMatchObject({ sequence: 100, lastSentAt: w.clock });
  });

  it('a send without a known sequence makes the record "unknown sequence"', async () => {
    const w = world();
    const input = w.input({
      broadcast: async (_id, onSigned) => {
        onSigned(H1);
        throw maybeSent(H1);
      },
    });
    await expect(submitClaimOnce(input)).rejects.toThrow();
    expect(loadPendingClaim(COL, ADDR)).toMatchObject({ sequenceUnknown: true });
    expect(loadPendingClaim(COL, ADDR)?.sequence).toBeUndefined();
  });

  it('the sequence moved on (another tx landed): the new answers are signed, exactly one claim', async () => {
    const w = world();
    w.next = 'maybe_sent_lost'; // dropped: never in a block
    await expect(submitClaimOnce(w.input())).rejects.toThrow();
    w.otherTx();
    const out = await submitClaimOnce(w.input({ answersHash: answersFingerprint({ a: 2 }) }));
    expect(out).toMatchObject({ claimId: 'bafknew2', already: false });
    expect(Array.from(w.claims.keys())).toEqual(['bafknew2']);
  });

  it('the sequence has not moved: wait, then the offer; sending the earlier answers settles it with one claim', async () => {
    const w = world();
    w.next = 'maybe_sent_lost';
    await expect(submitClaimOnce(w.input())).rejects.toThrow();
    const changed = w.input({ answersHash: answersFingerprint({ a: 2 }) });
    await expect(submitClaimOnce(changed)).rejects.toMatchObject({ kind: 'wait' });
    w.clock += OFFER_RESEND_AFTER_MS;
    await expect(submitClaimOnce(changed)).rejects.toMatchObject({ kind: 'offer_resend' });
    expect(w.sends).toHaveLength(1);
    const out = await submitClaimOnce({ ...changed, resendEarlier: true });
    expect(out).toMatchObject({ claimId: 'bafknew1', already: false, answersChanged: true });
    expect(w.newClaims).toBe(1);
    expect(Array.from(w.claims.keys())).toEqual(['bafknew1']);
  });

  it('a record without a stored sequence takes the offer way after the wait', async () => {
    const w = world();
    savePendingClaim(rec({ claimId: 'bafkold', txHashes: [H1], lastSentAt: w.clock }));
    const changed = w.input({ answersHash: answersFingerprint({ a: 2 }) });
    w.clock += OFFER_RESEND_AFTER_MS;
    await expect(submitClaimOnce(changed)).rejects.toMatchObject({ kind: 'offer_resend' });
    expect(w.readSequence).not.toHaveBeenCalled();
  });
});

describe('a draft submitted in another tab', () => {
  it('records drafts per account, newest 20, and finds them', () => {
    markDraftSubmitted(COL, ADDR, 'd1', 'c1', 1000);
    expect(submittedClaimOf(COL, ADDR, 'd1')).toBe('c1');
    expect(submittedClaimOf(COL, 'ixo1other', 'd1')).toBeNull();
    expect(submittedClaimOf(COL, ADDR, 'd2')).toBeNull();
    expect(submittedClaimOf(COL, ADDR, undefined)).toBeNull();
    for (let i = 0; i < 25; i++) markDraftSubmitted(COL, ADDR, `x${i}`, `c${i}`, 2000 + i);
    expect(submittedClaimOf(COL, ADDR, 'd1')).toBeNull();
    expect(submittedClaimOf(COL, ADDR, 'x24')).toBe('c24');
    markDraftSubmitted(COL, ADDR, undefined, 'c', 1);
  });

  it('the second tab with the same draft says "already submitted" and sends nothing', async () => {
    const w = world();
    expect(await submitClaimOnce(w.input({ draftId: 'draft-A' }))).toMatchObject({ already: false });
    const tabB = await submitClaimOnce(w.input({ draftId: 'draft-A' }));
    expect(tabB).toEqual({ claimId: 'bafknew1', already: true, answersChanged: false, otherTab: true });
    expect(w.sends).toHaveLength(1);
    expect(w.newClaims).toBe(1);
  });

  it('a claim found on chain by the check also marks its draft', async () => {
    const w = world();
    w.next = 'maybe_sent_lands';
    await expect(submitClaimOnce(w.input({ draftId: 'draft-A' }))).rejects.toThrow();
    await submitClaimOnce(w.input({ draftId: 'draft-A' }));
    expect(submittedClaimOf(COL, ADDR, 'draft-A')).toBe('bafknew1');
  });

  it('separate claims on purpose (new drafts) still work in every tab', async () => {
    const w = world();
    await submitClaimOnce(w.input({ draftId: 'draft-A' })); // tab A
    await submitClaimOnce(w.input({ draftId: 'draft-B' })); // tab B, started afresh
    await submitClaimOnce(w.input({ draftId: 'draft-C' })); // tab A again, same answers, new claim
    expect(w.claims.size).toBe(3);
  });
});
