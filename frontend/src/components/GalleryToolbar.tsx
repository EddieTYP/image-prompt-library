import { ArrowDownUp, ChevronDown, Tag } from 'lucide-react';
import { useLayoutEffect, useRef } from 'react';
import { isDemoMode } from '../api/client';
import type { ItemSortMode } from '../types';
import type { Translator } from '../utils/i18n';
import type { GalleryTab } from '../utils/galleryDisplay';
import { sortLabelForMode } from '../utils/searchSort';
import { DisplayButton } from './GalleryDisplay';

const orders: ItemSortMode[] = [
  'created_desc', 'updated_desc', 'created_asc', 'title_asc', 'title_desc', 'source_asc', 'model_asc',
];

export default function GalleryToolbar({ t, tab, searching, featured, count, collection, sort, onSort, filtersOpen, onFilters, catalog }: {
  t: Translator; tab: GalleryTab; searching: boolean; count: number; collection?: string;
  featured?: boolean;
  catalog?: { total: number; open: () => void };
  sort: ItemSortMode; onSort: (next: ItemSortMode) => void; filtersOpen: boolean; onFilters: () => void;
}) {
  const title = tab === 'archived' ? t('scopeArchived') : tab === 'favorites' ? t('scopeFavorites')
    : searching ? t('searchResults') : featured ? t('demoFeaturedTitle') : t('allReferences');
  const toolbar = useRef<HTMLDivElement>(null);
  const sortLabel = sortLabelForMode(sort, t);
  useLayoutEffect(() => {
    const bar = toolbar.current!;
    const heading = bar.querySelector('h1')!;
    // Measure the real title, count and translated sort order, including after
    // web fonts load. Only collapse the sort label if the title would be lost.
    const fit = () => {
      bar.removeAttribute('data-icon-sort');
      if (heading.scrollWidth > heading.clientWidth + 1 || bar.scrollWidth > bar.clientWidth + 8) {
        bar.setAttribute('data-icon-sort', '');
      }
    };
    const observer = new ResizeObserver(fit);
    observer.observe(bar);
    observer.observe(bar.querySelector('.gallery-sort span')!);
    observer.observe(bar.querySelector('.gallery-heading > span')!);
    fit();
    return () => observer.disconnect();
  }, [title, count, collection, sortLabel, catalog?.total]);
  return (
    <div className="gallery-toolbar" ref={toolbar}>
      <div className="gallery-heading">
        <h1>{title}</h1>
        <span aria-live="polite" aria-atomic="true">
          {featured && catalog ? <button type="button" className="demo-total" onClick={catalog.open}
            title={t('allReferences')} aria-label={t('allReferences') + ' · ' + catalog.total}>
            {count} / {catalog.total}
          </button> : count}
          <span className="sr-only"> {t('referencesShown')}</span>
        </span>
      </div>
      <div className="gallery-tools">
        <button className={`filter-button gallery-filter${collection ? ' has-collection' : ''}`} type="button"
          onClick={onFilters} aria-expanded={filtersOpen} aria-controls="filters-drawer" aria-haspopup="dialog"
          aria-label={collection ? `${t('filters')} · ${collection}` : t('filters')} title={collection || t('filters')}>
          <Tag size={16} aria-hidden="true" />
          <span>{collection || t('allCollections')}</span>
          {!collection && <b>{t('collection')}</b>}
          <ChevronDown size={13} aria-hidden="true" />
        </button>
        <label className="gallery-sort" title={sortLabel}>
          <ArrowDownUp size={17} aria-hidden="true" />
          <span>{sortLabel}</span>
          <ChevronDown size={13} aria-hidden="true" />
          <select value={sort} aria-label={t('sortChip')} onChange={event => onSort(event.currentTarget.value as ItemSortMode)}>
            {orders.map(value => <option key={value} value={value}>{sortLabelForMode(value, t)}</option>)}
          </select>
        </label>
        {isDemoMode && <DisplayButton />}
      </div>
    </div>
  );
}
