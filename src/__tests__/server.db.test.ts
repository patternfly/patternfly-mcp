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

  it('should not initialize database when enabled is false', () => {
    const dbOptions = { ...getDbOptions(), enabled: false };
    const memoSpy = jest.spyOn(createDb, 'memo');
    const tracker = createServerDb(dbOptions);

    expect(memoSpy).not.toHaveBeenCalled();
    expect(log.info).not.toHaveBeenCalled();

    tracker.close();
    memoSpy.mockRestore();
  });

  it('should initialize database when enabled is true and close/clear on close', () => {
    const dbOptions = { ...getDbOptions(), enabled: true, dbPath: ':memory:' };
    const clearSpy = jest.spyOn(createDb.memo, 'clear');
    const tracker = createServerDb(dbOptions);

    expect(log.info).toHaveBeenCalledWith('Persistent cache enabled (:memory:)');

    tracker.close();

    expect(log.debug).toHaveBeenCalledWith('...closing persistent cache database');
    expect(clearSpy).toHaveBeenCalledTimes(1);

    clearSpy.mockRestore();
  });
});
