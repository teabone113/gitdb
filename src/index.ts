export { generateKey } from "./cli/keygen.js"
export { createAesGcmCipher } from "./crypto/aes-gcm.js"
export {
  GitDbRevisionCacheMissError,
  GitDbRevisionHistoryError,
  GitDbRevisionTargetError,
  GitDbRevisionWriteUnavailableError,
} from "./errors.js"
export {
  defineTable,
  GitDb,
  type GitDbColumnType,
  type GitDbInsertResult,
  type GitDbOpenOptions,
  GitDbTable,
  type GitDbTableDefinition,
  type GitDbTableIndexDefinition,
  type GitDbUpsertResult,
  type GitDbWhere,
  openGitDb,
} from "./gitdb/index.js"
export { GitHubEncryptedStore } from "./github/github-encrypted-store.js"
export { GitHubPlaintextStore } from "./github/github-plaintext-store.js"
export {
  type NativeGitFetchEvidence,
  type NativeGitFlushResult,
  type NativeGitIdentity,
  type NativeGitLocalBootstrap,
  NativeGitLocalRefConflictError,
  NativeGitLocalStateCorruptError,
  NativeGitLocalStateMissingError,
  type NativeGitLocalStateMissingReason,
  NativeGitModeConflictError,
  NativeGitPlaintextStore,
  type NativeGitPlaintextStoreConfig,
  type NativeGitPublication,
  type NativeGitPublicationFailure,
  type NativeGitPublicationMode,
  NativeGitPublicationRejectedError,
  NativeGitPublicationUncertainError,
  NativeGitRefConflictError,
  NativeGitRemoteStateInvalidError,
  NativeGitReopenRequiredError,
  type NativeGitRevisions,
  type NativeGitSyncCycleEvent,
  type NativeGitSynchronizationPolicy,
  type NativeGitSyncResult,
} from "./native-git/native-git-plaintext-store.js"
export {
  cleanNativeGitCache,
  type NativeGitCapturedAttempt,
  type NativeGitPublicationAttempt,
  type NativeGitSyncConflict,
  type NativeGitSyncError,
  NativeGitSyncState,
  NativeGitSyncStateConflictError,
  type NativeGitSyncStatus,
  type NativeGitSyncTarget,
} from "./native-git/native-git-sync-state.js"
export {
  GitDbEngine,
  type GitDbEngineOptions,
  type GitDbRefreshOptions,
  type GitDbRefreshResult,
  type GitDbRevisionMaterialization,
  type GitDbRevisionState,
  type GitDbTransaction,
  type SnapshotPolicy,
} from "./sql/engine.js"
export { LocalEncryptedStore } from "./storage/local-encrypted-store.js"
export { LocalPlaintextStore } from "./storage/local-plaintext-store.js"
export {
  asGitDbStoreV2,
  commitBatchThroughStore,
  type GitDbCheckpoint,
  type GitDbCommitBatch,
  type GitDbCommitResult,
  type GitDbCompactionInput,
  type GitDbCompactionResult,
  type GitDbLock,
  type GitDbLockInput,
  type GitDbPinnedRevision,
  type GitDbPinRevisionInput,
  type GitDbRevisionFreshness,
  type GitDbStore,
  type GitDbStoreCapabilities,
  type GitDbStoreV2,
  type ManifestCompareAndSwap,
} from "./storage/store.js"
export type {
  GitDbDurabilityMode,
  GitDbManifest,
  PersistedMutation,
  SqlResult,
  SqlRow,
} from "./types.js"
