import {
  McpServer
} from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  registerResource,
  type McpToolCreator,
  type McpResourceCreator,
  type McpTransport
} from './mcpSdk';
import { setMetaResources } from './server.resourceMeta';
import { startHttpTransport, type HttpServerHandle } from './server.http';
import { memo } from './server.caching';
import { createDb, type DbInstance } from './server.db';
import { formatUnknownError, log, type LogEvent } from './logger';
import { createServerLogger } from './server.logger';
import { composeTools, sendToolsHostShutdown } from './server.tools';
import { sendWorkerPoolsShutdown } from './server.workerPool';
import { composeResources } from './server.resources';
import { type GlobalOptions } from './options';
import {
  getOptions,
  getSessionOptions,
  runWithOptions,
  runWithSession
} from './options.context';
import { DEFAULT_OPTIONS } from './options.defaults';
import { isZodRawShape, isZodSchema } from './server.schema';
import { isPlainObject, timeoutFunction } from './server.helpers';
import { createServerStats, type Stats } from './server.stats';
import type { ClientInstance } from './client';
import { stat, type StatReport } from './stats';
import {
  builtinTools,
  builtinResources,
  builtinCollections
} from './options.registry';
import {
  registerCollections,
  type McpCollectionCreator,
  type McpCollection
} from './collections';
import { composeCollections } from './server.collections';

/**
 * Server options. Equivalent to GlobalOptions.
 */
type ServerOptions = GlobalOptions;

/**
 * Represents the configuration settings for a server.
 *
 * @interface ServerSettings
 *
 * @property {McpToolCreator[]} [tools] - An optional array of tool creators used by the server.
 * @property {McpResourceCreator[]} [resources] - An optional array of resource creators used by the server.
 * @property {McpCollectionCreator[]} [collections] - An optional array of collection (of records') creators used by the server.
 * @property [enableSigint] - Indicates whether SIGINT signal handling is enabled.
 * @property [allowProcessExit] - Determines if the process is allowed to exit explicitly.
 * @property [mcpChannel] - Optional transport channel instance (for tests or custom transport injection).
 */
interface ServerSettings {
  tools?: McpToolCreator[];
  resources?: McpResourceCreator[];
  collections?: McpCollectionCreator[];
  enableSigint?: boolean;
  allowProcessExit?: boolean;
  mcpChannel?: McpTransport;
}

/**
 * Server stats.
 *
 * Alias of {@link Stats}.
 */
type ServerStats = Stats;

/**
 * Server stats report.
 *
 * Alias of {@link StatReport}.
 */
type ServerStatReport = StatReport;

/**
 * A callback to Promise return server stats.
 */
type ServerGetStats = () => Promise<ServerStats>;

/**
 * Server log event.
 */
type ServerLogEvent = LogEvent;

/**
 * A handler function to subscribe to server logs. Automatically unsubscribed on server shutdown.
 *
 * @param {ServerLogEvent} entry
 */
type ServerOnLogHandler = (entry: ServerLogEvent) => void;

/**
 * Subscribes a handler function to server logs. Automatically unsubscribed on server shutdown.
 *
 * @param {ServerOnLogHandler} handler - The function responsible for handling server log events.
 * @returns A cleanup function that unregisters the logging handler when called.
 */
type ServerOnLog = (handler: ServerOnLogHandler) => () => void;

/**
 * Server instance with shutdown capability
 *
 * @property stop - Stops the server, gracefully.
 * @property isRunning - Indicates whether the server is running.
 * @property {ServerGetStats} getStats - Resolves server stats.
 * @property {ServerOnLog} onLog - Subscribes to server logs. Automatically unsubscribed on server shutdown.
 * @property createClient - Creates and attaches an in-process MCP client connected to this server.
 */
interface ServerInstance {
  stop(): Promise<void>;
  isRunning(): boolean;
  getStats: ServerGetStats;
  onLog: ServerOnLog;
}

/**
 * Initialize server collections.
 *
 * @param {McpResourceCreator[]} collections - collections to initialize.
 * @param {GlobalOptions} [options]
 * @param {AppSession} [session]
 */
const registerServerCollections = async (collections: McpCollectionCreator[], options = getOptions(), session = getSessionOptions()) => {
  const updatedCollections = collections.map(collectionCreator => {
    const [name, config, callback, _config] = collectionCreator(options);

    log.info(`Registered collection: ${name}`);

    return [
      name,
      config,
      async () => runWithSession(session, async () =>
        runWithOptions(options, async () => {
          log.debug(
            `Running collection "${name}"`
          );

          const timedReport = stat.traffic();
          const resourceResult = await callback();

          timedReport({ collection: name });

          return resourceResult;
        })),
      _config
    ] as McpCollection;
  });

  return registerCollections(updatedCollections);
};

/**
 * Register server resources.
 *
 * @note Leaving as async for now, even though it is sync. Easier
 * to migrate from async to sync instead of vice versa.
 *
 * @param {McpResourceCreator[]} resources - MCP resources to register.
 * @param {McpServer} server - MCP server instance.
 * @param {GlobalOptions} [options]
 * @param {AppSession} [session]
 */
const registerServerResources = async (resources: McpResourceCreator[], server: McpServer, options = getOptions(), session = getSessionOptions()) => {
  for (const resourceCreator of resources) {
    const [name, uri, config, callback, metadata, _config] = resourceCreator(options);

    const shouldRegister = _config?.shouldRegister;

    if (shouldRegister) {
      let status = false;

      try {
        status = await shouldRegister(options);
      } catch (error) {
        log.error(`Error executing shouldRegister for resource ${name}`, formatUnknownError(error));
      }

      if (!status) {
        log.debug(`Skipping resource registration: ${name}`);
        continue;
      }
    }

    try {
      registerResource(server, name, uri, config, (...args: unknown[]) =>
        runWithSession(session, async () =>
          runWithOptions(options, async () => {
            log.debug(
              `Running resource "${name}"`,
              `isArgs = ${args?.length > 0}`
            );

            const timedReport = stat.traffic();
            const resourceResult = await callback(...args);

            timedReport({ resource: name });

            return resourceResult;
          })), metadata);

      log.info(`Registered resource: ${name}`);
    } catch (error) {
      log.error(`Failed to register resource "${name}":`, error);
    }
  }
};

/**
 * Register server tools.
 *
 * @note Leaving as async for now, even though it is sync. Easier
 * to migrate from async to sync instead of vice versa.
 *
 * @param {McpToolCreator[]} tools - MCP tools to register.
 * @param {McpServer} server - MCP server instance.
 * @param {GlobalOptions} [options]
 * @param {AppSession} [session]
 */
const registerServerTools = async (tools: McpToolCreator[], server: McpServer, options = getOptions(), session = getSessionOptions()) => {
  for (const toolCreator of tools) {
    const [name, schema, callback, _config] = toolCreator(options);
    const shouldRegister = _config?.shouldRegister;

    if (shouldRegister) {
      let status = false;

      try {
        status = await shouldRegister(options);
      } catch (error) {
        log.error(`Error executing shouldRegister for tool ${name}`, formatUnknownError(error));
      }

      if (!status) {
        log.debug(`Skipping tool registration: ${name}`);
        continue;
      }
    }

    // Do NOT normalize schemas here. This is by design and is a fallback check for malformed schemas.
    const isZod = isZodSchema(schema?.inputSchema) || isZodRawShape(schema?.inputSchema);
    const isSchemaDefined = schema?.inputSchema !== undefined;

    if (!isZod) {
      log.warn(`Tool "${name}" has a non Zod inputSchema. Skipping registration.`);
      log.debug(
        `Tool "${name}" has received a non Zod inputSchema from the tool pipeline.`,
        `This will cause unexpected issues, such as failure to pass arguments.`,
        `MCP SDK requires Zod. Kneel before Zod.`
      );

      continue;
    }

    // Lightweight check for malformed schemas that bypass validation.
    const isContextLike = (value: unknown) => isPlainObject(value) && 'requestId' in value && 'signal' in value;

    try {
      server.registerTool(name, schema, (args: unknown = {}, ..._args: unknown[]) =>
        runWithSession(session, async () =>
          runWithOptions(options, async () => {
            // Basic track for remaining args to account for future MCP SDK alterations.
            log.debug(
              `Running tool "${name}"`,
              `isArgs = ${args !== undefined}`,
              `isRemainingArgs = ${_args?.length > 0}`
            );

            const timedReport = stat.traffic();
            const isContextLikeArgs = isContextLike(args);

            // Log potential Zod validation errors triggered by context fail.
            if (isContextLikeArgs) {
              log.debug(
                `Tool "${name}" handler received a context like object as the first parameter.`,
                'If this is unexpected this is likely an undefined schema or a schema not registering as Zod.',
                'Review the related schema definition and ensure it is defined and valid.',
                `Schema is Defined = ${isSchemaDefined}; Schema is Zod = ${isZod}; Context like = ${isContextLikeArgs};`
              );
            }

            const toolResult = await callback(args);

            timedReport({ tool: name });

            return toolResult;
          })));

      log.info(`Registered tool: ${name}`);
    } catch (error) {
      log.error(`Failed to register tool "${name}":`, error);
    }
  }
};

const createClient = async ({
  running,
  server,
  allowProcessExit
}: { running: boolean, server: McpServer, allowProcessExit: boolean }, options = getOptions()): Promise<ClientInstance | null> => {
  if (!running || !server) {
    throw new Error('Cannot create interactive client on a stopped or uninitialized MCP server instance.');
  }

  if (options.client) {
    const { runClient } = await import('./client');

    return await runClient.memo(options, {
      server,
      allowProcessExit
    });
  }

  return null;
};

/**
 * Create and run the MCP server, register tools, and return a handle.
 *
 *  - Built-in and inline tools are realized in-process
 *  - External MCP tools-as-plugins are realized in the Tools Host (child).
 *  - In-process MCP tools must supply a Zod-shaped `inputSchema` or they will be skipped during registration.
 *     - Internally (maintained and built into the server), the MCP tool schemas require Zod.
 *     - Externally (CLI and embedding), MCP tools-as-plugins can be `JSON`, Zod, or raw Zod shapes, and are normalized for convenience.
 *
 * @param [options] Server options
 * @param [settings] Server settings (tools, signal handling, etc.)
 * @param [settings.tools] - Built-in tools to register.
 * @param [settings.collections] - Built-in collections to register.
 * @param [settings.enableSigint] - Indicates whether SIGINT signal handling is enabled.
 * @param [settings.allowProcessExit] - Determines if the process is allowed to exit explicitly, useful for testing.
 * @param [settings.resources] - Built-in resources to register.
 * @param [settings.mcpChannel] - Optional transport channel instance for in-process or custom communication.
 * @returns Server instance with `stop()`, `getStats()` `isRunning()`, and `onLog()` subscription.
 */
const runServer = async (options: ServerOptions = getOptions(), settings: ServerSettings = {}): Promise<ServerInstance> => {
  const {
    tools = builtinTools,
    resources = builtinResources,
    collections = builtinCollections,
    enableSigint = true,
    allowProcessExit = true
  } = settings;
  const session = getSessionOptions();

  let server: McpServer | null = null;
  let transport: StdioServerTransport | McpTransport | null = null;
  let httpHandle: HttpServerHandle | null = null;
  let mcpClient: ClientInstance | null = null;
  let unsubscribeServerLogger: (() => void) | null = null;
  let unsubscribeServerStats: (() => void) | null = null;
  let signalHandler: (() => void) | null = null;
  let dbInstance: DbInstance | null = null;
  let running = false;
  let onLogSetup: ServerOnLog = () => () => {};
  let getStatsSetup: ServerGetStats = () => Promise.resolve({} as ServerStats);

  const stopServer = async () => {
    log.debug(`${options.name} attempting shutdown.`);

    if (server && running) {
      log.info(`${options.name} shutting down...`);

      if (httpHandle) {
        log.debug('...closing HTTP transport');
        await httpHandle.close();
        httpHandle = null;
      }

      if (signalHandler) {
        process.off('SIGINT', signalHandler);
        process.off('SIGTERM', signalHandler);
        signalHandler = null;
      }

      if (mcpClient) {
        log.debug('...closing in-process client');
        await mcpClient.close().catch(() => {});
        mcpClient = null;
      }

      if (dbInstance) {
        log.debug('...closing persistent cache database');

        try {
          dbInstance.close();
        } catch (error) {
          log.debug(`Error closing database instance: ${error}`);
        }

        dbInstance = null;
      }

      if (options?.cacheDb?.enabled) {
        createDb?.memo?.clear?.();
      }

      log.debug('...closing Server');
      await server?.close();
      running = false;

      await sendToolsHostShutdown();
      await sendWorkerPoolsShutdown();

      log.info(`${options.name} closed!\n`);
      unsubscribeServerLogger?.();
      unsubscribeServerStats?.();
    }
  };

  try {
    const enableProtocolLogging = options?.logging?.protocol;
    const serverInstructions = options?.serverInstanceOptions?.instructions;
    let serverProcess: 'in-process' | 'HTTP' | 'stdio' = 'in-process';

    if (options?.isHttp) {
      serverProcess = 'HTTP';
    } else if (!options?.client) {
      serverProcess = 'stdio';
    }

    server = new McpServer(
      {
        name: options.name,
        version: options.version
      },
      {
        capabilities: {
          tools: {},
          resources: {},
          completions: {},
          ...(enableProtocolLogging ? { logging: {} } : {})
        },
        ...(serverInstructions ? { instructions: serverInstructions } : {})
      }
    );

    // Setup server logging.
    const loggerSubUnsub = createServerLogger.memo(server);

    log.info(`Server logging enabled.`);

    if (options?.logging?.stderr === undefined || enableProtocolLogging === undefined) {
      log.debug(
        `${options.name} server logging enabled with partial flags`,
        `isStderr = ${options?.logging?.stderr !== undefined}`,
        `isProtocol = ${enableProtocolLogging !== undefined};`
      );
    }

    const statsTracker = createServerStats();

    log.info(`Server stats enabled.`);

    if (options?.experimental?.length) {
      log.warn(`Enabled experimental options! Options are subject to change, use at your own risk!`);
      options.experimental.forEach(option => log.warn(`Enabled experimental option: ${option}`));
    }

    if (options?.cacheDb?.enabled) {
      log.info(`Persistent cache enabled (${options.cacheDb.dbPath})`);
      // Initialize connection handle and verify schema/integrity early on startup
      dbInstance = await createDb?.memo?.(options.cacheDb.dbPath, options);
    }

    // Compose collections after logging is set up.
    const updatedCollections = await composeCollections(collections);

    // Compose resources after logging is set up.
    let updatedResources = await composeResources(resources);

    // Add dynamic metadata to resources
    updatedResources = setMetaResources(updatedResources);

    // Combine built-in tools with custom ones after logging is set up.
    const updatedTools = await composeTools(tools);

    if (loggerSubUnsub) {
      const { subscribe, unsubscribe } = loggerSubUnsub;

      // Track active logging subscriptions to clean up on stop()
      unsubscribeServerLogger = unsubscribe;

      // Setup server logging for external handlers
      onLogSetup = (handler: ServerOnLogHandler) => subscribe(handler);
    }

    if (statsTracker) {
      // Track active stat subscriptions to clean up on stop()
      unsubscribeServerStats = statsTracker.unsubscribe;

      // Setup server stats for external handlers
      getStatsSetup = () => statsTracker.getStats();
    }

    // Apply collections data, if available
    await registerServerCollections(updatedCollections, options, session);

    // Apply MCP resources, if available
    await registerServerResources(updatedResources, server, options, session);

    // Apply MCP tools, if available
    await registerServerTools(updatedTools, server, options, session);

    if (enableSigint && !signalHandler) {
      signalHandler = async () => {
        await stopServer();

        if (allowProcessExit) {
          process.exit(0);
        }
      };

      process.on('SIGINT', signalHandler);
      process.on('SIGTERM', signalHandler);
    }

    if (settings.mcpChannel) {
      transport = settings.mcpChannel;
      await timeoutFunction(
        server.connect(transport),
        {
          errorMessage: 'MCP channel connection timed out.'
        }
      );
    } else if (serverProcess === 'HTTP') {
      httpHandle = await startHttpTransport(server, options);
    } else if (serverProcess === 'stdio') {
      transport = new StdioServerTransport();

      await timeoutFunction(
        server.connect(transport),
        {
          errorMessage: 'Transport connection timed out.'
        }
      );
    }

    if (!httpHandle && !transport && !options.client) {
      throw new Error('No transport available');
    }

    running = true;
    log.info(`${options.name} server running on ${serverProcess} transport`);
    statsTracker.startStats(httpHandle);
  } catch (error) {
    log.error(`Error creating ${options.name} server:`, error);
    throw error;
  }

  mcpClient = await createClient({ running, server, allowProcessExit }, options);

  return {
    async stop(): Promise<void> {
      return await stopServer();
    },

    isRunning(): boolean {
      return running;
    },

    async getStats(): Promise<ServerStats> {
      return await getStatsSetup();
    },

    onLog(handler: ServerOnLogHandler): () => void {
      // Simple one-off log event to notify the handler of the server startup.
      handler({ level: 'info', msg: `${options.name} running!`, transport: options.logging?.transport } as LogEvent);

      return onLogSetup(handler);
    }
  };
};

/**
 * Memoized version of runServer.
 * - Automatically cleans up servers when cache entries are rolled off (cache limit reached)
 * - Prevents port conflicts by returning the same server instance via memoization
 * - `onCacheRollout` closes servers that were rolled out of caching due to cache limit
 */
runServer.memo = memo(
  runServer,
  {
    ...DEFAULT_OPTIONS.resourceMemoOptions.default,
    debug: ({ cache, ...info }) => {
      log.debug(`Server memo: ${JSON.stringify({ ...info, cache: [...cache] }, null, 2)}`);
    },
    onCacheRollout: async ({ removed }) => {
      const results: PromiseSettledResult<ServerInstance>[] = await Promise.allSettled(removed.values());

      for (const result of results) {
        if (result.status === 'fulfilled') {
          const server = result.value;

          if (server?.isRunning?.()) {
            try {
              await server.stop();
            } catch (error) {
              // Avoid engaging the contextual log channel on rollout.
              console.error(`Error stopping server: ${error}`);
            }
          }
        } else {
          // Avoid engaging the contextual log channel on rollout.
          console.error(`Error cleaning up server: ${result?.reason?.message || result?.reason || 'Unknown error'}`);
        }
      }
    }
  }
);

export {
  runServer,
  registerServerCollections,
  registerServerResources,
  registerServerTools,
  type ServerInstance,
  type ServerLogEvent,
  type ServerOnLog,
  type ServerOnLogHandler,
  type ServerOptions,
  type ServerSettings,
  type ServerStatReport,
  type ServerStats,
  type ServerGetStats
};
