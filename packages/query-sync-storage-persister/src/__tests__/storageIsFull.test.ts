import {
  MutationCache,
  QueryCache,
  QueryClient,
  QueryObserver,
  dehydrate,
  noop,
} from '@tanstack/query-core'
import {
  createSizeAndUsageAwareRetryer,
  removeOldestQuery,
} from '@tanstack/query-persist-client-core'
import { sleep } from '@tanstack/query-test-utils'
import { describe, expect, it } from 'vitest'
import { createSyncStoragePersister } from '../index'

function getMockStorage(limitSize?: number) {
  const dataSet = new Map<string, string>()
  return {
    getItem(key: string): string | null {
      const value = dataSet.get(key)
      return value === undefined ? null : value
    },

    setItem(key: string, value: string) {
      if (limitSize !== undefined) {
        const currentSize = Array.from(dataSet.entries()).reduce(
          (n, d) => d[0].length + d[1].length + n,
          0,
        )
        if (
          currentSize - (dataSet.get(key)?.length || 0) + value.length >
          limitSize
        ) {
          throw Error(
            `Failed to execute 'setItem' on 'Storage': Setting the value of '${key}' exceeded the quota.`,
          )
        }
      }
      return dataSet.set(key, value)
    },
    removeItem(key: string) {
      return dataSet.delete(key)
    },
  } as any as Storage
}

describe('create persister', () => {
  it('should store and recover', async () => {
    const queryCache = new QueryCache()
    const mutationCache = new MutationCache()
    const queryClient = new QueryClient({ queryCache, mutationCache })

    const storage = getMockStorage()
    const persister = createSyncStoragePersister({
      throttleTime: 0,
      storage,
    })

    await queryClient
      .query({
        queryKey: ['string'],
        queryFn: () => Promise.resolve('string'),
      })
      .catch(noop)
    await queryClient
      .query({
        queryKey: ['number'],
        queryFn: () => Promise.resolve(1),
      })
      .catch(noop)
    await queryClient
      .query({
        queryKey: ['boolean'],
        queryFn: () => Promise.resolve(true),
      })
      .catch(noop)
    await queryClient
      .query({
        queryKey: ['null'],
        queryFn: () => Promise.resolve(null),
      })
      .catch(noop)
    await queryClient
      .query({
        queryKey: ['array'],
        queryFn: () => Promise.resolve(['string', 0]),
      })
      .catch(noop)

    const persistClient = {
      buster: 'test-buster',
      timestamp: Date.now(),
      clientState: dehydrate(queryClient),
    }
    persister.persistClient(persistClient)
    await sleep(1)
    const restoredClient = await persister.restoreClient()
    expect(restoredClient).toStrictEqual(persistClient)
  })

  it('should clean the old queries when storage full', async () => {
    const queryCache = new QueryCache()
    const mutationCache = new MutationCache()
    const queryClient = new QueryClient({ queryCache, mutationCache })

    const N = 2000
    const storage = getMockStorage(N * 5) // can save 4 items;
    const persister = createSyncStoragePersister({
      throttleTime: 0,
      storage,
      retry: removeOldestQuery,
    })

    await queryClient
      .query({
        queryKey: ['A'],
        queryFn: () => Promise.resolve('A'.repeat(N)),
      })
      .catch(noop)
    await sleep(1)
    await queryClient
      .query({
        queryKey: ['B'],
        queryFn: () => Promise.resolve('B'.repeat(N)),
      })
      .catch(noop)
    await sleep(1)
    await queryClient
      .query({
        queryKey: ['C'],
        queryFn: () => Promise.resolve('C'.repeat(N)),
      })
      .catch(noop)
    await sleep(1)
    await queryClient
      .query({
        queryKey: ['D'],
        queryFn: () => Promise.resolve('D'.repeat(N)),
      })
      .catch(noop)
    await sleep(1)
    await queryClient
      .query({
        queryKey: ['E'],
        queryFn: () => Promise.resolve('E'.repeat(N)),
      })
      .catch(noop)

    const persistClient = {
      buster: 'test-limit',
      timestamp: Date.now(),
      clientState: dehydrate(queryClient),
    }
    persister.persistClient(persistClient)
    await sleep(10)
    const restoredClient = await persister.restoreClient()
    expect(restoredClient?.clientState.queries.length).toBe(4)
    expect(
      restoredClient?.clientState.queries.find((q) => q.queryKey[0] === 'A'),
    ).toBeUndefined()
    expect(
      restoredClient?.clientState.queries.find((q) => q.queryKey[0] === 'B'),
    ).toBeDefined()

    // update query Data
    await queryClient
      .query({
        queryKey: ['A'],
        queryFn: () => Promise.resolve('a'.repeat(N)),
      })
      .catch(noop)
    const updatedPersistClient = {
      buster: 'test-limit',
      timestamp: Date.now(),
      clientState: dehydrate(queryClient),
    }
    persister.persistClient(updatedPersistClient)
    await sleep(10)
    const restoredClient2 = await persister.restoreClient()
    expect(restoredClient2?.clientState.queries.length).toBe(4)
    expect(
      restoredClient2?.clientState.queries.find((q) => q.queryKey[0] === 'A'),
    ).toHaveProperty('state.data', 'a'.repeat(N))
    expect(
      restoredClient2?.clientState.queries.find((q) => q.queryKey[0] === 'B'),
    ).toBeUndefined()
  })

  it('should clear storage as default error handling', async () => {
    const queryCache = new QueryCache()
    const mutationCache = new MutationCache()
    const queryClient = new QueryClient({ queryCache, mutationCache })

    const N = 2000
    const storage = getMockStorage(0)
    const persister = createSyncStoragePersister({
      throttleTime: 0,
      storage,
      retry: removeOldestQuery,
    })

    await queryClient
      .query({
        queryKey: ['A'],
        queryFn: () => Promise.resolve('A'.repeat(N)),
      })
      .catch(noop)
    await sleep(1)

    const persistClient = {
      buster: 'test-limit',
      timestamp: Date.now(),
      clientState: dehydrate(queryClient),
    }
    persister.persistClient(persistClient)
    await sleep(10)
    const restoredClient = await persister.restoreClient()
    expect(restoredClient).toBeUndefined()
  })

  it('should free space from the largest unused queries and keep the query in use', async () => {
    const N = 2000
    const queryClient = new QueryClient()
    // Room for the query in use and a small one, but not for all three at once.
    const storage = getMockStorage(N * 2)
    const retry = createSizeAndUsageAwareRetryer({ queryClient })
    const persister = createSyncStoragePersister({
      throttleTime: 0,
      storage,
      retry,
    })

    await queryClient
      .query({
        queryKey: ['used'],
        queryFn: () => Promise.resolve('u'.repeat(N)),
      })
      .catch(noop)
    await queryClient
      .query({
        queryKey: ['big'],
        queryFn: () => Promise.resolve('b'.repeat(N)),
      })
      .catch(noop)
    await queryClient
      .query({ queryKey: ['small'], queryFn: () => Promise.resolve('s') })
      .catch(noop)

    // The page keeps using `used`; the other two are only in the cache.
    const observer = new QueryObserver(queryClient, { queryKey: ['used'] })
    const unsubscribe = observer.subscribe(noop)

    const persistClient = {
      buster: 'test-limit',
      timestamp: Date.now(),
      clientState: dehydrate(queryClient),
    }
    persister.persistClient(persistClient)
    await sleep(10)

    const restoredClient = await persister.restoreClient()
    const restoredKeys = restoredClient?.clientState.queries.map(
      (query) => query.queryKey[0],
    )
    expect(restoredKeys).toContain('used')
    expect(restoredKeys).not.toContain('big')

    // The running cache is untouched by the eviction.
    expect(queryClient.getQueryData(['big'])).toBe('b'.repeat(N))

    unsubscribe()
    observer.destroy()
  })

  it('should stop retrying and keep the previous entry when nothing can be saved', async () => {
    const N = 2000
    const queryClient = new QueryClient()
    const storage = getMockStorage(N)
    const retry = createSizeAndUsageAwareRetryer({ queryClient })
    const persister = createSyncStoragePersister({
      throttleTime: 0,
      storage,
      retry,
    })

    await queryClient
      .query({
        queryKey: ['used'],
        queryFn: () => Promise.resolve('u'.repeat(N)),
      })
      .catch(noop)

    const previous = {
      buster: 'test-limit',
      timestamp: Date.now(),
      clientState: { queries: [], mutations: [] },
    }
    persister.persistClient(previous)
    await sleep(10)
    expect(persister.restoreClient()).toStrictEqual(previous)

    // A paused mutation is never dropped, so even after every query is evicted the client is still
    // too large to fit. The save gives up quietly and leaves the stored entry as it was.
    const oversized = {
      buster: 'test-limit',
      timestamp: Date.now(),
      clientState: {
        queries: dehydrate(queryClient).queries,
        mutations: [{ state: { data: 'm'.repeat(N) } }],
      },
    }
    persister.persistClient(oversized as never)
    await sleep(10)

    expect(persister.restoreClient()).toStrictEqual(previous)
    // The running cache is untouched.
    expect(queryClient.getQueryData(['used'])).toBe('u'.repeat(N))
  })
})
