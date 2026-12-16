/**
 * The two SDK constructors that open a connection to the chain, in one place,
 * so tests can stub the network edge without touching the code that builds
 * and signs bytes (see `golden.test.ts`).
 */
export { createQueryClient } from '@ixo/impactxclient-sdk/queries';
export { createSigningClient } from '@ixo/impactxclient-sdk/stargate_client/customClient';
