import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowLeft, Search, Settings, X } from 'lucide-react';
import { isDemoMode, prepareDemoSearch } from '../api/client';
import type { ViewMode } from '../types';
import type { GalleryTab } from '../utils/galleryDisplay';
import type { Translator } from '../utils/i18n';
import { useGalleryDisplay } from './GalleryDisplay';
import ViewToggle from './ViewToggle';

// Matches the compact masthead in gallery.css, including phones turned sideways.
const compactHeader = '(max-width: 730px), (pointer: coarse) and (max-width: 960px) and (max-height: 500px)';

interface Props {
  q: string;
  t: Translator;
  queryFilterChips: string[];
  updateBadgeLabel?: string;
  onQ: (v: string) => void;
  view: ViewMode;
  tab: GalleryTab;
  onTab: (v: GalleryTab) => void;
  onHome: () => void;
  onExplore: () => void;
  onConfig: () => void;
  configOpen: boolean;
  modalOpen: boolean;
  featured?: boolean;
  onFeatured?: () => void;
}

export default function TopBar({
  q, t, queryFilterChips, updateBadgeLabel, onQ, view, tab, onTab,
  onHome, onExplore, onConfig, configOpen, modalOpen, featured, onFeatured,
}: Props) {
  const { displayOpen } = useGalleryDisplay();
  const header = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const bar = header.current!;
    // A gallery reflow can scroll several screens. Resume from that new
    // position without interpreting it as a swipe.
    if (modalOpen || displayOpen) return;
    let edge = Math.max(0, window.scrollY);
    let hidden = bar.hasAttribute('data-away');
    const track = () => {
      const y = Math.max(0, window.scrollY);
      edge = hidden ? Math.max(edge, y) : Math.min(edge, y);
      if (y === 0 || (hidden ? edge - y >= 24 : y - edge >= 24)) {
        hidden = y > 0 && !hidden;
        edge = y;
        bar.toggleAttribute('data-away', hidden);
      }
    };
    track();
    window.addEventListener('scroll', track, { passive: true });
    return () => window.removeEventListener('scroll', track);
  }, [modalOpen, displayOpen]);
  const [searching, setSearching] = useState(false);
  const [compact, setCompact] = useState(() => typeof window !== 'undefined' && window.matchMedia(compactHeader).matches);
  useLayoutEffect(() => {
    const viewport = window.matchMedia(compactHeader);
    const sync = () => setCompact(viewport.matches);
    sync();
    viewport.addEventListener('change', sync);
    return () => viewport.removeEventListener('change', sync);
  }, []);
  const [input, setInput] = useState(q);
  const composing = useRef(false);
  const search = useRef<HTMLInputElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const pointerSearch = useRef(false);
  const openSearch = (byPointer = false) => {
    pointerSearch.current = byPointer;
    setSearching(true);
    search.current?.focus({ preventScroll: true });
    search.current?.select();
  };
  const change = (value: string) => {
    setInput(value);
    if (!composing.current) onQ(value);
  };
  const endSearch = (clear: boolean, restoreFocus: boolean) => {
    if (clear) change('');
    setSearching(false);
    search.current?.blur();
    if (compact && restoreFocus) trigger.current?.focus({ preventScroll: true });
  };
  useLayoutEffect(() => {
    if (searching) search.current?.focus({ preventScroll: true });
  }, [searching]);
  useEffect(() => { if (!composing.current) setInput(q); }, [q]);
  useLayoutEffect(() => {
    if (modalOpen) return;
    const shortcut = (event: KeyboardEvent) => {
      if (event.key !== '/' || event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.metaKey
        || event.ctrlKey || event.altKey || document.querySelector('dialog[open]')
        || (event.target as HTMLElement).closest('input,textarea,select,[contenteditable=true],[role=menu]')) return;
      event.preventDefault();
      openSearch();
    };
    document.addEventListener('keydown', shortcut);
    return () => document.removeEventListener('keydown', shortcut);
  }, [modalOpen]);

  const backToResults = compact && searching;
  const tabs = <ViewToggle t={t} view={view} tab={tab} onTab={onTab} onExplore={onExplore} featured={featured} onFeatured={onFeatured} />;
  return (
    <>
      <header ref={header} className="gallery-header" inert={modalOpen} aria-hidden={modalOpen || undefined}>
        <div className={`gallery-masthead gallery-wrap${searching ? ' is-searching' : ''}`}>
          <button className="gallery-brand" type="button" onClick={onHome} aria-label={`Image Prompt Library · ${t('galleryReturn')}`}>
            <svg className="mark" aria-hidden="true" viewBox="0 0 36 36" fill="currentColor" stroke="none"><path fillRule="evenodd" d="M4 9 25.5 3q2.7-.8 3.4 2.3l.45 1.7H10Q5 7 5 12v13.4L1.7 12q-.55-2.3 2.3-3Z M10.5 9.5h20a3 3 0 0 1 3 3v17a3 3 0 0 1-3 3h-20a3 3 0 0 1-3-3v-17a3 3 0 0 1 3-3Z M10 27.3l6.2-7.5 3.4 3.7 6-8 5.4 6.9V30H10Z M16.5 15.6a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0Z"/></svg>
            <span lang="en"><span className="brand-prefix">Image </span>Prompt Library</span>
          </button>
          {!compact && tabs}
          <div className={`toolbar-search gallery-search${input ? ' has-query' : ''}`} role="search">
            <button type="button" className="search-trigger" ref={trigger}
              onClick={event => backToResults ? endSearch(false, event.detail === 0) : openSearch(event.detail > 0)}
              aria-label={t(backToResults ? 'closeGallerySearch' : 'galleryGoToSearch')} aria-keyshortcuts={backToResults ? undefined : '/'}>
              {backToResults ? <ArrowLeft size={20} aria-hidden="true" /> : <Search size={18} aria-hidden="true" />}
            </button>
            <input ref={search} type="search" enterKeyHint="search" value={input} onChange={event => change(event.currentTarget.value)}
              onFocus={isDemoMode ? prepareDemoSearch : undefined}
              onCompositionStart={() => { composing.current = true; }}
              onCompositionEnd={event => { composing.current = false; change(event.currentTarget.value); }}
              onKeyDown={event => {
                if (composing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
                if (event.key === 'Escape' || event.key === 'Enter') {
                  event.preventDefault();
                  // A phone's Search key submits with Enter too. Only move focus back
                  // for keyboard navigation, not after dismissing the touch keyboard.
                  endSearch(event.key === 'Escape', event.key === 'Escape' || !pointerSearch.current);
                }
              }}
              placeholder={t('gallerySearchHint')} aria-label={t('searchAria')} autoComplete="off" />
            {!input && <kbd aria-hidden="true">/</kbd>}
            <button type="button" className="search-clear" aria-label={input ? t('clearGallerySearch') : t('closeGallerySearch')}
              onClick={event => endSearch(true, event.detail === 0)}><X size={17} /></button>
          </div>
          {compact && tabs}
          <button type="button" className="config-button gallery-config" onClick={onConfig} aria-label={t('config')} title={updateBadgeLabel || t('config')}
            aria-haspopup="dialog" aria-expanded={configOpen} aria-controls="config-drawer">
            <Settings size={18} aria-hidden="true" />
            {updateBadgeLabel && <span className="new-update-dot"><span className="sr-only">{updateBadgeLabel}</span></span>}
          </button>
        </div>
      </header>
      {(queryFilterChips.length > 0 || (q && !searching)) && <div className="gallery-query gallery-wrap" inert={modalOpen}>
        {queryFilterChips.length > 0 && <div className="gallery-query-chips" aria-label={t('currentFilters')}>
          {Array.from(new Set(queryFilterChips)).map(chip => (
            <button key={chip} type="button" onClick={() => change(q.split(/[\s,]+/).filter(token => token !== chip).join(' '))}>
              {chip}<X size={12} aria-hidden="true" />
            </button>
          ))}
        </div>}
        {q && !searching && <button type="button" className="gallery-mobile-query" onClick={event => openSearch(event.detail > 0)}><Search size={14} /><span>{q}</span></button>}
      </div>}
    </>
  );
}
