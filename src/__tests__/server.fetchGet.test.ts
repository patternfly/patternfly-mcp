import { ReadableStream } from 'node:stream/web';
import { fetchGet } from '../server.fetchGet';
import { FetchError } from '../server.fetch';
import { getOptions } from '../options.context';

describe('fetchGet', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    global.fetch = jest.fn();
  });

  it('should attempt to fetch a URL', async () => {
    const mockResponse = {
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: {
        get: (name: string) => {
          if (name === 'content-type') {
            return 'text/plain';
          }

          return null;
        }
      },
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('fetched content'));
          controller.close();
        }
      })
    };

    (global.fetch as jest.Mock).mockResolvedValue(mockResponse);

    const result = await fetchGet('https://patternfly.org/doc.md');

    expect(global.fetch).toHaveBeenCalledWith(
      'https://patternfly.org/doc.md',
      expect.objectContaining({
        method: 'GET'
      })
    );
    expect(result).toMatchObject({ data: 'fetched content' });
  });

  it('should handle non-OK responses', async () => {
    const mockResponse = {
      ok: false,
      status: 404,
      statusText: 'Not Found',
      headers: {
        get: () => null
      }
    };

    (global.fetch as jest.Mock).mockResolvedValue(mockResponse);

    await expect(fetchGet('https://patternfly.org/missing.md'))
      .rejects
      .toThrow('404 Not Found');
  });

  it('should throw a FetchError when response type is binary', async () => {
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: {
        get: (name: string) => (name === 'content-type' ? 'image/png' : null)
      },
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
          controller.close();
        }
      })
    });

    const options = getOptions();

    await expect(
      fetchGet('https://patternfly.org/image.png', undefined, {
        ...options,
        xhrFetch: {
          ...options.xhrFetch,
          allowBinary: true
        }
      })
    ).rejects.toThrow(new FetchError({ message: 'Cannot return binary content (https://patternfly.org/image.png).' }));
  });

  it('should have memo property', () => {
    expect(fetchGet.memo).toBeDefined();
  });
});
