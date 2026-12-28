export {
  DEFAULT_SQLITE_DB_PATH,
  DEFAULT_BUSY_TIMEOUT_MS,
  MIN_BUSY_TIMEOUT_MS,
  MAX_BUSY_TIMEOUT_MS,
  REQUIRED_NODE_VERSION_NOTE,
  SqliteUnavailableError,
  assertSqliteAvailable,
  resolveDatabasePath,
  normalizeBusyTimeoutMs,
  openDatabase,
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
