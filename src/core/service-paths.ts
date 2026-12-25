// Machine-to-machine APIs share one path so an access proxy can protect them with a single policy.
export const SERVICE_API_ROOT = "/api/services";
export const INSTANCE_LINK_V1 = SERVICE_API_ROOT + "/link/v1";
export const MEMORY_SYNC_V1 = SERVICE_API_ROOT + "/memory-sync/v1";
// V2 adds Bot / Channel scoped L1 memory items, L2 profiles, and explicit scope slot catalog/bindings.
export const MEMORY_SYNC_V2 = SERVICE_API_ROOT + "/memory-sync/v2";
export const MEMO_SYNC_V1 = SERVICE_API_ROOT + "/memo-sync/v1";
// V2 carries directory entries, selected vaults and a deletion precondition.
export const MEMO_SYNC_V2 = SERVICE_API_ROOT + "/memo-sync/v2";
