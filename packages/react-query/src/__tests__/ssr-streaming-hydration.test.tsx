// cspell:ignore Pipeable
import { PassThrough } from 'node:stream'
import { createKey } from '@tanstack/query-test-utils'
import * as React from 'react'
import { act } from 'react'
import { createRoot, hydrateRoot } from 'react-dom/client'
import { renderToPipeableStream, renderToString } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  QueryClient,
  QueryClientProvider,
  dehydrate,
  hydrate,
  noop,
  useSuspenseInfiniteQuery,
  useSuspenseQuery,
} from '..'
import { setIsServer } from './utils'
import type { DehydrateOptions } from '..'

// These tests exercise the public dehydration/hydration contract end to end:
// a query that is still pending on the server is dehydrated together with its
// in-flight promise, handed over to the browser, and resumed there through
// `hydrate`. They stay on the public API surface (`dehydrate`, `hydrate`, the
// suspense hooks and the React 19 streaming renderer) rather than asserting
// against internal cache bookkeeping.

interface StreamedShell {
  /**
   * The markup available when the shell is flushed, while the Suspense boundary
   * is still suspended. This is the initial HTML a browser receives.
   */
  markup: Promise<string>
  /**
   * Resolves once the whole stream has been flushed and the server render has
   * settled. Await it before releasing the server `QueryClient` so an in-flight
   * boundary is never torn down mid-render.
   */
  finished: Promise<void>
}

function renderShell(
  element: React.ReactElement,
  onStreamError: (error: unknown) => void = noop,
): StreamedShell {
  const shell = new PassThrough()
  const chunks: Array<Buffer> = []
  shell.on('data', (chunk: Buffer) => {
    chunks.push(chunk)
  })

  const markup = new Promise<string>((resolve, reject) => {
    let settled = false
    const { pipe } = renderToPipeableStream(element, {
      // The element is expected to contain static content alongside the
      // Suspense boundary, so React flushes the shell while the boundary is
      // still suspended. We capture the shell markup at that point — the only
      // HTML the browser has when it starts — rather than waiting for the
      // stream to finish and including the post-shell replacement.
      onShellReady() {
        pipe(shell)
        setImmediate(() => {
          if (settled) {
            return
          }
          settled = true
          resolve(Buffer.concat(chunks).toString('utf-8'))
        })
      },
      onShellError: reject,
      onError: onStreamError,
    })
  })

  const finished = new Promise<void>((resolve) => {
    shell.on('end', () => resolve())
  })

  return { markup, finished }
}

function mountInBrowser(
  queryClient: QueryClient,
  element: React.ReactElement,
  container: Element,
) {
  // A streamed Suspense boundary only carries its fallback plus React's
  // out-of-order markers in the initial HTML; the resolved chunks rely on
  // runtime scripts that jsdom does not execute. The handover under test is
  // the dehydrated state delivered through `hydrate`, so the page is mounted
  // with client rendering here and asserted against the restored cache.
  let root: ReturnType<typeof createRoot> | undefined
  act(() => {
    root = createRoot(container)
    root.render(
      <QueryClientProvider client={queryClient}>{element}</QueryClientProvider>,
    )
  })
  return () => {
    act(() => {
      root?.unmount()
    })
  }
}

function hydrateInBrowser(
  queryClient: QueryClient,
  element: React.ReactElement,
  container: Element,
) {
  let root: ReturnType<typeof hydrateRoot> | undefined
  act(() => {
    root = hydrateRoot(
      container,
      <QueryClientProvider client={queryClient}>{element}</QueryClientProvider>,
    )
  })
  return () => {
    act(() => {
      root?.unmount()
    })
  }
}

function createServerClient(dehydrateOptions?: DehydrateOptions) {
  return new QueryClient({
    defaultOptions: {
      dehydrate: {
        // Pending queries carry their in-flight promise across the stream.
        shouldDehydrateQuery: (query) =>
          query.state.status === 'pending' || query.state.status === 'success',
        ...dehydrateOptions,
      },
    },
  })
}

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: Error) => void
}

// A manually controlled promise. Tests keep the server query pending until the
// streamed shell with the Suspense fallback has been captured, then settle it
// explicitly, so timing never depends on a timer racing the renderer.
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

// Flushes the microtask queue so promise reactions (cache updates, suspense
// re-renders) run inside `act`.
function flushMicrotasks(): Promise<void> {
  return act(async () => {})
}

class ErrorCatcher extends React.Component<
  { children: React.ReactNode; onError: (error: Error) => void },
  { error: Error | null }
> {
  override state: { error: Error | null } = { error: null }

  static getDerivedStateFromError(error: Error) {
    return { error }
  }

  override componentDidCatch(error: Error) {
    this.props.onError(error)
  }

  override render() {
    return this.state.error ? (
      <div role="alert">{`caught: ${this.state.error.message}`}</div>
    ) : (
      this.props.children
    )
  }
}

// A static sibling next to the Suspense boundary. It gives React something to
// flush in the streamed shell while the boundary is still suspended, and the
// same element is rendered on both the server and the browser so hydration
// markup matches.
function Shell({ children }: { children: React.ReactNode }) {
  return (
    <main>
      <h1>page shell</h1>
      {children}
    </main>
  )
}

describe('streaming SSR hydration handover', () => {
  let restoreIsServer: (() => void) | undefined

  afterEach(() => {
    restoreIsServer?.()
    restoreIsServer = undefined
    vi.restoreAllMocks()
  })

  // This test runs before any `renderToPipeableStream` call on purpose. In a
  // shared jsdom process, the streaming server renderer registers a renderer
  // that makes a later `hydrateRoot` warn about multiple renderers on the same
  // context provider. Keeping the real-DOM hydration test first lets it run
  // against a clean renderer; the streaming tests below use client rendering.
  it('hydrates a resolved query into matching server markup without a hydration mismatch', async () => {
    const consoleErrorMock = vi.spyOn(console, 'error')
    consoleErrorMock.mockReturnValue(undefined)

    const key = createKey()
    const queryFn = vi.fn<() => Promise<string>>(
      () =>
        new Promise((resolve) =>
          setTimeout(() => resolve('server result'), 15),
        ),
    )

    function Page() {
      const { data } = useSuspenseQuery({ queryKey: key, queryFn })
      return <div>{`data:${data}`}</div>
    }

    // -- Server: let the query finish before rendering so the boundary
    // resolves on the server and the markup carries the final content.
    restoreIsServer = setIsServer(true)
    const serverClient = createServerClient()
    const serverPromise = serverClient
      .query({ queryKey: key, queryFn })
      .catch(noop)
    await new Promise((resolve) => setTimeout(resolve, 20))
    await serverPromise

    const markup = renderToString(
      <QueryClientProvider client={serverClient}>
        <Shell>
          <React.Suspense fallback={<div>loading</div>}>
            <Page />
          </React.Suspense>
        </Shell>
      </QueryClientProvider>,
    )
    expect(markup).toContain('data:server result')
    expect(markup).not.toContain('loading')
    const resolvedDehydrated = dehydrate(serverClient)
    expect(resolvedDehydrated.queries[0]?.state.status).toBe('success')
    restoreIsServer()

    // -- Browser: a real hydration against the server markup. Any mismatch
    // would be reported through console.error by React.
    const container = document.createElement('div')
    container.innerHTML = markup
    const browserClient = new QueryClient()
    hydrate(browserClient, resolvedDehydrated)

    const unmount = hydrateInBrowser(
      browserClient,
      <Shell>
        <React.Suspense fallback={<div>loading</div>}>
          <Page />
        </React.Suspense>
      </Shell>,
      container,
    )

    expect(consoleErrorMock).toHaveBeenCalledTimes(0)
    expect(container.textContent).toContain('data:server result')
    expect(browserClient.getQueryData(key)).toBe('server result')
    // The hydrated cache already holds the result, so the browser never fetches.
    expect(queryFn).toHaveBeenCalledTimes(1)

    unmount()
    serverClient.clear()
    browserClient.clear()
  })

  it('resumes a pending suspense query from the server promise without restarting the fetch', async () => {
    const key = createKey()
    const serverResult = deferred<string>()
    const queryFn = vi.fn<() => Promise<string>>(() => serverResult.promise)

    function Page() {
      const { data, isFetching } = useSuspenseQuery({ queryKey: key, queryFn })
      return <div>{`data:${data} fetching:${String(isFetching)}`}</div>
    }

    // -- Server: start the query and dehydrate while it is still pending.
    restoreIsServer = setIsServer(true)
    const serverClient = createServerClient()
    void serverClient.query({ queryKey: key, queryFn }).catch(noop)

    const pendingDehydrated = dehydrate(serverClient)
    expect(pendingDehydrated.queries[0]?.state.status).toBe('pending')
    expect(pendingDehydrated.queries[0]?.promise).toBeInstanceOf(Promise)

    const streamed = renderShell(
      <QueryClientProvider client={serverClient}>
        <Shell>
          <React.Suspense fallback={<div>loading</div>}>
            <Page />
          </React.Suspense>
        </Shell>
      </QueryClientProvider>,
    )
    const markup = await streamed.markup
    expect(markup).toContain('loading')

    // The shell is out; the server query can now settle and the stream closes.
    serverResult.resolve('server result')
    await streamed.finished
    restoreIsServer()

    // -- Browser: the dehydrated entry is applied before hydration, exactly
    // like a stream entry processed before React takes over.
    const container = document.createElement('div')
    const browserClient = new QueryClient()
    hydrate(browserClient, pendingDehydrated)

    const hydratedQuery = browserClient.getQueryCache().find({ queryKey: key })
    expect(hydratedQuery?.state.status).toBe('pending')
    expect(hydratedQuery?.state.fetchStatus).toBe('fetching')

    const unmount = mountInBrowser(
      browserClient,
      <Shell>
        <React.Suspense fallback={<div>loading</div>}>
          <Page />
        </React.Suspense>
      </Shell>,
      container,
    )

    await flushMicrotasks()

    // The server promise is reused through `initialPromise`: the browser never
    // invokes queryFn itself.
    expect(queryFn).toHaveBeenCalledTimes(1)
    expect(browserClient.getQueryData(key)).toBe('server result')
    expect(container.textContent).toContain('data:server result')
    expect(container.textContent).toContain('fetching:false')

    unmount()
    serverClient.clear()
    browserClient.clear()
  })

  it('keeps newer browser state when an older server snapshot arrives later', async () => {
    const key = createKey()
    const serverResult = deferred<string>()
    const browserResult = deferred<string>()
    const serverQueryFn = vi.fn<() => Promise<string>>(
      () => serverResult.promise,
    )
    const browserQueryFn = vi.fn<() => Promise<string>>(
      () => browserResult.promise,
    )

    function Page({ queryFn }: { queryFn: () => Promise<string> }) {
      const { data } = useSuspenseQuery({ queryKey: key, queryFn })
      return <div>{`data:${data}`}</div>
    }

    // -- Server: render the suspended shell, then let the query resolve and
    // take a success snapshot. It is already stale by the time it reaches the
    // browser.
    restoreIsServer = setIsServer(true)
    const serverClient = createServerClient()
    void serverClient
      .query({ queryKey: key, queryFn: serverQueryFn })
      .catch(noop)
    const streamed = renderShell(
      <QueryClientProvider client={serverClient}>
        <Shell>
          <React.Suspense fallback={<div>loading</div>}>
            <Page queryFn={serverQueryFn} />
          </React.Suspense>
        </Shell>
      </QueryClientProvider>,
    )
    const markup = await streamed.markup
    expect(markup).toContain('loading')

    serverResult.resolve('stale server result')
    await streamed.finished
    const staleDehydrated = dehydrate(serverClient)
    expect(staleDehydrated.queries[0]?.state.status).toBe('success')
    expect(staleDehydrated.queries[0]?.state.data).toBe('stale server result')
    restoreIsServer()

    // -- Browser: the page independently fetches and lands a newer result
    // before the late server entry is applied.
    const container = document.createElement('div')
    const browserClient = new QueryClient()
    const unmount = mountInBrowser(
      browserClient,
      <Shell>
        <React.Suspense fallback={<div>loading</div>}>
          <Page queryFn={browserQueryFn} />
        </React.Suspense>
        ,
      </Shell>,
      container,
    )

    // The browser fetch starts after the server snapshot was taken, so its
    // `dataUpdatedAt` is guaranteed to be newer.
    browserResult.resolve('fresh browser result')
    await flushMicrotasks()
    expect(browserClient.getQueryData(key)).toBe('fresh browser result')
    expect(container.textContent).toContain('data:fresh browser result')
    expect(browserClient.getQueryState(key)?.dataUpdatedAt).toBeGreaterThan(
      staleDehydrated.queries[0]?.state.dataUpdatedAt ?? 0,
    )

    hydrate(browserClient, staleDehydrated)

    // The older server snapshot must not roll the page back, and applying it
    // must not kick off another browser fetch.
    expect(browserClient.getQueryData(key)).toBe('fresh browser result')
    expect(container.textContent).toContain('data:fresh browser result')
    expect(browserQueryFn).toHaveBeenCalledTimes(1)
    expect(serverQueryFn).toHaveBeenCalledTimes(1)

    unmount()
    serverClient.clear()
    browserClient.clear()
  })

  it('does not start a second fetch when the browser query is already fetching', async () => {
    const key = createKey()
    const serverResult = deferred<string>()
    const browserResult = deferred<string>()
    const serverQueryFn = vi.fn<() => Promise<string>>(
      () => serverResult.promise,
    )
    const browserQueryFn = vi.fn<() => Promise<string>>(
      () => browserResult.promise,
    )

    function Page({ queryFn }: { queryFn: () => Promise<string> }) {
      const { data } = useSuspenseQuery({ queryKey: key, queryFn })
      return <div>{`data:${data}`}</div>
    }

    // -- Server: a pending entry whose promise is still in flight.
    restoreIsServer = setIsServer(true)
    const serverClient = createServerClient()
    void serverClient
      .query({ queryKey: key, queryFn: serverQueryFn })
      .catch(noop)
    const pendingDehydrated = dehydrate(serverClient)
    const streamed = renderShell(
      <QueryClientProvider client={serverClient}>
        <Shell>
          <React.Suspense fallback={<div>loading</div>}>
            <Page queryFn={serverQueryFn} />
          </React.Suspense>
        </Shell>
      </QueryClientProvider>,
    )
    const markup = await streamed.markup
    expect(markup).toContain('loading')
    serverResult.resolve('server result')
    await streamed.finished
    restoreIsServer()

    // -- Browser: its own fetch is running when the server entry arrives.
    const container = document.createElement('div')
    const browserClient = new QueryClient()
    void browserClient
      .query({ queryKey: key, queryFn: browserQueryFn })
      .catch(noop)
    expect(browserClient.getQueryState(key)?.fetchStatus).toBe('fetching')

    hydrate(browserClient, pendingDehydrated)
    expect(browserClient.getQueryState(key)?.fetchStatus).toBe('fetching')

    const unmount = mountInBrowser(
      browserClient,
      <Shell>
        <React.Suspense fallback={<div>loading</div>}>
          <Page queryFn={browserQueryFn} />
        </React.Suspense>
        ,
      </Shell>,
      container,
    )

    browserResult.resolve('browser result')
    await flushMicrotasks()

    // Neither the hydration nor the suspending component starts another fetch.
    expect(browserQueryFn).toHaveBeenCalledTimes(1)
    expect(serverQueryFn).toHaveBeenCalledTimes(1)
    expect(browserClient.getQueryData(key)).toBe('browser result')
    expect(container.textContent).toContain('data:browser result')

    unmount()
    serverClient.clear()
    browserClient.clear()
  })

  it('round-trips serializeData/deserializeData for the pending promise and lands the transformed data on the page', async () => {
    const key = createKey()
    const serverDate = new Date('2024-06-01T12:00:00.000Z')
    const serverResult = deferred<Date>()
    const queryFn = vi.fn<() => Promise<Date>>(() => serverResult.promise)

    function Page() {
      const { data } = useSuspenseQuery({ queryKey: key, queryFn })
      return <div>{`date:${data.toISOString()}`}</div>
    }

    restoreIsServer = setIsServer(true)
    const serverClient = createServerClient({
      serializeData: (data) =>
        data instanceof Date ? data.toISOString() : data,
    })
    void serverClient.query({ queryKey: key, queryFn }).catch(noop)
    const pendingDehydrated = dehydrate(serverClient)
    expect(pendingDehydrated.queries[0]?.state.status).toBe('pending')

    const streamed = renderShell(
      <QueryClientProvider client={serverClient}>
        <Shell>
          <React.Suspense fallback={<div>loading</div>}>
            <Page />
          </React.Suspense>
        </Shell>
      </QueryClientProvider>,
    )
    const markup = await streamed.markup
    expect(markup).toContain('loading')

    serverResult.resolve(serverDate)
    await streamed.finished

    // The transported promise carries the serialized representation.
    await expect(pendingDehydrated.queries[0]?.promise).resolves.toBe(
      serverDate.toISOString(),
    )
    restoreIsServer()

    const container = document.createElement('div')
    const browserClient = new QueryClient({
      defaultOptions: {
        hydrate: { deserializeData: (data) => new Date(data as string) },
      },
    })
    hydrate(browserClient, pendingDehydrated)

    const unmount = mountInBrowser(
      browserClient,
      <Shell>
        <React.Suspense fallback={<div>loading</div>}>
          <Page />
        </React.Suspense>
        ,
      </Shell>,
      container,
    )

    await flushMicrotasks()

    const data = browserClient.getQueryData(key)
    expect(data).toBeInstanceOf(Date)
    expect((data as Date).toISOString()).toBe(serverDate.toISOString())
    expect(container.textContent).toContain(`date:${serverDate.toISOString()}`)
    expect(queryFn).toHaveBeenCalledTimes(1)

    unmount()
    serverClient.clear()
    browserClient.clear()
  })

  it('redacts a rejected pending promise by default and surfaces the redacted error on the page', async () => {
    const consoleErrorMock = vi.spyOn(console, 'error')
    consoleErrorMock.mockReturnValue(undefined)

    const key = createKey()
    const sensitiveError = new Error('sensitive database details')
    const serverResult = deferred<never>()
    const queryFn = vi.fn<() => Promise<never>>(() => serverResult.promise)
    const caughtErrors: Array<Error> = []

    function Page() {
      const { data } = useSuspenseQuery({
        queryKey: key,
        queryFn,
        retry: false,
      })
      return <div>{`data:${String(data)}`}</div>
    }

    restoreIsServer = setIsServer(true)
    const serverClient = createServerClient()
    void serverClient
      .query({ queryKey: key, queryFn, retry: false })
      .catch(noop)
    const pendingDehydrated = dehydrate(serverClient)
    expect(pendingDehydrated.queries[0]?.state.status).toBe('pending')

    // The shell is emitted before the query rejects. A rejected suspense promise
    // is reported through the stream's onError hook rather than an error
    // boundary, so the server tree only needs the Suspense boundary.
    const streamed = renderShell(
      <QueryClientProvider client={serverClient}>
        <Shell>
          <React.Suspense fallback={<div>loading</div>}>
            <Page />
          </React.Suspense>
        </Shell>
      </QueryClientProvider>,
      () => undefined,
    )
    const markup = await streamed.markup
    expect(markup).toContain('loading')

    serverResult.reject(sensitiveError)
    await streamed.finished

    await expect(pendingDehydrated.queries[0]?.promise).rejects.toThrow(
      'redacted',
    )
    restoreIsServer()

    const container = document.createElement('div')
    const browserClient = new QueryClient()
    // `retry: false` is applied to the restored query itself: otherwise the
    // client-side default of three retries would re-run after the transported
    // (already redacted) promise rejects.
    hydrate(browserClient, pendingDehydrated, {
      defaultOptions: { queries: { retry: false } },
    })

    const unmount = mountInBrowser(
      browserClient,
      <ErrorCatcher onError={(error) => caughtErrors.push(error)}>
        <Shell>
          <React.Suspense fallback={<div>loading</div>}>
            <Page />
          </React.Suspense>
        </Shell>
      </ErrorCatcher>,
      container,
    )

    await flushMicrotasks()

    expect(caughtErrors).toHaveLength(1)
    expect(caughtErrors[0]?.message).toBe('redacted')
    expect(caughtErrors[0]?.message).not.toBe(sensitiveError.message)
    expect(container.textContent).toContain('caught: redacted')
    expect(container.textContent).not.toContain('sensitive database details')

    // The rejection is attributed to the dehydrated query, not another entry.
    expect(browserClient.getQueryState(key)?.error).toMatchObject({
      message: 'redacted',
    })
    expect(queryFn).toHaveBeenCalledTimes(1)

    unmount()
    serverClient.clear()
    browserClient.clear()
  })

  it('keeps the original error when shouldRedactErrors returns false', async () => {
    const consoleErrorMock = vi.spyOn(console, 'error')
    consoleErrorMock.mockReturnValue(undefined)

    const key = createKey()
    const serverError = new Error('kept server error')
    const serverResult = deferred<never>()
    const queryFn = vi.fn<() => Promise<never>>(() => serverResult.promise)
    const caughtErrors: Array<Error> = []

    function Page() {
      const { data } = useSuspenseQuery({
        queryKey: key,
        queryFn,
        retry: false,
      })
      return <div>{`data:${String(data)}`}</div>
    }

    restoreIsServer = setIsServer(true)
    const serverClient = createServerClient({
      shouldRedactErrors: () => false,
    })
    void serverClient
      .query({ queryKey: key, queryFn, retry: false })
      .catch(noop)
    const pendingDehydrated = dehydrate(serverClient)
    expect(pendingDehydrated.queries[0]?.state.status).toBe('pending')

    const streamed = renderShell(
      <QueryClientProvider client={serverClient}>
        <Shell>
          <React.Suspense fallback={<div>loading</div>}>
            <Page />
          </React.Suspense>
        </Shell>
      </QueryClientProvider>,
      () => undefined,
    )
    const markup = await streamed.markup
    expect(markup).toContain('loading')

    serverResult.reject(serverError)
    await streamed.finished

    await expect(pendingDehydrated.queries[0]?.promise).rejects.toBe(
      serverError,
    )
    restoreIsServer()

    const container = document.createElement('div')
    const browserClient = new QueryClient()
    hydrate(browserClient, pendingDehydrated, {
      defaultOptions: { queries: { retry: false } },
    })

    const unmount = mountInBrowser(
      browserClient,
      <ErrorCatcher onError={(error) => caughtErrors.push(error)}>
        <Shell>
          <React.Suspense fallback={<div>loading</div>}>
            <Page />
          </React.Suspense>
        </Shell>
      </ErrorCatcher>,
      container,
    )

    await flushMicrotasks()

    expect(caughtErrors).toHaveLength(1)
    expect(caughtErrors[0]).toBe(serverError)
    expect(container.textContent).toContain('caught: kept server error')
    expect(browserClient.getQueryState(key)?.error).toBe(serverError)
    expect(queryFn).toHaveBeenCalledTimes(1)

    unmount()
    serverClient.clear()
    browserClient.clear()
  })

  it('preserves the infinite query type and page data across the handover', async () => {
    const key = createKey()
    type Page = { items: Array<string>; nextCursor: number }
    const serverResult = deferred<Page>()
    const infiniteQueryFn = vi.fn<
      (context: { pageParam: number }) => Promise<Page>
    >(({ pageParam }: { pageParam: number }): Promise<Page> => {
      serverResult.resolve({
        items: [`item-${pageParam}`],
        nextCursor: pageParam + 1,
      })
      return serverResult.promise
    })
    const infiniteOptions = {
      queryKey: key,
      queryFn: infiniteQueryFn,
      initialPageParam: 0,
      getNextPageParam: (lastPage: Page) => lastPage.nextCursor,
    }

    function InfinitePage() {
      const {
        data: { pages, pageParams },
      } = useSuspenseInfiniteQuery(infiniteOptions)
      return (
        <div>
          <span>{`pages:${pages.length}`}</span>
          <span>{`items:${pages.map((page) => page.items[0]).join(',')}`}</span>
          <span>{`params:${pageParams.join(',')}`}</span>
        </div>
      )
    }

    restoreIsServer = setIsServer(true)
    const serverClient = createServerClient()
    void serverClient.infiniteQuery(infiniteOptions).catch(noop)

    const pendingDehydrated = dehydrate(serverClient)
    expect(pendingDehydrated.queries[0]?.queryType).toBe('infinite')

    const streamed = renderShell(
      <QueryClientProvider client={serverClient}>
        <Shell>
          <React.Suspense fallback={<div>loading</div>}>
            <InfinitePage />
          </React.Suspense>
        </Shell>
      </QueryClientProvider>,
    )
    const markup = await streamed.markup
    expect(markup).toContain('loading')

    // `queryFn` settled the deferred synchronously; its reaction runs on a
    // microtask and lets the stream finish with the resolved page.
    await streamed.finished
    restoreIsServer()

    const container = document.createElement('div')
    const browserClient = new QueryClient()
    hydrate(browserClient, pendingDehydrated)
    expect(
      browserClient.getQueryCache().find({ queryKey: key })?.queryType,
    ).toBe('infinite')

    const unmount = mountInBrowser(
      browserClient,
      <Shell>
        <React.Suspense fallback={<div>loading</div>}>
          <InfinitePage />
        </React.Suspense>
        ,
      </Shell>,
      container,
    )

    await flushMicrotasks()

    const hydratedQuery = browserClient.getQueryCache().find({ queryKey: key })
    expect(hydratedQuery?.queryType).toBe('infinite')
    expect(browserClient.getQueryData(key)).toStrictEqual({
      pages: [{ items: ['item-0'], nextCursor: 1 }],
      pageParams: [0],
    })
    expect(container.textContent).toContain('pages:1')
    expect(container.textContent).toContain('items:item-0')
    expect(container.textContent).toContain('params:0')
    expect(infiniteQueryFn).toHaveBeenCalledTimes(1)

    unmount()
    serverClient.clear()
    browserClient.clear()
  })
})
