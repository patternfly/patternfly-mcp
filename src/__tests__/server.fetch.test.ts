import { Readable } from 'node:stream';
import { ReadableStream } from 'node:stream/web';
import {
  decodeStream,
  isJsonMime,
  isBinaryMime,
  isTextMime,
  normalizeMime,
  parsePayload,
  preflight,
  setFetch,
  FetchError,
  setFetchMemo
} from '../server.fetch';
import { getDbOptions, getOptions } from '../options.context';
import { createDb } from '../db';
import * as serverCaching from '../server.caching';
import { log } from '../logger';

describe('MIME helpers', () => {
  it('normalizeMime should normalize and strip parameters', () => {
    expect(normalizeMime('text/HTML')).toBe('text/html');
    expect(normalizeMime('application/json; charset=utf-8')).toBe('application/json');
    expect(normalizeMime('  application/JSON  ')).toBe('application/json');
  });

  it('isBinaryMime should exist', () => expect(isBinaryMime).toBeDefined());

  it('isJsonMime should identify JSON types', () => {
    expect(isJsonMime('application/json')).toBe(true);
    expect(isJsonMime('application/ld+json')).toBe(true);
    expect(isJsonMime('text/plain')).toBe(false);
  });

  it('isTextMime should identify text-like types', () => {
    expect(isTextMime('text/plain')).toBe(true);
    expect(isTextMime('application/javascript')).toBe(true);
    expect(isTextMime('image/svg+xml')).toBe(true);
    expect(isTextMime('application/octet-stream')).toBe(true); // Treated as text for decoding
    expect(isTextMime('image/png')).toBe(false);
  });
});

describe('decodeStream', () => {
  it('should decode multi-byte characters split across chunks', async () => {
    const emoji = '🤖'; // 4 bytes: F0 9F A4 96
    const bytes = Buffer.from(emoji);
    const stream = Readable.from([bytes.slice(0, 2), bytes.slice(2)]) as any;

    const result = await decodeStream({
      stream,
      mimeType: 'text/plain',
      maxSizeBytes: 100,
      onProgress: () => {}
    });

    expect(result).toEqual({ kind: 'text', text: emoji });
  });

  it('should enforce maxSizeBytes during streaming', async () => {
    const stream = Readable.from([Buffer.from('12345'), Buffer.from('67890')]) as any;

    await expect(decodeStream({
      stream,
      mimeType: 'text/plain',
      maxSizeBytes: 5,
      onProgress: () => {}
    })).rejects.toThrow('Size exceeded maximum limit');
  });

  it('should report progress correctly', async () => {
    const stream = Readable.from([Buffer.from('abc'), Buffer.from('def')]) as any;
    const onProgress = jest.fn();

    await decodeStream({
      stream,
      mimeType: 'text/plain',
      totalSize: 6,
      maxSizeBytes: 100,
      onProgress
    });

    expect(onProgress).toHaveBeenCalledWith(3, 50);
    expect(onProgress).toHaveBeenCalledWith(6, 100);
  });
});

describe('FetchError', () => {
  it.each([
    {
      description: 'sanitize an error message',
      options: {
        message: 'Failed to fetch https://patternfly.org/x?private_token=abc123',
        sanitize: true
      },
      expected: {
        message: expect.stringContaining('private_token=%5BREDACTED%5D')
      }
    },
    {
      description: 'not sanitize an error message',
      options: {
        message: 'Failed to fetch https://patternfly.org/x?private_token=abc123',
        sanitize: false
      },
      expected: {
        message: expect.stringContaining('private_token=abc123')
      }
    },
    {
      description: 'sanitize statusText',
      options: {
        message: 'Failed to fetch',
        statusText: 'Unauthorized: private_token=abc123',
        sanitize: true
      },
      expected: {
        statusText: expect.stringContaining('private_token=[REDACTED]')
      }
    },
    {
      description: 'sanitize statusText with api_key and token',
      options: {
        message: 'Failed to fetch',
        statusText: 'Unauthorized: api_key=xyz123 and token=abc456',
        sanitize: true
      },
      expected: {
        statusText: 'Unauthorized: api_key=[REDACTED] and token=[REDACTED]'
      }
    },
    {
      description: 'not sanitize statusText',
      options: {
        message: 'Failed to fetch',
        statusText: 'Unauthorized: private_token=abc123',
        sanitize: false
      },
      expected: {
        statusText: 'Unauthorized: private_token=abc123'
      }
    }
  ])('should $description', ({ options, expected }) => {
    const err = new FetchError(options);

    expect(err).toMatchObject(expected);
  });

  it('should preserve raw cause object identity', () => {
    const cause = new Error('upstream fail private_token=abc123');
    const err = new FetchError({
      message: 'wrapper',
      cause,
      sanitize: true
    });

    expect(err.cause).toBe(cause);
  });
});

describe('parsePayload', () => {
  it('should parse valid JSON', async () => {
    const payload = { kind: 'text' as const, mimeType: 'application/json', text: '{"key": "value"}' };
    const result = await parsePayload(payload);

    expect(result).toEqual({ type: 'json', data: { key: 'value' } });
  });

  it('should throw FetchError for malformed JSON', async () => {
    const payload = { kind: 'text' as const, mimeType: 'application/json', text: '{invalid}' };

    await expect(parsePayload(payload)).rejects.toThrow('Invalid JSON payload');
  });

  it('should handle binary data when allowed', async () => {
    const payload = { kind: 'bytes' as const, mimeType: 'image/png', chunks: [new Uint8Array([0, 1])] };
    const options = { xhrFetch: { allowBinary: true } } as any;
    const result = await parsePayload(payload, options);

    expect(result.type).toBe('binary');
    expect(result.data).toBeInstanceOf(Blob);
  });
});

describe('preflight', () => {
  it('should return info on successful HEAD request', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      headers: new Map([
        ['content-length', '500'],
        ['content-type', 'application/json']
      ])
    });

    const result = await preflight('https://example.com', new AbortController().signal);

    expect(result).toEqual({ contentLength: 500, contentType: 'application/json' });
  });

  it('should handle content-length: 0 as missing info', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      headers: new Map([['content-length', '0'], ['content-type', 'text/html']])
    });

    const result = await preflight('https://example.com', new AbortController().signal);

    expect(result).toEqual({ contentType: 'text/html' });
    expect(result?.contentLength).not.toBeDefined();
  });

  it('should return null on 405 Method Not Allowed', async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 405 });
    const result = await preflight('https://example.com', new AbortController().signal);

    expect(result).toBeNull();
  });
});

describe('setFetch', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    global.fetch = jest.fn();
  });

  afterAll(() => {
    jest.restoreAllMocks();
  });

  it('should expose get, cancel, and status functions', () => {
    const res = setFetch();

    expect(res).toHaveProperty('get');
    expect(typeof res.get).toBe('function');
    expect(res).toHaveProperty('cancel');
    expect(typeof res.cancel).toBe('function');
    expect(res).toHaveProperty('status');
    expect(typeof res.status).toBe('function');
  });

  it('should fetch and parse text', async () => {
    const mockResponse = {
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: {
        get: (name: string) => {
          if (name === 'content-length') {
            return '11';
          }

          if (name === 'content-type') {
            return 'text/plain';
          }

          return null;
        }
      },
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('hello '));
          controller.enqueue(new TextEncoder().encode('world'));
          controller.close();
        }
      })
    };

    (global.fetch as jest.Mock).mockResolvedValue(mockResponse);

    const { get, status } = setFetch();
    const result = await get('https://patternfly.org');

    expect(result).toEqual(expect.objectContaining({
      type: 'text',
      status: 200,
      data: 'hello world'
    }));

    expect(status()).toEqual(expect.objectContaining({
      type: 'text',
      phase: 'success',
      progress: 100,
      data: 'hello world'
    }));
  });

  it('should fetch and parse JSON', async () => {
    const mockResponse = {
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: {
        get: (name: string) => {
          if (name === 'content-type') {
            return 'application/json';
          }

          return null;
        }
      },
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"foo": "bar"}'));
          controller.close();
        }
      })
    };

    (global.fetch as jest.Mock).mockResolvedValue(mockResponse);

    const { get } = setFetch();
    const result = await get('https://patternfly.org/data.json');

    expect(result.type).toBe('json');
    expect(result.data).toEqual({ foo: 'bar' });
  });

  it('should use per-instance xhrFetch options while parsing binary data', async () => {
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: {
        get: (name: string) => (name === 'content-type' ? 'image/png' : null)
      },
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array([0, 1]));
          controller.close();
        }
      })
    });

    const options = getOptions();
    const { get } = setFetch({
      ...options,
      xhrFetch: {
        ...options.xhrFetch,
        allowBinary: true,
        sanitizeMessages: false
      }
    });
    const result = await get('https://patternfly.org/image.png');

    expect(result.type).toBe('binary');
    expect(result.data).toBeInstanceOf(Blob);
  });

  it('should reject with FetchError on non-ok response', async () => {
    const mockResponse = {
      ok: false,
      status: 404,
      statusText: 'Not Found',
      headers: {
        get: () => null
      }
    };

    (global.fetch as jest.Mock).mockResolvedValue(mockResponse);

    const { get, status } = setFetch();
    const { phase: prePhase } = status() as any;

    expect(prePhase).toBe('idle');

    await expect(get('https://patternfly.org/404')).rejects.toThrow(FetchError);

    const { phase: postPhase } = status() as any;

    expect(postPhase).toBe('error');
  });

  it.each([
    {
      description: 'sanitize URL and statusText secrets',
      url: 'https://patternfly.org/secure?private_token=abc123&view=full',
      statusText: 'Unauthorized: access_token=secret123',
      expected: {
        message: expect.stringContaining('private_token=%5BREDACTED%5D'),
        statusText: expect.stringContaining('access_token=[REDACTED]')
      },
      unexpected: ['private_token=abc123', 'access_token=secret123']
    },
    {
      description: 'preserve the status delimiter after sanitizing a request URL',
      url: 'https://patternfly.org/secure?access_token=abc123&view=full',
      statusText: 'Unauthorized',
      expected: {
        message: expect.stringContaining('https://patternfly.org/secure?access_token=%5BREDACTED%5D&view=full: 401 Unauthorized'),
        statusText: expect.stringContaining('Unauthorized')
      },
      unexpected: ['access_token=abc123']
    },
    {
      description: 'sanitize a URL secret in statusText with a parenthesis in its path',
      url: 'https://patternfly.org/start',
      statusText: 'Unauthorized: https://patternfly.org/a)path?token=abc123',
      expected: {
        message: expect.stringContaining('https://patternfly.org/a)path?token=%5BREDACTED%5D'),
        statusText: expect.stringContaining('https://patternfly.org/a)path?token=%5BREDACTED%5D')
      },
      unexpected: ['token=abc123']
    }
  ])('should $description for a non-ok response', async ({ url, statusText, expected, unexpected }) => {
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: false,
      status: 401,
      statusText,
      headers: {
        get: () => null
      }
    });

    const { get } = setFetch();
    const error = await get(url).catch(reason => reason);

    expect(error).toMatchObject(expected);

    unexpected.forEach(value => {
      expect(error).toMatchObject({
        message: expect.not.stringContaining(value),
        statusText: expect.not.stringContaining(value)
      });
    });
  });

  it('should check content-length against maxSizeBytes', async () => {
    const mockResponse = {
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: {
        get: (name: string) => (name === 'content-length' ? '1000' : null)
      }
    };

    (global.fetch as jest.Mock).mockResolvedValue(mockResponse);

    const options = {
      ...getOptions(),
      xhrFetch: { allowBinary: false, maxSizeBytes: 500, timeoutMs: 1000, preflightHead: false }
    };

    const { get, status } = setFetch(options as any);

    await expect(get('https://patternfly.org')).rejects.toThrow('File blocked: exceeds 500 bytes.');

    expect((status() as any).phase).toBe('error');
  });

  it('should reject redirected URLs that are not allowlisted', async () => {
    const mockResponse = {
      ok: true,
      url: 'https://untrusted.com/data',
      body: { cancel: jest.fn().mockResolvedValue(undefined) },
      headers: new Map()
    };

    (global.fetch as jest.Mock).mockResolvedValue(mockResponse);

    const { get } = setFetch();

    await expect(get('https://patternfly.org/redirect')).rejects.toThrow('must be within the whitelisted URLs');
    expect(mockResponse.body.cancel).toHaveBeenCalled();
  });

  it('should sanitize secrets in pre-request allowlist errors', async () => {
    const options = {
      ...getOptions(),
      whitelist: {
        urls: ['https://allowed.patternfly.org']
      }
    };
    const { get } = setFetch(options as any);

    await expect(get('https://blocked.patternfly.org/path?private_token=abc123')).rejects.toMatchObject({
      message: expect.stringContaining('private_token=%5BREDACTED%5D')
    });

    await expect(get('https://blocked.patternfly.org/path?private_token=abc123')).rejects.toMatchObject({
      message: expect.not.stringContaining('private_token=abc123')
    });
  });

  it('should sanitize secrets in post-redirect allowlist errors', async () => {
    const options = {
      ...getOptions(),
      whitelist: {
        urls: ['https://www.patternfly.org']
      }
    };

    const mockResponse = {
      ok: true,
      status: 200,
      statusText: 'OK',
      url: 'https://error.patternfly.org/landing?access_token=secret123',
      headers: { get: () => 'text/plain' },
      body: new ReadableStream({ start(controller) { controller.close(); } })
    };

    (global.fetch as jest.Mock).mockResolvedValue(mockResponse);
    const { get } = setFetch(options as any);

    // Leverage an allowlist url to check post-redirect
    await expect(get('https://www.patternfly.org/start')).rejects.toMatchObject({
      message: expect.stringContaining('access_token=%5BREDACTED%5D')
    });

    await expect(get('https://www.patternfly.org/start')).rejects.toMatchObject({
      message: expect.not.stringContaining('access_token=secret123')
    });
  });

  it('should reject concurrent requests while one fetch is in-flight', async () => {
    (global.fetch as jest.Mock).mockReturnValue(new Promise(() => {})); // Hang
    const { get } = setFetch();

    get('https://patternfly.org/a', { headers: { 'Accept-Language': 'en' } });

    await expect(get('https://patternfly.org/b')).rejects.toThrow('Fetch already in progress');
    await expect(get('https://patternfly.org/a', { headers: { 'Accept-Language': 'en' } })).rejects.toThrow(
      'Fetch already in progress'
    );
    await expect(
      get('https://patternfly.org/a', { headers: { 'Accept-Language': 'fr' } })
    ).rejects.toThrow('Fetch already in progress');
    await expect(
      get('https://patternfly.org/a', { headers: new Headers({ 'Accept-Language': 'fr' }) })
    ).rejects.toThrow('Fetch already in progress');

    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it('should allow retry after failure and reject concurrent requests while retry is in-flight', async () => {
    let rejectFirst: (err: unknown) => void = () => {};

    (global.fetch as jest.Mock)
      .mockImplementationOnce(() => new Promise((_, reject) => {
        rejectFirst = reject;
      }))
      .mockImplementationOnce(() => new Promise(() => {})); // Second attempt hangs in-flight

    const { get } = setFetch();

    const firstAttempt = get('https://patternfly.org/retry');

    rejectFirst(new Error('network failure'));

    await expect(firstAttempt).rejects.toThrow('network failure');

    const retryAttempt = get('https://patternfly.org/retry');

    await expect(get('https://patternfly.org/other')).rejects.toThrow('Fetch already in progress');
    await expect(get('https://patternfly.org/retry')).rejects.toThrow('Fetch already in progress');
    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(retryAttempt).toBeDefined();
  });

  it('should handle cancel properly', async () => {
    let rejectPull: (reason: any) => void = () => {};
    const mockCancel = jest.fn();

    const stream = new ReadableStream({
      pull() {
        return new Promise((_, reject) => {
          rejectPull = reject;
        });
      },
      cancel(reason) {
        mockCancel(reason);
        rejectPull(reason);
      }
    });

    const mockResponse = {
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: {
        get: () => null
      },
      body: stream
    };

    (global.fetch as jest.Mock).mockResolvedValue(mockResponse);

    const { get, cancel, status } = setFetch();
    const promise = get('https://patternfly.org');

    // Wait for the fetch to start and hit the reader
    await new Promise(resolve => setTimeout(resolve, 10));

    expect((status() as any).phase).toBe('loading');

    cancel();

    await expect(promise).rejects.toMatchObject({ cancelled: true });
    expect((status() as any).phase).toBe('cancelled');
    expect(mockCancel).toHaveBeenCalled();
  });

  it('should handle timeout', async () => {
    jest.useFakeTimers();

    (global.fetch as jest.Mock).mockImplementation((_url, init) => new Promise((_, reject) => {
      if (init?.signal) {
        init.signal.addEventListener('abort', () => {
          reject(init.signal.reason);
        });
      }
    }));

    const options = {
      ...getOptions(),
      xhrFetch: { allowBinary: false, maxSizeBytes: 0, timeoutMs: 100, preflightHead: false }
    };

    const { get, status } = setFetch(options as any);
    const promise = get('https://patternfly.org');

    jest.advanceTimersByTime(150);

    await expect(promise).rejects.toThrow('Timeout');
    expect((status() as any).phase).toBe('error');

    jest.useRealTimers();
  });

  it('should block outbound fetch and log warning in test mode when baseUrl is not configured', async () => {
    const warnSpy = jest.spyOn(log, 'warn').mockImplementation(() => {});

    const options = {
      ...getOptions(),
      mode: 'test',
      modeOptions: {}
    };

    const { get, status } = setFetch(options as any);

    await expect(get('https://patternfly.org')).rejects.toThrow(FetchError);

    expect(warnSpy.mock.calls).toMatchSnapshot('warning');

    expect((status() as any).phase).toBe('error');

    warnSpy.mockRestore();
  });

  it('should preserve the warning URL when message sanitization is disabled', async () => {
    const warnSpy = jest.spyOn(log, 'warn').mockImplementation(() => {});
    const url = 'https://patternfly.org/path?private_token=abc123';
    const options = getOptions();
    const fetchOptions = {
      ...options,
      mode: 'test' as const,
      modeOptions: {},
      xhrFetch: {
        ...options.xhrFetch,
        sanitizeMessages: false
      }
    };
    const { get } = setFetch(fetchOptions as any);

    await expect(get(url)).rejects.toThrow(FetchError);
    expect(warnSpy).toHaveBeenCalledWith(
      `Network access blocked for ${url}: server is in 'test' mode and 'modeOptions.test.baseUrl' is not configured.`,
      `Configure 'modeOptions.test.baseUrl' to allow outbound fetches.`
    );

    warnSpy.mockRestore();
  });

  it('should allow matching fixture URL and reject external URLs in test mode with baseUrl configured', async () => {
    const warnSpy = jest.spyOn(log, 'warn').mockImplementation(() => {});

    const mockResponse = {
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: {
        get: (name: string) => (name === 'content-type' ? 'application/json' : null)
      },
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"mocked": true}'));
          controller.close();
        }
      })
    };

    (global.fetch as jest.Mock).mockResolvedValue(mockResponse);

    const options = {
      ...getOptions(),
      mode: 'test',
      modeOptions: {
        test: {
          baseUrl: 'http://localhost:1234'
        }
      }
    };

    const { get, status } = setFetch(options as any);

    const result = await get('http://localhost:1234/data.json');

    expect(result).toEqual(expect.objectContaining({
      type: 'json',
      status: 200,
      data: { mocked: true }
    }));
    expect((status() as any).phase).toBe('success');
    expect(warnSpy).not.toHaveBeenCalled();

    await expect(get('https://patternfly.org')).rejects.toThrow(FetchError);
    expect(warnSpy).not.toHaveBeenCalled();

    expect((status() as any).phase).toBe('error');

    warnSpy.mockRestore();
  });

  it.each([
    {
      description: 'sanitize unknown errors by default',
      sanitizeMessages: undefined,
      expectedMessage: 'lorem ipsum private_token=[REDACTED]'
    },
    {
      description: 'retain unknown errors when sanitization is disabled',
      sanitizeMessages: false,
      expectedMessage: 'lorem ipsum private_token=abc123'
    }
  ])('should $description', async ({ sanitizeMessages, expectedMessage }) => {
    (global.fetch as jest.Mock).mockRejectedValue(new Error('lorem ipsum private_token=abc123'));
    const options = getOptions();
    const fetchOptions = sanitizeMessages === undefined
      ? undefined
      : {
        ...options,
        xhrFetch: {
          ...options.xhrFetch,
          sanitizeMessages
        }
      };
    const { get } = setFetch(fetchOptions);

    await expect(get('https://patternfly.org/data')).rejects.toMatchObject({
      message: expect.stringContaining(expectedMessage)
    });
  });
});

describe('setFetchMemo', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    createDb.memo.clear();
    setFetchMemo.memo.clear();
  });

  it('should memoize a fetch function with default options and forward args', async () => {
    const memoSpy = jest.spyOn(serverCaching, 'memo');
    const options = getOptions();
    const mockFetchFn = jest.fn(async (url: string, settings?: RequestInit) => ({
      url,
      headers: settings?.headers
    }));

    const memoized = setFetchMemo('fetch_get', mockFetchFn, getDbOptions(), options);

    expect(memoSpy).toHaveBeenCalledWith(
      mockFetchFn,
      {
        ...options.resourceMemoOptions.fetchUrl,
        keyHash: expect.any(Function)
      }
    );

    const resultA = await memoized('https://patternfly.org/memo.txt', {
      headers: { 'X-Custom': '1' }
    });
    const resultB = await memoized('https://patternfly.org/memo.txt', {
      headers: { 'X-Custom': '1' }
    });

    expect(mockFetchFn).toHaveBeenCalledTimes(1);
    expect(mockFetchFn).toHaveBeenCalledWith(
      'https://patternfly.org/memo.txt',
      { headers: { 'X-Custom': '1' } }
    );
    expect(resultA).toBe(resultB);
  });

  it('should minimally differentiate native Headers instances in the memoized response', async () => {
    const mockFetchFn = jest.fn(async (_url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);

      return `lang:${headers.get('accept-language') || 'unknown'}`;
    });

    const memoized = setFetchMemo('fetch_get', mockFetchFn);

    const enResult = await memoized('https://patternfly.org/i18n', {
      headers: new Headers({ 'Accept-Language': 'en' })
    });
    const frResult = await memoized('https://patternfly.org/i18n', {
      headers: new Headers({ 'Accept-Language': 'fr' })
    });

    expect(enResult).toBe('lang:en');
    expect(frResult).toBe('lang:fr');
    expect(mockFetchFn).toHaveBeenCalledTimes(2);
  });

  itSkip(envNodeVersion >= 24)('should use useDb and memoSettledAdapter when cacheDb is enabled', async () => {
    const dbOptions = {
      ...getDbOptions(),
      isCacheDb: true,
      dbPath: ':memory:'
    };

    const mockFetchFn = jest.fn(async (url: string) => `persisted:${url}`);
    const memoized = setFetchMemo('fetch_get', mockFetchFn, dbOptions);

    const firstResult = await memoized('https://patternfly.org/persisted.txt');
    const secondResult = await memoized('https://patternfly.org/persisted.txt');

    expect(firstResult).toBe('persisted:https://patternfly.org/persisted.txt');
    expect(secondResult).toBe('persisted:https://patternfly.org/persisted.txt');
    expect(mockFetchFn).toHaveBeenCalledTimes(1);
  });
});
