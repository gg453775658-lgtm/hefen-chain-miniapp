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
} from './connection.mjs';

export {
  AsyncTransactionError,
  withTransaction,
  isInTransaction,
  getTransactionDepth,
} from './transaction.mjs';

export {
  DEFAULT_MIGRATIONS_DIR,
  MigrationError,
  computeMigrationChecksum,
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
  IdempotencyConflictError,
  computeRequestHash,
  createIdempotencyRepository,
} from './repositories/idempotency.mjs';
