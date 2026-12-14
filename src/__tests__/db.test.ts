import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { memo } from '../server.caching';
import { memoSettledAdapter } from '../server.cachingAdapter';
import {
  createDb,
  isCorruptDbError,
  isSqliteFile,
  quarantineCorruptDb,
  resolveCacheDbPath,
  useDb,
  verifyDbIntegrity,
  type DbInstance
} from '../db';
import { DEFAULT_OPTIONS } from '../options.defaults';
import { getDbOptions } from '../options.context';

describeSkip(envNodeVersion >= 24)('createDb', () => {
  let dbInstance: DbInstance;

  beforeEach(() => {
    dbInstance = createDb(':memory:', { ...getDbOptions(), isCacheDb: true });
  });

  afterEach(() => {
    dbInstance.close();
  });

  it('should initialize an in-memory database with configured PRAGMAs', () => {
    expect(dbInstance).toBeDefined();
    expect(dbInstance.db).toBeDefined();

    const journalMode = dbInstance.db.prepare('PRAGMA journal_mode;').get() as { journal_mode: string };

    // In-memory databases report 'memory' mode for journal_mode in SQLite
    expect(journalMode.journal_mode).toBeDefined();

    const foreignKeys = dbInstance.db.prepare('PRAGMA foreign_keys;').get() as { foreign_keys: number };

    expect(foreignKeys.foreign_keys).toBe(1);

    const busyTimeout = dbInstance.db.prepare('PRAGMA busy_timeout;').get() as { timeout: number };

    expect(busyTimeout.timeout).toBe(5000);
  });

  it('should delegate memoStore creation and perform basic operations', () => {
    const store = dbInstance.memoStore<string>('test_ns');

    expect(store).toBeDefined();
    expect(store.size).toBe(0);

    store.set('key1', { status: 'fulfilled', value: 'hello' });
    expect(store.has('key1')).toBe(true);
    expect(store.get('key1')).toEqual({ status: 'fulfilled', value: 'hello' });
    expect(store.size).toBe(1);
  });

  it('should allow pruneExpired on a fresh database before any memoStore is created', () => {
    expect(dbInstance.pruneExpired()).toBe(0);
  });

  it('should prune expired entries globally and by namespace', () => {
    jest.useFakeTimers();
    const now = 500000;

    jest.setSystemTime(now);

    const storeA = dbInstance.memoStore<string>('ns_a', { expire: 5000 });
    const storeB = dbInstance.memoStore<string>('ns_b', { expire: 10000 });

    storeA.set('k_a', { status: 'fulfilled', value: 'a' });
    storeB.set('k_b', { status: 'fulfilled', value: 'b' });

    jest.setSystemTime(now + 6000);

    const changesB = dbInstance.pruneExpired('ns_b');

    expect(changesB).toBe(0);

    const changesA = dbInstance.pruneExpired('ns_a');

    expect(changesA).toBe(1);

    jest.setSystemTime(now + 12000);
    const totalChanges = dbInstance.pruneExpired();

    expect(totalChanges).toBe(1);

    jest.useRealTimers();
  });

  it('should close the underlying database connection cleanly', () => {
    dbInstance.close();

    expect(() => {
      dbInstance.db.prepare('SELECT 1;').get();
    }).toThrow();
  });

  it('should checkpoint WAL on close or manual checkpoint call', () => {
    expect(() => dbInstance.checkpoint()).not.toThrow();
  });

  it('should enforce maxSizeBytes via PRAGMA max_page_count and reject writes when full', () => {
    const cappedDb = createDb(':memory:', {
      ...getDbOptions(),
      isCacheDb: true,
      maxSizeBytes: 64 * 1024
    });
    const store = cappedDb.memoStore<string>('capped_ns');

    expect(() => {
      store.set('oversized', { status: 'fulfilled', value: 'x'.repeat(128 * 1024) });
    }).toThrow(/database or disk is full/);

    cappedDb.close();
  });
});

describe('resolveCacheDbPath', () => {
  const testDir = join(tmpdir(), `pf-mcp-db-test-${Date.now()}`);

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
  });

  it('should return :memory: unchanged', () => {
    expect(resolveCacheDbPath(':memory:')).toBe(':memory:');
    expect(resolveCacheDbPath('')).toBe(':memory:');
  });

  it('should auto-append the DB filename when path ends in a trailing slash and create directory', () => {
    const dirWithSlash = join(testDir, 'nested', '');
    const resolved = resolveCacheDbPath(`${dirWithSlash}/`);

    expect(resolved).toBe(join(testDir, 'nested', DEFAULT_OPTIONS.cacheDb.dbDefaultFilename));
    expect(existsSync(join(testDir, 'nested'))).toBe(true);
  });

  it('should auto-append the DB filename when path resolves to an existing directory', () => {
    mkdirSync(testDir, { recursive: true });
    const resolved = resolveCacheDbPath(testDir);

    expect(resolved).toBe(join(testDir, DEFAULT_OPTIONS.cacheDb.dbDefaultFilename));
  });

  it('should ensure parent directory exists when given a direct file path', () => {
    const filePath = join(testDir, 'subdir', 'custom.db');
    const resolved = resolveCacheDbPath(filePath);

    expect(resolved).toBe(filePath);
    expect(existsSync(join(testDir, 'subdir'))).toBe(true);
  });

  it('should respect custom dbDefaultFilename from options', () => {
    const customOptions = {
      ...getDbOptions(),
      dbDefaultFilename: 'custom-name.db'
    };
    const resolved = resolveCacheDbPath(`${testDir}/`, customOptions);

    expect(resolved).toBe(join(testDir, 'custom-name.db'));
  });
});

describeSkip(envNodeVersion >= 24)('verifyDbIntegrity', () => {
  it('should pass for a healthy SQLite database', () => {
    const rawDb = new DatabaseSync(':memory:');

    expect(() => verifyDbIntegrity(rawDb)).not.toThrow();
    rawDb.close();
  });

  it('should throw when unauthorized views or triggers exist', () => {
    const rawDb = new DatabaseSync(':memory:');

    rawDb.exec('CREATE TABLE test (id INT);');
    rawDb.exec('CREATE VIEW unauthorized_view AS SELECT * FROM test;');

    expect(() => verifyDbIntegrity(rawDb)).toThrow(
      /unauthorized schema objects detected: view:unauthorized_view/
    );

    rawDb.close();
  });

  it('should throw when database page_count exceeds maxPageCount', () => {
    const rawDb = new DatabaseSync(':memory:');

    rawDb.exec('CREATE TABLE test (data TEXT);');
    rawDb.prepare('INSERT INTO test (data) VALUES (?);').run('x'.repeat(16 * 1024));

    expect(() => verifyDbIntegrity(rawDb, 1)).toThrow(
      /Database integrity violation: database page count \(\d+\) exceeds maximum allowed pages \(1\)/
    );
    rawDb.close();
  });
});

describe('isCorruptDbError', () => {
  it('should return true for corruption and integrity verification errors', () => {
    expect(isCorruptDbError(new Error('file is not a database'))).toBe(true);
    expect(isCorruptDbError(new Error('database disk image is malformed'))).toBe(true);
    expect(isCorruptDbError(new Error('Database quick_check failed: corrupted page'))).toBe(true);
    expect(isCorruptDbError(new Error('Database foreign_key_check failed with 2 violation(s)'))).toBe(true);
    expect(isCorruptDbError(new Error('Database integrity violation: unauthorized schema objects detected'))).toBe(true);
    expect(isCorruptDbError(new Error('custom corruption message'), { corruptPatterns: ['custom corruption'] })).toBe(true);
  });

  it('should return false for lock contention, permission errors, and falsy values', () => {
    expect(isCorruptDbError(new Error('database is locked'))).toBe(false);
    expect(isCorruptDbError(new Error('EACCES: permission denied'))).toBe(false);
    expect(isCorruptDbError(null)).toBe(false);
    expect(isCorruptDbError(undefined)).toBe(false);
  });
});

describe('quarantineCorruptDb', () => {
  const testDir = join(tmpdir(), `pf-mcp-quarantine-test-${Date.now()}`);

  beforeEach(() => {
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
  });

  it('should rename corrupt file with timestamp suffix', () => {
    const filePath = join(testDir, 'corrupt.db');

    writeFileSync(filePath, 'NOT_A_SQLITE_DATABASE');

    const quarantinedPath = quarantineCorruptDb(filePath);

    expect(existsSync(filePath)).toBe(false);
    expect(existsSync(quarantinedPath)).toBe(true);
    expect(quarantinedPath).toMatch(new RegExp(`corrupt\\.db\\.corrupt\\.\\d{4}-\\d{2}-\\d{2}T.*\\.${process.pid}$`));
    expect(readFileSync(quarantinedPath, 'utf8')).toBe('NOT_A_SQLITE_DATABASE');
  });

  it('should move existing -wal and -shm companion files with the same quarantine suffix', () => {
    const filePath = join(testDir, 'corrupt.db');

    writeFileSync(filePath, 'NOT_A_SQLITE_DATABASE');
    writeFileSync(`${filePath}-wal`, 'WAL');
    writeFileSync(`${filePath}-shm`, 'SHM');

    const quarantinedPath = quarantineCorruptDb(filePath);
    const quarantineSuffix = quarantinedPath.slice(filePath.length);

    expect(existsSync(`${filePath}-wal`)).toBe(false);
    expect(existsSync(`${filePath}-shm`)).toBe(false);
    expect(readFileSync(`${filePath}-wal${quarantineSuffix}`, 'utf8')).toBe('WAL');
    expect(readFileSync(`${filePath}-shm${quarantineSuffix}`, 'utf8')).toBe('SHM');
  });

  it('should skip companion files that do not exist', () => {
    const filePath = join(testDir, 'corrupt.db');

    writeFileSync(filePath, 'NOT_A_SQLITE_DATABASE');
    writeFileSync(`${filePath}-wal`, 'WAL');

    const quarantinedPath = quarantineCorruptDb(filePath);
    const quarantineSuffix = quarantinedPath.slice(filePath.length);

    expect(readdirSync(testDir).sort()).toEqual([
      `corrupt.db-wal${quarantineSuffix}`,
      `corrupt.db${quarantineSuffix}`
    ]);
  });

  it('should remove older .corrupt.* snapshots for the same database so files do not accumulate', () => {
    const filePath = join(testDir, 'corrupt.db');

    writeFileSync(`${filePath}.corrupt.2026-01-01T00-00-00-000Z.111`, 'OLD_MAIN');
    writeFileSync(`${filePath}-wal.corrupt.2026-01-01T00-00-00-000Z.111`, 'OLD_WAL');
    writeFileSync(`${filePath}-shm.corrupt.2026-01-01T00-00-00-000Z.111`, 'OLD_SHM');
    writeFileSync(join(testDir, 'other.db.corrupt.2026-01-01T00-00-00-000Z.111'), 'OTHER_DB');

    writeFileSync(filePath, 'NEW_CORRUPT_DB');
    writeFileSync(`${filePath}-wal`, 'NEW_WAL');

    const quarantinedPath = quarantineCorruptDb(filePath);
    const quarantineSuffix = quarantinedPath.slice(filePath.length);

    expect(readdirSync(testDir).sort()).toEqual([
      `corrupt.db-wal${quarantineSuffix}`,
      `corrupt.db${quarantineSuffix}`,
      'other.db.corrupt.2026-01-01T00-00-00-000Z.111'
    ]);
  });
});

describe('isSqliteFile', () => {
  const testDir = join(tmpdir(), `pf-mcp-sqlite-header-test-${Date.now()}`);

  beforeEach(() => {
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
  });

  it.each([
    { description: 'empty file', content: '', expected: true },
    { description: 'SQLite header', content: 'SQLite format 3\0garbage-after-header', expected: true },
    { description: 'plain text', content: 'NOT_A_SQLITE_DATABASE', expected: false },
    { description: 'truncated header', content: 'SQLite form', expected: false },
    { description: 'wrong case header', content: 'sqlite format 3\0', expected: false }
  ])('should detect SQLite files by header, $description', ({ content, expected }) => {
    const filePath = join(testDir, 'check.db');

    writeFileSync(filePath, content, 'latin1');

    expect(isSqliteFile(filePath)).toBe(expected);
  });

  it('should return false when path is a directory', () => {
    expect(isSqliteFile(testDir)).toBe(false);
  });
});

describeSkip(envNodeVersion >= 24)('createDb file-backed persistence & self-healing', () => {
  const testDir = join(tmpdir(), `pf-mcp-filebacked-test-${Date.now()}`);

  beforeEach(() => {
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
  });

  it('should persist data across separate createDb instances pointing to same file', () => {
    const dbFile = join(testDir, 'test.db');

    const dbInstance1 = createDb(dbFile, { ...getDbOptions(), isCacheDb: true });
    const store1 = dbInstance1.memoStore<string>('persist_ns');

    store1.set('key1', { status: 'fulfilled', value: 'persisted_val' });
    dbInstance1.close();

    const dbInstance2 = createDb(dbFile, { ...getDbOptions(), isCacheDb: true });
    const store2 = dbInstance2.memoStore<string>('persist_ns');

    expect(store2.has('key1')).toBe(true);
    expect(store2.get('key1')).toEqual({ status: 'fulfilled', value: 'persisted_val' });
    dbInstance2.close();
  });

  it('should forward custom options to resolveCacheDbPath when opening a directory path', () => {
    const customOptions = {
      ...getDbOptions(),
      isCacheDb: true,
      dbDefaultFilename: 'custom-forwarded.db'
    };
    const dbInstance = createDb(`${testDir}/`, customOptions);

    expect(dbInstance.db.isOpen).toBe(true);
    expect(existsSync(join(testDir, 'custom-forwarded.db'))).toBe(true);
    dbInstance.close();
  });

  it('should refuse to quarantine a non-SQLite file and leave it and any companion files untouched', () => {
    const dbFile = join(testDir, 'corrupted.db');

    writeFileSync(dbFile, 'GARBAGE_HEADER_CORRUPTING_SQLITE_FORMAT');
    writeFileSync(`${dbFile}-wal`, 'PRE_EXISTING_WAL');
    writeFileSync(`${dbFile}-shm`, 'PRE_EXISTING_SHM');

    expect(() => createDb(dbFile, { ...getDbOptions(), isCacheDb: true })).toThrow(/not an SQLite database/);
    expect(readFileSync(dbFile, 'utf8')).toBe('GARBAGE_HEADER_CORRUPTING_SQLITE_FORMAT');
    expect(readFileSync(`${dbFile}-wal`, 'utf8')).toBe('PRE_EXISTING_WAL');
    expect(readFileSync(`${dbFile}-shm`, 'utf8')).toBe('PRE_EXISTING_SHM');
    expect(readdirSync(testDir).filter(fileName => fileName.includes('.corrupt.'))).toHaveLength(0);
  });

  it('should quarantine a corrupted SQLite file on startup and recreate fresh healthy database', () => {
    const dbFile = join(testDir, 'corrupted.db');

    writeFileSync(dbFile, Buffer.concat([Buffer.from('SQLite format 3\0', 'latin1'), Buffer.alloc(4096, 0xff)]));
    writeFileSync(`${dbFile}-wal`, 'STALE_WAL');

    const dbInstance = createDb(dbFile, { ...getDbOptions(), isCacheDb: true });

    expect(dbInstance).toBeDefined();
    expect(dbInstance.db.isOpen).toBe(true);

    const quarantineFiles = readdirSync(testDir).filter(fileName => fileName.includes('.corrupt.'));

    expect(quarantineFiles.some(fileName => fileName.startsWith('corrupted.db.corrupt.'))).toBe(true);
    expect(quarantineFiles.some(fileName => fileName.startsWith('corrupted.db-wal.corrupt.'))).toBe(true);

    // Fresh database should be functional
    const store = dbInstance.memoStore<string>('healed_ns');

    store.set('key', { status: 'fulfilled', value: 'recovered' });
    expect(store.get('key')).toEqual({ status: 'fulfilled', value: 'recovered' });

    dbInstance.close();
  });

  it('should remove orphaned companion files when recreating a database whose file went missing', () => {
    const dbFile = join(testDir, 'vanished.db');
    const dbInstance = createDb(dbFile, { ...getDbOptions(), isCacheDb: true });

    dbInstance.memoStore<string>('ns').set('k', { status: 'fulfilled', value: 'v' });

    rmSync(dbFile, { force: true });
    writeFileSync(`${dbFile}-wal`, 'ORPHAN_WAL');
    writeFileSync(`${dbFile}-shm`, 'ORPHAN_SHM');

    expect(dbInstance.db.isOpen).toBe(true);
    expect(existsSync(dbFile)).toBe(true);
    expect(readFileSync(`${dbFile}-wal`, 'utf8')).not.toBe('ORPHAN_WAL');

    dbInstance.close();
  });

  it('should rethrow transient lock error without quarantining a healthy database', () => {
    const dbFile = join(testDir, 'locked.db');
    const dbInstance1 = createDb(dbFile, { ...getDbOptions(), isCacheDb: true });

    dbInstance1.memoStore('test').set('k', { status: 'fulfilled', value: 'v' });
    dbInstance1.close();

    const spy = jest.spyOn(DatabaseSync.prototype, 'exec').mockImplementationOnce(() => {
      throw new Error('database is locked');
    });

    expect(() => createDb(dbFile, { ...getDbOptions(), isCacheDb: true })).toThrow('database is locked');
    spy.mockRestore();

    expect(existsSync(dbFile)).toBe(true);
    expect(readdirSync(testDir).filter(fileName => fileName.includes('.corrupt.'))).toHaveLength(0);

    const dbInstance2 = createDb(dbFile, { ...getDbOptions(), isCacheDb: true });

    expect(dbInstance2.memoStore('test').get('k')).toEqual({ status: 'fulfilled', value: 'v' });
    dbInstance2.close();
  });

  it('should close open db handle, quarantine database, and recover when integrity check fails', () => {
    const dbFile = join(testDir, 'schema_corrupt.db');
    const rawDb = new DatabaseSync(dbFile);

    rawDb.exec('CREATE TABLE items (id INT);');
    rawDb.exec('CREATE VIEW unauthorized_view AS SELECT * FROM items;');
    rawDb.exec('CREATE VIEW memo_cache AS SELECT * FROM items;');
    rawDb.close();

    const dbInstance = createDb(dbFile, { ...getDbOptions(), isCacheDb: true });

    expect(dbInstance).toBeDefined();
    expect(dbInstance.db.isOpen).toBe(true);

    const quarantineFiles = readdirSync(testDir).filter(fileName => fileName.includes('schema_corrupt.db.corrupt.'));

    expect(quarantineFiles).toHaveLength(1);

    dbInstance.close();
  });

  it('should recreate the database file and re-prepare statements if deleted while open', () => {
    const dbFile = join(testDir, 'nested', 'recreate.db');
    const dbInstance = createDb(dbFile, { ...getDbOptions(), isCacheDb: true });
    const store = dbInstance.memoStore<string>('live_ns');

    store.set('key1', { status: 'fulfilled', value: 'initial' });
    expect(existsSync(dbFile)).toBe(true);
    expect(store.get('key1')).toEqual({ status: 'fulfilled', value: 'initial' });

    // Delete the database file and its parent directory while the connection is active
    rmSync(join(testDir, 'nested'), { recursive: true, force: true });
    expect(existsSync(dbFile)).toBe(false);

    // Subsequent store operations should transparently recreate the directory, DB file, and statements
    expect(store.get('key1')).toBeUndefined();
    store.set('key2', { status: 'fulfilled', value: 'recreated' });
    expect(existsSync(dbFile)).toBe(true);
    expect(store.get('key2')).toEqual({ status: 'fulfilled', value: 'recreated' });
    expect(dbInstance.pruneExpired()).toBe(0);

    dbInstance.close();
  });

  it('should recover on subsequent operations if the first recreation attempt fails', () => {
    const dbFile = join(testDir, 'recreate_retry.db');
    const dbInstance = createDb(dbFile, { ...getDbOptions(), isCacheDb: true });
    const store = dbInstance.memoStore<string>('retry_ns');

    store.set('key1', { status: 'fulfilled', value: 'initial' });
    rmSync(dbFile, { force: true });

    // Simulate a transient lock failure during the first recreation attempt
    const spy = jest.spyOn(DatabaseSync.prototype, 'exec').mockImplementationOnce(() => {
      throw new Error('database is locked');
    });

    expect(() => store.get('key1')).toThrow('database is locked');
    spy.mockRestore();

    // Subsequent operation should still self-heal and recreate the DB because old handle stayed open
    expect(store.get('key1')).toBeUndefined();

    store.set('key2', { status: 'fulfilled', value: 'recovered' });
    expect(store.get('key2')).toEqual({ status: 'fulfilled', value: 'recovered' });
    dbInstance.close();

    // Verify the write persisted to disk on the newly recreated file
    const reopenedDb = createDb(dbFile, { ...getDbOptions(), isCacheDb: true });

    expect(reopenedDb.memoStore<string>('retry_ns').get('key2')).toEqual({ status: 'fulfilled', value: 'recovered' });
    reopenedDb.close();
  });

  it('should close replacement handle and remove files if closing the old handle fails during recreation', () => {
    const dbFile = join(testDir, 'recreate_close_fail.db');
    const dbInstance = createDb(dbFile, { ...getDbOptions(), isCacheDb: true });
    const originalDb = dbInstance.db;
    const closeSpy = jest.spyOn(DatabaseSync.prototype, 'close');

    rmSync(dbFile, { force: true });

    closeSpy.mockImplementationOnce(function mockClose(this: DatabaseSync) {
      if (this === originalDb) {
        throw new Error('simulated old close failure');
      }
    });

    expect(() => dbInstance.db).toThrow('simulated old close failure');
    expect(closeSpy).toHaveBeenCalledTimes(2);
    expect(existsSync(dbFile)).toBe(false);

    closeSpy.mockRestore();
    dbInstance.close();
  });

  it('should not recreate the database file on disk when checkpoint or close is called on a deleted db', () => {
    const dbFile = join(testDir, 'deleted_on_close.db');
    const dbInstance = createDb(dbFile, { ...getDbOptions(), isCacheDb: true });
    const store = dbInstance.memoStore<string>('del_ns');

    store.set('key', { status: 'fulfilled', value: 'val' });
    expect(existsSync(dbFile)).toBe(true);

    // Delete DB file while connection is active
    rmSync(dbFile, { force: true });
    expect(existsSync(dbFile)).toBe(false);

    // Calling checkpoint explicitly should not recreate the file
    dbInstance.checkpoint();
    expect(existsSync(dbFile)).toBe(false);

    // Calling close should not recreate the file
    dbInstance.close();
    expect(existsSync(dbFile)).toBe(false);
  });

  it.each([
    { description: 'numeric string', busyTimeoutMs: '5000; PRAGMA trusted_schema = ON' },
    { description: 'negative', busyTimeoutMs: -1 },
    { description: 'float', busyTimeoutMs: 1.5 },
    { description: 'NaN', busyTimeoutMs: Number.NaN }
  ])('should reject an invalid busyTimeoutMs before opening, $description', ({ busyTimeoutMs }) => {
    const dbPath = join(testDir, 'invalid-busy-timeout.db');
    const dbOptions = { ...getDbOptions(), isCacheDb: true, dbPath, busyTimeoutMs };

    expect(() => createDb(dbPath, dbOptions as any)).toThrow(/Invalid SQLite busy_timeout/);
    expect(existsSync(dbPath)).toBe(false);
  });

  it.each([
    { description: 'zero', maxSizeBytes: 0 },
    { description: 'negative', maxSizeBytes: -1024 },
    { description: 'float', maxSizeBytes: 4096.5 },
    { description: 'NaN', maxSizeBytes: Number.NaN }
  ])('should reject an invalid maxSizeBytes before opening, $description', ({ maxSizeBytes }) => {
    const dbPath = join(testDir, 'invalid-max-size.db');
    const dbOptions = { ...getDbOptions(), isCacheDb: true, dbPath, maxSizeBytes };

    expect(() => createDb(dbPath, dbOptions as any)).toThrow(/Invalid SQLite maxSizeBytes/);
    expect(existsSync(dbPath)).toBe(false);
  });

  it('should recover from a full database by evicting least-recently-accessed rows', () => {
    const cappedDb = createDb(':memory:', {
      ...getDbOptions(),
      isCacheDb: true,
      dbPath: ':memory:',
      maxSizeBytes: 64 * 1024
    });
    const store = cappedDb.memoStore<string>('capped_ns');
    const payload = 'p'.repeat(4000);

    for (let i = 0; i < 200; i += 1) {
      expect(() => store.set(`k${i}`, { status: 'fulfilled', value: payload })).not.toThrow();
    }

    expect(store.get('k199')).toEqual({ status: 'fulfilled', value: payload });
    expect(store.size).toBeGreaterThan(0);
    expect(store.size).toBeLessThan(200);

    cappedDb.close();
  });

  it('should quarantine and recreate a pre-existing database file that exceeds maxSizeBytes', () => {
    const dbFile = join(testDir, 'oversized.db');
    const largeDb = createDb(dbFile, {
      ...getDbOptions(),
      isCacheDb: true,
      dbPath: dbFile,
      maxSizeBytes: 256 * 1024
    });
    const largeStore = largeDb.memoStore<string>('oversized_ns');

    for (let i = 0; i < 40; i += 1) {
      largeStore.set(`k${i}`, { status: 'fulfilled', value: 'x'.repeat(4000) });
    }

    largeDb.close();

    const smallerDb = createDb(dbFile, {
      ...getDbOptions(),
      isCacheDb: true,
      dbPath: dbFile,
      maxSizeBytes: 64 * 1024
    });
    const maxPageCountRow = smallerDb.db.prepare('PRAGMA max_page_count;').get() as { max_page_count: number };
    const pageCountRow = smallerDb.db.prepare('PRAGMA page_count;').get() as { page_count: number };

    expect(maxPageCountRow.max_page_count).toBe(16);
    expect(pageCountRow.page_count).toBeLessThanOrEqual(16);
    expect(readdirSync(testDir).filter(fileName => fileName.startsWith('oversized.db.corrupt.'))).toHaveLength(1);

    smallerDb.close();
  });
});

describeSkip(envNodeVersion >= 24)('createDb memoSettledAdapter integration & cold hydration', () => {
  const testDir = join(tmpdir(), `pf-mcp-db-hydration-test-${Date.now()}`);
  let dbInstance: DbInstance | undefined;

  beforeEach(() => {
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    dbInstance?.close();
    dbInstance = undefined;
    rmSync(testDir, { recursive: true, force: true });
  });

  it('should persist settled entries to SQLite and hydrate on cold restart', async () => {
    jest.useFakeTimers();
    const dbFile = join(testDir, 'cache.db');

    // Session 1: Write and persist to SQLite
    dbInstance = createDb(dbFile, { ...getDbOptions(), isCacheDb: true });
    const store1 = dbInstance.memoStore<string>('fetch_urls');
    const worker1 = jest.fn(async (url: string) => `content for ${url}`);
    const memoized1 = memo(worker1, {
      cache: memoSettledAdapter<unknown, Promise<string>>(store1)
    });

    const result1 = await memoized1('https://example.com/api/v1');

    expect(result1).toBe('content for https://example.com/api/v1');
    expect(worker1).toHaveBeenCalledTimes(1);

    // Allow asynchronous storeQueue flush to SQLite
    await jest.advanceTimersByTimeAsync(0);

    // Verify SQLite row was persisted
    const row = dbInstance.db
      .prepare('SELECT value, status FROM memo_cache WHERE namespace = ?')
      .get('fetch_urls') as { value: string; status: string } | undefined;

    expect(row?.status).toBe('fulfilled');
    dbInstance.close();

    // Session 2: Cold boot restart with separate DB and memo instance
    const dbInstance2 = createDb(dbFile, { ...getDbOptions(), isCacheDb: true });
    const store2 = dbInstance2.memoStore<string>('fetch_urls');
    const worker2 = jest.fn(async (url: string) => `content for ${url}`);
    const memoized2 = memo(worker2, {
      cache: memoSettledAdapter<unknown, Promise<string>>(store2)
    });

    // Cold hit should rehydrate from SQLite without invoking worker2
    const result2 = await memoized2('https://example.com/api/v1');

    expect(result2).toBe('content for https://example.com/api/v1');
    expect(worker2).not.toHaveBeenCalled();

    dbInstance2.close();
    jest.useRealTimers();
  });

  it('should forward clear housekeeping to SQLite partition through settled adapter', async () => {
    jest.useFakeTimers();
    const mockSystemTime = 0;

    jest.setSystemTime(mockSystemTime);

    dbInstance = createDb(':memory:', { ...getDbOptions(), isCacheDb: true });
    const store = dbInstance.memoStore<string>('isolated_ns', { expire: 50 });
    const memoized = memo(async (id: string) => `data-${id}`, {
      cache: memoSettledAdapter<unknown, Promise<string>>(store)
    });

    await memoized('item1');
    await memoized('item2');
    await jest.advanceTimersByTimeAsync(0);
    expect(store.size).toBe(2);

    // Unexpired entries should be preserved on clear
    memoized.clear();
    await jest.advanceTimersByTimeAsync(0);
    expect(store.size).toBe(2);

    // Advance time past expiration (50ms), then clear should prune them
    jest.setSystemTime(mockSystemTime + 60);
    memoized.clear();
    await jest.advanceTimersByTimeAsync(0);
    expect(store.size).toBe(0);

    jest.useRealTimers();
  });
});

describeSkip(envNodeVersion >= 24)('createDb.memo', () => {
  afterEach(() => {
    createDb.memo.clear();
  });

  it('should return identical DbInstance for identical database path', () => {
    const db = createDb.memo(':memory:', { ...getDbOptions(), isCacheDb: true });
    const nextDb = createDb.memo(':memory:', { ...getDbOptions(), isCacheDb: true });

    expect(db).toBe(nextDb);
  });

  it('should evict entries from memo cache when clear() is called without forcibly closing open connections', () => {
    const db = createDb.memo(':memory:', { ...getDbOptions(), isCacheDb: true });

    expect(db.db.isOpen).toBe(true);

    createDb.memo.clear();

    // Existing consumer's instance remains open
    expect(db.db.isOpen).toBe(true);

    // Subsequent call returns a fresh instance
    const nextDb = createDb.memo(':memory:', { ...getDbOptions(), isCacheDb: true });

    expect(nextDb).not.toBe(db);

    db.close();
    nextDb.close();
  });

  it('should close evicted DbInstance via onCacheRollout when cacheLimit is exceeded', () => {
    const db = createDb.memo(':memory:', { ...getDbOptions(), isCacheDb: true });

    expect(db.db.isOpen).toBe(true);

    const nextDb = createDb.memo(':memory:', {
      ...getDbOptions(),
      isCacheDb: true,
      busyTimeoutMs: 1000
    });

    expect(nextDb).not.toBe(db);
    expect(db.db.isOpen).toBe(false);
    expect(nextDb.db.isOpen).toBe(true);

    nextDb.close();
  });
});

describeSkip(envNodeVersion >= 24)('useDb', () => {
  afterEach(() => {
    createDb.memo.clear();
  });

  it('should resolve the shared memoized DatabaseSync instance and rebind memoStore across restarts', () => {
    const dbOptions = { ...getDbOptions(), isCacheDb: true, dbPath: ':memory:' };
    const db1 = useDb(dbOptions);
    const db2 = useDb(dbOptions);
    const store = db1.memoStore<string>('restart_ns');

    expect(db1.db).toBe(db2.db);
    expect(db1.db.isOpen).toBe(true);

    store.set('k1', { status: 'fulfilled', value: 'v1' });
    expect(store.get('k1')).toEqual({ status: 'fulfilled', value: 'v1' });

    // Simulate server shutdown closing DB and clearing createDb.memo
    const firstRawDb = db1.db;

    db1.close();
    createDb.memo.clear();
    expect(firstRawDb.isOpen).toBe(false);

    // Next operation on existing store dynamically resolves a fresh DB instance
    store.set('k2', { status: 'fulfilled', value: 'v2' });
    expect(db1.db).not.toBe(firstRawDb);
    expect(db1.db.isOpen).toBe(true);
    expect(store.get('k2')).toEqual({ status: 'fulfilled', value: 'v2' });

    db1.close();
  });

  it('should reject late access on the shared instance after close without clearing createDb.memo', () => {
    const dbOptions = { ...getDbOptions(), isCacheDb: true, dbPath: ':memory:' };
    const db1 = useDb(dbOptions);
    const store = db1.memoStore<string>('late_ns');
    const firstRawDb = db1.db;

    store.set('k1', { status: 'fulfilled', value: 'v1' });
    firstRawDb.close();

    expect(() => store.set('k2', { status: 'fulfilled', value: 'v2' })).toThrow(/database is not open/);
    expect(createDb.memo(dbOptions.dbPath, dbOptions).db === undefined).toBe(false);
  });
});
