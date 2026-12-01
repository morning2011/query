---
'@tanstack/query-core': patch
---

fix(query-core): top up missing pages in `queryClient.infiniteQuery` when the fresh cache holds fewer pages than the `pages` option, instead of returning the cache as-is. Only the missing pages are fetched — fresh cached pages are not refetched — and pagination stops at the last available page or the `maxPages` limit.
