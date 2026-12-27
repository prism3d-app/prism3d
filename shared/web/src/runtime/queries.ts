import { matchQuery, type QueryClient, type QueryFilters, QueryObserver, replaceEqualDeep } from "@tanstack/query-core";
import type { ReadValue, RequestContext, Resource, ResourceKey } from "./contracts";

export const ownerKey = (owner: string, key: ResourceKey) => [owner, ...key];

export function affected(
  owner: string,
  keys: readonly ResourceKey[],
  exact: readonly ResourceKey[] = [],
): QueryFilters {
  const filters = [
    ...keys.map((key) => ({ queryKey: ownerKey(owner, key) })),
    ...exact.map((key) => ({ queryKey: ownerKey(owner, key), exact: true })),
  ];
  return {
    queryKey: [owner],
    predicate: (query) => filters.some((filter) => matchQuery(filter, query)),
  };
}

export function refresh(client: QueryClient, filters: QueryFilters) {
  // Both operations change the cache synchronously. Don't yield between cancel and invalidate:
  // a later notice could otherwise leave the very first (no-data) fetch running.
  void client.cancelQueries(filters);
  void client.invalidateQueries(filters);
}

export function sameValue<T>(previous: ReadValue<T> | undefined, next: ReadValue<T>) {
  if (previous?.status !== next.status) return false;
  if (next.status === "ready") {
    return (
      previous.status === "ready" && Object.is(previous.data, next.data) && previous.refreshing === next.refreshing
    );
  }
  if (next.status === "failed") {
    return previous.status === "failed" && Object.is(previous.data, next.data) && previous.error === next.error;
  }
  return true;
}

/**
 * A cached answer keeps its options after its last reader leaves. Build them where no reader is in scope,
 * so they cannot keep the page that read it in memory.
 */
function queryOptions<T>(
  resource: Resource<T>,
  context: (signal: AbortSignal) => RequestContext,
  disconnected: () => boolean,
) {
  const reconcile = resource.reconcile;
  return {
    queryKey: ownerKey(resource.owner.id, resource.key),
    queryFn: ({ signal }: { signal: AbortSignal }) => resource.read(context(signal)),
    ...(resource.oneVisit ? { gcTime: 0 } : {}),
    staleTime: () => (resource.owner.changes && disconnected() ? 0 : (resource.staleTime ?? 5 * 60_000)),
    refetchInterval: () => (disconnected() ? (resource.pollWhileDisconnected ?? false) : false),
    ...(reconcile
      ? {
          structuralSharing: (previous: unknown, incoming: unknown) =>
            replaceEqualDeep(previous, reconcile(previous as T | undefined, incoming as T)),
        }
      : {}),
  };
}

/** Without notices, nothing said whether an answer changed while no one was reading it. */
function changedUnseen<T>(client: QueryClient, { owner, key, staleTime }: Resource<T>) {
  if (owner.changes || staleTime !== undefined) return false;
  return !client
    .getQueryCache()
    .find({ queryKey: ownerKey(owner.id, key), exact: true })
    ?.isActive();
}

/** Query Core retains equal data by reference. Refreshing is reported only when requested. */
export function observe<T>(
  client: QueryClient,
  resource: Resource<T>,
  context: (signal: AbortSignal) => RequestContext,
  disconnected: () => boolean,
  publish: (value: ReadValue<T>) => void,
) {
  const observer = new QueryObserver(client, {
    ...queryOptions(resource, context, disconnected),
    refetchOnMount: changedUnseen(client, resource) ? "always" : true,
  });
  function update() {
    const { error, data, isFetching } = observer.getCurrentResult();
    const next: ReadValue<T> =
      error !== null
        ? { status: "failed", error, data }
        : data === undefined
          ? { status: "loading" }
          : { status: "ready", data, ...(resource.reportRefreshing ? { refreshing: isFetching } : {}) };
    publish(next);
  }
  let started = false;
  const stop = observer.subscribe(() => {
    if (started) update();
  });
  return {
    start: () => {
      started = true;
      update();
    },
    stop,
    retry: () => {
      void observer.refetch({ cancelRefetch: false });
    },
  };
}
