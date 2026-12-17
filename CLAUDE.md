# CLAUDE.md

Guidance for AI coding agents working on Jambo.

## Branches

- **`jambo-yoma-v2-dev` is the develop branch.** All work goes there first:
  branch from `origin/jambo-yoma-v2-dev` and open every pull request against
  it. That includes hotfixes.
- `jambo-yoma-v2` is the release branch. It only receives merges from
  `jambo-yoma-v2-dev`. Never open a feature pull request straight to it.
- Never commit, push, merge or deploy unless asked.

## Project docs

- `docs/project-structure.md` for the layout of the code.
- `docs/names.md` for how names, avatars and Matrix profiles are resolved.
- `docs/performance.md` before adding an import to the app shell, touching the
  Matrix fork, the chain SDK, the claim signer or the build config.
- `docs/claims.md` for claim submission, the claim signer and double-claim
  protection.

## Keep it small

- Users have cheap, older Android phones. Browser floor: Chrome 85, Safari
  14.1, Firefox 79 (Data Store: Chrome 96, Safari 15). Do not raise it.
- Never import statically into the app shell (`pages/_app.tsx` and what it
  imports): `matrix-js-sdk` or the crypto wasm (only `lib/matrix/runtime.ts`,
  via `loadMatrixRuntime()`), the `@ixo/impactxclient-sdk` package root (use
  exact modules), the signing code, the claim signer, SurveyJS, `@ixo/ucan`,
  maplibre CSS, `react-dom/server`. Full table in `docs/performance.md`.
- Golden tests (`lib/chain/golden.test.ts`, `utils/claimSigner.golden.test.ts`)
  prove byte-identical output. Never regenerate their fixtures to make a
  change pass.
- Before a pull request: `yarn test`, `yarn build` (it runs the lint that
  Vercel runs) and, for anything that adds code, `yarn size`.
