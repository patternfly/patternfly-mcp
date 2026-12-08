import { existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { type DatabaseSync } from 'node:sqlite';
import { formatUnknownError, log } from './logger';
import { createDbMemoStore, initMemoCacheTable, type DbMemoStoreOptions } from './db.memoStore';
import { memo, type MemoMapLike } from './server.caching';
import { type MemoSettled } from './server.cachingAdapter';
import { getDbOptions } from './options.context';
import { type DbSession } from './options.defaults';

/**
 * SQLite database instance manager interface.
 */
interface DbInstance {
  readonly db: DatabaseSync;
  close(): void;
  checkpoint(): void;
  pruneExpired(namespace?: string): number;
  memoStore<V = unknown>(namespace: string, options?: DbMemoStoreOptions): MemoMapLike<unknown, MemoSettled<V>>;
}

/**
 * In-memory default db.
 */
const IN_MEMORY_DB = ':memory:';

/**
 * Default error message substrings indicating SQLite file corruption or integrity failure.
 */
const CORRUPT_DB_PATTERNS = [
  'not a database',
  'malformed',
  'disk image',
  'quick_check failed',
  'foreign_key_check failed',
  'integrity violation'
];

/**
 * Resolve database path, create a parent directory, and appending a default filename if needed.
 *
 * @param inputPath - Raw database path or {@link IN_MEMORY_DB}.
 * @param {DbSession} [dbOptions] - Session-specific database options.
 * @returns Resolved filesystem path or {@link IN_MEMORY_DB}.
 */
const resolveCacheDbPath = (inputPath: string = IN_MEMORY_DB, dbOptions: DbSession = getDbOptions()): string => {
  const { dbDefaultFilename } = dbOptions;

  if (!inputPath || inputPath === IN_MEMORY_DB) {
    return IN_MEMORY_DB;
  }

  let resolvedPath = resolve(inputPath);
  const isDirectoryTarget = inputPath.endsWith('/') || inputPath.endsWith('\\');

  if (isDirectoryTarget || (existsSync(resolvedPath) && statSync(resolvedPath).isDirectory())) {
    resolvedPath = join(resolvedPath, dbDefaultFilename);
  }

  const parentDir = dirname(resolvedPath);

  if (!existsSync(parentDir)) {
    mkdirSync(parentDir, { recursive: true });
  }

  return resolvedPath;
};

/**
 * Verify SQLite database integrity, foreign keys, and absence of injected triggers or views.
 *
 * @param db - The SQLite DatabaseSync instance to verify.
 * @throws Error if structural check fails or unauthorized objects are detected.
 */
const verifyDbIntegrity = (db: DatabaseSync): void => {
  const quickCheck = db.prepare('PRAGMA quick_check;').get() as { quick_check?: string } | undefined;

  if (quickCheck?.quick_check !== 'ok') {
    throw new Error(`Database quick_check failed: ${quickCheck?.quick_check || 'unknown error'}`);
  }

  const fkErrors = db.prepare('PRAGMA foreign_key_check;').all();

  if (fkErrors.length > 0) {
    throw new Error(`Database foreign_key_check failed with ${fkErrors.length} violation(s)`);
  }

  const injectedObjects = db
    .prepare("SELECT type, name FROM sqlite_schema WHERE type IN ('trigger', 'view');")
    .all() as Array<{ type: string; name: string }>;

  if (injectedObjects.length > 0) {
    const names = injectedObjects.map(item => `${item.type}:${item.name}`).join(', ');

    throw new Error(`Database integrity violation: unauthorized schema objects detected: ${names}`);
  }
};

/**
 * Check if an error indicates database corruption or an integrity failure.
 *
 * @param error - Error to check.
 * @param [options] - Options.
 * @param [options.corruptPatterns] - List of case-insensitive corruption indicator substrings.
 * @returns `true` if the error matches a corruption or integrity failure indicator.
 */
const isCorruptDbError = (
  error: unknown,
  { corruptPatterns = CORRUPT_DB_PATTERNS }: { corruptPatterns?: string[] } = {}
): boolean => {
  if (!error) {
    return false;
  }

  const message = formatUnknownError(error, { sanitize: false }).toLowerCase();

  return corruptPatterns.some(pattern => message.includes(pattern.toLowerCase()));
};

/**
 * Move corrupted database file aside to preserve evidence and allow clean reinitialization.
 *
 * @param filePath - Path to the corrupt database file.
 * @returns Path to the renamed quarantine file.
 */
const quarantineCorruptDb = (filePath: string): string => {
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const quarantinePath = `${filePath}.corrupt.${timestamp}`;

  renameSync(filePath, quarantinePath);
  log.warn(`Corrupt SQLite database quarantined: ${filePath} -> ${quarantinePath}`);

  return quarantinePath;
};

/**
 * Open and configure a DatabaseSync instance with standard PRAGMAs.
 *
 * @note This function is purposefully designed to not be exported.
 *
 * @param params - Parameters for opening the database.
 * @param params.dbConstructor - DatabaseSync constructor.
 * @param params.resolvedPath - Filesystem path or {@link IN_MEMORY_DB}.
 * @param params.busyTimeoutMs - Milliseconds to wait before throwing SQLITE_BUSY.
 * @returns Open DatabaseSync instance.
 */
const openDatabase = ({
  dbConstructor,
  resolvedPath,
  busyTimeoutMs
}: { dbConstructor: typeof DatabaseSync; resolvedPath: string, busyTimeoutMs: number }): DatabaseSync => {
  if (resolvedPath !== IN_MEMORY_DB) {
    const parentDir = dirname(resolvedPath);

    if (!existsSync(parentDir)) {
      mkdirSync(parentDir, { recursive: true });
    }
  }

  const db = new dbConstructor(resolvedPath);

  log.debug(`Opening SQLite database (${resolvedPath})`);

  try {
    db.exec(`
      PRAGMA busy_timeout = ${busyTimeoutMs};
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      PRAGMA trusted_schema = OFF;
    `);
    verifyDbIntegrity(db);
    initMemoCacheTable(db);
  } catch (error) {
    if (db.isOpen) {
      db.close();
    }

    throw error;
  }

  return db;
};

/**
 * Create and configure an SQLite database instance.
 *
 * @note Once Node.js 22 support is dropped we can move the `node:sqlite`
 * import to the top of the file and remove `process.getBuiltinModule`.
 *
 * @param database - File path or {@link IN_MEMORY_DB}.
 * @param {DbSession} [dbOptions] - Session-specific database options.
 * @returns Configured DbInstance.
 */
const createDb = (database: string = IN_MEMORY_DB, dbOptions: DbSession = getDbOptions()): DbInstance => {
  const { DatabaseSync: dbConstructor } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite');
  const { busyTimeoutMs } = dbOptions;
  const resolvedPath = resolveCacheDbPath(database, dbOptions);
  let db: DatabaseSync;

  try {
    db = openDatabase({ dbConstructor, resolvedPath, busyTimeoutMs });
  } catch (error) {
    if (resolvedPath !== IN_MEMORY_DB && existsSync(resolvedPath) && isCorruptDbError(error)) {
      quarantineCorruptDb(resolvedPath);
      db = openDatabase({ dbConstructor, resolvedPath, busyTimeoutMs });
    } else {
      throw error;
    }
  }

  const ensureDb = (): DatabaseSync => {
    if (resolvedPath !== IN_MEMORY_DB && db.isOpen && !existsSync(resolvedPath)) {
      log.warn(`SQLite database file missing on disk, recreating (${resolvedPath})`);

      try {
        const nextDb = openDatabase({ dbConstructor, resolvedPath, busyTimeoutMs });

        db.close();
        db = nextDb;
      } catch (error) {
        rmSync(resolvedPath, { force: true });
        throw error;
      }
    }

    return db;
  };

  const checkpoint = (): void => {
    if (db.isOpen && (resolvedPath === IN_MEMORY_DB || existsSync(resolvedPath))) {
      try {
        db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      } catch {
        // Ignore checkpoint errors during shutdown
      }
    }
  };

  const pruneExpired = (targetNamespace?: string): number => {
    const activeDb = ensureDb();
    const now = Date.now();

    if (targetNamespace) {
      const result = activeDb.prepare(`
        DELETE FROM memo_cache WHERE namespace = ? AND expires_at IS NOT NULL AND expires_at <= ?;
      `).run(targetNamespace, now);

      return Number(result.changes);
    }
    const result = activeDb.prepare('DELETE FROM memo_cache WHERE expires_at IS NOT NULL AND expires_at <= ?;').run(now);

    return Number(result.changes);
  };

  return {
    get db() {
      return ensureDb();
    },
    checkpoint,
    pruneExpired,
    close(): void {
      if (db.isOpen) {
        checkpoint();
        db.close();
      }
    },
    memoStore<V = unknown>(namespace: string, storeOptions?: DbMemoStoreOptions): MemoMapLike<unknown, MemoSettled<V>> {
      return createDbMemoStore<V>(ensureDb, namespace, storeOptions);
    }
  };
};

/**
 * Memoized instance of createDb.
 *   - Returns the identical database connection handle for matching paths and sessions
 *   - Closes and checkpoints the database when the "database memo" rolls out, not the cached entries themselves
 *   - Limited to a single active database connection instance
 */
createDb.memo = memo(
  (database: string = IN_MEMORY_DB, dbOptions: DbSession = getDbOptions()) => createDb(database, dbOptions),
  {
    cacheLimit: 1,
    onCacheRollout: ({ removed }) => {
      const results = removed.values();

      for (const result of results) {
        try {
          result.close();
        } catch (error) {
          // Avoid engaging the contextual log channel on rollout.
          console.error(`Error stopping database: ${error}`);
        }
      }
    }
  }
);

/**
 * Retrieve the active session's shared database instance.
 *
 * @param {DbSession} [dbOptions] - Session-specific database options.
 * @returns Shared DbInstance for the current session.
 */
const useDb = (dbOptions: DbSession = getDbOptions()): DbInstance => {
  const getActiveInstance = () => createDb.memo(dbOptions.dbPath, dbOptions);

  return {
    get db() {
      return getActiveInstance().db;
    },
    checkpoint: () => getActiveInstance().checkpoint(),
    pruneExpired: (namespace?: string) => getActiveInstance().pruneExpired(namespace),
    close: () => getActiveInstance().close(),
    memoStore: <V = unknown>(namespace: string, storeOptions?: DbMemoStoreOptions) =>
      createDbMemoStore<V>(() => getActiveInstance().db, namespace, storeOptions)
  };
};

export {
  CORRUPT_DB_PATTERNS,
  IN_MEMORY_DB,
  createDb,
  isCorruptDbError,
  quarantineCorruptDb,
  resolveCacheDbPath,
  useDb,
  verifyDbIntegrity,
  type DbInstance
};
