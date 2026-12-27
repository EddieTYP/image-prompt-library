import { memo, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ImagePlus } from 'lucide-react';
import type { ItemSummary } from '../types';
import type { Translator } from '../utils/i18n';
import { layoutGallery } from '../utils/galleryLayout';
import { useGalleryDisplay } from './GalleryDisplay';
import ItemCard from './ItemCard';

interface GridProps {
  items: ItemSummary[];
  t: Translator;
  onOpen: (id: string) => void;
  onFavorite?: (id: string) => void;
  onEdit?: (item: ItemSummary) => void;
  onReuse?: (item: ItemSummary) => void;
  editingItemId?: string;
  onToggleSelection?: (item: ItemSummary) => void;
  selectedIds?: Set<string>;
  onCopyPrompt: (item: ItemSummary) => void;
}

const GalleryGrid = memo(function GalleryGrid({
  items, t, onOpen, onFavorite, onEdit, onReuse, editingItemId,
  onToggleSelection, selectedIds, onCopyPrompt,
}: GridProps) {
  const ref = useRef<HTMLElement>(null);
  const { display: { skin, arrangement, density, captions }, returnCardId, position: reading } = useGalleryDisplay();
  const paper = skin === 'paper';
  const [size, setSize] = useState({ width: typeof window === 'undefined' ? 1024 : 0, mobile: false });
  useLayoutEffect(() => {
    const element = ref.current!;
    const viewport = window.matchMedia('(max-width: 730px)');
    const measure = () => {
      const width = element.clientWidth;
      const mobile = viewport.matches;
      setSize(previous => previous.width === width && previous.mobile === mobile ? previous : { width, mobile });
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    viewport.addEventListener('change', measure);
    measure();
    return () => { observer.disconnect(); viewport.removeEventListener('change', measure); };
  }, [paper]);

  // Keep the hit target for every item in sort order (keyboard navigation,
  // screen readers, focus return). Only mount the heavy media and tools near
  // the viewport. When the display dialog takes focus, keep the original
  // card's controls mounted until the dialog can return focus.
  const [windowRange, setWindowRange] = useState({ start: 0, end: 3000 });
  const windowed = items.length > 48;
  useLayoutEffect(() => {
    if (!windowed) return;
    const element = ref.current!;
    let previous = -1;
    let height = 0;
    const locate = () => {
      const viewport = Math.max(480, window.innerHeight);
      const page = Math.floor(Math.max(0, -element.getBoundingClientRect().top) / viewport);
      if (page === previous && viewport === height) return;
      previous = page;
      height = viewport;
      setWindowRange({ start: (page - 1) * viewport, end: (page + 3) * viewport });
    };
    locate();
    window.addEventListener('scroll', locate, { passive: true });
    window.addEventListener('resize', locate);
    return () => {
      window.removeEventListener('scroll', locate);
      window.removeEventListener('resize', locate);
    };
  }, [windowed, size]);

  const dimensions = useMemo(() => items.map(item => {
    const photo = item.first_image;
    return photo?.width && photo?.height ? photo.width / photo.height : 1;
  }), [items]);
  const layout = useMemo(() => layoutGallery(size.width, dimensions, {
    mobile: size.mobile, arrangement, density, captions, paper,
  }), [size, dimensions, arrangement, density, captions, paper]);

  return (
    <section ref={ref} aria-label={t('cards')} className={`gallery-grid${onToggleSelection ? ' is-selecting' : ''}`}
      style={{ height: layout.height }}>
      {layout.positions.map((position, index) => {
        const item = items[index];
        return <ItemCard key={item.id} t={t} item={item} position={position} captionHeight={layout.captionHeight}
          deferred={windowed && item.id !== returnCardId && item.id !== reading?.id
            && (position.top + position.height + layout.captionHeight < windowRange.start || position.top > windowRange.end)}
          eager={index < (size.mobile ? 4 : 6)} square={arrangement === 'square'} onOpen={onOpen}
          onFavorite={onFavorite} onEdit={onEdit} onReuse={onReuse} editBusy={editingItemId === item.id}
          onToggleSelection={onToggleSelection} isSelecting={Boolean(onToggleSelection)}
          isSelected={Boolean(selectedIds?.has(item.id))} onCopyPrompt={onCopyPrompt}
          showActions={Boolean(onFavorite && onEdit) && !onToggleSelection} />;
      })}
    </section>
  );
});

function FirstWork({ t, onAdd, onOpenConfig }: {
  t: Translator;
  onAdd?: (files: File[]) => void;
  onOpenConfig?: () => void;
}) {
  const picker = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const begin = (files: FileList | null) => {
    if (files?.length) onAdd?.(Array.from(files));
  };
  return (
    <section className={`empty first-run-empty${dragging ? ' is-over' : ''}`}
      onDragOver={event => {
        if (!event.dataTransfer.types.includes('Files')) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'copy';
        setDragging(true);
      }}
      onDragLeave={event => {
        if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) setDragging(false);
      }}
      onDrop={event => {
        event.preventDefault();
        setDragging(false);
        begin(event.dataTransfer.files);
      }}>
      <svg className="empty-prints" width="120" height="86" viewBox="0 0 120 86" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" aria-hidden="true">
        <g transform="rotate(-10 46 43)">
          <rect x="14" y="10" width="57" height="65" rx="1.5" fill="var(--paper)" />
          <path d="M20 16h45v45H20z" stroke="none" fill="var(--tint)" />
          <path d="M20 44l10-8 16 12 9-5 10 5M20 52l13-5 14 6" />
          <circle cx="36" cy="27" r="4" fill="var(--brand)" stroke="none" />
        </g>
        <g transform="rotate(7 75 48)">
          <rect x="39" y="21" width="72" height="54" rx="1.5" fill="var(--paper)" />
          <path d="M45 27h60v37H45z" stroke="none" fill="var(--raised)" />
          <path d="M45 57l7-6 6 2 15-14 12 10 6-4 14 8v11H45z" fill="var(--tint)" stroke="none" />
          <path d="M45 57l7-6 6 2 15-14 12 10 6-4 14 8M73 39l-2 8 4-1-2 7M57 61l11-4 12 2 11-3 14 2" />
          <circle cx="94" cy="36" r="4.5" fill="var(--brand)" stroke="none" />
        </g>
      </svg>
      <h2>{t('addFirstPrompt')}</h2>
      <p>{t('firstRunEmptyHelp')}</p>
      {onAdd && <>
        <input hidden type="file" accept="image/*" ref={picker} aria-label={t('firstRunChooseImage')}
          onChange={event => { begin(event.currentTarget.files); event.currentTarget.value = ''; }} />
        <button type="button" className="empty-primary" onClick={() => picker.current?.click()}>
          <ImagePlus size={18} aria-hidden="true" />{t('firstRunChooseImage')}
        </button>
      </>}
      <details className="first-run-command">
        <summary>{t('firstRunMore')} <ChevronDown size={15} aria-hidden="true" /></summary>
        <p>{t('firstRunSampleHelp')}</p>
        <code>{t('firstRunSampleCommand')}</code>
        {onOpenConfig && <button type="button" onClick={onOpenConfig}>{t('setupGeneration')}</button>}
      </details>
    </section>
  );
}

export default function CardsView({ loading = false, emptyMode, onAdd, onOpenConfig, onOpenArchive, onClearSearch, ...grid }: GridProps & {
  loading?: boolean;
  emptyMode?: 'first-run' | 'no-results' | 'archived' | 'favorites' | 'all-archived';
  onAdd?: (files: File[]) => void;
  onOpenArchive?: () => void;
  onOpenConfig?: () => void;
  onClearSearch?: () => void;
}) {
  const { items, t } = grid;
  if (items.length) return <GalleryGrid {...grid} />;
  if (loading) {
    return (
      <div className="content-loading-state" role="status" aria-label={t('loading')}>
        <span /><span /><span />
      </div>
    );
  }
  if (emptyMode === 'first-run') return <FirstWork t={t} onAdd={onAdd} onOpenConfig={onOpenConfig} />;
  if (emptyMode === 'all-archived') {
    return (
      <section className="empty gallery-empty">
        <h2>{t('allWorksArchived')}</h2>
        <p>{t('allWorksArchivedHelp')}</p>
        <button className="secondary empty-open-archive" type="button" onClick={onOpenArchive}>{t('viewArchived')}</button>
      </section>
    );
  }
  const archiveEmpty = emptyMode === 'archived';
  const favoritesEmpty = emptyMode === 'favorites';
  return (
    <div className="empty gallery-empty">
      <h2>{t(favoritesEmpty ? 'favoriteEmptyTitle' : archiveEmpty ? 'archiveEmptyTitle' : 'noMatchingPrompts')}</h2>
      <p>{t(favoritesEmpty ? 'favoriteEmptyHelp' : archiveEmpty ? 'archiveEmptyHelp' : 'noMatchingPromptsHelp')}</p>
      {onClearSearch && <button className="secondary" onClick={onClearSearch}>{t('clearSearchFilters')}</button>}
    </div>
  );
}
