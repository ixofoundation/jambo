/**
 * Types for the exact-module imports of @ixo/impactxclient-sdk 3.x
 * (`@ixo/impactxclient-sdk/codegen/…`, `/queries`, `/utils/…`).
 *
 * Webpack and Vite resolve them through the package's `exports` map
 * (`./*` → `module/*.js`). TypeScript 4.7 with `moduleResolution: "node"`
 * does not read `exports`, so each subpath is mapped here to the package's
 * declaration file (`types/*.d.ts`). Add a line when a new subpath is imported.
 */
declare module '@ixo/impactxclient-sdk/queries' {
  export * from '@ixo/impactxclient-sdk/types/queries';
}
declare module '@ixo/impactxclient-sdk/stargate_client/customClient' {
  export * from '@ixo/impactxclient-sdk/types/stargate_client/customClient';
}
declare module '@ixo/impactxclient-sdk/stargate_client/customRegistries' {
  export * from '@ixo/impactxclient-sdk/types/stargate_client/customRegistries';
}
declare module '@ixo/impactxclient-sdk/stargate_client/storeTypes' {
  export * from '@ixo/impactxclient-sdk/types/stargate_client/storeTypes';
}
declare module '@ixo/impactxclient-sdk/messages/iid' {
  export * from '@ixo/impactxclient-sdk/types/messages/iid';
}
declare module '@ixo/impactxclient-sdk/utils/did' {
  export * from '@ixo/impactxclient-sdk/types/utils/did';
}
declare module '@ixo/impactxclient-sdk/utils/fromMm' {
  export * from '@ixo/impactxclient-sdk/types/utils/fromMm';
}
declare module '@ixo/impactxclient-sdk/utils/proto' {
  export * from '@ixo/impactxclient-sdk/types/utils/proto';
}
declare module '@ixo/impactxclient-sdk/codegen/cosmos/authz/v1beta1/tx' {
  export * from '@ixo/impactxclient-sdk/types/codegen/cosmos/authz/v1beta1/tx';
}
declare module '@ixo/impactxclient-sdk/codegen/cosmos/base/v1beta1/coin' {
  export * from '@ixo/impactxclient-sdk/types/codegen/cosmos/base/v1beta1/coin';
}
declare module '@ixo/impactxclient-sdk/codegen/cosmos/tx/v1beta1/tx' {
  export * from '@ixo/impactxclient-sdk/types/codegen/cosmos/tx/v1beta1/tx';
}
declare module '@ixo/impactxclient-sdk/codegen/ibc/applications/transfer/v1/tx' {
  export * from '@ixo/impactxclient-sdk/types/codegen/ibc/applications/transfer/v1/tx';
}
declare module '@ixo/impactxclient-sdk/codegen/ixo/claims/v1beta1/tx' {
  export * from '@ixo/impactxclient-sdk/types/codegen/ixo/claims/v1beta1/tx';
}
declare module '@ixo/impactxclient-sdk/codegen/ixo/iid/v1beta1/tx' {
  export * from '@ixo/impactxclient-sdk/types/codegen/ixo/iid/v1beta1/tx';
}
declare module '@ixo/impactxclient-sdk/codegen/ixo/iid/v1beta1/types' {
  export * from '@ixo/impactxclient-sdk/types/codegen/ixo/iid/v1beta1/types';
}
declare module '@ixo/impactxclient-sdk/codegen/ixo/smartaccount/v1beta1/tx' {
  export * from '@ixo/impactxclient-sdk/types/codegen/ixo/smartaccount/v1beta1/tx';
}
declare module '@ixo/impactxclient-sdk/codegen/ixo/token/v1beta1/tx' {
  export * from '@ixo/impactxclient-sdk/types/codegen/ixo/token/v1beta1/tx';
}
declare module '@ixo/impactxclient-sdk/codegen/cosmos/authz/v1beta1/query' {
  export * from '@ixo/impactxclient-sdk/types/codegen/cosmos/authz/v1beta1/query';
}
declare module '@ixo/impactxclient-sdk/codegen/cosmos/authz/v1beta1/query.rpc.Query' {
  export * from '@ixo/impactxclient-sdk/types/codegen/cosmos/authz/v1beta1/query.rpc.Query';
}
declare module '@ixo/impactxclient-sdk/codegen/cosmos/bank/v1beta1/query' {
  export * from '@ixo/impactxclient-sdk/types/codegen/cosmos/bank/v1beta1/query';
}
declare module '@ixo/impactxclient-sdk/codegen/cosmos/bank/v1beta1/query.rpc.Query' {
  export * from '@ixo/impactxclient-sdk/types/codegen/cosmos/bank/v1beta1/query.rpc.Query';
}
declare module '@ixo/impactxclient-sdk/codegen/cosmos/feegrant/v1beta1/feegrant' {
  export * from '@ixo/impactxclient-sdk/types/codegen/cosmos/feegrant/v1beta1/feegrant';
}
declare module '@ixo/impactxclient-sdk/codegen/cosmos/feegrant/v1beta1/query' {
  export * from '@ixo/impactxclient-sdk/types/codegen/cosmos/feegrant/v1beta1/query';
}
declare module '@ixo/impactxclient-sdk/codegen/cosmos/feegrant/v1beta1/query.rpc.Query' {
  export * from '@ixo/impactxclient-sdk/types/codegen/cosmos/feegrant/v1beta1/query.rpc.Query';
}
declare module '@ixo/impactxclient-sdk/codegen/cosmos/tx/v1beta1/service' {
  export * from '@ixo/impactxclient-sdk/types/codegen/cosmos/tx/v1beta1/service';
}
declare module '@ixo/impactxclient-sdk/codegen/cosmos/tx/v1beta1/service.rpc.Service' {
  export * from '@ixo/impactxclient-sdk/types/codegen/cosmos/tx/v1beta1/service.rpc.Service';
}
declare module '@ixo/impactxclient-sdk/codegen/cosmwasm/wasm/v1/query' {
  export * from '@ixo/impactxclient-sdk/types/codegen/cosmwasm/wasm/v1/query';
}
declare module '@ixo/impactxclient-sdk/codegen/cosmwasm/wasm/v1/query.rpc.Query' {
  export * from '@ixo/impactxclient-sdk/types/codegen/cosmwasm/wasm/v1/query.rpc.Query';
}
declare module '@ixo/impactxclient-sdk/codegen/ixo/claims/v1beta1/authz' {
  export * from '@ixo/impactxclient-sdk/types/codegen/ixo/claims/v1beta1/authz';
}
declare module '@ixo/impactxclient-sdk/codegen/ixo/claims/v1beta1/query' {
  export * from '@ixo/impactxclient-sdk/types/codegen/ixo/claims/v1beta1/query';
}
declare module '@ixo/impactxclient-sdk/codegen/ixo/claims/v1beta1/query.rpc.Query' {
  export * from '@ixo/impactxclient-sdk/types/codegen/ixo/claims/v1beta1/query.rpc.Query';
}
declare module '@ixo/impactxclient-sdk/codegen/ixo/iid/v1beta1/query' {
  export * from '@ixo/impactxclient-sdk/types/codegen/ixo/iid/v1beta1/query';
}
declare module '@ixo/impactxclient-sdk/codegen/ixo/iid/v1beta1/query.rpc.Query' {
  export * from '@ixo/impactxclient-sdk/types/codegen/ixo/iid/v1beta1/query.rpc.Query';
}
declare module '@ixo/impactxclient-sdk/codegen/cosmos/auth/v1beta1/auth' {
  export * from '@ixo/impactxclient-sdk/types/codegen/cosmos/auth/v1beta1/auth';
}
declare module '@ixo/impactxclient-sdk/codegen/cosmos/auth/v1beta1/query' {
  export * from '@ixo/impactxclient-sdk/types/codegen/cosmos/auth/v1beta1/query';
}
