/**
 * Golden test for the claim credential signer. Claims are judged and paid on the basis of
 * the signed document, so the new signer (`utils/claimSigner.ts`) must give byte-identical
 * output to the Veramo agent Jambo used before (`utils/__golden__/veramoReference.ts`).
 *
 * - `claimCredential.golden.json` holds outputs recorded from the OLD Veramo code
 *   (regenerate ONLY from Veramo: `REGENERATE_CLAIM_GOLDEN=1 npx vitest run utils/claimSigner.golden.test.ts`).
 * - Every vector is also signed live by both implementations and compared as serialised JSON
 *   (so key order counts), and Veramo must verify the new signer's output.
 * - Error inputs must fail in both with the same message.
 */
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sha256 as cosmjsSha256 } from '@cosmjs/crypto';
import { generateKeyPairFromSeed } from '@stablelib/ed25519';

import { deriveEd25519KeyPairFromMnemonic } from '@utils/veramo';
import { DIDS, ERROR_VECTORS, MNEMONICS, NOWS, VECTORS } from './__golden__/claimVectors';
import { createVeramoAgent, signClaimCredential as veramoSign } from './__golden__/veramoReference';

// jsonld 5's node document loader loads @digitalbazaar/http-client@1 through the `esm` package,
// which Node 22+ cannot run. Nothing here may touch the network anyway: replace it with a stub
// that throws, and make fetch throw too.
const req = createRequire(import.meta.url);
const httpClientPath = req.resolve('@digitalbazaar/http-client');
(req.cache as any)[httpClientPath] = {
  id: httpClientPath,
  filename: httpClientPath,
  loaded: true,
  exports: {
    httpClient: new Proxy({}, { get: () => () => Promise.reject(new Error('network access in claim golden test')) }),
  },
};

const GOLDEN_PATH = fileURLToPath(new URL('./__golden__/claimCredential.golden.json', import.meta.url));
const REGENERATE = process.env.REGENERATE_CLAIM_GOLDEN === '1';

type Case = { key: string; mnemonic: string; did: string; now: string; data: Record<string, any> };

function cases(): Case[] {
  const out: Case[] = [];
  VECTORS.forEach((v, i) => {
    // Every vector with the first key/DID/time, and spread the others over the vectors.
    const combos = [
      [0, 0, 0],
      [i % MNEMONICS.length, i % DIDS.length, i % NOWS.length],
      [(i + 1) % MNEMONICS.length, (i + 1) % DIDS.length, (i + 2) % NOWS.length],
    ];
    const seen = new Set<string>();
    for (const [m, d, n] of combos) {
      const key = `${v.name}|m${m}|d${d}|t${n}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ key, mnemonic: MNEMONICS[m], did: DIDS[d], now: NOWS[n], data: v.data });
    }
  });
  return out;
}

async function signWithVeramo(c: { mnemonic: string; did: string; now: string; data: Record<string, any> }) {
  vi.setSystemTime(new Date(c.now));
  const keyPair = deriveEd25519KeyPairFromMnemonic(c.mnemonic);
  const agent = await createVeramoAgent(keyPair, c.did);
  // Veramo mutates nothing we pass, but give it its own copy to be sure.
  return veramoSign(agent, c.did, structuredClone(c.data));
}

async function signWithNew(c: { mnemonic: string; did: string; now: string; data: Record<string, any> }) {
  const { signClaimCredential } = await import('./claimSigner');
  const keyPair = deriveEd25519KeyPairFromMnemonic(c.mnemonic);
  return signClaimCredential(keyPair, c.did, structuredClone(c.data), new Date(c.now));
}

const realFetch = globalThis.fetch;
beforeAll(() => {
  globalThis.fetch = (async (url: any) => {
    throw new Error(`network access in claim golden test: ${String(url)}`);
  }) as any;
  vi.useFakeTimers({ toFake: ['Date'] });
});
afterAll(() => {
  globalThis.fetch = realFetch;
  vi.useRealTimers();
});

describe('claim signer golden vectors (recorded from Veramo)', () => {
  it('the recorded vectors are what Veramo produces today', async () => {
    const recorded: Record<string, string> = {};
    for (const c of cases()) recorded[c.key] = JSON.stringify(await signWithVeramo(c));
    if (REGENERATE) writeFileSync(GOLDEN_PATH, JSON.stringify(recorded, null, 2) + '\n');
    const golden = JSON.parse(readFileSync(GOLDEN_PATH, 'utf8'));
    expect(Object.keys(golden).sort()).toEqual(Object.keys(recorded).sort());
    for (const k of Object.keys(recorded)) expect(recorded[k], k).toBe(golden[k]);
  }, 120_000);

  it('the bundled credentials v1 context is Veramo’s copy', async () => {
    const { LdDefaultContexts } = await import('@veramo/credential-ld');
    const { CREDENTIALS_V1_CONTEXT, CREDENTIALS_V1_URL } = await import('./claimCredentialContext');
    expect(JSON.stringify(CREDENTIALS_V1_CONTEXT)).toBe(JSON.stringify(LdDefaultContexts.get(CREDENTIALS_V1_URL)));
  });

  it('the key derivation is unchanged (noble sha256 = cosmjs sha256)', () => {
    for (const m of MNEMONICS) {
      const seed = cosmjsSha256(new TextEncoder().encode(m)).slice(0, 32);
      const old = generateKeyPairFromSeed(seed);
      const now = deriveEd25519KeyPairFromMnemonic(m);
      expect(Buffer.from(now.publicKey).toString('hex')).toBe(Buffer.from(old.publicKey).toString('hex'));
      expect(Buffer.from(now.secretKey).toString('hex')).toBe(Buffer.from(old.secretKey).toString('hex'));
    }
  });
});

describe('new claim signer = Veramo', () => {
  it('gives the recorded JSON and JWS for every vector (key order included)', async () => {
    const golden = JSON.parse(readFileSync(GOLDEN_PATH, 'utf8'));
    for (const c of cases()) {
      const out = await signWithNew(c);
      expect(JSON.stringify(out), c.key).toBe(golden[c.key]);
    }
  }, 120_000);

  it('gives the same output as a live Veramo run', async () => {
    for (const c of cases()) {
      const [a, b] = [await signWithVeramo(c), await signWithNew(c)];
      expect(JSON.stringify(b), c.key).toBe(JSON.stringify(a));
    }
  }, 120_000);

  it('Veramo verifies the new output, and rejects a tampered signed field', async () => {
    const c = cases().find((x) => x.key.startsWith('colon-keys-are-signed'))!;
    const out = await signWithNew(c);
    const agent = await createVeramoAgent(deriveEd25519KeyPairFromMnemonic(c.mnemonic), c.did);
    vi.setSystemTime(new Date(c.now));
    const ok = await agent.verifyCredential({ credential: out as any });
    expect(ok.verified).toBe(true);
    const tampered = structuredClone(out);
    tampered.credentialSubject['ixo:baseClaimCID'] = 'bafkreiforged';
    const bad = await agent.verifyCredential({ credential: tampered as any });
    expect(bad.verified).toBe(false);
  }, 60_000);

  it('fails like Veramo on bad ids, with the same message', async () => {
    for (const v of ERROR_VECTORS) {
      const c = { mnemonic: MNEMONICS[0], did: DIDS[0], now: NOWS[0], data: v.data };
      const oldErr = await signWithVeramo(c).then(
        () => null,
        (e) => String(e?.message ?? e),
      );
      const newErr = await signWithNew(c).then(
        () => null,
        (e) => String(e?.message ?? e),
      );
      expect(oldErr, v.name).not.toBeNull();
      expect(newErr, v.name).toBe(oldErr);
    }
  }, 60_000);
});
