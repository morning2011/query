/**
 * {@link TimeoutManager} does not support passing arguments to the callback.
 *
 * `(_: void)` is the argument type inferred by TypeScript's default typings for
 * `setTimeout(cb, number)`.
 * If we don't accept a single void argument, then
 * `new Promise(resolve => timeoutManager.setTimeout(resolve, N))` is a type error.
 */
export type TimeoutCallback = (_: void) => void

/**
 * Wrapping `setTimeout` is awkward from a typing perspective because platform
 * typings may extend the return type of `setTimeout`. For example, NodeJS
 * typings add `NodeJS.Timeout`; but a non-default `timeoutManager` may not be
 * able to return such a type.
 */
export type ManagedTimerId = number | { [Symbol.toPrimitive]: () => number }

/**
 * The provider-native id carried by a {@link ManagedTimerHandle}.
 */
type ProviderTimerId = ManagedTimerId

/**
 * A timer id returned by {@link TimeoutManager}.
 *
 * Every timer scheduled through the manager is wrapped in a handle that remembers
 * the {@link TimeoutProvider} which created it, alongside the provider-native
 * timer id. When the handle is passed back to `clearTimeout`/`clearInterval`,
 * cleanup is routed to that same provider — even if
 * {@link TimeoutManager.setTimeoutProvider} was called in between.
 *
 * The handle is itself a valid {@link ManagedTimerId}: its
 * `Symbol.toPrimitive` returns the numeric form of the provider-native id, so
 * code that coerces the id with `Number(id)` (for example to call the platform's
 * own `clearTimeout`) keeps working exactly as with a raw id.
 *
 * The handle is intentionally a small per-timer object with no registry: the
 * manager never tracks active timers itself, so the default provider path only
 * pays for one allocation per scheduled timer and no bookkeeping.
 */
class ManagedTimerHandle {
  readonly #provider: TimeoutProvider<any>
  readonly #timerId: ProviderTimerId

  constructor(provider: TimeoutProvider<any>, timerId: ProviderTimerId) {
    this.#provider = provider
    this.#timerId = timerId
  }

  [Symbol.toPrimitive](): number {
    return typeof this.#timerId === 'number'
      ? this.#timerId
      : this.#timerId[Symbol.toPrimitive]()
  }

  /**
   * The provider that scheduled the timer and therefore owns its cancellation.
   * @returns The provider bound to this timer handle.
   */
  get provider(): TimeoutProvider<any> {
    return this.#provider
  }

  /**
   * The raw timer id returned by the owning provider's `setTimeout`/`setInterval`.
   * @returns The provider-native timer id.
   */
  get timerId(): ProviderTimerId {
    return this.#timerId
  }
}

/**
 * Narrows a timer id to a manager-created, provider-bound handle.
 * @param timerId - The id passed to a `TimeoutManager` clear method.
 * @returns `true` when `timerId` is a handle created by this manager.
 */
function isManagedTimerHandle(
  timerId: ManagedTimerId | undefined,
): timerId is ManagedTimerHandle {
  return timerId instanceof ManagedTimerHandle
}

/**
 * Backend for timer functions.
 *
 * Timers are performance-sensitive: short-lived timers (delays under a few seconds) tend to be
 * latency-sensitive, while long-lived ones may benefit more from coalescing — batching timers
 * with similar deadlines together — which the default provider (backed by the platform's global
 * `setTimeout`/`setInterval`) does not do. A custom provider can implement coalescing, and can
 * also support delays longer than the ~24-day maximum of the global `setTimeout`.
 */
export type TimeoutProvider<TTimerId extends ManagedTimerId = ManagedTimerId> =
  {
    /**
     * Schedules `callback` to run once after `delay` milliseconds, like the global `setTimeout`.
     */
    readonly setTimeout: (callback: TimeoutCallback, delay: number) => TTimerId
    /**
     * Cancels a timeout scheduled with `setTimeout`.
     */
    readonly clearTimeout: (timeoutId: TTimerId | undefined) => void

    /**
     * Schedules `callback` to run every `delay` milliseconds, like the global `setInterval`.
     */
    readonly setInterval: (callback: TimeoutCallback, delay: number) => TTimerId
    /**
     * Cancels an interval scheduled with `setInterval`.
     */
    readonly clearInterval: (intervalId: TTimerId | undefined) => void
  }

type SystemTimerId = ReturnType<typeof setTimeout>

export const defaultTimeoutProvider: TimeoutProvider = {
  // We need the wrapper function syntax below instead of direct references to
  // global setTimeout etc.
  //
  // BAD: `setTimeout: setTimeout`
  // GOOD: `setTimeout: (cb, delay) => setTimeout(cb, delay)`
  //
  // If we use direct references here, then anything that wants to spy on or
  // replace the global setTimeout (like tests) won't work since we'll already
  // have a hard reference to the original implementation at the time when this
  // file was imported.
  setTimeout: (callback, delay) => setTimeout(callback, delay),
  clearTimeout: (timeoutId) =>
    clearTimeout(timeoutId as SystemTimerId | undefined),

  setInterval: (callback, delay) => setInterval(callback, delay),
  clearInterval: (intervalId) =>
    clearInterval(intervalId as SystemTimerId | undefined),
}

/**
 * Allows customization of how timeouts are created.
 *
 * `@tanstack/query-core` makes liberal use of timeouts to implement `staleTime`
 * and `gcTime`. The default TimeoutManager provider uses the platform's global
 * `setTimeout` implementation, which is known to have scalability issues with
 * thousands of timeouts on the event loop.
 *
 * If you hit this limitation, consider providing a custom TimeoutProvider that
 * coalesces timeouts.
 */
export class TimeoutManager implements Omit<TimeoutProvider, 'name'> {
  // We cannot have TimeoutManager<T> as we must instantiate it with a concrete
  // type at app boot; and if we leave that type, then any new timer provider
  // would need to support the default provider's concrete timer ID, which is
  // infeasible across environments.
  //
  // We settle for type safety for the TimeoutProvider type, and accept that
  // this class is unsafe internally to allow for extension.
  #provider: TimeoutProvider<any> = defaultTimeoutProvider
  #providerCalled = false

  /**
   * `setTimeoutProvider` can be used to set a custom implementation of the
   * `setTimeout`, `clearTimeout`, `setInterval`, `clearInterval` functions,
   * called a `TimeoutProvider`.
   *
   * This may be useful if you notice event loop performance issues with
   * thousands of queries. A custom TimeoutProvider could also support timer
   * delays longer than the global `setTimeout` maximum delay value of about
   * 24 days.
   *
   * It is recommended to call `setTimeoutProvider` before creating a
   * QueryClient or queries, so that all timers in the application use the same
   * provider consistently. Switching providers at runtime is also safe for
   * timers created through this manager: the id returned by `setTimeout`/
   * `setInterval` is bound to the provider that created it, and
   * `clearTimeout`/`clearInterval` always cancel the timer on that same
   * provider. Timers already scheduled therefore keep running on their original
   * provider and are cleaned up correctly when their query, observer, retry, or
   * cache entry is torn down; a switch only affects timers scheduled afterwards.
   *
   * The affinity guarantee applies to the ids returned by the manager and
   * passed back to its clear methods. If you unwrap an id with `Number(id)` and
   * later clear the raw number through the manager after a switch, the raw id
   * is dispatched to the current provider, as in the platform API.
   * @param provider - The `TimeoutProvider` to use for all timers scheduled from now on.
   * @example
   * ```ts
   * import { timeoutManager, QueryClient } from '@tanstack/query-core'
   * import { CustomTimeoutProvider } from './CustomTimeoutProvider'
   *
   * timeoutManager.setTimeoutProvider(new CustomTimeoutProvider())
   *
   * export const queryClient = new QueryClient()
   * ```
   */
  setTimeoutProvider<TTimerId extends ManagedTimerId>(
    provider: TimeoutProvider<TTimerId>,
  ): void {
    if (process.env.NODE_ENV !== 'production') {
      if (this.#providerCalled && provider !== this.#provider) {
        // Manager-created timer ids are bound to their creating provider (see
        // ManagedTimerHandle), so normal cleanup routes back to the right
        // provider even after a switch. This notice still covers integrations
        // that hold raw/coerced ids or otherwise mix providers: providers may
        // allocate overlapping numeric ids, and a raw id cleared through the
        // current provider can cancel an unrelated timer or be a no-op.
        console.error(
          `[timeoutManager]: Switching provider after calls to previous provider might result in unexpected behavior.`,
          { previous: this.#provider, provider },
        )
      }
    }

    this.#provider = provider
    if (process.env.NODE_ENV !== 'production') {
      this.#providerCalled = false
    }
  }

  /**
   * `setTimeout` schedules a callback to run after approximately `delay`
   * milliseconds, like the global `setTimeout` function. The returned id is a
   * provider-bound handle that can be canceled with {@link TimeoutManager#clearTimeout}.
   *
   * The handle is bound to the provider that created it, so clearing it always
   * reaches that provider even after {@link TimeoutManager#setTimeoutProvider}
   * was called with a different provider. It may be coerced to a number via
   * `Number(id)` for interop with platform timer APIs.
   * @param callback - The function to call when the timeout elapses.
   * @param delay - The time to wait before calling `callback`, in milliseconds.
   * @returns The timer handle, to pass to {@link TimeoutManager#clearTimeout}.
   * @example
   * ```ts
   * import { timeoutManager } from '@tanstack/query-core'
   *
   * const timeoutId = timeoutManager.setTimeout(
   *   () => console.log('ran at:', new Date()),
   *   1000,
   * )
   *
   * const timeoutIdNumber: number = Number(timeoutId)
   * ```
   */
  setTimeout(callback: TimeoutCallback, delay: number): ManagedTimerId {
    if (process.env.NODE_ENV !== 'production') {
      this.#providerCalled = true
    }
    const timerId = this.#provider.setTimeout(callback, delay)
    return new ManagedTimerHandle(this.#provider, timerId)
  }

  /**
   * `clearTimeout` cancels a timeout scheduled with {@link TimeoutManager#setTimeout},
   * like the global `clearTimeout` function. It should be called with the handle
   * returned by `setTimeout`; a manager-created handle is always canceled on the
   * provider that created it, regardless of the currently configured provider.
   *
   * A raw timer id (a number or a primitive-coercible object not created by the
   * manager) is forwarded to the current provider, matching the platform API.
   * @param timeoutId - The timer handle returned by `setTimeout`, a raw timer id, or `undefined`.
   * @example
   * ```ts
   * import { timeoutManager } from '@tanstack/query-core'
   *
   * const timeoutId = timeoutManager.setTimeout(
   *   () => console.log('ran at:', new Date()),
   *   1000,
   * )
   *
   * timeoutManager.clearTimeout(timeoutId)
   * ```
   */
  clearTimeout(timeoutId: ManagedTimerId | undefined): void {
    if (isManagedTimerHandle(timeoutId)) {
      timeoutId.provider.clearTimeout(timeoutId.timerId)
      return
    }
    this.#provider.clearTimeout(timeoutId)
  }

  /**
   * `setInterval` schedules a callback to be called approximately every
   * `delay` milliseconds, like the global `setInterval` function.
   *
   * Like {@link TimeoutManager#setTimeout}, it returns a provider-bound handle
   * that can be coerced to a number and is cleaned up through the provider that
   * created it by {@link TimeoutManager#clearInterval}, even after a provider
   * switch.
   * @param callback - The function to call on every interval.
   * @param delay - The time between calls, in milliseconds.
   * @returns The timer handle, to pass to {@link TimeoutManager#clearInterval}.
   * @example
   * ```ts
   * import { timeoutManager } from '@tanstack/query-core'
   *
   * const intervalId = timeoutManager.setInterval(
   *   () => console.log('ran at:', new Date()),
   *   1000,
   * )
   * ```
   */
  setInterval(callback: TimeoutCallback, delay: number): ManagedTimerId {
    if (process.env.NODE_ENV !== 'production') {
      this.#providerCalled = true
    }
    const timerId = this.#provider.setInterval(callback, delay)
    return new ManagedTimerHandle(this.#provider, timerId)
  }

  /**
   * `clearInterval` can be used to cancel an interval, like the global
   * `clearInterval` function. It should be called with the handle returned by
   * `setInterval`; a manager-created handle is always canceled on the provider
   * that created it, regardless of the currently configured provider.
   *
   * A raw interval id (a number or a primitive-coercible object not created by
   * the manager) is forwarded to the current provider, matching the platform API.
   * @param intervalId - The timer handle returned by `setInterval`, a raw timer id, or `undefined`.
   * @example
   * ```ts
   * import { timeoutManager } from '@tanstack/query-core'
   *
   * const intervalId = timeoutManager.setInterval(
   *   () => console.log('ran at:', new Date()),
   *   1000,
   * )
   *
   * timeoutManager.clearInterval(intervalId)
   * ```
   */
  clearInterval(intervalId: ManagedTimerId | undefined): void {
    if (isManagedTimerHandle(intervalId)) {
      intervalId.provider.clearInterval(intervalId.timerId)
      return
    }
    this.#provider.clearInterval(intervalId)
  }
}

/**
 * Singleton instance of {@link TimeoutManager}, used throughout TanStack Query to schedule and cancel timers.
 */
export const timeoutManager = new TimeoutManager()

/**
 * In many cases code wants to delay to the next event loop tick; this is not
 * mediated by {@link timeoutManager}.
 *
 * This function is provided to make auditing the `tanstack/query-core` for
 * incorrect use of system `setTimeout` easier.
 * @param callback - The function to call on the next event loop tick.
 */
export function systemSetTimeoutZero(callback: TimeoutCallback): void {
  setTimeout(callback, 0)
}
