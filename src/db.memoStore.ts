import { randomUUID } from 'node:crypto';
import {
  type DatabaseSync,
  type SQLInputValue,
  type SQLOutputValue,
  type StatementResultingChanges
} from 'node:sqlite';
import { formatUnknownError } from './logger';
import { generateHash, isPlainObject, isReferenceLike } from './server.helpers';
import { memo, type MemoMapLike } from './server.caching';
import type { MemoSettled } from './server.cachingAdapter';
import { getDbOptions } from './options.context';
import { type DbSession } from './options.defaults';

/**
 * Options for configuring a specific memo namespace storage partition.
 *
 * @property [expire] - Time-to-live in milliseconds for entries in this namespace.
 * @property [pruneIntervalMs] - Milliseconds between opportunistic background prune sweeps on set (default: 1 hour).
 */
interface DbMemoStoreOptions {
  expire?: number | undefined;
  pruneIntervalMs?: number | undefined;
}

/**
 * Internal row representation in the `memo_cache` table.
 */
interface MemoCacheRow {
  namespace: string;
  key_hash: string;
  value: string;
  status: 'fulfilled' | 'rejected';
  is_promise: number;
  created_at: number;
  expires_at: number | null;
  access_count: number;
  last_accessed_at: number;
}

/**
 * Minimal execution surface of a prepared SQLite statement.
 */
interface BoundStatement {
  all: (...params: SQLInputValue[]) => Record<string, SQLOutputValue>[];
  get: (...params: SQLInputValue[]) => Record<string, SQLOutputValue> | undefined;
  run: (...params: SQLInputValue[]) => StatementResultingChanges;
}

/**
 * Supported database input types that resolve to an active DatabaseSync instance.
 */
type ResolvableDb = DatabaseSync | { readonly db: DatabaseSync } | (() => DatabaseSync);

/**
 * Current `PRAGMA user_version` for the `memo_cache` schema.
 * Increment when changing `MEMO_CACHE_SCHEMA_SQL` or `MEMO_CACHE_COLUMNS` so existing cache tables are rebuilt.
 */
const MEMO_CACHE_SCHEMA_VERSION = 1;

/**
 * Expected column names for the `memo_cache` table in definition order.
 */
const MEMO_CACHE_COLUMNS = [
  'namespace',
  'key_hash',
  'value',
  'status',
  'is_promise',
  'created_at',
  'expires_at',
  'access_count',
  'last_accessed_at'
];

/**
 * DDL statement for creating the memo_cache table and its indexes.
 */
const MEMO_CACHE_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS memo_cache (
    namespace TEXT NOT NULL,
    key_hash TEXT NOT NULL,
    value TEXT NOT NULL,
    status TEXT NOT NULL,
    is_promise INTEGER DEFAULT 0,
    created_at INTEGER NOT NULL,
    expires_at INTEGER,
    access_count INTEGER DEFAULT 1,
    last_accessed_at INTEGER NOT NULL,
    PRIMARY KEY (namespace, key_hash)
  );
  CREATE INDEX IF NOT EXISTS idx_memo_ns ON memo_cache (namespace);
  CREATE INDEX IF NOT EXISTS idx_memo_expires ON memo_cache (expires_at);
`;

/**
 * Default interval between opportunistic write-time expiration sweeps (1 hour).
 */
const DEFAULT_PRUNE_INTERVAL_MS = 60 * 60 * 1000;

/**
 * Serialize a settled entry to JSON, converting Error instances via formatUnknownError.
 *
 * @param value - Value to serialize.
 * @returns JSON string representation.
 */
const serializeSettled = (value: unknown): string =>
  JSON.stringify(value, (_key, val) => {
    if (val instanceof Error) {
      return { $error: formatUnknownError(val) };
    }

    return val;
  });

/**
 * Deserialize a settled entry from JSON, restoring encoded Error instances.
 *
 * @param raw - JSON string to deserialize.
 * @returns Deserialized settled entry.
 */
const deserializeSettled = <V>(raw: string): MemoSettled<V> =>
  JSON.parse(raw, (_key, val) => {
    if (isPlainObject(val) && Object.keys(val).length === 1 && typeof val.$error === 'string') {
      return new Error(val.$error);
    }

    return val;
  }) as MemoSettled<V>;

/**
 * Resolve and validate the active DatabaseSync instance from a direct handle, container, or getter.
 * Stamps a unique cryptographic symbol onto each new DatabaseSync instance for deterministic hash tracking.
 *
 * @param db - DatabaseSync instance, container with a `db` getter, or resolver function.
 * @param {DbSession} dbOptions - Database options.
 * @returns Active DatabaseSync instance.
 */
const resolveDb = (db: ResolvableDb, dbOptions: DbSession = getDbOptions()): DatabaseSync => {
  const { sessionId } = dbOptions;
  let resolved: unknown = db;

  if (typeof db === 'function') {
    try {
      resolved = db();
    } catch (error) {
      throw new Error(`Failed to resolve DatabaseSync instance: ${formatUnknownError(error)}`);
    }
  } else if (isPlainObject(db) && 'db' in db) {
    resolved = db.db;
  }

  const symbols =
    isReferenceLike(resolved)
      ? Object.getOwnPropertySymbols(resolved)
      : [];

  if (!symbols.some(sym => String(sym) === 'Symbol(sqlite-type)')) {
    throw new TypeError('Invalid DatabaseSync instance');
  }

  if (!symbols.some(sym => String(sym).startsWith(`Symbol(${sessionId}:`))) {
    const instanceSymbol = Symbol(`${sessionId}:${generateHash([resolveDb, randomUUID()])}`);

    Object.defineProperty(resolved, instanceSymbol, {
      value: true,
      enumerable: false,
      configurable: false
    });
  }

  return resolved as DatabaseSync;
};

/**
 * Read the current `PRAGMA user_version` integer from a SQLite database.
 *
 * @param db - The SQLite DatabaseSync instance.
 * @returns Stored schema version (`0` on a brand-new database).
 */
const getSchemaVersion = (db: DatabaseSync): number => {
  const row = db.prepare('PRAGMA user_version;').get() as { user_version?: number } | undefined;

  return Number(row?.user_version || 0);
};

/**
 * Check whether the database has a `memo_cache` table matching the current schema version and column set.
 *
 * @note `PRAGMA table_info(memo_cache)` returns an empty list if `memo_cache` does not exist.
 *
 * @param db - The SQLite DatabaseSync instance.
 * @returns `true` if `user_version` and `memo_cache` columns match the expected schema.
 */
const hasValidMemoCacheSchema = (db: DatabaseSync): boolean => {
  if (getSchemaVersion(db) !== MEMO_CACHE_SCHEMA_VERSION) {
    return false;
  }

  const columns = db.prepare('PRAGMA table_info(memo_cache);').all() as Array<{ name: string }>;

  return (
    columns.length === MEMO_CACHE_COLUMNS.length &&
    MEMO_CACHE_COLUMNS.every((columnName, index) => columns[index]?.name === columnName)
  );
};

/**
 * Ensure the `memo_cache` table exists with the expected schema version and column layout.
 * Rebuilds the disposable cache table inside a transaction if the version or columns do not match.
 *
 * @param db - The SQLite DatabaseSync instance.
 */
const ensureMemoCacheSchema = (db: DatabaseSync): void => {
  if (hasValidMemoCacheSchema(db)) {
    return;
  }

  db.exec('BEGIN;');

  try {
    db.exec('DROP TABLE IF EXISTS memo_cache;');
    db.exec(MEMO_CACHE_SCHEMA_SQL);
    db.exec(`PRAGMA user_version = ${MEMO_CACHE_SCHEMA_VERSION};`);
    db.exec('COMMIT;');
  } catch (error) {
    try {
      db.exec('ROLLBACK;');
    } catch {
      // Preserve original error if transaction was already rolled back
    }

    throw error;
  }
};

/**
 * Initialize the memo_cache table schema within the given database instance.
 * Automatically executes a startup sweep to purge any entries that expired while the server was offline.
 *
 * @param db - The SQLite DatabaseSync instance.
 */
const initMemoCacheTable = (db: DatabaseSync): void => {
  ensureMemoCacheSchema(db);

  db.prepare(`
    DELETE FROM memo_cache
    WHERE expires_at IS NOT NULL AND expires_at <= ?;
  `).run(Date.now());
};

/**
 * Compile prepared statements for the memo_cache table on a given DatabaseSync instance.
 *
 * @param db - The SQLite DatabaseSync instance or resolvable container.
 * @returns Object containing compiled StatementSync instances.
 */
const prepareStatements = (db: ResolvableDb) => {
  const targetDb = resolveDb(db);

  ensureMemoCacheSchema(targetDb);

  return {
    stmtHas: targetDb.prepare(`
      SELECT 1 FROM memo_cache
      WHERE namespace = ? AND key_hash = ? AND (expires_at IS NULL OR expires_at > ?)
      LIMIT 1;
    `),
    stmtGet: targetDb.prepare(`
      SELECT value, expires_at FROM memo_cache
      WHERE namespace = ? AND key_hash = ? AND (expires_at IS NULL OR expires_at > ?)
      LIMIT 1;
    `),
    stmtUpdateAccess: targetDb.prepare(`
      UPDATE memo_cache
      SET access_count = access_count + 1, last_accessed_at = ?
      WHERE namespace = ? AND key_hash = ?;
    `),
    stmtSet: targetDb.prepare(`
      INSERT INTO memo_cache (
        namespace, key_hash, value, status, is_promise, created_at, expires_at, access_count, last_accessed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)
      ON CONFLICT(namespace, key_hash) DO UPDATE SET
        value = excluded.value,
        status = excluded.status,
        is_promise = excluded.is_promise,
        expires_at = excluded.expires_at,
        access_count = memo_cache.access_count + 1,
        last_accessed_at = excluded.last_accessed_at;
    `),
    stmtDelete: targetDb.prepare(`
      DELETE FROM memo_cache WHERE namespace = ? AND key_hash = ?;
    `),
    stmtClear: targetDb.prepare(`
      DELETE FROM memo_cache WHERE namespace = ?;
    `),
    stmtPruneExpiredNamespace: targetDb.prepare(`
      DELETE FROM memo_cache
      WHERE namespace = ? AND expires_at IS NOT NULL AND expires_at <= ?;
    `),
    stmtSize: targetDb.prepare(`
      SELECT COUNT(*) as count FROM memo_cache
      WHERE namespace = ? AND (expires_at IS NULL OR expires_at > ?);
    `),
    stmtKeys: targetDb.prepare(`
      SELECT key_hash FROM memo_cache
      WHERE namespace = ? AND (expires_at IS NULL OR expires_at > ?)
      ORDER BY created_at ASC;
    `),
    stmtEntries: targetDb.prepare(`
      SELECT key_hash, value FROM memo_cache
      WHERE namespace = ? AND (expires_at IS NULL OR expires_at > ?)
      ORDER BY created_at ASC;
    `)
  };
};

/**
 * Memoize statement compilation by DatabaseSync instance reference.
 *
 * @note Scoped specifically to `resolveDb`, which validates the `Symbol(sqlite-type)` brand,
 *     stamps a cryptographic instance symbol, and hashes the active `DatabaseSync` instance (`cacheLimit: 1`).
 *     **DO NOT** increase `cacheLimit` or interleave multiple concurrent `DatabaseSync` connections
 *     against this memo.
 */
prepareStatements.memo = memo(prepareStatements, {
  keyHash: ([targetDb]) => generateHash(resolveDb(targetDb))
});

/**
 * Resolve prepared statements bound to the active DatabaseSync instance.
 *
 * @param db - DatabaseSync instance, container, or getter returning the active DatabaseSync instance.
 * @returns Bound statement helpers matching the StatementSync execution surface.
 */
const getStatements = (db: ResolvableDb) => {
  const initialStatements = prepareStatements.memo(db);

  type StatementKey = keyof typeof initialStatements;

  const bindStatement = (key: StatementKey): BoundStatement => {
    const getActive = () => prepareStatements.memo(db)[key];

    return {
      all: (...params) => getActive().all(...params),
      get: (...params) => getActive().get(...params),
      run: (...params) => getActive().run(...params)
    };
  };

  return Object.fromEntries(
    (Object.keys(initialStatements) as StatementKey[]).map(key => [key, bindStatement(key)])
  ) as Record<StatementKey, BoundStatement>;
};

/**
 * Create a namespace-partitioned MemoMapLike store backed by the memo_cache table.
 *
 * @param db - DatabaseSync instance, container, or getter returning the active DatabaseSync instance.
 * @param namespace - Partition namespace identifier.
 * @param [options] - Partition options such as expire.
 * @returns MemoMapLike store compatible with memoSettledAdapter.
 */
const createDbMemoStore = <V = unknown>(
  db: ResolvableDb,
  namespace: string,
  options: DbMemoStoreOptions = {}
): MemoMapLike<unknown, MemoSettled<V>> => {
  const { expire, pruneIntervalMs = DEFAULT_PRUNE_INTERVAL_MS } = options;
  let lastPrunedAt = Date.now();
  const {
    stmtHas,
    stmtGet,
    stmtUpdateAccess,
    stmtSet,
    stmtDelete,
    stmtClear,
    stmtPruneExpiredNamespace,
    stmtSize,
    stmtKeys,
    stmtEntries
  } = getStatements(db);

  const toKeyHash = (key: unknown): string => (typeof key === 'string' ? key : generateHash(key));

  const maybePruneExpired = (now: number): void => {
    if (now - lastPrunedAt >= pruneIntervalMs) {
      lastPrunedAt = now;
      stmtPruneExpiredNamespace.run(namespace, now);
    }
  };

  return {
    has(key: unknown): boolean {
      const keyHash = toKeyHash(key);
      const row = stmtHas.get(namespace, keyHash, Date.now());

      return row !== undefined;
    },

    get(key: unknown): MemoSettled<V> | undefined {
      const now = Date.now();
      const keyHash = toKeyHash(key);
      const row = stmtGet.get(namespace, keyHash, now) as { value: string; expires_at: number | null } | undefined;

      if (!row) {
        return undefined;
      }

      stmtUpdateAccess.run(now, namespace, keyHash);

      try {
        return deserializeSettled<V>(row.value);
      } catch {
        stmtDelete.run(namespace, keyHash);

        return undefined;
      }
    },

    set(key: unknown, value: MemoSettled<V>): void {
      const now = Date.now();

      maybePruneExpired(now);
      const keyHash = toKeyHash(key);
      const expiresAt = expire ? now + expire : null;
      const status = value?.status === 'rejected' ? 'rejected' : 'fulfilled';
      const isPromise = value?.isPromise ? 1 : 0;
      const serialized = serializeSettled(value);

      stmtSet.run(namespace, keyHash, serialized, status, isPromise, now, expiresAt, now);
    },

    delete(key: unknown): boolean {
      const keyHash = toKeyHash(key);
      const result = stmtDelete.run(namespace, keyHash);

      return Number(result.changes) > 0;
    },

    /**
     * Clear cache entries.
     * By default, performs TTL garbage collection by pruning expired entries in this namespace.
     * Pass `true` to forcefully remove all entries (expired and active) in this namespace.
     *
     * @param [all=false] - Whether to remove all entries or only expired entries.
     */
    clear(all = false): void {
      if (all) {
        stmtClear.run(namespace);
      } else {
        stmtPruneExpiredNamespace.run(namespace, Date.now());
      }
    },

    get size(): number {
      const row = stmtSize.get(namespace, Date.now()) as { count: number } | undefined;

      return Number(row?.count || 0);
    },

    keys(): IterableIterator<unknown> {
      const rows = stmtKeys.all(namespace, Date.now()) as Array<{ key_hash: string }>;

      return rows.map(row => row.key_hash).values();
    },

    entries(): IterableIterator<[unknown, MemoSettled<V>]> {
      const rows = stmtEntries.all(namespace, Date.now()) as Array<{ key_hash: string; value: string }>;
      const list: Array<[unknown, MemoSettled<V>]> = [];

      for (const row of rows) {
        try {
          list.push([row.key_hash, deserializeSettled<V>(row.value)]);
        } catch {
          // Skip corrupted rows during iteration
        }
      }

      return list.values();
    }
  };
};

export {
  createDbMemoStore,
  getSchemaVersion,
  getStatements,
  initMemoCacheTable,
  MEMO_CACHE_COLUMNS,
  MEMO_CACHE_SCHEMA_SQL,
  MEMO_CACHE_SCHEMA_VERSION,
  prepareStatements,
  resolveDb,
  type DbMemoStoreOptions,
  type MemoCacheRow,
  type ResolvableDb
};
