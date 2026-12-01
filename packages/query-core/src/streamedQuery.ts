import { addConsumeAwareSignal, fetchSignal } from './utils'
import type { Query } from './query'
import type {
  OmitKeyof,
  QueryFunction,
  QueryFunctionContext,
  QueryKey,
} from './types'
import type { FetchSignalContext } from './utils'

type BaseStreamedQueryParams<TQueryFnData, TQueryKey extends QueryKey> = {
  /** The function that returns an `AsyncIterable` to stream data from. */
  streamFn: (
    context: QueryFunctionContext<TQueryKey>,
  ) => AsyncIterable<TQueryFnData> | Promise<AsyncIterable<TQueryFnData>>
  /**
   * Defines how refetches are handled.
   * - `'reset'` (default): erases all data and puts the query back into `pending` state.
   * - `'append'`: appends new data to the existing data.
   * - `'replace'`: writes all data to the cache once the stream ends.
   */
  refetchMode?: 'append' | 'reset' | 'replace'
}

type SimpleStreamedQueryParams<
  TQueryFnData,
  TQueryKey extends QueryKey,
> = BaseStreamedQueryParams<TQueryFnData, TQueryKey> & {
  reducer?: never
  initialValue?: never
}

type ReducibleStreamedQueryParams<
  TQueryFnData,
  TData,
  TQueryKey extends QueryKey,
> = BaseStreamedQueryParams<TQueryFnData, TQueryKey> & {
  /**
   * Reduces streamed chunks into the final data shape. Required whenever `TData` is not an
   * array, since there is no default way to accumulate non-array chunks.
   */
  reducer: (acc: TData, chunk: TQueryFnData) => TData
  /**
   * The value used while the first chunk is being fetched, and returned if the stream yields no
   * values. Required together with a custom `reducer`.
   */
  initialValue: TData
}

type StreamedQueryParams<TQueryFnData, TData, TQueryKey extends QueryKey> =
  | SimpleStreamedQueryParams<TQueryFnData, TQueryKey>
  | ReducibleStreamedQueryParams<TQueryFnData, TData, TQueryKey>

/**
 * This is a helper function to create a query function that streams data from an AsyncIterable.
 * Data will be an Array of all the chunks received.
 * The query will be in a 'pending' state until the first chunk of data is received, but will go to 'success' after that.
 * The query will stay in fetchStatus 'fetching' until the stream ends.
 * Explicit cancellation stops further cache updates, even if `streamFn` does not read `signal`.
 * If `streamFn` does not read `signal`, the stream continues after the last observer unsubscribes.
 *
 * Every cache update is written to the `Query` that owns this fetch, even when a custom
 * `queryKeyHashFn` is configured, so streamed chunks always reach the subscribed observers and no
 * extra cache entry is created.
 * @param options - The `streamFn` that returns an AsyncIterable to stream data from, and the optional
 * `refetchMode`, `reducer`, and `initialValue` options.
 * @returns A query function to pass as `queryFn`.
 * @example
 * ```ts
 * await queryClient.query({
 *   queryKey: ['data'],
 *   queryFn: streamedQuery({
 *     streamFn: fetchDataInChunks,
 *   }),
 * })
 * ```
 */
export function streamedQuery<
  TQueryFnData = unknown,
  TData = Array<TQueryFnData>,
  TQueryKey extends QueryKey = QueryKey,
>({
  streamFn,
  refetchMode = 'reset',
  reducer = (items, chunk) =>
    [...(items as Array<TQueryFnData>), chunk] as TData,
  initialValue = [] as TData,
}: StreamedQueryParams<TQueryFnData, TData, TQueryKey>): QueryFunction<
  TData,
  TQueryKey
> {
  return async (context) => {
    const signalContext: FetchSignalContext = context
    const signal = signalContext[fetchSignal]
    if (signal?.aborted) {
      return initialValue
    }

    const queryCache = context.client.getQueryCache()
    // Resolve the query that owns this fetch once, via its key. Keeping a reference to the exact
    // query instance means every update lands on it regardless of how its key is hashed, so a
    // custom `queryKeyHashFn` can no longer send chunks to a different cache entry.
    const query = queryCache.find({
      queryKey: context.queryKey,
      exact: true,
    }) as Query<unknown, unknown, TData, TQueryKey> | undefined
    const isRefetch = !!query && query.isFetched()
    if (query && isRefetch && refetchMode === 'reset') {
      query.setState({
        ...query.resetState,
        fetchStatus: 'fetching',
      })
    }

    let cancelled = false as boolean
    const streamFnContext = addConsumeAwareSignal<
      OmitKeyof<typeof context, 'signal'>
    >(
      {
        client: context.client,
        meta: context.meta,
        queryKey: context.queryKey,
        pageParam: context.pageParam,
        direction: context.direction,
      },
      () => context.signal,
      () => (cancelled = true),
      signal,
    )

    const isStreamInactive = () => cancelled || signal?.aborted === true
    // Only write while this fetch is still the one stored under the query's hash. After a
    // cancellation/refetch handoff, another fetch may own the entry, in which case stale chunks
    // from this stream must not overwrite it. When the entry is gone, no replacement copy without
    // observers is created.
    const isCurrentQuery = (): boolean =>
      !!query &&
      queryCache.get<unknown, unknown, TData, TQueryKey>(query.queryHash) ===
        query
    const writeToQuery = (updater: (prev: TData | undefined) => TData) => {
      if (!query || isStreamInactive() || !isCurrentQuery()) {
        return
      }

      query.setData(updater(query.state.data), { manual: true })
    }

    const stream = await streamFn(streamFnContext)

    const isReplaceRefetch = isRefetch && refetchMode === 'replace'

    let result = initialValue

    for await (const chunk of stream) {
      if (isStreamInactive()) {
        break
      }

      if (isReplaceRefetch) {
        // don't append to the cache directly when replace-refetching
        result = reducer(result, chunk)
      } else if (query) {
        writeToQuery((prev) =>
          reducer(prev === undefined ? initialValue : prev, chunk),
        )
      } else {
        // The owning query is only absent when the query function runs outside of the fetch
        // machinery (e.g. a hand-built context in tests); fall back to the client-level update.
        context.client.setQueryData<TData>(context.queryKey, (prev) =>
          reducer(prev === undefined ? initialValue : prev, chunk),
        )
      }
    }

    // finalize result: replace-refetching needs to write to the cache
    if (isReplaceRefetch) {
      writeToQuery(() => result)
    }

    if (query) {
      return isCurrentQuery() && query.state.data !== undefined
        ? query.state.data
        : initialValue
    }

    const data = context.client.getQueryData<TData>(context.queryKey)
    return data === undefined ? initialValue : data
  }
}
