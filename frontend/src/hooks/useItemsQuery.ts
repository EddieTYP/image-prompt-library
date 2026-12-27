import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api/client';
import type { ItemList, ItemSortMode, ItemSummary } from '../types';
import { DEFAULT_ITEM_SORT } from '../utils/searchSort';

type FavoriteChange = Pick<ItemSummary, 'favorite'> | ItemSummary;

type QueryScope = {
  q: string;
  clusterId?: string;
  tag?: string;
  viewLimit: number;
  sort: ItemSortMode;
  featured: boolean;
};

export function useItemsQuery(q: string, clusterId?: string, tag?: string, viewLimit = 100, reloadKey = 0, sort: ItemSortMode = DEFAULT_ITEM_SORT, featured = false) {
  const [data, setData] = useState<ItemList>({ items: [], total: 0, limit: viewLimit, offset: 0 });
  const [dataScope, setDataScope] = useState<QueryScope>({ q: '', clusterId: undefined, tag: undefined, viewLimit, sort, featured });
  const [settledReloadKey, setSettledReloadKey] = useState<number>();
  const [loading, setLoading] = useState(false);
  const [initialLoading, setInitialLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string>();
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<string>();
  const [hasMore, setHasMore] = useState(false);
  const [appendVersion, setAppendVersion] = useState(0);
  const requestGeneration = useRef(0);
  const scopeSignal = useRef<AbortSignal | undefined>(undefined);
  const loadingMoreRef = useRef(false);
  const nextOffset = useRef(0);
  const refreshingFavorites = useRef<Map<string, FavoriteChange> | undefined>(undefined);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    // A list response may arrive after a newer favorite PATCH. Only overlay
    // changes made during this request, never those from earlier refreshes.
    const favoriteChanges = new Map<string, FavoriteChange>();
    refreshingFavorites.current = favoriteChanges;
    scopeSignal.current = controller.signal;
    requestGeneration.current += 1;
    loadingMoreRef.current = false;
    setLoadingMore(false);
    setLoadMoreError(undefined);
    setHasMore(false);
    setAppendVersion(0);
    const hasVisibleData = data.items.length > 0 || data.total > 0;
    setLoading(true);
    setInitialLoading(!hasVisibleData);
    setRefreshing(hasVisibleData);
    setError(undefined);

    // A save on page 3 must not send the user back to page 1. Keep the
    // current window only for refreshes of exactly the same query.
    const sameScope = dataScope.q === q && dataScope.clusterId === clusterId && dataScope.tag === tag
      && dataScope.sort === sort && dataScope.viewLimit === viewLimit && dataScope.featured === featured;
    const target = sameScope ? Math.max(viewLimit, nextOffset.current) : viewLimit;
    const refresh = async () => {
      const params = { q, cluster: clusterId, tag, sort, ...(featured && { featured }) };
      const first = await api.items({ ...params, limit: Math.min(1000, target) }, controller.signal);
      if (cancelled) return;
      let offset = first.offset + first.items.length;
      let total = first.total;
      const items = first.items.slice();
      if (target > 1000 && first.items.length === 1000 && offset < total) {
        const seen = new Set(items.map(item => item.id));
        while (offset < Math.min(target, total)) {
          const part = await api.items({ ...params, offset, limit: Math.min(1000, target - offset) }, controller.signal);
          if (cancelled) return;
          total = part.total;
          if (!part.items.length || part.offset + part.items.length <= offset) break;
          offset = part.offset + part.items.length;
          for (const item of part.items) {
            if (!seen.has(item.id)) items.push(item);
            seen.add(item.id);
          }
        }
      }
      if (favoriteChanges.size) {
        items.forEach((item, index) => {
          const change = favoriteChanges.get(item.id);
          if (change) items[index] = { ...item, ...change };
        });
      }
      setData({ ...first, total, items });
      setDataScope({ q, clusterId, tag, viewLimit, sort, featured });
      nextOffset.current = offset;
      setHasMore(offset > 0 && offset < total);
    };
    refresh()
      .catch(e => {
        if (!cancelled) setError(String(e));
      })
      .finally(() => {
        if (!cancelled) {
          refreshingFavorites.current = undefined;
          setSettledReloadKey(reloadKey);
          setLoading(false);
          setInitialLoading(false);
          setRefreshing(false);
        }
      });

    return () => { cancelled = true; controller.abort(); requestGeneration.current += 1; };
  }, [q, clusterId, tag, viewLimit, reloadKey, sort, featured]);

  const patchFavorite = useCallback((id: string, favorite: boolean, saved?: ItemSummary) => {
    // Keep the confirmed version for a subsequent batch selection. An
    // optimistic heart alone does not advance the library version.
    const change = saved || { favorite };
    refreshingFavorites.current?.set(id, change);
    setData(current => {
      const index = current.items.findIndex(item => item.id === id);
      if (index < 0 || (!saved && current.items[index].favorite === favorite)) return current;
      const items = current.items.slice();
      items[index] = { ...items[index], ...change };
      return { ...current, items };
    });
    return requestGeneration.current;
  }, []);

  const loadMore = useCallback(async () => {
    if (loadingMoreRef.current || loading || !hasMore || dataScope.q !== q
      || dataScope.clusterId !== clusterId || dataScope.tag !== tag
      || dataScope.viewLimit !== viewLimit || dataScope.sort !== sort || dataScope.featured !== featured) return;
    const generation = requestGeneration.current;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    setLoadMoreError(undefined);
    try {
      const page = await api.items({ q, cluster: clusterId, tag, limit: viewLimit, sort, offset: nextOffset.current, ...(featured && { featured }) }, scopeSignal.current);
      if (generation !== requestGeneration.current) return;
      nextOffset.current = page.offset + page.items.length;
      const seen = new Set(data.items.map(item => item.id));
      const added = page.items.filter(item => {
        if (seen.has(item.id)) return false;
        seen.add(item.id);
        return true;
      });
      setData(current => ({ ...current, total: page.total, items: [...current.items, ...added] }));
      setHasMore(page.items.length > 0 && nextOffset.current < page.total);
      setAppendVersion(version => version + 1);
      return added[0]?.id;
    } catch (e) {
      if (generation === requestGeneration.current) setLoadMoreError(String(e));
    } finally {
      if (generation === requestGeneration.current) {
        loadingMoreRef.current = false;
        setLoadingMore(false);
      }
    }
  }, [loading, hasMore, dataScope, q, clusterId, tag, viewLimit, sort, featured, data.items]);

  return { data, settledReloadKey, loading, initialLoading, refreshing, error, dataScope, patchFavorite, loadMore, loadingMore, loadMoreError, hasMore, appendVersion };
}
