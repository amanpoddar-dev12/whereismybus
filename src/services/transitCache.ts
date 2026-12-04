/**
 * Lightweight Stale-While-Revalidate (SWR) & In-Flight Request Deduplication Cache.
 * Keyed by city and all parameters that affect a response.
 * Never discards usable cached data when a background refresh fails.
 */

export interface CacheRecord<T> {
  data: T;
  fetchedAt: number;
  staleAt: number;
  expiresAt: number;
}

export interface SwrOptions<T> {
  /** Duration in ms before cached entry is considered stale and triggers background refresh. */
  staleTimeMs: number;
  /** Maximum duration in ms before cached entry is considered expired and unusable. */
  maxAgeMs: number;
  /** Optional callback invoked when a background revalidation succeeds with fresh data. */
  onBackgroundUpdate?: (freshData: T, fetchedAt: number) => void;
  /** Optional AbortSignal for foreground fetch. */
  signal?: AbortSignal;
}

export interface SwrResult<T> {
  data: T;
  fromCache: boolean;
  isStale: boolean;
  fetchedAt: number;
}

const memoryStore = new Map<string, CacheRecord<unknown>>();
const inflightMap = new Map<string, Promise<unknown>>();

export function getCachedEntry<T>(key: string): CacheRecord<T> | null {
  const hit = memoryStore.get(key) as CacheRecord<T> | undefined;
  if (!hit) return null;
  if (Date.now() > hit.expiresAt) {
    memoryStore.delete(key);
    return null;
  }
  return hit;
}

export function setCachedEntry<T>(
  key: string,
  data: T,
  staleTimeMs: number,
  maxAgeMs: number
): CacheRecord<T> {
  const now = Date.now();
  const record: CacheRecord<T> = {
    data,
    fetchedAt: now,
    staleAt: now + staleTimeMs,
    expiresAt: now + maxAgeMs,
  };
  memoryStore.set(key, record);
  return record;
}

/**
 * Deduplicates concurrent in-flight promises for the same cache key.
 * Note: foreground callers passing an AbortSignal race against it without cancelling shared work for other subscribers.
 */
export function dedupeInflight<T>(
  key: string,
  fetcher: () => Promise<T>,
  signal?: AbortSignal
): Promise<T> {
  let sharedPromise = inflightMap.get(key) as Promise<T> | undefined;
  if (!sharedPromise) {
    sharedPromise = fetcher().finally(() => {
      if (inflightMap.get(key) === sharedPromise) {
        inflightMap.delete(key);
      }
    });
    inflightMap.set(key, sharedPromise);
  }

  if (!signal) return sharedPromise;

  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const onAbort = () => {
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    sharedPromise!.then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

/**
 * Stale-While-Revalidate query helper:
 * - Fresh hit: returns cached data immediately.
 * - Stale hit (within maxAgeMs): returns cached data immediately and refreshes in background.
 * - Background refresh failure: keeps existing usable cached data intact.
 * - Miss/expired: fetches, stores, and returns fresh data (deduplicated).
 */
export async function swrFetch<T>(
  key: string,
  fetcher: () => Promise<T>,
  options: SwrOptions<T>
): Promise<SwrResult<T>> {
  const { staleTimeMs, maxAgeMs, onBackgroundUpdate, signal } = options;
  const now = Date.now();
  const hit = getCachedEntry<T>(key);

  if (hit) {
    const isStale = now > hit.staleAt;
    if (isStale) {
      // Background refresh: keep existing cached data if refresh fails
      void dedupeInflight(key, fetcher)
        .then((fresh) => {
          const updated = setCachedEntry(key, fresh, staleTimeMs, maxAgeMs);
          onBackgroundUpdate?.(fresh, updated.fetchedAt);
        })
        .catch(() => {
          // Keep usable cached data intact on refresh failure
        });
    }
    return {
      data: hit.data,
      fromCache: true,
      isStale,
      fetchedAt: hit.fetchedAt,
    };
  }

  const fresh = await dedupeInflight(key, fetcher, signal);
  const stored = setCachedEntry(key, fresh, staleTimeMs, maxAgeMs);
  return {
    data: fresh,
    fromCache: false,
    isStale: false,
    fetchedAt: stored.fetchedAt,
  };
}

export function clearTransitMemoryCache(prefix?: string): void {
  if (!prefix) {
    memoryStore.clear();
    return;
  }
  for (const key of memoryStore.keys()) {
    if (key.startsWith(prefix)) {
      memoryStore.delete(key);
    }
  }
}
