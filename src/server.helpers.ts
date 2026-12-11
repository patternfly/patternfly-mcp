import { createHash, type BinaryToTextEncoding } from 'node:crypto';
import { extname, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { type WhitelistUrl } from './options.defaults';

/**
 * Check if a value is a valid port number.
 *
 * @param port - Port number to check.
 * @returns Valid port number, or `undefined` if invalid.
 */
const portValid = (port: unknown) => {
  const toStr = String(port);
  const isFloatLike = toStr.includes('.');
  const parsedPort = Number.parseInt(toStr, 10);

  if (!isFloatLike && Number.isInteger(parsedPort) && parsedPort >= 0 && parsedPort < 65536) {
    return parsedPort;
  }

  return undefined;
};

/**
 * Check if two values are deep strict-equal.
 *
 * @param value - First value to compare
 * @param compare - Second value to compare
 * @returns `true` if `value` and `compare` are deeply equal
 */
const isDeepEqual = (value: unknown, compare: unknown): boolean =>
  isDeepStrictEqual(value, compare);

/**
 * Check if an object is an object
 *
 * @param obj - Object, or otherwise, to check
 * @returns `true` if an object is an object
 */
const isObject = (obj: unknown): obj is Record<string, unknown> =>
  Object.prototype.toString.call(obj) === '[object Object]';

/**
 * Is an object a plain object?
 *
 * @param obj - Object, or otherwise, to check
 * @returns `true` if an object is a "plain object"
 */
const isPlainObject = (obj: unknown): obj is Record<string, unknown> => {
  if (!isObject(obj)) {
    return false;
  }

  const proto = Object.getPrototypeOf(obj);

  return proto === null || proto === Object.prototype;
};

/**
 * Is value reference-like? Exclude null and primitives.
 *
 * @param value
 * @returns - `true` if value is reference-like, object or function.
 */
const isReferenceLike = (value: unknown) =>
  value !== null && (typeof value === 'object' || typeof value === 'function');

/**
 * Merge two objects recursively, then return a new object, deep merge.
 *
 * Only recurses into plain objects. Arrays and non-plain objects are replaced, not merged.
 * Prototype-pollution keys are ignored.
 *
 * @param baseObj - Base object to merge into
 * @param sourceObj - Source object to merge from. Source may be `undefined` or `any` value; `non-plain objects` are ignored, and the
 *     base is returned cloned.
 * @param [options] - Merge options
 * @param [options.allowNullValues] - If `true`, `null` values in `sourceObj` will overwrite `baseObj` values. Default: `true`
 * @param [options.allowUndefinedValues] - If `true`, all undefined values in `sourceObj` will be merged on top of `baseObj`. Default: `false`
 * @returns Deeply merged object of type TBase
 */
const mergeObjects = <TBase extends object>(
  baseObj: TBase,
  sourceObj?: unknown,
  {
    allowNullValues = true,
    allowUndefinedValues = false
  }: { allowNullValues?: boolean; allowUndefinedValues?: boolean } = {}
): TBase => {
  if (!isPlainObject(baseObj) || !isPlainObject(sourceObj)) {
    return structuredClone(baseObj);
  }
  const pollutionKeys = ['__proto__', 'prototype', 'constructor'];
  const result = { ...baseObj } as Record<string, unknown>;
  const src = sourceObj as Record<string, unknown>;

  for (const key in src) {
    if (!pollutionKeys.includes(key) && Object.hasOwn(src, key)) {
      const baseVal = result[key];
      const srcVal = src[key];

      if (!allowNullValues && srcVal === null) {
        continue;
      }

      if (!allowUndefinedValues && typeof srcVal === 'undefined') {
        continue;
      }

      if (isPlainObject(baseVal) && isPlainObject(srcVal)) {
        result[key] = mergeObjects(
          baseVal as object,
          srcVal as object,
          { allowNullValues, allowUndefinedValues }
        );
      } else {
        result[key] = srcVal;
      }
    }
  }

  return result as TBase;
};

/**
 * Freeze an object recursively, deep freeze.
 *
 * @param obj - Object to freeze
 * @param [_seen] - WeakSet of already-seen objects. Default: `new WeakSet<object>()`.
 * @returns Frozen object of type TBase
 */
const freezeObject = <TBase>(obj: TBase, _seen?: WeakSet<object>): TBase => {
  const seen = _seen || new WeakSet<object>();

  const queue: unknown[] = [];
  const setQueue = (val: unknown) => {
    if (val && (typeof val === 'object' || typeof val === 'function')) {
      if (!seen.has(val)) {
        seen.add(val);
        queue.push(val);
      }
    }
  };

  setQueue(obj);

  while (queue.length) {
    const current = queue.pop();

    if (Object.isFrozen(current)) {
      continue;
    }

    if (Array.isArray(current)) {
      for (const item of current) {
        setQueue(item);
      }
      Object.freeze(current);
      continue;
    }

    if (isPlainObject(current)) {
      for (const key of Object.keys(current)) {
        setQueue(current[key]);
      }
      Object.freeze(current);
      continue;
    }

    // For non-plain objects (Map, Set, Date, RegExp, Function, etc.),
    try {
      Object.freeze(current);
    } catch {}
  }

  return obj;
};

/**
 * Check if "is an Async function".
 *
 * @param obj
 */
const isAsync = (obj: unknown) => /^\[object (Async|AsyncFunction)]/.test(Object.prototype.toString.call(obj));

/**
 * Check if "is a Promise", "Promise like".
 *
 * @note This is an internal intentional stable classifier, not a general "returns a thenable" check.
 *
 * @param obj - Object, or otherwise, to check
 * @returns `true` if the object is a Promise
 */
const isPromise = (obj: unknown) => /^\[object (Promise|Async|AsyncFunction)]/.test(Object.prototype.toString.call(obj));

/**
 * Check if a value is a URL object.
 *
 * Setting allowedProtocols to `undefined` or an empty array will allow all protocols.
 *
 * @param obj - The unknown value to check
 * @param [options] - Options
 * @param [options.allowedProtocols] - Array of allowed URL protocols. Default `undefined`.
 * @returns `true` if the value is an instance of URL
 */
const isUrlObject = (obj: unknown, { allowedProtocols }: { allowedProtocols?: string[] | undefined } = {}): obj is URL => {
  const isUrlObj = obj instanceof URL;
  const isProtocolAvailable = Array.isArray(allowedProtocols) && allowedProtocols.length > 0;
  const isUrlObjAndProtocolAllowed = isUrlObj && isProtocolAvailable && allowedProtocols?.includes(obj.protocol.slice(0, -1));

  return (isUrlObj && !isProtocolAvailable) || isUrlObjAndProtocolAllowed;
};

/**
 * Check if a value is a valid URL object, URL string, URL-like.
 *
 * @note URL-like validation can be updated to support more URL schemes (e.g. `blob:`).
 * Be aware this helper is used to gate-keep tools-as-plugins. Consider additions carefully
 * since they may fall outside our use cases.
 *
 * @note When `isStrict: true` (default), only schemes specified in `allowedProtocols` are
 * accepted. When `isStrict: false`, `allowedProtocols` serves as a fast-path prefix check,
 * falling back to `new URL()` to support open/custom schemes or empty protocol lists.
 *
 * @param str - String or object to check
 * @param [options] - Options
 * @param [options.allowedProtocols] - List of allowed URL protocols. Default: `['file', 'http', 'https', 'data', 'node']`
 * @param [options.isStrict] - If `true`, only strict URL validation is performed. Default: `true`
 * @returns `true` if the string is a valid URL, URL-like.
 */
const isUrl = (str: unknown, { allowedProtocols = ['file', 'http', 'https', 'data', 'node'], isStrict = true } = {}) => {
  if (isUrlObject(str, { allowedProtocols })) {
    return true;
  }

  if (typeof str !== 'string' || !str.trim()) {
    return false;
  }

  const isAllowed = allowedProtocols.some(type => str.toLowerCase().startsWith(`${type}:`));

  // Strict and not allowed protocols
  if (isStrict && !isAllowed) {
    return false;
  }

  // Not strict and allowed protocols
  if (!isStrict && isAllowed) {
    return true;
  }

  // URL validation
  try {
    new URL(str);

    return true;
  } catch {
    return false;
  }
};

/**
 * Check if a value is a valid path.
 *
 * @param str - String to check
 * @param [options] - Options
 * @param [options.allowedPrefixes] - List of allowed path prefixes. Default: `['.', '..', '/', '\\']`
 * @param [options.isStrict] - If `true`, only strict path validation is performed. Default: `true`
 * @param [options.sep] - Path separator to use. Default: `path.sep`
 * @returns `true` if the string is a valid path.
 */
const isPath = (str: unknown, { allowedPrefixes = ['.', '..', '/', '\\'], isStrict = true, sep: separator = sep } = {}) => {
  if (typeof str !== 'string' || !str.trim()) {
    return false;
  }

  // File URLs
  if (str.startsWith('file:')) {
    return isUrl(str, { isStrict });
  }

  // Windows drive letter paths
  if (/^[A-Za-z]:[\\/]/.test(str)) {
    return true;
  }

  const isAllowed = allowedPrefixes.some(prefix => {
    if (prefix === '.' || prefix === '..') {
      return str.startsWith(`${prefix}${separator}`);
    }

    return str.startsWith(prefix);
  });

  if (isStrict && !isAllowed) {
    return false;
  }

  if (!isStrict && isAllowed) {
    return true;
  }

  return isAllowed || str.includes(separator) || extname(str).length >= 2;
};

/**
 * Generate a hash from a string
 *
 * @param str
 * @param options - Hash options
 * @param options.algorithm - Hash algorithm (default: 'sha1')
 * @param options.encoding - Encoding of the hash (default: 'hex')
 * @returns Hash string
 */
const hashCode = (str: unknown, { algorithm = 'sha1', encoding = 'hex' }: { algorithm?: string; encoding?: BinaryToTextEncoding } = {}) =>
  createHash(algorithm)
    .update(String(str), 'utf8')
    .digest(encoding);

/**
 * Normalize a value for hashing with JSON.stringify
 *
 * @param value - Value to normalize for hashing, typically for JSON.stringify
 * @returns Normalized value suitable for JSON serialization
 */
const hashNormalizeValue = (value: unknown): unknown => {
  const normalizeSort = (a: any, b: any) => (a < b ? -1 : a > b ? 1 : 0);

  if (value === null) {
    return { $null: true };
  }

  switch (typeof value) {
    case 'undefined':
      return { $undefined: true };
    case 'string':
    case 'boolean':
      return value;
    case 'number':
      if (Number.isNaN(value)) {
        return { $number: 'NaN' };
      }

      if (value === Infinity) {
        return { $number: '+Infinity' };
      }

      if (value === -Infinity) {
        return { $number: '-Infinity' };
      }

      if (Object.is(value, -0)) {
        return { $number: '-0' };
      }

      return value;
    case 'bigint':
      return { $bigint: value.toString() };
    case 'function':
      return { $function: hashCode(value.toString(), { algorithm: 'sha256' }) };
    case 'symbol':
      return { $symbol: String(value) };
  }

  if (Array.isArray(value)) {
    return value.map(hashNormalizeValue);
  }

  if (value instanceof Error) {
    return { $error: value.toString() };
  }

  if (value instanceof Date) {
    return { $date: value.toISOString() };
  }

  if (value instanceof RegExp) {
    return { $regexp: value.toString() };
  }

  if (typeof Headers !== 'undefined' && value instanceof Headers) {
    const entries = Array.from(value.entries())
      .map(([key, val]) => [hashNormalizeValue(key), hashNormalizeValue(val)])
      .sort(([a], [b]) => normalizeSort(JSON.stringify(a), JSON.stringify(b)));

    return { $headers: entries };
  }

  if (value instanceof Map) {
    const entries = Array.from(value.entries())
      .map(([key, val]) => [hashNormalizeValue(key), hashNormalizeValue(val)])
      .sort(([a], [b]) => normalizeSort(JSON.stringify(a), JSON.stringify(b)));

    return { $map: entries };
  }

  if (value instanceof Set) {
    const items = Array.from(value.values())
      .map(val => hashNormalizeValue(val))
      .sort((a, b) => normalizeSort(JSON.stringify(a), JSON.stringify(b)));

    return { $set: items };
  }

  if (typeof value === 'object') {
    const rec = value as Record<PropertyKey, unknown>;
    const symbols = Object.getOwnPropertySymbols(rec);

    if (isPlainObject(value) || symbols.length > 0) {
      const stringEntries = Object.keys(rec)
        .sort(normalizeSort)
        .map(key => [key, hashNormalizeValue(rec[key])]);
      const symbolEntries = symbols
        .map(sym => [String(sym), hashNormalizeValue(rec[sym])])
        .sort(([a], [b]) => normalizeSort(a, b));

      return Object.fromEntries([...stringEntries, ...symbolEntries]);
    }
  }

  return value;
};

/**
 * Generate a consistent hash from a value
 *
 * @param anyValue - Value to hash
 * @param [options] - Hash options
 * @param [options.isLowercase] - If `true`, lowercase the stringified value before hashing. Default: `false`
 * @returns Hash string
 */
const generateHash = (anyValue: unknown, { isLowercase = false }: { isLowercase?: boolean } = {}): string => {
  const normalizeValue = (_key: string, value: unknown) => hashNormalizeValue(value);
  let stringify: string;

  try {
    stringify = JSON.stringify(anyValue, normalizeValue);
  } catch (error) {
    stringify = `$error:${Object.prototype.toString.call(anyValue)}:${error}`;
  }

  return hashCode(isLowercase ? stringify.toLowerCase() : stringify);
};

/**
 * Check if a value is a Base64-like string.
 *
 * @param value - Value to check.
 * @param [options] - Options.
 * @param [options.isStrict] - Enforce strict Base64 validation. Defaults to `true`.
 * @param [options.minLength] - Minimum length of the Base64 string.
 * @param [options.requireSignalChars] - Require characters potentially unique to Base64. Defaults to `false`.
 * @returns `true` if the value is a Base64-like string
 */
const isBase64Like = (value: unknown, {
  isStrict = true,
  minLength = 8,
  requireSignalChars = false
}: { isStrict?: boolean; minLength?: number, requireSignalChars?: boolean } = {}) => {
  const updatedValue = typeof value === 'string' ? value.trim() : '';

  if (!updatedValue || updatedValue.length < minLength || (isStrict && updatedValue.length % 4 !== 0)) {
    return false;
  }

  const looseBase64Regex = /^[A-Za-z0-9+/]+={0,2}$/;
  const strictBase64Regex = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
  const base64Regex = isStrict ? strictBase64Regex : looseBase64Regex;

  if (!base64Regex.test(updatedValue)) {
    return false;
  }

  if (requireSignalChars && /^[A-Za-z]+$/.test(updatedValue)) {
    return false;
  }

  const buff = Buffer.from(updatedValue, 'base64');
  const recoded = buff.toString('base64');

  if (isStrict) {
    return updatedValue === recoded;
  }

  return updatedValue === recoded || updatedValue === recoded.replace(/=+$/, '');
};

/**
 * Check if a value is an SHA-1 hex string.
 *
 * @param value - Value to check.
 * @param [options] - Options.
 * @param [options.minLength] - Minimum length of the SHA-1 hex string.
 * @param [options.maxLength] - Maximum length of the SHA-1 hex string.
 * @returns `true` if the value is an SHA-1 hex-like string
 */
const isShaHexLike = (
  value: unknown,
  {
    minLength = 8,
    maxLength = 40
  }: { minLength?: number; maxLength?: number } = {}
): boolean => {
  const updatedValue = typeof value === 'string' ? value.trim() : '';
  const shaHexLeading = /^[a-f0-9]{1}/i;

  if (!updatedValue || updatedValue.length < minLength || updatedValue.length > maxLength || !shaHexLeading.test(updatedValue)) {
    return false;
  }

  const shaHexFull = /^[a-f0-9]{40}$/i;

  if (shaHexFull.test(updatedValue)) {
    return true;
  }

  const shaHexPartial = /^[a-f0-9]{4,39}$/i;

  return shaHexPartial.test(updatedValue);
};

/**
 * Check if a string URL matches a whitelist entry
 *
 * @note Avoid decoding the URL as it can introduce unnecessary security risks.
 * The prefix checks must use the raw path, so percent-encoded slashes and
 * similar sequences can't attempt to bypass the whitelist using decoding.
 *
 * @param url - string URL to check
 * @param {WhitelistUrl[]} whitelist - List of whitelist entries
 * @param options - Options for URL validation
 * @param options.allowedProtocols - List of allowed protocols for URL validation
 *
 * @returns `true` if the URL matches any whitelist entry
 */
const isWhitelistedUrl = (url: string, whitelist: WhitelistUrl[], { allowedProtocols = ['http', 'https'] } = {}) => {
  if (typeof url !== 'string' || !isUrl(url, { allowedProtocols })) {
    return false;
  }

  try {
    const { host, pathname, protocol } = new URL(url);
    const updatedProtocol = protocol.toLowerCase();
    const updatedHost = host.toLowerCase();
    const updatedPath = pathname.toLowerCase();

    return whitelist.some(entry => {
      const listUrl = new URL(entry);
      const listProtocol = listUrl.protocol.toLowerCase();
      const listHost = listUrl.host.toLowerCase();
      const listPath = listUrl.pathname.toLowerCase();

      const protocolMatch = updatedProtocol === listProtocol;
      const hostMatch = updatedHost === listHost || updatedHost.endsWith(`.${listHost}`);
      let pathMatch = listPath === '/' || updatedPath === listPath;

      if (!pathMatch) {
        const checkDir = (listPath.endsWith('/') && listPath) || `${listPath}/`;

        pathMatch = updatedPath.startsWith(checkDir);
      }

      return protocolMatch && hostMatch && pathMatch;
    });
  } catch {
    return false;
  }
};

/**
 * Generates all possible string combinations from a list of strings.
 *
 * @example Recombine a list of values into all possible combinations
 * // [a, b, c]
 * [[], [a], [a, b], [a, b, c], [b], [b, c], [c], [a, c]]
 *
 * @param values - List of string values.
 * @returns Array of string combinations.
 */
const listAllCombinations = (values: string[]): string[][] =>
  values.reduce((acc, val) => acc.concat(acc.map(prev => [...prev, val])), [[]] as string[][]);

/**
 * Generates incremental combinations of a list of strings, preserving order.
 *
 * @example Recombine a list of values into all incremental combinations
 * // [a, b, c]
 * [[], [a], [a, b], [a, b, c]]
 *
 * @param values - List of string values.
 * @returns Array of incremental string combinations.
 */
const listIncrementalCombinations = (values: string[]): string[][] =>
  values.reduce((acc, val) => {
    const lastArray = acc[acc.length - 1] || [];

    acc.push([...lastArray, val]);

    return acc;
  }, [[]] as string[][]);

/**
 * URL and URI parser with prefix/protocol support.
 *
 * @note Avoid decoding for paths for now. If it becomes necessary to use decoding,
 * review adding a strict whitelist check before the decoding.
 *
 * @param url - URL or URI to parse
 * @param [options] - Configuration options
 * @param [options.prefix] - Optional filtering URL prefix sans-colon and slashes (e.g. "http" vs. "http://").
 *     This will match against the provided URI. If the URI does not start with the prefix, `undefined` is returned.
 * @param [options.normalizeSearchParamKeys=true] - If `true`, search param keys are normalized to lowercase. Default: `true`
 * @param [options.isStrict] - If `true`, only strict URL and path validation is performed. Default: `true`
 * @param [options.asUrlObject] - If `true`, the parsed URL is returned as a URL object. Default: `false`
 * @returns Parsed URI, or `undefined` if parsing fails.
 */
const parseUrl = (
  url: string,
  {
    prefix,
    normalizeSearchParamKeys = true,
    isStrict = true,
    asUrlObject = false
  }: { prefix?: string, normalizeSearchParamKeys?: boolean, isStrict?: boolean, asUrlObject?: boolean } = {}
) => {
  const isPrefix = typeof prefix === 'string' && prefix.length > 0 && !prefix.includes(':') && !prefix.includes('/');
  const opts = isPrefix ? { allowedProtocols: [prefix] } : {};
  const isUri = isUrl(url, { ...opts, isStrict });

  // Normalize search param keys into a plain object with original keys, or a plain object with lowercase keys.
  const normalizeParamKeys = (searchParams: URLSearchParams) => {
    if (normalizeSearchParamKeys) {
      return Object.fromEntries(new URLSearchParams(
        Array.from(searchParams, ([key, value]) => [key.toLowerCase(), value])
      ));
    }

    return Object.fromEntries(searchParams);
  };

  const buildUrl = (): URL | undefined => {
    if (isUri) {
      return new URL(url);
    }

    if (isPrefix && isPath(url, { isStrict })) {
      return new URL(`${prefix}://${url}`);
    }

    return undefined;
  };

  try {
    const updatedUrl = buildUrl();

    if (!updatedUrl) {
      return undefined;
    }

    if (asUrlObject) {
      return updatedUrl;
    }

    return {
      protocol: updatedUrl.protocol,
      hostname: updatedUrl.hostname,
      path: updatedUrl.pathname.replace(/^\//, ''),
      params: normalizeParamKeys(updatedUrl.searchParams)
    };
  } catch {
    return undefined;
  }
};

/**
 * Joins multiple URL segments into a single URL string, ensuring no double slashes.
 * If `base` is not a valid URL, it's returned as-is.
 *
 * @param base - The base URL string
 * @param parts - Additional path segments to join
 * @returns The joined URL string
 */
const joinUrl = (base: string, ...parts: string[]): string => {
  if (!isUrl(base)) {
    return base;
  }

  const url = new URL(base);

  parts.join('/').split('/').filter(Boolean).forEach(part => {
    const updatedPathname = url.pathname.endsWith('/') ? url.pathname : `${url.pathname}/`;

    url.pathname = `${updatedPathname}${part}`;
  });

  return url.toString();
};

/**
 * Basic split for URIs to find base and search.
 *
 * @note We only support a single `{?...}` query segment. Using `{?a}{?b}{?c}` will fail. Make sure
 * resource URIs are set to use a single `{?a,b,c}` segment.
 *
 * @param uri - The URI to split
 * @returns Object containing `base` and `search` URI parts
 */
const splitUri = (uri: string) => {
  const [remainingBaseUri, remainingUri] = uri?.split('{?') || [];
  const baseUri = remainingBaseUri?.split('{#')?.[0];
  const searchUri = remainingUri
    ?.split('}')?.[0]
    ?.toLowerCase()
    ?.split(',')
    ?.map(param => param.trim())
    ?.filter(Boolean);

  return {
    base: baseUri,
    search: searchUri
  };
};

/**
 * Join an array of values with a separator, optionally filtering out falsy values.
 *
 * - `stringJoin.basic` Join argument values with a single space separator
 * - `stringJoin.newline` Join argument values with a newline separator
 * - `stringJoin.filtered` Join argument values with a single space separator, filtering out falsy values
 * - `stringJoin.newlineFiltered` Join argument values with a newline separator, filtering out falsy values
 *
 * @param arr - Array of strings to join
 * @param settings - Join settings
 * @param settings.sep - Separator to use
 * @param settings.filterFalsyValues - If `true`, filter out falsy values before joining (default: `false`)
 * @returns Joined string, with optional separator
 */
const stringJoin = (arr: unknown[], { sep: separator = ' ', filterFalsyValues = false } = {}): string =>
  (filterFalsyValues ? arr.filter(Boolean).join(separator) : arr.join(separator));

/**
 * Join argument values with a single space separator.
 *
 * @param args - Array of values to join
 */
stringJoin.basic = (...args: unknown[]) => stringJoin(args);

/**
 * Join argument values with a newline separator.
 *
 * @param args - Array of values to join
 */
stringJoin.newline = (...args: unknown[]) => stringJoin(args, { sep: '\n' });

/**
 * Join argument values with a single space separator, filtering out falsy values.
 *
 * @param args - Array of values to join
 */
stringJoin.filtered = (...args: unknown[]) => stringJoin(args, { filterFalsyValues: true });

/**
 * Join argument values with a newline separator, filtering out falsy values.
 *
 * @param args - Array of values to join
 */
stringJoin.newlineFiltered = (...args: unknown[]) => stringJoin(args, { sep: '\n', filterFalsyValues: true });

/**
 * Construct a search/query string from an object of key-value pairs, optionally filtering out
 * specific values and adding a context-aware separator.
 *
 * @note This helper needs to migrate over to a "buildUrl" helper function. Patched to allow base
 * detection for prefixes in the short-term.
 *
 * @param values - An object containing key-value pairs to be converted into a query string.
 * @param [options] - Configuration options for constructing the query string.
 * @param [options.filter=[undefined, null]] - Array of values to filter out.
 * @param [options.prefix=false] - Whether to prepend a separator.
 * @param [options.base=''] - The base URI to check for existing separators.
 * @returns The constructed query string with the correct separator.
 */
const buildSearchString = (
  values: Record<string, unknown>,
  { filter = [undefined, null], prefix = false, base = '' }: { filter?: unknown[], prefix?: boolean, base?: string | undefined } = {}
) => {
  if (!isPlainObject(values)) {
    return undefined;
  }

  let entries = Object.entries(values);

  if (filter) {
    entries = entries.filter(([_key, value]) => !filter.includes(value));
  }

  if (!entries.length) {
    return undefined;
  }

  const entriesToString = entries.sort(([aKey], [bKey]) => aKey.localeCompare(bKey)).map(([key, value]) => [key, `${value}`]);
  const searchParams = new URLSearchParams(Object.fromEntries(entriesToString));
  const searchString = searchParams.toString();

  if (prefix) {
    const separator = base.includes('?') ? '&' : '?';

    return `${separator}${searchString}`;
  }

  return searchString;
};

/**
 * Create a customized error instance with a fallback message, options, and additional metadata, if provided.
 *
 * @note Leveraging {@link formatUnknownError} in the future is desired. We'll mark that as a future enhancement
 * since it involves potentially creating a new file to avoid circular dependencies, like `server.error.ts`
 *
 * @template TMetadata A type extending `Record<string, unknown>`, representing additional metadata that can be assigned to the error.
 * @param message - An error message, Error instance, or other value. If left `undefined`, the error message will be derived from the
 *     `options.cause` or default to 'An error occurred'.
 * @param options - An object containing options for the Error instance. Used for specifying a cause using `options.cause`.
 * @param {TMetadata} metadata - An object containing additional metadata to attach to the error. Metadata object must be a plain object.
 * @param [settings] - Additional function settings.
 * @param [settings.fallbackMessage] - Fallback error message.
 * @returns {Error & TMetadata} An error instance enhanced with the provided metadata and a processed error message.
 */
const createError = <TMetadata extends Record<string, unknown>>(
  message: unknown | string | Error,
  options: ErrorOptions,
  metadata: TMetadata,
  { fallbackMessage = 'An error occurred' }: { fallbackMessage?: string } = {}
) => {
  let updatedMessage: string = fallbackMessage;
  let updatedOptions = options;

  if (typeof message === 'string' && message.length > 0) {
    updatedMessage = message;
  } else if (message instanceof Error && message.message) {
    updatedMessage = message.message;

    if (!options?.cause && message.cause) {
      updatedOptions = { ...options, cause: message.cause };
    }
  } else if (options?.cause instanceof Error && options.cause.message) {
    updatedMessage = options.cause.message;

    if (options.cause.cause) {
      updatedOptions = { ...options, cause: options.cause.cause };
    }
  }

  const err = new Error(updatedMessage, updatedOptions) as Error & TMetadata;

  if (isPlainObject(metadata)) {
    Object.assign(err, metadata);
  }

  return err;
};

/**
 * Wrap a function, or another Promise in an abort signal, returning a
 * Promise that either resolves, rejects, or rejects when the signal aborts.
 *
 * @note **Promise Cancellation vs. Background Execution**:
 * - When passed a pending `Promise`, aborting immediately rejects the returned
 *   wrapper promise with an `AbortError`, unblocking the caller. However, native
 *   JavaScript Promises cannot be canceled from the outside; any underlying
 *   asynchronous operation (e.g. `fetch`, file I/O) will continue running in the
 *   background unless it was passed the `AbortSignal`.
 * - To stop underlying operations upon abort, pass an external `AbortController.signal`
 *   to both `cancelFunction` and the underlying operation (see example below).
 *
 * @template TReturn Resolved value type.
 *
 * @param func - Function or Promise to wrap.
 * @param settings - Cancellation settings.
 * @param [settings.signal] - AbortSignal used to trigger cancellation from outside.
 * @param [settings.errorMessage] - Error message to use if canceled (default: `'Call canceled'`).
 * @param [settings.error] - Optional custom Error or DOMException to reject with.
 * @returns Promise decorated with a `.cancel(reason?: unknown)` method that resolves with the result
 *          or rejects if canceled/failed.
 *
 * @example Basic standalone cancellation handle
 * const task = cancelFunction(async () => loadData());
 * // Cancel at any time:
 * task.cancel();
 * await task.catch(err => console.error(err.name)); // 'AbortError'
 *
 * @example Aborting underlying I/O with a shared AbortSignal
 * const controller = new AbortController();
 * const task = cancelFunction(
 *   () => fetch('https://example.com/stream', { signal: controller.signal }),
 *   { signal: controller.signal }
 * );
 *
 * // Aborts both cancelFunction's returned promise and the active network socket:
 * controller.abort();
 *
 * @example Direct Promise wrapping (unblocks caller immediately on abort)
 * const pending = someLongRunningTask();
 * const cancelable = cancelFunction(pending);
 * cancelable.cancel(); // Rejects immediately without waiting for `pending` to settle
 */
const cancelFunction = <TReturn>(
  func: Promise<TReturn> | (() => TReturn | Promise<TReturn>),
  {
    signal: externalSignal,
    errorMessage = 'Call canceled',
    error
  }: {
    signal?: AbortSignal | undefined;
    errorMessage?: string | undefined;
    error?: unknown;
  } = {}
): Promise<TReturn> & { cancel: (reason?: unknown) => void } => {
  const internalController = new AbortController();
  const signal = externalSignal ? AbortSignal.any([externalSignal, internalController.signal]) : internalController.signal;

  const getAbortError = () =>
    error || (signal?.reason instanceof Error ? signal.reason : new DOMException(errorMessage, 'AbortError'));

  let onAbort: (() => void) | undefined;

  const promise = new Promise<TReturn>((resolve, reject) => {
    if (signal?.aborted) {
      reject(getAbortError());

      return;
    }

    onAbort = () => reject(getAbortError());
    signal.addEventListener('abort', onAbort, { once: true });

    const updatedFunc = async () =>
      (!isAsync(func) && isPromise(func) ? (func as Promise<TReturn>) : (func as () => TReturn | Promise<TReturn>)());

    updatedFunc().then(resolve, reject);
  }).finally(() => {
    if (onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
  });

  return Object.assign(promise, {
    cancel: (reason?: unknown) => {
      internalController.abort(reason);
    }
  });
};

/**
 * Wrap a function, or another Promise in a timeout, returning a
 * Promise that either resolves, rejects, or rejects after the timeout.
 *
 * @param func - Function or Promise to wrap
 * @param settings - Timeout settings
 * @param settings.timeout - Timeout in milliseconds (default: `10_000`)
 * @param settings.errorMessage - Error message to use if timeout occurs (default: `'Call timed out'`)
 */
const timeoutFunction = async <TReturn>(
  func: Promise<TReturn> | (() => TReturn | Promise<TReturn>),
  { timeout = 10_000, errorMessage = 'Call timed out' }: { timeout?: number, errorMessage?: string } = {}
) => {
  let funcTimer: NodeJS.Timeout | undefined;
  const timer = () => new Promise<never>((_, reject) => {
    funcTimer = setTimeout(reject, timeout, new Error(errorMessage));
    funcTimer?.unref();
  });

  try {
    const updatedFunc = async () =>
      (!isAsync(func) && isPromise(func) ? func as Promise<TReturn> : (func as () => TReturn | Promise<TReturn>)());

    return await Promise.race([updatedFunc(), timer()]);
  } finally {
    if (funcTimer) {
      clearTimeout(funcTimer);
    }
  }
};

export {
  buildSearchString,
  cancelFunction,
  createError,
  freezeObject,
  generateHash,
  hashCode,
  hashNormalizeValue,
  isAsync,
  isBase64Like,
  isDeepEqual,
  isObject,
  isPath,
  isPlainObject,
  isPromise,
  isReferenceLike,
  isShaHexLike,
  isUrl,
  isUrlObject,
  isWhitelistedUrl,
  joinUrl,
  listAllCombinations,
  listIncrementalCombinations,
  mergeObjects,
  parseUrl,
  portValid,
  splitUri,
  stringJoin,
  timeoutFunction
};
