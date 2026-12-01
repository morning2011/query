---
id: createSyncStoragePersister
title: createSyncStoragePersister
---

## Deprecated

This plugin is deprecated and will be removed in the next major version.
You can simply use ['@tanstack/query-async-storage-persister'](./createAsyncStoragePersister.md) instead.

## Installation

This utility comes as a separate package and is available under the `'@tanstack/query-sync-storage-persister'` import.

```sh
npm install @tanstack/query-sync-storage-persister @tanstack/react-query-persist-client
```

or

```sh
pnpm add @tanstack/query-sync-storage-persister @tanstack/react-query-persist-client
```

or

```sh
yarn add @tanstack/query-sync-storage-persister @tanstack/react-query-persist-client
```

or

```sh
bun add @tanstack/query-sync-storage-persister @tanstack/react-query-persist-client
```

## Usage

- Import the `createSyncStoragePersister` function
- Create a new syncStoragePersister
- Pass it to the [`persistQueryClient`](./persistQueryClient.md) function

```tsx
import { createSyncStoragePersister } from '@tanstack/query-sync-storage-persister'
import { persistQueryClient } from '@tanstack/react-query-persist-client'

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      gcTime: 24 * 60 * 60 * 1000, // 24 hours
    },
  },
})

const localStoragePersister = createSyncStoragePersister({
  storage: window.localStorage,
})
// const sessionStoragePersister = createSyncStoragePersister({ storage: window.sessionStorage })

persistQueryClient({
  queryClient,
  persister: localStoragePersister,
})
```

## Retries

Persistence can fail, e.g. if the size exceeds the available space on the storage. Errors can be handled gracefully by providing a `retry` function to the persister.

The retry function receives the `persistedClient` it tried to save, as well as the `error` and the `errorCount` as input. It is expected to return a _new_ `PersistedClient`, with which it tries to persist again. If _undefined_ is returned, there will be no further attempt to persist.

```tsx
export type PersistRetryer = (props: {
  persistedClient: PersistedClient
  error: Error
  errorCount: number
}) => PersistedClient | undefined
```

### Predefined strategies

Per default, no retry will occur. You can use one of the predefined strategies to handle retries. They can be imported `from '@tanstack/react-query-persist-client'`:

- `removeOldestQuery`
  - will return a new `PersistedClient` with the oldest query removed.
- `createSizeAndUsageAwareRetryer`
  - will return a new `PersistedClient` with one query removed, chosen from the largest first and dropping queries the page still uses only once the unused ones are gone.

`removeOldestQuery` drops a single query per attempt and does not look at its size, so a storage that is full of a few large entries needs many attempts before the save fits. `createSizeAndUsageAwareRetryer` frees space faster:

```tsx
const localStoragePersister = createSyncStoragePersister({
  storage: window.localStorage,
  retry: removeOldestQuery,
})
```

```tsx
const retry = createSizeAndUsageAwareRetryer({ queryClient })

const localStoragePersister = createSyncStoragePersister({
  storage: window.localStorage,
  retry,
})
```

`createSizeAndUsageAwareRetryer` needs the same `queryClient` that is being persisted. On each failed save it drops one dehydrated query, in this order:

1. Queries the page no longer uses before queries it still uses. A query is in use when the `queryClient` cache still holds it and it has observers, i.e. a mounted component is watching it.
2. Within each group, the largest query first, estimated from its serialized length, so fewer retries and serializations are needed.
3. Ties go to the older `dataUpdatedAt`, then to the `queryHash`, so the choice is deterministic.

Dehydrated mutations are never dropped, because they are usually paused mutations waiting to be restored. When no query is left, the retryer returns `undefined` and the persister stops retrying. The running `queryClient` and its cache are never changed: the retryer only returns a smaller copy of the client that failed to save.

Both persisters share the same retry loop, so the same client and errors produce the same attempts. A save that still fails after the retryer gives up resolves without throwing, and the next cache change triggers a new save.

## API

### `createSyncStoragePersister`

Call this function to create a syncStoragePersister that you can use later with `persistQueryClient`.

```tsx
createSyncStoragePersister(options: CreateSyncStoragePersisterOptions)
```

### `Options`

```tsx
interface CreateSyncStoragePersisterOptions {
  /** The storage client used for setting an retrieving items from cache (window.localStorage or window.sessionStorage) */
  storage: Storage | undefined | null
  /** The key to use when storing the cache */
  key?: string
  /** To avoid spamming,
   * pass a time in ms to throttle saving the cache to disk */
  throttleTime?: number
  /** How to serialize the data to storage */
  serialize?: (client: PersistedClient) => string
  /** How to deserialize the data from storage */
  deserialize?: (cachedString: string) => PersistedClient
  /** How to retry persistence on error **/
  retry?: PersistRetryer
}
```

The default options are:

```tsx
{
  key = `REACT_QUERY_OFFLINE_CACHE`,
  throttleTime = 1000,
  serialize = JSON.stringify,
  deserialize = JSON.parse,
}
```

#### `serialize` and `deserialize` options

There is a limit to the amount of data which can be stored in `localStorage`.
If you need to store more data in `localStorage`, you can override the `serialize` and `deserialize` functions to compress and decompress the data using a library like [lz-string](https://github.com/pieroxy/lz-string/).

```tsx
import { createSyncStoragePersister } from '@tanstack/query-sync-storage-persister'
import { QueryClient } from '@tanstack/react-query'
import { persistQueryClient } from '@tanstack/react-query-persist-client'
import { compress, decompress } from 'lz-string'

const queryClient = new QueryClient({
  defaultOptions: { queries: { staleTime: Infinity } },
})

persistQueryClient({
  queryClient: queryClient,
  persister: createSyncStoragePersister({
    storage: window.localStorage,
    serialize: (data) => compress(JSON.stringify(data)),
    deserialize: (data) => JSON.parse(decompress(data)),
  }),
  maxAge: Infinity,
})
```
