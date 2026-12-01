import {
  addConsumeAwareSignal,
  addToArray,
  ensureQueryFn,
  fetchSignal,
} from './utils'
import type { Query, QueryBehavior } from './query'
import type {
  InfiniteData,
  InfiniteQueryPageParamsOptions,
  OmitKeyof,
  QueryFunctionContext,
  QueryKey,
  QueryOptions,
} from './types'
import type { FetchSignalContext } from './utils'

/**
 * Creates the behavior that fetches the pages of an infinite query: the next or previous page for
 * `fetchNextPage`/`fetchPreviousPage`, or all pages again from the start on a refetch.
 * @param pages - The number of pages to fetch from the start when all pages are fetched again,
 * e.g. from the `pages` option of `queryClient.infiniteQuery`. Defaults to the number of cached
 * pages.
 * @returns The query behavior to set on an infinite query.
 */
export function infiniteQueryBehavior<TQueryFnData, TError, TData, TPageParam>(
  pages?: number,
): QueryBehavior<TQueryFnData, TError, InfiniteData<TData, TPageParam>> {
  return {
    onFetch: (context, query) => {
      const options = context.options as InfiniteQueryPageParamsOptions<TData>
      const direction = context.fetchOptions?.meta?.fetchMore?.direction
      const oldPages = context.state.data?.pages || []
      const oldPageParams = context.state.data?.pageParams || []
      let result: InfiniteData<unknown> = { pages: [], pageParams: [] }
      let currentPage = 0

      const fetchFn = async () => {
        let cancelled = false
        const signalContext: FetchSignalContext = context
        const addSignalProperty = (object: object) => {
          addConsumeAwareSignal(
            object,
            () => context.signal,
            () => (cancelled = true),
            signalContext[fetchSignal],
          )
        }

        const queryFn = ensureQueryFn(context.options, context.fetchOptions)

        // Create function to fetch a page
        const fetchPage = async (
          data: InfiniteData<unknown>,
          param: unknown,
          previous?: boolean,
        ): Promise<InfiniteData<unknown>> => {
          if (cancelled) {
            return Promise.reject(context.signal.reason)
          }

          if (param == null && data.pages.length) {
            return Promise.resolve(data)
          }

          const createQueryFnContext = () => {
            const queryFnContext: OmitKeyof<
              QueryFunctionContext<QueryKey, unknown>,
              'signal'
            > = {
              client: context.client,
              queryKey: context.queryKey,
              pageParam: param,
              direction: previous ? 'backward' : 'forward',
              meta: context.options.meta,
            }
            addSignalProperty(queryFnContext)
            return queryFnContext as QueryFunctionContext<QueryKey, unknown>
          }

          const queryFnContext = createQueryFnContext()

          const page = await queryFn(queryFnContext)

          const { maxPages } = context.options
          return {
            pages: addToArray(data.pages, page, maxPages, previous),
            pageParams: addToArray(data.pageParams, param, maxPages, previous),
          }
        }

        // fetch next / previous page(s)?
        if (direction && oldPages.length) {
          const previous = direction === 'backward'
          const pageParamFn = previous ? getPreviousPageParam : getNextPageParam
          // `fetchNextPage` / `fetchPreviousPage` fetch a single page; a fetch can
          // also ask for several pages at once, e.g. when `queryClient.infiniteQuery`
          // tops up a fresh cache that holds fewer pages than its `pages` option.
          const remainingPages =
            context.fetchOptions?.meta?.fetchMore?.pages ?? 1

          result = {
            pages: oldPages,
            pageParams: oldPageParams,
          }

          for (
            let fetchedPages = 0;
            fetchedPages < remainingPages;
            fetchedPages++
          ) {
            const param = pageParamFn(options, result)
            if (param == null) {
              break
            }
            result = await fetchPage(result, param, previous)
          }
        } else {
          const remainingPages = pages ?? oldPages.length

          // Fetch all pages
          do {
            const param =
              currentPage === 0
                ? oldPageParams[0] === undefined
                  ? options.initialPageParam
                  : oldPageParams[0]
                : getNextPageParam(options, result)
            if (currentPage > 0 && param == null) {
              break
            }
            result = await fetchPage(result, param)
            currentPage++
          } while (currentPage < remainingPages)
        }

        return result
      }
      if (context.options.persister) {
        context.fetchFn = () => {
          return context.options.persister?.(
            fetchFn as any,
            {
              client: context.client,
              queryKey: context.queryKey,
              meta: context.options.meta,
              signal: context.signal,
            },
            query,
          )
        }
      } else {
        context.fetchFn = fetchFn
      }
    },
  }
}

/**
 * Computes the page param of the page after the last one, with the `getNextPageParam` option.
 * @param options - The infinite query options.
 * @param data - The current pages and page params.
 * @returns The next page param, or `undefined` if there are no pages yet.
 */
function getNextPageParam(
  options: InfiniteQueryPageParamsOptions<any>,
  { pages, pageParams }: InfiniteData<unknown>,
): unknown | undefined {
  const lastIndex = pages.length - 1
  return pages.length > 0
    ? options.getNextPageParam(
        pages[lastIndex],
        pages,
        pageParams[lastIndex],
        pageParams,
      )
    : undefined
}

/**
 * Computes the page param of the page before the first one, with the `getPreviousPageParam`
 * option.
 * @param options - The infinite query options.
 * @param data - The current pages and page params.
 * @returns The previous page param, or `undefined` if there are no pages yet or no
 * `getPreviousPageParam` option.
 */
function getPreviousPageParam(
  options: InfiniteQueryPageParamsOptions<any>,
  { pages, pageParams }: InfiniteData<unknown>,
): unknown | undefined {
  return pages.length > 0
    ? options.getPreviousPageParam?.(pages[0], pages, pageParams[0], pageParams)
    : undefined
}

/**
 * Checks if there is a next page.
 * @param options - The infinite query options with `getNextPageParam`.
 * @param data - The current pages and page params.
 * @returns `true` if `getNextPageParam` returns a value other than `null` or `undefined`.
 */
export function hasNextPage(
  options: InfiniteQueryPageParamsOptions<any, any>,
  data?: InfiniteData<unknown>,
): boolean {
  if (!data) return false
  return getNextPageParam(options, data) != null
}

/**
 * Tops up the fresh cache of an infinite query to the page count the `pages` option asks for,
 * fetching only the missing pages and never refetching the cached ones. Used by
 * `queryClient.infiniteQuery` when the cache is fresh but holds fewer pages than requested.
 * @param query - The infinite query whose cache to top up.
 * @param options - The options of the fetch, carrying the `pages` count and `getNextPageParam`.
 * @returns A promise that resolves to the query's data once it holds the requested pages, or as
 * many pages as `getNextPageParam` and `maxPages` allow.
 */
export async function fetchMissingPages(
  query: Query<any, any, any, any>,
  options: QueryOptions<any, any, any, any> &
    Partial<Pick<InfiniteQueryPageParamsOptions, 'getNextPageParam'>> & {
      pages?: number
    },
): Promise<InfiniteData<unknown, unknown> | undefined> {
  let data = query.state.data as InfiniteData<unknown, unknown> | undefined
  let missingPages = getMissingPagesCount(options, data)

  while (missingPages > 0) {
    // `missingPages > 0` implies `data.pages` is an array (see getMissingPagesCount)
    const fetchedPageCount = data!.pages.length
    data = (await query.fetch(options, {
      meta: { fetchMore: { direction: 'forward', pages: missingPages } },
    })) as InfiniteData<unknown, unknown>
    // A concurrent fetch (e.g. `fetchNextPage`) can settle this fetch without
    // reaching the target page count; only keep fetching while the page count
    // grows so a cancelled or replaced fetch cannot loop forever.
    if (data.pages.length <= fetchedPageCount) {
      break
    }
    missingPages = getMissingPagesCount(options, data)
  }

  return data
}

/**
 * Computes how many pages an infinite query is missing to reach the `pages` option, capped by
 * `maxPages`. Returns `0` when there is nothing to top up: no `pages` count was asked for, the
 * cached pages are not countable, there is no `getNextPageParam` to paginate with, or there is
 * no next page.
 * @param options - The options of the fetch, carrying the `pages` count and `getNextPageParam`.
 * @param data - The current pages and page params of the query.
 * @returns The number of pages still missing, or `0` if the cache cannot or need not be topped up.
 */
function getMissingPagesCount(
  options: Partial<Pick<InfiniteQueryPageParamsOptions, 'getNextPageParam'>> & {
    maxPages?: number
    pages?: number
  },
  data: InfiniteData<unknown, unknown> | undefined,
): number {
  const pages = data?.pages
  if (
    !Array.isArray(pages) ||
    typeof options.pages !== 'number' ||
    typeof options.getNextPageParam !== 'function'
  ) {
    return 0
  }
  const targetPages = Math.min(options.pages, options.maxPages ?? options.pages)
  return pages.length < targetPages &&
    hasNextPage(options as InfiniteQueryPageParamsOptions, data)
    ? targetPages - pages.length
    : 0
}

/**
 * Checks if there is a previous page.
 * @param options - The infinite query options with `getPreviousPageParam`.
 * @param data - The current pages and page params.
 * @returns `true` if `getPreviousPageParam` is set and returns a value other than `null` or
 * `undefined`.
 */
export function hasPreviousPage(
  options: InfiniteQueryPageParamsOptions<any, any>,
  data?: InfiniteData<unknown>,
): boolean {
  if (!data || !options.getPreviousPageParam) return false
  return getPreviousPageParam(options, data) != null
}
