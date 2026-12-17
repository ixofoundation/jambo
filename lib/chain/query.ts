/**
 * Chain reads without the SDK query client.
 *
 * `createQueryClient` connects a CometBFT client (one `status` request first)
 * and brings every query module of every chain module (about 228 kB). Jambo
 * reads seven answers, so this module sends the same ABCI queries itself: one
 * `abci_query` JSON-RPC POST to the same RPC endpoint, with the request
 * encoded and the answer decoded by the SDK's own codecs. The decoded answers
 * are therefore the same objects as before (Long stays Long, Timestamps stay
 * Timestamps, bytes stay Uint8Array, absent optional fields stay undefined);
 * `golden.test.ts` checks this against fixtures written with SDK 2.4.10.
 *
 * Errors: a non-zero ABCI code throws `Query failed with (<code>): <log>`, the
 * cosmjs message, so callers that look for "(22)" or "not found" still match.
 * There are no timeouts here, as before: callers that need one wrap the call.
 *
 * `createChainQueryClient` gives the nested shape the screens already call
 * (`client.cosmos.authz.v1beta1.granteeGrants({ grantee })`), so a screen only
 * changes its import.
 */
import { fromBase64, toHex } from '@cosmjs/encoding';
import {
  QueryGranteeGrantsRequest,
  QueryGranteeGrantsResponse,
} from '@ixo/impactxclient-sdk/codegen/cosmos/authz/v1beta1/query';
import { QueryBalanceRequest, QueryBalanceResponse } from '@ixo/impactxclient-sdk/codegen/cosmos/bank/v1beta1/query';
import { BasicAllowance, PeriodicAllowance } from '@ixo/impactxclient-sdk/codegen/cosmos/feegrant/v1beta1/feegrant';
import {
  QueryAllowancesRequest,
  QueryAllowancesResponse,
} from '@ixo/impactxclient-sdk/codegen/cosmos/feegrant/v1beta1/query';
import { SimulateRequest, SimulateResponse } from '@ixo/impactxclient-sdk/codegen/cosmos/tx/v1beta1/service';
import {
  QuerySmartContractStateRequest,
  QuerySmartContractStateResponse,
} from '@ixo/impactxclient-sdk/codegen/cosmwasm/wasm/v1/query';
import {
  EvaluateClaimAuthorization,
  SubmitClaimAuthorization,
} from '@ixo/impactxclient-sdk/codegen/ixo/claims/v1beta1/authz';
import { QueryCollectionRequest, QueryCollectionResponse } from '@ixo/impactxclient-sdk/codegen/ixo/claims/v1beta1/query';
import { QueryIidDocumentRequest, QueryIidDocumentResponse } from '@ixo/impactxclient-sdk/codegen/ixo/iid/v1beta1/query';

import { CHAIN_RPC_URL } from '@constants/common';

type Codec<T> = {
  encode(message: T): { finish(): Uint8Array };
  decode(input: Uint8Array): T;
};

let nextId = 1;

/**
 * One ABCI query: `path` is `/<service>/<Method>`, e.g. `/cosmos.bank.v1beta1.Query/Balance`.
 * Same JSON-RPC request as cosmjs (`abci_query`, data in hex, `prove: false`).
 */
export async function abciQuery(rpcUrl: string, path: string, data: Uint8Array): Promise<Uint8Array> {
  const response = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method: 'abci_query', params: { path, data: toHex(data), prove: false } }),
  });
  if (!response.ok) throw new Error(`Bad status on response: ${response.status}`);
  const json = await response.json();
  if (json?.error) throw new Error(JSON.stringify(json.error));
  const answer = json?.result?.response;
  if (!answer || typeof answer !== 'object') throw new Error('Invalid abci_query response');
  if (answer.code) throw new Error(`Query failed with (${answer.code}): ${answer.log}`);
  if (!answer.height) throw new Error('No query height returned');
  return fromBase64(answer.value ?? '');
}

function query<Req, Res>(rpcUrl: string, path: string, req: Codec<Req>, res: Codec<Res>, request: Req): Promise<Res> {
  return abciQuery(rpcUrl, path, req.encode(request).finish()).then((bytes) => res.decode(bytes));
}

// ---------------------------------------------------------------- the reads, by name

export function granteeGrants(grantee: string, rpcUrl: string = CHAIN_RPC_URL) {
  return query(
    rpcUrl,
    '/cosmos.authz.v1beta1.Query/GranteeGrants',
    QueryGranteeGrantsRequest,
    QueryGranteeGrantsResponse,
    { grantee } as QueryGranteeGrantsRequest,
  );
}

export function collectionById(id: string, rpcUrl: string = CHAIN_RPC_URL) {
  return query(rpcUrl, '/ixo.claims.v1beta1.Query/Collection', QueryCollectionRequest, QueryCollectionResponse, { id });
}

export function iidDocument(id: string, rpcUrl: string = CHAIN_RPC_URL) {
  return query(rpcUrl, '/ixo.iid.v1beta1.Query/IidDocument', QueryIidDocumentRequest, QueryIidDocumentResponse, { id });
}

export function balance(address: string, denom: string, rpcUrl: string = CHAIN_RPC_URL) {
  return query(rpcUrl, '/cosmos.bank.v1beta1.Query/Balance', QueryBalanceRequest, QueryBalanceResponse, {
    address,
    denom,
  });
}

export function feeAllowances(grantee: string, rpcUrl: string = CHAIN_RPC_URL) {
  return query(
    rpcUrl,
    '/cosmos.feegrant.v1beta1.Query/Allowances',
    QueryAllowancesRequest,
    QueryAllowancesResponse,
    { grantee } as QueryAllowancesRequest,
  );
}

export function smartContractState(address: string, queryData: Uint8Array, rpcUrl: string = CHAIN_RPC_URL) {
  return query(
    rpcUrl,
    '/cosmwasm.wasm.v1.Query/SmartContractState',
    QuerySmartContractStateRequest,
    QuerySmartContractStateResponse,
    { address, queryData },
  );
}

export function simulate(txBytes: Uint8Array, rpcUrl: string = CHAIN_RPC_URL) {
  return query(rpcUrl, '/cosmos.tx.v1beta1.Service/Simulate', SimulateRequest, SimulateResponse, {
    txBytes,
  } as SimulateRequest);
}

// ---------------------------------------------------------------- Any decoding (instead of the full registry)

type AnyLike = { typeUrl: string; value: Uint8Array };

function decodeAnyWith(codecs: Record<string, Codec<any>>, any: AnyLike): any {
  const codec = codecs[any.typeUrl];
  // The cosmjs Registry's message for a type it does not know.
  if (!codec) throw new Error(`Unregistered type url: ${any.typeUrl}`);
  return codec.decode(any.value);
}

const CLAIM_AUTHORIZATIONS: Record<string, Codec<any>> = {
  '/ixo.claims.v1beta1.SubmitClaimAuthorization': SubmitClaimAuthorization,
  '/ixo.claims.v1beta1.EvaluateClaimAuthorization': EvaluateClaimAuthorization,
};

/** Exactly the allowance types the SDK registry knows (it has no AllowedMsgAllowance, so that one throws, as before). */
const FEE_ALLOWANCES: Record<string, Codec<any>> = {
  '/cosmos.feegrant.v1beta1.BasicAllowance': BasicAllowance,
  '/cosmos.feegrant.v1beta1.PeriodicAllowance': PeriodicAllowance,
};

/** `registry.decode(grant.authorization)` for the claim authorizations the screens check; other types throw as before. */
export function decodeClaimAuthorization(any: AnyLike): any {
  return decodeAnyWith(CLAIM_AUTHORIZATIONS, any);
}

/** `registry.decode(grant.allowance)` for the fee allowances Jambo reads; other types throw as before. */
export function decodeFeeAllowance(any: AnyLike): any {
  return decodeAnyWith(FEE_ALLOWANCES, any);
}

// ---------------------------------------------------------------- the old client's shape

/**
 * The part of `createQueryClient`'s client Jambo calls, with the same method
 * names, arguments and answers. Async only to keep the old call shape: there
 * is no connection to open, so it never fails itself; a down RPC fails the
 * first query instead.
 */
export async function createChainQueryClient(rpcUrl: string = CHAIN_RPC_URL) {
  return {
    cosmos: {
      authz: { v1beta1: { granteeGrants: (r: { grantee: string }) => granteeGrants(r.grantee, rpcUrl) } },
      bank: { v1beta1: { balance: (r: { address: string; denom: string }) => balance(r.address, r.denom, rpcUrl) } },
      feegrant: { v1beta1: { allowances: (r: { grantee: string }) => feeAllowances(r.grantee, rpcUrl) } },
      tx: { v1beta1: { simulate: (r: { txBytes: Uint8Array }) => simulate(r.txBytes, rpcUrl) } },
    },
    cosmwasm: {
      wasm: {
        v1: {
          smartContractState: (r: { address: string; queryData: Uint8Array }) =>
            smartContractState(r.address, r.queryData, rpcUrl),
        },
      },
    },
    ixo: {
      claims: { v1beta1: { collection: (r: { id: string }) => collectionById(r.id, rpcUrl) } },
      iid: { v1beta1: { iidDocument: (r: { id: string }) => iidDocument(r.id, rpcUrl) } },
    },
  };
}

export type ChainQueryClient = Awaited<ReturnType<typeof createChainQueryClient>>;
