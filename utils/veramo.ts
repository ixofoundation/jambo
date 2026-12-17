// Ed25519 claim-signing key helpers. The claim credential itself is signed by
// utils/claimSigner.ts (it replaced the Veramo agent that used to live here).
import { generateKeyPairFromSeed } from '@stablelib/ed25519';
// @noble/hashes, not @cosmjs/crypto: same digest, without pulling cosmjs + libsodium into
// every importer (utils/claimSigner.golden.test.ts checks the derived keys are unchanged).
import { sha256 } from '@noble/hashes/sha256';
import base58 from 'bs58';

export function deriveEd25519KeyPairFromMnemonic(mnemonic: string): {
  publicKey: Uint8Array;
  secretKey: Uint8Array;
} {
  const seed = sha256(new TextEncoder().encode(mnemonic)).slice(0, 32);
  const keyPair = generateKeyPairFromSeed(seed);
  return { publicKey: keyPair.publicKey, secretKey: keyPair.secretKey };
}

export function publicKeyToMultibase(publicKey: Uint8Array): string {
  const multicodecPrefix = new Uint8Array([0xed, 0x01]);
  const combined = new Uint8Array(multicodecPrefix.length + publicKey.length);
  combined.set(multicodecPrefix);
  combined.set(publicKey, multicodecPrefix.length);
  return 'z' + base58.encode(combined);
}
