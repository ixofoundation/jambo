// The @ixo/ucan functions hubCredentials needs, behind one module so `hubCredentials` can load
// them on first use (it is reachable from the app shell) while webpack still tree-shakes the rest
// of @ixo/ucan (a dynamic import of the package itself would pull in all of it).
export { createInvocation, serializeInvocation, signerFromMnemonic } from '@ixo/ucan';
