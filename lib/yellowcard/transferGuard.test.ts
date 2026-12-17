import { describe, expect, it, vi } from 'vitest';

import type { OfframpTransaction } from 'lib/yellowcard/offrampClient';
import { DEPOSIT_NOT_FOUND_AFTER_MS } from 'lib/yellowcard/pendingDeposit';
import { judgeTransfer, resendBlock, waitForTransfer } from './transferGuard';

const NOW = Date.UTC(2026, 11, 14, 12, 53, 56);

function row(over: Partial<OfframpTransaction> = {}): OfframpTransaction {
  return {
    id: 'or-1',
    status: 'created',
    deposit_address: '0xdeposit',
    expires_at: Math.floor(NOW / 1000) + 3600,
    skip_tx_hash: null,
    skip_status: null,
    ...over,
  } as OfframpTransaction;
}

describe('resendBlock', () => {
  it('lets only a withdrawal that still waits for its first transfer be sent', () => {
    expect(resendBlock(row(), NOW)).toBeNull();
  });

  it('never re-sends one the worker holds a transfer for', () => {
    expect(resendBlock(row({ skip_tx_hash: 'AB'.repeat(32) }), NOW)).toBe('recorded');
  });

  it('never re-sends one that moved past "waiting for your transfer"', () => {
    expect(resendBlock(row({ status: 'deposit_submitted' }), NOW)).toBe('moved_on');
    expect(resendBlock(row({ status: 'expired' }), NOW)).toBe('moved_on');
    expect(resendBlock(row({ skip_status: 'returning_to_ixo' }), NOW)).toBe('moved_on');
  });

  it('never re-sends one about to expire, or without a deposit address', () => {
    expect(resendBlock(row({ expires_at: Math.floor(NOW / 1000) + 60 }), NOW)).toBe('expiring');
    expect(resendBlock(row({ expires_at: null }), NOW)).toBe('expiring');
    expect(resendBlock(row({ deposit_address: null }), NOW)).toBe('no_address');
  });
});

describe('judgeTransfer', () => {
  it('in a block: code 0 went through, anything else failed', () => {
    expect(judgeTransfer({ found: true, code: 0 }, NOW, NOW)).toBe('success');
    expect(judgeTransfer({ found: true, code: 5 }, NOW, NOW)).toBe('failed');
  });

  it('not found: unknown until long after signing, then never sent', () => {
    expect(judgeTransfer({ found: false }, NOW, NOW + 60_000)).toBe('unknown');
    expect(judgeTransfer({ found: false }, NOW, NOW + DEPOSIT_NOT_FOUND_AFTER_MS + 1)).toBe('never_sent');
  });

  it('the chain could not be asked: always unknown, never "never sent"', () => {
    expect(judgeTransfer(null, NOW, NOW + DEPOSIT_NOT_FOUND_AFTER_MS * 10)).toBe('unknown');
  });
});

describe('waitForTransfer', () => {
  function clock() {
    let t = NOW;
    return { now: () => t, sleep: vi.fn(async (ms: number) => void (t += ms)) };
  }

  it('returns as soon as the chain has it', async () => {
    const lookup = vi
      .fn()
      .mockResolvedValueOnce({ found: false })
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ found: true, code: 0 });
    await expect(waitForTransfer({ txHash: 'H', lookup, ...clock() })).resolves.toBe('success');
    expect(lookup).toHaveBeenCalledTimes(3);
  });

  it('a failure code is failed', async () => {
    const lookup = vi.fn().mockResolvedValue({ found: true, code: 11 });
    await expect(waitForTransfer({ txHash: 'H', lookup, ...clock() })).resolves.toBe('failed');
  });

  it('still unknown when the wait is over', async () => {
    const lookup = vi.fn().mockResolvedValue({ found: false });
    await expect(waitForTransfer({ txHash: 'H', lookup, waitMs: 9_000, everyMs: 3_000, ...clock() })).resolves.toBe(
      'unknown',
    );
    expect(lookup).toHaveBeenCalledTimes(4);
  });
});
