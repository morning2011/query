---
'@tanstack/query-core': patch
---

fix(query-core/streamedQuery): write streamed chunks to the query that owns the fetch

`streamedQuery` updated the cache through `queryClient.setQueryData`, which re-hashes the
query key on every chunk. With a custom `queryKeyHashFn`, those writes resolved to a different
cache entry than the subscribed query, so incremental results only appeared after the stream
ended (or never) and an extra, observer-less cache copy was created. The query function now
keeps a reference to its owning `Query` and writes directly to it, so every chunk reaches the
subscribed observers for all refetch modes. Stale chunks from a cancelled or superseded stream
no longer overwrite the current entry, and no replacement cache copy is created when the entry
is gone.
