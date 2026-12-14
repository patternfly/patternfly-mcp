import { createServerDb } from '../server.db';
import { createDb } from '../db';
import { getDbOptions } from '../options.context';
import { log } from '../logger';

jest.mock('../logger', () => ({
  log: {
    info: jest.fn(),
    debug: jest.fn(),
    warn: jest.fn(),
    error: jest.fn()
  },
  formatUnknownError: jest.fn((error: unknown) => String(error))
}));

describeSkip(envNodeVersion >= 24)('createServerDb', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterEach(() => {
    createDb.memo.clear();
  });

  it('should not initialize database when isCacheDb is false', () => {
    const dbOptions = { ...getDbOptions(), isCacheDb: false };
    const memoSpy = jest.spyOn(createDb, 'memo');
    const tracker = createServerDb(dbOptions);

    expect(memoSpy).not.toHaveBeenCalled();
    expect(log.info).not.toHaveBeenCalled();

    tracker.close();
    memoSpy.mockRestore();
  });

  it('should initialize database when isCacheDb is true, close on close, and clear on restart', () => {
    const dbOptions = { ...getDbOptions(), isCacheDb: true, dbPath: ':memory:' };
    const clearSpy = jest.spyOn(createDb.memo, 'clear');
    const tracker = createServerDb(dbOptions);
    const firstDb = createDb.memo(dbOptions.dbPath, dbOptions);

    expect(log.info).toHaveBeenCalledWith('Persistent cache enabled (:memory:)');
    expect(clearSpy).toHaveBeenCalledTimes(1);
    expect(firstDb.db.isOpen).toBe(true);

    tracker.close();

    expect(log.debug).toHaveBeenCalledWith('...closing persistent cache database');

    // Closed instance stays in the memo as a tombstone: no reopen on late access
    expect(createDb.memo(dbOptions.dbPath, dbOptions)).toBe(firstDb);
    expect(firstDb.db.isOpen).toBe(false);
    expect(() => firstDb.memoStore<string>('late_ns').set('k1', { status: 'fulfilled', value: 'v1' })).toThrow();

    // Restart clears the tombstone and opens a fresh connection
    const next = createServerDb(dbOptions);
    const nextDb = createDb.memo(dbOptions.dbPath, dbOptions);

    expect(clearSpy).toHaveBeenCalledTimes(2);
    expect(nextDb).not.toBe(firstDb);
    expect(nextDb.db.isOpen).toBe(true);

    clearSpy.mockRestore();
    next.close();
  });
});
