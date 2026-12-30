import { confirmInstalled, pendingUpdate } from './utils/updateSession';
import { hasUnsavedChanges, useUnsavedChanges } from './hooks/useUnsavedChanges';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { Archive, ArchiveRestore, Check, ChevronRight, Ellipsis, FolderInput, Plus, SquareCheck, Sparkles, Star, Tags, Trash2, XCircle } from 'lucide-react';
import { api, demoSelection, isDemoMode } from './api/client';
import DemoActions from './components/DemoActions';
import TopBar from './components/TopBar';
import GalleryToolbar from './components/GalleryToolbar';
import { GalleryProvider, DisplayButton } from './components/GalleryDisplay';
import { statusOf } from './utils/itemEdits';
import { galleryScope, withoutTabOperators, type GalleryTab } from './utils/galleryDisplay';
import FiltersPanel from './components/FiltersPanel';
import ExploreView from './components/ExploreView';
import CardsView from './components/CardsView';
import ItemDetailModal from './components/ItemDetailModal';
import ImageEditPanel from './components/ImageEditPanel';
import ItemEditorModal from './components/ItemEditorModal';
import GenerationPanel, { type GenerationComposerDraft } from './components/GenerationPanel';
import type { GenerationDraftContext } from './types';
import GenerationQueueDrawer from './components/GenerationQueueDrawer';
import ConfigPanel from './components/ConfigPanel';
import BatchActionDialog from './components/BatchActionDialog';
import { useDebouncedValue } from './hooks/useDebouncedValue';
import { useItemsQuery } from './hooks/useItemsQuery';
import { useModalFocus } from './hooks/useModalFocus';
import type { AppConfig, AppUpdateStatus, ClusterRecord, GenerationJobRecord, ItemBatchAction, ItemDetail, ItemSortMode, ItemSummary, TagRecord, TitleSuggestionProvider, ViewMode } from './types';
import { copyTextToClipboard } from './utils/clipboard';
import { DEFAULT_AI_PROVIDER_STORAGE_KEY, availableTitleSuggestionProviders, isTitleSuggestionProvider, resolveDefaultAiProvider } from './utils/defaultAiProvider';
import { localizedDemoTitle } from './utils/demoTitles';
import { readUiPreference, writeUiPreference } from './utils/uiPreferences';
import { DEFAULT_UI_LANGUAGE, UI_LANGUAGE_LABELS, languageForFirstVisit, makeTranslator, normalizeUiLanguage, type UiLanguage } from './utils/i18n';
import { DEFAULT_PROMPT_LANGUAGE, normalizePromptLanguage, resolveCopyPrompt, getPromptCopyLanguageLabel, type PromptCopyLanguage } from './utils/prompts';
import { DEFAULT_ITEM_SORT, parseSearchSortQuery, parseStructuredSearchChips, removeSearchSortOperator } from './utils/searchSort';

const UI_LANGUAGE_STORAGE_KEY = 'image-prompt-library.ui_language';
const PROMPT_LANGUAGE_STORAGE_KEY = 'image-prompt-library.preferred_prompt_language';
const VIEW_STORAGE_KEY = 'image-prompt-library.view_mode.v2';
const FRONTEND_BUILD_VERSION = import.meta.env.VITE_APP_VERSION || '';
const FRONTEND_VERSION_RELOAD_STORAGE_KEY = 'image-prompt-library.frontend_version_reload_target.v1';

type NativeViewTransition = {
  finished: Promise<void>;
};

type ViewTransitionDocument = Document & {
  startViewTransition?: (update: () => void) => NativeViewTransition;
};

function loadPreferredLanguage(): PromptCopyLanguage {
  if (typeof window === 'undefined') return DEFAULT_PROMPT_LANGUAGE;
  return normalizePromptLanguage(readUiPreference(PROMPT_LANGUAGE_STORAGE_KEY));
}

function loadUiLanguage(): UiLanguage {
  if (typeof window === 'undefined') return DEFAULT_UI_LANGUAGE;
  const saved = readUiPreference(UI_LANGUAGE_STORAGE_KEY);
  return saved ? normalizeUiLanguage(saved) : languageForFirstVisit(window.navigator.language);
}

function loadHasChosenUiLanguage() {
  if (isDemoMode || typeof window === 'undefined') return true;
  const saved = readUiPreference(UI_LANGUAGE_STORAGE_KEY);
  return Boolean(saved && saved === normalizeUiLanguage(saved));
}

function loadPreferredView(): ViewMode {
  if (isDemoMode || typeof window === 'undefined') return 'cards';
  const savedView = readUiPreference(VIEW_STORAGE_KEY);
  if (savedView === 'explore' || savedView === 'cards') return savedView;
  return 'cards';
}

function loadDefaultAiProvider(): TitleSuggestionProvider {
  if (typeof window === 'undefined') return 'openai_codex_oauth_native';
  return resolveDefaultAiProvider(readUiPreference(DEFAULT_AI_PROVIDER_STORAGE_KEY), []);
}

const GALLERY_PAGE_SIZE = 96;

function localizedClusterName(cluster: ClusterRecord | undefined, language: UiLanguage) {
  return cluster?.names?.[language] || cluster?.names?.en || cluster?.name || '';
}

function localizeCluster(cluster: ClusterRecord, language: UiLanguage): ClusterRecord {
  const name = localizedClusterName(cluster, language);
  return cluster.name === name ? cluster : { ...cluster, name };
}

function localizeItemForDisplay(item: ItemSummary, language: UiLanguage): ItemSummary {
  const cluster = item.cluster ? localizeCluster(item.cluster, language) : undefined;
  const title = localizedDemoTitle(item, language);
  return cluster === item.cluster && title === item.title ? item : { ...item, cluster, title };
}

export default function App() {
  const [q, setQ] = useState('');
  const [detailReturnLanguage, setDetailReturnLanguage] = useState<{ id: string; language: PromptCopyLanguage; imageId?: string }>();
  const [sort, setSort] = useState<ItemSortMode>('created_desc');
  const [tab, setTab] = useState<GalleryTab>('library');
  const debouncedQ = useDebouncedValue(q);
  const parsedSearchQuery = useMemo(() => parseSearchSortQuery(galleryScope(debouncedQ, tab).query), [debouncedQ, tab]);
  const rawParsedSearchQuery = useMemo(() => parseSearchSortQuery(q), [q]);
  const activeSort = rawParsedSearchQuery.explicitSort ? rawParsedSearchQuery.sort : sort;
  const queryFilterChips = useMemo(() => parseStructuredSearchChips(q), [q]);
  const activeTab = galleryScope(q, tab).active;
  const showingArchivedItems = activeTab === 'archived';
  const [clusterId, setClusterId] = useState<string>();
  const [view, setView] = useState<ViewMode>(loadPreferredView);
  const [showFeatured, setShowFeatured] = useState(isDemoMode);
  const featured = isDemoMode && showFeatured && view === 'cards' && !clusterId && !parsedSearchQuery.q.trim();
  const [viewTransition, setViewTransition] = useState<'to-explore' | 'to-cards'>();
  const viewTransitionTimerRef = useRef<number | undefined>(undefined);
  const viewTransitionRunRef = useRef(0);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [configOpen, setConfigOpen] = useState(false);
  const [focusConfigProviders, setFocusConfigProviders] = useState(false);
  const [clusters, setClusters] = useState<ClusterRecord[]>([]);
  const [clustersLoading, setClustersLoading] = useState(true);
  const clustersRequestRef = useRef(0);
  const [libraryTotal, setLibraryTotal] = useState<number>();
  const [onlyArchived, setOnlyArchived] = useState<boolean>();
  const libraryTotalRequestRef = useRef(0);
  const [tags, setTags] = useState<TagRecord[]>([]);
  const [detailId, setDetailId] = useState<string>();
  const [imageEdit, setImageEdit] = useState<{ item: ItemDetail; image: NonNullable<GenerationDraftContext['referenceImage']> }>();
  useEffect(() => { setDetailReturnLanguage(undefined); }, [detailId]);
  const [editing, setEditing] = useState<ItemDetail | undefined>();
  const [editorOpen, setEditorOpen] = useState(false);
  const [initialImages, setInitialImages] = useState<File[]>();
  const [itemsReloadKey, setItemsReloadKey] = useState(0);
  const [uiLanguage, setUiLanguage] = useState<UiLanguage>(loadUiLanguage);
  const [hasChosenUiLanguage, setHasChosenUiLanguage] = useState(loadHasChosenUiLanguage);
  const [preferredLanguage, setPreferredLanguage] = useState<PromptCopyLanguage>(loadPreferredLanguage);
  const [defaultAiProvider, setDefaultAiProvider] = useState<TitleSuggestionProvider>(loadDefaultAiProvider);
  const [toast, setToast] = useState<{ title: string; tone: 'success' | 'error'; duration?: number }>();
  const [toastClosing, setToastClosing] = useState(false);
  const toastTimerRef = useRef<number | undefined>(undefined);
  const [standaloneGenerationOpen, setStandaloneGenerationOpen] = useState(false);
  const [generationQueueOpen, setGenerationQueueOpen] = useState(false);
  const [generationQueueRefreshKey, setGenerationQueueRefreshKey] = useState(0);
  const [focusedGenerationJobId, setFocusedGenerationJobId] = useState<string>();
  const [generationSourceItem, setGenerationSourceItem] = useState<ItemDetail>();
  const [generationDraft, setGenerationDraft] = useState<GenerationDraftContext>();
  const [providerRefreshKey, setProviderRefreshKey] = useState(0);
  type Composer = { draft: GenerationComposerDraft; item?: ItemDetail; initialDraft?: GenerationDraftContext };
  const composerDraftRef = useRef<Composer | undefined>(undefined);
  // Only additional unsent drafts live here. A queue visit must not displace
  // the launcher's unfinished prompt, even when both jobs have no source item.
  const batchDrafts = useRef(new Map<string, Composer>());
  const lastStandaloneReview = useRef<GenerationComposerDraft['returnTo']>(undefined);
  useUnsavedChanges(batchDrafts.current.size > 0 || Boolean(composerDraftRef.current?.draft.dirty && (!standaloneGenerationOpen || focusedGenerationJobId)));
  const [restoredComposerDraft, setRestoredComposerDraft] = useState<GenerationComposerDraft>();
  const generationJobRequestRef = useRef(0);
  const [generationVisit, setGenerationVisit] = useState(0);
  useLayoutEffect(() => () => { generationJobRequestRef.current += 1; }, [detailId, imageEdit, editorOpen]);
  const editItemRequestRef = useRef(0);
  const [editingItemId, setEditingItemId] = useState<string>();
  const [appConfig, setAppConfig] = useState<AppConfig>();
  const [selectionMode, setSelectionMode] = useState(false);
  const [selection, setSelection] = useState<Map<string, string>>(() => new Map());
  const selectedItemIds = useMemo(() => new Set(selection.keys()), [selection]);
  const [batchActionDialog, setBatchActionDialog] = useState<'tags' | 'move'>();
  const [selectionActionsOpen, setSelectionActionsOpen] = useState(false);
  const selectionActionsRef = useRef<HTMLDivElement>(null);
  const openLastSelectionAction = useRef(false);
  const [batchBusy, setBatchBusy] = useState(false);
  const batchActionInFlightRef = useRef(false);
  const detailDeleteInFlightRef = useRef(false);
  const [updateStatus, setUpdateStatus] = useState<AppUpdateStatus>();
  const { data, settledReloadKey, loading, initialLoading, refreshing, error, dataScope, patchFavorite, loadMore, loadingMore, loadMoreError, hasMore, appendVersion } = useItemsQuery(parsedSearchQuery.q, clusterId, undefined, GALLERY_PAGE_SIZE, itemsReloadKey, activeSort, featured);
  const dataScopeMatches = dataScope.q === parsedSearchQuery.q
    && dataScope.clusterId === clusterId
    && dataScope.viewLimit === GALLERY_PAGE_SIZE
    && dataScope.featured === featured && dataScope.sort === activeSort;
  const selectedCluster = useMemo(() => clusters.find(c => c.id === clusterId), [clusters, clusterId]);
  const t = useMemo(() => makeTranslator(uiLanguage), [uiLanguage]);
  const { containerRef: firstRunLanguageRef, handleModalKeyDown: handleFirstRunLanguageKeyDown } = useModalFocus<HTMLDivElement>(
    () => undefined,
    { active: !hasChosenUiLanguage, fallbackFocusSelector: '.toolbar-search input' },
  );
  const localizedClusters = useMemo(() => clusters.map(cluster => localizeCluster(cluster, uiLanguage)), [clusters, uiLanguage]);
  const localizedData = useMemo(() => ({ ...data, items: data.items.map(item => localizeItemForDisplay(item, uiLanguage)) }), [data, uiLanguage]);
  useLayoutEffect(() => {
    document.documentElement.lang = uiLanguage === 'zh_hant' ? 'zh-Hant' : uiLanguage === 'zh_hans' ? 'zh-Hans' : 'en';
  }, [uiLanguage]);
  useEffect(() => {
    if (isDemoMode || typeof window === 'undefined' || isTitleSuggestionProvider(readUiPreference(DEFAULT_AI_PROVIDER_STORAGE_KEY))) return undefined;
    let cancelled = false;
    api.generationProviders()
      .then(providers => {
        if (cancelled) return;
        const readyProviders = availableTitleSuggestionProviders(providers);
        if (readyProviders.length !== 1) return;
        const selected = readyProviders[0];
        setDefaultAiProvider(selected);
        writeUiPreference(DEFAULT_AI_PROVIDER_STORAGE_KEY, selected);
      })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, []);
  useLayoutEffect(() => {
    const shell = selectionActionsRef.current;
    if (!selectionActionsOpen || !shell) return;
    const actions = Array.from(shell.querySelectorAll<HTMLButtonElement>('[role=menuitem]'));
    const trigger = shell.querySelector<HTMLButtonElement>('[aria-haspopup=menu]');
    actions[openLastSelectionAction.current ? actions.length - 1 : 0]?.focus({ preventScroll: true });
    openLastSelectionAction.current = false;
    const closeOutside = (event: Event) => {
      if (!shell.contains(event.target as Node)) setSelectionActionsOpen(false);
    };
    const navigate = (event: KeyboardEvent) => {
      if (event.key === 'Escape' || event.key === 'Tab') {
        if (event.key === 'Escape') event.preventDefault();
        setSelectionActionsOpen(false);
        trigger?.focus({ preventScroll: true });
        return;
      }
      const current = actions.indexOf(document.activeElement as HTMLButtonElement);
      let next: number;
      switch (event.key) {
        case 'ArrowDown': next = (current + 1) % actions.length; break;
        case 'ArrowUp': next = (current + actions.length - 1) % actions.length; break;
        case 'Home': next = 0; break;
        case 'End': next = actions.length - 1; break;
        default: return;
      }
      event.preventDefault();
      actions[next]?.focus();
    };
    // The wide toolbar replaces More with its individual actions.
    const resize = new ResizeObserver(() => {
      if (!shell.isConnected || shell.getClientRects().length) return;
      setSelectionActionsOpen(false);
      shell.closest('.selection-toolbar')?.querySelector<HTMLButtonElement>('.selection-toolbar-cancel')?.focus({ preventScroll: true });
    });
    resize.observe(shell);
    document.addEventListener('pointerdown', closeOutside);
    document.addEventListener('focusin', closeOutside);
    shell.addEventListener('keydown', navigate);
    return () => {
      resize.disconnect();
      document.removeEventListener('pointerdown', closeOutside);
      document.removeEventListener('focusin', closeOutside);
      shell.removeEventListener('keydown', navigate);
    };
  }, [selectionActionsOpen]);
  useEffect(() => () => {
    if (viewTransitionTimerRef.current !== undefined) window.clearTimeout(viewTransitionTimerRef.current);
    document.documentElement.removeAttribute('data-view-transition');
  }, []);
  const refreshClusters = useCallback(async () => {
    const requestId = clustersRequestRef.current + 1;
    clustersRequestRef.current = requestId;
    setClustersLoading(true);
    try {
      const nextClusters = await api.clusters();
      if (clustersRequestRef.current === requestId) setClusters(nextClusters);
    } catch {
      if (clustersRequestRef.current === requestId) setClusters([]);
    } finally {
      if (clustersRequestRef.current === requestId) setClustersLoading(false);
    }
  }, []);
  const refreshLibraryTotal = useCallback(async (knownTotal?: number) => {
    const requestId = libraryTotalRequestRef.current + 1;
    libraryTotalRequestRef.current = requestId;
    setOnlyArchived(undefined);
    try {
      const result = knownTotal === undefined ? await api.items({ limit: 1 }) : { total: knownTotal };
      if (libraryTotalRequestRef.current !== requestId) return;
      setLibraryTotal(result.total);
      // Only an otherwise empty local gallery needs this distinction.
      if (result.total || isDemoMode) {
        setOnlyArchived(false);
      } else {
        const archived = await api.items({ archived: true, limit: 1 });
        if (libraryTotalRequestRef.current === requestId) setOnlyArchived(archived.total > 0);
      }
    } catch {
      // A failed supplemental count must never block access to the empty gallery.
      if (libraryTotalRequestRef.current === requestId) setOnlyArchived(false);
    }
  }, []);
  const refreshTags = () => api.tags().then(setTags).catch(() => setTags([]));
  const refreshAppConfig = () => api.config().then(setAppConfig).catch(() => setAppConfig(undefined));
  const refreshUpdateStatus = useCallback((refresh = false) => api.updateStatus(refresh).then(status => {
    setUpdateStatus(status);
    return status;
  }).catch(() => {
    setUpdateStatus(current => current
      ? { ...current, error: 'Could not check for updates', update_available: false }
      : {
        current_version: 'unknown',
        latest_version: null,
        update_available: false,
        checked_at: new Date().toISOString(),
        error: 'Could not check for updates',
        update_capability: 'unknown',
        update_reason: 'request_failed',
        service_mode: 'unknown',
        active_generation_jobs: { running: 0, queued: 0 },
        can_restart: false,
        requires_manual_restart: true,
      });
    return undefined;
  }), []);
  const handleUpdateInstalled = useCallback((targetVersion: string) => {
    setUpdateStatus(current => current ? { ...current, current_version: targetVersion, update_available: false } : current);
  }, []);
  useEffect(() => { refreshClusters(); refreshTags(); refreshAppConfig(); refreshUpdateStatus(); }, [refreshClusters, refreshUpdateStatus]);
  const countedReload = useRef(-1);
  useEffect(() => {
    if (initialLoading || loading || settledReloadKey !== itemsReloadKey || (!error && !dataScopeMatches)) return;
    // The unfiltered gallery already computed the exact count in its snapshot.
    // Filtered views need a separate library count only after a mutation.
    if (isDemoMode) {
      if (!error && !dataScope.q && !dataScope.clusterId) {
        if (dataScope.featured) void demoSelection().then(selection => setLibraryTotal(selection.total));
        else setLibraryTotal(data.total);
      }
      return;
    }
    const fullList = !error && !dataScope.q && !dataScope.clusterId && !dataScope.tag;
    if (!fullList && countedReload.current === itemsReloadKey) return;
    countedReload.current = itemsReloadKey;
    void refreshLibraryTotal(fullList ? data.total : undefined);
  }, [initialLoading, loading, settledReloadKey, error, dataScopeMatches, dataScope, data.total, itemsReloadKey, refreshLibraryTotal]);
  useEffect(() => {
    if (isDemoMode || !FRONTEND_BUILD_VERSION || FRONTEND_BUILD_VERSION === 'demo') return;
    api.health().then(({ version: serverVersion, trial }) => {
      if (trial || pendingUpdate() || hasUnsavedChanges()) return;
      if (serverVersion === FRONTEND_BUILD_VERSION && confirmInstalled(serverVersion)) {
        setToast({ title: t('updateInstalled') + ' ' + serverVersion, tone: 'success', duration: 4500 });
      }
      if (!serverVersion || serverVersion === 'demo' || serverVersion === FRONTEND_BUILD_VERSION) {
        window.sessionStorage.removeItem(FRONTEND_VERSION_RELOAD_STORAGE_KEY);
        return;
      }
      if (serverVersion !== FRONTEND_BUILD_VERSION && window.sessionStorage.getItem(FRONTEND_VERSION_RELOAD_STORAGE_KEY) === serverVersion) return;
      window.sessionStorage.setItem(FRONTEND_VERSION_RELOAD_STORAGE_KEY, serverVersion);
      const currentUrl = new URL(window.location.href);
      currentUrl.searchParams.set('_ipl_refresh', serverVersion);
      currentUrl.searchParams.set('_ipl_ts', Date.now().toString());
      window.location.replace(currentUrl.toString());
    }).catch(() => undefined);
  }, []);
  useEffect(() => {
    if (toastTimerRef.current !== undefined) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = undefined;
    setToastClosing(false);
    if (!toast) return undefined;
    toastTimerRef.current = window.setTimeout(() => {
      toastTimerRef.current = undefined;
      if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        setToast(undefined);
        return;
      }
      setToastClosing(true);
      toastTimerRef.current = window.setTimeout(() => {
        toastTimerRef.current = undefined;
        setToast(undefined);
      }, 180);
    }, toast.duration ?? 2600);
    return () => {
      if (toastTimerRef.current !== undefined) window.clearTimeout(toastTimerRef.current);
      toastTimerRef.current = undefined;
    };
  }, [toast]);
  const selectCluster = (c: ClusterRecord) => {
    if (selectionMode) exitSelectionMode();
    setShowFeatured(false);
    setClusterId(c.id);
    updateView('cards');
    window.scrollTo(0, 0);
  };
  const handleFilterSelect = (c: ClusterRecord) => selectCluster(c);
  const clearCluster = () => {
    if (selectionMode) exitSelectionMode();
    setClusterId(undefined);
  };
  const saved = () => { refreshClusters(); refreshTags(); setItemsReloadKey(k => k + 1); };
  const clearSelection = () => setSelection(new Map());
  const exitSelectionMode = () => { setBatchActionDialog(undefined); setSelectionActionsOpen(false); setSelectionMode(false); clearSelection(); };
  const deleted = () => { setDetailId(undefined); setEditing(undefined); setFocusedGenerationJobId(undefined); setGenerationSourceItem(undefined); exitSelectionMode(); refreshClusters(); refreshTags(); setItemsReloadKey(k => k + 1); };
  const refreshAfterBatch = () => { refreshClusters(); refreshTags(); setItemsReloadKey(k => k + 1); };
  const updatePreferredLanguage = (language: PromptCopyLanguage) => {
    setDetailReturnLanguage(undefined);
    setPreferredLanguage(language);
    writeUiPreference(PROMPT_LANGUAGE_STORAGE_KEY, language);
  };
  const updateUiLanguage = (language: UiLanguage) => {
    setUiLanguage(language);
    if (isDemoMode && activeSort.startsWith('title_')) setItemsReloadKey(key => key + 1);
    writeUiPreference(UI_LANGUAGE_STORAGE_KEY, language);
  };
  const updateDefaultAiProvider = (provider: TitleSuggestionProvider) => {
    setDefaultAiProvider(provider);
    writeUiPreference(DEFAULT_AI_PROVIDER_STORAGE_KEY, provider);
  };
  const cancelPendingEdit = useCallback(() => {
    editItemRequestRef.current += 1;
    setEditingItemId(undefined);
  }, []);
  const chooseFirstRunLanguage = (language: UiLanguage) => {
    updateUiLanguage(language);
    setHasChosenUiLanguage(true);
  };
  const updateView = (nextView: ViewMode) => {
    if (nextView === view) return;
    cancelPendingEdit();
    const direction = nextView === 'explore' ? 'to-explore' : 'to-cards';
    const commitView = () => {
      if (nextView !== 'cards') exitSelectionMode();
      if (nextView === 'explore') setClusterId(undefined);
      setView(nextView);
      writeUiPreference(VIEW_STORAGE_KEY, nextView);
    };
    if (viewTransitionTimerRef.current !== undefined) window.clearTimeout(viewTransitionTimerRef.current);
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const transitionDocument = document as ViewTransitionDocument;
    // WebKit can close the page when snapshotting a long gallery or Explore
    // search results. Use the existing CSS transition there in both directions.
    const useSnapshots = !reducedMotion && navigator.vendor !== 'Apple Computer, Inc.';
    if (useSnapshots && transitionDocument.startViewTransition) {
      const run = ++viewTransitionRunRef.current;
      document.documentElement.dataset.viewTransition = direction;
      try {
        const transition = transitionDocument.startViewTransition(() => {
          flushSync(commitView);
        });
        void transition.finished.finally(() => {
          if (viewTransitionRunRef.current === run) {
            document.documentElement.removeAttribute('data-view-transition');
          }
        }).catch(() => undefined);
        return;
      } catch {
        document.documentElement.removeAttribute('data-view-transition');
      }
    }
    setViewTransition(direction);
    commitView();
    viewTransitionTimerRef.current = window.setTimeout(() => {
      viewTransitionTimerRef.current = undefined;
      setViewTransition(undefined);
    }, 220);
  };
  const navigateGallery = (next: GalleryTab | 'explore', reset = false, selection = false) => {
    if (batchActionInFlightRef.current) return;
    cancelPendingEdit();
    if (selectionMode) exitSelectionMode();
    setClusterId(undefined);
    setQ(current => reset ? '' : withoutTabOperators(current));
    setShowFeatured(selection);
    setTab(next === 'explore' ? 'library' : next);
    updateView(next === 'explore' ? 'explore' : 'cards');
    window.scrollTo(0, 0);
  };
  const openFeatured = () => navigateGallery('library', true, true);
  const changeSearch = (value: string) => {
    if (batchActionInFlightRef.current) return;
    if (selectionMode) exitSelectionMode();
    cancelPendingEdit();
    setQ(value);
    window.scrollTo(0, 0);
  };
  const updateSort = (nextSort: ItemSortMode) => {
    window.scrollTo(0, 0);
    setSort(nextSort);
    setQ(current => removeSearchSortOperator(current));
  };
  const showCopyToast = (success: boolean) => {
    setToast({ title: success ? t('copySuccess') : t('copyFailed'), tone: success ? 'success' : 'error', duration: 1800 });
  };
  const copyPrompt = useCallback(async (item: ItemSummary) => {
    const prompt = resolveCopyPrompt(item.prompts, preferredLanguage);
    const copied = await copyTextToClipboard(prompt?.text || item.title);
    const label = prompt ? getPromptCopyLanguageLabel(normalizePromptLanguage(prompt.language), uiLanguage) : t('title');
    setToast({ title: copied ? `${t('copySuccess')} · ${label}` : t('copyFailed'), tone: copied ? 'success' : 'error', duration: 2400 });
  }, [preferredLanguage, uiLanguage, t]);
  const queryPending = q !== debouncedQ;
  const currentScopeSettled = !initialLoading && !queryPending && !loading && dataScopeMatches;
  const contentLoading = initialLoading
    || queryPending
    || (loading && !dataScopeMatches)
    || (view === 'explore' && !parsedSearchQuery.q.trim() && clustersLoading);
  const emptyMode = !currentScopeSettled ? undefined : clusterId || withoutTabOperators(q) ? 'no-results'
    : activeTab === 'archived' ? 'archived' : activeTab === 'favorites' ? 'favorites'
    : isDemoMode || q.trim() ? 'no-results' : onlyArchived ? 'all-archived' : 'first-run';
  const archiveCheckPending = emptyMode === 'first-run' && onlyArchived === undefined;
  const paginationRef = useRef<HTMLDivElement>(null);
  const pagination = dataScopeMatches && data.total > GALLERY_PAGE_SIZE ? (
    <div ref={paginationRef} className="library-pagination">
      <p aria-live="polite">{data.items.length} / {data.total} {t('referencesShown')}</p>
      {loadMoreError && <p role="alert">{t('loadFailed')}</p>}
      <button type="button" className="secondary" disabled={!currentScopeSettled || loadingMore || !hasMore} onClick={async event => {
        const trigger = event.currentTarget;
        const firstAddedId = await loadMore();
        if (firstAddedId) window.requestAnimationFrame(() => {
          if (document.activeElement === trigger || document.activeElement === document.body) {
            const open = document.querySelector<HTMLElement>(`.card-open-hit[data-card-id="${CSS.escape(firstAddedId)}"]`);
            const target = open?.closest('article')?.querySelector<HTMLElement>('.card-select-action') || open;
            target?.focus({ preventScroll: true });
            target?.scrollIntoView({ block: 'nearest' });
          }
        });
      }}>{loadingMore ? t('loading') : loadMoreError ? t('retry') : hasMore ? t('more') : t('allLoaded')}</button>
    </div>
  ) : undefined;
  const openNewItemEditor = (files?: File[]) => {
    generationJobRequestRef.current += 1;
    cancelPendingEdit();
    setEditing(undefined);
    setInitialImages(files);
    setEditorOpen(true);
  };
  const openFilters = () => { generationJobRequestRef.current += 1; cancelPendingEdit(); setConfigOpen(false); setFocusConfigProviders(false); setGenerationQueueOpen(false); setFiltersOpen(true); };
  const openConfig = () => { generationJobRequestRef.current += 1; cancelPendingEdit(); setFiltersOpen(false); setFocusConfigProviders(false); setGenerationQueueOpen(false); setConfigOpen(true); };
  const closeConfig = () => {
    setConfigOpen(false);
    setFocusConfigProviders(false);
    if (standaloneGenerationOpen) setProviderRefreshKey(value => value + 1);
  };
  const openGenerationQueue = () => {
    generationJobRequestRef.current += 1;
    cancelPendingEdit();
    setGenerationQueueOpen(true);
    setGenerationQueueRefreshKey(key => key + 1);
  };
  const closeGenerationQueue = () => { generationJobRequestRef.current += 1; setGenerationQueueOpen(false); };
  const openProviders = () => {
    generationJobRequestRef.current += 1;
    cancelPendingEdit();
    setFiltersOpen(false);
    setGenerationQueueOpen(false);
    setFocusConfigProviders(true);
    setConfigOpen(true);
  };
  const openStandaloneGeneration = () => {
    const saved = composerDraftRef.current;
    setRestoredComposerDraft(saved?.draft);
    setGenerationDraft(saved?.initialDraft);
    generationJobRequestRef.current += 1;
    cancelPendingEdit();
    setFocusedGenerationJobId(undefined);
    setGenerationSourceItem(saved?.item);
    setStandaloneGenerationOpen(true);
    setGenerationQueueOpen(false);
  };
  const openGenerationFromDetail = useCallback((item: ItemDetail, draft?: GenerationDraftContext, jobId?: string) => {
    if (!jobId && composerDraftRef.current?.draft.dirty && !window.confirm(t('replaceGenerationDraft'))) return;
    if (!jobId) composerDraftRef.current = undefined;
    setRestoredComposerDraft(undefined);
    if (draft?.promptLanguage) setDetailReturnLanguage({ id: item.id, language: normalizePromptLanguage(draft.returnLanguage ?? draft.promptLanguage), imageId: draft.previewImage?.id });
    setGenerationDraft(draft);
    generationJobRequestRef.current += 1;
    cancelPendingEdit();
    setFocusedGenerationJobId(jobId);
    setGenerationSourceItem(item);
    setStandaloneGenerationOpen(true);
    setGenerationQueueOpen(false);
  }, [t, cancelPendingEdit]);
  const reuseSummary = useCallback(async (item: ItemSummary) => {
    const requestId = ++generationJobRequestRef.current;
    cancelPendingEdit();
    try {
      const full = await api.item(item.id);
      if (requestId !== generationJobRequestRef.current) return;
      const prompt = resolveCopyPrompt(full.prompts, preferredLanguage);
      openGenerationFromDetail(full, { promptText: prompt?.text || full.title, promptLanguage: prompt?.language || 'en', previewImage: full.first_image });
    } catch {
      if (requestId === generationJobRequestRef.current) setToast({ title: t('loadFailed'), tone: 'error' });
    }
  }, [cancelPendingEdit, preferredLanguage, openGenerationFromDetail, t]);
  const closeStandaloneGeneration = () => {
    setRestoredComposerDraft(undefined);
    setGenerationDraft(undefined);
    generationJobRequestRef.current += 1;
    setStandaloneGenerationOpen(false);
    setFocusedGenerationJobId(undefined);
    setGenerationSourceItem(undefined);
  };
  const openGenerationJob = (job: Pick<GenerationJobRecord, 'id' | 'source_item_id' | 'generation_group_id'>, source?: ItemDetail) => {
    const group = job.generation_group_id;
    const primary = composerDraftRef.current;
    const saved = primary?.draft.groupId === (group || undefined)
      ? primary : group ? batchDrafts.current.get(group) : undefined;
    const matching = saved?.item?.id === (job.source_item_id || undefined) ? saved : undefined;
    setRestoredComposerDraft(matching?.draft);
    setGenerationDraft(matching?.initialDraft);
    cancelPendingEdit();
    const requestId = generationJobRequestRef.current + 1;
    generationJobRequestRef.current = requestId;
    setFocusedGenerationJobId(job.id);
    if (source && source.id === job.source_item_id) {
      setGenerationSourceItem(source);
      setGenerationQueueOpen(false);
      setStandaloneGenerationOpen(true);
      return;
    }
    if (job.source_item_id) {
      api.item(job.source_item_id).then(item => {
        if (generationJobRequestRef.current !== requestId) return;
        setGenerationSourceItem(item);
        setDetailId(undefined);
        setGenerationQueueOpen(false);
        setStandaloneGenerationOpen(true);
      }).catch(() => {
        if (generationJobRequestRef.current !== requestId) return;
        setToast({ title: t('loadFailed'), tone: 'error' });
      });
      return;
    }
    setGenerationSourceItem(undefined);
    setDetailId(undefined);
    setGenerationQueueOpen(false);
    setStandaloneGenerationOpen(true);
  };
  const storedDrafts = [composerDraftRef.current, ...batchDrafts.current.values()];
  const openImageHistory = async (item: ItemDetail, jobId: string, imageId: string | undefined, language: string) => {
    // Another tab can retry a slot after we parked a draft. Resolve its
    // actual group instead of matching a stale list of attempt IDs.
    const request = ++generationJobRequestRef.current;
    let job: GenerationJobRecord | undefined;
    if (storedDrafts.some(entry => entry?.item?.id === item.id && entry.draft.groupId)) {
      try {
        job = await api.generationJob(jobId);
      } catch {
        if (request === generationJobRequestRef.current) setToast({ title: t('loadFailed'), tone: 'error' });
        return;
      }
      if (request !== generationJobRequestRef.current) return;
    }
    setDetailReturnLanguage({ id: item.id, language: normalizePromptLanguage(language), imageId });
    if (job?.id === jobId && job.source_item_id === item.id && job.generation_group_id) openGenerationJob(job, item);
    else openGenerationFromDetail(item, undefined, jobId);
  };
  const closeItemDetail = () => {
    setDetailReturnLanguage(undefined);
    setDetailId(undefined);
    setFocusedGenerationJobId(undefined);
  };
  const favoritesInFlight = useRef(new Set<string>());
  const favorite = useCallback(async (id: string) => {
    const item = data.items.find(candidate => candidate.id === id);
    if (!item || favoritesInFlight.current.has(id)) return;
    favoritesInFlight.current.add(id);
    const beforeWrite = patchFavorite(id, !item.favorite);
    try {
      const result = await api.setFavorite(id, !item.favorite);
      const afterWrite = patchFavorite(id, result.favorite, result);
      // Only time ordering and filters that depend on this write can change
      // the visible page. Ordinary hearts should never rebuild the whole list.
      if (beforeWrite !== afterWrite || dataScope.sort === 'updated_desc' || /(?:^|[\s,])(?:fav(?:orite)?|updated):/i.test(dataScope.q)) {
        setItemsReloadKey(k => k + 1);
      }
    } catch {
      patchFavorite(id, item.favorite);
      setItemsReloadKey(k => k + 1);
      setToast({ title: t('favoriteSaveFailed'), tone: 'error' });
    } finally {
      favoritesInFlight.current.delete(id);
    }
  }, [data.items, dataScope, patchFavorite, t]);
  const toggleSelectedItem = useCallback((item: ItemSummary) => {
    if (batchActionInFlightRef.current) return;
    if (selection.size >= 500 && !selection.has(item.id)) {
      setToast({ title: t('batchSelectionLimit'), tone: 'error' });
      return;
    }
    setSelection(current => {
      const next = new Map(current);
      if (next.has(item.id)) next.delete(item.id);
      else next.set(item.id, item.updated_at);
      return next;
    });
  }, [selection, t]);
  const deleteDetail = async (item: ItemDetail) => {
    if (detailDeleteInFlightRef.current) return;
    if (!item.etag) {
      setToast({ title: t('itemDeleteChanged'), tone: 'error' });
      return;
    }
    if (!confirm(t('deleteReferenceConfirm'))) return;
    detailDeleteInFlightRef.current = true;
    try {
      await api.deleteItem(item.id, item.etag);
      deleted();
    } catch (error) {
      setToast({ title: t(statusOf(error) === 412 ? 'itemDeleteChanged' : 'deleteFailed'), tone: 'error' });
    } finally {
      detailDeleteInFlightRef.current = false;
    }
  };
  const runBatchAction = async (action: ItemBatchAction, extra: { tags?: string[]; cluster_id?: string; cluster_name?: string } = {}) => {
    if (!selectedItemIds.size || batchActionInFlightRef.current) return false;
    batchActionInFlightRef.current = true;
    setBatchBusy(true);
    const attemptedIds = new Set(selectedItemIds);
    try {
      const guarded = action === 'delete' || action === 'move_collection';
      const result = await api.batchItems({
        item_ids: Array.from(attemptedIds), action, ...extra,
        expected_updated_at: guarded ? Object.fromEntries(selection) : undefined,
      });
      refreshAfterBatch();
      if (result.failed > 0) {
        const failedIds = new Set(Object.keys(result.errors || {}));
        const changedIds = new Set(result.item_ids || []);
        for (const id of attemptedIds) {
          if (failedIds.size >= result.failed) break;
          if (!changedIds.has(id)) failedIds.add(id);
        }
        // A stale selection cannot authorize a later retry on the changed items.
        if (guarded) exitSelectionMode();
        else setSelection(new Map([...selection].filter(([id]) => failedIds.has(id))));
        setToast({
          title: t(guarded ? 'batchSelectionChanged' : 'batchActionPartialFailure')
            .replace('${changed}', String(result.changed))
            .replace('${failed}', String(result.failed)),
          tone: 'error',
          duration: 4200,
        });
        return true;
      }
      exitSelectionMode();
      return true;
    } catch {
      setToast({ title: t('saveFailed'), tone: 'error' });
      return false;
    } finally {
      batchActionInFlightRef.current = false;
      setBatchBusy(false);
    }
  };
  const deleteSelectedItems = async () => {
    if (!selectedItemIds.size) return;
    if (!confirm(t('deleteSelectedReferencesConfirm').replace('${selectedItemIds.size}', String(selectedItemIds.size)))) return;
    await runBatchAction('delete');
  };
  const batchArchiveSelected = () => { setSelectionActionsOpen(false); runBatchAction(showingArchivedItems ? 'unarchive' : 'archive'); };
  const batchFavoriteSelected = () => { setSelectionActionsOpen(false); runBatchAction('favorite'); };
  const batchAddTagsSelected = () => { setSelectionActionsOpen(false); setBatchActionDialog('tags'); };
  const batchMoveSelected = () => { setSelectionActionsOpen(false); setBatchActionDialog('move'); };
  const editSummary = useCallback(async (item: { id: string }) => {
    generationJobRequestRef.current += 1;
    if (editingItemId === item.id) return;
    const requestId = editItemRequestRef.current + 1;
    editItemRequestRef.current = requestId;
    setEditingItemId(item.id);
    try {
      const full = await api.item(item.id);
      if (editItemRequestRef.current !== requestId) return;
      setEditing(full);
      setEditorOpen(true);
    } catch {
      if (editItemRequestRef.current === requestId) setToast({ title: t('loadFailed'), tone: 'error' });
    } finally {
      if (editItemRequestRef.current === requestId) setEditingItemId(undefined);
    }
  }, [editingItemId, t]);
  const openCard = useCallback((id: string) => {
    generationJobRequestRef.current += 1;
    cancelPendingEdit();
    setDetailReturnLanguage(undefined);
    setDetailId(id);
  }, [cancelPendingEdit]);
  const currentIndex = detailId && view === 'cards' ? data.items.findIndex(item => item.id === detailId) : -1;
  const position = currentIndex < 0 ? undefined : {
    index: currentIndex, total: data.total,
    previous: data.items[currentIndex - 1]?.id, next: data.items[currentIndex + 1]?.id,
  };
  const showManagementActions = !isDemoMode && view === 'cards';
  const protectedPaths = (except?: GenerationComposerDraft) => storedDrafts.flatMap(entry =>
    entry && entry.draft !== except ? entry.draft.attachments.flatMap(a => a.resultPath ? [a.resultPath] : []) : []);
  const draftResultPaths = protectedPaths();
  const returnTo = !focusedGenerationJobId && (restoredComposerDraft?.returnTo
    || (!generationSourceItem && !generationDraft && !restoredComposerDraft?.dirty ? lastStandaloneReview.current : undefined));
  const saveComposer = (draft: GenerationComposerDraft) => {
    const entry = { draft, item: generationSourceItem, initialDraft: generationDraft };
    const primary = composerDraftRef.current;
    const previous = restoredComposerDraft?.groupId;
    if (previous && batchDrafts.current.get(previous)?.draft === restoredComposerDraft) {
      batchDrafts.current.delete(previous);
    }
    if (primary?.draft.dirty && primary.draft !== restoredComposerDraft && draft.groupId) {
      if (draft.dirty) batchDrafts.current.set(draft.groupId, entry);
      return;
    }
    if (draft.groupId) batchDrafts.current.delete(draft.groupId);
    composerDraftRef.current = entry;
  };
  const drawerModalOpen = filtersOpen || configOpen || generationQueueOpen;
  const blockingModalOpen = !hasChosenUiLanguage || Boolean(detailId || editorOpen || imageEdit || standaloneGenerationOpen || batchActionDialog);
  const showFloatingActions = Boolean(hasChosenUiLanguage && !isDemoMode);
  const floatingActionsHidden = selectionMode || filtersOpen || configOpen || Boolean(detailId) || editorOpen || Boolean(imageEdit) || standaloneGenerationOpen;
  // Keep the next few rows ready. The explicit load button remains available
  // for keyboard navigation, retry, and browsers without IntersectionObserver.
  useEffect(() => {
    const node = paginationRef.current;
    if (!node || view !== 'cards' || !currentScopeSettled || !hasMore || loadingMore
      || error || loadMoreError || drawerModalOpen || standaloneGenerationOpen || editorOpen || imageEdit || batchActionDialog) return;
    if (detailId) {
      if (currentIndex >= data.items.length - 4) void loadMore();
      return;
    }
    if (typeof IntersectionObserver === 'undefined') return;
    let active = true;
    const observer = new IntersectionObserver(([entry]) => {
      if (active && entry.isIntersecting) void loadMore();
    }, { rootMargin: '1100px 0px' });
    observer.observe(node);
    return () => { active = false; observer.disconnect(); };
  }, [view, currentScopeSettled, hasMore, loadingMore, error, loadMoreError, drawerModalOpen,
    standaloneGenerationOpen, editorOpen, imageEdit, batchActionDialog, detailId, currentIndex, data.items.length, loadMore]);
  const updateBadgeLabel = updateStatus?.update_available && updateStatus.update_capability !== 'source' ? t('updateAvailable') : undefined;
  // Switch keyboard scopes with the visible controls, including async batch completion.
  useLayoutEffect(() => {
    if (blockingModalOpen || drawerModalOpen) return;
    const shortcut = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.isComposing || event.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey
        || document.querySelector('dialog[open]') || (event.target as HTMLElement).closest('input,textarea,select,[contenteditable=true],[role=menu]')) return;
      if (event.key === 'Escape' && selectionMode && !batchBusy && !selectionActionsOpen) {
        event.preventDefault();
        exitSelectionMode();
      }
      if (event.key.toLowerCase() === 'g' && !isDemoMode && !selectionMode) {
        event.preventDefault();
        openStandaloneGeneration();
      }
    };
    document.addEventListener('keydown', shortcut);
    return () => document.removeEventListener('keydown', shortcut);
  }, [blockingModalOpen, drawerModalOpen, selectionMode, batchBusy, selectionActionsOpen]);

  const displayBlocked = blockingModalOpen || filtersOpen || generationQueueOpen || selectionActionsOpen;
  return <GalleryProvider t={t} items={localizedData.items} disabled={displayBlocked}>
    <div className={`app ${isDemoMode ? 'is-demo ' : ''}${view === 'explore' ? 'explore-mode' : 'cards-mode'}`}>
    <FiltersPanel t={t} open={filtersOpen} onExplore={() => navigateGallery('explore')} clusters={localizedClusters} total={libraryTotal} selected={clusterId} onSelect={handleFilterSelect} onClear={clearCluster} onClose={() => setFiltersOpen(false)} />
    <ConfigPanel t={t} open={configOpen} focusProviders={focusConfigProviders} onClose={closeConfig} uiLanguage={uiLanguage} onUiLanguage={updateUiLanguage} preferredLanguage={preferredLanguage} onPreferredLanguage={updatePreferredLanguage} defaultAiProvider={defaultAiProvider} onDefaultAiProvider={updateDefaultAiProvider} updateStatus={updateStatus} onRefreshUpdateStatus={refreshUpdateStatus} onUpdateInstalled={handleUpdateInstalled} />
    <div className="app-content" inert={drawerModalOpen}>
    {!hasChosenUiLanguage && (
      <div ref={firstRunLanguageRef} className="first-run-language-overlay" role="dialog" aria-modal="true" aria-labelledby="first-run-language-title" tabIndex={-1} onKeyDown={handleFirstRunLanguageKeyDown}>
        <section className="first-run-language-card">
          <p className="first-run-language-eyebrow">Image Prompt Library</p>
          <h2 id="first-run-language-title">{t('chooseLanguage')}</h2>
          <div className="first-run-language-options" role="group" aria-label={t('chooseLanguage')}>
            {(['zh_hant', 'zh_hans', 'en'] as UiLanguage[]).map(language => (
              <button key={language} type="button" lang={language === 'zh_hant' ? 'zh-Hant' : language === 'zh_hans' ? 'zh-Hans' : 'en'}
                onClick={() => chooseFirstRunLanguage(language)}>
                {UI_LANGUAGE_LABELS[language]}<ChevronRight size={18} aria-hidden="true" />
              </button>
            ))}
          </div>
          <p className="first-run-language-note">{t('changeLanguageLater')}</p>
        </section>
      </div>
    )}
    <TopBar t={t} q={q} queryFilterChips={queryFilterChips} updateBadgeLabel={updateBadgeLabel} onQ={changeSearch}
      view={view} tab={activeTab} onTab={isDemoMode ? () => navigateGallery('library', true) : navigateGallery}
      featured={featured} onFeatured={isDemoMode ? openFeatured : undefined}
      onHome={isDemoMode ? openFeatured : () => navigateGallery('library', true)}
      onExplore={() => navigateGallery('explore')} onConfig={openConfig} configOpen={configOpen} modalOpen={blockingModalOpen || drawerModalOpen} />
    <div className={`content-plane${viewTransition ? ` ${viewTransition}` : ''}`} inert={blockingModalOpen} aria-hidden={blockingModalOpen || undefined}>
    <main className={`app-main gallery-wrap ${refreshing ? 'is-refreshing' : ''}${loading && !dataScopeMatches ? ' is-scope-loading' : ''}`} aria-busy={loading}>
      {view === 'cards' && <GalleryToolbar t={t} tab={activeTab} featured={featured} searching={Boolean(withoutTabOperators(rawParsedSearchQuery.q))}
        catalog={featured && libraryTotal ? { total: libraryTotal, open: () => navigateGallery('library', true) } : undefined}
        count={localizedData.total} collection={localizedClusterName(selectedCluster, uiLanguage)} sort={activeSort} onSort={updateSort}
        filtersOpen={filtersOpen} onFilters={openFilters} />}
      {refreshing && <div className="refresh-indicator" role="status">{t('loading')}</div>}
      {error && (
        <div className="error" role="alert">
          <p>{isDemoMode ? t('loadFailed') : error}</p>
          <button type="button" className="secondary" onClick={() => setItemsReloadKey(key => key + 1)}>{t('retry')}</button>
        </div>
      )}
      {(!error || localizedData.items.length > 0) && (view === 'explore'
        ? <ExploreView t={t} displayControl={isDemoMode && <DisplayButton compact />} clusters={localizedClusters} items={localizedData.items} total={localizedData.total} hasActiveSearch={Boolean(parsedSearchQuery.q.trim())} searchQuery={parsedSearchQuery.q} loading={contentLoading} sort={activeSort} onSort={updateSort} onOpenCollection={selectCluster} onOpenLibrary={() => navigateGallery('library', true)} onOpen={openCard} onCopyPrompt={copyPrompt} onAdd={isDemoMode ? undefined : openNewItemEditor} pagination={pagination} appendVersion={appendVersion} scopeKey={JSON.stringify([clusterId, itemsReloadKey])} />
        : <CardsView t={t} items={localizedData.items} loading={contentLoading || archiveCheckPending} emptyMode={emptyMode} onOpen={openCard}
            onFavorite={isDemoMode ? undefined : favorite} onEdit={isDemoMode ? undefined : editSummary}
            onReuse={isDemoMode ? undefined : reuseSummary} editingItemId={editingItemId}
            onToggleSelection={selectionMode ? toggleSelectedItem : undefined} selectedIds={selectedItemIds} onCopyPrompt={copyPrompt}
            onAdd={isDemoMode ? undefined : openNewItemEditor} onOpenConfig={openProviders}
            onOpenArchive={() => navigateGallery('archived', true)}
            onClearSearch={q.trim() || clusterId ? () => { setQ(''); clearCluster(); } : undefined} />)}
      {view === 'cards' && pagination}
      {featured && !loading && !error && <button type="button" className="demo-browse" onClick={() => navigateGallery('library', true)}>
        {t('allReferences')} {libraryTotal}<ChevronRight size={16} aria-hidden="true" />
      </button>}
    </main>
    </div>
    {view === 'cards' && selectionMode && !isDemoMode && (
      <div className="selection-toolbar" role="toolbar" aria-label={t('selectReferences')} aria-busy={batchBusy} inert={blockingModalOpen} aria-hidden={blockingModalOpen || undefined}>
        <button type="button" className="selection-toolbar-button selection-toolbar-cancel" onClick={exitSelectionMode} disabled={batchBusy}>{t('cancel')}</button>
        <span className="selection-toolbar-count">{selectedItemIds.size} {t('selectedReferences')}</span>
        <div className="selection-toolbar-secondary">
          <button type="button" className="selection-toolbar-button selection-toolbar-desktop-action" onClick={batchArchiveSelected} disabled={!selectedItemIds.size || batchBusy}>
            {showingArchivedItems ? <ArchiveRestore size={16} /> : <Archive size={16} />} {showingArchivedItems ? t('restoreSelectedReferences') : t('archiveSelectedReferences')}
          </button>
          <button type="button" className="selection-toolbar-button selection-toolbar-desktop-action" onClick={batchFavoriteSelected} disabled={!selectedItemIds.size || batchBusy}><Star size={16} /> {t('favoriteSelectedReferences')}</button>
          <button type="button" className="selection-toolbar-button" onClick={batchAddTagsSelected} disabled={!selectedItemIds.size || batchBusy}><Tags size={16} /> {t('tagSelectedReferences')}</button>
          <button type="button" className="selection-toolbar-button" onClick={batchMoveSelected} disabled={!selectedItemIds.size || batchBusy}><FolderInput size={16} /> {t('moveSelectedReferences')}</button>
        </div>
        <div ref={selectionActionsRef} className="selection-toolbar-more-shell">
          <button
            type="button"
            className="selection-toolbar-button selection-toolbar-more-trigger"
            aria-label={t('batchMoreActions')}
            aria-haspopup="menu"
            aria-expanded={selectionActionsOpen}
            onClick={() => setSelectionActionsOpen(open => !open)}
            onKeyDown={event => {
              if (selectionActionsOpen || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) return;
              event.preventDefault();
              openLastSelectionAction.current = event.key === 'ArrowUp';
              setSelectionActionsOpen(true);
            }}
            disabled={!selectedItemIds.size || batchBusy}
          >
            <Ellipsis size={17} /> <span>{t('batchMoreActions')}</span>
          </button>
          {selectionActionsOpen && (
            <div className="selection-toolbar-menu" role="menu" aria-label={t('moreActions')}>
              <button type="button" role="menuitem" tabIndex={-1} onClick={batchFavoriteSelected}><Star size={17} /> {t('favoriteSelectedReferences')}</button>
              <button type="button" role="menuitem" tabIndex={-1} onClick={batchArchiveSelected}>
                {showingArchivedItems ? <ArchiveRestore size={17} /> : <Archive size={17} />} {showingArchivedItems ? t('restoreSelectedReferences') : t('archiveSelectedReferences')}
              </button>
              <button type="button" role="menuitem" tabIndex={-1} className="danger" onClick={() => { setSelectionActionsOpen(false); deleteSelectedItems(); }}><Trash2 size={17} /> {t('deleteSelectedReferences')}</button>
            </div>
          )}
        </div>
        <button type="button" className="selection-toolbar-delete selection-toolbar-desktop-delete" onClick={deleteSelectedItems} disabled={!selectedItemIds.size || batchBusy}><Trash2 size={16} /> {t('deleteSelectedReferences')}</button>
      </div>
    )}
    {batchActionDialog && (
      <BatchActionDialog
        mode={batchActionDialog}
        selectedCount={selectedItemIds.size}
        tags={tags}
        clusters={localizedClusters}
        busy={batchBusy}
        t={t}
        onClose={() => setBatchActionDialog(undefined)}
        onApplyTags={async tagNames => {
          const completed = await runBatchAction('add_tags', { tags: tagNames });
          if (completed) setBatchActionDialog(undefined);
        }}
        onApplyCollection={async collection => {
          const completed = await runBatchAction('move_collection', { cluster_id: collection.id });
          if (completed) setBatchActionDialog(undefined);
        }}
      />
    )}
    {isDemoMode && <DemoActions t={t} language={uiLanguage} hidden={floatingActionsHidden} />}
    {showFloatingActions && (
      <div role="group" aria-label={t('galleryActions')} className={`app-command-dock${floatingActionsHidden ? ' is-hidden' : ''}`} aria-hidden={floatingActionsHidden} inert={floatingActionsHidden}>
        <GenerationQueueDrawer t={t} open={generationQueueOpen} parkedResultPaths={draftResultPaths} refreshKey={generationQueueRefreshKey} onOpen={openGenerationQueue} onClose={closeGenerationQueue} onOpenJob={openGenerationJob} onOpenProviders={openProviders} />
        <div className="floating-action-rail">
          {view === 'cards' && localizedData.items.length > 0 && (
            <button className="fab select-fab" onClick={() => { setSelectionMode(true); clearSelection(); }}
              aria-label={t('selectReferences')} title={t('selectReferences')} disabled={!currentScopeSettled}>
              <SquareCheck size={18} aria-hidden="true"/><span>{t('select')}</span>
            </button>
          )}
          <button className="fab add-fab" onClick={() => openNewItemEditor()} aria-label={t('newReference')} title={t('newReference')}>
            <Plus size={19} aria-hidden="true"/><span>{t('newReference')}</span><b>{t('add')}</b>
          </button>
          <button className="fab generate-fab" onClick={openStandaloneGeneration} aria-keyshortcuts="g"
            title={`${t('galleryGenerate')} (G)`} aria-label={t('galleryGenerate')}>
            <Sparkles size={18} aria-hidden="true"/><span>{t('galleryGenerate')}</span>
            {composerDraftRef.current?.draft.dirty && <i className="has-draft" title={t('galleryDraft')} />}
          </button>
        </div>
      </div>
    )}
    {!standaloneGenerationOpen && !imageEdit && detailId && <ItemDetailModal key={detailId}
      coverPreview={data.items[currentIndex]?.first_image}
      initialImageId={detailReturnLanguage?.id === detailId ? detailReturnLanguage.imageId : undefined}
      initialPromptLanguage={detailReturnLanguage?.id === detailId ? detailReturnLanguage.language : undefined}
      t={t} id={detailId} uiLanguage={uiLanguage} preferredLanguage={preferredLanguage} clusters={localizedClusters} tags={tags} onClose={closeItemDetail} onCopyPrompt={showCopyToast} onChanged={saved} onDelete={isDemoMode ? undefined : deleteDetail} onOpenItem={setDetailId} position={position}
      onEditImage={(item, image, language) => {
        setDetailReturnLanguage({ id: item.id, language: normalizePromptLanguage(language), imageId: image.id });
        setImageEdit({ item, image });
      }}
      onGenerate={openGenerationFromDetail} onGenerationHistory={openImageHistory}
      onEdit={(item) => { closeItemDetail(); setEditing(item); setEditorOpen(true); }} showMutations={!isDemoMode} showManagementActions={showManagementActions} canGenerate={!isDemoMode} />}
    {imageEdit && <ImageEditPanel item={imageEdit.item} image={imageEdit.image} language={uiLanguage} onClose={() => setImageEdit(undefined)} onHistory={() => { closeItemDetail(); setImageEdit(undefined); setGenerationQueueOpen(true); setGenerationQueueRefreshKey(key => key + 1); }} onSaved={saved} />}
    {toast && <div className={`toast copy-toast elegant-toast ${toast.tone}${toastClosing ? ' is-closing' : ''}`} role="status"><span className="toast-icon">{toast.tone === 'success' ? <Check size={16} /> : <XCircle size={16} />}</span><span className="toast-title">{toast.title}</span></div>}
    {editorOpen && <ItemEditorModal t={t} uiLanguage={uiLanguage} item={editing} initialImages={initialImages} clusters={localizedClusters} tags={tags} defaultAiProvider={defaultAiProvider} onClose={() => { setEditorOpen(false); setInitialImages(undefined); }} onSaved={saved} onDeleted={deleted} allowDelete={showManagementActions} />}
    {standaloneGenerationOpen && <GenerationPanel key={generationVisit + ':' + (focusedGenerationJobId || 'compose')} item={generationSourceItem} initialDraft={generationDraft}
      onBackToQueue={openGenerationQueue}
      onBackToDraft={focusedGenerationJobId && composerDraftRef.current && !restoredComposerDraft ? openStandaloneGeneration : undefined}
      providerRefreshKey={providerRefreshKey}
      savedDraft={restoredComposerDraft}
      parkedResultPaths={protectedPaths(restoredComposerDraft)}
      onReviewExit={target => { if (!target.source_item_id) lastStandaloneReview.current = target; }}
      returnTo={returnTo || undefined}
      onReopen={job => {
        setGenerationVisit(visit => visit + 1);
        openGenerationJob(job, generationSourceItem);
      }}
      hasParkedDraft={Boolean(focusedGenerationJobId && composerDraftRef.current?.draft.dirty)}
      onSaveDraft={saveComposer}
      t={t} uiLanguage={uiLanguage} preferredLanguage={preferredLanguage} clusters={localizedClusters} tags={tags} defaultAiProvider={defaultAiProvider} promptVariablesEnabled={Boolean(appConfig?.features?.camelot?.percival)} initialJobId={focusedGenerationJobId} onClose={closeStandaloneGeneration} onOpenProviders={openProviders} onQueueChanged={() => setGenerationQueueRefreshKey(key => key + 1)} onAccepted={(item, message) => { saved(); setToast({ title: message || t('saveReference'), tone: 'success' }); if (item?.id) setDetailId(item.id); }} />}
    </div>
    </div>
  </GalleryProvider>;
}
