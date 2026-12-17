# Performance: what keeps Jambo small

Jambo runs on cheap, older Android phones. Since PR 169 (Dec 2026) the JavaScript every page loads
first went from about 1,612 kB to about 163 kB (gzip), and `/` from about 1,624 kB to about 176 kB. This page lists the
rules that keep it there, and how the heavy parts load.

## Browser floor

Chrome 85, Safari 14.1, Firefox 79 for the app; Chrome 96, Safari 15 for the Data Store (the crypto
wasm). Next 12 does not compile `node_modules`, so any dependency that ships newer syntax raises the
floor for the chunk it lands in. Do not raise it.

## Lazy loading rules

The app shell is `pages/_app.tsx` and everything it imports statically (providers, store, guards,
header, toasts). Nothing below may be imported statically from the shell at run time (`import type`
is fine; it is erased). Pages follow the same rule where they can: a page's own chunk is loaded on
every visit to it.

| Code                                                                                            | Only here                                                                                                                                                    | How the rest of the app gets it                                                                          |
| ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| `matrix-js-sdk`, `@matrix-org/matrix-sdk-crypto-wasm`                                           | `lib/matrix/runtime.ts`                                                                                                                                      | `loadMatrixRuntime()` (`lib/matrix/runtimeLoader.ts`); SDK enum values from `lib/matrix/sdkConstants.ts` |
| `@ixo/impactxclient-sdk` package root                                                           | nowhere in app code                                                                                                                                          | exact modules, e.g. `@ixo/impactxclient-sdk/codegen/ixo/claims/v1beta1/tx` (see "Chain SDK")             |
| Signing (`lib/authHub/signAndBroadcast`, cosmjs signing client)                                 | loaded on demand by `providers/auth.tsx`                                                                                                                     | `prefetchSigner()` at idle on screens with a signing button                                              |
| Claim credential signer `utils/claimSigner`                                                     | `import()` at submit                                                                                                                                         | –                                                                                                        |
| SurveyJS (`survey-core`, `survey-react-ui`)                                                     | claim form chunks: `screens/collectionFormSurvey.ts`, `SubclaimModal`, `ApprovePaymentSourceClaimModal`, `lib/here/MapGridSelector.tsx`, `constants/survey*` | `loadClaimFormSurvey()` / `prefetchClaimFormSurvey()` (`screens/collectionFormSurveyLoader.ts`)          |
| `@ixo/ucan`                                                                                     | modules loaded on use (KYC Hub token, Yellow Card, Yoma sync client, email notifier)                                                                         | `import()` where it is needed                                                                            |
| maplibre CSS                                                                                    | `lib/here/HereMap.tsx`                                                                                                                                       | `lib/here/HereMapClient.tsx` (`next/dynamic`, no SSR)                                                    |
| `react-dom/server`                                                                              | nowhere                                                                                                                                                      | the map icon is a plain SVG string (`lib/here/mapIconSvg.ts`)                                            |
| `crypto-js` root, Node `crypto`                                                                 | nowhere in browser code                                                                                                                                      | `crypto-js/aes`, `crypto-js/core`, `crypto-js/sha256`, `crypto-js/enc-utf8`                              |
| Encryption repair, local currency, room-bot mnemonic, dev bypass, `tus-js-client`, `posthog-js` | `import()` on use                                                                                                                                            | –                                                                                                        |

Background downloads (prefetches) go through `quietChunkLoad()`, so a failed prefetch never reloads
the page or shows a message. After adding an import, build and run the size script (below): the
`/_app` total must not jump.

## Chunk recovery

`lib/chunkRecovery.ts` wraps webpack's chunk loader once (`installChunkRecovery()` in `_app`). A
chunk that fails to load (deploy replaced it, connection dropped) is tried again after 1.5 s; if it
fails again the page reloads once per build, but only when online, nothing is typed on the page and
no work holds the reload. Otherwise `ChunkErrorNotice` shows a "Reload" button. Wrap anything a
reload must not cut short in `holdReload()` / `withReloadHeld()`: claim submit, payments, airtime
burn and redeem, encryption setup and repair, evidence uploads already do.

While the saved state is read, the server HTML shows a static skeleton (`components/AppSkeleton.tsx`)
instead of a blank page.

## Matrix: IXO fork and crypto wasm

- `matrix-js-sdk` is the IXO fork 45.2.0-ixo.4 and the crypto wasm is the IXO build 18.9.2-ixo.1,
  both installed from GitHub release tarballs (`package.json` `dependencies` and `resolutions`).
  What the fork removes and changes: `IXO-FORK.md` in
  [ixofoundation/matrix-js-sdk](https://github.com/ixofoundation/matrix-js-sdk) (branch `v45.2.0-ixo`)
  and [ixofoundation/matrix-sdk-crypto-wasm](https://github.com/ixofoundation/matrix-sdk-crypto-wasm)
  (branch `v18.9.2-ixo`).
- The SDK calls `Promise.withResolvers` (Chrome 119, Safari 17.4). `lib/matrix/promiseWithResolvers.ts`
  adds it on older browsers; it must stay the first import of `lib/matrix/runtime.ts` and `utils/matrix.ts`.
- The build loader `scripts/build/crypto-wasm-loader.js` (rule in `next.config.js`) serves a copy of
  the wasm without debug sections (`scripts/build/wasm-strip.js`; 2,108 → 1,467 kB gzip), and makes a
  failed wasm download retryable. It fails the build if the package's code no longer matches the two
  patterns it rewrites.
- The Matrix runtime starts at idle after the first paint when a session is re-attached, at once when
  a screen needs the Data Store, and in parallel with the Matrix login on a fresh sign-in
  (`providers/backgroundSetup.tsx`). The home deck reads its saved choices before the Data Store is up
  (`utils/deckPrefs.ts`).

**Upgrading** either package: change both URLs (dependency and resolution) to the new release,
`yarn install`, then `yarn test` (`scripts/build/cryptoWasmLoader.test.ts`,
`lib/matrix/sdkConstants.test.ts` and `lib/matrix/promiseWithResolvers.test.ts` catch the usual
breaks) and a production build. TypeScript 4.7 sees the SDK's types as `any`, so the typecheck does not
cover SDK calls: check every SDK method Jambo calls still exists in the fork, then run sign-in, chat,
encrypted DM and reload on a test environment.

## Chain SDK 3.2 and `lib/chain`

- `@ixo/impactxclient-sdk` 3.2.0 with cosmjs 0.39.0 (`@cosmjs/stargate` is pinned in `resolutions`).
- Import exact modules only. TypeScript 4.7 does not read the package's `exports` map, so each new
  subpath needs one line in `lib/chain/sdk-subpaths.d.ts`.
- Chain reads go through `lib/chain/query.ts` (`createChainQueryClient`): the same ABCI queries over
  one JSON-RPC POST, decoded with the SDK's codecs, without the SDK query client. A new query needs its
  request and response codec added there.
- `lib/chain/golden.test.ts` checks every message Jambo builds, every signed TxRaw and every decoded
  query answer against `lib/chain/__fixtures__/golden.json`, written with the old stack (SDK 2.4.10,
  cosmjs 0.32.4). Never regenerate it to make a version bump pass; `GOLDEN_WRITE=1` is only for adding
  a new vector on purpose.

### `@scure/base` pin

`@cosmjs/encoding` 0.39.0 calls `bech32.decode(address, Infinity)`, which `@scure/base` 2.3.0 and
later reject, so every address decode would throw. `resolutions` pins the copy cosmjs uses:
`"**/@cosmjs/encoding/@scure/base": "2.2.0"` (cosmjs issue 1982). Remove the pin when cosmjs releases a
fix. `lib/chain/bech32Pin.test.ts` fails if the resolved version breaks again.

## Claims

- The claim credential is signed by `utils/claimSigner.ts`, a small Ed25519Signature2018 signer that
  replaced the Veramo agent. Claims are paid on this document, so its output must be byte-identical to
  Veramo's: `utils/claimSigner.golden.test.ts` compares both on many inputs against
  `utils/__golden__/claimCredential.golden.json` (recorded from Veramo) and has Veramo verify the
  result. Veramo stays a dev dependency for this test only. Regenerate the fixture only from Veramo
  (`REGENERATE_CLAIM_GOLDEN=1`).
- Double-claim protection: [claims.md](claims.md#one-claim-per-submission).

## Network and assets

- **Fonts:** Nunito is self-hosted (`styles/fonts.css`, `public/fonts/nunito-v32/`, same faces and
  ranges Google Fonts served). Latin is preloaded in `pages/_document.tsx`; `vercel.json` gives the
  files a one-year immutable cache.
- **Image optimiser:** entity hero images go through `/_next/image` (device width, WebP) only when
  their host is in `components/Deck/imageHosts.json` (read by `next.config.js` and
  `components/Deck/heroImage.ts`). `HeroImg` falls back to the original URL once if the optimiser
  fails. SVG and other hosts load directly. Every listed host can use our Vercel image quota: add hosts
  sparingly.
  For our Matrix servers the app only sends their own media (`isOptimisable`). `/_next/image` itself
  cannot check the path (Next 12 allows whole hosts; a `vercel.json` redirect does not run before it), so
  outsiders could spend image quota on files those servers serve. A Next upgrade (`remotePatterns`) closes this.
- **Blocksync:** read queries are GraphQL over GET without headers (no CORS preflight; the API answers
  with a weak ETag, so a repeat costs a 304). POST is used for long queries, mutations and as fallback
  (`utils/graphql.ts`).
- **Jambo worker proxy:** `pages/api/yomaWorker/[...path].ts` lets Vercel's CDN cache only the public
  whitelist (`GET /v1/entities`) and collection blacklist (`GET /v1/collections/<did>`) for 60 s
  (stale for 10 min); the browser gets `max-age=0, must-revalidate`. Everything else is
  `private, no-store`. Cacheable requests pass no caller headers to the worker. For a short time after
  a write from this tab the client adds `_fresh=1` to skip the edge copy (`lib/yomaWorker/edgeCache.ts`,
  `client.ts`).

## Measuring bundle size

```bash
yarn build
yarn size                      # per-route first-load JS and CSS, raw / gzip / brotli
yarn size .next/sizes.json     # also writes every number as JSON
```

`scripts/bundle-sizes.js` reads `.next/build-manifest.json`. Compare two builds made with the same
env. Live, open DevTools Network on `/` with the cache disabled and read "transferred" for JS.
