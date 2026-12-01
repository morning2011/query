---
'@tanstack/query-persist-client-core': minor
'@tanstack/query-async-storage-persister': patch
'@tanstack/query-sync-storage-persister': patch
---

feat(query-persist-client-core): add `createSizeAndUsageAwareRetryer`, an eviction strategy that frees space from a full storage by dropping the largest queries first and only removing queries the page still uses once the unused ones are gone. Like `removeOldestQuery` it never drops dehydrated mutations and never changes the running cache.

The sync and async storage persisters now share one retry loop (`persistWithRetry`), so the same client and errors produce the same attempts in both. A save that cannot succeed still resolves without throwing, as before.
