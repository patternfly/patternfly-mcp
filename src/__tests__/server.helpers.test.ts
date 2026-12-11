import {
  buildSearchString,
  cancelFunction,
  createError,
  freezeObject,
  generateHash,
  hashCode,
  isAsync,
  isDeepEqual,
  isPlainObject,
  isPromise,
  isReferenceLike,
  isShaHexLike,
  isUrl,
  isUrlObject,
  isPath,
  isWhitelistedUrl,
  listAllCombinations,
  listIncrementalCombinations,
  mergeObjects,
  parseUrl,
  portValid,
  splitUri,
  stringJoin,
  timeoutFunction,
  isBase64Like
} from '../server.helpers';

describe('buildSearchString', () => {
  it.each([
    {
      description: 'basic',
      values: {
        lorem: 'ipsum'
      },
      expected: 'lorem=ipsum'
    },
    {
      description: 'with prefix',
      values: {
        lorem: 'ipsum'
      },
      options: {
        prefix: true
      },
      expected: '?lorem=ipsum'
    },
    {
      description: 'null, undefined, and with prefix',
      values: {
        lorem: 'ipsum',
        dolor: undefined,
        ipsum: null,
        amet: 'dolor'
      },
      options: {
        prefix: true
      },
      expected: '?amet=dolor&lorem=ipsum'
    },
    {
      description: 'basic encoding',
      values: {
        lorem: 'ipsum dolor'
      },
      expected: 'lorem=ipsum+dolor'
    },
    {
      description: 'prefix with base that has query',
      values: {
        lorem: 'ipsum'
      },
      options: {
        prefix: true,
        base: 'patternfly://docs?version=1'
      },
      expected: '&lorem=ipsum'
    }
  ])('should build a search string, $description', ({ values, options, expected }) => {
    expect(buildSearchString(values, options || {})).toBe(expected);
  });
});

describe('createError', () => {
  it.each([
    {
      description: 'use an explicit message and metadata',
      message: 'Custom error message',
      metadata: { code: 404, details: 'Not found' },
      expectedMessage: 'Custom error message',
      expectedMetadata: { code: 404, details: 'Not found' }
    },
    {
      description: 'use an Error object as message',
      message: new Error('Original error message'),
      metadata: { path: '/tmp' },
      expectedMessage: 'Original error message',
      expectedMetadata: { path: '/tmp' }
    },
    {
      description: 'use cause message when message is undefined',
      message: undefined,
      options: { cause: new Error('Cause error') },
      metadata: { retry: true },
      expectedMessage: 'Cause error',
      expectedMetadata: { retry: true }
    },
    {
      description: 'use fallback message when nothing else is provided',
      message: undefined,
      metadata: {},
      expectedMessage: 'An error occurred',
      expectedMetadata: {}
    }
  ])('should create an error, $description', ({ message, options, metadata, expectedMessage, expectedMetadata }: any) => {
    const err = createError(message, options || {}, metadata);

    expect(err).toBeInstanceOf(Error);
    expect(err.message).toBe(expectedMessage);
    Object.entries(expectedMetadata).forEach(([key, value]) => {
      expect((err as any)[key]).toBe(value);
    });
    expect(err.cause).toBe(options?.cause);
  });
});

describe('freezeObject', () => {
  it.each([
    {
      description: 'null',
      obj: null
    },
    {
      description: 'undefined',
      obj: undefined
    },
    {
      description: 'plain object',
      obj: { lorem: 'ipsum' }
    },
    {
      description: 'array',
      obj: [1, 2, 3]
    },
    {
      description: 'number',
      obj: 1
    },
    {
      description: 'string',
      obj: 'lorem ipsum'
    },
    {
      description: 'boolean',
      obj: true
    },
    {
      description: 'function',
      obj: () => 'lorem ipsum'
    },
    {
      description: 'symbol',
      obj: Symbol('lorem ipsum')
    },
    {
      description: 'error',
      obj: new Error('lorem ipsum')
    },
    {
      description: 'date',
      obj: new Date('2023-01-01')
    },
    {
      description: 'regex',
      obj: /lorem/g
    },
    {
      description: 'map',
      obj: new Map([['lorem', 1], ['ipsum', 2]])
    },
    {
      description: 'set',
      obj: new Set([1, 2, 3])
    }
  ])('should freeze an object, $description', ({ obj, outcome = true }: any = {}) => {
    expect(Object.isFrozen(freezeObject(obj))).toBe(outcome);
  });
});

describe('generateHash', () => {
  it.each([
    {
      description: 'null',
      value: null,
      comparisonValue: undefined,
      expectedComparison: false,
      expectedUndefined: false
    },
    {
      description: 'undefined',
      value: undefined,
      comparisonValue: null,
      expectedComparison: false,
      expectedUndefined: true
    },
    {
      description: 'string',
      value: 'lorem ipsum',
      comparisonValue: 'ipsum lorem',
      expectedComparison: false,
      expectedUndefined: false
    },
    {
      description: 'number, int',
      value: 200,
      comparisonValue: 200.000006,
      expectedComparison: false,
      expectedUndefined: false
    },
    {
      description: 'number, float',
      value: 200.000006,
      comparisonValue: 200,
      expectedComparison: false,
      expectedUndefined: false
    },
    {
      description: 'number, NaN',
      value: NaN,
      comparisonValue: null,
      expectedComparison: false,
      expectedUndefined: false
    },
    {
      description: 'number, Infinity',
      value: Infinity,
      comparisonValue: null,
      expectedComparison: false,
      expectedUndefined: false
    },
    {
      description: 'number, negative Infinity',
      value: -Infinity,
      comparisonValue: null,
      expectedComparison: false,
      expectedUndefined: false
    },
    {
      description: 'number, negative zero',
      value: -0,
      comparisonValue: 0,
      expectedComparison: false,
      expectedUndefined: false
    },
    {
      description: 'number, negative zero inside array',
      value: [-0],
      comparisonValue: [0],
      expectedComparison: false,
      expectedUndefined: false
    },
    {
      description: 'boolean',
      value: true,
      comparisonValue: false,
      expectedComparison: false,
      expectedUndefined: false
    },
    {
      description: 'bigint',
      value: BigInt(200),
      comparisonValue: BigInt(201),
      expectedComparison: false,
      expectedUndefined: false
    },
    {
      description: 'function',
      value: () => 'lorem ipsum',
      comparisonValue: () => 'ipsum lorem',
      expectedComparison: false,
      expectedUndefined: false
    },
    {
      description: 'symbols, different instances BUT with same string will return the same',
      value: Symbol('lorem ipsum'),
      comparisonValue: Symbol('lorem ipsum'),
      expectedComparison: true,
      expectedUndefined: false
    },
    {
      description: 'symbols, different instances AND with different strings will NOT return the same',
      value: Symbol('lorem ipsum'),
      comparisonValue: Symbol('ipsum lorem'),
      expectedComparison: false,
      expectedUndefined: false
    },
    {
      description: 'array, same order',
      value: [1, 2, 3],
      comparisonValue: [1, 2, 3],
      expectedComparison: true,
      expectedUndefined: false
    },
    {
      description: 'array, reversed order',
      value: [1, 2, 3],
      comparisonValue: [3, 2, 1],
      expectedComparison: false,
      expectedUndefined: false
    },
    {
      description: 'array of objects, same order',
      value: [{ 1: 'lorem' }, { 2: 'ipsum' }],
      comparisonValue: [{ 1: 'lorem' }, { 2: 'ipsum' }],
      expectedComparison: true,
      expectedUndefined: false
    },
    {
      description: 'array of objects, reversed order',
      value: [{ 1: 'lorem' }, { 2: 'ipsum' }],
      comparisonValue: [{ 2: 'ipsum' }, { 1: 'lorem' }],
      expectedComparison: false,
      expectedUndefined: false
    },
    {
      description: 'error',
      value: new Error('lorem ipsum'),
      comparisonValue: new Error('ipsum lorem'),
      expectedComparison: false,
      expectedUndefined: false
    },
    {
      description: 'date',
      value: new Date('2023-01-01'),
      comparisonValue: new Date('2023-01-02'),
      expectedComparison: false,
      expectedUndefined: false
    },
    {
      description: 'regex',
      value: /lorem/g,
      comparisonValue: /ipsum/g,
      expectedComparison: false,
      expectedUndefined: false
    },
    {
      description: 'headers, same entries',
      value: new Headers({ 'Accept-Language': 'en', 'X-Custom': '1' }),
      comparisonValue: new Headers({ 'X-Custom': '1', 'accept-language': 'en' }),
      expectedComparison: true,
      expectedUndefined: false
    },
    {
      description: 'headers, different values',
      value: new Headers({ 'Accept-Language': 'en' }),
      comparisonValue: new Headers({ 'Accept-Language': 'fr' }),
      expectedComparison: false,
      expectedUndefined: false
    },
    {
      description: 'map, same order',
      value: new Map([['lorem', 1], ['ipsum', 2]]),
      comparisonValue: new Map([['lorem', 1], ['ipsum', 2]]),
      expectedComparison: true,
      expectedUndefined: false
    },
    {
      description: 'map, reversed order',
      value: new Map([['lorem', 1], ['ipsum', 2]]),
      comparisonValue: new Map([['ipsum', 2], ['lorem', 1]]),
      expectedComparison: true,
      expectedUndefined: false
    },
    {
      description: 'map with number vs string number',
      value: new Map([[1, 'a']]),
      comparisonValue: new Map([['1', 'a']]),
      expectedComparison: false,
      expectedUndefined: false
    },
    {
      description: 'map of objects, same order',
      value: new Map([['lorem', { 1: 'lorem' }], ['ipsum', { 2: 'ipsum' }]]),
      comparisonValue: new Map([['lorem', { 1: 'lorem' }], ['ipsum', { 2: 'ipsum' }]]),
      expectedComparison: true,
      expectedUndefined: false
    },
    {
      description: 'map of objects, reversed order',
      value: new Map([['lorem', { 1: 'lorem' }], ['ipsum', { 2: 'ipsum' }]]),
      comparisonValue: new Map([['ipsum', { 2: 'ipsum' }], ['lorem', { 1: 'lorem' }]]),
      expectedComparison: true,
      expectedUndefined: false
    },
    {
      description: 'set, same order',
      value: new Set([1, 2, 3]),
      comparisonValue: new Set([1, 2, 3]),
      expectedComparison: true,
      expectedUndefined: false
    },
    {
      description: 'set, reversed order',
      value: new Set([1, 2, 3]),
      comparisonValue: new Set([3, 2, 1]),
      expectedComparison: true,
      expectedUndefined: false
    },
    {
      description: 'set of objects, same order',
      value: new Set([{ 1: 'lorem' }, { 2: 'ipsum' }]),
      comparisonValue: new Set([{ 1: 'lorem' }, { 2: 'ipsum' }]),
      expectedComparison: true,
      expectedUndefined: false
    },
    {
      description: 'set of objects, reversed order',
      value: new Set([{ 1: 'lorem' }, { 2: 'ipsum' }]),
      comparisonValue: new Set([{ 2: 'ipsum' }, { 1: 'lorem' }]),
      expectedComparison: true,
      expectedUndefined: false
    },
    {
      description: 'plain object',
      value: { lorem: 'ipsum' },
      comparisonValue: { dolor: 'sit amet' },
      expectedComparison: false,
      expectedUndefined: false
    },
    {
      description: 'plain object with nested values, same order',
      value: { lorem: 'ipsum', dolor: ['sit', null, undefined, 1, () => 'sit amet'] },
      comparisonValue: { lorem: 'ipsum', dolor: ['sit', null, undefined, 1, () => 'sit amet'] },
      expectedComparison: true,
      expectedUndefined: false
    },
    {
      description: 'plain object with nested values, reversed order',
      value: { lorem: 'ipsum', dolor: ['sit', null, undefined, 1, () => 'sit amet'] },
      comparisonValue: { dolor: ['sit', null, undefined, 1, () => 'sit amet'], lorem: 'ipsum' },
      expectedComparison: true,
      expectedUndefined: false
    },
    {
      description: 'object with symbol properties, same symbol description',
      value: { [Symbol('id')]: 'alpha', lorem: 'ipsum' },
      comparisonValue: { lorem: 'ipsum', [Symbol('id')]: 'alpha' },
      expectedComparison: true,
      expectedUndefined: false
    },
    {
      description: 'object with symbol properties, different symbol description',
      value: { [Symbol('id-1')]: true },
      comparisonValue: { [Symbol('id-2')]: true },
      expectedComparison: false,
      expectedUndefined: false
    },
    {
      description: 'circular reference',
      value: (() => {
        const obj: any = {};

        obj.a = { b: obj };

        return obj;
      })(),
      comparisonValue: (() => {
        const obj: any = {};

        obj.a = { b: obj };

        return obj;
      })(),
      expectedComparison: true,
      expectedUndefined: false
    }
  ])('should generate a consistent hash, $description', ({ value, comparisonValue, expectedComparison, expectedUndefined }) => {
    expect(generateHash(value) === generateHash(undefined)).toBe(expectedUndefined);
    expect(generateHash(value) === generateHash(comparisonValue)).toBe(expectedComparison);
    expect(generateHash(value)).toMatchSnapshot();
  });
});

describe('hashCode', () => {
  it.each([
    {
      description: 'string',
      param: 'lorem ipsum'
    },
    {
      description: 'number',
      param: 200
    },
    {
      description: 'undefined',
      param: undefined
    },
    {
      description: 'null',
      param: null
    },
    {
      description: 'JSON string',
      param: JSON.stringify({ lorem: 'ipsum' })
    }
  ])('should generate a consistent hash code, $description', ({ param }) => {
    expect(hashCode(param)).toBe(hashCode(param));
  });
});

describe('isAsync', () => {
  it.each([
    {
      description: 'Promise.resolve',
      param: Promise.resolve(),
      value: false
    },
    {
      description: 'async function',
      param: async () => {},
      value: true
    },
    {
      description: 'non-promise',
      param: () => 'lorem',
      value: false
    }
  ])('should determine an async function for $description', ({ param, value }) => {
    expect(isAsync(param)).toBe(value);
  });
});

describe('isPromise', () => {
  it.each([
    {
      description: 'Promise.resolve',
      param: Promise.resolve(),
      value: true
    },
    {
      description: 'async function',
      param: async () => {},
      value: true
    },
    {
      description: 'non-promise',
      param: () => 'lorem',
      value: false
    }
  ])('should determine a promise for $description', ({ param, value }) => {
    expect(isPromise(param)).toBe(value);
  });
});

describe('isUrlObject', () => {
  it.each([
    {
      description: 'valid URL object with no protocol restrictions',
      obj: new URL('https://patternfly.org'),
      options: {},
      expected: true
    },
    {
      description: 'valid URL object with matching allowed protocol',
      obj: new URL('patternfly://docs'),
      options: { allowedProtocols: ['patternfly'] },
      expected: true
    },
    {
      description: 'valid URL object with non-matching allowed protocol',
      obj: new URL('http://patternfly.org'),
      options: { allowedProtocols: ['https'] },
      expected: false
    },
    {
      description: 'invalid input (string instead of URL object)',
      obj: 'https://patternfly.org',
      options: {},
      expected: false
    },
    {
      description: 'invalid input, null',
      obj: null,
      options: {},
      expected: false
    },
    {
      description: 'invalid input, undefined',
      obj: undefined,
      options: {},
      expected: false
    },
    {
      description: 'invalid input, empty string',
      obj: ' ',
      options: {},
      expected: false
    }
  ])('should return $expected for $description', ({ obj, options, expected }) => {
    expect(isUrlObject(obj, options)).toBe(expected);
  });
});

describe('isPlainObject', () => {
  it.each([
    {
      description: 'plain object, empty',
      param: {},
      value: true
    },
    {
      description: 'plain object',
      param: { 1: 'lorem', 2: 'ipsum' },
      value: true
    },
    {
      description: 'create object',
      param: Object.create(null),
      value: true
    },
    {
      description: 'array',
      param: [],
      value: false
    },
    {
      description: 'null',
      param: null,
      value: false
    },
    {
      description: 'undefined',
      param: undefined,
      value: false
    },
    {
      description: 'NaN',
      param: NaN,
      value: false
    },
    {
      description: 'function',
      param: () => 'lorem',
      value: false
    },
    {
      description: 'date',
      param: new Date('2023-01-01'),
      value: false
    }
  ])('should determine a plain object for $description', ({ param, value }) => {
    expect(isPlainObject(param)).toBe(value);
  });
});

describe('isDeepEqual', () => {
  it.each([
    {
      description: 'identical primitives',
      value: 'strict',
      compare: 'strict',
      expected: true
    },
    {
      description: 'different primitives',
      value: 'strict',
      compare: 'none',
      expected: false
    },
    {
      description: 'identical plain objects',
      value: { enabled: false, dbPath: ':memory:' },
      compare: { enabled: false, dbPath: ':memory:' },
      expected: true
    },
    {
      description: 'different plain objects',
      value: { enabled: true, dbPath: ':memory:' },
      compare: { enabled: false, dbPath: ':memory:' },
      expected: false
    }
  ])('should compare values deeply, $description', ({ value, compare, expected }) => {
    expect(isDeepEqual(value, compare)).toBe(expected);
  });
});

describe('isReferenceLike', () => {
  it.each([
    {
      description: 'string',
      param: 'lorem',
      value: false
    },
    {
      description: 'number',
      param: 10_0000,
      value: false
    },
    {
      description: 'plain object, empty',
      param: {},
      value: true
    },
    {
      description: 'plain object',
      param: { 1: 'lorem', 2: 'ipsum' },
      value: true
    },
    {
      description: 'create object',
      param: Object.create(null),
      value: true
    },
    {
      description: 'array',
      param: [],
      value: true
    },
    {
      description: 'null',
      param: null,
      value: false
    },
    {
      description: 'undefined',
      param: undefined,
      value: false
    },
    {
      description: 'NaN',
      param: NaN,
      value: false
    },
    {
      description: 'function',
      param: () => 'lorem',
      value: true
    },
    {
      description: 'date',
      param: new Date('2023-01-01'),
      value: true
    },
    {
      description: 'symbol',
      param: Symbol('lorem ipsum'),
      value: false
    },
    {
      description: 'error',
      param: new Error('lorem ipsum'),
      value: true
    },
    {
      description: 'regex',
      param: /lorem/g,
      value: true
    },
    {
      description: 'map',
      param: new Map([['lorem', 1], ['ipsum', 2]]),
      value: true
    },
    {
      description: 'set',
      param: new Set([1, 2, 3]),
      value: true
    }
  ])('should determine a non-primitive for $description', ({ param, value }) => {
    expect(isReferenceLike(param)).toBe(value);
  });
});

describe('isBase64Like', () => {
  it.each([
    {
      description: 'default strict accepts valid padded base64',
      value: 'YWJjZA==',
      expected: true
    },
    {
      description: 'default strict rejects missing padding',
      value: 'YWJjZA',
      expected: false
    },
    {
      description: 'loose valid unpadded base64, match modulo-4',
      value: 'TWFu', // "Man"
      options: { isStrict: false },
      expected: true
    },
    {
      description: 'loose valid unpadded base64, requireSignalChars rejects alpha-only base64',
      value: 'TWFu',
      options: { isStrict: false, requireSignalChars: true },
      expected: false
    },
    {
      description: 'loose valid padded base64 with ==',
      value: 'YWJjZA==', // "abcd"
      options: { isStrict: false },
      expected: true
    },
    {
      description: 'loose missing trailing padding still accepted',
      value: 'YWJjZA', // decodes/re-encodes to YWJjZA==
      options: { isStrict: false },
      expected: true
    },
    {
      description: 'loose trims leading/trailing whitespace',
      value: '  YWJjZA==  ',
      options: { isStrict: false },
      expected: true
    },
    {
      description: 'loose invalid alphabet character',
      value: 'YWJjZA*=',
      options: { isStrict: false },
      expected: false
    },
    {
      description: 'loose invalid padding shape',
      value: 'abcde=',
      options: { isStrict: false },
      expected: false
    },
    {
      description: 'loose too short for configured minLength',
      value: 'TWFu',
      options: { isStrict: false, minLength: 8 },
      expected: false
    },
    {
      description: 'strict valid 4-char unpadded base64, potential false positive',
      value: 'TWFu',
      options: { isStrict: true },
      expected: true
    },
    {
      description: 'strict valid 4-char unpadded base64, potential false positive, requireSignalChars',
      value: 'TWFu',
      options: { isStrict: true, requireSignalChars: true },
      expected: false
    },
    {
      description: 'strict valid padded base64 with ==',
      value: 'YWJjZA==',
      options: { isStrict: true },
      expected: true
    },
    {
      description: 'strict valid padded base64 with ==, requireSignalChars',
      value: 'YWJjZA==',
      options: { isStrict: true, requireSignalChars: true },
      expected: true
    },
    {
      description: 'strict fails modulo-4 length check when padding is missing',
      value: 'YWJjZA', // length 6
      options: { isStrict: true },
      expected: false
    },
    {
      description: 'strict invalid alphabet character',
      value: 'YWJjZA*=',
      options: { isStrict: true },
      expected: false
    },
    {
      description: 'strict too short for configured minLength',
      value: 'TWFu',
      options: { isStrict: true, minLength: 8 },
      expected: false
    },
    {
      description: 'guard loose non-string number',
      value: 1234,
      options: { isStrict: false },
      expected: false
    },
    {
      description: 'guard strict non-string null',
      value: null,
      options: { isStrict: true },
      expected: false
    },
    {
      description: 'strict behavior unchanged when requireSignalChars is false',
      value: 'QUJDREVG',
      options: { isStrict: true, requireSignalChars: false },
      expected: true
    },
    {
      description: 'strict behavior when requireSignalChars is true',
      value: 'QUJDREVG',
      options: { isStrict: true, requireSignalChars: true },
      expected: false
    }
  ])('should confirm a value is base64-like, $description', ({ value, options = {}, expected }) => {
    expect(isBase64Like(value, { minLength: 4, ...options })).toBe(expected);
  });
});

describe('isShaHexLike', () => {
  it.each([
    {
      description: 'lowercase 40-char SHA-1',
      value: '96b45dfa08a88ff87015bf35852ce1bce2085de5',
      expected: true
    },
    {
      description: 'uppercase 40-char SHA-1',
      value: '96B45DFA08A88FF87015BF35852CE1BCE2085DE5',
      expected: true
    },
    {
      description: 'mixed-case 40-char SHA-1 with whitespace',
      value: '  96b45dfa08A88ff87015bf35852ce1bce2085de5  ',
      expected: true
    },
    {
      description: 'valid 8-char SHA prefix',
      value: '96b45dfa',
      expected: true
    },
    {
      description: 'valid 12-char SHA prefix',
      value: '96b45dfa08a8',
      expected: true
    },
    {
      description: 'valid 39-char SHA prefix',
      value: '96b45dfa08a88ff87015bf35852ce1bce2085de',
      expected: true
    },
    {
      description: 'string below default minLength, 7 chars',
      value: '96b45df',
      expected: false
    },
    {
      description: 'string above default maxLength, 41 chars',
      value: '96b45dfa08a88ff87015bf35852ce1bce2085de5a',
      expected: false
    },
    {
      description: 'non-hex characters in string',
      value: '96b45dfa08a88ff87015bf35852ce1bce2085xyz',
      expected: false
    },
    {
      description: 'string with leading non-hex character',
      value: 'g6b45dfa08a88ff87015bf35852ce1bce2085de5',
      expected: false
    },
    {
      description: 'empty string',
      value: '',
      expected: false
    },
    {
      description: 'whitespace string',
      value: '    ',
      expected: false
    },
    {
      description: 'null value',
      value: null,
      expected: false
    },
    {
      description: 'undefined value',
      value: undefined,
      expected: false
    },
    {
      description: 'number value',
      value: 12345678,
      expected: false
    },
    {
      description: 'object value',
      value: { sha: '96b45dfa' },
      expected: false
    },
    {
      description: 'custom minLength matching, short prefix',
      value: '96b4',
      options: { minLength: 4 },
      expected: true
    },
    {
      description: 'custom maxLength rejecting a longer value',
      value: '96b45dfa08a8',
      options: { maxLength: 10 },
      expected: false
    }
  ])('should check if value is SHA hex-like, $description', ({ value, options, expected }) => {
    expect(isShaHexLike(value, options)).toBe(expected);
  });
});

describe('isUrl', () => {
  it.each([
    { description: 'http', url: 'http://example.com' },
    { description: 'https', url: 'https://example.com' },
    { description: 'file', url: 'file:///path/to/file.txt' },
    { description: 'node', url: 'node://path/to/file.txt' },
    { description: 'data', url: 'data:text/plain;base64,1234567890==' }
  ])('should validate $description', ({ url }) => {
    expect(isUrl(url)).toBe(true);
  });

  it.each([
    { description: 'invalid protocol', url: 'ftp://example.com' },
    { description: 'random', url: 'random://example.com' },
    { description: 'null', url: null },
    { description: 'undefined', url: undefined }
  ])('should fail, $description', ({ url }) => {
    expect(isUrl(url as any)).toBe(false);
  });

  it.each([
    { description: 'http allowed, strict', options: { isStrict: true, allowedProtocols: ['http'] }, expected: false },
    { description: 'http allowed, not strict', options: { isStrict: false, allowedProtocols: ['http'] }, expected: true },
    { description: 'ftp allowed, strict', options: { isStrict: true, allowedProtocols: ['ftp'] }, expected: true },
    { description: 'ftp allowed, not strict', options: { isStrict: false, allowedProtocols: ['ftp'] }, expected: true }
  ])('should handle allowedProtocols and strict options, $description', ({ options, expected }) => {
    expect(isUrl('ftp://example.com', options)).toBe(expected);
  });
});

describe('isPath', () => {
  it.each([
    { description: 'absolute path', file: '/path/to/file.txt', expected: true },
    { description: 'absolute path ref no extension', file: '/path/to/another/file', expected: true },
    { description: 'min file extension', file: 'path/to/another/file.sh', options: { isStrict: false }, expected: true },
    { description: 'min file extension', file: 'path/to/another/file.sh', options: { isStrict: true }, expected: false },
    { description: 'potential multiple extensions', file: 'path/to/another/file.test.js', options: { isStrict: false }, expected: true },
    { description: 'potential multiple extensions', file: 'path/to/another/file.test.js', options: { isStrict: true }, expected: false },
    { description: 'current dir ref', file: './path/to/another/file.txt', expected: true },
    { description: 'parent dir ref', file: '../path/to/another/file.txt', expected: true },
    { description: 'file://', file: 'file://path/to/another/file.txt', expected: true },
    { description: 'no file extension or dir ref', file: 'path/to/another/file', options: { isStrict: false }, expected: true },
    { description: 'no file extension or dir ref', file: 'path/to/another/file', options: { isStrict: true }, expected: false },
    { description: 'Windows drive', file: 'C:/path/to/another/file.txt', expected: true },
    { description: 'Windows separator no file extension', file: 'C:\\path\\to\\another\\file', options: { sep: '\\' }, expected: true },
    { description: 'Windows separator file extension', file: 'C:\\path\\to\\another\\file.txt', options: { sep: '\\' }, expected: true }
  ])('should validate $description', ({ file, options, expected }) => {
    expect(isPath(file, { sep: '/', ...options } as any)).toBe(expected);
  });
});

describe('isWhitelistedUrl', () => {
  it.each([
    {
      description: 'exact host match, root path',
      url: 'https://patternfly.org',
      expected: true
    },
    {
      description: 'exact host match, sub path',
      url: 'https://patternfly.org/v6/components/button',
      expected: true
    },
    {
      description: 'subdomain match',
      url: 'https://www.patternfly.org',
      expected: true
    },
    {
      description: 'deeper subdomain match',
      url: 'https://v6.docs.patternfly.org',
      expected: true
    },
    {
      description: 'host match, exact allowed path prefix',
      url: 'https://github.com/patternfly',
      expected: true
    },
    {
      description: 'host match, sub path of allowed prefix',
      url: 'https://github.com/patternfly/patternfly-react',
      expected: true
    },
    {
      description: 'host match, deeper allowed path',
      url: 'https://raw.githubusercontent.com/patternfly/patternfly-mcp/main/README.md',
      expected: true
    },
    {
      description: 'host mismatch',
      url: 'https://example.com',
      expected: false
    },
    {
      description: 'host mismatch, whitelisted host in path',
      url: 'https://example.com/patternfly.org',
      expected: false
    },
    {
      description: 'host match, path mismatch (not a prefix)',
      url: 'https://github.com/other-org/patternfly',
      expected: false
    },
    {
      description: 'host match, path mismatch (different repo)',
      url: 'https://raw.githubusercontent.com/patternfly/other-repo',
      expected: false
    },
    {
      description: 'protocol mismatch (not in allowedProtocols)',
      url: 'http://patternfly.org',
      expected: false
    },
    {
      description: 'case-insensitive host match',
      url: 'https://PATTERNFLY.ORG',
      expected: true
    },
    {
      description: 'case-insensitive path match',
      url: 'https://github.com/PATTERNFLY/README.md',
      expected: true
    },
    {
      description: 'invalid URL string',
      url: 'not-a-url',
      expected: false
    },
    {
      description: 'reject encoded slash in pathname',
      url: 'https://github.com/patternfly%2Fother-repo',
      expected: false
    }
  ])('should confirm if a URL is whitelisted, $description', ({ url, expected }) => {
    const whitelist = [
      'https://patternfly.org',
      'https://github.com/patternfly',
      'https://raw.githubusercontent.com/patternfly/patternfly-mcp'
    ] as any[];

    expect(isWhitelistedUrl(url, whitelist)).toBe(expected);
  });

  it('should support custom allowed protocols', () => {
    const customWhitelist = ['ftp://files.patternfly.org'] as any;
    const result = isWhitelistedUrl(
      'ftp://files.patternfly.org/file.txt',
      customWhitelist,
      { allowedProtocols: ['ftp'] }
    );

    expect(result).toBe(true);
  });

  it('should return false for empty whitelist', () => {
    expect(isWhitelistedUrl('https://patternfly.org', [])).toBe(false);
  });
});

describe('listAllCombinations', () => {
  it.each([
    {
      values: ['a', 'b'],
      expected: [[], ['a'], ['a', 'b'], ['b']]
    },
    {
      values: ['a'],
      expected: [[], ['a']]
    },
    {
      values: [],
      expected: [[]]
    }
  ])('should list all combinations, $values', ({ values, expected }) => {
    const result = listAllCombinations(values);

    // Sequence in `listAllCombinations` may vary, take the simple approach
    expect(result.length).toBe(expected.length);

    expected.forEach(combo => {
      expect(result).toContainEqual(combo);
    });
  });
});

describe('listIncrementalCombinations', () => {
  it.each([
    {
      values: ['a', 'b', 'c'],
      expected: [[], ['a'], ['a', 'b'], ['a', 'b', 'c']]
    },
    {
      values: ['x'],
      expected: [[], ['x']]
    },
    {
      values: [],
      expected: [[]]
    }
  ])('should list incremental combinations, $values', ({ values, expected }) => {
    expect(listIncrementalCombinations(values)).toEqual(expected);
  });
});

describe('mergeObjects', () => {
  it.each([
    {
      description: 'non-objects',
      obj1: 'lorem',
      obj2: 'ipsum'
    },
    {
      description: 'plain object against plain object',
      obj1: {},
      obj2: {}
    },
    {
      description: 'plain object against undefined',
      obj1: {},
      obj2: undefined
    },
    {
      description: 'plain object against null',
      obj1: {},
      obj2: null
    },
    {
      description: 'plain object against array',
      obj1: {},
      obj2: []
    },
    {
      description: 'recursive plain object against recursive plain object',
      obj1: {
        lorem: {
          ipsum: 'lorem',
          sit: ['ipsum'],
          dolor: [
            {
              amet: 'consectetur'
            }
          ],
          amet: {
            consectetur: 'adipiscing',
            elit: {
              sed: 'do'
            }
          },
          adipiscing: {
            consectetur: 'elit'
          },
          elit: {
            sed: 'do'
          }
        }
      },
      obj2: {
        lorem: {
          ipsum: 'dolor',
          sit: ['amet'],
          dolor: ['sit', 'amet'],
          consectetur: () => 'adipiscing',
          amet: {
            elit: {
              dolor: 'magna'
            }
          },
          adipiscing: null,
          elit: {
            sed: undefined
          }
        }
      }
    }
  ])('should merge two objects, $description', ({ obj1, obj2 }) => {
    expect(mergeObjects(obj1 as any, obj2 as any)).toMatchSnapshot();
  });

  it('mergeObjects should ignore prototype pollution keys', () => {
    const merged = mergeObjects({}, { __proto__: { polluted: true } });

    expect((merged as any).polluted).toBeUndefined();
    expect((Object.prototype as any).polluted).toBeUndefined();
  });
});

describe('portValid', () => {
  it.each([
    {
      description: 'valid',
      port: 8080,
      expected: 8080
    },
    {
      description: 'zero',
      port: 0,
      expected: 0
    },
    {
      description: 'upper-range',
      port: 65535,
      expected: 65535
    },
    {
      description: 'out-of-range',
      port: 10_0000,
      expected: undefined
    },
    {
      description: 'out-of-range negative',
      port: -10_0000,
      expected: undefined
    },
    {
      description: 'string',
      port: '9000',
      expected: 9000
    },
    {
      description: 'empty string',
      port: '',
      expected: undefined
    },
    {
      description: 'NaN',
      port: NaN,
      expected: undefined
    },
    {
      description: 'float',
      port: 1.088,
      expected: undefined
    },
    {
      description: 'out-of-range float',
      port: -1.088,
      expected: undefined
    },
    {
      description: 'undefined',
      port: undefined,
      expected: undefined
    },
    {
      description: 'null',
      port: null,
      expected: undefined
    }
  ])('should validate a port, $description', ({ port, expected }) => {
    expect(portValid(port)).toBe(expected);
  });
});

describe('parseUrl', () => {
  it.each([
    {
      description: 'absolute URI without prefix',
      uri: 'patternfly://docs/button?v=1',
      options: { isStrict: false },
      expected: {
        protocol: 'patternfly:',
        hostname: 'docs',
        path: 'button',
        params: { v: '1' }
      }
    },
    {
      description: 'relative URI with prefix',
      uri: 'docs/button',
      options: { prefix: 'patternfly', isStrict: false },
      expected: {
        protocol: 'patternfly:',
        hostname: 'docs',
        path: 'button',
        params: {}
      }
    },
    {
      description: 'absolute URI with ignored prefix',
      uri: 'https://google.com/search?q=test',
      options: { prefix: 'patternfly://' },
      expected: {
        protocol: 'https:',
        hostname: 'google.com',
        path: 'search',
        params: { q: 'test' }
      }
    },
    {
      description: 'invalid URI',
      uri: 'not a uri',
      expected: undefined
    },
    {
      description: 'relative URI without prefix',
      uri: 'docs/button',
      expected: undefined
    },
    {
      description: 'absolute URI without hostname',
      uri: 'patternfly:docs/button',
      options: { isStrict: false },
      expected: {
        protocol: 'patternfly:',
        hostname: '',
        path: 'docs/button',
        params: {}
      }
    },
    {
      description: 'pass through a malformed percent-encoding in absolute URI',
      uri: 'https://patternfly.org/docs/bad%zzpath',
      options: {},
      expected: {
        protocol: 'https:',
        hostname: 'patternfly.org',
        path: 'docs/bad%zzpath',
        params: {}
      }
    },
    {
      description: 'return undefined for malformed percent-encoding in prefixed path',
      uri: 'docs/bad%zzpath',
      options: { prefix: 'patternfly' },
      expected: undefined
    }
  ])('should parse a URI, $description', ({ uri, options, expected }) => {
    expect(parseUrl(uri, options)).toEqual(expected);
  });
});

describe('splitUri', () => {
  it.each([
    {
      uri: 'patternfly://docs{?category,section}',
      expected: { base: 'patternfly://docs', search: ['category', 'section'] }
    },
    {
      uri: 'patternfly://docs{#anchor}{?version}',
      expected: { base: 'patternfly://docs', search: ['version'] }
    },
    {
      uri: 'patternfly://docs',
      expected: { base: 'patternfly://docs', search: undefined }
    },
    {
      uri: '',
      expected: { base: '', search: undefined }
    }
  ])('should split URI, $uri', ({ uri, expected }) => {
    expect(splitUri(uri)).toEqual(expected);
  });
});

describe('stringJoin', () => {
  it('should have expected properties', () => {
    expect(stringJoin.basic).toBeDefined();
    expect(stringJoin.newline).toBeDefined();
    expect(stringJoin.filtered).toBeDefined();
    expect(stringJoin.newlineFiltered).toBeDefined();
  });

  it.each([
    {
      description: 'default',
      args: ['lorem', 'ipsum', 0, 1, 2, 3, true, false, null, undefined],
      settings: {}
    },
    {
      description: 'newline',
      args: ['lorem', 'ipsum', 0, 1, 2, 3, true, false, null, undefined],
      settings: { sep: '\n' }
    },
    {
      description: 'filtered',
      args: ['lorem', 'ipsum', 0, 1, 2, 3, true, false, null, undefined],
      settings: { filterFalsyValues: true }
    },
    {
      description: 'newline filtered',
      args: ['lorem', 'ipsum', 0, 1, 2, 3, true, false, null, undefined],
      settings: { sep: '\n', filterFalsyValues: true }
    },
    {
      description: 'newline filtered empty',
      args: [false, null, undefined],
      settings: { sep: '\n', filterFalsyValues: true }
    }
  ])('should join values, $description', ({ args, settings }) => {
    expect(stringJoin(args, settings)).toMatchSnapshot();
  });
});

describe('cancelFunction', () => {
  it('should resolve normally when signal is not aborted', async () => {
    const controller = new AbortController();
    const result = await cancelFunction(() => 'success', { signal: controller.signal });

    expect(result).toBe('success');
  });

  it('should reject immediately if signal is already aborted', async () => {
    const controller = new AbortController();

    controller.abort();

    await expect(cancelFunction(() => 'success', { signal: controller.signal })).rejects.toThrow(
      'Call canceled'
    );
  });

  it('should abort in-flight promise when abort() is invoked', async () => {
    const controller = new AbortController();
    const pendingPromise = new Promise(resolve => setTimeout(resolve, 500));
    const cancelPromise = cancelFunction(pendingPromise, { signal: controller.signal });

    controller.abort();

    await expect(cancelPromise).rejects.toThrow('Call canceled');
  });

  it('should resolve or reject without signal', async () => {
    await expect(cancelFunction(() => 'sync-success')).resolves.toBe('sync-success');
    await expect(cancelFunction(async () => 'async-success')).resolves.toBe('async-success');
    await expect(cancelFunction(Promise.resolve('promise-success'))).resolves.toBe('promise-success');
    await expect(cancelFunction(Promise.reject(new Error('fail')))).rejects.toThrow('fail');
  });

  it('should use custom errorMessage or custom error', async () => {
    const controller1 = new AbortController();

    controller1.abort();

    await expect(
      cancelFunction(() => 'success', { signal: controller1.signal, errorMessage: 'Custom cancel message' })
    ).rejects.toThrow('Custom cancel message');

    const customError = new Error('Custom abort error');
    const controller2 = new AbortController();

    controller2.abort();

    await expect(
      cancelFunction(() => 'success', { signal: controller2.signal, error: customError })
    ).rejects.toBe(customError);
  });

  it('should use signal reason if reason is an Error', async () => {
    const controller = new AbortController();
    const reasonError = new Error('Abort reason');

    controller.abort(reasonError);

    await expect(cancelFunction(() => 'success', { signal: controller.signal })).rejects.toBe(reasonError);
  });

  it('should support standalone cancel() method on returned promise without passing signal', async () => {
    const pendingPromise = new Promise(resolve => setTimeout(resolve, 500));
    const cancelable = cancelFunction(pendingPromise);

    expect(typeof cancelable.cancel).toBe('function');

    cancelable.cancel();

    await expect(cancelable).rejects.toThrow('Call canceled');
  });

  it('should support standalone cancel() with custom reason on returned promise', async () => {
    const pendingPromise = new Promise(resolve => setTimeout(resolve, 500));
    const cancelable = cancelFunction(pendingPromise);
    const customError = new Error('Custom standalone abort');

    cancelable.cancel(customError);

    await expect(cancelable).rejects.toBe(customError);
  });

  it('should allow cancel() when an external signal was also provided', async () => {
    const controller = new AbortController();
    const pendingPromise = new Promise(resolve => setTimeout(resolve, 500));
    const cancelable = cancelFunction(pendingPromise, { signal: controller.signal });

    cancelable.cancel();

    await expect(cancelable).rejects.toThrow('Call canceled');
  });
});

describe('timeoutFunction', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it.each([
    {
      description: 'non-promise',
      func: () => 'lorem ipsum',
      expected: 'lorem ipsum'
    },
    {
      description: 'async function',
      func: async () => 'dolor sit',
      expected: 'dolor sit'
    },
    {
      description: 'promise',
      func: Promise.resolve('lorem ipsum'),
      expected: 'lorem ipsum'
    },
    {
      description: 'returned async promise',
      func: async () => Promise.resolve('dolor ipsum'),
      expected: 'dolor ipsum'
    },
    {
      description: 'returned promise',
      func: () => Promise.resolve('lorem amet'),
      expected: 'lorem amet'
    }
  ])('should timeout a function, $description', async ({ func, expected }) => {
    await expect(timeoutFunction(func)).resolves.toBe(expected);
  });

  it.each([
    {
      description: 'promise',
      func: Promise.reject(new Error('lorem ipsum')),
      expected: 'lorem ipsum'
    },
    {
      description: 'returned async promise',
      func: async () => Promise.reject(new Error('dolor ipsum')),
      expected: 'dolor ipsum'
    },
    {
      description: 'returned promise',
      func: () => Promise.reject(new Error('lorem amet')),
      expected: 'lorem amet'
    }
  ])('should timeout a function, $description', async ({ func, expected }) => {
    await expect(timeoutFunction(func)).rejects.toThrow(expected);
  });
});
