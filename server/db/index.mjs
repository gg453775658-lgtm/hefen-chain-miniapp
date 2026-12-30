export {
  DEFAULT_SQLITE_DB_PATH,
  DEFAULT_BUSY_TIMEOUT_MS,
  MIN_BUSY_TIMEOUT_MS,
  MAX_BUSY_TIMEOUT_MS,
  DEFAULT_INIT_RETRY_BASE_MS,
  DEFAULT_INIT_RETRY_MAX_DELAY_MS,
  REQUIRED_NODE_VERSION_NOTE,
  SqliteUnavailableError,
  assertSqliteAvailable,
  resolveDatabasePath,
  normalizeBusyTimeoutMs,
  sleepSync,
  isSqliteBusyError,
  retryOnSqliteBusy,
  openDatabase,
  openReadOnlyDatabase,
  closeDatabase,
  getSqliteEngineVersion,
  isRawDbInTransaction,
} from './connection.mjs';

export {
  AsyncTransactionError,
  TransactionControlError,
  TransactionExpiredError,
  TransactionRollbackError,
  stripSqlCommentsAndLiterals,
  findForbiddenTransactionControlStatement,
  assertNoManualTransactionControl,
  isThenable,
  assertSyncCallback,
  withTransaction,
  isInTransaction,
  getTransactionDepth,
} from './transaction.mjs';

export {
  DEFAULT_MIGRATIONS_DIR,
  DEFAULT_MIGRATION_LOCK_TIMEOUT_MS,
  MigrationError,
  computeMigrationChecksum,
  assertNoTransactionControlStatements,
  ensureSchemaMigrationsTable,
  loadMigrationFiles,
  listAppliedMigrations,
  runMigrations,
  getMigrationStatus,
  listDatabaseTables,
} from './migrate.mjs';

export { createStoresRepository } from './repositories/stores.mjs';
export { createOrdersRepository } from './repositories/orders.mjs';
export { createLedgerRepository } from './repositories/ledger.mjs';
export {
  DEFAULT_ORG_ID,
  DEFAULT_ORG_CODE,
  DEFAULT_ORG_NAME,
  createCatalogRepository,
} from './repositories/catalog.mjs';
export {
  createInventoryRepository,
  isReservationExpired,
  normalizeReservationExpiresAt,
} from './repositories/inventory.mjs';
export {
  mapDbDeliveryStatusToApi,
  mapApiDeliveryStatusToDb,
  mapDbPaymentStatusToApi,
  mapApiPaymentStatusToDb,
  createProcurementRepository,
} from './repositories/procurement.mjs';
export {
  DEFAULT_INITIAL_WALLET_FEN,
  createPaymentsRepository,
} from './repositories/payments.mjs';
export { createAuditRepository } from './repositories/audit.mjs';
export { createAuthRepository } from './repositories/auth.mjs';
export {
  DEFAULT_IDEMPOTENCY_TTL_MS,
  IDEMPOTENCY_BUSINESS_TYPES,
  IdempotencyConflictError,
  buildIdempotencyNamespace,
  isFinancialBusinessType,
  isFinancialScope,
  resolveBusinessTypeAndRetention,
  resolveRetentionPolicy,
  computeRequestHash,
  createIdempotencyRepository,
} from './repositories/idempotency.mjs';

export {
  exportSqliteStateProjection,
  createSqliteStoreService,
} from './store-service.mjs';
export {
  STORAGE_BACKENDS,
  STORAGE_STATE_FILENAME,
  STORAGE_STATE_SCHEMA_VERSION,
  RollbackGateError,
  StorageConfigError,
  normalizeRecoveryEpoch,
  parseRecoveryEpochSeq,
  createInitialRecoveryEpoch,
  createNextRecoveryEpoch,
  deriveStorageStatePath,
  readStorageManifest,
  writeStorageManifest,
  resolveStorageBackend,
  inspectRollbackGate,
  assertJsonRollbackAllowed,
  summarizeDomainState,
  extractDomainDetails,
  compareJsonAndSqlite,
} from './dual-read.mjs';

export {
  ANOMALY_CATEGORIES,
  computeStateSha256,
  auditJsonSourceState,
  reconcileJsonAndSqlite,
  formatReconciliationSummary,
} from './reconcile.mjs';

export {
  DEFAULT_JSON_SOURCE_PATH,
  JsonImportError,
  inspectImportTarget,
  importJsonToSqlite,
} from './import-json.mjs';

export {
  DEFAULT_SQLITE_BACKUP_DIR,
  DEFAULT_SQLITE_BACKUP_KEEP,
  DEFAULT_SQLITE_BACKUP_LOCK_TIMEOUT_MS,
  normalizeSqliteDdl,
  isSqliteInternalObject,
  extractCanonicalDatabaseSchema,
  compareCanonicalSchemas,
  extractSqliteBackupSha256,
  verifySqliteBackup,
  runSqliteBackup,
  runSqliteRestore,
} from './backup.mjs';
