import { getDbOptions } from './options.context';
import { type DbSession } from './options.defaults';
import { createDb, type DbInstance } from './db';
import { formatUnknownError, log } from './logger';

/**
 * Initialize and manage the persistent cache database lifecycle for a server instance.
 *
 * @param {DbSession} [dbOptions] - Session-specific database options.
 * @returns An object with `unsubscribe` cleanup function for server shutdown.
 */
const createServerDb = async (dbOptions: DbSession = getDbOptions()) => {
  let dbInstance: DbInstance | null = null;

  if (dbOptions?.enabled) {
    log.info(`Persistent cache enabled (${dbOptions.dbPath})`);
    // Initialize connection handle and verify schema/integrity early on startup
    dbInstance = await createDb.memo(dbOptions.dbPath, dbOptions);
  }

  return {
    unsubscribe: () => {
      if (dbInstance) {
        log.debug('...closing persistent cache database');

        try {
          dbInstance.close();
        } catch (error) {
          log.debug(`Error closing database instance: ${formatUnknownError(error)}`);
        }

        dbInstance = null;
      }

      if (dbOptions?.enabled) {
        createDb.memo.clear();
      }
    }
  };
};

export { createServerDb };
