---
'@tanstack/query-core': patch
---

fix(query-core/queriesObserver): memoize the combined `useQueries` result against timestamp-only result changes so an equal-data refetch followed by a re-render no longer re-runs `combine` or sends a redundant notification
