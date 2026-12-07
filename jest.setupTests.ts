// Shared helpers for Jest unit tests

declare global {
  var envNodeVersion: number;
  var describeSkip: (check: unknown) => typeof describe | typeof describe.skip;
  var itSkip: (check: unknown) => typeof it | typeof it.skip;
}

/**
 * Get the Node.js major version of the current process.
 *
 * @param fallback - Fallback value if the major version cannot be determined. Defaults to `0`.
 */
const getNodeVersion = (fallback: number = 0) => {
  const major = Number.parseInt(process?.versions?.node?.split?.('.')?.[0] || String(fallback), 10);

  if (Number.isFinite(major)) {
    return major;
  }

  return fallback;
};

/**
 * The Node.js major version of the current process.
 */
const envNodeVersion = getNodeVersion(22);

global.envNodeVersion = envNodeVersion;

/**
 * Conditionally skip "describe" blocks.
 *
 * @example
 *   describeSkip(true)('should do a thing...', () => { ... });
 *
 * @param {*|boolean} check - Any `truthy`/`falsy` value
 * @returns On `truthy` returns `describe`, on `falsy` returns `describe.skip`.
 */
const describeSkip = (check: unknown): typeof describe | typeof describe.skip => (check ? describe : describe.skip);

global.describeSkip = describeSkip;

/**
 * Conditionally skip "it" test statements.
 *
 * @example
 *   itSkip(true)('should do a thing...', () => { ... });
 *
 * @param {*|boolean} check - Any `truthy`/`falsy` value
 * @returns On `truthy` returns `it`, on `falsy` returns `it.skip`.
 */
const itSkip = (check: unknown): typeof it | typeof it.skip => (check ? it : it.skip);

global.itSkip = itSkip;

/**
 * Set NODE_ENV to 'local' for local testing.
 */
process.env.NODE_ENV = 'local';

/**
 * Note: Mock child_process to avoid issues with execSync in tests
 */
jest.mock('child_process', () => ({
  ...jest.requireActual('child_process'),
  execSync: (...args: unknown[]) => `<execSync>${JSON.stringify(args)}</execSync>`
}));

/**
 * Note: Mock worker_threads to avoid issues with Worker in tests.
 *
 * Heads-up: If you think you need real worker_threads in a UNIT test, ask yourself:
 *   "Why are you using real worker threads in a unit test?"
 *
 * - Unit tests should be fast and deterministic; prefer the default mock.
 * - If you truly need real workers, that likely belongs in tests/package or tests/e2e.
 *
 * Still certain you need real workers in a unit test? Choosing to `jest.unmock`
 * signals non-trivial behavior. Your PR/work will be reviewed thoroughly, AND there
 * is a higher likelihood you'll be asked to rethink the tests.
 *
 * @example
 *   jest.unmock('worker_threads');
 */
jest.mock('worker_threads');

/**
 * Note: Mock pid-port to avoid ES module import issues in Jest
 * - Returns undefined to simulate port is free (no process found)
 */
jest.mock('pid-port', () => ({
  __esModule: true,
  portToPid: jest.fn().mockResolvedValue(undefined)
}));

/**
 * Note: Mock @patternfly/patternfly-component-schemas/json to avoid top-level await issues in Jest
 * - Individual tests can override mock
 */
jest.mock('@patternfly/patternfly-component-schemas/json', () => ({
  componentNames: ['Button', 'Alert', 'Card', 'Modal', 'AlertGroup', 'Text', 'TextInput'],
  getComponentSchema: jest.fn().mockImplementation((name: unknown) => {
    const componentName = name as string;

    if (componentName === 'Button') {
      return Promise.resolve({
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        title: 'Button Props',
        description: 'Props for the Button component',
        properties: {
          variant: { type: 'string', enum: ['primary', 'secondary'] },
          size: { type: 'string', enum: ['sm', 'md', 'lg'] },
          children: { type: 'string', description: 'Content rendered inside the button' }
        },
        required: ['children'],
        additionalProperties: false
      });
    }

    throw new Error(`Component "${componentName}" not found`);
  })
}), { virtual: true });

/**
 * Suppress raw terminal output writes (screen clears, ANSI sequences) during unit test runs.
 */
const originalStdoutWrite = process.stdout.write.bind(process.stdout);

beforeEach(() => {
  process.stdout.write = jest.fn().mockImplementation((chunk: string | Uint8Array, encoding?: unknown, callback?: unknown) => {
    if (typeof encoding === 'function') {
      encoding();
    } else if (typeof callback === 'function') {
      callback();
    }

    return true;
  }) as unknown as typeof process.stdout.write;
});

afterEach(() => {
  process.stdout.write = originalStdoutWrite;
});

export { describeSkip, envNodeVersion, getNodeVersion, itSkip };
