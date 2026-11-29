export {
  deleteDatabase,
  type GitDbCrossDatabaseResult,
  type GitDbLifecycleOptions,
  type GitDbLifecycleResult,
  type GitDbParticipantLifecycle,
  type GitDbParticipantOutcome,
  type GitDbParticipants,
  type GitDbParticipantTransaction,
  type GitDbParticipantTransactions,
  moveDatabase,
  transactAcross,
} from "./cross-database.js"
export { GitDb, type GitDbOpenOptions, openGitDb } from "./database.js"
export {
  defineTable,
  type GitDbColumnType,
  type GitDbTableDefinition,
  type GitDbTableIndexDefinition,
  type GitDbWhere,
} from "./schema.js"
export {
  type GitDbInsertResult,
  GitDbTable,
  type GitDbTableExecutor,
  type GitDbUpsertResult,
} from "./table.js"
