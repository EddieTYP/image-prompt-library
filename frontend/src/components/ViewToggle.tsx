import { Archive, Compass, Heart, Image, Star } from 'lucide-react';
import type { ViewMode } from '../types';
import type { GalleryTab } from '../utils/galleryDisplay';
import type { Translator } from '../utils/i18n';

interface Navigation {
  view: ViewMode;
  tab: GalleryTab;
  onTab: (tab: GalleryTab) => void;
  onExplore: () => void;
  t: Translator;
  featured?: boolean;
  onFeatured?: () => void;
}

export default function ViewToggle({ view, tab, onTab, onExplore, t, featured, onFeatured }: Navigation) {
  const entries = [
    ['library', 'cards', Image], ['favorites', 'scopeFavorites', Heart], ['archived', 'scopeArchived', Archive],
  ] as const;
  return (
    <nav className="gallery-tabs" aria-label={t('primaryNavigation')}>
      {onFeatured && <button type="button" className="tab-featured" onClick={onFeatured} aria-pressed={featured}
        title={t('demoFeatured')} aria-label={t('demoFeatured')}>
        <Star size={17} aria-hidden="true" /><span>{t('demoFeatured')}</span>
      </button>}
      {entries.map(([key, label, Icon]) => {
        if (onFeatured && key !== 'library') return null;
        const current = view === 'cards' && !featured && tab === key;
        return (
          <button className={`tab-${key}`} type="button" key={key} aria-label={t(label)} title={t(label)}
            aria-pressed={current} onClick={() => onTab(current ? 'library' : key)}>
            <Icon size={17} aria-hidden="true" /><span>{t(label)}</span>
          </button>
        );
      })}
      <button type="button" className="tab-explore" title={t('galleryExplore')} aria-label={t('explore')}
        aria-pressed={view === 'explore'} onClick={view === 'explore' ? () => onTab('library') : onExplore}>
        <Compass size={17} aria-hidden="true" /><span>{t('explore')}</span>
      </button>
    </nav>
  );
}
