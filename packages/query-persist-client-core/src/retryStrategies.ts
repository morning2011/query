import type { QueryClient } from '@tanstack/query-core'
import type { PersistedClient, Promisable } from './persist'

/**
 * The details of a failed save, passed to a {@link PersistRetryer}.
 */
export interface PersistRetryerProps {
  /** The client that failed to save. */
  persistedClient: PersistedClient
  /** The error thrown by the storage. */
  error: Error
  /** How many times the current save has failed, starting at `1` for the first failure. */
  errorCount: number
}

/**
 * Called when saving the persisted client fails. Returns a smaller client to try saving again, or
 * `undefined` to give up.
 */
export type PersistRetryer = (
  props: PersistRetryerProps,
) => PersistedClient | undefined

/**
 * A {@link PersistRetryer} that drops the query with the oldest `dataUpdatedAt` and tries again, until
 * no queries are left.
 * @param props - The `persistedClient` that failed to save.
 * @returns A copy of the client without its oldest query, or `undefined` if it has no queries.
 */
export const removeOldestQuery: PersistRetryer = ({ persistedClient }) => {
  const mutations = [...persistedClient.clientState.mutations]
  const queries = [...persistedClient.clientState.queries]
  const client: PersistedClient = {
    ...persistedClient,
    clientState: { mutations, queries },
  }

  // sort queries by dataUpdatedAt (oldest first)
  const sortedQueries = [...queries].sort(
    (a, b) => a.state.dataUpdatedAt - b.state.dataUpdatedAt,
  )

  // clean oldest query
  if (sortedQueries.length > 0) {
    const oldestData = sortedQueries.shift()
    client.clientState.queries = queries.filter((q) => q !== oldestData)
    return client
  }

  return undefined
}

type PersistedQuery = PersistedClient['clientState']['queries'][number]

interface EvictionCandidate {
  index: number
  inUse: boolean
  size: number
  dataUpdatedAt: number
  queryHash: string
}

/**
 * Orders eviction candidates from first to last to drop: unused queries before used ones, larger
 * before smaller, older before newer, and finally by `queryHash` so the order is total.
 * @param a - The first candidate.
 * @param b - The second candidate.
 * @returns A negative number if `a` should be dropped before `b`, a positive number if after, and
 * `0` if they sort equally.
 */
function compareEvictionCandidates(
  a: EvictionCandidate,
  b: EvictionCandidate,
): number {
  return (
    Number(a.inUse) - Number(b.inUse) ||
    b.size - a.size ||
    a.dataUpdatedAt - b.dataUpdatedAt ||
    (a.queryHash < b.queryHash ? -1 : a.queryHash > b.queryHash ? 1 : 0)
  )
}

/**
 * Options for {@link createSizeAndUsageAwareRetryer}.
 */
export interface CreateSizeAndUsageAwareRetryerOptions {
  /**
   * The client whose cache is being persisted. It is only read, to tell which persisted queries the
   * page still uses, and is never changed to make a save succeed.
   */
  queryClient: QueryClient
}

/**
 * Creates a {@link PersistRetryer} that frees space from a full storage by dropping queries based on
 * their serialized size and on whether the page still uses them, instead of only on the age of
 * their data like {@link removeOldestQuery}.
 *
 * Each failed save drops a single query, chosen deterministically:
 *  1. Queries the page no longer uses are dropped before queries it still uses. A persisted query
 *     is in use when the `queryClient` cache holds a query with the same `queryHash` and that query
 *     still has observers, i.e. a mounted component is watching it (see `Query.getObserversCount`).
 *     Queries missing from the cache, e.g. because they were garbage collected before the save,
 *     count as unused.
 *  2. Within each group, the largest query is dropped first, so a full storage is relieved in as
 *     few retries, and with as few re-serializations of the cache, as possible. Sizes are estimated
 *     with `JSON.stringify` length and memoized per dehydrated query, so the same entry is not
 *     measured again on every retry.
 *  3. Ties are broken by the older `dataUpdatedAt`, then by `queryHash`, so the same client always
 *     yields the same choice.
 *
 * Dehydrated mutations are never dropped, because they are typically paused mutations waiting to be
 * restored. When no queries are left to drop, `undefined` is returned and the save stops retrying,
 * as with any other retryer.
 *
 * The running `QueryClient` and its cache are never changed: only a smaller copy of the client that
 * failed to save is returned.
 * @param options - The `queryClient` used to tell which persisted queries are still used.
 * @returns A retryer that can be passed as the `retry` option of the storage persisters.
 */
export function createSizeAndUsageAwareRetryer({
  queryClient,
}: CreateSizeAndUsageAwareRetryerOptions): PersistRetryer {
  // A dehydrated query is a new object on every save, so a WeakMap memoizes the measured size for
  // the duration of one save while letting entries from previous saves be garbage collected.
  const sizes = new WeakMap<PersistedQuery, number>()

  const estimateSize = (query: PersistedQuery): number => {
    let size = sizes.get(query)
    if (size === undefined) {
      size = JSON.stringify(query).length
      sizes.set(query, size)
    }
    return size
  }

  return ({ persistedClient }) => {
    const { mutations, queries } = persistedClient.clientState
    if (queries.length === 0) {
      return undefined
    }

    const queryCache = queryClient.getQueryCache()
    const candidates: Array<EvictionCandidate> = queries.map(
      (query, index) => ({
        index,
        inUse: (queryCache.get(query.queryHash)?.getObserversCount() ?? 0) > 0,
        size: estimateSize(query),
        dataUpdatedAt: query.state.dataUpdatedAt,
        queryHash: query.queryHash,
      }),
    )
    candidates.sort(compareEvictionCandidates)

    const { index: evictedIndex } = candidates[0]!

    return {
      ...persistedClient,
      clientState: {
        mutations: [...mutations],
        queries: queries.filter((_, index) => index !== evictedIndex),
      },
    }
  }
}

/**
 * Options for {@link persistWithRetry}.
 */
export interface PersistWithRetryOptions {
  /** The client to save. */
  persistedClient: PersistedClient
  /**
   * Tries to save the given client and resolves to the thrown error on failure, or to `undefined`
   * on success.
   */
  trySave: (persistedClient: PersistedClient) => Promisable<Error | undefined>
  /**
   * Returns, or resolves to, a smaller client to save again after a failure, or `undefined` to give
   * up. Without it, a failed save is final.
   */
  retry?: (
    props: PersistRetryerProps,
  ) => Promisable<PersistedClient | undefined>
}

/**
 * Saves a client and, while saving keeps failing, asks `retry` for a smaller client and saves that.
 * The last storage error is not rethrown: a save that cannot succeed ends quietly so the existing
 * persistence error handling stays unchanged, and the next cache change triggers a new save.
 *
 * The sync and async storage persisters both delegate to this function, so the same client and the
 * same errors produce the same attempts and the same result in either persister.
 * @param options - The `persistedClient` to save, the `trySave` attempt, and the optional `retry`
 * strategy.
 * @returns A promise that resolves once the client is saved, or once `retry` gives up.
 */
export async function persistWithRetry({
  persistedClient,
  trySave,
  retry,
}: PersistWithRetryOptions): Promise<void> {
  let client: PersistedClient | undefined = persistedClient
  let error = await trySave(client)
  let errorCount = 0

  while (error !== undefined && client !== undefined) {
    errorCount++
    client = await retry?.({
      persistedClient: client,
      error,
      errorCount,
    })

    if (client !== undefined) {
      error = await trySave(client)
    }
  }
}
