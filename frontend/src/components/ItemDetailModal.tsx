import { useUnsavedChanges } from '../hooks/useUnsavedChanges';
import { useEffect, useLayoutEffect, useId, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import { Archive, ArchiveRestore, ArrowRight, ChevronLeft, ChevronRight, ImagePlus, Check, Copy, Download, ExternalLink, Heart, Maximize2, MoreHorizontal, Pencil, Plus, Trash2, WandSparkles, X } from 'lucide-react';
import { api, mediaUrl } from '../api/client';
import { newRequestId } from '../utils/generationSubmission';
import { focusFirstAvailable, shouldRestoreFocus } from '../hooks/useModalFocus';
import type { ClusterRecord, GenerationDraftContext, ImageRecord, ItemDetail, PromptRecord, TagRecord, UiLanguage } from '../types';
import { copyTextToClipboard } from '../utils/clipboard';
import { localizedDemoTitle } from '../utils/demoTitles';
import { downloadFileName, imageDisplayPath, imageHeroPath, imageOriginalPath, imageThumbnailPath, selectPrimaryImage } from '../utils/images';
import type { Translator } from '../utils/i18n';
import { dirtyItemEdits, editTags, itemCreateFromEdits, itemPromptText, resolveItemEdits, saveItemEdits, type ItemEditConflict, type ItemEdits } from '../utils/itemEdits';
import ItemEditConflictPanel from './ItemEditConflictPanel';
import { GenerationDetails } from './GenerationQuality';
import { PROMPT_LANGUAGE_LABELS, resolveOriginalPrompt, resolvePromptText, type PromptCopyLanguage } from '../utils/prompts';

const LANG_LABELS: Record<string, string> = {
  ...PROMPT_LANGUAGE_LABELS,
  en: 'ENG', ja: '日本語', es: 'ES', ko: '한국어',
};
const standardLanguages = ['en', 'zh_hant', 'zh_hans'];
const imageEditIcon = <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M21 9V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h4M3 16l5-5 3 3" /><path d="m12 21 1-4 6-6 3 3-6 6-4 1Zm5-8 3 3" /></svg>;
const imageGenerateIcon = <WandSparkles size={20} strokeWidth={1.75} aria-hidden="true" />;
const FOCUSABLE_SELECTOR = 'a[href],button:not(:disabled),textarea:not(:disabled),input:not(:disabled),select:not(:disabled),[tabindex]:not([tabindex="-1"])';

function getImageIdentity(image: ImageRecord) {
  // Separate jobs can share the same stored file, but carry different settings.
  if (image.generation_job_id) return image.id;
  return image.thumb_path || image.preview_path || image.original_path || image.id;
}

function dedupeImages(images: ImageRecord[]) {
  const seenImageKeys = new Set<string>();
  return images.filter(image => {
    const key = getImageIdentity(image);
    if (seenImageKeys.has(key)) return false;
    seenImageKeys.add(key);
    return true;
  });
}

function isReferenceImage(image?: ImageRecord) {
  return image?.role === 'reference_image';
}

function generationProviderLabel(provider?: string | null) {
  if (!provider || provider === 'manual_upload') return '';
  if (provider === 'openai_codex_oauth_native') return 'ChatGPT / Codex';
  if (provider === 'openai_images_api') return 'OpenAI API';
  if (provider === 'xai' || provider === 'xai_grok_oauth') return 'Grok';
  return provider.replace(/[_-]+/g, ' ').replace(/\b\w/g, character => character.toUpperCase());
}

function generationSourceLabel(image?: ImageRecord) {
  if (!image) return '';
  return [generationProviderLabel(image.generation_provider), image.generation_model]
    .filter((value, index, values) => value && values.indexOf(value) === index)
    .join(' · ');
}

function resolvePromptRecord<T extends { language: string; text: string }>(
  prompts: T[],
  selectedLanguage: string,
  preferredLanguage: string,
): T | undefined {
  const usable = prompts.filter(prompt => prompt.text.trim().length > 0);
  return usable.find(prompt => prompt.language === selectedLanguage)
    || usable.find(prompt => prompt.language === preferredLanguage)
    || usable.find(prompt => prompt.language === 'en')
    || usable[0];
}


function resolveInitialPromptLanguage(prompts: PromptRecord[], preferredLanguage: PromptCopyLanguage): string {
  if (preferredLanguage === 'origin') {
    const originalLanguage = resolveOriginalPrompt(prompts)?.language;
    return originalLanguage || 'en';
  }
  return preferredLanguage;
}

type InlineFields = NonNullable<ItemEdits['fields']>;
type InlineDirtyChange = (key: string, draft: string | undefined) => void;
type InlineSaveIssue = Extract<Awaited<ReturnType<typeof saveItemEdits>>, { status: 'conflict' | 'deleted' }>;
type PendingInlineSave = { base: ItemDetail; edits: ItemEdits; issue: InlineSaveIssue; finish: (saved: boolean) => void };

function useInlineEditor(value: string, onCommit: (value: string) => Promise<boolean>, onDirtyChange: InlineDirtyChange, busy: boolean, t: Translator) {
  const key = useId();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  const baseline = useRef({ value, onCommit });
  useUnsavedChanges(editing && draft !== baseline.current.value);
  const start = () => {
    if (busy) return;
    baseline.current = { value, onCommit };
    setDraft(value);
    setEditing(true);
  };
  const change = (next: string) => {
    onDirtyChange(key, next !== baseline.current.value ? next : undefined);
    setDraft(next);
  };
  const finish = () => {
    onDirtyChange(key, undefined);
    setEditing(false);
  };
  const confirm = async () => {
    if (!busy && await baseline.current.onCommit(draft)) finish();
  };
  const cancel = () => {
    if (busy || (draft !== baseline.current.value && !window.confirm(t('itemEditDiscardDraft')))) return;
    finish();
  };
  return { editing, draft, start, change, confirm, cancel };
}

function InlineEditableField({
  t,
  className,
  value,
  placeholder,
  inputList,
  onCommit,
  onDirtyChange,
  editable = true,
  busy = false,
  children,
}: {
  t: Translator;
  className: string;
  value: string;
  placeholder?: string;
  inputList?: string;
  onCommit: (value: string) => Promise<boolean>;
  onDirtyChange: InlineDirtyChange;
  editable?: boolean;
  busy?: boolean;
  children?: ReactNode;
}) {
  const { editing, draft, start, change, confirm, cancel } = useInlineEditor(value, onCommit, onDirtyChange, busy, t);
  if (editing && editable) {
    return (
      <span className={`inline-editable ${className} is-editing`}>
        <input
          value={draft}
          disabled={busy}
          placeholder={placeholder}
          list={inputList}
          autoFocus
          onChange={event => change(event.target.value)}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            if (event.key === 'Enter') confirm();
            if (event.key === 'Escape') cancel();
          }}
        />
        {children}
        <span className="inline-edit-controls">
          <button type="button" className="inline-edit-confirm" onClick={confirm} disabled={busy} aria-label={t('confirmEdit')}><Check size={14} /></button>
          <button type="button" className="inline-edit-cancel" onClick={cancel} disabled={busy} aria-label={t('cancelEdit')}><X size={14} /></button>
        </span>
      </span>
    );
  }
  if (!editable) {
    return <span className={`inline-editable ${className} is-read-only`}>{value || placeholder}</span>;
  }
  return (
    <span className={`inline-editable ${className}`} onDoubleClick={start} tabIndex={0} onKeyDown={event => { if (event.key === 'Enter') start(); }}>
      {value || placeholder}
    </span>
  );
}

function InlineEditableTextArea({
  t,
  className,
  value,
  placeholder,
  onCommit,
  onDirtyChange,
  editable = true,
  busy = false,
}: {
  t: Translator;
  className: string;
  value: string;
  placeholder?: string;
  onCommit: (value: string) => Promise<boolean>;
  onDirtyChange: InlineDirtyChange;
  editable?: boolean;
  busy?: boolean;
}) {
  const { editing, draft, start, change, confirm, cancel } = useInlineEditor(value, onCommit, onDirtyChange, busy, t);
  if (editing && editable) {
    return (
      <div className={`inline-editable ${className} is-editing`}>
        <textarea
          value={draft}
          disabled={busy}
          placeholder={placeholder}
          autoFocus
          onChange={event => change(event.target.value)}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') confirm();
            if (event.key === 'Escape') cancel();
          }}
        />
        <span className="inline-edit-controls">
          <button type="button" className="inline-edit-confirm" onClick={confirm} disabled={busy} aria-label={t('confirmEdit')}><Check size={14} /></button>
          <button type="button" className="inline-edit-cancel" onClick={cancel} disabled={busy} aria-label={t('cancelEdit')}><X size={14} /></button>
        </span>
      </div>
    );
  }
  if (!editable) {
    return <div className={`inline-editable ${className} is-read-only ${value ? '' : 'notes-empty'}`}>{value ? <p>{value}</p> : <span className="add-note-affordance">{placeholder}</span>}</div>;
  }
  return (
    <div className={`inline-editable ${className} ${value ? '' : 'notes-empty'}`} onDoubleClick={start} tabIndex={0} onKeyDown={event => { if (event.key === 'Enter') start(); }}>
      {value ? <p>{value}</p> : <span className="add-note-affordance">{placeholder}</span>}
    </div>
  );
}

function releasePreview(image: HTMLImageElement | null) {
  // A detached image without a src retains a fallback subtree in Chromium.
  // Switch only pending transfers to an empty local image and let other
  // consumers (including the visible hero) keep their original request.
  if (image && !image.complete) image.src = 'data:image/svg+xml,%3Csvg xmlns="http://www.w3.org/2000/svg"/%3E';
}

function saveDataEnabled() {
  return (navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData;
}

export default function ItemDetailModal({
  id,
  coverPreview,
  initialImageId,
  initialPromptLanguage,
  t,
  uiLanguage,
  preferredLanguage,
  clusters,
  tags,
  onClose,
  onCopyPrompt,
  onEdit,
  onChanged,
  onDelete,
  onOpenItem,
  position,
  onEditImage,
  onGenerate,
  onGenerationHistory,
  showMutations = true,
  showManagementActions = true,
  canGenerate = false,
}: {
  id?: string;
  coverPreview?: ImageRecord;
  initialImageId?: string;
  initialPromptLanguage?: PromptCopyLanguage;
  t: Translator;
  uiLanguage: UiLanguage;
  preferredLanguage: PromptCopyLanguage;
  clusters: ClusterRecord[];
  tags: TagRecord[];
  onClose: () => void;
  onCopyPrompt: (success: boolean) => void;
  onEdit: (item: ItemDetail) => void;
  onChanged: () => void;
  onDelete?: (item: ItemDetail) => void | Promise<void>;
  onOpenItem?: (id: string) => void;
  position?: { previous?: string; next?: string; index: number; total: number };
  onEditImage: (item: ItemDetail, image: ImageRecord, language: string) => void;
  onGenerate: (item: ItemDetail, draft: GenerationDraftContext) => void;
  onGenerationHistory: (item: ItemDetail, jobId: string, imageId: string | undefined, language: string) => void;
  showMutations?: boolean;
  showManagementActions?: boolean;
  canGenerate?: boolean;
}) {
  const allowManagementActions = showMutations && showManagementActions;
  const [item, setItem] = useState<ItemDetail>();
  const [loadError, setLoadError] = useState<string>();
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [lang, setLang] = useState<string>(initialPromptLanguage ?? preferredLanguage);
  const [titleScrolled, setTitleScrolled] = useState(false);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const [addingTag, setAddingTag] = useState(false);
  const [inlineMutationBusy, setInlineMutationBusy] = useState(false);
  const [inlineMutationError, setInlineMutationError] = useState<string>();
  const inlineMutationBusyRef = useRef(false);
  const inlineDirtyFields = useRef(new Map<string, InlineFields>());
  const [pendingInlineSave, setPendingInlineSave] = useState<PendingInlineSave>();
  const recoveryRequestId = useRef<string>(undefined);
  const pendingInlineSaveRef = useRef<PendingInlineSave>(undefined);
  const inlineLocked = inlineMutationBusy || Boolean(pendingInlineSave);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [tagQuery, setTagQuery] = useState('');
  const [editingPromptLanguage, setEditingPromptLanguage] = useState<string>();
  const [promptDraft, setPromptDraft] = useState('');
  const promptEditBase = useRef<ItemDetail>(undefined);
  const [selectedImageId, setSelectedImageId] = useState(initialImageId);
  const [pendingThumbnail, setPendingThumbnail] = useState<string>();
  const [failedImagePath, setFailedImagePath] = useState<string>();
  const closing = useRef(false);
  const [isHeroFullscreen, setIsHeroFullscreen] = useState(false);
  const lastDefaultPromptKeyRef = useRef('');
  const heroImageRef = useRef<HTMLImageElement | null>(null);
  const versionRail = useRef<HTMLDivElement>(null);
  const railOffset = useRef(0);
  const heroFullscreenFrameRef = useRef<HTMLDivElement | null>(null);
  const heroFullscreenTriggerRef = useRef<HTMLButtonElement | null>(null);
  const heroFullscreenCloseRef = useRef<HTMLButtonElement | null>(null);
  const heroFullscreenWasOpenRef = useRef(false);
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const modalRef = useRef<HTMLDivElement | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);

  const nextAfterLoad = useRef<ImageRecord | undefined>(undefined);
  const warmImage = useRef<HTMLImageElement | null>(null);
  const warmTimer = useRef<number | undefined>(undefined);
  const cancelWarmup = () => {
    nextAfterLoad.current = undefined;
    window.clearTimeout(warmTimer.current);
  };
  const stopWarming = () => {
    cancelWarmup();
    releasePreview(warmImage.current);
    warmImage.current = null;
  };
  useEffect(() => stopWarming, []);

  const draftFieldsChanged = Boolean(
    (editingPromptLanguage && promptDraft !== itemPromptText(promptEditBase.current, editingPromptLanguage))
    || (addingTag && tagQuery.trim()));
  useUnsavedChanges(draftFieldsChanged || Boolean(pendingInlineSave));
  const inlineDirty = () => Boolean(inlineDirtyFields.current.size || pendingInlineSaveRef.current || draftFieldsChanged);
  const canLeaveInlineEditor = () => !inlineMutationBusyRef.current
    && (!inlineDirty() || window.confirm(t('itemEditDiscardDraft')));

  const closeDetail = () => {
    closing.current = true;
    const opener = openerRef.current;
    onClose();
    window.requestAnimationFrame(() => {
      if (!shouldRestoreFocus() || document.querySelector('[role="dialog"][aria-modal="true"]:not([aria-hidden="true"]), dialog[open]')) return;
      const current = Array.from(document.querySelectorAll<HTMLElement>('[data-card-id]'))
        .find(element => element.getAttribute('data-card-id') === id);
      focusFirstAvailable([opener, current, document.querySelector('.toolbar-search input'), document.querySelector('.gallery-brand')]);
      if (current && document.activeElement === current) {
        const rect = current.getBoundingClientRect();
        if (rect.top > window.innerHeight || rect.bottom < 0) current.scrollIntoView({ block: 'center' });
      }
    });
  };
  const handleClose = () => {
    if (closing.current || deleteBusy || !canLeaveInlineEditor()) return;
    closeDetail();
  };
  const moveTo = (nextId?: string) => {
    if (nextId && onOpenItem && !closing.current && !deleteBusy && canLeaveInlineEditor()) onOpenItem(nextId);
  };

  const closeHeroFullscreen = async () => {
    if (document.fullscreenElement === heroFullscreenFrameRef.current) {
      await document.exitFullscreen?.();
    }
    setIsHeroFullscreen(false);
  };

  const toggleHeroFullscreen = async () => {
    if (document.fullscreenElement === heroFullscreenFrameRef.current || isHeroFullscreen) {
      await closeHeroFullscreen();
      return;
    }
    if (!heroFullscreenFrameRef.current) return;
    railOffset.current = versionRail.current?.scrollLeft ?? 0;
    stopWarming();
    try {
      if (heroFullscreenFrameRef.current.requestFullscreen) {
        await heroFullscreenFrameRef.current.requestFullscreen();
      } else {
        setIsHeroFullscreen(true);
      }
    } catch {
      setIsHeroFullscreen(true);
    }
  };

  useEffect(() => { setLang(initialPromptLanguage ?? preferredLanguage); }, [preferredLanguage, initialPromptLanguage, id]);
  useLayoutEffect(() => {
    if (!id) return undefined;
    const activeElement = document.activeElement;
    if (activeElement instanceof HTMLElement && !backdropRef.current?.contains(activeElement)) {
      openerRef.current = activeElement;
    }
    modalRef.current?.focus({ preventScroll: true });
  }, [id]);

  useEffect(() => {
    if (!id) return undefined;
    const controller = new AbortController();
    const { signal } = controller;
    setItem(undefined);
    setLoadError(undefined);
    api.item(id, signal)
      .then(nextItem => { if (!signal.aborted) setItem(nextItem); })
      .catch(error => { if (!signal.aborted) setLoadError(error instanceof Error ? error.message : t('loadFailed')); });
    return () => controller.abort();
  }, [id, loadAttempt, t]);

  // Fetch the visible card's preview in parallel with the fresh, editable
  // item. Only the detail response decides which image to show.
  const previewPath = !initialImageId || coverPreview?.id === initialImageId ? coverPreview?.preview_path : undefined;
  useEffect(() => {
    if (!previewPath || isHeroFullscreen || heroImageRef.current || document.hidden || saveDataEnabled()) return;
    const preview = new Image();
    preview.src = mediaUrl(previewPath);
    void preview.decode().catch(() => undefined);
    return () => releasePreview(preview);
  }, [previewPath, isHeroFullscreen]);

  useEffect(() => {
    const syncHeroFullscreenState = () => setIsHeroFullscreen(document.fullscreenElement === heroFullscreenFrameRef.current);
    document.addEventListener('fullscreenchange', syncHeroFullscreenState);
    return () => document.removeEventListener('fullscreenchange', syncHeroFullscreenState);
  }, []);

  useEffect(() => {
    let focusTarget: HTMLElement | null = null;
    if (isHeroFullscreen) {
      heroFullscreenWasOpenRef.current = true;
      focusTarget = heroFullscreenCloseRef.current;
    } else if (heroFullscreenWasOpenRef.current) {
      heroFullscreenWasOpenRef.current = false;
      focusTarget = heroFullscreenTriggerRef.current;
    }
    if (!focusTarget) return undefined;
    const frame = window.requestAnimationFrame(() => focusTarget?.focus({ preventScroll: true }));
    return () => window.cancelAnimationFrame(frame);
  }, [isHeroFullscreen]);

  // Firefox discards the scroll position of a hidden strip. Reapply it
  // before painting, then reveal the selection if the viewport changed
  // or the editor returned directly to a later version.
  useLayoutEffect(() => {
    const rail = versionRail.current;
    if (isHeroFullscreen || !rail) return;
    rail.scrollLeft = railOffset.current;
    const selected = rail.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (!selected) return;
    const start = selected.offsetLeft;
    const end = start + selected.offsetWidth;
    if (start < rail.scrollLeft) rail.scrollLeft = start;
    else if (end > rail.scrollLeft + rail.clientWidth) rail.scrollLeft = end - rail.clientWidth;
  }, [isHeroFullscreen, item?.id]);

  const promptDisplayOrder = useMemo(() => {
    const original = resolveOriginalPrompt(item?.prompts)?.language;
    return original && !standardLanguages.includes(original) ? [...standardLanguages, original] : standardLanguages;
  }, [item]);

  const availablePromptRecords = useMemo(() => {
    if (!item) return [];
    return promptDisplayOrder
      .map(promptLanguage => item.prompts.find(prompt => prompt.language === promptLanguage && prompt.text.trim().length > 0))
      .filter((prompt): prompt is NonNullable<typeof prompt> => Boolean(prompt));
  }, [item, promptDisplayOrder]);

  useEffect(() => {
    // An intentionally selected empty tab must survive a round trip to
    // the editor or composer, even when generation uses a fallback prompt.
    if (!item || !id || initialPromptLanguage) return;
    const defaultPromptKey = `${id}:${preferredLanguage}`;
    if (lastDefaultPromptKeyRef.current === defaultPromptKey) return;
    const initialLanguage = resolveInitialPromptLanguage(item.prompts, preferredLanguage);
    const nextPrompt = resolvePromptRecord(availablePromptRecords, initialLanguage, initialLanguage);
    if (nextPrompt) setLang(nextPrompt.language);
    lastDefaultPromptKeyRef.current = defaultPromptKey;
  }, [item, availablePromptRecords, preferredLanguage, initialPromptLanguage, id]);

  const uniqueImages = useMemo(() => dedupeImages(item?.images || []), [item?.images]);
  const primaryImage = selectPrimaryImage(uniqueImages);
  const selectedImage = uniqueImages.find(image => image.id === selectedImageId) || primaryImage;
  const selectedImageIndex = selectedImage ? uniqueImages.findIndex(image => image.id === selectedImage.id) : -1;
  // Warm at most one likely preview at a time. Never preload originals
  // or download every version just to populate the thumbnail strip.
  const warmVersion = (img: ImageRecord, delay = 55) => {
    cancelWarmup();
    if (!img.preview_path || img.preview_path === img.original_path || img.id === selectedImage?.id || saveDataEnabled()) return;
    const src = mediaUrl(img.preview_path);
    warmTimer.current = window.setTimeout(() => {
      if (document.hidden || closing.current || heroFullscreenWasOpenRef.current || saveDataEnabled()) return;
      const current = warmImage.current;
      // A preview now used by the hero is no longer speculative.
      if (current?.getAttribute('src') === src) return;
      if (current && !current.complete && current.getAttribute('src') !== heroImageRef.current?.getAttribute('src')) return;
      releasePreview(current);
      const next = new Image();
      next.fetchPriority = 'low';
      next.src = src;
      warmImage.current = next;
      void next.decode().catch(() => undefined);
    }, delay);
  };

  const selectVersion = (index: number, button: HTMLButtonElement) => {
    cancelWarmup();
    const step = index - selectedImageIndex;
    if (!step) return;
    const image = uniqueImages[index];
    setSelectedImageId(image.id);

    // Reuse the visible thumbnail only if the selected preview misses the
    // next frame. A rapid second selection must invalidate the first.
    const thumb = button.querySelector('img');
    if (image.thumb_path && thumb?.complete && thumb.naturalWidth && thumb.getAttribute('src') === mediaUrl(image.thumb_path)) {
      window.requestAnimationFrame(() => {
        const hero = heroImageRef.current;
        if (hero && (!hero.complete || !hero.naturalWidth) && hero.getAttribute('src') === mediaUrl(imageHeroPath(image))) {
          setPendingThumbnail(image.id);
        }
      });
    }

    // Continue a one-step move in the same direction. After a jump, wait
    // for this preview to load before preparing the next one in the rail.
    const direction = step === -1 ? -1 : 1;
    const next = uniqueImages[index + direction] ?? uniqueImages[index - direction];
    if (!next) return;
    if (Math.abs(step) === 1) warmVersion(next, 10);
    else nextAfterLoad.current = next;
  };

  const selectedImageGenerationSource = generationSourceLabel(selectedImage);
  const hasDistinctGenerationPrompt = Boolean(selectedImage?.generation_prompt_text?.trim() && !item?.prompts.some(entry => entry.text.trim() === selectedImage.generation_prompt_text!.trim()));
  const heroPath = isHeroFullscreen ? imageOriginalPath(selectedImage) : imageHeroPath(selectedImage);
  const thumbnail = !isHeroFullscreen && selectedImage?.id === pendingThumbnail && selectedImage?.thumb_path;
  const heroStyle = selectedImage?.width && selectedImage.height
    ? ({ '--detail-image-aspect-ratio': `${selectedImage.width} / ${selectedImage.height}` } as CSSProperties)
    : undefined;
  useEffect(() => {
    if (!item) return;
    if (uniqueImages.length === 0) {
      setSelectedImageId(undefined);
      return;
    }
    if (!selectedImageId || !uniqueImages.some(image => image.id === selectedImageId)) {
      setSelectedImageId(primaryImage?.id || uniqueImages[0]?.id);
    }
  }, [item?.id, uniqueImages.length, primaryImage?.id, selectedImageId]);

  const filteredTagSuggestions = useMemo(() => {
    if (!item) return [];
    const existing = new Set(item.tags.map(tag => tag.name));
    const query = tagQuery.trim().toLowerCase();
    return tags
      .filter(tag => !existing.has(tag.name) && (!query || tag.name.toLowerCase().includes(query)))
      .slice(0, 8);
  }, [item, tags, tagQuery]);

  if (!id) return null;

  const prompt = item?.prompts.find(promptRecord => promptRecord.language === lang);
  const sourceNote = prompt?.provenance?.source_note;
  const displayTitle = item ? localizedDemoTitle(item, uiLanguage) : '';
  const sourceRepo = import.meta.env.VITE_COMMUNITY_GALLERY && (
    item?.source_name === 'wuyoscar/gpt_image_2_skill' ? 'wuyoscar/GPT-Image2-Skill'
      : item?.source_name === 'freestylefly/awesome-gpt-image-2' ? item.source_name : null
  );
  const downloadPath = imageOriginalPath(selectedImage);
  const downloadName = downloadFileName(
    displayTitle || item?.title || '',
    downloadPath,
    uniqueImages.length > 1 ? selectedImageIndex + 1 : undefined,
  );
  const originalPrompt = resolveOriginalPrompt(item?.prompts);
  const fallbackLanguage = preferredLanguage === 'origin' ? resolveInitialPromptLanguage(item?.prompts || [], preferredLanguage) : preferredLanguage;
  const resolvedPrompt = resolvePromptRecord(availablePromptRecords, lang, fallbackLanguage);
  const copyText = prompt?.text || resolvedPrompt?.text || resolvePromptText(item?.prompts, preferredLanguage, displayTitle || item?.title || '');
  const canOpenGeneration = () => editingPromptLanguage === undefined && !inlineLocked && canLeaveInlineEditor();
  const editSelectedImage = () => {
    if (item && selectedImage && canOpenGeneration()) onEditImage(item, selectedImage, lang);
  };
  const generateFromSelection = (withImage: boolean) => {
    if (!item || !canOpenGeneration()) return;
    onGenerate(item, {
      promptText: copyText,
      returnLanguage: lang,
      promptLanguage: prompt?.text ? prompt.language : (resolvedPrompt?.language || originalPrompt?.language || 'en'),
      referenceImage: withImage ? selectedImage : undefined,
      previewImage: selectedImage,
    });
  };
  const openGenerationHistory = (jobId: string) => {
    if (item && canOpenGeneration()) onGenerationHistory(item, jobId, selectedImage?.id, lang);
  };
  const setPendingSave = (pending?: PendingInlineSave) => {
    recoveryRequestId.current = undefined;
    pendingInlineSaveRef.current = pending;
    setPendingInlineSave(pending);
  };
  const saveInlineUpdate = async (base: ItemDetail, edits: ItemEdits, finish: (saved: boolean) => void) => {
    if (inlineMutationBusyRef.current) {
      finish(false);
      return;
    }
    inlineMutationBusyRef.current = true;
    setInlineMutationBusy(true);
    setInlineMutationError(undefined);
    try {
      const outcome = await saveItemEdits(api, base, edits);
      if (outcome.status === 'conflict' || outcome.status === 'deleted') {
        setPendingSave({ base, edits, issue: outcome, finish });
        return;
      }
      if (outcome.status === 'busy') {
        setInlineMutationError(t('itemEditChangedAgain'));
      } else {
        setPendingSave();
        setItem(outcome.item);
        onChanged();
        finish(true);
        return;
      }
    } catch {
      setInlineMutationError(t('saveFailed'));
    } finally {
      inlineMutationBusyRef.current = false;
      setInlineMutationBusy(false);
    }
    if (!pendingInlineSaveRef.current) finish(false);
  };
  const commitInlineUpdate = (edits: ItemEdits, base = item): Promise<boolean> => {
    if (!base || pendingInlineSaveRef.current) return Promise.resolve(false);
    return new Promise(resolve => {
      void saveInlineUpdate(base, dirtyItemEdits(base, edits), resolve);
    });
  };
  const bindInlineField = (fields: (value: string) => InlineFields) => ({
    onCommit: (value: string) => commitInlineUpdate({ fields: fields(value) }),
    onDirtyChange: (key: string, draft: string | undefined) => {
      if (draft === undefined) inlineDirtyFields.current.delete(key);
      else inlineDirtyFields.current.set(key, fields(draft));
    },
  });
  const applyInlineChoices = (keepDraft: Set<ItemEditConflict['key']>) => {
    if (pendingInlineSave?.issue.status !== 'conflict') return;
    const { issue, finish } = pendingInlineSave;
    void saveInlineUpdate(issue.current, resolveItemEdits(issue, keepDraft), finish);
  };
  const cancelInlineChoices = () => {
    pendingInlineSave?.finish(false);
    setPendingSave();
  };
  const recoverInlineDraft = async () => {
    if (!pendingInlineSave || inlineMutationBusyRef.current) return;
    inlineMutationBusyRef.current = true;
    setInlineMutationBusy(true);
    setInlineMutationError(undefined);
    try {
      const { base, edits, finish } = pendingInlineSave;
      // Opening a new item remounts all the inline editors. Include the other
      // dirty fields and use the latest copy we saw before the remote delete.
      const latest = item && item.updated_at > base.updated_at ? item : base;
      const fields: InlineFields = {};
      for (const draft of inlineDirtyFields.current.values()) Object.assign(fields, draft);
      Object.assign(fields, edits.fields);
      if (addingTag && tagQuery.trim() && !fields.tags) {
        fields.tags = editTags([...latest.tags.map(tag => tag.name), tagQuery]);
      }
      const promptTexts = { ...edits.promptTexts };
      if (editingPromptLanguage && promptDraft !== itemPromptText(promptEditBase.current, editingPromptLanguage)) {
        promptTexts[editingPromptLanguage] = promptDraft.trim();
      }
      const payload = itemCreateFromEdits(latest, { ...edits, fields, promptTexts });
      if (!payload.prompts.some(prompt => prompt.text.trim())) {
        setInlineMutationError(t('itemEditLastPrompt'));
        return;
      }
      recoveryRequestId.current ??= newRequestId();
      const saved = await api.createItem(payload, recoveryRequestId.current);
      setPendingSave();
      setItem(saved);
      onChanged();
      finish(true);
      onOpenItem?.(saved.id);
    } catch (error) {
      if (error && typeof error === 'object' && 'status' in error && error.status === 410) recoveryRequestId.current = undefined;
      setInlineMutationError(t('saveFailed'));
    } finally {
      inlineMutationBusyRef.current = false;
      setInlineMutationBusy(false);
    }
  };
  const toggleArchive = async () => {
    if (!item || inlineLocked || deleteBusy || !canLeaveInlineEditor()) return;
    if (await commitInlineUpdate({ fields: { archived: !item.archived } })) closeDetail();
  };
  const toggleFavorite = () => {
    if (!item || inlineLocked) return;
    void commitInlineUpdate({ fields: { favorite: !item.favorite } });
  };
  const handleDelete = async () => {
    if (!item || deleteBusy || inlineLocked || !canLeaveInlineEditor()) return;
    setDeleteBusy(true);
    try {
      await onDelete?.(item);
    } finally {
      setDeleteBusy(false);
    }
  };
  const handleCopyPrompt = async (text = copyText) => {
    const copied = await copyTextToClipboard(text);
    onCopyPrompt(copied);
  };
  const startPromptEdit = (language: string, text: string) => {
    if (!item || inlineLocked || editingPromptLanguage) return;
    setInlineMutationError(undefined);
    promptEditBase.current = item;
    setEditingPromptLanguage(language);
    setPromptDraft(text);
  };
  const endPromptEdit = () => {
    promptEditBase.current = undefined;
    setEditingPromptLanguage(undefined);
    setPromptDraft('');
  };
  const cancelPromptEdit = () => {
    if (inlineLocked) return false;
    if (editingPromptLanguage && promptDraft !== itemPromptText(promptEditBase.current, editingPromptLanguage)
      && !window.confirm(t('itemEditDiscardDraft'))) return false;
    endPromptEdit();
    return true;
  };
  const confirmPromptEdit = async () => {
    if (!editingPromptLanguage || !promptEditBase.current || inlineLocked) return;
    if (await commitInlineUpdate({ promptTexts: { [editingPromptLanguage]: promptDraft.trim() } }, promptEditBase.current)) endPromptEdit();
  };
  const unlinkTag = (tagName: string) => {
    if (!item || inlineLocked) return;
    const tags = editTags(item.tags.filter(tag => tag.name !== tagName).map(tag => tag.name));
    void commitInlineUpdate({ fields: { tags } });
  };
  const addTag = async (tagName: string) => {
    if (!item || inlineLocked) return;
    const nextTag = tagName.trim();
    if (!nextTag) return;
    const tags = editTags([...item.tags.map(tag => tag.name), nextTag]);
    if (await commitInlineUpdate({ fields: { tags } })) {
      setAddingTag(false);
      setTagQuery('');
    }
  };

  const focusableModalElements = () => {
    if (!backdropRef.current) return [];
    return Array.from(backdropRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
      .filter(element => !element.matches(':disabled') && (element.getClientRects().length > 0 || element === document.activeElement));
  };

  const handleModalKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if ((event.key === 'ArrowLeft' || event.key === 'ArrowRight') && position && !isHeroFullscreen
      && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey
      && !(event.target as HTMLElement).closest('input, textarea, select, [contenteditable=true], [role=tablist], [role=menu], .image-gallery-rail, details[open]')) {
      event.preventDefault();
      moveTo(event.key === 'ArrowLeft' ? position.previous : position.next);
      return;
    }
    if (event.key === 'Escape') {
      const target = event.target as HTMLElement | null;
      if (isHeroFullscreen) {
        event.preventDefault();
        void closeHeroFullscreen();
        return;
      }
      if (target?.closest('.inline-editable.is-editing, .prompt-edit-textarea, .tag-add-popover')) return;
      event.preventDefault();
      handleClose();
      return;
    }

    if (event.key !== 'Tab') return;
    if (isHeroFullscreen) {
      event.preventDefault();
      heroFullscreenCloseRef.current?.focus({ preventScroll: true });
      return;
    }
    const focusable = focusableModalElements();
    if (focusable.length === 0) {
      event.preventDefault();
      modalRef.current?.focus({ preventScroll: true });
      return;
    }
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    const activeElement = document.activeElement as HTMLElement | null;
    if (!activeElement || !backdropRef.current?.contains(activeElement)) {
      event.preventDefault();
      first.focus({ preventScroll: true });
      return;
    }
    if (event.shiftKey && activeElement === first) {
      event.preventDefault();
      last.focus({ preventScroll: true });
    } else if (!event.shiftKey && activeElement === last) {
      event.preventDefault();
      first.focus({ preventScroll: true });
    }
  };

  const stepper = position && position.total > 1 && !isHeroFullscreen && (
    <div className="detail-stepper">
      <button type="button" aria-label={t('galleryPrevious')} title={`${t('galleryPrevious')} (←)`} aria-keyshortcuts="ArrowLeft"
        disabled={!position.previous || inlineMutationBusy || deleteBusy} onClick={() => moveTo(position.previous)}><ChevronLeft size={18} /></button>
      <span>{position.index + 1} / {position.total}</span>
      <button type="button" aria-label={t('galleryNext')} title={`${t('galleryNext')} (→)`} aria-keyshortcuts="ArrowRight"
        disabled={!position.next || inlineMutationBusy || deleteBusy} onClick={() => moveTo(position.next)}><ChevronRight size={18} /></button>
    </div>
  );
  const managementActions = item && (showMutations || allowManagementActions) && (
    <details className="detail-management-actions" onKeyDown={event => {
      if (event.key !== 'Escape' || !event.currentTarget.open) return;
      event.preventDefault();
      event.stopPropagation();
      event.currentTarget.open = false;
      event.currentTarget.querySelector('summary')?.focus();
    }}>
      <summary tabIndex={0} aria-label={t('moreActions')} title={t('moreActions')}><MoreHorizontal size={20} /></summary>
      <div className="detail-management-menu">
        {showMutations && <button type="button" onClick={() => { if (!inlineLocked && canLeaveInlineEditor()) onEdit(item); }}><Pencil size={16} />{t('edit')}</button>}
        {allowManagementActions && <button type="button" disabled={deleteBusy || inlineLocked} onClick={toggleArchive}>
          {item.archived ? <ArchiveRestore size={16} /> : <Archive size={16} />}{t(item.archived ? 'galleryUnarchive' : 'galleryArchive')}
        </button>}
        {allowManagementActions && <button type="button" className="danger" disabled={deleteBusy} onClick={handleDelete}><Trash2 size={16} />{t('deleteReference')}</button>}
      </div>
    </details>
  );

  return (
    <div ref={backdropRef} className="modal-backdrop detail-backdrop" onClick={handleClose} onKeyDown={handleModalKeyDown}>
      <div
        ref={modalRef}
        className="detail modal polished-modal"
        onClick={e => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={displayTitle || item?.title || t('loading')}
        tabIndex={-1}
      >
        <header className="detail-compact-header" inert={isHeroFullscreen}>
          <span>{!item || titleScrolled ? displayTitle || item?.title || t('loading') : item.cluster?.name || t('cards')}</span>
          <button type="button" className="modal-icon-button" onClick={handleClose} aria-label={t('close')}><X size={20} /></button>
        </header>
        {!item ? (
          loadError ? (
            <div className="modal-load-error" role="alert">
              <p>{loadError}</p>
              <button type="button" className="secondary" onClick={() => setLoadAttempt(attempt => attempt + 1)}>{t('retry')}</button>
            </div>
          ) : <p className="modal-loading" role="status">{t('loading')}</p>
        ) : (
          <div className="detail-modal-content">
            <div className="detail-layout" onScroll={event => {
              if (titleRef.current) setTitleScrolled(titleRef.current.getBoundingClientRect().bottom <= event.currentTarget.getBoundingClientRect().top);
            }}>
              <section
                className={`modal-hero${uniqueImages.length === 1 ? ' has-single-hero' : ''}${isHeroFullscreen ? ' is-mobile-fullscreen' : ''}`}
                style={heroStyle}
              >
                {selectedImage ? (
                  <>
                    <div ref={heroFullscreenFrameRef} className={`detail-fullscreen-frame${isHeroFullscreen ? ' is-mobile-fullscreen' : ''}`}>
                      {thumbnail && <img className="version-preview" alt="" src={mediaUrl(thumbnail)} onError={() => setPendingThumbnail(undefined)} />}
                      <img
                        key={selectedImage.id}
                        ref={heroImageRef}
                        className="hero-image"
                        onError={() => {
                          nextAfterLoad.current = undefined;
                          setFailedImagePath(heroPath);
                        }}
                        onLoad={() => {
                          if (!isHeroFullscreen) setPendingThumbnail(undefined);
                          setFailedImagePath(undefined);
                          if (nextAfterLoad.current) {
                            warmVersion(nextAfterLoad.current, 10);
                            return;
                          }
                          // On first open, let the primary image finish first.
                          // A hover, focus or selection takes priority over this guess.
                          if (initialImageId || isHeroFullscreen || selectedImage !== primaryImage
                              || warmTimer.current !== undefined) return;
                          const neighbor = uniqueImages[selectedImageIndex + 1] ?? uniqueImages[selectedImageIndex - 1];
                          if (neighbor) warmVersion(neighbor, 300);
                        }}
                        onClick={() => void toggleHeroFullscreen()}
                        src={mediaUrl(heroPath)}
                        alt={displayTitle || item.title}
                      />
                      {failedImagePath === heroPath && (
                        <span className="version-preview-notice" role="status">
                          {t(thumbnail ? 'showingThumbnail' : 'galleryPreviewUnavailable')}
                        </span>
                      )}
                       <button ref={heroFullscreenCloseRef} className="modal-icon-button detail-fullscreen-close" type="button" onClick={closeHeroFullscreen} aria-label={t('closeFullscreen')}><X size={20} strokeWidth={2.25} /></button>
                    </div>
                    {uniqueImages.length > 1 && <span className="image-counter">{selectedImageIndex + 1} / {uniqueImages.length}</span>}
                     {isReferenceImage(selectedImage) && <span className="image-role-badge">{t('reference')}</span>}
                     <button ref={heroFullscreenTriggerRef} className="modal-icon-button detail-fullscreen-overlay" type="button" onClick={toggleHeroFullscreen} aria-label={t('viewFullscreen')} title={t('viewFullscreen')}>
                      <Maximize2 size={20} strokeWidth={2.25} />
                    </button>
                  </>
                ) : (
                  <div className="placeholder hero-image">{t('noImage')}</div>
                )}
                {stepper}
                <div className="mobile-hero-actions" aria-label={t('itemActions')}>
                  <button className="modal-icon-button mobile-hero-close" onClick={handleClose} aria-label={t('close')}>
                    <X size={20} strokeWidth={2.25} />
                  </button>
                  {(selectedImage || showMutations) && (
                    <span className="mobile-hero-primary-actions">
                       {selectedImage && <a className="modal-icon-button download-button" href={mediaUrl(downloadPath)} download={downloadName} aria-label={t('download')} title={t('download')}><Download size={18} /></a>}
                      {allowManagementActions && <button className="modal-icon-button favorite-button" onClick={toggleFavorite} disabled={inlineLocked} aria-label={item.favorite ? t('saved') : t('favorite')}>
                        <Heart size={18} fill={item.favorite ? 'currentColor' : 'none'} />
                      </button>}
                      {managementActions}
                       {showMutations && canGenerate && selectedImage && <button className="modal-icon-button mobile-generate-variant-button" disabled={editingPromptLanguage !== undefined || inlineLocked} onClick={editSelectedImage} aria-label={t('editThisImage')} title={t('editThisImage')}>
                         {imageEditIcon}
                      </button>}
                    </span>
                  )}
                </div>
                {uniqueImages.length > 1 && (
                   <div ref={versionRail} className="rail glass-rail image-gallery-rail" aria-label={t('itemImages')}>
                    {uniqueImages.map((img, index) => (
                      <button
                        type="button"
                        key={getImageIdentity(img)}
                        className={`image-gallery-thumb ${selectedImage?.id === img.id ? 'active' : ''}`}
                        onPointerEnter={event => { if (event.pointerType === 'mouse') warmVersion(img); }}
                        onPointerLeave={cancelWarmup}
                        onBlur={cancelWarmup}
                        onFocus={event => { if (event.currentTarget.matches(':focus-visible')) warmVersion(img); }}
                        onClick={event => selectVersion(index, event.currentTarget)}
                         aria-label={`${t('showImage')} ${index + 1} / ${uniqueImages.length}`}
                        aria-pressed={selectedImage?.id === img.id}
                      >
                        <img
                          src={mediaUrl(imageThumbnailPath(img) || imageDisplayPath(img))}
                          alt="" loading="lazy" decoding="async"
                          onError={({ currentTarget }) => {
                            // Older libraries may have a missing thumbnail. Try the
                            // display copy once without changing the selected version.
                            const fallback = mediaUrl(imageDisplayPath(img));
                            if (fallback && currentTarget.getAttribute('src') !== fallback) currentTarget.src = fallback;
                          }}
                        />
                         {isReferenceImage(img) && <span className="image-thumb-role-badge">{t('reference')}</span>}
                      </button>
                    ))}
                  </div>
                )}
              </section>

              <aside className="detail-side" inert={isHeroFullscreen}>
                <div className="detail-side-actions">
                  <span className="detail-side-primary-actions">
                     {showMutations && canGenerate && selectedImage && <button className="secondary generate-variant-button" disabled={editingPromptLanguage !== undefined || inlineLocked} onClick={editSelectedImage} aria-label={t('editThisImage')} title={t('editThisImage')}>{imageEditIcon}</button>}
                     {selectedImage && <a className="modal-icon-button download-button" href={mediaUrl(downloadPath)} download={downloadName} aria-label={t('download')} title={t('download')}><Download size={18} /></a>}
                    {allowManagementActions && <button className="modal-icon-button favorite-button" onClick={toggleFavorite} disabled={inlineLocked} aria-label={item.favorite ? t('saved') : t('favorite')}>
                      <Heart size={18} fill={item.favorite ? 'currentColor' : 'none'} />
                    </button>}
                    {managementActions}
                  </span>
                  <button className="modal-icon-button close" onClick={handleClose} aria-label={t('close')}>
                    <X size={20} strokeWidth={2.25} />
                  </button>
                </div>
                <div className="detail-identity">
                <InlineEditableField t={t} className="collection-inline-edit" value={item.cluster?.name || ''} placeholder={t('unclustered')} inputList="detail-collection-suggestions" {...bindInlineField(value => ({ cluster_name: value.trim() || null }))} editable={allowManagementActions} busy={inlineLocked}>
                  <datalist id="detail-collection-suggestions">
                    {clusters.map(collection => <option key={collection.id} value={collection.name} />)}
                  </datalist>
                </InlineEditableField>
                <h2 ref={titleRef}>
                  <InlineEditableField t={t} className="title-inline-edit" value={showMutations ? item.title : (displayTitle || item.title)} placeholder={t('titlePlaceholder')} {...bindInlineField(value => ({ title: value.trim() || item.title }))} editable={allowManagementActions} busy={inlineLocked} />
                </h2>
                <p className="muted metadata-row">
                  <InlineEditableField t={t} className="metadata-inline-edit" value={item.model || t('defaultModel')} placeholder={t('imageGeneratedFrom')} {...bindInlineField(value => ({ model: value.trim() || item.model }))} editable={allowManagementActions} busy={inlineLocked} />
                  <span>·</span>
                  <InlineEditableField t={t} className="metadata-inline-edit" value={item.author ? (import.meta.env.VITE_COMMUNITY_GALLERY || item.author.includes('/') ? item.author : '@' + item.author.replace(/^@+/, '')) : ''} placeholder={t('galleryAddAuthor')} {...bindInlineField(value => ({ author: value.replace(/^@/, '').trim() || null }))} editable={allowManagementActions} busy={inlineLocked} />
                  {item.source_url && (
                    <a className="source-icon-link" href={item.source_url} target="_blank" rel="noreferrer" aria-label={t('source')}>
                      <ExternalLink size={16} />
                    </a>
                  )}
                </p>
                {sourceRepo && (
                  <a className="collection-source" target="_blank" rel="noreferrer" href={`https://github.com/${sourceRepo}`}>
                    {sourceRepo}
                    <ExternalLink size={13} aria-hidden="true" />
                  </a>
                )}
                </div>
                <div className="prompt-blocks" aria-label={t('promptLanguage')}>
                  {(() => {
                    return (
                      <section className="prompt-block prompt-panel active" aria-label={t('cardPrompt')}>
                        <header className="prompt-block-header">
                          <div className="prompt-language-tabs tabs" role="tablist" aria-label={t('promptLanguage')} onKeyDown={event => {
                            if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
                            event.preventDefault();
                            const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
                            const current = tabs.indexOf(document.activeElement as HTMLButtonElement);
                            const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (current + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
                            tabs[next]?.click();
                            tabs[next]?.focus();
                          }}>
                            {promptDisplayOrder.map(promptLanguage => {
                              const tabPrompt = item.prompts.find(prompt => prompt.language === promptLanguage);
                              const isOriginalPrompt = Boolean(tabPrompt?.is_original || originalPrompt?.language === promptLanguage);
                              return (
                                <button
                                  type="button"
                                  role="tab"
                                  disabled={inlineLocked}
                                  aria-selected={lang === promptLanguage}
                                  aria-label={`${LANG_LABELS[promptLanguage] || promptLanguage}${isOriginalPrompt ? ` · ${t('origin')}` : ''}`}
                                  tabIndex={lang === promptLanguage ? 0 : -1}
                                  className={`prompt-language-tab ${lang === promptLanguage ? 'active' : ''} ${isOriginalPrompt ? 'is-original' : ''}`}
                                  onClick={() => { if (lang !== promptLanguage && cancelPromptEdit()) setLang(promptLanguage); }}
                                  title={isOriginalPrompt ? t('origin') : tabPrompt?.text.trim() ? undefined : t('promptText')}
                                  key={promptLanguage}
                                >
                                  {LANG_LABELS[promptLanguage] || promptLanguage}
                                </button>
                              );
                            })}
                          </div>
                          <span className="prompt-block-actions">
                            <button type="button" className="prompt-copy-icon" onClick={() => handleCopyPrompt(prompt?.text || '')} aria-label={t('copyPrompt')} title={t('copyPrompt')} disabled={!prompt?.text}>
                              <Copy size={16} strokeWidth={1.75} aria-hidden="true" /><span>{t('galleryCopy')}</span>
                            </button>
                            {allowManagementActions && <button type="button" className="prompt-edit-icon" onClick={() => startPromptEdit(lang, prompt?.text || '')} aria-label={t('edit')} title={t('edit')}>
                              <Pencil size={18} strokeWidth={1.75} aria-hidden="true" />
                            </button>}
                          </span>
                        </header>
                        <div className="prompt-panel-body">
                          {typeof sourceNote === 'string' && sourceNote && editingPromptLanguage !== lang &&
                            <p className="prompt-source-note" role="note">{sourceNote}</p>}
                          {allowManagementActions && editingPromptLanguage === lang ? (
                            <>
                              <textarea
                                className="prompt-edit-textarea"
                                value={promptDraft}
                                disabled={inlineLocked}
                                placeholder={t('promptText')}
                                autoFocus
                                onChange={event => setPromptDraft(event.target.value)}
                                onKeyDown={event => {
                                  if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
                                  if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') confirmPromptEdit();
                                  if (event.key === 'Escape') cancelPromptEdit();
                                }}
                              />
                              <span className="prompt-edit-controls">
                                 <button type="button" className="inline-edit-confirm" onClick={confirmPromptEdit} disabled={inlineLocked} aria-label={t('confirmEdit')}><Check size={14} /></button>
                                 <button type="button" className="inline-edit-cancel" onClick={cancelPromptEdit} disabled={inlineLocked} aria-label={t('cancelEdit')}><X size={14} /></button>
                              </span>
                            </>
                          ) : (
                            <div className={`prompt-inline-edit ${prompt?.text ? '' : 'notes-empty'} ${allowManagementActions ? '' : 'is-read-only'}`} onDoubleClick={() => { if (allowManagementActions) startPromptEdit(lang, prompt?.text || ''); }} tabIndex={allowManagementActions ? 0 : undefined} onKeyDown={event => { if (allowManagementActions && event.key === 'Enter') startPromptEdit(lang, prompt?.text || ''); }}>
                              {prompt?.text ? <p>{prompt.text}</p> : <span className="add-note-affordance">{t('promptText')}</span>}
                            </div>
                          )}
                        </div>
                      </section>
                    );
                  })()}
                </div>

                {pendingInlineSave?.issue.status === 'conflict' && (
                  <ItemEditConflictPanel key={pendingInlineSave.issue.current.etag} t={t} conflicts={pendingInlineSave.issue.conflicts} busy={inlineMutationBusy} onContinue={applyInlineChoices} onCancel={cancelInlineChoices} />
                )}
                {pendingInlineSave?.issue.status === 'deleted' && (
                  <section className="item-edit-conflict">
                    <p role="status">{t('recoverAllInlineDrafts')}</p>
                    <div className="item-edit-conflict-actions">
                      {!recoveryRequestId.current && <button type="button" className="secondary" disabled={inlineMutationBusy} onClick={cancelInlineChoices}>{t('cancel')}</button>}
                      <button type="button" className="primary" disabled={inlineMutationBusy} onClick={recoverInlineDraft}>{t('itemEditSaveAsNew')}</button>
                    </div>
                  </section>
                )}
                {inlineMutationError && <p className="provider-message" role="alert">{inlineMutationError}</p>}
                {(selectedImage?.generation_job_id || selectedImageGenerationSource) && (
                  <GenerationDetails t={t} jobId={canGenerate ? selectedImage?.generation_job_id : undefined} imageId={selectedImage?.id}>
                    {selectedImageGenerationSource && <p className="image-generation-provenance"><span>{t('generatedWith')}</span><strong>{selectedImageGenerationSource}</strong></p>}
                    {selectedImage?.generation_job_id && canGenerate && <button type="button" className="generation-history-link" disabled={editingPromptLanguage !== undefined || inlineLocked} onClick={() => openGenerationHistory(selectedImage.generation_job_id!)}>{t('imageGenerationHistory')}<ArrowRight size={14} aria-hidden="true" /></button>}
                    {selectedImage && hasDistinctGenerationPrompt && (
                      <section className="prompt-block prompt-panel active" aria-label={t('imagePrompt')}>
                        <header className="prompt-block-header">
                          <strong>{t('imagePrompt')}</strong>
                          <span className="prompt-block-actions">
                            <button type="button" className="prompt-copy-icon" onClick={() => handleCopyPrompt(selectedImage.generation_prompt_text || '')} disabled={!selectedImage.generation_prompt_text} aria-label={t('copyImagePrompt')}><Copy size={15} /></button>
                          </span>
                        </header>
                        <div className="prompt-panel-body"><div className="prompt-inline-edit"><p>{selectedImage.generation_prompt_text}</p></div></div>
                      </section>
                    )}
                  </GenerationDetails>
                )}
                <InlineEditableTextArea t={t} className="notes-inline-edit" value={item.notes || ''} placeholder={t('addNote')} {...bindInlineField(value => ({ notes: value.trim() || null }))} editable={allowManagementActions} busy={inlineLocked} />

                <div className="tags detail-tags">
                  {item.tags.map(tag => (
                     <span className="detail-tag-chip" key={tag.id}>#{tag.name}{allowManagementActions && <button type="button" className="tag-unlink-button" disabled={inlineLocked} onClick={() => unlinkTag(tag.name)} aria-label={t('removeTag').replace('${tag}', tag.name)}><X size={12} /></button>}</span>
                  ))}
                  {allowManagementActions && (addingTag ? (
                    <span className="tag-add-popover">
                      <input className="tag-add-input" autoFocus disabled={inlineLocked} aria-label={t('tags')} value={tagQuery} onChange={event => setTagQuery(event.target.value)} onKeyDown={event => { if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return; if (event.key === 'Enter') addTag(tagQuery); if (event.key === 'Escape') setAddingTag(false); }} placeholder={t('tags')} />
                      <button type="button" className="inline-edit-confirm" disabled={inlineLocked || !tagQuery.trim()} aria-label={t('confirmEdit')} onClick={() => addTag(tagQuery)}><Check size={12} /></button>
                      <button type="button" className="inline-edit-cancel" disabled={inlineLocked} aria-label={t('cancelEdit')} onClick={() => setAddingTag(false)}><X size={12} /></button>
                      {filteredTagSuggestions.length > 0 && <span className="tag-add-suggestions">{filteredTagSuggestions.map(tag => <button type="button" key={tag.id} disabled={inlineLocked} onClick={() => addTag(tag.name)}>#{tag.name}</button>)}</span>}
                    </span>
                  ) : (
                    <button type="button" className="add-tag-chip" disabled={inlineLocked} onClick={() => setAddingTag(true)} aria-label={t('tags')}><Plus size={14} /></button>
                  ))}
                </div>
              </aside>
            </div>
            {showMutations && canGenerate && (
              <div className="detail-reuse" inert={isHeroFullscreen}>
                <button type="button" className="prompt-generate-action" disabled={editingPromptLanguage !== undefined || inlineLocked}
                  onClick={() => generateFromSelection(false)}>{imageGenerateIcon}{t('galleryReuse')}</button>
                {selectedImage && <button type="button" className="prompt-reference-action" disabled={editingPromptLanguage !== undefined || inlineLocked}
                  onClick={() => generateFromSelection(true)}><ImagePlus size={18} />{t('galleryReuseImage')}</button>}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
