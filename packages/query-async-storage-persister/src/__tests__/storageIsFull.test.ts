import {
  QueryClient,
  QueryObserver,
  dehydrate,
  noop,
} from '@tanstack/query-core'
import { createSizeAndUsageAwareRetryer } from '@tanstack/query-persist-client-core'
import { sleep } from '@tanstack/query-test-utils'
import { describe, expect, it } from 'vitest'
import { createAsyncStoragePersister } from '../index'

function getMockStorage(limitSize: number) {
  const dataSet = new Map<string, string>()
  return {
    getItem(key: string) {
      return Promise.resolve(dataSet.get(key) ?? null)
    },
    setItem(key: string, value: string) {
      const currentSize = Array.from(dataSet.entries()).reduce(
        (n, d) => d[0].length + d[1].length + n,
        0,
      )
      if (
        currentSize - (dataSet.get(key)?.length || 0) + value.length >
        limitSize
      ) {
        return Promise.reject(new Error('exceeded the quota'))
      }
      dataSet.set(key, value)
      return Promise.resolve()
    },
    removeItem(key: string) {
      dataSet.delete(key)
      return Promise.resolve()
    },
  }
}

const N = 2000

describe('createAsyncStoragePersister eviction', () => {
  it('should free space from the largest unused queries and keep the query in use', async () => {
    const queryClient = new QueryClient()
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

    const observer = new QueryObserver(queryClient, { queryKey: ['used'] })
    const unsubscribe = observer.subscribe(noop)

    const persister = createAsyncStoragePersister({
      throttleTime: 0,
      storage: getMockStorage(N * 2),
      retry: createSizeAndUsageAwareRetryer({ queryClient }),
    })

    persister.persistClient({
      buster: 'test-limit',
      timestamp: 1,
      clientState: dehydrate(queryClient),
    })
    await sleep(20)

    const restored = await persister.restoreClient()
    const keys = restored?.clientState.queries.map((query) => query.queryKey[0])
    expect(keys).toContain('used')
    expect(keys).not.toContain('big')

    unsubscribe()
    observer.destroy()
  })

  it('should resolve without throwing when nothing can be saved', async () => {
    const queryClient = new QueryClient()
    await queryClient
      .query({
        queryKey: ['used'],
        queryFn: () => Promise.resolve('u'.repeat(N)),
      })
      .catch(noop)

    const persister = createAsyncStoragePersister({
      throttleTime: 0,
      storage: getMockStorage(N),
      retry: createSizeAndUsageAwareRetryer({ queryClient }),
    })

    const oversized = {
      buster: 'test-limit',
      timestamp: 1,
      clientState: {
        queries: dehydrate(queryClient).queries,
        mutations: [{ state: { data: 'm'.repeat(N) } }],
      },
    }

    await expect(
      persister.persistClient(oversized as never),
    ).resolves.toBeUndefined()
    await sleep(20)
    await expect(persister.restoreClient()).resolves.toBeUndefined()
  })
})
