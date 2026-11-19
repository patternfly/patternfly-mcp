import { main, start, type PfMcpOptions, type PfMcpCliOptions } from '../index';
import { type GlobalOptions } from '../options';
import { parseCliOptions, parseProgrammaticOptions } from '../options.parser';
import { DEFAULT_OPTIONS } from '../options.defaults';
import { getSessionOptions, runWithSession, setOptions } from '../options.context';
import { runServer } from '../server';

// Mock dependencies
jest.mock('../options');
jest.mock('../options.parser');
jest.mock('../options.context', () => ({
  ...jest.requireActual('../options.context'),
  getSessionOptions: jest.fn(),
  runWithSession: jest.fn(),
  setOptions: jest.fn()
}));
jest.mock('../server');
jest.mock('../server.tools');

const mockParseCliOptions = parseCliOptions as jest.MockedFunction<typeof parseCliOptions>;
const mockParseProgrammaticOptions = parseProgrammaticOptions as jest.MockedFunction<typeof parseProgrammaticOptions>;
const mockSetOptions = setOptions as jest.MockedFunction<typeof setOptions>;
const mockRunServer = runServer as jest.MockedFunction<typeof runServer>;
const mockGetSessionOptions = getSessionOptions as jest.MockedFunction<typeof getSessionOptions>;
const mockRunWithSession = runWithSession as jest.MockedFunction<typeof runWithSession>;

describe('main', () => {
  let consoleErrorSpy: jest.SpyInstance;
  let processExitSpy: jest.SpyInstance;
  let callOrder: string[] = [];
  const defaultLogging = { level: 'info' as const, stderr: false, protocol: false };
  let mockServerInstance: any;

  beforeEach(() => {
    jest.clearAllMocks();
    callOrder = [];

    // Mock process.exit to prevent actual exit
    processExitSpy = jest.spyOn(process, 'exit').mockImplementation(() => undefined as never);

    // Mock console.error
    consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation();

    // Setup default mocks
    mockParseCliOptions.mockImplementation(() => {
      callOrder.push('parse');

      return { options: { logging: defaultLogging }, experimentalOptions: [] } as any;
    });

    mockParseProgrammaticOptions.mockImplementation(() => {
      callOrder.push('parse');

      return { options: { logging: defaultLogging }, experimentalOptions: [] } as any;
    });

    mockSetOptions.mockImplementation(options => {
      callOrder.push('set');

      return Object.freeze({ ...DEFAULT_OPTIONS, ...options }) as GlobalOptions;
    });

    mockGetSessionOptions.mockReturnValue({
      sessionId: 'test-session-id',
      channelName: 'patternfly-mcp:test-session-id'
    } as any);

    mockRunWithSession.mockImplementation(async (_session, callback: any) => await callback());

    mockServerInstance = {
      stop: jest.fn().mockResolvedValue(undefined),
      isRunning: jest.fn().mockReturnValue(true),
      getStats: jest.fn().mockReturnValue({}),
      onLog: jest.fn()
    };

    mockRunServer.mockImplementation(async () => {
      callOrder.push('run');

      return mockServerInstance;
    });

    // Also mock runServer.memo since index.ts uses runServer.memo
    (mockRunServer as any).memo = mockRunServer;
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
    processExitSpy.mockRestore();
  });

  it('should handle server startup errors', async () => {
    const error = new Error('Server failed to start');

    mockRunServer.mockRejectedValue(error);

    await expect(async () => main()).rejects.toThrow(error.message);

    expect(consoleErrorSpy).toHaveBeenCalledWith('Failed to start server:', error);
    expect(processExitSpy).toHaveBeenCalledWith(1);
  });

  it.each([
    {
      description: 'parseCliOptions',
      error: new Error('Failed to parse CLI options'),
      message: 'Set options error, failed to start server:',
      method: main
    },
    {
      description: 'setOptions',
      error: new Error('Failed to set options'),
      message: 'Set options error, failed to start server:',
      method: main
    },
    {
      description: 'parseCliOptions, with start alias',
      error: new Error('Failed to parse CLI options'),
      message: 'Set options error, failed to start server:',
      method: start
    },
    {
      description: 'setOptions, with start alias',
      error: new Error('Failed to set options'),
      message: 'Set options error, failed to start server:',
      method: start
    }
  ])('should handle errors, $description', async ({ error, message, method }) => {
    mockSetOptions.mockImplementation(() => {
      throw error;
    });

    await expect(async () => method()).rejects.toThrow(error.message);

    expect(consoleErrorSpy).toHaveBeenCalledWith(message, error);
    expect(processExitSpy).toHaveBeenCalledWith(1);
  });

  it.each([
    {
      description: 'merge programmatic options with CLI options',
      programmaticOptions: { http: { port: 3000 } },
      method: main
    },
    {
      description: 'with empty programmatic options',
      programmaticOptions: {},
      method: main
    },
    {
      description: 'with undefined programmatic options',
      programmaticOptions: undefined,
      method: main
    },
    {
      description: 'merge programmatic options with CLI options, with start alias',
      programmaticOptions: { http: { port: 3000 } },
      method: start
    }
  ])('should attempt to parse options, merge options, then run the server, $description', async ({ programmaticOptions, method }) => {
    await method(programmaticOptions as any);

    expect(mockParseCliOptions).toHaveBeenCalledTimes(1);
    expect(mockParseProgrammaticOptions).toHaveBeenCalledTimes(1);
    expect(mockSetOptions).toHaveBeenCalledTimes(1);
    expect(callOrder).toEqual(expect.arrayContaining(['parse', 'set', 'run']));
  });

  it.each([
    {
      description: 'sanitizes client option when invoked outside CLI mode',
      options: {
        client: false,
        mode: 'stdio'
      },
      expectedServerOptions: {
        client: false,
        mode: 'stdio'
      }
    },
    {
      description: 'allows startup when cacheDb is enabled on Node version >= 24',
      options: {
        isCacheDb: true,
        cacheDb: { ...DEFAULT_OPTIONS.cacheDb },
        nodeVersion: 24
      },
      expectedServerOptions: {
        isCacheDb: true,
        cacheDb: expect.objectContaining({ dbPath: ':memory:' })
      }
    }
  ])('should allow startup, $description', async ({ options, expectedServerOptions }) => {
    mockSetOptions.mockReturnValueOnce({
      ...DEFAULT_OPTIONS,
      ...options
    } as unknown as GlobalOptions);

    const result = await main();

    expect(mockRunServer).toHaveBeenCalledWith(
      expect.objectContaining(expectedServerOptions),
      expect.any(Object)
    );
    expect(result).toBe(mockServerInstance);
  });

  it.each([
    {
      description: 'client when TTY is not available',
      setup: () => {
        Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
      },
      options: {
        client: true,
        mode: 'cli'
      },
      expectedContextMessage: 'MCP client environment error, failed to start server:',
      expectedErrorMessage: 'The MCP client option requires an interactive terminal (TTY).'
    },
    {
      description: 'client when combined with HTTP transport',
      options: {
        client: true,
        isHttp: true,
        mode: 'cli'
      },
      expectedContextMessage: 'MCP client environment error, failed to start server:',
      expectedErrorMessage: 'The MCP client option cannot be combined with HTTP transport.'
    },
    {
      description: 'cacheDb when enabled on Node version < 24',
      options: {
        isCacheDb: true,
        cacheDb: { ...DEFAULT_OPTIONS.cacheDb },
        nodeVersion: 22
      },
      expectedContextMessage: 'Cache DB requires Node.js >= 24',
      expectedErrorMessage: 'The MCP cache database option requires Node.js version 24 or higher.'
    }
  ])('should handle startup validation errors, $description', async ({ setup, options, expectedContextMessage, expectedErrorMessage }) => {
    setup?.();

    mockSetOptions.mockReturnValueOnce({
      ...DEFAULT_OPTIONS,
      ...options
    } as GlobalOptions);

    await expect(main()).rejects.toThrow(expectedErrorMessage);
    expect(consoleErrorSpy).toHaveBeenCalledWith(expectedContextMessage, expect.any(Error));
    expect(processExitSpy).toHaveBeenCalledWith(1);
  });
});

describe('type exports', () => {
  it.each([
    {
      description: 'PfMcpOptions',
      checkType: (): PfMcpOptions => ({})
    },
    {
      description: 'PfMcpCliOptions',
      checkType: (): PfMcpCliOptions => ({
        isHttp: false,
        logging: {},
        toolModules: [],
        pluginIsolation: undefined
      })
    }
  ])('should export type, $description', ({ checkType }) => {
    // TypeScript compilation will fail if the type is unavailable
    const options = checkType();

    expect(options).toBeDefined();
  });
});

