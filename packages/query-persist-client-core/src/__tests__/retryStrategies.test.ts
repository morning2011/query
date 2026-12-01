import { QueryClient, QueryObserver, dehydrate } from '@tanstack/query-core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createSizeAndUsageAwareRetryer,
  persistWithRetry,
  removeOldestQuery,
} from '../retryStrategies'
import type { PersistedClient } from '../persist'

type PersistedQuery = PersistedClient['clientState']['queries'][number]

describe('removeOldestQuery', () => {
  let queryClient: QueryClient

  beforeEach(() => {
    queryClient = new QueryClient()
  })

  afterEach(() => {
    queryClient.clear()
  })

  function createQuery(
    queryHash: string,
    dataUpdatedAt: number,
  ): PersistedQuery {
    queryClient.setQueryData([queryHash], 'data')
    const query = dehydrate(queryClient).queries.find(
      (dehydratedQuery) => dehydratedQuery.queryHash === `["${queryHash}"]`,
    )!
    return { ...query, state: { ...query.state, dataUpdatedAt } }
  }

  function createPersistedClient(
    queries: Array<PersistedQuery>,
    mutations: PersistedClient['clientState']['mutations'] = [],
  ): PersistedClient {
    return {
      timestamp: 0,
      buster: '',
      clientState: { queries, mutations },
    }
  }

  it('should remove the query with the oldest dataUpdatedAt', () => {
    const persistedClient = createPersistedClient([
      createQuery('a', 30),
      createQuery('b', 10),
      createQuery('c', 20),
    ])

    const result = removeOldestQuery({
      persistedClient,
      error: new Error('full'),
      errorCount: 1,
    })
    expect(
      result?.clientState.queries.map((query) => query.queryKey),
    ).toStrictEqual([['a'], ['c']])
  })

  it('should remove only a single query when multiple share the oldest dataUpdatedAt', () => {
    const persistedClient = createPersistedClient([
      createQuery('a', 10),
      createQuery('b', 10),
    ])

    const result = removeOldestQuery({
      persistedClient,
      error: new Error('full'),
      errorCount: 1,
    })
    expect(
      result?.clientState.queries.map((query) => query.queryKey),
    ).toStrictEqual([['b']])
  })

  it('should return undefined when there are no queries to remove', () => {
    const persistedClient = createPersistedClient([])

    const result = removeOldestQuery({
      persistedClient,
      error: new Error('full'),
      errorCount: 1,
    })
    expect(result).toBeUndefined()
  })

  it('should preserve mutations when removing the oldest query', () => {
    queryClient.getMutationCache().build(queryClient, {
      mutationFn: () => Promise.resolve('data'),
    })
    const { mutations } = dehydrate(queryClient, {
      shouldDehydrateMutation: () => true,
    })

    const persistedClient = createPersistedClient(
      [createQuery('a', 10)],
      mutations,
    )

    const result = removeOldestQuery({
      persistedClient,
      error: new Error('full'),
      errorCount: 1,
    })
    expect(result?.clientState.queries).toStrictEqual([])
    expect(result?.clientState.mutations).toStrictEqual(mutations)
  })
})

describe('createSizeAndUsageAwareRetryer', () => {
  let queryClient: QueryClient

  beforeEach(() => {
    queryClient = new QueryClient()
  })

  afterEach(() => {
    queryClient.clear()
  })

  function createQuery(
    queryKey: string,
    data: string,
    dataUpdatedAt: number,
  ): PersistedQuery {
    queryClient.setQueryData([queryKey], data)
    const query = dehydrate(queryClient).queries.find(
      (dehydratedQuery) => dehydratedQuery.queryHash === `["${queryKey}"]`,
    )!
    return { ...query, state: { ...query.state, dataUpdatedAt } }
  }

  function createPersistedClient(
    queries: Array<PersistedQuery>,
    mutations: PersistedClient['clientState']['mutations'] = [],
  ): PersistedClient {
    return {
      timestamp: 0,
      buster: '',
      clientState: { queries, mutations },
    }
  }

  function observe(queryKey: string) {
    const observer = new QueryObserver(queryClient, { queryKey: [queryKey] })
    const unsubscribe = observer.subscribe(() => undefined)
    return () => {
      unsubscribe()
      observer.destroy()
    }
  }

  it('should remove the largest unused query first', () => {
    const retryer = createSizeAndUsageAwareRetryer({ queryClient })
    const persistedClient = createPersistedClient([
      createQuery('small', 'x', 10),
      createQuery('large', 'x'.repeat(1000), 20),
      createQuery('medium', 'x'.repeat(100), 30),
    ])

    const result = retryer({
      persistedClient,
      error: new Error('full'),
      errorCount: 1,
    })

    expect(
      result?.clientState.queries.map((query) => query.queryKey),
    ).toStrictEqual([['small'], ['medium']])
  })

  it('should keep a query that is used by the page before a larger unused query', () => {
    const unsubscribe = observe('used')
    const retryer = createSizeAndUsageAwareRetryer({ queryClient })
    const persistedClient = createPersistedClient([
      createQuery('used', 'x'.repeat(1000), 10),
      createQuery('unused', 'x', 20),
    ])

    const result = retryer({
      persistedClient,
      error: new Error('full'),
      errorCount: 1,
    })

    expect(
      result?.clientState.queries.map((query) => query.queryKey),
    ).toStrictEqual([['used']])
    unsubscribe()
  })

  it('should only start removing used queries once every unused query is gone', () => {
    const unsubscribe = observe('used')
    const retryer = createSizeAndUsageAwareRetryer({ queryClient })
    const persistedClient = createPersistedClient([
      createQuery('used', 'x'.repeat(10), 10),
      createQuery('unused', 'x'.repeat(1000), 20),
    ])

    const first = retryer({
      persistedClient,
      error: new Error('full'),
      errorCount: 1,
    })
    expect(
      first?.clientState.queries.map((query) => query.queryKey),
    ).toStrictEqual([['used']])

    const second = retryer({
      persistedClient: first!,
      error: new Error('full'),
      errorCount: 2,
    })
    expect(second?.clientState.queries).toStrictEqual([])

    unsubscribe()
  })

  it('should break size ties deterministically by age and queryHash', () => {
    const retryer = createSizeAndUsageAwareRetryer({ queryClient })
    // Same data and same number of digits in `dataUpdatedAt`, so all three have the same size:
    // `c` is the oldest, and `a` and `b` share an age so their hashes break the tie.
    const byAge = createPersistedClient([
      createQuery('a', 'same', 20),
      createQuery('b', 'same', 20),
      createQuery('c', 'same', 10),
    ])

    const oldest = retryer({
      persistedClient: byAge,
      error: new Error('full'),
      errorCount: 1,
    })
    expect(
      oldest?.clientState.queries.map((query) => query.queryKey),
    ).toStrictEqual([['a'], ['b']])

    const byHash = createPersistedClient([
      createQuery('b', 'same', 20),
      createQuery('a', 'same', 20),
    ])
    const first = retryer({
      persistedClient: byHash,
      error: new Error('full'),
      errorCount: 1,
    })
    expect(
      first?.clientState.queries.map((query) => query.queryKey),
    ).toStrictEqual([['b']])
  })

  it('should not change the client passed in or the running cache', () => {
    const unsubscribe = observe('used')
    const persistClient = createPersistedClient([
      createQuery('used', 'x'.repeat(1000), 10),
      createQuery('unused', 'x'.repeat(2000), 20),
    ])
    const queriesBefore = [...persistClient.clientState.queries]
    const cacheHashesBefore = queryClient
      .getQueryCache()
      .getAll()
      .map((query) => query.queryHash)
      .sort()

    const retryer = createSizeAndUsageAwareRetryer({ queryClient })
    const result = retryer({
      persistedClient: persistClient,
      error: new Error('full'),
      errorCount: 1,
    })

    expect(persistClient.clientState.queries).toStrictEqual(queriesBefore)
    expect(result).not.toBe(persistClient)
    expect(
      queryClient
        .getQueryCache()
        .getAll()
        .map((query) => query.queryHash)
        .sort(),
    ).toStrictEqual(cacheHashesBefore)
    unsubscribe()
  })

  it('should estimate each persisted query once across retries', () => {
    const retryer = createSizeAndUsageAwareRetryer({ queryClient })
    const persistedClient = createPersistedClient([
      createQuery('a', 'x', 10),
      createQuery('b', 'x'.repeat(100), 20),
      createQuery('c', 'x'.repeat(200), 30),
    ])

    // Query keys are hashed with `JSON.stringify`, so start counting after the fixture is built.
    const stringify = vi.spyOn(JSON, 'stringify')

    // Three retries drop three queries: each entry should be measured only once.
    const first = retryer({
      persistedClient,
      error: new Error('full'),
      errorCount: 1,
    })
    const second = retryer({
      persistedClient: first!,
      error: new Error('full'),
      errorCount: 2,
    })
    retryer({
      persistedClient: second!,
      error: new Error('full'),
      errorCount: 3,
    })

    expect(stringify).toHaveBeenCalledTimes(3)
    stringify.mockRestore()
  })

  it('should preserve mutations and return undefined once no queries are left', () => {
    queryClient.getMutationCache().build(queryClient, {
      mutationFn: () => Promise.resolve('data'),
    })
    const { mutations } = dehydrate(queryClient, {
      shouldDehydrateMutation: () => true,
    })
    const retryer = createSizeAndUsageAwareRetryer({ queryClient })
    const persistedClient = createPersistedClient(
      [createQuery('a', 'x', 10)],
      mutations,
    )

    const result = retryer({
      persistedClient,
      error: new Error('full'),
      errorCount: 1,
    })

    expect(result?.clientState.mutations).toStrictEqual(mutations)
    expect(result?.clientState.queries).toStrictEqual([])
    expect(
      retryer({
        persistedClient: result!,
        error: new Error('full'),
        errorCount: 2,
      }),
    ).toBeUndefined()
  })
})

describe('persistWithRetry', () => {
  function createPersistedClient(remaining: number): PersistedClient {
    return {
      timestamp: 0,
      buster: '',
      clientState: { queries: [], mutations: [], remaining } as never,
    }
  }

  function remainingOf(client: PersistedClient): number {
    return (client.clientState as unknown as { remaining: number }).remaining
  }

  it('should retry until a save succeeds and stop without an error', async () => {
    const attempts: Array<number> = []
    const trySave = (client: PersistedClient) => {
      attempts.push(remainingOf(client))
      return Promise.resolve(
        attempts.length < 3 ? new Error('full') : undefined,
      )
    }
    const retry = (props: { persistedClient: PersistedClient }) =>
      createPersistedClient(remainingOf(props.persistedClient) - 1)

    await expect(
      persistWithRetry({
        persistedClient: createPersistedClient(3),
        trySave,
        retry,
      }),
    ).resolves.toBeUndefined()
    expect(attempts).toStrictEqual([3, 2, 1])
  })

  it('should stop after the first failure when there is no retryer', async () => {
    const trySave = vi
      .fn<() => Promise<Error>>()
      .mockResolvedValue(new Error('full'))

    await expect(
      persistWithRetry({ persistedClient: createPersistedClient(1), trySave }),
    ).resolves.toBeUndefined()
    expect(trySave).toHaveBeenCalledTimes(1)
  })

  it('should stop once the retryer gives up', async () => {
    const trySave = vi
      .fn<() => Promise<Error>>()
      .mockResolvedValue(new Error('full'))
    const retry = vi.fn<() => undefined>().mockReturnValue(undefined)

    await expect(
      persistWithRetry({
        persistedClient: createPersistedClient(1),
        trySave,
        retry,
      }),
    ).resolves.toBeUndefined()
    expect(trySave).toHaveBeenCalledTimes(1)
    expect(retry).toHaveBeenCalledTimes(1)
  })
})
