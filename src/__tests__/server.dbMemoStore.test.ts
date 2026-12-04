import { DatabaseSync } from 'node:sqlite';
import { generateHash } from '../server.helpers';
import {
  createDbMemoStore,
  getStatements,
  initMemoCacheTable,
  prepareStatements,
  resolveDb
} from '../server.dbMemoStore';
import type { MemoSettled } from '../server.cachingAdapter';

describeSkip(envNodeVersion >= 24)('initMemoCacheTable', () => {
  it('should idempotently create the memo_cache table and indices', () => {
    const rawDb = new DatabaseSync(':memory:');

    initMemoCacheTable(rawDb);
    initMemoCacheTable(rawDb);

    const tableInfo = rawDb
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='memo_cache'")
      .get() as { name: string } | undefined;

    expect(tableInfo?.name).toBe('memo_cache');
    rawDb.close();
  });

  it('should purge entries that expired while the server was offline on initialization', () => {
    const rawDb = new DatabaseSync(':memory:');

    initMemoCacheTable(rawDb);

    // Manually insert an expired row simulating a previous session
    rawDb.prepare(`
      INSERT INTO memo_cache (namespace, key_hash, value, status, created_at, expires_at, last_accessed_at)
      VALUES ('ns_offline', 'k_old', '{"status":"fulfilled","value":"stale"}', 'fulfilled', 1000, 2000, 1000)
    `).run();

    initMemoCacheTable(rawDb);

    const row = rawDb.prepare('SELECT 1 FROM memo_cache WHERE namespace = ? AND key_hash = ?').get('ns_offline', 'k_old');

    expect(row).toBeUndefined();
    rawDb.close();
  });
});

describeSkip(envNodeVersion >= 24)('resolveDb', () => {
  it('should stamp a cryptographic symbol and produce a stable unique hash per DatabaseSync instance', () => {
    const db1 = new DatabaseSync(':memory:');
    const db2 = new DatabaseSync(':memory:');

    const resolved1First = resolveDb(db1);
    const resolved1Second = resolveDb(() => db1);
    const resolved1Container = resolveDb({ db: db1 });
    const resolved2 = resolveDb(db2);

    expect(resolved1First).toBe(db1);
    expect(resolved1Second).toBe(db1);
    expect(resolved1Container).toBe(db1);
    expect(Object.getOwnPropertySymbols(db1)).toHaveLength(2);
    expect(generateHash(resolved1First)).toBe(generateHash(resolved1Second));
    expect(generateHash(resolved1First)).not.toBe(generateHash(resolved2));

    db1.close();
    db2.close();
  });

  it('should throw when a resolver function throws or returns an invalid instance', () => {
    expect(() =>
      resolveDb(() => {
        throw new Error('disk failure');
      })).toThrow('Failed to resolve DatabaseSync instance: Error: disk failure');

    expect(() => resolveDb({} as unknown as DatabaseSync)).toThrow('Invalid DatabaseSync instance');
  });
});

describeSkip(envNodeVersion >= 24)('prepareStatements & getStatements', () => {
  afterEach(() => {
    prepareStatements.memo.clear();
  });

  it('should memoize compiled statements for the same DatabaseSync reference', () => {
    const db = new DatabaseSync(':memory:');
    const first = prepareStatements.memo(db);
    const second = prepareStatements.memo(db);

    expect(first).toBe(second);
    db.close();
  });

  it('should re-prepare statements when a db getter returns a new DatabaseSync instance', () => {
    let activeDb = new DatabaseSync(':memory:');
    const store = createDbMemoStore<string>(() => activeDb, 'dynamic_ns');

    store.set('k1', { status: 'fulfilled', value: 'v1' });
    expect(store.get('k1')).toEqual({ status: 'fulfilled', value: 'v1' });

    // Simulate database recreation by swapping the underlying DatabaseSync instance
    activeDb.close();
    activeDb = new DatabaseSync(':memory:');

    expect(store.get('k1')).toBeUndefined();
    store.set('k2', { status: 'fulfilled', value: 'v2' });
    expect(store.get('k2')).toEqual({ status: 'fulfilled', value: 'v2' });

    activeDb.close();
  });

  it('should evict previous statements when a new DatabaseSync instance is passed', () => {
    const db1 = new DatabaseSync(':memory:');
    const db2 = new DatabaseSync(':memory:');

    const statements1 = prepareStatements.memo(db1);

    expect(prepareStatements.memo(db1)).toBe(statements1);

    const statements2 = prepareStatements.memo(db2);

    expect(statements1).not.toBe(statements2);
    expect(prepareStatements.memo(db2)).toBe(statements2);

    db1.close();
    db2.close();
  });

  it('should expose bound all, get, and run helpers via getStatements', () => {
    const db = new DatabaseSync(':memory:');
    const statements = getStatements(db);

    expect(typeof statements.stmtGet.get).toBe('function');
    expect(typeof statements.stmtSet.run).toBe('function');
    expect(typeof statements.stmtKeys.all).toBe('function');

    statements.stmtSet.run('ns', 'hash1', '{"status":"fulfilled","value":"ok"}', 'fulfilled', 0, 1000, null, 1000);
    expect(statements.stmtHas.get('ns', 'hash1', 1000)).toBeDefined();

    db.close();
  });
});

describeSkip(envNodeVersion >= 24)('createDbMemoStore', () => {
  let db: DatabaseSync;

  beforeEach(() => {
    db = new DatabaseSync(':memory:');
  });

  afterEach(() => {
    db.close();
    prepareStatements.memo.clear();
  });

  it('should set, has, and get entries within a namespace', () => {
    const store = createDbMemoStore<string>(db, 'ns_test');
    const entry: MemoSettled<string> = { status: 'fulfilled', value: 'hello' };

    expect(store.has('key1')).toBe(false);
    expect(store.get('key1')).toBeUndefined();

    store.set('key1', entry);

    expect(store.has('key1')).toBe(true);
    expect(store.get('key1')).toEqual(entry);
    expect(store.size).toBe(1);
  });

  it('should update existing entries and track access count', () => {
    const store = createDbMemoStore<number>(db, 'ns_test');

    store.set('count', { status: 'fulfilled', value: 1 });

    const firstGet = store.get('count');

    expect(firstGet).toEqual({ status: 'fulfilled', value: 1 });

    store.set('count', { status: 'fulfilled', value: 2 });
    const secondGet = store.get('count');

    expect(secondGet).toEqual({ status: 'fulfilled', value: 2 });

    const row = db
      .prepare('SELECT access_count FROM memo_cache WHERE namespace = ? AND key_hash = ?')
      .get('ns_test', 'count') as { access_count: number };

    expect(row.access_count).toBeGreaterThanOrEqual(2);
  });

  it('should delete entries and return boolean status', () => {
    const store = createDbMemoStore<string>(db, 'ns_test');

    store.set('key1', { status: 'fulfilled', value: 'val1' });

    expect(store.has('key1')).toBe(true);
    const deleted = store.delete?.('key1');

    expect(deleted).toBe(true);
    expect(store.has('key1')).toBe(false);
    expect(store.get('key1')).toBeUndefined();
    expect(store.size).toBe(0);
  });

  it('should hash object keys deterministically', () => {
    const store = createDbMemoStore<string>(db, 'ns_test');
    const keyA = { url: 'https://example.com', method: 'GET' };
    const keyB = { method: 'GET', url: 'https://example.com' };

    store.set(keyA, { status: 'fulfilled', value: 'cached' });

    expect(store.has(keyB)).toBe(true);
    expect(store.get(keyB)).toEqual({ status: 'fulfilled', value: 'cached' });
  });

  it('should isolate keys between namespaces and preserve other namespaces on clear', () => {
    const storeA = createDbMemoStore<string>(db, 'ns_a');
    const storeB = createDbMemoStore<string>(db, 'ns_b');

    storeA.set('shared_key', { status: 'fulfilled', value: 'val_a' });
    storeB.set('shared_key', { status: 'fulfilled', value: 'val_b' });

    expect(storeA.get('shared_key')).toEqual({ status: 'fulfilled', value: 'val_a' });
    expect(storeB.get('shared_key')).toEqual({ status: 'fulfilled', value: 'val_b' });
    expect(storeA.size).toBe(1);
    expect(storeB.size).toBe(1);

    (storeA.clear as (all?: boolean) => void)?.(true);

    expect(storeA.has('shared_key')).toBe(false);
    expect(storeA.get('shared_key')).toBeUndefined();
    expect(storeA.size).toBe(0);

    expect(storeB.has('shared_key')).toBe(true);
    expect(storeB.get('shared_key')).toEqual({ status: 'fulfilled', value: 'val_b' });
    expect(storeB.size).toBe(1);
  });

  it('should expire entries when expire time has elapsed', () => {
    jest.useFakeTimers();
    const now = 100000;

    jest.setSystemTime(now);

    const store = createDbMemoStore<string>(db, 'ns_expire', { expire: 5000 });

    store.set('temp', { status: 'fulfilled', value: 'expires_soon' });

    expect(store.has('temp')).toBe(true);
    expect(store.get('temp')).toEqual({ status: 'fulfilled', value: 'expires_soon' });
    expect(store.size).toBe(1);

    jest.setSystemTime(now + 5001);

    expect(store.has('temp')).toBe(false);
    expect(store.get('temp')).toBeUndefined();
    expect(store.size).toBe(0);

    jest.useRealTimers();
  });

  it('should interpret clear() as TTL garbage collection of expired entries while preserving active ones', () => {
    jest.useFakeTimers();
    const now = 200000;

    jest.setSystemTime(now);

    const store = createDbMemoStore<string>(db, 'ns_gc', { expire: 5000 });

    store.set('expired_key', { status: 'fulfilled', value: 'old_value' });

    jest.setSystemTime(now + 6000);
    store.set('fresh_key', { status: 'fulfilled', value: 'fresh_value' });

    // Default clear() performs TTL garbage collection
    store.clear?.();

    // Fresh key must still be present and valid
    expect(store.has('fresh_key')).toBe(true);
    expect(store.get('fresh_key')).toEqual({ status: 'fulfilled', value: 'fresh_value' });

    // Expired row has been physically deleted from the table
    const expiredRow = db.prepare('SELECT 1 FROM memo_cache WHERE namespace = ? AND key_hash = ?').get('ns_gc', 'expired_key');

    expect(expiredRow).toBeUndefined();

    jest.useRealTimers();
  });

  it('should perform opportunistic TTL pruning on set when prune interval has elapsed', () => {
    jest.useFakeTimers();
    const now = 300000;

    jest.setSystemTime(now);

    const store = createDbMemoStore<string>(db, 'ns_opp_gc', { expire: 5000, pruneIntervalMs: 10000 });

    store.set('first_key', { status: 'fulfilled', value: 'v1' });

    // Advance time past expiration AND prune interval
    jest.setSystemTime(now + 12000);
    store.set('second_key', { status: 'fulfilled', value: 'v2' });

    const staleRow = db.prepare('SELECT 1 FROM memo_cache WHERE namespace = ? AND key_hash = ?').get('ns_opp_gc', 'first_key');

    expect(staleRow).toBeUndefined();

    jest.useRealTimers();
  });

  it('should iterate over keys and entries filtering expired items', () => {
    const store = createDbMemoStore<string>(db, 'ns_iter');

    store.set('k1', { status: 'fulfilled', value: 'v1' });
    store.set('k2', { status: 'fulfilled', value: 'v2' });

    const keys = Array.from(store.keys?.() ?? []);

    expect(keys).toEqual(['k1', 'k2']);

    const entries = Array.from(store.entries?.() ?? []);

    expect(entries).toEqual([
      ['k1', { status: 'fulfilled', value: 'v1' }],
      ['k2', { status: 'fulfilled', value: 'v2' }]
    ]);
  });

  it('should persist rejected error envelopes', () => {
    const store = createDbMemoStore<never>(db, 'ns_err');
    const errorEntry: MemoSettled<never> = {
      status: 'rejected',
      reason: new Error('Network timeout'),
      isPromise: true
    };

    store.set('failed_call', errorEntry);

    const retrieved = store.get('failed_call') as MemoSettled<never> | undefined;

    expect(retrieved).toEqual(expect.objectContaining({
      status: 'rejected',
      isPromise: true
    }));
    expect(retrieved?.status === 'rejected' && retrieved.reason).toBeInstanceOf(Error);
    expect(String(retrieved?.status === 'rejected' && retrieved.reason)).toContain('Network timeout');
  });

  it('should preserve fulfilled objects that contain a $error string alongside other fields', () => {
    const store = createDbMemoStore<{ $error: string; code: number }>(db, 'ns_json_payload');
    const payload = { $error: 'not an Error instance', code: 200 };

    store.set('json_key', { status: 'fulfilled', value: payload });

    expect(store.get('json_key')).toEqual({ status: 'fulfilled', value: payload });
  });

  it('should safely evict corrupted JSON entries upon get', () => {
    const store = createDbMemoStore<string>(db, 'ns_corrupt');

    store.set('bad', { status: 'fulfilled', value: 'ok' });

    db.prepare('UPDATE memo_cache SET value = ? WHERE namespace = ? AND key_hash = ?')
      .run('{ invalid json', 'ns_corrupt', 'bad');

    expect(store.get('bad')).toBeUndefined();
    expect(store.has('bad')).toBe(false);
  });
});
