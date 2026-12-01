import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { sleep } from '@tanstack/query-test-utils'
import { QueryClient, QueryObserver, timeoutManager } from '..'
import { createRetryer } from '../retryer'
import { TimeoutManager, defaultTimeoutProvider } from '../timeoutManager'
import type { TimeoutCallback, TimeoutProvider } from '../timeoutManager'

/**
 * A deterministic {@link TimeoutProvider} that does not touch the platform
 * timers. Every scheduled timer is recorded so tests can fire it manually and
 * inspect exactly which provider owns it.
 */
interface ControlledProvider extends TimeoutProvider<number> {
  readonly label: string
  readonly timers: Map<
    number,
    { kind: 'timeout' | 'interval'; callback: TimeoutCallback }
  >
  readonly fire: (id: number) => void
  readonly fireAll: () => void
  readonly activeCount: () => number
}

function createControlledProvider(
  label: string,
  startId = 1,
): ControlledProvider {
  const timers = new Map<
    number,
    { kind: 'timeout' | 'interval'; callback: TimeoutCallback }
  >()
  let nextId = startId

  const provider: ControlledProvider = {
    label,
    timers,
    setTimeout: vi.fn<TimeoutProvider<number>['setTimeout']>(
      (callback, _delay) => {
        const id = nextId++
        timers.set(id, { kind: 'timeout', callback })
        return id
      },
    ),
    clearTimeout: vi.fn<TimeoutProvider<number>['clearTimeout']>(
      (timeoutId) => {
        if (timeoutId !== undefined) {
          timers.delete(timeoutId)
        }
      },
    ),
    setInterval: vi.fn<TimeoutProvider<number>['setInterval']>(
      (callback, _delay) => {
        const id = nextId++
        timers.set(id, { kind: 'interval', callback })
        return id
      },
    ),
    clearInterval: vi.fn<TimeoutProvider<number>['clearInterval']>(
      (intervalId) => {
        if (intervalId !== undefined) {
          timers.delete(intervalId)
        }
      },
    ),
    fire(id) {
      const timer = timers.get(id)
      if (!timer) {
        return
      }
      if (timer.kind === 'timeout') {
        timers.delete(id)
      }
      timer.callback()
    },
    fireAll() {
      for (const [id, timer] of [...timers]) {
        if (timer.kind === 'timeout') {
          timers.delete(id)
        }
        timer.callback()
      }
    },
    activeCount() {
      return timers.size
    },
  }

  return provider
}

function activeIntervalIds(provider: ControlledProvider): Array<number> {
  return [...provider.timers.entries()]
    .filter(([, timer]) => timer.kind === 'interval')
    .map(([id]) => id)
}

describe('TimeoutManager provider switching', () => {
  beforeEach(() => {
    // Switching providers after use is a development warning; these tests
    // exercise the supported switch flow and do not assert on logging.
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    timeoutManager.setTimeoutProvider(defaultTimeoutProvider)
    vi.restoreAllMocks()
  })

  describe('timer-provider affinity', () => {
    let manager: TimeoutManager

    beforeEach(() => {
      manager = new TimeoutManager()
    })

    it('cleans up each timer through the provider that created it', () => {
      const first = createControlledProvider('first')
      const second = createControlledProvider('second')

      manager.setTimeoutProvider(first)
      const timeoutId = manager.setTimeout(vi.fn<TimeoutCallback>(), 100)
      const intervalId = manager.setInterval(vi.fn<TimeoutCallback>(), 200)

      // Switch the provider while timers from the first one are still alive.
      manager.setTimeoutProvider(second)
      const secondTimeoutId = manager.setTimeout(vi.fn<TimeoutCallback>(), 300)

      manager.clearTimeout(timeoutId)
      manager.clearInterval(intervalId)

      // Creation and cleanup must use the same provider and native id.
      expect(first.clearTimeout).toHaveBeenCalledWith(1)
      expect(first.clearInterval).toHaveBeenCalledWith(2)
      expect(second.clearTimeout).not.toHaveBeenCalled()
      expect(second.clearInterval).not.toHaveBeenCalled()
      expect(first.activeCount()).toBe(0)

      // A timer created after the switch is cleaned through the new provider.
      manager.clearTimeout(secondTimeoutId)
      expect(second.clearTimeout).toHaveBeenCalledWith(1)
      expect(second.activeCount()).toBe(0)
    })

    it('does not cancel a timer of the new provider when native ids collide', () => {
      const first = createControlledProvider('first')
      const second = createControlledProvider('second')

      manager.setTimeoutProvider(first)
      const oldId = manager.setTimeout(vi.fn<TimeoutCallback>(), 100)

      manager.setTimeoutProvider(second)
      const newId = manager.setTimeout(vi.fn<TimeoutCallback>(), 100)

      // Both providers independently hand out id 1.
      expect(Number(oldId)).toBe(1)
      expect(Number(newId)).toBe(1)

      manager.clearTimeout(oldId)

      // The old timer is cancelled on the old provider...
      expect(first.clearTimeout).toHaveBeenCalledWith(1)
      // ...and the colliding timer on the new provider is left untouched.
      expect(second.clearTimeout).not.toHaveBeenCalled()
      expect(second.timers.has(1)).toBe(true)

      manager.clearTimeout(newId)
      expect(second.clearTimeout).toHaveBeenCalledWith(1)
      expect(second.timers.has(1)).toBe(false)
    })

    it('keeps object timer ids coercible to numbers and routes them to their provider', () => {
      const rawId = { [Symbol.toPrimitive]: () => 42 }
      const provider: TimeoutProvider = {
        setTimeout: vi.fn<TimeoutProvider['setTimeout']>(() => rawId),
        clearTimeout: vi.fn<TimeoutProvider['clearTimeout']>(),
        setInterval: vi.fn<TimeoutProvider['setInterval']>(() => rawId),
        clearInterval: vi.fn<TimeoutProvider['clearInterval']>(),
      }

      manager.setTimeoutProvider(provider)
      const timeoutId = manager.setTimeout(vi.fn<TimeoutCallback>(), 10)

      // The handle stays compatible with code that coerces the id to a number,
      // including the platform's own clearTimeout(Number(id)) interop path.
      expect(Number(timeoutId)).toBe(42)

      manager.clearTimeout(timeoutId)
      expect(provider.clearTimeout).toHaveBeenCalledWith(rawId)

      const intervalId = manager.setInterval(vi.fn<TimeoutCallback>(), 10)
      manager.clearInterval(intervalId)
      expect(provider.clearInterval).toHaveBeenCalledWith(rawId)
    })

    it('still dispatches raw ids to the current provider for backwards compatibility', () => {
      const provider = createControlledProvider('current')
      manager.setTimeoutProvider(provider)

      manager.clearTimeout(999)
      manager.clearInterval(888)

      expect(provider.clearTimeout).toHaveBeenCalledWith(999)
      expect(provider.clearInterval).toHaveBeenCalledWith(888)
    })

    it('lets old-provider timers run on their own clock after a switch', () => {
      const first = createControlledProvider('first')
      const second = createControlledProvider('second')
      const callback = vi.fn<TimeoutCallback>()

      manager.setTimeoutProvider(first)
      const timerId = manager.setTimeout(callback, 100)

      manager.setTimeoutProvider(second)

      first.fire(Number(timerId))
      expect(callback).toHaveBeenCalledTimes(1)
      expect(first.timers.has(1)).toBe(false)
      expect(second.setTimeout).not.toHaveBeenCalled()
    })

    it('supports switching back to a previous provider without cross-clearing', () => {
      const first = createControlledProvider('first')
      const second = createControlledProvider('second')

      manager.setTimeoutProvider(first)
      const firstId = manager.setTimeout(vi.fn<TimeoutCallback>(), 10)

      manager.setTimeoutProvider(second)
      const secondId = manager.setTimeout(vi.fn<TimeoutCallback>(), 10)

      manager.setTimeoutProvider(first)
      const firstAgainId = manager.setTimeout(vi.fn<TimeoutCallback>(), 10)

      manager.clearTimeout(firstId)
      manager.clearTimeout(secondId)
      manager.clearTimeout(firstAgainId)

      expect(first.clearTimeout).toHaveBeenCalledWith(1)
      expect(first.clearTimeout).toHaveBeenCalledWith(2)
      expect(second.clearTimeout).toHaveBeenCalledWith(1)
      expect(first.activeCount()).toBe(0)
      expect(second.activeCount()).toBe(0)
    })
  })

  describe('query work', () => {
    it('stops polling created by the old provider after a runtime switch', async () => {
      const oldProvider = createControlledProvider('query-old')
      const newProvider = createControlledProvider('query-new')
      timeoutManager.setTimeoutProvider(oldProvider)

      const queryFn = vi.fn<() => Promise<string>>(() =>
        Promise.resolve('data'),
      )
      const queryClient = new QueryClient()
      const observer = new QueryObserver(queryClient, {
        queryKey: ['provider-switch', 'polling'],
        queryFn,
        staleTime: Infinity,
        refetchInterval: 1000,
      })

      const unsubscribe = observer.subscribe(vi.fn())

      // The initial fetch runs and the polling interval is live on the old provider.
      await vi.waitFor(() =>
        expect(observer.getCurrentResult().isSuccess).toBe(true),
      )
      // Let the fetch-settled observer update reschedule its interval once.
      await sleep(10)
      expect(activeIntervalIds(oldProvider)).toHaveLength(1)

      const firstIntervalNativeId = activeIntervalIds(oldProvider)[0]!
      expect(
        oldProvider.timers.get(firstIntervalNativeId)?.kind,
      ).toBe('interval')

      // Firing the old provider's interval triggers a background refetch,
      // which reschedules the interval on the same (old) provider.
      oldProvider.fire(firstIntervalNativeId)
      await vi.waitFor(() => expect(queryFn).toHaveBeenCalledTimes(2))
      await sleep(10)

      const currentIntervalIds = activeIntervalIds(oldProvider)
      expect(currentIntervalIds).toHaveLength(1)
      const intervalNativeId = currentIntervalIds[0]!

      // Switch the global timer backend while the query is still observed.
      timeoutManager.setTimeoutProvider(newProvider)

      // An unrelated timer on the new provider reuses the numeric id space.
      const collidingTimer = timeoutManager.setTimeout(vi.fn<TimeoutCallback>(), 10)
      const collidingNativeId = Number(collidingTimer)

      // Unmount the observer: polling must be stopped through the OLD provider.
      unsubscribe()

      expect(oldProvider.clearInterval).toHaveBeenCalledWith(intervalNativeId)
      expect(newProvider.clearInterval).not.toHaveBeenCalled()
      expect(activeIntervalIds(oldProvider)).toStrictEqual([])

      // The new provider's unrelated timer must survive the old observer's teardown.
      expect(newProvider.clearTimeout).not.toHaveBeenCalled()
      expect(newProvider.timers.has(collidingNativeId)).toBe(true)

      // No old-provider interval remains to fire and trigger more fetches.
      oldProvider.fireAll()
      expect(queryFn).toHaveBeenCalledTimes(2)

      queryClient.clear()
    })

    it('clears the garbage-collection timeout through the old provider and spares new tasks', async () => {
      const oldProvider = createControlledProvider('gc-old')
      timeoutManager.setTimeoutProvider(oldProvider)

      const queryClient = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000 } },
      })
      const observer = new QueryObserver(queryClient, {
        queryKey: ['provider-switch', 'gc'],
        queryFn: vi.fn<() => Promise<string>>(() => Promise.resolve('data')),
        staleTime: Infinity,
      })

      const unsubscribe = observer.subscribe(vi.fn())
      await vi.waitFor(() =>
        expect(observer.getCurrentResult().isSuccess).toBe(true),
      )
      await sleep(10)

      // Last observer leaves: the query reschedules its GC timeout on the old
      // provider, replacing the one from the settled fetch.
      unsubscribe()

      const gcIds = [...oldProvider.timers.entries()]
        .filter(([, timer]) => timer.kind === 'timeout')
        .map(([id]) => id)
      expect(gcIds).toHaveLength(1)
      const gcNativeId = gcIds[0]!

      // Switch providers and create a task on the new provider that reuses the
      // exact same native id as the old GC timeout.
      const newProvider = createControlledProvider('gc-new', gcNativeId)
      timeoutManager.setTimeoutProvider(newProvider)
      const colliding = timeoutManager.setTimeout(vi.fn<TimeoutCallback>(), 10)
      expect(Number(colliding)).toBe(gcNativeId)

      // Removing the query from the cache destroys it and clears its GC timer.
      queryClient.removeQueries({ queryKey: ['provider-switch', 'gc'] })

      expect(oldProvider.clearTimeout).toHaveBeenCalledWith(gcNativeId)
      expect(newProvider.clearTimeout).not.toHaveBeenCalled()
      expect(oldProvider.timers.has(gcNativeId)).toBe(false)
      // The colliding task on the new provider was not cancelled.
      expect(newProvider.timers.has(gcNativeId)).toBe(true)
    })

    it('keeps retry delays on the provider that scheduled them across a switch', async () => {
      const oldProvider = createControlledProvider('retry-old')
      const newProvider = createControlledProvider('retry-new')
      timeoutManager.setTimeoutProvider(oldProvider)

      const queryFn = vi
        .fn<() => Promise<string>>()
        .mockRejectedValueOnce(new Error('boom'))
        .mockResolvedValueOnce('recovered')

      const retryer = createRetryer({
        fn: queryFn,
        retry: 1,
        retryDelay: 1000,
        networkMode: 'always',
        canRun: () => true,
      })

      const promise = retryer.start()

      // First attempt fails and the retry delay is scheduled on the old provider.
      await vi.waitFor(() => expect(queryFn).toHaveBeenCalledTimes(1))
      await vi.waitFor(() => expect(oldProvider.setTimeout).toHaveBeenCalledTimes(1))
      const retryTimers = [...oldProvider.timers.entries()].filter(
        ([, timer]) => timer.kind === 'timeout',
      )
      expect(retryTimers).toHaveLength(1)
      const [retryNativeId] = retryTimers[0]!

      // Switch while the retry is waiting.
      timeoutManager.setTimeoutProvider(newProvider)
      expect(newProvider.setTimeout).not.toHaveBeenCalled()

      // Advancing the old provider's clock runs the retry with consistent timing.
      oldProvider.fire(retryNativeId)

      await expect(promise).resolves.toBe('recovered')
      expect(queryFn).toHaveBeenCalledTimes(2)
      expect(newProvider.setTimeout).not.toHaveBeenCalled()
    })
  })
})
