# Claims and Collections

Claims are verifiable data submissions recorded on the IXO blockchain, with sensitive form data stored off-chain in Matrix. Claims belong to **claim collections**, which are on-chain entities managed by an admin.

## Claim Collections

A claim collection is an on-chain entity with the following key fields:

| Field | Description |
| --- | --- |
| `id` | Unique collection identifier |
| `entity` | The parent entity DID that owns this collection |
| `admin` | Blockchain address of the collection administrator |
| `protocol` | Protocol entity DID (defines the claim form template) |
| `startDate` | When the collection opens for submissions |
| `endDate` | When the collection closes (0 or absent = always open) |
| `state` | 0 = Created, 1 = Active, 2 = Paused, 3 = Closed |
| `count` | Number of claims submitted |
| `quota` | Maximum number of claims allowed (0 = unlimited) |
| `evaluated` | Number of claims evaluated |
| `approved` / `rejected` / `disputed` | Evaluation counts by status |

### Date Enforcement

- If `endDate` has passed (and is non-zero), users **cannot** submit claims or apply as agents
- If `startDate` is in the future (and is non-zero), users **cannot** submit claims or apply as agents
- If `endDate` is absent, null, or epoch 0 -- the collection is **always open**
- If `startDate` is absent, null, or epoch 0 -- the collection is **already started**

When a collection is not open, the action button area shows "Collection has ended" or "Collection has not started yet" instead of the Apply/Claim buttons.

## Data Flow

```
Blockchain (GraphQL via Blocksync)
  |
  v
fetchCollectionsByEntityDid() (utils/claims.ts)
  |
  v
Redux Store (collectionsSlice) -- normalized by ID, indexed by entity DID
  |
  v
useProtocolCollections(entityDid) hook -- maps to ProtocolCollection[]
  |
  v
Dashboard / CollectionDetail screens
```

The `fetchAllCollectionData` thunk in `store/thunks/dataThunks.ts` orchestrates the full data fetch:

1. Fetch collections for the entity DID
2. Fetch protocol entities for each unique protocol DID
3. Resolve VCT templates and form names from protocol entity linked resources
4. Fetch entity profile (name, logo) from entity settings

## Protocol Entities

Each collection references a **protocol entity** that defines the claim form:

- The protocol entity has `linkedResource` entries (e.g., `#surveyTemplate`, `#vct`, `#vct-1`) that point to SurveyJS JSON form templates
- Service endpoints are resolved via `getServiceEndpoint()` in `utils/url.ts`
- Form data is fetched via `getAdditionalInfo()` in `utils/url.ts`
- Protocol entities are fetched and cached via `fetchProtocolEntity()` in `utils/entity.ts`

## Dashboard

The dashboard screen (`screens/dashboard.tsx`) is the main landing page after login:

- **Route**: `/entities/[entityId]`
- **Entity DID**: Comes from the route param; the set of available entities is sourced from the jambo worker whitelist (cached locally)
- **Shows**: All claim collections belonging to the entity, with:
  - Collection name (from protocol VCT template title)
  - Date info ("Ended ..." or "Started ...")
  - Per-collection auth status badge: `Agent` (green), `Pending` (orange), or none
- **Status check**: For each collection, queries on-chain authz grants and Bid Bot for bid status
- **Navigation**: Clicking a collection navigates to `/entities/[entityId]/claimCollections/[collectionId]`

## Collection Detail

The collection detail screen (`screens/collectionDetail.tsx`) shows a single collection:

- **Header**: Collection name, submission count (with quota if set)
- **Auth check**: Polls every 5 seconds for `SubmitClaimAuthorization` and `EvaluateClaimAuthorization` grants
- **Status banners** (shown based on auth state):
  - No authorization + no bid: "Apply as a service agent to start submitting claims."
  - Pending bid: "Application pending -- Your agent application is being reviewed."
  - Expired/not started: Shows date-based message in button area
- **Claims list**: Shows user's past claims with status badges (Pending, Approved, Rejected, Disputed). Clickable to view claim details in read-only mode.
- **Action button**: "Apply as Agent", "New Claim", or "Continue Claim" (if draft exists)

## Claim Submission Flow

When an authorized agent submits a claim:

1. **Open form**: Fetch the SurveyJS template from the protocol entity's linked resource. Render via SurveyJS with the app's custom theme (`constants/surveyTheme.ts`)

2. **Fill out form**: User completes the survey. Changes are auto-saved as a draft.

3. **Submit**: On completion, `submitClaimOnce()` (`utils/claimSubmission.ts`) runs these steps, with the page's automatic reload held (`holdReload()`):
   1. **Earlier submission**: If a submission of this collection is pending, find out what happened to it first (see [One claim per submission](#one-claim-per-submission))
   2. **Key derivation**: Derive the Ed25519 keypair from the signing mnemonic kept in secure storage (`deriveEd25519KeyPairFromMnemonic()`, `utils/veramo.ts`)
   3. **DID verification method**: If the user's DID doesn't have that Ed25519 verification method, add one on-chain via `MsgUpdateIidDocument` (`utils/did.ts`)
   4. **Sign credential**: Sign the survey data as a W3C Verifiable Credential with an `Ed25519Signature2018` proof (`signClaimCredential()`, `utils/claimSigner.ts`, loaded at this moment)
   5. **Store in Matrix**: Save the signed VC to the Claim Bot, which returns a CID (content identifier). The CID is the claim id
   6. **Remember**: Save the pending submission before anything is broadcast
   7. **Blockchain transaction**: Broadcast `MsgSubmitClaim` (wrapped in `MsgExec` for authz) with the claim id, collection ID, and agent details. The signer reports the tx hash and account sequence before broadcasting (`onSigned`)
   8. **Cleanup**: Clear draft and pending record, close survey, refresh claims and bids

### Claim signer

`utils/claimSigner.ts` replaced the Veramo agent. Claims are judged and paid on the signed document, so its output must be byte-identical to Veramo's (same JSON, key order and JWS). `utils/claimSigner.golden.test.ts` checks this on many inputs against `utils/__golden__/claimCredential.golden.json`, recorded from Veramo, and has Veramo verify the new signer's output. Veramo is a dev dependency for this test only. Regenerate the fixture only from Veramo (`REGENERATE_CLAIM_GOLDEN=1 npx vitest run utils/claimSigner.golden.test.ts`), never to make a change pass.

As before with Veramo, survey answers whose names have no colon are dropped by JSON-LD canonicalisation and are not covered by the signature (names such as `ixo:baseClaimCID` are). Changing that would change every signature.

### One claim per submission

Signing again makes a new credential and so a new claim id, so a retry after a broadcast that was not confirmed could make two claims. `utils/claimSubmission.ts` prevents that:

- Before broadcasting, the submission is stored in its own localStorage key `jambo_claim_pending:<collectionId>`: claim id, collection, address, chain id, a SHA-256 fingerprint of the answers, tx hashes and the highest account sequence used. Not in the Redux draft: redux-persist rewrites the whole saved state from every tab, and writes too late. No answers are stored there.
- On Submit, on "Try again" and when the form opens with a pending record, the app checks the chain first (account sequence, the sent txs by hash, then the claim by id):
  - **landed** (this person's claim in this collection): success, nothing is sent ("Your claim was already submitted.");
  - **certainly not landed**: same answers → the same claim id is sent again (the chain refuses a duplicate id, code 1105); changed answers → the new answers are signed;
  - **may still arrive**: same answers → the same claim id again; changed answers → "Your earlier claim may still go through…" for 60 s, then an offer to send the earlier answers again;
  - **check failed** (offline): an error, nothing is sent, the record is kept.
- A failed resend counts as "already submitted" only after the claim is read from chain state; error text alone never counts.
- Drafts carry a `draftId`. When a submission finishes, its draft id is recorded (`jambo_claim_pending:<collectionId>:done`), so another tab holding the same draft says "Your claim was already submitted." instead of sending it again.
- Sign-out clears every `jambo_claim_pending:` key (`lib/session/signOutClear.ts`).

Tests: `utils/claimSubmission.test.ts`, `store/slices/claimDraftsSlice.test.ts`.

### Key Files

| File                                                               | Purpose                                                                        |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------ |
| `screens/collectionForm.tsx`                                       | The claim form; orchestrates the full submission flow                          |
| `screens/collectionFormSurvey.ts`, `collectionFormSurveyLoader.ts` | SurveyJS code, loaded on demand (prefetched when a form button shows)          |
| `utils/claimSubmission.ts`                                         | Pending record, chain check, one claim per submission                          |
| `utils/claimSigner.ts`                                             | Claim credential signing (Ed25519Signature2018)                                |
| `utils/veramo.ts`                                                  | Ed25519 key derivation from the signing mnemonic (name kept; no Veramo inside) |
| `utils/signingMnemonic.ts`                                         | Signing mnemonic generation, encryption, storage in Matrix                     |
| `utils/did.ts`                                                     | DID document checks, Ed25519 verification method registration                  |
| `store/slices/claimDraftsSlice.ts`                                 | Draft persistence                                                              |

## Claim Drafts

Claim drafts are auto-saved as the user fills out a form:

- **Trigger**: `survey.onValueChanged` fires on every field change
- **Storage**: Redux store (`claimDraftsSlice`), keyed by `collectionId`
- **Persistence**: The slice is persisted via `redux-persist` (survives page refreshes)
- **Draft data**: `{ surveyMode, surveyTemplate, surveyData, updatedAt, draftId }` (`draftId` is set on first save and kept while edited; it lets other tabs see that this draft was already submitted)
- **Resume**: When returning to a collection with a draft, the button shows "Continue Claim" and restores the saved data
- **Discard**: User can discard a draft via the close confirmation dialog

## Viewing Claims

Users can view their past claims in read-only mode:

1. Click a claim in the claims list
2. Claim data is fetched from the Claim Bot (`queryClaim()`)
3. If the claim is a signed Verifiable Credential, the `credentialSubject` is extracted
4. The same SurveyJS template is loaded in `display` mode with the data pre-filled
5. The Complete button is hidden (`showCompleteButton: false`); page navigation remains enabled so users can review multi-page claims.

### Reading Claim Media

A file answer's `serviceEndpoint` is written by the claim's submitter, so it is untrusted input, and it is read as soon as the claim opens. `getSurveyFilePreview` and `getSurveyFileBlob` (`lib/matrix/matrixClaims.ts`) treat it like this:

| Link | What it gets |
| --- | --- |
| `…/api/fs/cid/…` on the configured VFS host (`VFS_BASE_URL`) | A fresh `fs/read` UCAN for that collection's lane (`lib/vfs/claimMedia.ts`) |
| Any other https host that publishes its own `did:web` (`did:web:<host>` at `/.well-known/did.json`) | A fresh 5-minute UCAN with that DID as audience, `can: "*"` on `ixo:matrix-claims-bot` (`utils/ucanClaimBot.ts`), no redirects |
| Any other https host | An unauthenticated read: no token, no cookies, no referrer |
| Not https | Nothing is fetched |

The viewer's Matrix OpenID token is never sent to these links. It goes only to the bots configured in `NEXT_PUBLIC_MATRIX_*_BOT_URL`.

There is no host allowlist, so claims bots on other homeservers work without configuration. The binding is what keeps a fake host harmless: `utils/serviceDid.ts` accepts a `did.json` (or a cached value) only when it names the link's own host, so a fake host can only ever get a token addressed to itself, which no real service accepts. `*` is used because deployed claims bots accept nothing narrower. They answer any other ability or resource as a guest.

The UCAN is verified against the viewer's IID document, so their ed25519 signing key must be registered on chain. Reads do not register it, because that would need a signed transaction. Without it, or when a read fails for any other reason, SurveyJS shows its file error state. A claims bot served over plain http (a local harness) gets no read.

## Claim Evaluation

Claim evaluation statuses are displayed as badges:

| Status | Value | Color |
| --- | --- | --- |
| Pending | (no evaluation) | Grey |
| Approved | `status === 1` | Green |
| Rejected | `status === 2` | Red |
| Disputed | `status === 3` | Amber |

Evaluation is performed externally by authorized Evaluation Agents via a separate admin interface (not part of this app's current UI).
