import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { type DatabaseSync } from 'node:sqlite';
import { formatUnknownError, log } from './logger';
import { memo, type MemoMapLike } from './server.caching';
import { type MemoSettled } from './server.cachingAdapter';
import { stringJoin } from './server.helpers';
import { createDbMemoStore, initMemoCacheTable, type DbMemoStoreOptions } from './db.memoStore';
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
 * Magic header every SQLite 3 database file starts with.
 */
const SQLITE_FILE_HEADER = 'SQLite format 3\0';

/**
 * Companion file suffixes SQLite creates alongside a database in WAL mode.
 */
const DB_COMPANION_SUFFIXES = ['-wal', '-shm'];

/**
 * Resolve database path, create a parent directory, and append a default filename if needed.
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
 * @param [maxPageCount] - Optional maximum allowed page count ceiling.
 * @throws Error if structural check fails or unauthorized objects are detected.
 */
const verifyDbIntegrity = (db: DatabaseSync, maxPageCount?: number): void => {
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

  if (maxPageCount !== undefined) {
    const pageCountRow = db.prepare('PRAGMA page_count;').get() as { page_count?: number } | undefined;
    const pageCount = Number(pageCountRow?.page_count) || 0;

    if (pageCount > maxPageCount) {
      throw new Error(
        `Database integrity violation: database page count (${pageCount}) exceeds maximum allowed pages (${maxPageCount})`
      );
    }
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
 * Check whether a file is an SQLite database, or an empty file SQLite is allowed to initialize.
 *
 * @note Used to avoid quarantining an arbitrary non-database file a user pointed `dbPath` at.
 *
 * @param filePath - Path to check.
 * @returns `true` for an empty file or one starting with the SQLite header.
 */
const isSqliteFile = (filePath: string): boolean => {
  const stat = statSync(filePath);

  if (!stat.isFile()) {
    return false;
  }

  if (stat.size === 0) {
    return true;
  }

  if (stat.size < SQLITE_FILE_HEADER.length) {
    return false;
  }

  const header = Buffer.alloc(SQLITE_FILE_HEADER.length);
  const fileDescriptor = openSync(filePath, 'r');

  try {
    readSync(fileDescriptor, header, 0, header.length, 0);
  } finally {
    closeSync(fileDescriptor);
  }

  return header.toString('latin1') === SQLITE_FILE_HEADER;
};

/**
 * List existing SQLite companion files (`-wal`, `-shm`) for a database path.
 *
 * @param filePath - Path to the database file.
 * @returns Companion file paths that currently exist on disk.
 */
const getDbCompanionFiles = (filePath: string): string[] =>
  DB_COMPANION_SUFFIXES.map(suffix => `${filePath}${suffix}`).filter(companionPath => existsSync(companionPath));

/**
 * Move a corrupted database file, and any existing WAL companion files, aside to preserve evidence and allow
 * clean reinitialization.
 *
 * @note Companion files are moved with the same suffix as the main file so the set can be restored together.
 *     A stale `-wal` left next to a fresh database is a SQLite recovery hazard.
 *
 * @param filePath - Path to the corrupt database file.
 * @returns Path to the renamed quarantine database file.
 */
const quarantineCorruptDb = (filePath: string): string => {
  const parentDir = dirname(filePath);
  const baseName = basename(filePath);
  const corruptPrefixes = [
    `${baseName}.corrupt.`,
    ...DB_COMPANION_SUFFIXES.map(suffix => `${baseName}${suffix}.corrupt.`)
  ];
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const quarantineSuffix = `.corrupt.${timestamp}.${process.pid}`;
  const quarantinePath = `${filePath}${quarantineSuffix}`;

  // Remove any previously quarantined snapshots so corrupt files do not accumulate on disk
  for (const entry of readdirSync(parentDir)) {
    if (corruptPrefixes.some(prefix => entry.startsWith(prefix))) {
      rmSync(join(parentDir, entry), { force: true });
    }
  }

  for (const companionPath of getDbCompanionFiles(filePath)) {
    renameSync(companionPath, `${companionPath}${quarantineSuffix}`);
  }

  renameSync(filePath, quarantinePath);
  log.warn(
    stringJoin.basic(
      `Corrupt SQLite database quarantined: ${filePath} -> ${quarantinePath}.`,
      `The cache database only stores dynamically generated, non-identifiable public documentation data and will be regenerated automatically.`,
      `You can delete the .corrupt.* files, or rename them back and restart if quarantined in error (if still corrupt, the database will be regenerated again).`
    )
  );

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
 * @param params.maxSizeBytes - Maximum allowed database size in bytes.
 * @returns Open DatabaseSync instance.
 */
const openDatabase = ({
  dbConstructor,
  resolvedPath,
  busyTimeoutMs,
  maxSizeBytes
}: { dbConstructor: typeof DatabaseSync; resolvedPath: string; busyTimeoutMs: number; maxSizeBytes: number }): DatabaseSync => {
  if (!Number.isSafeInteger(busyTimeoutMs) || busyTimeoutMs < 0) {
    throw new TypeError(`Invalid SQLite busy_timeout, expected a non-negative integer (${String(busyTimeoutMs)})`);
  }

  if (!Number.isSafeInteger(maxSizeBytes) || maxSizeBytes <= 0) {
    throw new TypeError(`Invalid SQLite maxSizeBytes, expected a positive integer (${String(maxSizeBytes)})`);
  }

  if (resolvedPath !== IN_MEMORY_DB) {
    const parentDir = dirname(resolvedPath);

    if (!existsSync(parentDir)) {
      mkdirSync(parentDir, { recursive: true });
    }
  }

  const db = new dbConstructor(resolvedPath);

  log.debug(`Opening SQLite database (${resolvedPath})`);

  try {
    const pageSizeRow = db.prepare('PRAGMA page_size;').get() as { page_size?: number } | undefined;
    const pageSize = Number(pageSizeRow?.page_size) || 4096;
    const maxPageCount = Math.max(1, Math.floor(maxSizeBytes / pageSize));

    db.exec(`
      PRAGMA busy_timeout = ${busyTimeoutMs};
      PRAGMA max_page_count = ${maxPageCount};
      PRAGMA journal_mode = WAL;
      PRAGMA journal_size_limit = 0;
      PRAGMA wal_autocheckpoint = ${Math.min(1000, maxPageCount)};
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      PRAGMA trusted_schema = OFF;
    `);
    verifyDbIntegrity(db, maxPageCount);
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
  const { isCacheDb, busyTimeoutMs, maxSizeBytes } = dbOptions;

  if (!isCacheDb) {
    throw new Error('Database is disabled, use "isCacheDb" to enable.');
  }

  const { DatabaseSync: dbConstructor } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite');
  const resolvedPath = resolveCacheDbPath(database, dbOptions);
  let db: DatabaseSync;

  const companionSnapshots = new Map<string, Buffer>();

  if (resolvedPath !== IN_MEMORY_DB) {
    for (const companionPath of getDbCompanionFiles(resolvedPath)) {
      try {
        companionSnapshots.set(companionPath, readFileSync(companionPath));
      } catch {
        // Ignore unreadable companion files
      }
    }
  }

  try {
    db = openDatabase({ dbConstructor, resolvedPath, busyTimeoutMs, maxSizeBytes });
  } catch (error) {
    const isFileTarget = resolvedPath !== IN_MEMORY_DB && existsSync(resolvedPath);

    if (!isFileTarget || !isCorruptDbError(error)) {
      throw error;
    }

    // Restore any pre-existing -wal/-shm files unlinked by SQLite during the failed open attempt
    for (const [companionPath, content] of companionSnapshots) {
      if (!existsSync(companionPath)) {
        try {
          writeFileSync(companionPath, content);
        } catch {
          // Ignore write failure on restored companion
        }
      }
    }

    // Only quarantine what is plausibly ours; never rename an arbitrary user file
    if (!isSqliteFile(resolvedPath)) {
      throw new Error(
        stringJoin.basic(
          `Cache database path is not an SQLite database (${resolvedPath}).`,
          `The file was left untouched. Update dbPath to point to a directory or valid database path and restart.`
        )
      );
    }

    log.warn(`SQLite database failed to open (${resolvedPath}): ${formatUnknownError(error)}`);
    quarantineCorruptDb(resolvedPath);
    db = openDatabase({ dbConstructor, resolvedPath, busyTimeoutMs, maxSizeBytes });
  } finally {
    companionSnapshots.clear();
  }

  const ensureDb = (): DatabaseSync => {
    if (resolvedPath !== IN_MEMORY_DB && db.isOpen && !existsSync(resolvedPath)) {
      log.warn(`SQLite database file missing on disk, recreating (${resolvedPath})`);

      // Companion files without a main file are stale; drop them so the new database does not replay them
      for (const companionPath of getDbCompanionFiles(resolvedPath)) {
        rmSync(companionPath, { force: true });
      }

      let nextDb: DatabaseSync | undefined;

      try {
        nextDb = openDatabase({ dbConstructor, resolvedPath, busyTimeoutMs, maxSizeBytes });

        db.close();
        db = nextDb;
      } catch (error) {
        if (nextDb?.isOpen) {
          try {
            nextDb.close();
          } catch {
            // Preserve original error
          }
        }

        for (const companionPath of getDbCompanionFiles(resolvedPath)) {
          rmSync(companionPath, { force: true });
        }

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
 * @note Throw on `isCacheDb` before calling `createDb.memo` (`cacheLimit: 1`, `cacheErrors: true`)
 * to avoid a disabled session caching an error and rolling out an active database connection.
 *
 * @param {DbSession} [dbOptions] - Session-specific database options.
 * @returns Shared DbInstance for the current session.
 */
const useDb = (dbOptions: DbSession = getDbOptions()): DbInstance => {
  const getActiveInstance = () => {
    // Throw before createDb.memo so a disabled call avoids caching an error.
    if (!dbOptions.isCacheDb) {
      throw new Error('Database is disabled, use "isCacheDb" to enable.');
    }

    return createDb.memo(dbOptions.dbPath, dbOptions);
  };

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
  isSqliteFile,
  quarantineCorruptDb,
  resolveCacheDbPath,
  useDb,
  verifyDbIntegrity,
  type DbInstance
};
