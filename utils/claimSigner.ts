/**
 * Signs a claim as a W3C Verifiable Credential with an `Ed25519Signature2018` proof.
 *
 * This replaces the Veramo agent Jambo used before (`@veramo/core` + `credential-w3c` +
 * `credential-ld` + `kms-local`, about 660 kB gzip at submit). Claims are judged and paid on
 * the basis of this document, so the output must be IDENTICAL to Veramo's: the same JSON,
 * key order included, and the same JWS. `utils/claimSigner.golden.test.ts` proves that
 * against the old Veramo code for many inputs, and checks that Veramo verifies our output.
 *
 * What Veramo did, step by step (and what this file repeats):
 * 1. `credential-w3c`: `issuanceDate = new Date().toISOString()` (with milliseconds).
 * 2. `credential-ld`: `@context` and `type` normalised (already in the right form here).
 * 3. `@digitalcredentials/vc` `issue()`: `_checkCredential` (only the subject `id` check can
 *    fail for our fixed skeleton: survey data may carry an `id` key that replaces it).
 * 4. `@transmute/ed25519-signature-2018` `createProof()`:
 *    proof = { @context: <document @context>, type, created (no ms), verificationMethod,
 *    proofPurpose: 'assertionMethod' }; verifyData = sha256(c14n(proof)) || sha256(c14n(doc)),
 *    where c14n is `@transmute/jsonld` `safeCanonize` (jsonld 5.2.0, URDNA2015). That function
 *    also rejects any nested `id` / `@id` whose value is not an absolute IRI.
 *    NOTE: the credentials v1 context has no `@vocab`, so survey answers whose names are plain
 *    words are dropped by canonicalisation and are NOT covered by the signature (only names
 *    with a colon, such as `ixo:baseClaimCID`, are). That is how Veramo behaved too; changing
 *    it would change every signature, so it is kept exactly.
 * 5. Veramo's signer: detached JWS, header {alg:'EdDSA', b64:false, crit:['b64']},
 *    signature over `<header>.` + verifyData bytes (Ed25519 is deterministic).
 * 6. `jsonld.addValue(document, 'proof', proof)` appends `proof` as the last key.
 *
 * The only JSON-LD document ever loaded is the bundled credentials v1 context; any other URL
 * fails (Veramo would have tried the network for it).
 */
import { sha256 } from '@noble/hashes/sha256';
import { sign as ed25519Sign } from '@stablelib/ed25519';
import base58 from 'bs58';
// The exact canonicaliser Veramo's Ed25519Signature2018 suite used (pins jsonld 5.2.0).
// @ts-ignore - no type declarations for the dist path
import { safeCanonize } from '@transmute/jsonld/dist/safeCanonize';

import { CREDENTIALS_V1_CONTEXT, CREDENTIALS_V1_URL } from './claimCredentialContext';

/** base64url("{"alg":"EdDSA","b64":false,"crit":["b64"]}"), as Veramo's `encodeJoseBlob` made it. */
export const JWS_HEADER_B64URL = 'eyJhbGciOiJFZERTQSIsImI2NCI6ZmFsc2UsImNyaXQiOlsiYjY0Il19';

export type ClaimKeyPair = { publicKey: Uint8Array; secretKey: Uint8Array };

async function documentLoader(url: string) {
  if (url === CREDENTIALS_V1_URL) {
    return { contextUrl: null, documentUrl: url, document: CREDENTIALS_V1_CONTEXT };
  }
  throw new Error(`Claim signing: unknown JSON-LD document ${url}`);
}

function base64url(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function utf8(s: string): Uint8Array {
  return new TextEncoder().encode(s);
}

/** `new Date().toISOString()` without the milliseconds, as the 2018 suite writes `created`. */
function proofDate(now: Date): string {
  const s = now.toISOString();
  return s.substr(0, s.length - 5) + 'Z';
}

function assertUri(id: unknown, propertyName: string) {
  try {
    new URL(id as string);
  } catch (e) {
    const error = new TypeError(`"${propertyName}" must be a URI: "${id}".`);
    (error as any).cause = e;
    throw error;
  }
}

/**
 * Builds and signs the claim credential. `now` is for tests; in the app it is the current time
 * (Veramo used one clock for `issuanceDate` and `created`; both come from `now` here).
 */
export async function signClaimCredential(
  keyPair: ClaimKeyPair,
  userDid: string,
  surveyData: Record<string, any>,
  now: Date = new Date(),
) {
  const verificationMethod = `${userDid}#${base58.encode(keyPair.publicKey)}`;
  const credential: Record<string, any> = {
    '@context': [CREDENTIALS_V1_URL],
    type: ['VerifiableCredential', 'ClaimCredential'],
    issuer: userDid,
    credentialSubject: {
      id: userDid,
      type: ['ClaimCredential'],
      ...surveyData,
    },
  };
  credential.issuanceDate = now.toISOString();

  // @digitalcredentials/vc _checkCredential: the subject id (survey data can replace it).
  if (credential.credentialSubject.id) assertUri(credential.credentialSubject.id, 'credentialSubject.id');

  // The suite canonicalises the proof options inside the document's @context, then (with
  // compactProof false) removes that @context from the proof it attaches.
  const proof: Record<string, any> = {
    type: 'Ed25519Signature2018',
    created: proofDate(now),
    verificationMethod,
    proofPurpose: 'assertionMethod',
  };

  const c14nProof: string = await safeCanonize({ '@context': credential['@context'], ...proof }, { documentLoader });
  const c14nDocument: string = await safeCanonize({ ...credential }, { documentLoader });
  const proofHash = sha256(utf8(c14nProof));
  const docHash = sha256(utf8(c14nDocument));
  const verifyData = new Uint8Array(proofHash.length + docHash.length);
  verifyData.set(proofHash);
  verifyData.set(docHash, proofHash.length);

  const headerDot = utf8(`${JWS_HEADER_B64URL}.`);
  const message = new Uint8Array(headerDot.length + verifyData.length);
  message.set(headerDot);
  message.set(verifyData, headerDot.length);
  const signature = ed25519Sign(keyPair.secretKey, message);

  proof.jws = `${JWS_HEADER_B64URL}..${base64url(signature)}`;
  credential.proof = proof;
  return credential;
}
