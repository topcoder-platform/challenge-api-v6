/**
 * Short-lived, bounded, in-process caches for outbound lookups (groups, projects,
 * resource roles, standardized skills).
 *
 * - Only successful loader results are cached; rejected loads are never stored.
 * - Concurrent lookups for the same key share one in-flight request.
 * - Values are cloned on write and on every read, so callers may mutate results.
 * - A TTL <= 0 (or a non-numeric TTL) disables the cache; the loader is then
 *   called for every lookup.
 */
const _ = require("lodash");
const NodeCache = require("node-cache");

const registry = new Set<any>();

/**
 * Create a lookup cache.
 *
 * @param {Object} options cache options
 * @param {String} options.name cache name (used in diagnostics)
 * @param {Number|String} options.ttlSeconds entry TTL in seconds; <= 0 disables caching
 * @param {Number|String} [options.maxKeys] maximum entries; once reached new entries are not cached
 * @returns {Object} cache API: getOrLoad, get, set, del, flush, isEnabled, keys
 */
function createLookupCache({
  name,
  ttlSeconds,
  maxKeys,
}: {
  name: string;
  ttlSeconds: number | string;
  maxKeys?: number | string;
}) {
  const ttl = Number(ttlSeconds);
  const enabled = Number.isFinite(ttl) && ttl > 0;
  const keyLimit = Number(maxKeys);
  const store = new NodeCache({
    stdTTL: enabled ? ttl : 0,
    checkperiod: enabled ? Math.max(1, Math.min(120, Math.ceil(ttl))) : 0,
    useClones: true,
    maxKeys: Number.isFinite(keyLimit) && keyLimit > 0 ? keyLimit : -1,
  });
  const inflight = new Map<string, Promise<any>>();

  const normalizeKey = (key) => _.toString(key);

  const get = (key) => (enabled ? store.get(normalizeKey(key)) : undefined);

  const set = (key, value) => {
    if (!enabled || _.isUndefined(value)) {
      return false;
    }
    try {
      return store.set(normalizeKey(key), value);
    } catch (err) {
      // ECACHEFULL: the cache is at maxKeys; skip caching rather than failing the request
      return false;
    }
  };

  const del = (key) => {
    inflight.delete(normalizeKey(key));
    return store.del(normalizeKey(key));
  };

  const flush = () => {
    inflight.clear();
    store.flushAll();
  };

  /**
   * Return the cached value for `key`, or call `loader` (once per key across
   * concurrent callers) and cache its successful result.
   *
   * @param {String|Number} key cache key
   * @param {Function} loader async function producing the value
   * @returns {Promise<any>} a private copy of the value
   */
  const getOrLoad = async (key, loader) => {
    if (!enabled) {
      return loader();
    }
    const cacheKey = normalizeKey(key);
    const cached = store.get(cacheKey);
    if (!_.isUndefined(cached)) {
      return cached;
    }
    let pending = inflight.get(cacheKey);
    if (!pending) {
      pending = Promise.resolve()
        .then(() => loader())
        .then((value) => {
          if (inflight.get(cacheKey) === pending) {
            set(cacheKey, value);
          }
          return value;
        });
      const created = pending;
      inflight.set(cacheKey, created);
      created
        .finally(() => {
          if (inflight.get(cacheKey) === created) {
            inflight.delete(cacheKey);
          }
        })
        .catch(() => {});
    }
    const value = await pending;
    return _.cloneDeep(value);
  };

  const cache = {
    name,
    getOrLoad,
    get,
    set,
    del,
    flush,
    isEnabled: () => enabled,
    keys: () => store.keys(),
  };
  registry.add(cache);
  return cache;
}

/**
 * Flush every lookup cache created by this module (used by tests and for
 * operational resets).
 */
function flushAllLookupCaches() {
  registry.forEach((cache) => cache.flush());
}

module.exports = {
  createLookupCache,
  flushAllLookupCaches,
};
