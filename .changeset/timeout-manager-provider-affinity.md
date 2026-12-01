---
'@tanstack/query-core': patch
---

fix(query-core): bind timer cleanup to the provider that created each timer

Switching `timeoutManager.setTimeoutProvider` at runtime no longer redirects
`clearTimeout`/`clearInterval` for timers created by the previous provider.
Each timer id returned by the manager is now a provider-bound handle that
remembers its originating `TimeoutProvider` and native timer id, so garbage
collection, stale-timeout, polling, and retry-delay timers are always cancelled
on the provider that scheduled them. This prevents both cross-provider id
collisions from cancelling an unrelated timer and old-provider timers from
leaking after their query, observer, or cache entry is torn down. The handle
stays coercible to a number, the default provider path remains a thin wrapper,
and existing custom providers work unchanged.
