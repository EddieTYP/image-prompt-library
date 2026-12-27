import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Check, Palette, RotateCcw } from 'lucide-react';
import type { Translator } from '../utils/i18n';
import type { ItemSummary } from '../types';
import { applyDisplay, DEFAULT_DISPLAY, DISPLAY_STORAGE_KEY, loadDisplay, type GalleryDisplay, type GallerySkin } from '../utils/galleryDisplay';
import { mediaUrl } from '../api/client';
import { focusFirstAvailable } from '../hooks/useModalFocus';
import { imageThumbnailPath } from '../utils/images';

const skins = [
  ['paper', 'skinPaper'], ['darkroom', 'skinDarkroom'], ['daylight', 'skinDaylight'],
] as const;
const groups = [
  ['arrangement', 'galleryLayout', [['rows', 'layoutRows'], ['waterfall', 'layoutWaterfall'], ['square', 'layoutSquare']]],
  ['density', 'galleryDensity', [['comfortable', 'densityRoomy'], ['compact', 'densityCompact']]],
  ['captions', 'galleryCaptions', [['title', 'title'], ['details', 'captionDetails'], ['images', 'captionImages']]],
] as const;

interface ReadingPosition {
  card: HTMLElement;
  id?: string;
  center: number;
  scrollY: number;
  panelLeft: boolean;
  row: HTMLElement[];
}

// Only measure hydrated tiles, once per opening. The card element is keyed by
// work id and remains mounted when a long gallery defers its image and tools.
function readingPosition(previous: HTMLElement | null): ReadingPosition | undefined {
  if (window.scrollY < 1) return;
  const top = Math.max(0, document.querySelector('.gallery-header')?.getBoundingClientRect().bottom ?? 0);
  const grid = document.querySelector('.gallery-grid, .explore-masonry, .explore-collection-grid');
  if (!grid || grid.getBoundingClientRect().top >= top) return;
  const target = top + (window.innerHeight - top) * .3;
  const rows = new Map<number, HTMLElement[]>();
  let closest: ReadingPosition | undefined;
  let distance = Infinity;
  for (const media of grid.querySelectorAll<HTMLElement>('.card-media, .explore-collection-card')) {
    const rect = media.getBoundingClientRect();
    if (rect.bottom <= top || rect.top >= window.innerHeight) continue;
    const card = media.closest('article');
    if (!card) continue;
    const row = rows.get(rect.top) ?? [];
    row.push(card);
    rows.set(rect.top, row);
    const center = rect.top + rect.height / 2;
    const x = rect.left + rect.width / 2;
    const score = Math.abs(center - target) + .25 * Math.abs(x - window.innerWidth / 2);
    const focused = card.contains(previous);
    if (!focused && score >= distance) continue;
    const id = card.querySelector<HTMLElement>('[data-card-id]')?.dataset.cardId;
    closest = {
      card, id, center, scrollY: window.scrollY, row: focused ? [] : row,
      // Keep the controls on the same side even when the selected work
      // moves to another column during a live preview.
      panelLeft: x > window.innerWidth / 2,
    };
    if (focused) break;
    distance = score;
  }
  return closest;
}

function restorePosition(position: ReadingPosition, panel?: DOMRect) {
  if (!position.card.isConnected) return;
  const rect = (position.card.querySelector('.card-media') || position.card).getBoundingClientRect();
  const x = rect.left + rect.width / 2;
  const header = document.querySelector('.gallery-header')?.getBoundingClientRect().bottom ?? 0;
  const sheet = panel && panel.top > window.innerHeight / 4;
  const current = rect.top + rect.height / 2;
  const moved = Math.abs(current + window.scrollY - position.center - position.scrollY) > 1;
  // A tall focused image may only have its lower edge in view. Keep that
  // exact crop unless the layout changed or a bottom sheet covers it.
  if (!moved && (!sheet || position.center - rect.height / 2 < panel.top - 32)) {
    if (window.scrollY !== position.scrollY) window.scrollTo(0, position.scrollY);
    return;
  }
  const top = Math.max(0, header) + 32;
  const bottom = sheet ? panel.top - 32 : window.innerHeight - 80;
  let offset = current - Math.max(top, Math.min(position.center, bottom));
  // A row can split in two. Without an explicit keyboard target keep both
  // halves visible when they fit between the masthead and the controls.
  if (position.row.length > 1) {
    const centers = position.row.map(tile => {
      const box = (tile.querySelector('.card-media') || tile).getBoundingClientRect();
      return box.top + box.height / 2;
    });
    const min = Math.max(...centers) - bottom;
    const max = Math.min(...centers) - top;
    if (min <= max) offset = Math.max(min, Math.min(offset, max));
  }
  if (panel && !sheet && x >= panel.left && x <= panel.right && current - offset < panel.bottom
    && window.innerHeight - panel.bottom > 160) {
    offset = current - (panel.bottom + window.innerHeight) / 2;
  }
  if (Math.abs(offset) > 1) window.scrollBy(0, offset);
}

interface DisplayContext {
  display: GalleryDisplay;
  t: Translator;
  open: (previous: HTMLElement | null) => void;
  disabled: boolean;
  displayOpen: boolean;
  position?: ReadingPosition;
  returnCardId?: string;
}

const GalleryContext = createContext<DisplayContext | undefined>(undefined);

export function useGalleryDisplay() {
  const context = useContext(GalleryContext);
  if (!context) throw new Error('Gallery settings require a GalleryProvider');
  return context;
}

export function DisplayButton({ compact = false, leaveSettings }: { compact?: boolean; leaveSettings?: () => void }) {
  const { t, open, disabled } = useGalleryDisplay();
  if (leaveSettings && disabled) return null;
  return (
    <button type="button" className={`display-trigger${compact ? ' is-compact' : ''}`} onClick={event => {
      open(leaveSettings ? document.querySelector('.gallery-config') : event.currentTarget);
      leaveSettings?.();
    }}
      aria-label={t('galleryDisplay')} title={`${t('galleryDisplay')} (T)`} aria-haspopup="dialog" aria-keyshortcuts="t">
      <Palette size={18} aria-hidden="true" /><span>{t('galleryDisplay')}</span>
      {leaveSettings && <kbd aria-hidden="true">T</kbd>}
    </button>
  );
}

function SkinSample({ skin, paths }: { skin: GallerySkin; paths: string[] }) {
  return (
    <span className={`skin-sample sample-${skin}`} aria-hidden="true">
      <span className="sample-header"><i /><i /><i /></span>
      <span className="sample-photos">
        {[0, 1, 2, 3, 4, 5].map(i => (
          <i key={i}>{paths[i] && <img src={paths[i]} alt="" onError={event => { event.currentTarget.hidden = true; }} />}</i>
        ))}
      </span>
    </span>
  );
}

function DisplayDialog({ items, change, onClose, temporary }: {
  items: ItemSummary[]; change: (value: GalleryDisplay) => void;
  onClose: () => void; temporary: boolean;
}) {
  const { t, display, position } = useGalleryDisplay();
  const ref = useRef<HTMLDialogElement>(null);
  const paths = useMemo(() => {
    const index = position ? items.findIndex(item => item.id === position.id) : 0;
    const start = Math.max(0, Math.min(index, items.length - 6));
    return items.slice(start, start + 6).map(item => {
      const path = imageThumbnailPath(item.first_image);
      return path ? mediaUrl(path) : '';
    });
  }, [items, position]);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    if (!dialog.open) {
      dialog.showModal();
      dialog.querySelector<HTMLElement>('[aria-pressed="true"]')?.focus({ preventScroll: true });
    }
  }, []);
  useLayoutEffect(() => {
    if (!position) return;
    // Paper changes the available width, so the grid can resize a second
    // time after React has committed the chosen display settings.
    const dialog = ref.current!;
    const align = () => {
      if (dialog.open) restorePosition(position, dialog.getBoundingClientRect());
    };
    align();
    const observer = new ResizeObserver(align);
    observer.observe(dialog);
    observer.observe(position.card);
    if (position.card.parentElement) observer.observe(position.card.parentElement);
    return () => observer.disconnect();
  }, [position, display]);
  const close = () => {
    ref.current?.close();
    if (position) restorePosition(position);
    onClose();
  };
  return createPortal(
    <dialog className="display-dialog" ref={ref} aria-labelledby="display-title" data-left={position?.panelLeft || undefined}
      onCancel={event => { event.preventDefault(); close(); }}
      onClick={event => {
        if (event.target !== event.currentTarget) return;
        const rect = event.currentTarget.getBoundingClientRect();
        if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) close();
      }}
      onKeyDown={event => {
        event.stopPropagation();
        if (!event.repeat && !event.ctrlKey && !event.metaKey && !event.altKey && !event.nativeEvent.isComposing
          && event.nativeEvent.keyCode !== 229 && event.key.toLowerCase() === 't') {
          event.preventDefault();
          close();
        }
      }}>
      <header>
        <h2 id="display-title">{t('galleryDisplay')}</h2>
        <button type="button" onClick={close}>{t('displayDone')}</button>
      </header>
      <div className="skin-options" role="group" aria-label={t('gallerySkin')}>
        {skins.map(([skin, label]) => (
          <button type="button" key={skin} aria-pressed={display.skin === skin} onClick={() => change({ ...display, skin })}>
            <SkinSample skin={skin} paths={paths} />
            <span>{t(label)}{display.skin === skin && <Check size={14} aria-hidden="true" />}</span>
          </button>
        ))}
      </div>
      <h3 id="library-display-title">{t('libraryDisplay')}</h3>
      <div role="group" aria-labelledby="library-display-title">
        {groups.map(([key, label, choices]) => (
          <div key={key} className="display-group" role="group" aria-label={t(label)}>
            <span>{t(label)}</span>
            {choices.map(([value, text]) => (
              <button type="button" key={value} aria-pressed={display[key] === value} onClick={() => change({ ...display, [key]: value })}>{t(text)}</button>
            ))}
          </div>
        ))}
        <button className="reset-display" type="button" onClick={() => change({ ...DEFAULT_DISPLAY, skin: display.skin })}>
          <RotateCcw size={14} />{t('resetLayout')}
        </button>
      </div>
      {temporary && <p role="status">{t('galleryPreferenceWarning')}</p>}
    </dialog>, document.body,
  );
}

export function GalleryProvider({ t, items, disabled, children }: { t: Translator; items: ItemSummary[]; disabled: boolean; children: ReactNode }) {
  const [display, setDisplay] = useState(loadDisplay);
  const [temporary, setTemporary] = useState(false);
  const [opener, setOpener] = useState<{ previous: HTMLElement | null; position?: ReadingPosition; returnCardId?: string }>();
  const open = useCallback((previous: HTMLElement | null) => {
    const returnCardId = previous?.closest('.item-card')?.querySelector<HTMLElement>('[data-card-id]')?.dataset.cardId;
    setOpener({ previous, returnCardId, position: readingPosition(previous) });
  }, []);
  const value = useMemo<DisplayContext>(() => ({
    t, display, disabled, open, displayOpen: !!opener, position: opener?.position, returnCardId: opener?.returnCardId,
  }), [t, display, disabled, opener, open]);

  useLayoutEffect(() => { applyDisplay(display); }, [display]);
  useLayoutEffect(() => {
    if (disabled) return;
    const shortcut = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.isComposing || event.keyCode === 229 || event.ctrlKey || event.metaKey || event.altKey
        || event.key.toLowerCase() !== 't' || document.querySelector('dialog[open]')
        || (event.target instanceof HTMLElement && (event.target.isContentEditable
          || event.target.closest('input,textarea,select,[role=menu]')))) return;
      event.preventDefault();
      const settings = document.querySelector<HTMLButtonElement>('#config-drawer.open .display-trigger');
      if (settings) settings.click();
      else open(document.activeElement instanceof HTMLElement ? document.activeElement : null);
    };
    document.addEventListener('keydown', shortcut);
    return () => document.removeEventListener('keydown', shortcut);
  }, [disabled, open]);

  const close = () => {
    if (!opener) return;
    setOpener(undefined);
    // Focus can be on an action many screens behind the user's reading
    // position. Keep it only if it is still on screen after reflow.
    const { previous, position } = opener;
    const rect = previous?.getBoundingClientRect();
    const header = document.querySelector('.gallery-header');
    const top = header?.contains(previous) ? 0 : Math.max(0, header?.getBoundingClientRect().bottom ?? 0);
    const visible = rect && rect.bottom > top && rect.top < window.innerHeight;
    focusFirstAvailable([
      visible ? previous : null,
      position?.card.querySelector('.card-select-action, .card-open-hit:not([aria-hidden="true"]), .explore-collection-heading'),
      document.querySelector('.gallery-config'),
    ]);
  };
  const change = (next: GalleryDisplay) => {
    applyDisplay(next);
    setDisplay(next);
    try {
      window.localStorage.setItem(DISPLAY_STORAGE_KEY, JSON.stringify(next));
      setTemporary(false);
    } catch { setTemporary(true); }
  };
  return (
    <GalleryContext.Provider value={value}>
      {children}
      {opener && <DisplayDialog items={items} temporary={temporary} change={change} onClose={close} />}
    </GalleryContext.Provider>
  );
}
