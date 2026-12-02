/**
 *  Requires: npm run build prior to running Jest.
 * - If typings are needed, use public types from dist to avoid type identity mismatches between src and dist
 * - We're unable to mock fetch for stdio since it runs in a separate process, so we run a server and use that path for mocking external URLs.
 */
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  startServer,
  type StdioTransportClient,
  type RpcRequest
} from './utils/stdioTransportClient';
import { setupFetchMock } from './utils/fetchMock';

describe('Builtin tools, STDIO', () => {
  let FETCH_MOCK: Awaited<ReturnType<typeof setupFetchMock>> | undefined;
  let CLIENT: StdioTransportClient;
  let URL_MOCK: string;

  beforeAll(async () => {
    FETCH_MOCK = await setupFetchMock({
      port: 5010,
      routes: [
        {
          url: /\/README\.md$/,
          status: 200,
          headers: { 'Content-Type': 'text/markdown; charset=utf-8' },
          body: `# PatternFly Development Rules
            This is a generated offline fixture used by the MCP external URLs test.

            Essential rules and guidelines working with PatternFly applications.

            ## Quick Navigation

            ### 🚀 Setup & Environment
            - **Setup Rules** - Project initialization requirements
            - **Quick Start** - Essential setup steps
            - **Environment Rules** - Development configuration`
        },
        {
          url: /.*\.md$/,
          status: 200,
          headers: { 'Content-Type': 'text/markdown; charset=utf-8' },
          body: '# Test Document\n\nThis is a test document for mocking remote HTTP requests.'
        }
      ]
    });

    URL_MOCK = `${FETCH_MOCK?.fixture?.baseUrl}/`;
    CLIENT = await startServer({
      args: [
        '--mode-test-url',
        FETCH_MOCK?.fixture?.baseUrl
      ]
    });
  });

  afterAll(async () => {
    if (CLIENT) {
      await CLIENT.close();
    }

    if (FETCH_MOCK) {
      await FETCH_MOCK.cleanup();
    }
  });

  it('should expose expected tools and stable shape', async () => {
    const response = await CLIENT.send({
      method: 'tools/list',
      params: {}
    });
    const tools = response?.result?.tools || [];
    const toolNames = tools.map((tool: any) => tool.name).sort();

    expect({ toolNames }).toMatchSnapshot();
  });

  it('should concatenate headers and separator with two fixture server routes', async () => {
    const req = {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'usePatternFlyDocs',
        arguments: {
          urlList: [
            // README.md matches /README\.md/ route in fetchMock
            `${URL_MOCK}README.md`,
            `${URL_MOCK}AboutModal.md`
          ]
        }
      }
    } as RpcRequest;

    const response = await CLIENT.send(req);
    const text = response?.result?.content?.[0]?.text || '';

    expect(text.includes('AboutModal.md')).toBe(true);
    expect(text.includes('This is a test document for mocking remote HTTP requests')).toBe(true);
    expect(text.includes('README.md')).toBe(true);
    expect(text.includes('This is a generated offline fixture')).toBe(true);
  });

  it('should concatenate headers and separator with two remote files', async () => {
    const req = {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'usePatternFlyDocs',
        arguments: {
          urlList: [
            // URL_MOCK
            `${URL_MOCK}notARealPath/README.md`,
            `${URL_MOCK}notARealPath/AboutModal.md`
          ]
        }
      }
    } as RpcRequest;

    const response = await CLIENT.send(req, { timeoutMs: 10000 });
    const text = response?.result?.content?.[0]?.text || '';

    expect(text.includes('This is a generated offline fixture')).toBe(true);
    expect(text).toMatchSnapshot();
  });

  it.each([
    {
      description: 'exact match for Button',
      searchQuery: 'Button',
      contains: [
        '# Search results for "Button". Showing',
        '**button**',
        'Use a search all'
      ]
    },
    {
      description: 'with trimmed query',
      searchQuery: ' Button   ',
      contains: [
        '# Search results for " Button   ". Showing',
        '**button**',
        'Use a search all'
      ]
    },
    {
      description: 'with lower case match',
      searchQuery: 'button',
      contains: [
        '# Search results for "button". Showing',
        '**button**',
        'Use a search all'
      ]
    },
    {
      description: 'with upper case match',
      searchQuery: 'BUTTON',
      contains: [
        '# Search results for "BUTTON". Showing',
        '**button**',
        'Use a search all'
      ]
    },
    {
      description: 'wildcard search',
      searchQuery: '*',
      contains: [
        '# Search results for "all" resources. Only showing the first',
        '**a',
        'Use a search all'
      ]
    },
    {
      description: 'fuzzy search for partial name',
      searchQuery: 'ton',
      contains: [
        '# Search results for "ton". Showing',
        '**button**',
        'Use a search all'
      ]
    },
    {
      description: 'explicit collection search',
      searchQuery: 'Button',
      collection: 'patternfly-docs',
      contains: [
        '# Search results for "Button". Showing',
        '**button**',
        'Use a search all'
      ]
    },
    {
      description: 'with multiple words',
      searchQuery: 'Button Card Table',
      contains: [
        '# Search results for "Button Card Table". Showing',
        '**button**',
        '**card**',
        '**table**',
        'Use a search all'
      ]
    },
    {
      description: 'made up search query',
      searchQuery: 'lorem ipsum dolor sit amet',
      contains: [
        'No collection resources found matching "lorem ipsum dolor sit amet"',
        'Use a search all'
      ]
    },
    {
      description: 'groupId search query',
      searchQuery: '96b45dfa08a88ff87015bf35852ce1bce2085de5',
      contains: [
        'Showing 1 exact match',
        '**select**'
      ]
    },
    {
      description: 'groupId doc URI search query',
      searchQuery: 'patternfly://docs/96b45dfa08a88ff87015bf35852ce1bce2085de5',
      contains: [
        'Showing 1 exact match',
        '**select**'
      ]
    },
    {
      description: 'groupId schema URI search query',
      searchQuery: 'patternfly://schemas/96b45dfa08a88ff87015bf35852ce1bce2085de5',
      contains: [
        'Showing 1 exact match',
        '**select**'
      ]
    },
    {
      description: 'unparameterized doc URI search query',
      searchQuery: 'patternfly://docs/button',
      contains: [
        'Showing 1 exact match',
        '**button**'
      ]
    },
    {
      description: 'hash search query',
      searchQuery: '7cce81cfe170d31e350059128f17a752fa9de93c',
      contains: [
        'Showing 1 exact match',
        '**button**'
      ]
    },
    {
      description: 'partial hash search query',
      searchQuery: '19b2a',
      contains: [
        'No collection resources found matching "19b2a"',
        'Use a search all'
      ]
    },
    {
      description: 'uri search query',
      searchQuery: 'patternfly://docs/7cce81cfe170d31e350059128f17a752fa9de93c',
      contains: [
        'Showing 1 exact match',
        '**button**'
      ]
    },
    {
      description: 'partial uri search query',
      searchQuery: 'patternfly://docs/7cce81c',
      contains: [
        'No collection resources found matching "patternfly://docs/7cce81c"',
        'Use a search all'
      ]
    }
  ])('should perform searchPatternFlyDocs: $description', async ({ searchQuery, collection, contains }) => {
    const req = {
      method: 'tools/call',
      params: {
        name: 'searchPatternFlyDocs',
        arguments: collection ? { searchQuery, collection } : { searchQuery }
      }
    };

    const response = await CLIENT.send(req);
    const text = response?.result?.content?.[0]?.text || '';

    contains.forEach(item => expect(text).toContain(item));
  });

  it('should stay stable across repeated and concurrent sha1 searches', async () => {
    const entryHash = '7cce81cfe170d31e350059128f17a752fa9de93c';
    const queries = [
      entryHash,
      `patternfly://docs/${entryHash}`,
      entryHash
    ];

    const callSearch = (searchQuery: string) => CLIENT.send({
      method: 'tools/call',
      params: {
        name: 'searchPatternFlyDocs',
        arguments: { searchQuery }
      }
    });

    const serialResponses = await Promise.all(queries.map(query => callSearch(query)));

    serialResponses.forEach(response => {
      const text = response?.result?.content?.[0]?.text || '';

      expect(text).toContain('Showing 1 exact match');
      expect(text).toContain('**button**');
    });

    const concurrentResponses = await Promise.all(
      Array.from({ length: 3 }, () => callSearch(entryHash))
    );

    concurrentResponses.forEach(response => {
      const text = response?.result?.content?.[0]?.text || '';

      expect(text).toContain('Showing 1 exact match');
      expect(text).toContain('**button**');
    });
  });

  it('should return expected markdown structure for search results', async () => {
    const response = await CLIENT.send({
      method: 'tools/call',
      params: {
        name: 'searchPatternFlyDocs',
        arguments: { searchQuery: 'button' }
      }
    });

    const text = response?.result?.content?.[0]?.text || '';

    expect(text).toMatchSnapshot('markdown');
  });
});

describe('Builtin resources, STDIO', () => {
  let FETCH_MOCK: Awaited<ReturnType<typeof setupFetchMock>> | undefined;
  let CLIENT: StdioTransportClient;

  beforeAll(async () => {
    FETCH_MOCK = await setupFetchMock({
      port: 5011,
      routes: [
        {
          url: /\/README\.md$/,
          status: 200,
          headers: { 'Content-Type': 'text/markdown; charset=utf-8' },
          body: `# PatternFly Development Rules
            This is a generated offline fixture used by the MCP external URLs test.

            Essential rules and guidelines working with PatternFly applications.

            ## Quick Navigation

            ### 🚀 Setup & Environment
            - **Setup Rules** - Project initialization requirements
            - **Quick Start** - Essential setup steps
            - **Environment Rules** - Development configuration`
        },
        {
          url: /.*\.md$/,
          status: 200,
          headers: { 'Content-Type': 'text/markdown; charset=utf-8' },
          body: '# Test Document\n\nThis is a test document for mocking remote HTTP requests.'
        }
      ]
    });

    CLIENT = await startServer({
      args: [
        '--mode-test-url',
        FETCH_MOCK?.fixture?.baseUrl
      ]
    });
  });

  afterAll(async () => {
    if (CLIENT) {
      await CLIENT.close();
    }

    if (FETCH_MOCK) {
      await FETCH_MOCK.cleanup();
    }
  });

  it('should expose expected resources and templates', async () => {
    const resources = await CLIENT.send({ method: 'resources/list' });
    const updatedResources = resources?.result?.resources || [];
    const resourceNames = updatedResources.map((resource: any) => resource.uri).sort();

    const templates = await CLIENT.send({ method: 'resources/templates/list' });
    const updatedTemplates = templates?.result?.resourceTemplates || [];
    const templateNames = updatedTemplates.map((template: any) => template.uriTemplate).sort();

    expect(resourceNames).toContain('patternfly://context');
    expect(templateNames).toContain('patternfly://components/index');
    expect(templateNames).toContain('patternfly://components/meta');
    expect(templateNames).toContain('patternfly://components/index{?version,category}');
    expect(templateNames).toContain('patternfly://docs/index');
    expect(templateNames).toContain('patternfly://docs/meta');
    expect(templateNames).toContain('patternfly://docs/index{?version,category,section}');
    expect(templateNames).toContain('patternfly://docs/{name}{?version,category,section}');
    expect(templateNames).toContain('patternfly://schemas/index');
    expect(templateNames).toContain('patternfly://schemas/meta');
    expect(templateNames).toContain('patternfly://schemas/index{?version,category}');
    expect(templateNames).toContain('patternfly://schemas/{name}{?version,category}');
  });

  it.each([
    {
      description: 'patternfly-components-meta',
      uri: 'patternfly://components/meta',
      expected: 'PatternFly Components Index Metadata'
    },
    {
      description: 'patternfly-docs-meta',
      uri: 'patternfly://docs/meta',
      expected: 'PatternFly Documentation Index Metadata'
    },
    {
      description: 'patternfly-schemas-meta',
      uri: 'patternfly://schemas/meta',
      expected: 'PatternFly Component Schemas Index Metadata'
    }
  ])('should read meta resources, $description', async ({ uri, expected }) => {
    const response = await CLIENT.send({
      method: 'resources/read',
      params: { uri }
    });
    const content = response?.result.contents[0];

    expect(content.uri).toBe(uri);
    expect(content.text).toContain(expected);
    expect(content).toMatchSnapshot();
  });

  it('should read the patternfly-context resource', async () => {
    const response = await CLIENT.send({
      method: 'resources/read',
      params: { uri: 'patternfly://context' }
    });
    const content = response?.result.contents[0];

    expect(content.text).toContain('PatternFly is an open-source design system');
    expect(content.mimeType).toBe('text/markdown');
  });

  it('should read the patternfly-docs-index with query params', async () => {
    const uri = 'patternfly://docs/index?version=v6&category=accessibility&section=components';
    const response = await CLIENT.send({
      method: 'resources/read',
      params: { uri }
    });
    const content = response?.result.contents[0];

    expect(content.uri).toBe(uri);
    expect(content.text).toContain('Documentation Index');
  });

  it('should read a doc through a template', async () => {
    const uri = 'patternfly://docs/button?version=v6&category=react&section=components';
    const response = await CLIENT.send({
      method: 'resources/read',
      params: { uri }
    });
    const content = response?.result.contents[0];

    expect(content.uri).toBe('patternfly://docs/7cce81cfe170d31e350059128f17a752fa9de93c');
    expect(content.text).toContain('This is a test document for mocking remote HTTP requests');
  });

  it('should read the patternfly-schemas-index', async () => {
    const uri = 'patternfly://schemas/index?version=v6&category=react';
    const response = await CLIENT.send({
      method: 'resources/read',
      params: { uri }
    });
    const content = response?.result.contents[0];

    expect(content.uri).toBe(uri);
    expect(content.text).toContain('PatternFly Component JSON Schemas Index');
  });
});

describe('Logging', () => {
  it.each([
    {
      description: 'default',
      args: []
    },
    {
      description: 'with log level filtering',
      args: ['--log-level', 'warn']
    },
    {
      description: 'with mcp protocol',
      args: ['--log-protocol']
    },
    {
      description: 'with experimental flag set',
      args: ['--experimental-context-management']
    }
  ])('should allow setting logging options, $description', async ({ args }) => {
    const serverArgs = [...args];
    const CLIENT = await startServer({ args: serverArgs });

    expect(CLIENT.logs()).toMatchSnapshot();

    await CLIENT.stop();
  });
});

describe('Debug logging timeline', () => {
  let CLIENT: StdioTransportClient;
  let logs: string[] = [];

  beforeAll(async () => {
    CLIENT = await startServer({
      args: ['--log-stderr', '--log-level', 'debug']
    });
    logs = CLIENT.logs();
  });

  afterAll(async () => {
    if (CLIENT) {
      await CLIENT.stop();
    }
  });

  it.each([
    {
      name: 'server lifecycle',
      sequence: [
        'Server memo:',
        'Reviewing registration for 4 collections.',
        'Skipping tool registration:'
      ]
    },
    {
      name: 'patternfly-docs collection',
      sequence: [
        'Running collection "patternfly-docs"',
        'Merging collection patternfly-docs records.',
        'Storing server collection patternfly-docs records.',
        'Settled collection: patternfly-docs'
      ]
    },
    {
      name: 'patternfly-component-schemas collection',
      sequence: [
        'Running collection "patternfly-component-schemas"',
        'Merging collection patternfly-component-schemas records.',
        'Storing server collection patternfly-component-schemas records.',
        'Settled collection: patternfly-component-schemas'
      ]
    },
    {
      name: 'patternfly-api collection',
      sequence: [
        'Running collection "patternfly-api"',
        'Merging collection patternfly-api records.',
        'Storing server collection patternfly-api records.',
        'Settled collection: patternfly-api'
      ]
    },
    {
      name: 'ai-handbook collection',
      sequence: [
        'Running collection "ai-handbook"',
        'Failed to load https://raw.githubusercontent.com',
        'Merging collection ai-handbook records.',
        'Storing server collection ai-handbook records.',
        'Settled collection: ai-handbook'
      ]
    }
  ])('should follow sequence: $name', ({ sequence }) => {
    let lastIndex = -1;

    for (const item of sequence) {
      const nextIndex = logs.findIndex((log, index) =>
        index > lastIndex && log.includes(item));

      expect(nextIndex).toBeGreaterThan(lastIndex);
      lastIndex = nextIndex;
    }
  });
});

describe('Tools', () => {
  let CLIENT: StdioTransportClient;

  beforeEach(async () => {
    const echoBasicFileUrl = pathToFileURL(resolve(process.cwd(), 'tests/e2e/__fixtures__/tool.echoBasic.js')).href;
    const echoBasicErrorFileUrl = pathToFileURL(resolve(process.cwd(), 'tests/e2e/__fixtures__/tool.echoBasicError.js')).href;
    const echoToolHelperFileUrl = pathToFileURL(resolve(process.cwd(), 'tests/e2e/__fixtures__/tool.echoToolHelper.js')).href;

    CLIENT = await startServer({
      args: [
        '--log-stderr',
        '--plugin-isolation',
        'strict',
        '--tool',
        echoBasicFileUrl,
        '--tool',
        echoBasicErrorFileUrl,
        '--tool',
        echoToolHelperFileUrl
      ]
    });
  });

  afterEach(async () => CLIENT.stop());

  it('should access new tools', async () => {
    const req = {
      method: 'tools/list',
      params: {}
    };

    const resp = await CLIENT.send(req);
    const names = (resp?.result?.tools || []).map((tool: any) => tool.name);

    expect(CLIENT.logs().join(',')).toContain('Registered tool: echo_basic_tool');
    expect(names).toContain('echo_basic_tool');

    expect(CLIENT.logs().join(',')).toContain('No usable tool creators found from module.');

    expect(CLIENT.logs().join(',')).toContain('Registered tool: echo_createMcp_tool');
    expect(names).toContain('echo_createMcp_tool');
  });

  it.each([
    {
      description: 'echo basic tool',
      name: 'echo_basic_tool',
      args: { type: 'echo', lorem: 'ipsum', dolor: 'sit amet' }
    },
    {
      description: 'echo create MCP tool',
      name: 'echo_createMcp_tool',
      args: { type: 'echo', lorem: 'ipsum', dolor: 'sit amet' }
    }
  ])('should interact with a tool, $description', async ({ name, args }) => {
    const req = {
      method: 'tools/call',
      params: {
        name,
        arguments: args
      }
    };

    const resp: any = await CLIENT.send(req);

    expect(resp.result).toMatchSnapshot();
    expect(resp.result.isError).toBeUndefined();
  });
});

describe('token-saver mode', () => {
  let CLIENT: StdioTransportClient;

  beforeAll(async () => {
    CLIENT = await startServer({
      args: ['--experimental-context-management']
    });
  });

  afterAll(async () => {
    if (CLIENT) {
      await CLIENT.close();
    }
  });

  it('should only expose searchPatternFly tool', async () => {
    const response = await CLIENT.send({
      method: 'tools/list',
      params: {}
    });
    const tools = response?.result?.tools || [];
    const toolNames = tools.map((tool: any) => tool.name);

    expect(toolNames).toEqual(['searchPatternFly']);
  });

  it('should return McpResource links from searchPatternFly', async () => {
    const response = await CLIENT.send({
      method: 'tools/call',
      params: {
        name: 'searchPatternFly',
        arguments: {
          query: 'Button'
        }
      }
    });

    const [summary, ...resources] = response?.result?.content || [];

    expect(summary.type).toBe('text');

    resources.forEach((item: any) => {
      expect(item.type).toBe('resource_link');
      expect(item.uri).toMatch(/^patternfly:\/\/(docs|schemas)\//);
    });

    const link = resources.find((item: any) => item.uri.startsWith('patternfly://docs/') && !item.name.includes('Collection'));

    expect(link).toBeDefined();

    // Verify we can read the resource using the discovered ID
    const readResponse = await CLIENT.send({
      method: 'resources/read',
      params: { uri: link.uri }
    });

    expect(readResponse.result.contents[0].text).toBeDefined();
    expect(readResponse.result.contents[0].uri).toBe(link.uri);
  });
});
