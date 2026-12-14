import { createDb, type DbInstance } from './db';
import { getDbOptions } from './options.context';
import { type DbSession } from './options.defaults';
import { formatUnknownError, log } from './logger';

/**
 * Initialize and manage the persistent cache database lifecycle for a server instance.
 *
 * @param {DbSession} [dbOptions] - Session-specific database options.
 * @returns An object with a `close` cleanup function for database instance cleanup.
 */
const createServerDb = (dbOptions: DbSession = getDbOptions()) => {
  let dbInstance: DbInstance | undefined;

  if (dbOptions?.isCacheDb) {
    log.info(`Persistent cache enabled (${dbOptions.dbPath})`);

    // Evict a previous session's closed instance so restart opens a fresh connection
    createDb.memo.clear();
    // Initialize connection handle and verify schema/integrity early on startup
    dbInstance = createDb.memo(dbOptions.dbPath, dbOptions);
  }

  return {
    close: () => {
      if (dbInstance) {
        log.debug('...closing persistent cache database');

        try {
          dbInstance.close();
        } catch (error) {
          log.debug(`Error closing database instance: ${formatUnknownError(error)}`);
        }

        dbInstance = undefined;
      }
    }
  };
};

export { createServerDb };
