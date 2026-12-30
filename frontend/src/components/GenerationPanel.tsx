import { AttemptHistory, DiscardDialog, ReviewStrip, retryFileCleanup, type DiscardOutcome, type DiscardSelection } from './GenerationReview';
import {
  batchName, cancellationMessage, captureDraftImage, cleanupPending, discardEligible, fitsApiUploads,
  lastReviewPosition, progressForReview, referenceIndex, rememberReviewPosition, reviewSlots,
} from '../utils/generationReview';
import { isDirectCutout } from '../utils/cutout';
import { useUnsavedChanges } from '../hooks/useUnsavedChanges';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeft, Check, ChevronDown, ChevronLeft, ChevronRight, Clipboard, Clock3, Download, FilePlus2, Images, Info, Maximize2, MoreHorizontal, Paperclip, Pencil, Plus, RotateCcw, SlidersHorizontal, Trash2, Upload, X } from 'lucide-react';
import { api, mediaUrl } from '../api/client';
import {
  API_ENABLED, API_LEVELS, IMAGE_API, IMAGE_API_MODELS, cancellableImages, imageApiError, imageApiProvider, isApiJob,
} from '../api/openaiImages';
import { apiLevel, apiModel, apiModelLabel, useCheckImageSession, useImageApi } from './ImageApiControls';
import type { ClusterRecord, GenerationJobAcceptAsNewItemPayload, GenerationJobCreate, GenerationJobRecord, GenerationJobSetRecord, GenerationProviderQueueState, GenerationProviderStatus, GenerationSetCount, ImageRecord, ItemDetail, ItemSummary, TagRecord, TitleSuggestionProvider } from '../types';
import type { Translator } from '../utils/i18n';
import { acceptGenerationSetJob, generationSaveError, providerPauseSeconds } from '../utils/generationSets';
import { downloadFileName } from '../utils/images';
import { copyTextToClipboard } from '../utils/clipboard';
import { generationFailure } from '../utils/generationFailures';
import { resolveCopyPrompt, type PromptCopyLanguage } from '../utils/prompts';
import { extractPromptTemplateVariableRecords, resolvePromptTemplate } from '../utils/promptTemplateVariables';
import { createGenerationReviewSession, generationResultPosition, generationReviewNext, generationReviewOpenContext, generationReviewSlotNavigation, generationReviewSummary, generationSiblingNavigation, isActionableGenerationResult, mapGenerationRetryJobs, mapGenerationRetryToReviewSlot, reconcileGenerationReviewSession, resolveGenerationReviewSlot, retainPendingRetryJobIds, type GenerationReviewSession } from '../utils/generationSiblings';
import { shouldRestoreFocus, useModalFocus } from '../hooks/useModalFocus';
import SuggestedTitleField from './SuggestedTitleField';
import { isRefinement } from './CutoutRefiner';
import ImageEditPanel, { isCanvasJob, recoverApiEdit, type ImageEditSessionStatus } from './ImageEditPanel';
import type { UiLanguage } from '../types';
import type { GenerationDraftContext } from '../types';
import { generationQualityInfo, loadGenerationQuality, saveGenerationQuality } from '../utils/generationQuality';
import { HistoryQuality, ResultQuality } from './GenerationQuality';

function providerReady(provider: GenerationProviderStatus) {
  return Boolean(provider.available && provider.authenticated && provider.configured);
}

function providerCanGenerate(provider?: GenerationProviderStatus) {
  if (!provider) return false;
  return provider.can_generate ?? providerReady(provider);
}

function providerReadinessLabel(provider: GenerationProviderStatus | undefined, t: Translator) {
  if (!provider) return t('providerUnavailable');
  if (providerCanGenerate(provider)) return t('providerReady').replace('${provider}', provider.display_name);
  const name = compactProviderLabel(provider);
  if (provider.state === 'expired' || provider.status === 'auth_error') return t('reconnectProvider').replace('${provider}', name);
  if (!provider.configured) return t('configureProvider').replace('${provider}', name);
  if (provider.status === 'login_required' || provider.state === 'not_connected' || provider.state === 'disconnected') {
    return t('connectProvider').replace('${provider}', name);
  }
  if (provider.message) return provider.message;
  return t('providerUnavailableForGeneration').replace('${provider}', provider.display_name);
}

function compactProviderReadinessLabel(provider: GenerationProviderStatus | undefined, t: Translator) {
  if (providerCanGenerate(provider)) return t('generationReady');
  return providerReadinessLabel(provider, t);
}

function compactProviderLabel(provider: GenerationProviderStatus | undefined) {
  if (provider?.provider === 'openai_codex_oauth_native') return 'ChatGPT';
  if (provider?.provider === 'xai_grok_oauth') return 'Grok';
  return provider?.display_name || 'Provider';
}

function compactProviderStateLabel(provider: GenerationProviderStatus | undefined, t: Translator) {
  if (providerCanGenerate(provider)) return t('providerStateAvailable');
  if (provider?.state === 'expired' || provider?.status === 'auth_error') return t('providerStateExpired');
  if (provider && !provider.configured) return t('providerStateNotConfigured');
  if (provider?.authenticated) return t('providerStateUnavailable');
  return t('providerStateNotConnected');
}

function statusLabel(status: string, t: Translator, isUsedAsGenerationReference = false) {
  if (status === 'queued') return t('queueQueued');
  if (status === 'running') return t('queueRunning');
  if (status === 'succeeded') return isUsedAsGenerationReference ? t('queueUsedAsReference') : t('queueReady');
  if (status === 'accepted') return t('queueSaved');
  if (status === 'discarded') return t('queueDiscarded');
  if (status === 'cancelled') return t('queueCancelled');
  if (status === 'failed') return t('queueFailed');
  return status;
}

function jobResultUrl(job: GenerationJobRecord) {
  return job.result_path && !['discarded', 'cancelled', 'failed'].includes(job.status) ? mediaUrl(job.result_path) : '';
}

function promptProvenance(language: string) {
  return { kind: 'manual', source_language: language, derived_from: null, method: null };
}

const ASPECT_RATIO_OPTIONS = [
  { value: 'auto', label: 'Auto' },
  { value: '1:1', label: '1:1' },
  { value: '3:4', label: '3:4' },
  { value: '9:16', label: '9:16' },
  { value: '4:3', label: '4:3' },
  { value: '16:9', label: '16:9' },
];

const QUALITY_OPTIONS = [
  { value: 'auto', label: 'Auto' },
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
];

const GROK_QUALITY_OPTIONS = QUALITY_OPTIONS.filter(option => option.value === 'low' || option.value === 'medium');
const GROK_RESOLUTION_OPTIONS = [
  { value: '1k', label: '1K' },
  { value: '2k', label: '2K' },
];

const MAX_EDIT_ATTACHMENTS = 4;
const MAX_OPEN_CONTEXT_ACTIVE_FETCHES = 16;
const HISTORY_FOCUSABLE_SELECTOR = 'button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';
const SAVE_NEW_LANGUAGE_OPTIONS = [
  { value: 'en', labelKey: 'englishPrompt' },
  { value: 'zh_hant', labelKey: 'traditionalChinesePrompt' },
  { value: 'zh_hans', labelKey: 'simplifiedChinesePrompt' },
] as const;

type EditAttachment = {
  id: string;
  name: string;
  source: 'uploaded' | 'generated_result' | 'library';
  previewUrl: string;
  dataUrl?: string;
  resultPath?: string;
  resultSha256?: string;
  imageId?: string;
  sourceItemId?: string;
  role?: string;
};

type GenerationDraftSettings = {
  promptLanguage: string;
  provider: string;
  aspectRatio: string;
  quality: string;
  apiQuality: string;
  apiImageModel: string;
  grokQuality: string;
  grokResolution: string;
};

type DraftCaret = { start: number; end: number; scroll: number };

type ReviewTarget = Pick<GenerationJobRecord, 'id' | 'source_item_id' | 'generation_group_id' | 'generation_group_index'>;

export type GenerationComposerDraft = GenerationDraftSettings & {
  // The owner changes on submission, never by simply viewing another job.
  groupId?: string;
  returnTo?: ReviewTarget;
  caret?: DraftCaret;
  missingInputId?: string;
  dirty: boolean;
  promptText: string;
  attachments: EditAttachment[];
  templateValues: Record<string, string>;
  baseline: { prompt: string; attachmentIds: string; templateValues: Record<string, string>; settings: GenerationDraftSettings };
};

function libraryAttachment(image: ImageRecord, title: string): EditAttachment {
  return {
    id: `library-${image.id}`,
    name: title,
    source: 'library',
    previewUrl: mediaUrl(image.preview_path || image.thumb_path || image.original_path),
    imageId: image.id,
    sourceItemId: image.item_id,
    role: image.role,
  };
}

function jobAttachments(job?: GenerationJobRecord): EditAttachment[] {
  if (isRefinement(job) || isDirectCutout(job)) return [];
  const inputs = job?.parameters?.input_images;
  if (!Array.isArray(inputs)) return [];
  return inputs.flatMap((raw, index) => {
    if (!raw || typeof raw !== 'object') return [];
    const input = raw as Record<string, unknown>;
    const source = input.source === 'library' ? 'library' : input.source === 'generated_result' ? 'generated_result' : 'uploaded';
    const resultPath = typeof input.result_path === 'string' ? input.result_path : undefined;
    const previewPath = typeof input.preview_path === 'string' ? input.preview_path : undefined;
    return [{
      id: typeof input.id === 'string' ? input.id : `job-${job?.id}-${index}`,
      name: typeof input.name === 'string' ? input.name : `Reference ${index + 1}`,
      source,
      previewUrl: previewPath ? mediaUrl(previewPath) : resultPath ? mediaUrl(resultPath) : '',
      resultPath,
      imageId: typeof input.image_id === 'string' ? input.image_id : undefined,
      sourceItemId: typeof input.source_item_id === 'string' ? input.source_item_id : undefined,
      role: typeof input.role === 'string' ? input.role : undefined,
    }];
  });
}

function restorableJobAttachments(job?: GenerationJobRecord): EditAttachment[] {
  return jobAttachments(job).filter(attachment => Boolean(attachment.dataUrl || attachment.resultPath || attachment.imageId));
}

function buildInitialMetadata(job: GenerationJobRecord, item?: ItemDetail): GenerationJobAcceptAsNewItemPayload {
  const prompt = (job.edited_prompt_text || job.prompt_text || '').trim();
  const position = generationResultPosition(job);
  const titleSuffix = position ? ` Variant ${position.index}` : ' Variant';
  return {
    title: item ? `${item.title}${titleSuffix}` : `Generated image${position ? titleSuffix : ''}`,
    cluster_name: item?.cluster?.name || '',
    tags: item?.tags.map(tag => tag.name) || [],
    model: job.model || item?.model || 'ChatGPT Image2',
    source_name: 'Generation variant',
    source_url: item?.source_url || '',
    author: 'User',
    notes: '',
    prompts: [{ language: job.prompt_language || 'en', text: prompt, is_primary: true, is_original: true, provenance: promptProvenance(job.prompt_language || 'en') }],
  };
}

function jobPrompt(job?: GenerationJobRecord) {
  return job ? (job.edited_prompt_text || job.prompt_text || '').trim() : '';
}

function jobAspectRatio(job?: GenerationJobRecord) {
  const value = job?.parameters?.requested_aspect_ratio;
  return typeof value === 'string' && value ? value : 'auto';
}

function jobQuality(job?: GenerationJobRecord) {
  const value = job?.parameters?.quality;
  if (value === 'standard') return 'medium';
  return typeof value === 'string' && ['auto', 'low', 'medium', 'high'].includes(value) ? value : job?.provider === 'xai_grok_oauth' ? 'medium' : 'high';
}

function jobResolution(job?: GenerationJobRecord) {
  const value = job?.parameters?.resolution;
  return typeof value === 'string' && ['1k', '2k'].includes(value) ? value : '1k';
}

function jobInputLimit(job?: GenerationJobRecord) {
  return job?.provider === 'xai_grok_oauth' ? 3 : MAX_EDIT_ATTACHMENTS;
}

const STALE_RUNNING_JOB_MS = 10 * 60 * 1000;

function retriedByJobId(job?: GenerationJobRecord) {
  const value = job?.metadata?.retried_by_generation_job_id;
  return typeof value === 'string' && value ? value : '';
}

function canRetryFailedJob(job?: GenerationJobRecord) {
  return job?.status === 'failed' && !isApiJob(job) && !isDirectCutout(job) && !retriedByJobId(job);
}

function isStaleRunningJob(job?: GenerationJobRecord) {
  if (isApiJob(job) || job?.status !== 'running') return false;
  const started = Date.parse(job.started_at || job.updated_at || job.created_at);
  return Number.isFinite(started) && Date.now() - started > STALE_RUNNING_JOB_MS;
}

function jobModel(job?: GenerationJobRecord) {
  if (isApiJob(job)) return `API · ${apiModelLabel(job?.model || '')}`;
  if (job?.metadata?.generation_route === 'images') return job.model || 'gpt-image-2';
  const parameterModel = job?.parameters?.orchestrator_model;
  const metadataModel = job?.metadata?.orchestrator_model;
  if (typeof parameterModel === 'string' && parameterModel) return parameterModel;
  if (typeof metadataModel === 'string' && metadataModel) return metadataModel;
  return job?.model || 'Default';
}

function optionLabel(options: { value: string; label: string }[], value: string, t: Translator) {
  if (value === 'auto') return t('generationAuto');
  if (value === 'low') return t('generationLow');
  if (value === 'medium') return t('generationMedium');
  if (value === 'high') return t('generationHigh');
  if (value === 'xhigh') return t('qualityXHigh');
  if (value === 'max') return t('qualityMax');
  return options.find(option => option.value === value)?.label || value;
}

function localizedGenerationSetProgressText(set: GenerationJobSetRecord, t: Translator) {
  const parts = [t('finished').replace('${completed}', String(set.completed)).replace('${total}', String(set.total))];
  if (set.running) parts.push(`${set.running} ${t('queueRunning')}`);
  if (set.queued) parts.push(`${set.queued} ${t('queueQueued')}`);
  if (set.succeeded) parts.push(`${set.succeeded} ${t('queueReady')}`);
  if (set.failed) parts.push(`${set.failed} ${t('queueFailed')}`);
  if (set.cancelled) parts.push(`${set.cancelled} ${t('queueCancelled')}`);
  return parts.join(' · ');
}

function scrollIntoViewRespectingMotion(element: HTMLElement | null, block: ScrollLogicalPosition) {
  if (!element) return;
  const behavior: ScrollBehavior = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';
  element.scrollIntoView({ behavior, block });
}

function watchMotionEnd(element: HTMLElement | null, callback: () => void) {
  if (!element || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    callback();
    return () => undefined;
  }
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    element.removeEventListener('animationend', handleAnimationEnd);
    element.removeEventListener('transitionend', handleTransitionEnd);
    window.clearTimeout(fallback);
    callback();
  };
  const handleAnimationEnd = (event: AnimationEvent) => {
    if (event.target === element) finish();
  };
  const handleTransitionEnd = (event: TransitionEvent) => {
    if (event.target === element) finish();
  };
  element.addEventListener('animationend', handleAnimationEnd);
  element.addEventListener('transitionend', handleTransitionEnd);
  const fallback = window.setTimeout(finish, 260);
  return () => {
    if (finished) return;
    finished = true;
    element.removeEventListener('animationend', handleAnimationEnd);
    element.removeEventListener('transitionend', handleTransitionEnd);
    window.clearTimeout(fallback);
  };
}

function mergeGenerationJobs(current: GenerationJobRecord[], incoming: GenerationJobRecord[]) {
  const incomingIds = new Set(incoming.map(job => job.id));
  return [...incoming, ...current.filter(job => !incomingIds.has(job.id))];
}

const GENERATION_SET_OPTIONS: Exclude<GenerationSetCount, 1>[] = [3, 5, 10];

function isTitleSuggestionProvider(value: string | undefined): value is TitleSuggestionProvider {
  return value === 'openai_codex_oauth_native' || value === 'xai_grok_oauth';
}

export default function GenerationPanel({
  item,
  preferredLanguage,
  onClose,
  onBackToQueue,
  onBackToDraft,
  onOpenProviders,
  onQueueChanged,
  onAccepted,
  t,
  initialJobId,
  clusters = [],
  tags = [],
  promptVariablesEnabled = false,
  defaultAiProvider,
  initialDraft,
  savedDraft,
  hasParkedDraft: parkedDraftDirty = false,
  returnTo,
  onReopen,
  onReviewExit,
  parkedResultPaths = [],
  onSaveDraft,
  providerRefreshKey = 0,
  uiLanguage = 'en',
}: {
  item?: ItemDetail;
  preferredLanguage: PromptCopyLanguage;
  onClose: () => void;
  onBackToQueue?: () => void;
  onBackToDraft?: () => void;
  onOpenProviders: () => void;
  onQueueChanged?: () => void;
  onAccepted: (item?: ItemDetail, message?: string) => void;
  t: Translator;
  uiLanguage?: UiLanguage;
  initialJobId?: string;
  clusters?: ClusterRecord[];
  tags?: TagRecord[];
  promptVariablesEnabled?: boolean;
  defaultAiProvider: TitleSuggestionProvider;
  initialDraft?: GenerationDraftContext;
  savedDraft?: GenerationComposerDraft;
  hasParkedDraft?: boolean;
  returnTo?: ReviewTarget;
  onReopen?: (target: ReviewTarget) => void;
  onReviewExit?: (target: ReviewTarget) => void;
  parkedResultPaths?: readonly string[];
  onSaveDraft?: (draft: GenerationComposerDraft) => void;
  providerRefreshKey?: number;
}) {
  const [editResults, setEditResults] = useState<{ id: string; job: GenerationJobRecord; reopen?: boolean }[]>([]);
  const [editingResult, setEditingResult] = useState<{ sourceId: string; versionId?: string }>();
  const editingResultId = editingResult?.sourceId;
  const editSessionStatus = useRef<Record<string, ImageEditSessionStatus>>({});
  const resumeOwnedEdit = (job: GenerationJobRecord) => {
    const owner = Object.entries(editSessionStatus.current).find(([, session]) => session.childJobIds?.includes(job.id));
    if (!owner) return false;
    setEditingResult({ sourceId: owner[0], versionId: job.id });
    setShowHistoryDrawer(false);
    return true;
  };
  const hasProtectedEditSession = (job: GenerationJobRecord) => {
    return [job.id, 'reopen-' + job.id].some(key => {
      const session = editSessionStatus.current[key];
      return Boolean(session && (session.unsavedVersions || session.pendingDraft || session.blocking || session.running));
    });
  };
  const editCopy = {
    en: { edit: 'Edit image', continue: 'Continue editing', reference: 'Use as reference image', loss: 'Close generator? ${count} unsaved edited versions and pending drafts will be lost. Submitted jobs stay in the queue.', draftLoss: 'Close generator and discard pending drafts? Submitted jobs stay in the queue.', running: 'Close generator? An image edit is still running. It will stay in the queue.' },
    zh_hant: { edit: '編輯圖片', continue: '繼續編輯', reference: '用作參考圖片', loss: '關閉生成器？將失去 ${count} 個未儲存編輯版本及草稿。已提交工作會保留在佇列。', draftLoss: '關閉生成器並捨棄草稿？已提交工作會保留在佇列。', running: '關閉生成器？圖片仍在編輯中，工作會保留在佇列。' },
    zh_hans: { edit: '编辑图片', continue: '继续编辑', reference: '用作参考图片', loss: '关闭生成器？将丢失 ${count} 个未保存编辑版本及草稿。已提交任务保留在队列。', draftLoss: '关闭生成器并丢弃草稿？已提交任务保留在队列。', running: '关闭生成器？图片仍在编辑中，任务保留在队列。' },
  }[uiLanguage];
  const sourcePrompt = resolveCopyPrompt(item?.prompts, preferredLanguage);
  const defaultPromptLanguage = initialDraft?.promptLanguage || sourcePrompt?.language || (preferredLanguage === 'origin' ? 'en' : preferredLanguage);
  const defaultPrompt = initialDraft?.promptText ?? sourcePrompt?.text ?? item?.title ?? '';
  const imageApi = useImageApi(t);
  const [accountProviders, setProviders] = useState<GenerationProviderStatus[]>([]);
  const providers = useMemo(() => API_ENABLED
    ? [...accountProviders, imageApiProvider(imageApi.ready)] : accountProviders, [accountProviders, imageApi.ready]);
  const [providersLoading, setProvidersLoading] = useState(true);
  const [jobs, setJobs] = useState<GenerationJobRecord[]>([]);
  const [acceptedTargets, setAcceptedTargets] = useState<Record<string, { id: string; title: string }>>({});
  const [activeGenerationSet, setActiveGenerationSet] = useState<GenerationJobSetRecord>();
  const [providerQueueStates, setProviderQueueStates] = useState<GenerationProviderQueueState[]>([]);
  const [statusRefreshFailed, setStatusRefreshFailed] = useState(false);
  const statusRefreshRequestRef = useRef(0);
  const statusRefreshBusyRef = useRef(false);
  const [provider, setProvider] = useState(savedDraft?.provider || defaultAiProvider);
  const providerRef = useRef(provider);
  providerRef.current = provider;
  const [aspectRatio, setAspectRatio] = useState(savedDraft?.aspectRatio || 'auto');
  const [quality, setQuality] = useState(() => savedDraft?.quality || loadGenerationQuality('auto'));
  const [apiQuality, setApiQuality] = useState<string>(() => apiLevel(savedDraft?.apiQuality));
  const [apiImageModel, setApiImageModel] = useState<string>(() => apiModel(savedDraft?.apiImageModel));
  const paid = provider === IMAGE_API;
  const [grokQuality, setGrokQuality] = useState(savedDraft?.grokQuality || 'medium');
  const [grokResolution, setGrokResolution] = useState(savedDraft?.grokResolution || '1k');
  const [openControl, setOpenControl] = useState<'provider' | 'aspect' | 'quality' | null>(null);
  const [generationCountMenuOpen, setGenerationCountMenuOpen] = useState(false);
  const [cancelSetBusy, setCancelSetBusy] = useState(false);
  const [queueClock, setQueueClock] = useState(() => Date.now());
  const [promptText, setPromptText] = useState(savedDraft?.promptText ?? defaultPrompt);
  const [promptLanguage, setPromptLanguage] = useState(savedDraft?.promptLanguage || defaultPromptLanguage);
  const [editAttachments, setEditAttachments] = useState<EditAttachment[]>(() => savedDraft?.attachments ?? (initialDraft?.referenceImage
    ? [libraryAttachment(initialDraft.referenceImage, item?.title || '')] : []));
  const draftSettings = { promptLanguage, provider, aspectRatio, quality, grokQuality, grokResolution, apiQuality, apiImageModel };
  const openingDraftRef = useRef(savedDraft?.baseline ?? { prompt: defaultPrompt, attachmentIds: editAttachments.map(attachment => attachment.id).join('|'), templateValues: {} as Record<string, string>, settings: draftSettings });
  const composerStartedRef = useRef(!initialJobId || Boolean(savedDraft));
  const afterClose = useRef<(() => void) | undefined>(undefined);
  const caret = useRef<DraftCaret | undefined>(savedDraft?.caret);
  const [missingInputId, setMissingInputId] = useState(savedDraft?.missingInputId);
  const [discardSelection, setDiscardSelection] = useState<DiscardSelection>();
  const [marked, setMarked] = useState<string[]>([]);
  const [markHistory, setMarkHistory] = useState<{ id: string; added: boolean }[]>([]);
  const lastMarkTime = useRef(-Infinity);
  const [repairing, setRepairing] = useState(false);
  const closeStartedRef = useRef(false);
  const readingAttachmentsRef = useRef(false);
  const [readingAttachments, setReadingAttachments] = useState(false);
  const readingResultRef = useRef<AbortController | undefined>(undefined);
  const readingResult = readingAttachments && Boolean(readingResultRef.current);
  useEffect(() => () => readingResultRef.current?.abort(), []);
  const [referenceMenuOpen, setReferenceMenuOpen] = useState(false);
  const [referencePicker, setReferencePicker] = useState<'library' | 'recent' | null>(null);
  const [libraryItems, setLibraryItems] = useState<ItemSummary[]>([]);
  const [libraryQuery, setLibraryQuery] = useState('');
  const [libraryItem, setLibraryItem] = useState<ItemDetail>();
  const [recentJobs, setRecentJobs] = useState<GenerationJobRecord[]>([]);
  const [pickerBusy, setPickerBusy] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [notice, setNotice] = useState('');
  const inform = (copy: string) => { setMessage(''); setNotice(copy); };
  useEffect(() => {
    if (message) setNotice('');
    if (!notice) return;
    const timeout = window.setTimeout(() => setNotice(''), 4200);
    return () => window.clearTimeout(timeout);
  }, [message, notice]);
  const draftGroup = useRef(savedDraft?.groupId);
  const [activeJobId, setActiveJobId] = useState<string | undefined>(initialJobId || savedDraft?.returnTo?.id);
  const [focusedJobHighlightId, setFocusedJobHighlightId] = useState<string | undefined>(initialJobId);
  const [reviewJob, setReviewJob] = useState<GenerationJobRecord>();
  const [saveTargetLost, setSaveTargetLost] = useState(false);
  const metadataBaseline = useRef<GenerationJobAcceptAsNewItemPayload | undefined>(undefined);
  const [metadataDraft, setMetadataDraft] = useState<GenerationJobAcceptAsNewItemPayload>();
  const [metadataTagsText, setMetadataTagsText] = useState('');
  const [metadataTagQuery, setMetadataTagQuery] = useState('');
  const [isSavePanelClosing, setIsSavePanelClosing] = useState(false);
  const savePanelClosingRef = useRef(false);
  const [showHistoryDrawer, setShowHistoryDrawer] = useState(false);
  const historyFocusReturnPendingRef = useRef(false);
  const [isHistoryDrawerClosing, setIsHistoryDrawerClosing] = useState(false);
  const [historyReviewJobId, setHistoryReviewJobId] = useState<string | undefined>(initialJobId);
  const [historyMissing, setHistoryMissing] = useState(false);
  const [batchReviewSession, setBatchReviewSession] = useState<GenerationReviewSession>();
  const [batchReviewPaused, setBatchReviewPaused] = useState(false);
  const [pendingRetryJobIds, setPendingRetryJobIds] = useState<string[]>([]);
  const [isClosing, setIsClosing] = useState(false);
  const [isStageFullscreen, setIsStageFullscreen] = useState(false);
  const inspectorRef = useRef<HTMLDialogElement | null>(null);
  const [inspection, setInspection] = useState<
    { title: string; image: string } | { title: string; prompt: string } | { title: string; editable: true }
  >();
  useLayoutEffect(() => {
    const dialog = inspectorRef.current;
    if (!dialog || !inspection) return;
    if (!dialog.open) dialog.showModal();
    if ('editable' in inspection) {
      const expanded = dialog.querySelector('textarea');
      const original = promptInputRef.current;
      if (!expanded || !original) return;
      expanded.focus({ preventScroll: true });
      expanded.setSelectionRange(original.selectionStart, original.selectionEnd);
      expanded.scrollTop = original.scrollTop;
    }
  }, [inspection]);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onAcceptedRef = useRef(onAccepted);
  const createJobInFlightRef = useRef(false);
  const acceptAsNewInFlightRef = useRef(false);
  onAcceptedRef.current = onAccepted;
  const onQueueChangedRef = useRef(onQueueChanged);
  onQueueChangedRef.current = onQueueChanged;
  const pendingAcceptedRef = useRef<{ item?: ItemDetail; message?: string } | undefined>(undefined);
  const metadataPanelRef = useRef<HTMLElement | null>(null);
  const focusedJobRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLElement | null>(null);
  const resultImageRef = useRef<HTMLImageElement | null>(null);
  const fullscreenFrameRef = useRef<HTMLDivElement | null>(null);
  const fullscreenTriggerRef = useRef<HTMLButtonElement | null>(null);
  const fullscreenCloseRef = useRef<HTMLButtonElement | null>(null);
  const fullscreenWasOpenRef = useRef(false);
  const generationCountMenuRef = useRef<HTMLDivElement | null>(null);
  const generationCountTriggerRef = useRef<HTMLButtonElement | null>(null);
  const generationCountFocusOnOpenRef = useRef(false);
  const generationCountCloseTimerRef = useRef<number | undefined>(undefined);
  const controlTriggerRefs = useRef<Record<'provider' | 'aspect' | 'quality', HTMLButtonElement | null>>({ provider: null, aspect: null, quality: null });
  const referenceAddTriggerRef = useRef<HTMLButtonElement | null>(null);
  const referenceAddWrapRef = useRef<HTMLDivElement | null>(null);
  const historyTriggerRef = useRef<HTMLButtonElement | null>(null);
  const historyDrawerRef = useRef<HTMLElement | null>(null);
  const libraryItemBackRef = useRef<HTMLButtonElement | null>(null);
  const librarySearchRef = useRef<HTMLInputElement | null>(null);
  const libraryItemRequestRef = useRef(0);
  const saveAsNewTriggerRef = useRef<HTMLButtonElement | null>(null);
  const attachmentInputRef = useRef<HTMLInputElement | null>(null);
  const promptInputRef = useRef<HTMLTextAreaElement | null>(null);
  const initialFocusAppliedRef = useRef(false);
  const jobsRequestRef = useRef(0);
  const previewRequestRef = useRef<AbortController | undefined>(undefined);
  const generationSetRequestRef = useRef(0);
  const jobsRef = useRef<GenerationJobRecord[]>(jobs);
  const batchReviewCursorJobIdRef = useRef<string | undefined>(initialJobId);
  jobsRef.current = jobs;

  const clearGenerationCountCloseTimer = () => {
    if (generationCountCloseTimerRef.current === undefined) return;
    window.clearTimeout(generationCountCloseTimerRef.current);
    generationCountCloseTimerRef.current = undefined;
  };
  const scheduleGenerationCountClose = () => {
    clearGenerationCountCloseTimer();
    generationCountCloseTimerRef.current = window.setTimeout(() => {
      generationCountCloseTimerRef.current = undefined;
      setGenerationCountMenuOpen(false);
    }, 140);
  };

  const invalidateGenerationSetRequest = () => {
    generationSetRequestRef.current += 1;
  };

  const invalidateGenerationRefreshRequests = () => {
    previewRequestRef.current?.abort();
    jobsRequestRef.current += 1;
    generationSetRequestRef.current += 1;
  };

  const replaceGenerationJobs = (nextJobs: GenerationJobRecord[]) => {
    jobsRef.current = nextJobs;
    setJobs(nextJobs);
    return nextJobs;
  };

  const updateGenerationJobs = (update: (current: GenerationJobRecord[]) => GenerationJobRecord[]) => (
    replaceGenerationJobs(update(jobsRef.current))
  );

  const setActiveGenerationSetSafely = (next?: GenerationJobSetRecord) => {
    invalidateGenerationSetRequest();
    setActiveGenerationSet(next);
  };

  const activeJob = useMemo(() => jobs.find(job => job.id === activeJobId), [jobs, activeJobId]);
  const historyReviewJob = useMemo(() => jobs.find(job => job.id === historyReviewJobId), [jobs, historyReviewJobId]);
  const visibleJobs = useMemo(() => jobs, [jobs]);
  const selectedStageJob = useMemo(() => {
    const candidate = historyReviewJob || activeJob;
    if (!candidate) return undefined;
    const slot = batchReviewSession?.slots.find(reviewSlot => reviewSlot.currentJobId === candidate.id || reviewSlot.originalJobId === candidate.id);
    if (slot?.resultPath && !candidate.result_path && !['discarded', 'cancelled', 'failed'].includes(candidate.status)) return { ...candidate, result_path: slot.resultPath };
    return candidate;
  }, [activeJob, batchReviewSession, historyReviewJob]);
  useCheckImageSession(selectedStageJob);
  const siblingNavigation = useMemo(() => generationSiblingNavigation(visibleJobs, selectedStageJob), [visibleJobs, selectedStageJob]);
  const batchReviewSummary = useMemo(
    () => batchReviewSession ? generationReviewSummary(jobs, batchReviewSession, pendingRetryJobIds) : undefined,
    [batchReviewSession, jobs, pendingRetryJobIds],
  );
  const groupedBatchTarget = useMemo(() => {
    if (!batchReviewSession || selectedStageJob?.generation_group_id !== batchReviewSession.generationGroupId) return undefined;
    const targetSlot = batchReviewSession?.slots.find(slot => slot.resolution === 'saved' && slot.targetItemId);
    return targetSlot?.targetItemId ? { id: targetSlot.targetItemId, title: targetSlot.targetItemTitle } : undefined;
  }, [batchReviewSession, selectedStageJob?.generation_group_id]);
  const batchReviewActive = Boolean(batchReviewSession);
  const reviewingBatch = Boolean(batchReviewSession && selectedStageJob?.generation_group_id === batchReviewSession.generationGroupId);
  const reviewJobs = useMemo(() => batchReviewSession
    ? reviewSlots(batchReviewSession, jobs) : [], [batchReviewSession, jobs]);
  const slotNavigation = reviewingBatch && batchReviewSession
    ? generationReviewSlotNavigation(batchReviewSession, selectedStageJob?.id) : undefined;
  // Both keyboard and pointer navigation must resolve the same attempt.
  const navigation = slotNavigation && slotNavigation.index >= 0 ? {
    index: slotNavigation.index, total: slotNavigation.total,
    previous: reviewJobs[slotNavigation.index - 1], next: reviewJobs[slotNavigation.index + 1],
  } : siblingNavigation;
  const currentSet = activeGenerationSet && progressForReview(activeGenerationSet, batchReviewSession, jobs);
  const batchDraftId = batchReviewSession?.generationGroupId;
  const hasParkedDraft = parkedDraftDirty && !batchDraftId;
  const reviewTarget = (): ReviewTarget | undefined => {
    const job = reviewJobs.find(row => row && row.id === batchReviewCursorJobIdRef.current)
      || reviewJobs.find(Boolean);
    if (!job) return batchReviewSession ? undefined : returnTo;
    const { id, source_item_id, generation_group_id, generation_group_index } = job;
    return { id, source_item_id, generation_group_id, generation_group_index };
  };
  useEffect(() => {
    setMarked([]);
    setMarkHistory([]);
  }, [batchDraftId]);
  useEffect(() => {
    if (reviewingBatch && historyReviewJob) {
      batchReviewCursorJobIdRef.current = historyReviewJob.id;
      rememberReviewPosition(historyReviewJob);
    }
  }, [reviewingBatch, historyReviewJob]);
  const selectedProvider = useMemo(() => providers.find(candidate => candidate.provider === provider), [providers, provider]);
  const selectedProviderCanGenerate = !providersLoading && providerCanGenerate(selectedProvider);
  const selectedProviderMaxInputImages = selectedProvider?.max_input_images || MAX_EDIT_ATTACHMENTS;
  const selectedProviderSupportsEdit = editAttachments.length === 0
    ? selectedProvider?.features.text_to_image !== false
    : Boolean(selectedProvider?.features.image_edit);
  const selectedProviderWithinInputLimit = editAttachments.length <= selectedProviderMaxInputImages;
  const missingReference = editAttachments.some(attachment => attachment.id === missingInputId);
  const selectedProviderSupportsDraft = selectedProviderSupportsEdit && selectedProviderWithinInputLimit;
  const selectedProviderCanGenerateDraft = selectedProviderCanGenerate && selectedProviderSupportsDraft;
  const selectedProviderMessage = providerReadinessLabel(selectedProvider, t);
  const compactProviderMessage = !selectedProviderWithinInputLimit
    ? t('generationReferenceLimit').replace('${limit}', String(selectedProviderMaxInputImages))
    : selectedProviderSupportsDraft
    ? compactProviderReadinessLabel(selectedProvider, t)
    : !selectedProviderCanGenerate ? selectedProviderMessage : t('unsupportedReference').replace('${provider}', compactProviderLabel(selectedProvider));
  const providerBlocker = providersLoading || selectedProviderCanGenerateDraft ? undefined : compactProviderMessage;
  const blockerId = providerBlocker ? 'generation-provider-blocker' : undefined;
  const selectedProviderQueueState = providerQueueStates.find(state => state.provider === provider);
  const selectedProviderPauseSeconds = selectedProviderQueueState ? providerPauseSeconds(selectedProviderQueueState, queueClock) : 0;
  const selectedModelLabel = paid ? apiImageModel : selectedProvider?.default_image_model || 'grok-imagine-image-2.0';
  const selectedOutputLabel = provider === 'xai_grok_oauth'
    ? `${optionLabel(GROK_QUALITY_OPTIONS, grokQuality, t)} · ${optionLabel(GROK_RESOLUTION_OPTIONS, grokResolution, t)}`
    : paid ? optionLabel(QUALITY_OPTIONS, apiQuality, t) : optionLabel(QUALITY_OPTIONS, quality, t);
  const selectedOutputAriaLabel = provider === 'xai_grok_oauth'
    ? `${t('queueQuality')}: ${optionLabel(GROK_QUALITY_OPTIONS, grokQuality, t)}, ${t('generationResolution')}: ${optionLabel(GROK_RESOLUTION_OPTIONS, grokResolution, t)}`
    : `${t(paid ? 'queueQuality' : 'codexPreference')}: ${selectedOutputLabel}`;
  const templateVariables = useMemo(() => promptVariablesEnabled ? extractPromptTemplateVariableRecords(promptText) : [], [promptVariablesEnabled, promptText]);
  const [templateValues, setTemplateValues] = useState<Record<string, string>>(savedDraft?.templateValues ?? {});
  const hasTemplateVariables = templateVariables.length > 0;
  const hasMissingTemplateValues = hasTemplateVariables && templateVariables.some(variable => !templateValues[variable.key]?.trim());
  const resolvedPrompt = hasTemplateVariables ? resolvePromptTemplate(promptText, templateValues).trim() : promptText.trim();
  const promptTemplateValues = useMemo(() => Object.fromEntries(templateVariables.map(variable => [variable.key, templateValues[variable.key] || ''])), [templateVariables, templateValues]);
  const templateVariableKeySignature = useMemo(() => templateVariables.map(variable => variable.key).join('\u0000'), [templateVariables]);
  const canAttachToSourceItem = (job?: GenerationJobRecord) => {
    if (!item || !job || job.source_item_id !== item.id) return false;
    // Editor instructions describe a change, not the original prompt.
    if (job.mode === 'image_edit' && job.parameters?.image_edit) return true;
    const submittedPrompt = (job.edited_prompt_text || job.prompt_text).trim();
    return Boolean(submittedPrompt && item.prompts.some(prompt => (
      prompt.language === (job.prompt_language || 'en') && prompt.text.trim() === submittedPrompt
    )));
  };
  const awaitingHistory = Boolean(initialJobId && historyReviewJobId === initialJobId && !historyReviewJob);
  const isHistoryReview = Boolean(historyReviewJob) || awaitingHistory;
  const canUseResultActions = (job?: GenerationJobRecord) => Boolean(job && job.status === 'succeeded' && !job.accepted_image_id && job.result_path);
  const canDiscardTransientResult = (job?: GenerationJobRecord) => canUseResultActions(job) && Boolean(job?.result_path?.startsWith(`generation-results/${job.id}/`));
  const ensureBatchReviewSession = (job?: GenerationJobRecord) => {
    if (!job?.generation_group_id || (job.generation_group_size || 1) <= 1) return undefined;
    batchReviewCursorJobIdRef.current = job.id;
    const existing = batchReviewSession;
    if (existing?.generationGroupId === job.generation_group_id) return existing;
    const created = createGenerationReviewSession(jobsRef.current, job);
    if (created) {
      setBatchReviewSession(created);
      setBatchReviewPaused(false);
      setPendingRetryJobIds([]);
    }
    return created;
  };
  const advanceBatchReview = (job: GenerationJobRecord, nextSession?: GenerationReviewSession, sourceJobs?: GenerationJobRecord[]) => {
    const session = nextSession || batchReviewSession;
    if (!session) return false;
    batchReviewCursorJobIdRef.current = job.id;
    const nextJob = generationReviewNext(sourceJobs || jobsRef.current, session, job.id, marked);
    setBatchReviewPaused(false);
    if (nextJob) {
      batchReviewCursorJobIdRef.current = nextJob.id;
      setActiveJobId(nextJob.id);
      setHistoryReviewJobId(nextJob.id);
      setFocusedJobHighlightId(nextJob.id);
      return true;
    }
    // Keep the resolved result on stage after the final actionable slot. The
    // stable slot remains selectable for navigation and its outcome state is
    // rendered without clearing the image.
    setHistoryReviewJobId(job.id);
    setActiveJobId(job.id);
    setFocusedJobHighlightId(job.id);
    return false;
  };
  const isUsedAsGenerationReference = (job?: GenerationJobRecord) => {
    if (!job?.result_path) return false;
    return jobs.some(candidate => {
      if (candidate.id === job.id) return false;
      const inputs = candidate.parameters?.input_images;
      if (!Array.isArray(inputs)) return false;
      return inputs.some(input => {
        if (!input || typeof input !== 'object') return false;
        const reference = input as { result_path?: unknown; source_result_path?: unknown };
        return [reference.result_path, reference.source_result_path].some(resultPath => typeof resultPath === 'string' && resultPath === job.result_path);
      });
    });
  };
  const filteredMetadataTags = useMemo(() => {
    const selected = new Set(metadataTagsText.split(',').map(tag => tag.trim()).filter(Boolean));
    const query = metadataTagQuery.trim().toLowerCase();
    return tags
      .filter(tag => !selected.has(tag.name) && (!query || tag.name.toLowerCase().includes(query)))
      .slice(0, 10);
  }, [metadataTagsText, metadataTagQuery, tags]);
  const filteredMetadataClusters = useMemo(() => {
    const query = (metadataDraft?.cluster_name || '').trim().toLowerCase();
    if (!query) return clusters.slice(0, 8);
    return clusters.filter(cluster => cluster.name.toLowerCase().includes(query)).slice(0, 8);
  }, [metadataDraft?.cluster_name, clusters]);

  const refreshJobs = async (options: { preserveActive?: boolean } = {}) => {
    const requestId = jobsRequestRef.current + 1;
    jobsRequestRef.current = requestId;
    const generationSetRequestId = generationSetRequestRef.current + 1;
    generationSetRequestRef.current = generationSetRequestId;
    const openContext = generationReviewOpenContext(initialJobId);
    const contextHydrationFailedIds = new Set<string>();
    const result = await api.generationJobs({ limit: 100, source_item_id: item?.id });
    if (jobsRequestRef.current !== requestId) return undefined;
    let nextJobs = mapGenerationRetryJobs(item ? result.jobs : result.jobs.filter(job => !job.source_item_id));
    if (openContext?.jobs.length) {
      const scopedContextJobs = item ? openContext.jobs.filter(job => job.source_item_id === item.id) : openContext.jobs.filter(job => !job.source_item_id);
      const contextJobs = mapGenerationRetryJobs(scopedContextJobs);
      const freshJobsById = new Map(nextJobs.map(job => [job.id, job]));
      const activeContextJobsMissingFromPage = contextJobs
        .filter(contextJob => ['queued', 'running'].includes(contextJob.status) && !freshJobsById.has(contextJob.id))
        .slice(0, MAX_OPEN_CONTEXT_ACTIVE_FETCHES);
      const activeContextFetchIds = new Set(activeContextJobsMissingFromPage.map(contextJob => contextJob.id));
      const fetchedContextJobs = await Promise.all(activeContextJobsMissingFromPage.map(async contextJob => {
        try {
          const fetchedJob = mapGenerationRetryJobs([await api.generationJob(contextJob.id)])[0];
          return fetchedJob ? [fetchedJob] as const : [];
        } catch (error) {
          if (!(error instanceof Error) || !('status' in error) || error.status !== 404) throw error;
          contextHydrationFailedIds.add(contextJob.id);
          return [] as const;
        }
      }));
      if (jobsRequestRef.current !== requestId) return undefined;
      const fetchedJobsById = new Map(fetchedContextJobs.flat().map(job => [job.id, job]));
      const hydratedContextJobs = contextJobs.flatMap(contextJob => {
        const freshJob = freshJobsById.get(contextJob.id) || fetchedJobsById.get(contextJob.id);
        if (!freshJob && ['queued', 'running'].includes(contextJob.status) && activeContextFetchIds.has(contextJob.id)) return [];
        return freshJob ? {
          ...freshJob,
          generation_group_id: freshJob.generation_group_id || contextJob.generation_group_id,
          generation_group_index: freshJob.generation_group_index || contextJob.generation_group_index,
          generation_group_size: freshJob.generation_group_size || contextJob.generation_group_size,
        } : contextJob;
      });
      nextJobs = mergeGenerationJobs(nextJobs, hydratedContextJobs);
    }
    let focusedJob = initialJobId && !initialFocusAppliedRef.current ? nextJobs.find(job => job.id === initialJobId) : undefined;
    let focusedSet: GenerationJobSetRecord | undefined;
    if (initialJobId && !initialFocusAppliedRef.current && !focusedJob && !contextHydrationFailedIds.has(initialJobId)) {
      try {
        const fetchedJob = await api.generationJob(initialJobId);
        if (jobsRequestRef.current !== requestId) return undefined;
        // The image detail links to the job that produced this image. A
        // standalone generation or a variant may have a different source.
        const belongsToScope = item
          ? fetchedJob.source_item_id === item.id || fetchedJob.accepted_destination?.id === item.id
          : !fetchedJob.source_item_id;
        if (belongsToScope) {
          const mappedFetchedJob = mapGenerationRetryJobs([fetchedJob])[0];
          if (!mappedFetchedJob) return undefined;
          focusedJob = mappedFetchedJob;
          nextJobs = mergeGenerationJobs(nextJobs, [mappedFetchedJob]);
        }
      } catch (error) {
        if (!(error instanceof Error) || !('status' in error) || error.status !== 404) throw error;
        // The queue can contain a job that was removed after the drawer loaded.
        contextHydrationFailedIds.add(initialJobId);
      }
    }
    if (initialJobId && !initialFocusAppliedRef.current) setHistoryMissing(!focusedJob);
    if (focusedJob?.generation_group_id && (focusedJob.source_item_id || undefined) === item?.id) {
      try {
        focusedSet = await api.generationSet(focusedJob.generation_group_id);
        if (jobsRequestRef.current !== requestId || generationSetRequestRef.current !== generationSetRequestId) return undefined;
        const scopedSetJobs = focusedSet.jobs.filter(job => (job.source_item_id || undefined) === item?.id);
        nextJobs = mergeGenerationJobs(nextJobs, mapGenerationRetryJobs(scopedSetJobs));
      } catch (error) {
        if (!(error instanceof Error) || !('status' in error) || error.status !== 404) throw error;
      }
    }
    if (options.preserveActive) {
      const preservedIds = new Set([
        activeJobId,
        returnTo?.id,
        historyReviewJobId,
        reviewJob?.id,
        ...((batchReviewSession?.slots || []).map(slot => slot.currentJobId)),
      ].filter((id): id is string => Boolean(id)));
      const preservedJobs = jobsRef.current.filter(job => preservedIds.has(job.id) && !contextHydrationFailedIds.has(job.id));
      nextJobs = mergeGenerationJobs(preservedJobs, nextJobs);
    }
    const trackedSetId = activeGenerationSet?.generation_group_id
      || ((focusedJob?.source_item_id || undefined) === item?.id ? focusedJob?.generation_group_id : undefined)
      || nextJobs.find(job => job.generation_group_id && ['queued', 'running'].includes(job.status))?.generation_group_id;
    const refreshedSet = focusedSet || (trackedSetId
      ? (result.generation_sets || []).find(set => set.generation_group_id === trackedSetId)
      : undefined);
    replaceGenerationJobs(nextJobs);
    // A parked preview can fall off the first page. Keep it independent of
    // polling so a slow image lookup cannot delay new jobs or their status.
    if (!options.preserveActive) previewRequestRef.current?.abort();
    if (returnTo && !options.preserveActive && !nextJobs.some(job => job.id === returnTo.id)) {
      const preview = new AbortController();
      previewRequestRef.current = preview;
      void api.generationJob(returnTo.id, preview.signal).then(previous => {
        if (preview.signal.aborted || jobsRef.current.some(job => job.id === returnTo.id)
          || previous.id !== returnTo.id
          || previous.generation_group_id !== returnTo.generation_group_id
          || (previous.source_item_id || undefined) !== item?.id) return;
        updateGenerationJobs(current => mergeGenerationJobs(current, [previous]));
      }).catch(() => { /* The return link works independently of this optional preview. */ });
    }
    setProviderQueueStates(result.provider_queue_states || []);
    if (refreshedSet && generationSetRequestRef.current === generationSetRequestId) setActiveGenerationSet(refreshedSet);
    if (focusedJob) {
      initialFocusAppliedRef.current = true;
      setActiveJobId(focusedJob.id);
      setFocusedJobHighlightId(focusedJob.id);
      if (!historyReviewJobId) setHistoryReviewJobId(focusedJob.id);
    }
    return nextJobs;
  };

  const refreshGenerationSet = async (generationGroupId: string) => {
    const requestId = generationSetRequestRef.current + 1;
    generationSetRequestRef.current = requestId;
    const refreshed = await api.generationSet(generationGroupId);
    if (generationSetRequestRef.current !== requestId) return undefined;
    setActiveGenerationSet(refreshed);
    updateGenerationJobs(current => mergeGenerationJobs(current, mapGenerationRetryJobs(refreshed.jobs)));
    return refreshed;
  };

  const refreshStatus = async (preserveActive = true) => {
    if (statusRefreshBusyRef.current) return;
    statusRefreshBusyRef.current = true;
    const requestId = ++statusRefreshRequestRef.current;
    try {
      const refreshedJobs = await refreshJobs({ preserveActive });
      if (!refreshedJobs || requestId !== statusRefreshRequestRef.current) return;
      if (activeGenerationSet?.generation_group_id) {
        const refreshedSet = await refreshGenerationSet(activeGenerationSet.generation_group_id);
        if (!refreshedSet || requestId !== statusRefreshRequestRef.current) return;
      }
      setStatusRefreshFailed(false);
    } catch {
      if (requestId === statusRefreshRequestRef.current) setStatusRefreshFailed(true);
    } finally {
      if (requestId === statusRefreshRequestRef.current) statusRefreshBusyRef.current = false;
    }
  };

  useEffect(() => {
    let cancelled = false;
    setProvidersLoading(true);
    api.generationProviders()
      .then(nextProviders => {
        if (cancelled) return;
        const automatedProviders = nextProviders.filter(nextProvider => nextProvider.provider !== 'manual_upload' && nextProvider.provider !== IMAGE_API);
        setProviders(automatedProviders);
        const preferredProvider = automatedProviders.find(candidate => candidate.provider === defaultAiProvider);
        const initialProvider = preferredProvider || automatedProviders.find(providerCanGenerate) || automatedProviders[0];
        const currentProvider = providerRef.current;
        if (currentProvider !== IMAGE_API && initialProvider && !automatedProviders.some(candidate => candidate.provider === currentProvider)) {
          const baseline = openingDraftRef.current;
          if (currentProvider === baseline.settings.provider) {
            openingDraftRef.current = { ...baseline, settings: { ...baseline.settings, provider: initialProvider.provider } };
          }
          setProvider(initialProvider.provider);
        }
      })
      .catch(() => {
        if (cancelled) return;
        setProviders([{
          provider: 'openai_codex_oauth_native',
          display_name: 'ChatGPT / Codex OAuth',
          optional: true,
          configured: false,
          authenticated: false,
          available: false,
          state: 'not_configured',
          reason: 'provider_status_unavailable',
          features: { text_to_image: false, text_reference_to_image: false, image_edit: false, title_suggestion: false },
          max_input_images: 4,
        }]);
      })
      .finally(() => { if (!cancelled) setProvidersLoading(false); });
    return () => { cancelled = true; };
  }, [defaultAiProvider, providerRefreshKey]);

  useEffect(() => {
    void refreshStatus(false);
    return () => {
      previewRequestRef.current?.abort();
      jobsRequestRef.current += 1;
      statusRefreshRequestRef.current += 1;
      statusRefreshBusyRef.current = false;
    };
  }, [item?.id, initialJobId]);

  useEffect(() => {
    setTemplateValues(current => {
      const keys = templateVariables.map(variable => variable.key);
      const next = Object.fromEntries(keys.map(key => [key, current[key] || '']));
      if (Object.keys(current).length === keys.length && keys.every(key => current[key] === next[key])) return current;
      return next;
    });
  }, [templateVariableKeySignature]);

  useEffect(() => {
    if (!initialJobId) return;
    initialFocusAppliedRef.current = false;
    setHistoryMissing(false);
    setActiveJobId(initialJobId);
    setFocusedJobHighlightId(initialJobId);
    setHistoryReviewJobId(initialJobId);
  }, [initialJobId]);

  useEffect(() => {
    if (batchReviewSession || !initialJobId) return;
    const focused = jobs.find(job => job.id === initialJobId);
    if (focused && (focused.source_item_id || undefined) !== item?.id) return;
    const session = createGenerationReviewSession(jobs, focused);
    if (session) {
      batchReviewCursorJobIdRef.current = focused?.id;
      draftGroup.current ??= session.generationGroupId;
      setBatchReviewSession(session);
    }
  }, [batchReviewSession, initialJobId, jobs, item?.id]);

  useEffect(() => {
    const refreshWhenVisible = () => {
      if (!document.hidden && !busy && !discardSelection && !reviewJob && !readingAttachments && !closeStartedRef.current) {
        void refreshStatus();
      }
    };
    document.addEventListener('visibilitychange', refreshWhenVisible);
    return () => document.removeEventListener('visibilitychange', refreshWhenVisible);
  }, [activeGenerationSet, batchReviewSession, activeJobId, historyReviewJobId, busy, discardSelection, reviewJob, readingAttachments]);

  useEffect(() => {
    if (!activeGenerationSet?.remaining && !jobs.some(job => ['queued', 'running'].includes(job.status))) return undefined;
    const timer = window.setInterval(() => { if (!document.hidden) void refreshStatus(); }, 2500);
    return () => window.clearInterval(timer);
  }, [jobs, item?.id, initialJobId, activeGenerationSet?.generation_group_id, activeGenerationSet?.remaining]);

  useEffect(() => {
    if (!batchReviewSession) return;
    const reconciledSession = reconcileGenerationReviewSession(batchReviewSession, jobs);
    if (reconciledSession !== batchReviewSession) {
      // A retry can replace the selected attempt in another tab. Follow the
      // slot, without opening review if the composer is currently in use.
      reconciledSession.slots.forEach((slot, index) => {
        const before = batchReviewSession.slots[index].currentJobId;
        const after = slot.currentJobId;
        if (!before || !after || before === after) return;
        if (batchReviewCursorJobIdRef.current === before) batchReviewCursorJobIdRef.current = after;
        setActiveJobId(id => id === before ? after : id);
        setHistoryReviewJobId(id => id === before ? after : id);
      });
      setBatchReviewSession(reconciledSession);
      return;
    }
    updateGenerationJobs(current => {
      let changed = false;
      const next = current.map(job => {
        const slot = batchReviewSession.slots.find(candidate => candidate.currentJobId === job.id);
        if (!slot || job.generation_group_id === batchReviewSession.generationGroupId
          && job.generation_group_index === slot.index
          && job.generation_group_size === batchReviewSession.generationGroupSize) return job;
        changed = true;
        return {
          ...job,
          generation_group_id: batchReviewSession.generationGroupId,
          generation_group_index: slot.index,
          generation_group_size: batchReviewSession.generationGroupSize,
        };
      });
      return changed ? next : current;
    });
  }, [batchReviewSession, jobs]);

  useEffect(() => {
    if (!batchReviewSession || batchReviewPaused || historyReviewJobId || discardSelection || reviewJob ||
        editingResultId || showHistoryDrawer || inspection || referencePicker || readingAttachments ||
        openControl || generationCountMenuOpen || referenceMenuOpen ||
        generationDialogRef.current?.querySelector('.generation-composer-card :focus')) return;
    if (hasUnsubmittedDraft()) {
      setBatchReviewPaused(true);
      return;
    }
    const nextReady = generationReviewNext(jobs, batchReviewSession, batchReviewCursorJobIdRef.current, marked);
    if (!nextReady) return;
    const wasPendingRetry = pendingRetryJobIds.includes(nextReady.id);
    if (wasPendingRetry) setPendingRetryJobIds(current => current.filter(id => id !== nextReady.id));
    batchReviewCursorJobIdRef.current = nextReady.id;
    setActiveJobId(nextReady.id);
    setHistoryReviewJobId(nextReady.id);
    setFocusedJobHighlightId(nextReady.id);
    if (wasPendingRetry) inform(t('queueReady'));
  }, [batchReviewPaused, batchReviewSession, historyReviewJobId, jobs, pendingRetryJobIds, t,
    discardSelection, reviewJob, editingResultId, showHistoryDrawer, inspection, referencePicker,
    openControl, generationCountMenuOpen, referenceMenuOpen, readingAttachments, marked]);

  useEffect(() => {
    setPendingRetryJobIds(current => {
      const retained = retainPendingRetryJobIds(current, jobs);
      return retained.length === current.length && retained.every((jobId, index) => jobId === current[index]) ? current : retained;
    });
  }, [jobs]);

  useEffect(() => {
    if (!providerQueueStates.some(state => providerPauseSeconds(state) > 0)) return undefined;
    setQueueClock(Date.now());
    const timer = window.setInterval(() => setQueueClock(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [providerQueueStates]);

  useEffect(() => {
    return () => clearGenerationCountCloseTimer();
  }, []);

  useEffect(() => {
    return () => {
      generationSetRequestRef.current += 1;
    };
  }, []);

  useLayoutEffect(() => {
    if (!isClosing) return;
    const pending = pendingAcceptedRef.current;
    pendingAcceptedRef.current = undefined;
    onCloseRef.current();
    afterClose.current?.();
    if (pending) onAcceptedRef.current(pending.item, pending.message);
  }, [isClosing]);

  useEffect(() => {
    if (!isHistoryDrawerClosing) return undefined;
    return watchMotionEnd(historyDrawerRef.current, () => {
      historyFocusReturnPendingRef.current = true;
      setShowHistoryDrawer(false);
      setIsHistoryDrawerClosing(false);
    });
  }, [isHistoryDrawerClosing]);

  useLayoutEffect(() => {
    if (showHistoryDrawer || !historyFocusReturnPendingRef.current) return;
    historyFocusReturnPendingRef.current = false;
    (historyTriggerRef.current || generationDialogRef.current?.querySelector<HTMLElement>('.generation-history-back'))?.focus({ preventScroll: true });
  }, [showHistoryDrawer]);

  useLayoutEffect(() => {
    if (!showHistoryDrawer || isHistoryDrawerClosing) return;
    historyDrawerRef.current?.querySelector<HTMLElement>('button:not(:disabled), [tabindex]:not([tabindex="-1"])')?.focus({ preventScroll: true });
  }, [showHistoryDrawer, isHistoryDrawerClosing]);

  useEffect(() => {
    if (!isSavePanelClosing) return undefined;
    return watchMotionEnd(metadataPanelRef.current, () => {
      setReviewJob(undefined);
      setMetadataDraft(undefined);
      setMetadataTagsText('');
      setMetadataTagQuery('');
      setIsSavePanelClosing(false);
    });
  }, [isSavePanelClosing]);

  useLayoutEffect(() => {
    // The result actions remount only after the save review is gone.
    if (reviewJob || !savePanelClosingRef.current) return;
    savePanelClosingRef.current = false;
    if (shouldRestoreFocus()) saveAsNewTriggerRef.current?.focus({ preventScroll: true });
  }, [reviewJob]);

  useLayoutEffect(() => {
    if (!generationCountMenuOpen || !generationCountFocusOnOpenRef.current) return;
    generationCountFocusOnOpenRef.current = false;
    generationCountMenuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
  }, [generationCountMenuOpen]);

  useEffect(() => {
    if (!generationCountMenuOpen) return undefined;
    const closeOutside = (event: PointerEvent) => {
      if (!generationCountMenuRef.current?.contains(event.target as Node)) setGenerationCountMenuOpen(false);
    };
    document.addEventListener('pointerdown', closeOutside);
    return () => document.removeEventListener('pointerdown', closeOutside);
  }, [generationCountMenuOpen]);

  useLayoutEffect(() => {
    if (!referenceMenuOpen) return;
    referenceAddWrapRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')?.focus({ preventScroll: true });
    const closeOutside = (event: PointerEvent) => {
      if (!referenceAddWrapRef.current?.contains(event.target as Node)) setReferenceMenuOpen(false);
    };
    document.addEventListener('pointerdown', closeOutside);
    return () => document.removeEventListener('pointerdown', closeOutside);
  }, [referenceMenuOpen]);

  const handleGenerationCountMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(generationCountMenuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') || []);
    if (event.key === 'Escape') {
      if (!generationCountMenuOpen) return;
      event.preventDefault();
      event.stopPropagation();
      setGenerationCountMenuOpen(false);
      generationCountTriggerRef.current?.focus();
      return;
    }
    if (!items.length || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const currentIndex = items.findIndex(item => item === document.activeElement);
    if (event.key === 'Home') items[0].focus();
    else if (event.key === 'End') items[items.length - 1]?.focus();
    else if (event.key === 'ArrowDown') items[(currentIndex + 1 + items.length) % items.length].focus();
    else items[(currentIndex - 1 + items.length) % items.length].focus();
  };

  useEffect(() => {
    if (!focusedJobHighlightId) return undefined;
    window.requestAnimationFrame(() => scrollIntoViewRespectingMotion(focusedJobRef.current, 'center'));
    const timer = window.setTimeout(() => setFocusedJobHighlightId(undefined), 4200);
    return () => window.clearTimeout(timer);
  }, [focusedJobHighlightId]);

  useEffect(() => {
    if (!reviewJob || !metadataDraft) return;
    // useModalFocus has already focused the title. Moving focus again here
    // can interrupt the first keystroke or an in-progress composition.
    const panel = metadataPanelRef.current;
    const frame = window.requestAnimationFrame(() => {
      if (panel?.isConnected && !savePanelClosingRef.current) scrollIntoViewRespectingMotion(panel, 'start');
    });
    return () => window.cancelAnimationFrame(frame);
  }, [reviewJob?.id]);

  useEffect(() => {
    const syncFullscreenState = () => setIsStageFullscreen(document.fullscreenElement === fullscreenFrameRef.current);
    document.addEventListener('fullscreenchange', syncFullscreenState);
    return () => document.removeEventListener('fullscreenchange', syncFullscreenState);
  }, []);

  useLayoutEffect(() => {
    let focusTarget: HTMLElement | null = null;
    if (isStageFullscreen) {
      fullscreenWasOpenRef.current = true;
      focusTarget = fullscreenCloseRef.current;
    } else if (fullscreenWasOpenRef.current) {
      fullscreenWasOpenRef.current = false;
      focusTarget = fullscreenTriggerRef.current;
    }
    focusTarget?.focus({ preventScroll: true });
  }, [isStageFullscreen]);

  useEffect(() => {
    if (!selectedStageJob || !['succeeded', 'failed'].includes(selectedStageJob.status)) return;
    if (selectedStageJob.status === 'failed') setMessage('');
    const frame = window.requestAnimationFrame(() => {
      const composer = generationDialogRef.current?.querySelector('.generation-composer-card');
      if (composer?.contains(document.activeElement) || (!isHistoryReview && batchReviewPaused)) return;
      scrollIntoViewRespectingMotion(stageRef.current, 'start');
    });
    return () => window.cancelAnimationFrame(frame);
  }, [selectedStageJob?.id, selectedStageJob?.status, batchReviewPaused, isHistoryReview]);

  const closeStageFullscreen = async () => {
    if (document.fullscreenElement === fullscreenFrameRef.current) {
      await document.exitFullscreen?.();
    }
    setIsStageFullscreen(false);
  };

  const createJob = async (count: GenerationSetCount = 1) => {
    if (createJobInFlightRef.current || readingAttachmentsRef.current || readingAttachments) return;
    const prompt = promptText.trim();
    if (!prompt || hasMissingTemplateValues || !resolvedPrompt || !selectedProviderCanGenerateDraft || missingReference || (provider === 'manual_upload' && count !== 1)) return;
    if (paid && !fitsApiUploads(editAttachments)) {
      setMessage(t('imageApiUploadLimit'));
      return;
    }
    createJobInFlightRef.current = true;
    const submittedDraft = { prompt: promptText, attachmentIds: editAttachments.map(attachment => attachment.id).join('|'), templateValues: { ...templateValues }, settings: draftSettings };
    const preservePausedReview = Boolean(batchReviewSession && batchReviewPaused);
    let submittedBatch = false;
    setGenerationCountMenuOpen(false);
    try {
      const attachments = imageAttachmentPayload();
      const sourcePrompt = defaultPrompt || prompt;
      const jobEditedPromptText = resolvedPrompt === sourcePrompt.trim() ? null : resolvedPrompt;
      const templateParameters = hasTemplateVariables ? {
        prompt_template: prompt,
        prompt_template_values: promptTemplateValues,
        prompt_template_resolved_text: resolvedPrompt,
      } : {};
      const jobPayload: GenerationJobCreate = {
        source_item_id: item?.id,
        mode: attachments.length > 0 ? 'image_edit' : 'text_to_image',
        provider,
        model: paid ? apiImageModel : selectedProvider?.default_image_model || (provider === 'openai_codex_oauth_native' ? 'gpt-image-2' : null),
        prompt_language: promptLanguage,
        prompt_text: sourcePrompt,
        edited_prompt_text: jobEditedPromptText,
        reference_image_ids: [],
        parameters: {
          requested_aspect_ratio: aspectRatio,
          aspect_ratio_prompt_injection: provider === 'openai_codex_oauth_native' && aspectRatio !== 'auto',
          ...(provider === 'openai_codex_oauth_native'
            ? { quality }
            : provider === 'xai_grok_oauth'
              ? { quality: grokQuality, resolution: grokResolution }
              : paid ? { quality: apiQuality } : {}),
          input_images: attachments,
          ...templateParameters,
        },
      };
      let createdJobs: GenerationJobRecord[];
      const send = paid ? await imageApi.approve(jobPayload, count) : undefined;
      if (paid && !send) return;
      setBusy(true);
      setMessage('');
      setNotice('');
      setHistoryReviewJobId(undefined);
      jobsRequestRef.current += 1;
      invalidateGenerationSetRequest();
      window.requestAnimationFrame(() => scrollIntoViewRespectingMotion(stageRef.current, 'start'));
      if (send) {
        const confirmed = await send();
        if ('jobs' in confirmed) {
          createdJobs = confirmed.jobs;
          setActiveGenerationSetSafely(confirmed);
        } else {
          createdJobs = [confirmed];
          setActiveGenerationSetSafely(undefined);
        }
      } else if (count === 1) {
        const created = await api.createGenerationJob(jobPayload);
        createdJobs = [created];
        setActiveGenerationSetSafely(undefined);
      } else {
        const createdSet = await api.createGenerationSet({ job: jobPayload, count });
        createdJobs = createdSet.jobs;
        setActiveGenerationSetSafely(createdSet);
      }
      invalidateGenerationRefreshRequests();
      updateGenerationJobs(current => mergeGenerationJobs(current, createdJobs));
      submittedBatch = count > 1;
      if (!preservePausedReview || submittedBatch) {
        if (count > 1 && createdJobs[0]) {
          draftGroup.current = createdJobs[0].generation_group_id || undefined;
          batchReviewCursorJobIdRef.current = undefined;
          setBatchReviewSession(createGenerationReviewSession(createdJobs, createdJobs[0]));
          setBatchReviewPaused(false);
          setPendingRetryJobIds([]);
        } else {
          setBatchReviewSession(undefined);
          setBatchReviewPaused(false);
          setPendingRetryJobIds([]);
        }
      }
      setActiveJobId(createdJobs[0]?.id);
      // Use the submitted snapshot, so edits made while awaiting acknowledgement remain unsent.
      openingDraftRef.current = submittedDraft;
      onQueueChangedRef.current?.();
      window.requestAnimationFrame(() => scrollIntoViewRespectingMotion(stageRef.current, 'start'));
      setMessage('');
    } catch (error) {
      const failedIndex = referenceIndex(error);
      if (failedIndex !== undefined && editAttachments[failedIndex]) {
        setMissingInputId(editAttachments[failedIndex].id);
        setMessage('');
        return;
      }
      const rejected = (error as { status?: number })?.status === 409;
      setMessage(paid ? imageApiError(error, t) : rejected ? t('generationCreateFailed')
        : `${error instanceof Error ? error.message : t('generationCreateFailed')} ${t('generationCreateRetrySafe')}`);
    } finally {
      createJobInFlightRef.current = false;
      setBusy(false);
      window.requestAnimationFrame(() => {
        if (document.activeElement === document.body) {
          (submittedBatch ? generationDialogRef.current : promptInputRef.current)?.focus({ preventScroll: true });
        }
      });
    }
  };

  const cancelRemainingGenerationSet = async () => {
    if (!activeGenerationSet || !cancellableImages(activeGenerationSet) || cancelSetBusy) return;
    if (!window.confirm(t('reviewCancelQuestion'))) return;
    setCancelSetBusy(true);
    invalidateGenerationSetRequest();
    try {
      const cancelled = await api.cancelRemainingGenerationSet(activeGenerationSet.generation_group_id);
      invalidateGenerationRefreshRequests();
      setActiveGenerationSetSafely(cancelled);
      updateGenerationJobs(current => mergeGenerationJobs(current, cancelled.jobs));
      onQueueChangedRef.current?.();
      inform(cancellationMessage(activeGenerationSet, cancelled, t));
    } catch (error) {
      setMessage(error instanceof Error ? error.message : t('queueCancelSetFailed'));
    } finally {
      setCancelSetBusy(false);
    }
  };

  const runJob = async (job: GenerationJobRecord) => {
    setBusy(true);
    setActiveJobId(job.id);
    setHistoryReviewJobId(undefined);
    inform(t('generating'));
    invalidateGenerationRefreshRequests();
    updateGenerationJobs(current => current.map(candidate => candidate.id === job.id ? { ...candidate, status: 'running' } : candidate));
    try {
      const updated = await api.runGenerationJob(job.id);
      invalidateGenerationRefreshRequests();
      updateGenerationJobs(current => current.map(candidate => candidate.id === updated.id ? updated : candidate));
      onQueueChangedRef.current?.();
      if (updated.status === 'failed') setMessage(t('generationRunFailed'));
      else inform(updated.status === 'succeeded' ? t('queueReady') : `${t('queueStatus')} · ${statusLabel(updated.status, t)}`);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : t('generationRunFailed'));
      await refreshJobs().catch(() => undefined);
    } finally {
      setBusy(false);
    }
  };

  const queueAccepted = (acceptedItem?: ItemDetail, message?: string, jobId?: string) => {
    if (acceptedItem && jobId) setAcceptedTargets(current => ({ ...current, [jobId]: { id: acceptedItem.id, title: acceptedItem.title } }));
    // Acceptance must never consume a newer composer draft, including during an async save.
    onAcceptedRef.current(undefined, message);
  };

  const showSaveError = (job: GenerationJobRecord, error: unknown, fallback: string) => {
    setMessage(generationSaveError(error, t, fallback));
    if (!(error instanceof Error && 'conflict' in error && error.conflict === 'generation-save-changed')) return;
    // The other save has committed. Refresh the result behind the form without
    // replacing local metadata, advancing the selection or submitting it again.
    invalidateGenerationRefreshRequests();
    onQueueChangedRef.current?.();
    const requestId = jobsRequestRef.current;
    const refresh = job.generation_group_id
      ? refreshGenerationSet(job.generation_group_id)
      // A standalone result may be older than the first page of jobs.
      : api.generationJob(job.id).then(latest => {
        if (latest.id !== job.id || latest.status !== 'accepted') return;
        updateGenerationJobs(current => current.map(row =>
          row.id === job.id && row.status === 'succeeded' ? latest : row));
      });
    void refresh.catch(() => {
      if (jobsRequestRef.current === requestId) setStatusRefreshFailed(true);
    });
  };

  const acceptAttach = async (job: GenerationJobRecord) => {
    if (resumeOwnedEdit(job)) return;
    if (!canAttachToSourceItem(job)) return;
    const reviewSession = ensureBatchReviewSession(job);
    setBusy(true);
    setMessage('');
    try {
      const result = job.mode === 'image_edit' && job.parameters?.image_edit && item && job.source_item_id === item.id
        ? await api.acceptGenerationJobIntoItem(job.id, item.id)
        : await api.acceptGenerationJob(job.id);
      const acceptedJob = result.job.result_path ? result.job : { ...result.job, result_path: job.result_path };
      invalidateGenerationRefreshRequests();
      setActiveGenerationSet(current => acceptGenerationSetJob(current, acceptedJob));
      const nextJobs = updateGenerationJobs(current => current.map(candidate => candidate.id === acceptedJob.id ? acceptedJob : candidate));
      onQueueChangedRef.current?.();
      inform(t('imageAddedToItem'));
      if (reviewSession) {
        const resolvedSession = resolveGenerationReviewSlot(reviewSession, acceptedJob, 'attached', {
          targetItemId: result.item?.id,
          targetItemTitle: result.item?.title,
          resultPath: job.result_path || undefined,
        });
        setBatchReviewSession(resolvedSession);
        onAcceptedRef.current(undefined, t('imageAddedToItem'));
        advanceBatchReview(acceptedJob, resolvedSession, nextJobs);
      } else {
        queueAccepted(result.item, t('imageAddedToItem'), acceptedJob.id);
      }
    } catch (error) {
      showSaveError(job, error, t('generationAcceptFailed'));
    } finally {
      setBusy(false);
    }
  };

  const acceptIntoGroupedItem = async (job: GenerationJobRecord) => {
    if (resumeOwnedEdit(job)) return;
    if (!groupedBatchTarget) return;
    const reviewSession = ensureBatchReviewSession(job);
    setBusy(true);
    setMessage('');
    try {
      const result = await api.acceptGenerationJobIntoItem(job.id, groupedBatchTarget.id);
      const acceptedJob = result.job.result_path ? result.job : { ...result.job, result_path: job.result_path };
      invalidateGenerationRefreshRequests();
      setActiveGenerationSet(current => acceptGenerationSetJob(current, acceptedJob));
      const nextJobs = updateGenerationJobs(current => current.map(candidate => candidate.id === acceptedJob.id ? acceptedJob : candidate));
      onQueueChangedRef.current?.();
      inform(t('imageAddedToItem'));
      if (reviewSession) {
        const resolvedSession = resolveGenerationReviewSlot(reviewSession, acceptedJob, 'attached', {
          targetItemId: result.item.id,
          targetItemTitle: result.item.title,
          resultPath: job.result_path || undefined,
        });
        setBatchReviewSession(resolvedSession);
        onAcceptedRef.current(undefined, t('imageAddedToItem'));
        advanceBatchReview(acceptedJob, resolvedSession, nextJobs);
      } else {
        queueAccepted(result.item, t('imageAddedToItem'), acceptedJob.id);
      }
    } catch (error) {
      if (reviewSession && error instanceof Error && 'status' in error && error.status === 404) {
        void refreshGenerationSet(reviewSession.generationGroupId).catch(() => undefined);
      }
      showSaveError(job, error, t('generationAcceptFailed'));
    } finally {
      setBusy(false);
    }
  };

  const openSaveAsNewReview = (job: GenerationJobRecord) => {
    if (resumeOwnedEdit(job)) return;
    setMessage('');
    setSaveTargetLost(false);
    ensureBatchReviewSession(job);
    const initialMetadata = buildInitialMetadata(job, item);
    savePanelClosingRef.current = false;
    setIsSavePanelClosing(false);
    setReviewJob(job);
    metadataBaseline.current = initialMetadata;
    setMetadataDraft(initialMetadata);
    setMetadataTagsText((initialMetadata.tags || []).join(', '));
    setMetadataTagQuery('');
  };

  const metadataChanged = Boolean(metadataDraft && metadataBaseline.current && (
    metadataTagsText !== (metadataBaseline.current.tags || []).join(', ')
    || JSON.stringify(metadataDraft) !== JSON.stringify(metadataBaseline.current)
  ));
  const closeSaveAsNewReview = () => {
    if (busy || acceptAsNewInFlightRef.current || savePanelClosingRef.current) return;
    if (metadataChanged && !window.confirm(t('discardResultMetadata'))) return;
    savePanelClosingRef.current = true;
    setIsSavePanelClosing(true);
  };

  const hasUnsubmittedDraft = () => promptText !== openingDraftRef.current.prompt
    || editAttachments.map(attachment => attachment.id).join('|') !== openingDraftRef.current.attachmentIds
    || Object.entries(draftSettings).some(([key, value]) => openingDraftRef.current.settings[key as keyof GenerationDraftSettings] !== value)
    || [...new Set([...Object.keys(templateValues), ...Object.keys(openingDraftRef.current.templateValues)])]
      .some(key => (templateValues[key] || '') !== (openingDraftRef.current.templateValues[key] || ''));

  useUnsavedChanges(readingAttachments || hasUnsubmittedDraft() || (metadataChanged && !isSavePanelClosing));

  const handleClose = (force = false) => {
    if (readingResultRef.current) {
      readingResultRef.current.abort();
      return false;
    }
    if (busy && !force) return false;
    if (closeStartedRef.current || isClosing || readingAttachmentsRef.current || readingAttachments) return false;
    const sessions = Object.values(editSessionStatus.current);
    if (sessions.some(session => session.blocking)) return false;
    const unsavedVersions = sessions.reduce((count, session) => count + session.unsavedVersions, 0);
    const editorDraft = sessions.some(session => session.pendingDraft || session.running);
    const dirty = hasUnsubmittedDraft();
    const keepDraft = composerStartedRef.current || dirty;
    const closeWouldLoseDraft = !onSaveDraft && keepDraft && dirty;
    if (!force && (unsavedVersions > 0 || editorDraft || closeWouldLoseDraft) && !window.confirm(
      unsavedVersions > 0 ? editCopy.loss.replace('${count}', String(unsavedVersions)) : editorDraft ? sessions.some(session => session.pendingDraft) || closeWouldLoseDraft ? editCopy.draftLoss : editCopy.running : t('discardGenerationDraft'),
    )) return false;
    if (onSaveDraft && keepDraft && !composerStartedRef.current && hasParkedDraft && !window.confirm(t('replaceGenerationDraft'))) return false;
    closeStartedRef.current = true;
    const target = reviewTarget();
    if (target) onReviewExit?.(target);
    if (onSaveDraft && keepDraft) {
      const input = promptInputRef.current;
      const selection = input ? { start: input.selectionStart, end: input.selectionEnd, scroll: input.scrollTop } : caret.current;
      const groupId = draftGroup.current || batchDraftId;
      const previousTarget = savedDraft?.returnTo;
      onSaveDraft({ ...draftSettings, groupId, dirty, promptText, attachments: editAttachments, templateValues,
        returnTo: groupId && target?.generation_group_id === groupId ? target
          : groupId && previousTarget?.generation_group_id === groupId ? previousTarget : undefined,
        caret: selection, missingInputId, baseline: openingDraftRef.current });
    }
    setIsClosing(true);
    return true;
  };

  const closeGenerationControl = (control = openControl) => {
    setOpenControl(null);
    // Return focus before the menu unmounts. A second Escape can arrive before the next frame.
    if (control) controlTriggerRefs.current[control]?.focus({ preventScroll: true });
  };

  useLayoutEffect(() => {
    if (!openControl) return;
    const menu = controlTriggerRefs.current[openControl]?.parentElement?.querySelector<HTMLElement>('[role="menu"]');
    const selected = menu?.querySelector<HTMLElement>('[role="menuitemradio"][aria-checked="true"]:not(:disabled)');
    (selected || menu?.querySelector<HTMLElement>('[role="menuitemradio"]:not(:disabled)'))?.focus({ preventScroll: true });
  }, [openControl]);

  const handleControlMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const menu = (event.target as HTMLElement).closest('.generation-control-popover');
    if (!menu) return;
    if (event.key === 'Escape' || event.key === 'Tab') {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === 'Escape') closeGenerationControl();
      else {
        const trigger = openControl ? controlTriggerRefs.current[openControl] : null;
        const controls = Array.from(generationDialogRef.current?.querySelectorAll<HTMLElement>('button:not(:disabled),input:not(:disabled),textarea:not(:disabled),a[href]') || []).filter(element => !menu.contains(element) && element.getClientRects().length > 0);
        const index = controls.indexOf(trigger!);
        setOpenControl(null);
        controls[event.shiftKey ? Math.max(0,index) : index + 1]?.focus();
      }
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const options = Array.from(menu.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]:not(:disabled)'));
    const index = options.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length;
    options[next]?.focus();
  };

  const closeReferenceMenu = () => {
    setReferenceMenuOpen(false);
    referenceAddTriggerRef.current?.focus({ preventScroll: true });
  };

  const handleReferenceSourceMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(referenceAddWrapRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') || []);
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeReferenceMenu();
      return;
    }
    if (!items.length || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    const currentIndex = items.findIndex(item => item === document.activeElement);
    if (event.key === 'Home') items[0].focus();
    else if (event.key === 'End') items[items.length - 1]?.focus();
    else if (event.key === 'ArrowDown') items[(currentIndex + 1 + items.length) % items.length].focus();
    else items[(currentIndex - 1 + items.length) % items.length].focus();
  };

  const closeReferencePicker = () => {
    readingResultRef.current?.abort();
    setMessage('');
    libraryItemRequestRef.current += 1;
    setReferencePicker(null);
    referenceAddTriggerRef.current?.focus({ preventScroll: true });
  };

  useLayoutEffect(() => {
    if (referencePicker !== 'library') return;
    (libraryItem ? libraryItemBackRef.current : librarySearchRef.current)?.focus({ preventScroll: true });
  }, [libraryItem, referencePicker]);

  const openHistoryDrawer = () => {
    setIsHistoryDrawerClosing(false);
    setShowHistoryDrawer(true);
    // A parked editor can finish an edit while the generator is idle.
    void refreshStatus();
  };

  const closeHistoryDrawer = () => {
    if (!showHistoryDrawer || isHistoryDrawerClosing) return;
    setIsHistoryDrawerClosing(true);
  };

  const handleHistoryDrawerKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    event.stopPropagation();
    if (event.key === 'Escape') {
      event.preventDefault();
      closeHistoryDrawer();
      return;
    }
    if (event.key !== 'Tab' || !historyDrawerRef.current) return;
    const focusable = Array.from(historyDrawerRef.current.querySelectorAll<HTMLElement>(HISTORY_FOCUSABLE_SELECTOR))
      .filter(element => element.getClientRects().length > 0 || element === document.activeElement);
    if (!focusable.length) {
      event.preventDefault();
      historyDrawerRef.current.focus({ preventScroll: true });
      return;
    }
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus({ preventScroll: true });
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus({ preventScroll: true });
    }
  };

  const selectSibling = (job?: GenerationJobRecord) => {
    if (!job || busy || discardSelection || readingAttachments || reviewJob) return;
    generationDialogRef.current?.querySelector('details.generation-secondary-actions[open]')?.removeAttribute('open');
    setActiveJobId(job.id);
    setFocusedJobHighlightId(job.id);
    setBatchReviewPaused(false);
    if (job.generation_group_id) {
      ensureBatchReviewSession(job);
      rememberReviewPosition(job);
    }
    setHistoryReviewJobId(job.id);
    setMessage('');
    setNotice('');
  };

  // Resume, Undo and a completed discard can all remove the focused trigger.
  // Never take focus away from a live field, dialog or menu.
  useLayoutEffect(() => {
    if (!isHistoryReview || discardSelection || reviewJob || showHistoryDrawer || editingResultId ||
        inspection || referencePicker || document.activeElement !== document.body) return;
    const panel = generationDialogRef.current;
    const target = panel?.querySelector<HTMLElement>('.review-strip [aria-current="true"]')
      || panel?.querySelector<HTMLElement>('.generation-history-back');
    target?.focus({ preventScroll: true });
  }, [isHistoryReview, historyReviewJobId, discardSelection, reviewJob, showHistoryDrawer, editingResultId,
    inspection, referencePicker, markHistory.length]);

  const restoreDraftFocus = useRef(false);
  useLayoutEffect(() => {
    // A parked draft may be reopened from the launcher. Restore its selection
    // without focusing a text field and bringing up the phone keyboard.
    const input = promptInputRef.current;
    if (!input || !savedDraft?.caret) return;
    input.setSelectionRange(savedDraft.caret.start, savedDraft.caret.end);
    input.scrollTop = savedDraft.caret.scroll;
  }, [savedDraft]);
  useLayoutEffect(() => {
    if (!restoreDraftFocus.current || historyReviewJobId) return;
    restoreDraftFocus.current = false;
    const input = promptInputRef.current;
    if (!input) return;
    input.focus({ preventScroll: true });
    if (caret.current) {
      input.setSelectionRange(caret.current.start, caret.current.end);
      input.scrollTop = caret.current.scroll;
    }
    scrollIntoViewRespectingMotion(input, 'center');
  });

  const hasDraftToReturnTo = Boolean(onBackToDraft || composerStartedRef.current || hasUnsubmittedDraft());
  const editingBatch = !isHistoryReview && Boolean((batchReviewPaused && batchReviewSession) || returnTo);
  const editingBatchPrompt = editingBatch && Boolean(batchReviewSession || savedDraft?.groupId);

  const backToDraft = () => {
    if (busy || readingAttachments) return;
    if (!reviewingBatch && onBackToDraft && !composerStartedRef.current && !hasUnsubmittedDraft()) {
      if (handleClose()) afterClose.current = onBackToDraft;
      return;
    }
    if (historyReviewJob && reviewingBatch) {
      batchReviewCursorJobIdRef.current = historyReviewJob.id;
      rememberReviewPosition(historyReviewJob);
    }
    setBatchReviewPaused(true);
    setHistoryReviewJobId(undefined);
    setMessage('');
    setNotice('');
    restoreDraftFocus.current = true;
  };
  const backToQueue = () => {
    if (onBackToQueue && handleClose()) afterClose.current = onBackToQueue;
  };

  const openReviewTarget = (targetItemId?: string, targetItemTitle?: string) => {
    if (!targetItemId) return;
    if (!handleClose()) return;
    // App's existing onAccepted flow closes Generation first, then opens the
    // Item Detail modal by id (which fetches the full item when needed).
    pendingAcceptedRef.current = {
      item: { id: targetItemId } as ItemDetail,
      message: targetItemTitle ? `${t('viewItem')}: ${targetItemTitle}` : t('viewItem'),
    };
  };

  const handleGenerationDialogKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    const target = event.target as HTMLElement | null;
    const editingText = target instanceof HTMLInputElement
      || target instanceof HTMLTextAreaElement
      || target instanceof HTMLSelectElement
      || Boolean(target?.isContentEditable)
      || Boolean(target?.closest('[contenteditable="true"]'));
    if (isHistoryReview && !batchReviewPaused && !editingText && !showHistoryDrawer && !referencePicker && !inspection && !reviewJob && !discardSelection &&
        !target?.closest('details[open], [role="menu"]') && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && navigation.total > 1) {
      if (event.key === 'ArrowLeft' && navigation.previous) {
        event.preventDefault();
        selectSibling(navigation.previous);
        return;
      }
      if (event.key === 'ArrowRight' && navigation.next) {
        event.preventDefault();
        selectSibling(navigation.next);
        return;
      }
    }
    handleModalKeyDown(event);
  };

  const handleGenerationEscape = () => {
    if (readingResultRef.current) {
      readingResultRef.current.abort();
      return;
    }
    const actions = generationDialogRef.current?.querySelector<HTMLDetailsElement>('details.generation-secondary-actions[open]');
    if (actions) {
      actions.open = false;
      actions.querySelector('summary')?.focus();
      return;
    }
    if (referencePicker) {
      closeReferencePicker();
      return;
    }
    if (generationCountMenuOpen) {
      setGenerationCountMenuOpen(false);
      generationCountTriggerRef.current?.focus({ preventScroll: true });
      return;
    }
    if (openControl) {
      closeGenerationControl(openControl);
      return;
    }
    if (referenceMenuOpen) {
      closeReferenceMenu();
      return;
    }
    if (showHistoryDrawer) {
      closeHistoryDrawer();
      return;
    }
    if (reviewJob && metadataDraft) {
      closeSaveAsNewReview();
      return;
    }
    if (isStageFullscreen) {
      void closeStageFullscreen();
      return;
    }
    handleClose();
  };
  const generationFallbackSelector = item
    ? '.generate-variant-button, .mobile-generate-variant-button'
    : '.generate-fab';
  const { containerRef: generationDialogRef, handleModalKeyDown } = useModalFocus<HTMLElement>(handleGenerationEscape, {
    fallbackFocusSelector: generationFallbackSelector,
    secondaryFallbackFocusSelector: item ? '.detail.modal' : undefined,
  });
  const { containerRef: saveAsNewDialogRef, handleModalKeyDown: handleSaveAsNewDialogKeyDown } = useModalFocus<HTMLElement>(
    closeSaveAsNewReview,
    { active: Boolean(reviewJob && metadataDraft), fallbackFocusSelector: '.generation-workspace-close' },
  );
  useEffect(() => {
    if (!busy || !reviewJob || !metadataDraft) return;
    // Disabling the focused save button can send focus to the page body.
    // The disclosure stays available while the submitted fields are locked.
    saveAsNewDialogRef.current?.querySelector<HTMLElement>('summary')?.focus({ preventScroll: true });
  }, [busy, reviewJob, metadataDraft]);
  const { containerRef: referencePickerDialogRef, handleModalKeyDown: handleReferencePickerKeyDown } = useModalFocus<HTMLElement>(
    closeReferencePicker,
    { active: Boolean(referencePicker), fallbackFocusSelector: '.generation-reference-add' },
  );
  // Making the stage inert while fetching an original can move focus to body
  // in Firefox. Keep Esc and Tab working even on a very slow connection.
  const loadingReference = useRef(false);
  useLayoutEffect(() => {
    const panel = referencePicker ? referencePickerDialogRef.current : generationDialogRef.current;
    if (readingResult) {
      panel?.querySelector<HTMLButtonElement>('.review-cancel-read')?.focus();
    } else if (loadingReference.current && document.activeElement === document.body) {
      panel?.querySelector<HTMLElement>(referencePicker ? '.generation-reference-picker-footer button'
        : '.generation-secondary-actions[open] summary, .generation-history-back')?.focus({ preventScroll: true });
    }
    loadingReference.current = readingResult;
  }, [readingResult, referencePicker]);

  const toggleStageFullscreen = async () => {
    if (document.fullscreenElement === fullscreenFrameRef.current || isStageFullscreen) {
      await closeStageFullscreen();
      return;
    }
    if (!fullscreenFrameRef.current) return;
    try {
      if (fullscreenFrameRef.current.requestFullscreen) {
        await fullscreenFrameRef.current.requestFullscreen();
      } else {
        setIsStageFullscreen(true);
      }
    } catch {
      setIsStageFullscreen(true);
    }
  };

  const imageAttachmentPayload = () => editAttachments.map(attachment => ({
    // UI IDs for uploads change on re-selection; do not make them part of a submission.
    name: attachment.name,
    source: attachment.source,
    data_url: attachment.dataUrl,
    draft_result_path: attachment.dataUrl && attachment.source === 'generated_result' ? attachment.resultPath : undefined,
    result_path: attachment.dataUrl || (paid && attachment.imageId) ? undefined : attachment.resultPath,
    source_sha256: attachment.resultSha256,
    image_id: attachment.imageId,
    source_item_id: attachment.sourceItemId,
    role: attachment.role,
  }));

  const addUploadedAttachments = async (files: FileList | null) => {
    if (readingAttachmentsRef.current || readingAttachments || closeStartedRef.current || createJobInFlightRef.current) return;
    const nextFiles = Array.from(files || []).filter(file => file.type.startsWith('image/'));
    if (nextFiles.length === 0) return;
    const slots = selectedProviderMaxInputImages - editAttachments.length;
    const limitedFiles = nextFiles.slice(0, Math.max(0, slots));
    if (!limitedFiles.length) return;
    if (paid && !fitsApiUploads(editAttachments, limitedFiles)) {
      setMessage(t('imageApiUploadLimit'));
      return;
    }
    readingAttachmentsRef.current = true;
    setReadingAttachments(true);
    setGenerationCountMenuOpen(false);
    try {
      const loaded = await Promise.all(limitedFiles.map(file => new Promise<EditAttachment>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve({ id: `upload-${Date.now()}-${file.name}-${Math.random().toString(36).slice(2)}`, name: file.name, source: 'uploaded', previewUrl: String(reader.result), dataUrl: String(reader.result) });
        reader.onerror = reader.onabort = () => reject(reader.error || new Error(t('attachmentReadFailed')));
        reader.readAsDataURL(file);
      })));
      setEditAttachments(current => [...current, ...loaded].slice(0, selectedProviderMaxInputImages));
      inform(loaded.length < nextFiles.length
        ? t('attachmentsAdded').replace('${count}', String(loaded.length)).replace('${limit}', String(selectedProviderMaxInputImages))
        : t('attachmentAdded'));
    } catch {
      setMessage(t('attachmentReadFailed'));
    } finally {
      readingAttachmentsRef.current = false;
      setReadingAttachments(false);
      if (attachmentInputRef.current) attachmentInputRef.current.value = '';
    }
  };

  const removeAttachment = (id: string) => {
    setEditAttachments(current => current.filter(attachment => attachment.id !== id));
    if (id === missingInputId) setMissingInputId(undefined);
  };

  const replaceReference = (id: string) => {
    const picker = document.createElement('input');
    picker.type = 'file';
    picker.accept = 'image/png,image/jpeg,image/webp';
    picker.onchange = async () => {
      const file = picker.files?.[0];
      if (!file || readingAttachmentsRef.current || createJobInFlightRef.current || closeStartedRef.current) return;
      readingAttachmentsRef.current = true;
      setReadingAttachments(true);
      const url = URL.createObjectURL(file);
      try {
        const dataUrl = await captureDraftImage(url);
        if (!dataUrl) throw new Error('Invalid reference');
        if (paid && !fitsApiUploads(editAttachments.map(ref => ref.id === id ? { dataUrl } : ref))) {
          setMessage(t('imageApiUploadLimit'));
          return;
        }
        setEditAttachments(current => current.map(attachment => attachment.id !== id ? attachment : {
          id: `upload-${Date.now()}`, name: file.name, source: 'uploaded', previewUrl: dataUrl, dataUrl,
        }));
        setMissingInputId(undefined);
      } catch {
        setMessage(t('attachmentReadFailed'));
      } finally {
        URL.revokeObjectURL(url);
        readingAttachmentsRef.current = false;
        setReadingAttachments(false);
      }
    };
    picker.click();
  };

  const moveAttachment = (index: number, offset: -1 | 1) => {
    setEditAttachments(current => {
      const nextIndex = index + offset;
      if (nextIndex < 0 || nextIndex >= current.length) return current;
      const next = [...current];
      [next[index], next[nextIndex]] = [next[nextIndex], next[index]];
      return next;
    });
  };

  const addLibraryAttachment = (image: ImageRecord, title: string) => {
    if (readingAttachmentsRef.current || busy || closeStartedRef.current) return;
    setEditAttachments(current => {
      if (current.length >= selectedProviderMaxInputImages || current.some(attachment => attachment.imageId === image.id)) return current;
      return [...current, libraryAttachment(image, title)];
    });
  };

  const openLibraryPicker = async () => {
    setMessage('');
    setReferenceMenuOpen(false);
    setReferencePicker('library');
    setLibraryItem(undefined);
    const requestId = ++libraryItemRequestRef.current;
    if (libraryItems.length) {
      setPickerBusy(false);
      return;
    }
    setPickerBusy(true);
    try {
      const result = await api.items({ limit: 1000, sort: 'updated_desc' });
      if (requestId === libraryItemRequestRef.current) {
        setLibraryItems(result.items.filter(candidate => candidate.first_image));
      }
    } catch (error) {
      if (requestId === libraryItemRequestRef.current) {
        setMessage(error instanceof Error ? error.message : t('loadFailed'));
        setReferencePicker(null);
      }
    } finally {
      if (requestId === libraryItemRequestRef.current) setPickerBusy(false);
    }
  };

  const openLibraryItem = async (candidate: ItemSummary) => {
    setMessage('');
    const requestId = ++libraryItemRequestRef.current;
    setPickerBusy(true);
    try {
      const detail = await api.item(candidate.id);
      if (requestId === libraryItemRequestRef.current) setLibraryItem(detail);
    } catch (error) {
      if (requestId === libraryItemRequestRef.current) setMessage(error instanceof Error ? error.message : t('loadFailed'));
    } finally {
      if (requestId === libraryItemRequestRef.current) setPickerBusy(false);
    }
  };

  const openRecentPicker = async () => {
    setMessage('');
    setReferenceMenuOpen(false);
    setReferencePicker('recent');
    const requestId = ++libraryItemRequestRef.current;
    setPickerBusy(true);
    try {
      const result = await api.generationJobs({ limit: 100 });
      if (requestId === libraryItemRequestRef.current) {
        setRecentJobs(result.jobs.filter(candidate => Boolean(candidate.result_path) && ['succeeded', 'accepted'].includes(candidate.status)));
      }
    } catch (error) {
      if (requestId === libraryItemRequestRef.current) {
        setMessage(error instanceof Error ? error.message : t('loadFailed'));
        setReferencePicker(null);
      }
    } finally {
      if (requestId === libraryItemRequestRef.current) setPickerBusy(false);
    }
  };

  const addResultAsAttachment = async (job: GenerationJobRecord, pauseBatchReview = false) => {
    if (readingAttachmentsRef.current || busy || closeStartedRef.current || createJobInFlightRef.current) return;
    if (!job.result_path || editAttachments.length >= selectedProviderMaxInputImages ||
        editAttachments.some(attachment => attachment.resultPath === job.result_path)) return;
    if (!composerStartedRef.current && hasParkedDraft && !window.confirm(t('replaceGenerationDraft'))) return;
    setMessage('');
    const read = new AbortController();
    readingResultRef.current = read;
    const timer = window.setTimeout(() => read.abort('timeout'), 30_000);
    readingAttachmentsRef.current = true;
    setReadingAttachments(true);
    try {
      const dataUrl = await captureDraftImage(jobResultUrl(job), read.signal);
      read.signal.throwIfAborted();
      if (paid && (!dataUrl || !fitsApiUploads([...editAttachments, { dataUrl }]))) {
        setMessage(t('imageApiUploadLimit'));
        return;
      }
      if (!dataUrl && (!job.result_sha256 || !job.result_path.startsWith(`generation-results/${job.id}/`))) {
        setMessage(t('reviewInputChanged'));
        return;
      }
      const resultAttachment: EditAttachment = {
        id: `result-${job.id}`,
        name: job.result_path.split('/').pop() || `${job.id}.png`,
        source: 'generated_result',
        previewUrl: dataUrl ?? jobResultUrl(job),
        dataUrl,
        resultPath: job.result_path,
        resultSha256: dataUrl ? undefined : job.result_sha256 ?? undefined,
      };
      composerStartedRef.current = true;
      setEditAttachments(current => [...current, resultAttachment].slice(0, selectedProviderMaxInputImages));
      if (pauseBatchReview) ensureBatchReviewSession(job);
      setBatchReviewPaused(true);
      setHistoryReviewJobId(undefined);
      inform(t('useResultAsEditInput'));
      if (pauseBatchReview) restoreDraftFocus.current = true;
    } catch {
      if (!read.signal.aborted) setMessage(t('reviewInputChanged'));
      else if (read.signal.reason === 'timeout') setMessage(t('reviewReadTimeout'));
    } finally {
      window.clearTimeout(timer);
      readingResultRef.current = undefined;
      readingAttachmentsRef.current = false;
      setReadingAttachments(false);
    }
  };

  const updateMetadataDraft = (patch: Partial<GenerationJobAcceptAsNewItemPayload>) => {
    setMetadataDraft(current => ({ ...(current || {}), ...patch }));
  };

  const updatePromptDraft = (text: string) => {
    const currentPrompt = metadataDraft?.prompts?.[0] || { language: reviewJob?.prompt_language || 'en', text: '', is_primary: true, is_original: true };
    updateMetadataDraft({ prompts: [{ ...currentPrompt, text }] });
  };

  const updateMetadataPromptLanguage = (language: string) => {
    const currentPrompt = metadataDraft?.prompts?.[0] || { language, text: '', is_primary: true, is_original: true };
    updateMetadataDraft({ prompts: [{ ...currentPrompt, language, is_primary: true, is_original: true, provenance: { kind: 'manual', source_language: language, derived_from: null, method: null } }] });
  };

  const addSuggestedMetadataTag = (tagName: string) => {
    const currentTags = metadataTagsText.split(',').map(tag => tag.trim()).filter(Boolean);
    const selected = new Set(currentTags);
    selected.add(tagName);
    setMetadataTagsText(Array.from(selected).join(', '));
    setMetadataTagQuery('');
  };

  const acceptAsNew = async () => {
    if (reviewJob && resumeOwnedEdit(reviewJob)) return;
    if (!reviewJob || !metadataDraft || busy || savePanelClosingRef.current || acceptAsNewInFlightRef.current) return;
    acceptAsNewInFlightRef.current = true;
    const reviewSession = ensureBatchReviewSession(reviewJob);
    const metadataPayload = {
      ...metadataDraft,
      tags: metadataTagsText.split(',').map(tag => tag.trim()).filter(Boolean),
    } as GenerationJobAcceptAsNewItemPayload;
    setBusy(true);
    setMessage('');
    try {
      const result = await api.acceptGenerationJobAsNewItem(reviewJob.id, metadataPayload);
      const acceptedJob = result.job.result_path ? result.job : { ...result.job, result_path: reviewJob.result_path };
      invalidateGenerationRefreshRequests();
      setActiveGenerationSet(current => acceptGenerationSetJob(current, acceptedJob));
      const nextJobs = updateGenerationJobs(current => current.map(candidate => candidate.id === acceptedJob.id ? acceptedJob : candidate));
      onQueueChangedRef.current?.();
      setReviewJob(undefined);
      setMetadataDraft(undefined);
      setMetadataTagsText('');
      setMetadataTagQuery('');
      inform(t('newVariantCreated'));
      if (reviewSession) {
        const resolvedSession = resolveGenerationReviewSlot(reviewSession, acceptedJob, 'saved', {
          targetItemId: result.item?.id,
          targetItemTitle: result.item?.title,
          resultPath: reviewJob.result_path || undefined,
        });
        setBatchReviewSession(resolvedSession);
        onAcceptedRef.current(undefined, t('newVariantCreated'));
        advanceBatchReview(acceptedJob, resolvedSession, nextJobs);
      } else {
        queueAccepted(result.item, t('newVariantCreated'), acceptedJob.id);
      }
    } catch (error) {
      if (error instanceof Error && 'conflict' in error && error.conflict === 'generation-save-target-lost') {
        setSaveTargetLost(true);
      }
      showSaveError(reviewJob, error, t('saveFailed'));
    } finally {
      acceptAsNewInFlightRef.current = false;
      setBusy(false);
    }
  };

  const cancelJob = async (job: GenerationJobRecord) => {
    if (resumeOwnedEdit(job)) return;
    const reviewSession = ensureBatchReviewSession(job);
    setBusy(true);
    setActiveJobId(job.id);
    setMessage('');
    try {
      const updated = await api.cancelGenerationJob(job.id);
      invalidateGenerationRefreshRequests();
      const nextJobs = updateGenerationJobs(current => current.map(candidate => candidate.id === updated.id ? updated : candidate));
      onQueueChangedRef.current?.();
      inform(t('queueCancelled'));
      if (reviewSession) {
        const resolvedSession = resolveGenerationReviewSlot(reviewSession, updated, 'cancelled');
        setBatchReviewSession(resolvedSession);
        advanceBatchReview(updated, resolvedSession, nextJobs);
      } else {
        if (historyReviewJobId === updated.id) setHistoryReviewJobId(undefined);
      }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : t('queueCancelFailed'));
      await refreshJobs().catch(() => undefined);
    } finally {
      setBusy(false);
    }
  };

  const isDraftReference = (job: GenerationJobRecord) => Boolean(job.result_path && (
    parkedResultPaths.includes(job.result_path) || editAttachments.some(attachment => attachment.resultPath === job.result_path)
  ));

  const reviewLocked = (job: GenerationJobRecord) => isDraftReference(job) || hasProtectedEditSession(job) ||
    Object.values(editSessionStatus.current).some(session => session.childJobIds?.includes(job.id)) ||
    (Boolean(job.generation_group_id) && isUsedAsGenerationReference(job));
  const currentMarks = marked.filter(id => reviewJobs.some(job => job?.id === id && discardEligible(job) && !reviewLocked(job)));
  const markResult = (job: GenerationJobRecord) => {
    if (!batchReviewSession || !discardEligible(job) || reviewLocked(job) || busy || readingAttachments) return;
    // A double tap on a fixed control belongs to the same image.
    const now = performance.now();
    if (now - lastMarkTime.current < 360) return;
    lastMarkTime.current = now;
    const added = !currentMarks.includes(job.id);
    const nextMarks = added ? [...currentMarks, job.id] : currentMarks.filter(id => id !== job.id);
    setMarked(nextMarks);
    setMarkHistory(current => [...current.slice(-39), { id: job.id, added }]);
    if (!added) return;
    const next = generationReviewNext(jobsRef.current, batchReviewSession, job.id, nextMarks);
    if (next) selectSibling(next);
  };
  const undoMark = () => {
    const change = markHistory.at(-1);
    if (!change) return;
    setMarkHistory(history => history.slice(0, -1));
    const job = reviewJobs.find(candidate => candidate?.id === change.id);
    if (!job || !discardEligible(job) || reviewLocked(job)) return;
    setMarked(change.added ? currentMarks.filter(id => id !== change.id) : [...currentMarks, change.id]);
    selectSibling(job);
  };
  const openSelection = (confirm = false) => {
    const candidates = reviewJobs.filter((job): job is GenerationJobRecord => Boolean(job));
    setDiscardSelection({ jobs: candidates, selected: currentMarks, confirm });
  };
  const discardJob = (job: GenerationJobRecord) => {
    if (resumeOwnedEdit(job)) return;
    if (busy || readingAttachments || !discardEligible(job) || reviewLocked(job)) return;
    setDiscardSelection({ jobs: [job], selected: [job.id], confirm: true });
  };
  const updateDiscarded = ({ updated, remaining, repair, summary }: DiscardOutcome) => {
    invalidateGenerationRefreshRequests();
    const nextJobs = updateGenerationJobs(current => mergeGenerationJobs(current, updated));
    setMarked(remaining);
    setMarkHistory([]);
    const current = updated.find(job => job.id === selectedStageJob?.id);
    if (batchReviewSession && reviewingBatch) {
      const session = reconcileGenerationReviewSession(batchReviewSession, nextJobs);
      setBatchReviewSession(session);
      if (current?.status === 'discarded' && !batchReviewPaused && !remaining.length) {
        advanceBatchReview(current, session, nextJobs);
      }
    } else if (current?.status === 'discarded' && !cleanupPending(current)) {
      setActiveJobId(undefined);
      setHistoryReviewJobId(undefined);
    }
    if (repair || remaining.length) setMessage(summary);
    else inform(summary);
    onQueueChangedRef.current?.();
  };
  const retryRepair = async (job: GenerationJobRecord) => {
    if (!cleanupPending(job) || repairing) return;
    setRepairing(true);
    try {
      const updated = await retryFileCleanup(job.id);
      invalidateGenerationRefreshRequests();
      updateGenerationJobs(current => mergeGenerationJobs(current, [updated]));
      inform(t('reviewRepairDone'));
    } catch {
      setMessage(t('reviewRepairFailed'));
      await refreshStatus();
    } finally {
      setRepairing(false);
      onQueueChangedRef.current?.();
    }
  };

  const discardAndRetryJob = async (job: GenerationJobRecord) => {
    if (resumeOwnedEdit(job)) return;
    if (busy || readingAttachments || hasProtectedEditSession(job) || isDraftReference(job) || reviewLocked(job)) return;
    if (!window.confirm(t('reviewRegenerateConfirm'))) return;
    const reviewSession = ensureBatchReviewSession(job);
    setBusy(true);
    setActiveJobId(job.id);
    setMessage('');
    try {
      const result = await api.discardAndRetryGenerationJob(job.id, job);
      const slotIndex = reviewSession?.slots.find(slot => slot.currentJobId === job.id || slot.originalJobId === job.id)?.index;
      const retryJob = reviewSession && slotIndex ? {
        ...result.retry_job,
        generation_group_id: reviewSession.generationGroupId,
        generation_group_index: slotIndex,
        generation_group_size: reviewSession.generationGroupSize,
      } : result.retry_job;
      invalidateGenerationRefreshRequests();
      const nextJobs = updateGenerationJobs(current => [
        retryJob,
        ...current
          .map(candidate => candidate.id === result.discarded_job.id ? result.discarded_job : candidate)
          .filter(candidate => candidate.id !== retryJob.id),
      ]);
      setFocusedJobHighlightId(retryJob.id);
      onQueueChangedRef.current?.();
      if (reviewSession) {
        const mappedSession = mapGenerationRetryToReviewSlot(reviewSession, job, retryJob);
        setBatchReviewSession(mappedSession);
        setPendingRetryJobIds(current => [...new Set([...current, retryJob.id])]);
        advanceBatchReview(retryJob, mappedSession, nextJobs);
      } else {
        setActiveJobId(retryJob.id);
        setHistoryReviewJobId(undefined);
      }
      inform(t('queueRetry'));
    } catch (error) {
      setMessage((error as { conflict?: string })?.conflict === 'generation-selection-changed'
        ? t('reviewChangedResult') : generationSaveError(error, t, t('queueRetryFailedError')));
      await refreshStatus();
      onQueueChangedRef.current?.();
    } finally {
      setBusy(false);
    }
  };

  const retryFailedJob = async (job: GenerationJobRecord) => {
    if (resumeOwnedEdit(job)) return;
    const reviewSession = ensureBatchReviewSession(job);
    if (!canRetryFailedJob(job)) {
      const retryId = retriedByJobId(job);
      if (retryId) {
        let retryJob = jobsRef.current.find(candidate => candidate.id === retryId);
        if (!retryJob) {
          setBusy(true);
          setMessage('');
          try {
            const fetchedRetryJob = await api.generationJob(retryId);
            const slotIndex = reviewSession?.slots.find(slot => slot.currentJobId === job.id || slot.originalJobId === job.id)?.index;
            retryJob = reviewSession && slotIndex ? {
              ...fetchedRetryJob,
              generation_group_id: reviewSession.generationGroupId,
              generation_group_index: slotIndex,
              generation_group_size: reviewSession.generationGroupSize,
            } : fetchedRetryJob;
            invalidateGenerationRefreshRequests();
            updateGenerationJobs(current => mergeGenerationJobs(current, [retryJob as GenerationJobRecord]));
          } catch (error) {
            setMessage(error instanceof Error ? error.message : t('queueRetryFailedError'));
            return;
          } finally {
            setBusy(false);
          }
        }
        if (reviewSession && retryJob) {
          const mappedSession = mapGenerationRetryToReviewSlot(reviewSession, job, retryJob);
          setBatchReviewSession(mappedSession);
          setPendingRetryJobIds(current => [...new Set([...current, retryJob.id])]);
          advanceBatchReview(retryJob, mappedSession, jobsRef.current);
        } else {
          setActiveJobId(retryId);
          setHistoryReviewJobId(undefined);
          setFocusedJobHighlightId(retryId);
        }
      }
      return;
    }
    setBusy(true);
    setActiveJobId(job.id);
    setMessage('');
    try {
      const retry = await api.retryGenerationJob(job.id);
      const slotIndex = reviewSession?.slots.find(slot => slot.currentJobId === job.id || slot.originalJobId === job.id)?.index;
      const retryJob = reviewSession && slotIndex ? {
        ...retry,
        generation_group_id: reviewSession.generationGroupId,
        generation_group_index: slotIndex,
        generation_group_size: reviewSession.generationGroupSize,
      } : retry;
      invalidateGenerationRefreshRequests();
      const nextJobs = updateGenerationJobs(current => [retryJob, ...current.filter(candidate => candidate.id !== retryJob.id)]);
      setFocusedJobHighlightId(retryJob.id);
      onQueueChangedRef.current?.();
      if (reviewSession) {
        const mappedSession = mapGenerationRetryToReviewSlot(reviewSession, job, retryJob);
        setBatchReviewSession(mappedSession);
        setPendingRetryJobIds(current => [...new Set([...current, retryJob.id])]);
        advanceBatchReview(retryJob, mappedSession, nextJobs);
      } else {
        setActiveJobId(retryJob.id);
        setHistoryReviewJobId(undefined);
      }
      inform(t('queueRetried'));
    } catch (error) {
      setMessage(error instanceof Error ? error.message : t('queueRetryFailedError'));
      await refreshJobs().catch(() => undefined);
    } finally {
      setBusy(false);
    }
  };

  const markStaleRunningJobFailed = async (job: GenerationJobRecord) => {
    if (resumeOwnedEdit(job)) return;
    if (!isStaleRunningJob(job)) return;
    const reviewSession = ensureBatchReviewSession(job);
    setBusy(true);
    setActiveJobId(job.id);
    setMessage('');
    try {
      const updated = await api.markGenerationJobFailed(job.id);
      invalidateGenerationRefreshRequests();
      updateGenerationJobs(current => current.map(candidate => candidate.id === updated.id ? updated : candidate));
      const nextSession = reviewSession ? resolveGenerationReviewSlot(reviewSession, updated, 'failed') : undefined;
      if (nextSession) setBatchReviewSession(nextSession);
      if (reviewSession) advanceBatchReview(updated, nextSession, jobsRef.current);
      else setHistoryReviewJobId(undefined);
      onQueueChangedRef.current?.();
       inform(t('markFailed'));
    } catch (error) {
      setMessage(error instanceof Error ? error.message : t('queueMarkFailedError'));
      await refreshJobs().catch(() => undefined);
    } finally {
      setBusy(false);
    }
  };

  const previewHistoryJob = (job: GenerationJobRecord) => {
    if (resumeOwnedEdit(job)) return;
    // History must switch owners exactly like the queue. Otherwise the next
    // close can silently save the current draft over an unrelated batch.
    const owner = draftGroup.current || batchDraftId;
    if (onReopen && (job.generation_group_id || undefined) !== owner) {
      if (handleClose()) afterClose.current = () => onReopen(job);
      return;
    }
    ensureBatchReviewSession(job);
    setHistoryReviewJobId(job.id);
    setActiveJobId(job.id);
    setBatchReviewPaused(false);
    closeHistoryDrawer();
  };

  const useJobAsDraft = (job: GenerationJobRecord) => {
    // A refinement contains the pre-cutout original. It must never become
    // an ordinary cloud generation draft through the history shortcuts.
    if (isRefinement(job)) return;
    if (readingAttachmentsRef.current || readingAttachments || closeStartedRef.current) return;
    if ((isApiJob(job) || isDirectCutout(job) || isCanvasJob(job)) && job.parameters?.image_edit) {
      if (resumeOwnedEdit(job)) return;
      if (!recoverApiEdit(job)) { setMessage(t('draftReferencesMissing')); return; }
      const id = 'reopen-' + job.id;
      setEditResults(current => current.some(result => result.id === id) ? current : [...current, { id, job, reopen: true }]);
      setEditingResult({ sourceId: id });
      setShowHistoryDrawer(false);
      return;
    }
    const wouldReplaceDraft = hasUnsubmittedDraft() || (!composerStartedRef.current && hasParkedDraft);
    if (wouldReplaceDraft && !window.confirm(t('replaceGenerationDraft'))) return;
    ensureBatchReviewSession(job);
    const attachments = jobAttachments(job);
    const restorableAttachments = restorableJobAttachments(job);
    if (isApiJob(job) && attachments.length !== restorableAttachments.length) {
      setMessage(t('draftReferencesMissing'));
      return;
    }
    composerStartedRef.current = true;
    caret.current = undefined;
    setMissingInputId(undefined);
    setPromptText(jobPrompt(job));
    setPromptLanguage(job.prompt_language || 'en');
    setTemplateValues({});
    setAspectRatio(jobAspectRatio(job));
    if (job.provider === 'xai_grok_oauth') {
      setGrokQuality(jobQuality(job) === 'low' ? 'low' : 'medium');
      setGrokResolution(jobResolution(job));
    } else if (isApiJob(job)) {
      setApiQuality(apiLevel(job.parameters?.quality));
      setApiImageModel(apiModel(job.model));
    } else {
      setQuality(jobQuality(job));
    }
    setProvider(job.provider || provider);
    setEditAttachments(restorableAttachments);
    setHistoryReviewJobId(undefined);
    setBatchReviewPaused(true);
    if (attachments.length > restorableAttachments.length) setMessage(t('draftReferencesMissing'));
    else inform(t('draftLoaded'));
    restoreDraftFocus.current = true;
  };

  const copyJobPrompt = async (job: GenerationJobRecord) => {
    const text = jobPrompt(job);
    const copied = await copyTextToClipboard(text);
    if (copied) inform(t('copySuccess'));
    else setMessage(t('copyFailed'));
  };

  const comparisonImage = initialDraft?.previewImage;
  const [failedPreview, setFailedPreview] = useState<string>();
  const renderReferenceTray = (attachments: EditAttachment[], readOnly = false, limit = selectedProviderMaxInputImages) => {
    if (readOnly && attachments.length === 0) return null;
    return (
    <div className={`generation-reference-tray${readOnly ? ' is-readonly' : ''}${attachments.length ? '' : ' is-empty'}`} aria-label={readOnly ? t('generationReferencesUsed') : t('generationReferences')}>
      <div className="generation-reference-tray-head">
        <strong>{readOnly ? t('generationReferencesUsed') : t('generationReferences')}</strong>
        <span>{attachments.length} / {limit}</span>
      </div>
      <div className="generation-reference-row">
        <div className="generation-reference-items">
          {!readOnly && !attachments.length && comparisonImage && (
            <button type="button" className="attach-source" disabled={busy || readingAttachments}
              onClick={() => addLibraryAttachment(comparisonImage, item?.title || '')}>
              <Plus size={15} />{t('addSourceImage')}
            </button>
          )}
          {attachments.map((attachment, index) => (
          <div className={`generation-reference-card${!readOnly && attachment.id === missingInputId ? ' missing-reference' : ''}`} key={attachment.id} title={attachment.name}>
            <span className="generation-reference-number">{index + 1}</span>
            {attachment.previewUrl ? <img src={attachment.previewUrl} alt="" loading="lazy" /> : <span className="generation-reference-placeholder"><Images size={15} /></span>}
            {attachment.previewUrl && (
              <button type="button" className="generation-reference-preview" aria-label={t('showImage') + ' · ' + attachment.name}
                aria-haspopup="dialog" onClick={() => {
                  setInspection({ title: attachment.name, image: attachment.previewUrl });
                }} />
            )}
            <span className="generation-reference-copy">
              <b>{attachment.source === 'library' ? t('generationLibrary') : attachment.source === 'generated_result' ? t('generationGenerated') : t('generationUpload')}</b>
              <em>{attachment.name}</em>
            </span>
            {!readOnly && (
              <span className="generation-reference-actions">
                {attachments.length > 1 && <><button type="button" onClick={() => moveAttachment(index, -1)} disabled={index === 0} aria-label={`${t('moveReferenceLeft')}: ${attachment.name}`}><ChevronLeft size={13} /></button>
                <button type="button" onClick={() => moveAttachment(index, 1)} disabled={index === attachments.length - 1} aria-label={`${t('moveReferenceRight')}: ${attachment.name}`}><ChevronRight size={13} /></button></>}
                <button type="button" onClick={() => removeAttachment(attachment.id)} aria-label={`${t('removeReference')}: ${attachment.name}`}><X size={13} /></button>
              </span>
            )}
          </div>
          ))}
        </div>
        {!readOnly && attachments.length < limit && (
          <div ref={referenceAddWrapRef} className="generation-reference-add-wrap">
            <button ref={referenceAddTriggerRef} type="button" className="generation-reference-add" disabled={busy || readingAttachments} onClick={() => setReferenceMenuOpen(current => !current)} aria-label={t('addGenerationReference')} aria-haspopup="menu" aria-expanded={referenceMenuOpen}><Plus size={16} /> {t('add')}</button>
            {referenceMenuOpen && (
              <div className="generation-reference-source-menu" role="menu" onKeyDown={handleReferenceSourceMenuKeyDown}>
                <button type="button" role="menuitem" disabled={readingAttachments} onClick={() => { closeReferenceMenu(); attachmentInputRef.current?.click(); }}><Upload size={15} /> {t('uploadImage')}</button>
                <button type="button" role="menuitem" onClick={() => openLibraryPicker().catch(() => undefined)}><Images size={15} /> {t('chooseFromLibrary')}</button>
                <button type="button" role="menuitem" onClick={() => openRecentPicker().catch(() => undefined)}><Clock3 size={15} /> {t('chooseRecentResult')}</button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
    );
  };

  const renderEditAction = (job: GenerationJobRecord) => <button className="stage-action stage-action-label" onClick={event => {
    const menu = event.currentTarget.closest('details');
    if (menu) {
      menu.open = false;
      menu.querySelector('summary')?.focus({ preventScroll: true });
    }
    if (resumeOwnedEdit(job)) return;
    setEditResults(current => current.some(result => result.id === job.id) ? current : [...current, { id: job.id, job }]);
    setEditingResult({ sourceId: job.id });
  }} disabled={busy || !job.result_path}>
    <Pencil size={16} aria-hidden="true" /> {editSessionStatus.current[job.id]?.hasVersions || editSessionStatus.current[job.id]?.pendingDraft || editSessionStatus.current[job.id]?.running ? editCopy.continue : editCopy.edit}
  </button>;

  const renderStageActions = (job: GenerationJobRecord) => (
    <div className="generation-stage-actions" aria-label={t('resultActions')}>
      <button ref={saveAsNewTriggerRef} className="stage-action stage-action-label primary" onClick={() => openSaveAsNewReview(job)} disabled={busy}>
        <FilePlus2 size={16} aria-hidden="true" /> {t('saveAsNewItem')}
      </button>
      {reviewingBatch && isHistoryReview && <button type="button" className="stage-action stage-action-label review-mark"
        aria-pressed={currentMarks.includes(job.id)} onClick={() => markResult(job)}
        disabled={busy || readingAttachments || reviewLocked(job) || !discardEligible(job)}
        title={reviewLocked(job) ? t('reviewLocked') : undefined}>
        {currentMarks.includes(job.id) ? <RotateCcw size={16} /> : <Trash2 size={16} />}
        {t(currentMarks.includes(job.id) ? 'reviewUnmark' : isDraftReference(job) ? 'reviewInDraft' : reviewLocked(job) ? 'reviewLocked' : 'reviewMark')}
      </button>}
      {!(reviewingBatch && isHistoryReview) && renderEditAction(job)}
      <details key={job.id} className="generation-secondary-actions" onToggle={event => {
        // If a small viewport or enlarged text clips the menu, reveal the
        // actions inside their scroll container without stealing focus.
        if (event.currentTarget.open) {
          event.currentTarget.querySelector('.generation-secondary-action-list')?.scrollIntoView({ block: 'nearest' });
        }
      }}>
        <summary tabIndex={0} aria-label={t('moreActions')} title={t('moreActions')}>
          {reviewingBatch && isHistoryReview ? <MoreHorizontal size={20} /> : t('moreActions')}
        </summary>
        <div className="generation-secondary-action-list">
          <button className="stage-action stage-action-label" onClick={() => addResultAsAttachment(job, true)} disabled={busy || readingAttachments ||
            editAttachments.length >= selectedProviderMaxInputImages || !job.result_path ||
            editAttachments.some(attachment => attachment.resultPath === job.result_path)}>
            <Plus size={16} aria-hidden="true" /> {editCopy.reference}
          </button>
          {reviewingBatch && isHistoryReview && renderEditAction(job)}
          {groupedBatchTarget && (
            <button className="stage-action stage-action-label" onClick={() => acceptIntoGroupedItem(job)} disabled={busy}>
              <Images size={16} aria-hidden="true" /> {t('addToGroupedItem').replace('${item}', groupedBatchTarget.title || t('viewItem'))}
            </button>
          )}
          {canAttachToSourceItem(job) && (
            <button className="stage-action stage-action-label" onClick={() => acceptAttach(job)} disabled={busy}>
              <Paperclip size={16} aria-hidden="true" /> {t('attachToCurrentItem')}
            </button>
          )}
          {isDraftReference(job) && <span className="muted draft-reference-hint" role="status">{t('draftReferenceLocked')}</span>}
          {!isApiJob(job) && !isDirectCutout(job) && !isRefinement(job) && <button className="stage-action stage-action-label" onClick={() => discardAndRetryJob(job)} disabled={busy || readingAttachments || reviewLocked(job)}>
            <RotateCcw size={16} aria-hidden="true" /> {t('discardAndRegenerate')}
          </button>}
          {!reviewingBatch && canDiscardTransientResult(job) && (
            <button className="stage-action stage-action-label danger" onClick={() => discardJob(job)} disabled={busy || hasProtectedEditSession(job) || isDraftReference(job)}>
              <Trash2 size={16} aria-hidden="true" /> {t('discard')}
            </button>
          )}
        </div>
      </details>
    </div>
  );

  const renderSiblingNavigation = () => {
    if (navigation.total < 2) return null;
    const { previous: previousJob, next: nextJob } = navigation;
    const position = `${navigation.index + 1} / ${navigation.total}`;
    return (
      <div className="generation-sibling-navigation" role="group" aria-label={t('generationBatchNavigation')}>
        <button className="generation-sibling-previous" type="button" onClick={() => selectSibling(previousJob)} disabled={!previousJob} aria-label={t('generationPrevious')} title={t('generationPrevious')}>
          <ChevronLeft size={16} aria-hidden="true" />
        </button>
        <span className="generation-sibling-count" aria-live="polite">{position}</span>
        <button className="generation-sibling-next" type="button" onClick={() => selectSibling(nextJob)} disabled={!nextJob} aria-label={t('generationNext')} title={t('generationNext')}>
          <ChevronRight size={16} aria-hidden="true" />
        </button>
      </div>
    );
  };

  const resumeBatchReview = () => {
    if (!batchReviewSession) return;
    const remembered = reviewJobs.find(job => job && job.id === batchReviewCursorJobIdRef.current)
      || reviewJobs[(lastReviewPosition(batchReviewSession.generationGroupId) || 0) - 1];
    const nextJob = remembered || generationReviewNext(jobsRef.current, batchReviewSession, undefined, marked) || reviewJobs.find(Boolean);
    setBatchReviewPaused(false);
    if (nextJob) {
      batchReviewCursorJobIdRef.current = nextJob.id;
      setActiveJobId(nextJob.id);
      setHistoryReviewJobId(nextJob.id);
      setFocusedJobHighlightId(nextJob.id);
      return;
    }
    inform(t('generationReady'));
  };

  const renderNextReady = () => {
    const next = batchReviewSession && generationReviewNext(jobs, batchReviewSession, selectedStageJob?.id, currentMarks);
    return next && next.id !== selectedStageJob?.id ? <button type="button" className="secondary review-next-ready"
      onClick={() => selectSibling(next)}>{t('reviewNextReady').replace('${index}', String(next.generation_group_index))}<ChevronRight size={16} /></button> : null;
  };

  const renderBatchReviewSummary = () => {
    if (!batchReviewActive || !batchReviewSummary) return null;
    const failure = reviewJobs.find(job => job?.status === 'failed');
    const repairs = jobs.filter(job => cleanupPending(job) && job.generation_group_id === batchDraftId);
    const done = batchReviewSummary.complete;
    const targets = new Map(batchReviewSession?.slots.flatMap(slot => slot.targetItemId
      ? [[slot.targetItemId, slot.targetItemTitle] as const] : []));
    const items = [
      [t('reviewUnsaved'), batchReviewSummary.actionable],
      [t('reviewSaved'), batchReviewSummary.saved],
      [t('reviewAttached'), batchReviewSummary.attached],
      [t('reviewDiscarded'), batchReviewSummary.discarded],
      [t('reviewRetrying'), batchReviewSummary.pendingRetry],
      [t('reviewGenerating'), batchReviewSummary.pendingGeneration],
      [t('reviewFailedOrCancelled'), batchReviewSummary.failedOrCancelled],
    ].filter(([, count]) => Number(count) > 0) as [string, number][];
    return (
      <section className={`generation-batch-review-summary${done ? ' is-complete' : ' is-pending'}`} aria-live="polite">
        <strong>{t(done ? 'reviewComplete' : 'reviewProgress')}</strong>
        <span className="generation-batch-review-counts">
          {items.map(([label, count]) => <span key={label}><b>{count}</b> {label}</span>)}
        </span>
        {!batchReviewSummary.complete && selectedStageJob?.status !== 'discarded' && !isActionableGenerationResult(selectedStageJob) && renderNextReady()}
        {failure && failure.id !== selectedStageJob?.id && (
          <button className="review-link review-show-failure" type="button" onClick={() => selectSibling(failure)}>
            {t('queueFailed')} · {t('reviewImage')} {failure.generation_group_index}<ChevronRight size={15} />
          </button>
        )}
        {(done || (failure && targets.size > 0)) && (
          <div className="review-targets">
            {[...targets].map(([id, name]) => <button type="button" key={id} className="review-link"
              onClick={() => openReviewTarget(id, name)}><Images size={15} />{name || t('viewItem')}</button>)}
            {onBackToQueue && <button type="button" className="secondary" onClick={backToQueue}>{t('reviewQueueBack')}</button>}
          </div>
        )}
        {repairs.map(job => job.id !== selectedStageJob?.id && (
          <button type="button" className="review-link" key={job.id} disabled={repairing} onClick={() => retryRepair(job)}>
            {t('reviewRepair')} · {job.generation_group_index}
          </button>
        ))}
      </section>
    );
  };

  const renderBatchReviewResume = () => {
    if (!editingBatch || reviewJob) return null;
    const target = reviewTarget();
    const index = target?.generation_group_index;
    const resume = () => {
      if (batchReviewSession) resumeBatchReview();
      else if (onReopen && target && handleClose()) afterClose.current = () => onReopen(target);
    };
    return <div key="resume-batch" className="generation-review-resume"><button type="button" className="review-link"
      disabled={busy || readingAttachments} onClick={resume}>
      <ArrowLeft size={17} />{index ? t('reviewReturnImage').replace('{n}', String(index)) : t('reviewResume')}
    </button></div>;
  };

  const renderBatchTools = () => {
    if (!reviewingBatch || !batchReviewSummary?.actionable) return null;
    return <div className="review-tools">
      <button type="button" className="review-link review-select" disabled={busy || readingAttachments} onClick={() => openSelection()}>
        <Images size={16} />{t('reviewSelect')}
      </button>
    </div>;
  };

  const renderMarkedActions = () => {
    if (!reviewingBatch || (!markHistory.length && !currentMarks.length)) return null;
    return <div className="review-tools review-marked-actions">
      {markHistory.length > 0 && <button type="button" className="review-link review-undo" disabled={busy} onClick={undoMark}>
        <RotateCcw size={15} />{t('reviewUndo')}
      </button>}
      {currentMarks.length > 0 && <button type="button" className="secondary review-choices" disabled={busy || readingAttachments}
        onClick={() => openSelection(true)}>{t('reviewChoices')} ({currentMarks.length})</button>}
    </div>;
  };

  const renderStage = () => {
    if (!selectedStageJob) {
      // The launcher can offer a way back to a viewed batch without adopting
      // its prompt, reference images, settings or destructive result actions.
      const previous = !activeJobId && !historyReviewJobId && !editAttachments.length && returnTo
        ? jobs.find(job => job.id === returnTo.id && job.generation_group_id === returnTo.generation_group_id)
        : undefined;
      if (previous && jobResultUrl(previous)) {
        return <div className="generation-stage generation-stage-result">
          <div className="generation-fullscreen-frame">
            <img className="generation-result-image" src={jobResultUrl(previous)} alt={t('saveGeneratedResultPreview')} />
          </div>
        </div>;
      }
      const first = editAttachments[0];
      const preview = first || (comparisonImage && libraryAttachment(comparisonImage, item?.title || ''));
      if (preview?.previewUrl) {
        return (
          <div className="generation-stage reference-stage">
            <div className="reference-stage-image">
              {failedPreview === preview.previewUrl
                ? <p>{t('galleryPreviewUnavailable')}</p>
                : <img src={preview.previewUrl} alt={preview.name} onError={() => setFailedPreview(preview.previewUrl)} />}
            </div>
            <div className="reference-stage-caption">
              <span><strong>{preview.name}</strong>
                <small>{first ? t('generationAttached') : t('compareOnly')}</small></span>
              {first
                ? <button className="secondary" type="button" disabled={busy} onClick={() => removeAttachment(first.id)}>{t('removeReference')}</button>
                : comparisonImage && <button type="button" className="secondary" disabled={busy || readingAttachments}
                    onClick={() => addLibraryAttachment(comparisonImage, item?.title || '')}><Plus size={15} />{t('addSourceImage')}</button>}
            </div>
          </div>
        );
      }
      const blocked = !providersLoading && !selectedProviderCanGenerate;
      return (
        <div className="generation-stage generation-stage-ready">
          <div className="generation-empty-preview">
            <Images size={28} aria-hidden="true" />
            <strong>{t(blocked ? 'generationUnavailable' : 'generationPreviewTitle')}</strong>
            <p>{blocked ? selectedProviderMessage : promptText.trim() ? t('previewPending') : t('generationPreviewHelp')}</p>
            {!blocked && <small>{t('generationCanLeave')}</small>}
          </div>
        </div>
      );
    }
    const reviewSlot = batchReviewSession?.slots.find(slot => slot.currentJobId === selectedStageJob.id || slot.originalJobId === selectedStageJob.id);
    const reviewOutcome = reviewSlot?.resolution
      || (pendingRetryJobIds.includes(selectedStageJob.id) ? 'retrying' : undefined)
      || (selectedStageJob.status === 'accepted' ? 'saved' : selectedStageJob.status === 'cancelled' ? 'cancelled' : selectedStageJob.status === 'failed' ? 'failed' : undefined);
    const outcomeLabel = reviewOutcome === 'saved'
      ? t('reviewSaved')
      : reviewOutcome === 'attached'
        ? t('reviewAttached')
        : reviewOutcome === 'discarded'
          ? t('reviewDiscarded')
          : reviewOutcome === 'retrying'
            ? t('reviewRetrying')
            : reviewOutcome === 'failed' || reviewOutcome === 'cancelled'
              ? t('reviewFailedOrCancelled')
              : undefined;
    const reviewTarget = selectedStageJob.accepted_destination === undefined
      ? (reviewSlot?.targetItemId ? { id: reviewSlot.targetItemId, title: reviewSlot.targetItemTitle } : acceptedTargets[selectedStageJob.id])
      : selectedStageJob.accepted_destination;
    const reviewTargetId = reviewTarget?.id;
    const reviewTargetTitle = reviewTarget?.title;
    if (selectedStageJob.status === 'queued' || selectedStageJob.status === 'running') {
      return (
        <div className="generation-stage generation-stage-generating">
          <div className="generation-generating-block generation-shimmer stage-shimmer" />
          <strong>{pendingRetryJobIds.includes(selectedStageJob.id) ? t('reviewRetrying') : t('generating')}</strong>
          <div className="generation-stage-actions generation-cancel-actions" aria-label={t('cancel')}>
            <p className="generation-cancel-note">
              {selectedStageJob.status === 'queued' ? t('queueQueuedCancelNote') : t(isApiJob(selectedStageJob) ? 'imageApiPending' : 'queueRunningCancelNote')}
            </p>
            {(!isApiJob(selectedStageJob) || selectedStageJob.status === 'queued') && <button className="stage-action danger" type="button" onClick={() => cancelJob(selectedStageJob)} disabled={busy} aria-label={t('cancel')}>
              {t('cancel')}
            </button>}
          </div>
          {isStaleRunningJob(selectedStageJob) && (
            <div className="generation-stage-actions" aria-label={t('failedGenerationActions')}>
              <p className="generation-stale-copy">{t('generationStalled')}</p>
              <button className="stage-action" onClick={() => markStaleRunningJobFailed(selectedStageJob)} disabled={busy} aria-label={t('markFailedToRetry')} title={t('markFailedToRetry')}>
                {t('markFailed')}
              </button>
            </div>
          )}
        </div>
      );
    }
    if (selectedStageJob.status === 'failed') {
      const retryId = retriedByJobId(selectedStageJob);
      const failure = generationFailure(selectedStageJob, t);
      const retryButton = canRetryFailedJob(selectedStageJob) ? (
        <button className={`stage-action${failure.kind === 'policy_violation' || failure.kind === 'auth_required' ? '' : ' primary'}`} onClick={() => retryFailedJob(selectedStageJob)} disabled={busy}>
          {t('retry')}
        </button>
      ) : null;
      const editPromptButton = !isRefinement(selectedStageJob) && (
        <button className={`stage-action${failure.kind === 'policy_violation' ? ' primary' : ''}`} onClick={() => useJobAsDraft(selectedStageJob)} disabled={busy}>
          {t('editPrompt')}
        </button>
      );
      return (
        <div className="generation-stage generation-stage-error">
          <div className="generation-failure-content">
            <div className="generation-failure-announcement" role="alert">
              <strong>{retryId ? t('retried') : failure.title}</strong>
              <p>{failure.guidance}</p>
              {message && <p className="provider-message generation-failure-message">{message}</p>}
            </div>
            {selectedStageJob.error && (
              <details className="generation-failure-details">
                <summary>{t('providerDetails')}</summary>
                <small>{selectedStageJob.error}</small>
              </details>
            )}
          </div>
          <div className="generation-stage-actions generation-failure-actions" aria-label={t('failedGenerationActions')}>
            {retryId ? (
              <button className="stage-action primary" onClick={() => retryFailedJob(selectedStageJob)} disabled={busy}>
                {t('openRetryJob')}
              </button>
            ) : (
              <>
                {(isApiJob(selectedStageJob) || isDirectCutout(selectedStageJob) || isCanvasJob(selectedStageJob)) && <>
                  {['api_auth', 'api_expired'].includes(failure.kind) &&
                    <button className="stage-action" onClick={imageApi.configure}>{t('imageApiSetup')}</button>}
                  <button className="stage-action primary" onClick={() => useJobAsDraft(selectedStageJob)} disabled={busy}>
                    {t(selectedStageJob.parameters?.image_edit ? 'imageApiReviewEdit' : 'apiReviewBeforeSend')}
                  </button>
                </>}
                {!isApiJob(selectedStageJob) && !isDirectCutout(selectedStageJob) && !isCanvasJob(selectedStageJob) && failure.kind === 'policy_violation' && editPromptButton}
                {failure.kind === 'auth_required' && (
                  <button className="stage-action primary" onClick={onOpenProviders} disabled={busy}>
                    {t('openProviders')}
                  </button>
                )}
                {retryButton}
                {!isApiJob(selectedStageJob) && !isDirectCutout(selectedStageJob) && !isCanvasJob(selectedStageJob) && failure.kind === 'unknown' && editPromptButton}
              </>
            )}
          </div>
        </div>
      );
    }
    if (reviewOutcome === 'discarded' || selectedStageJob.status === 'discarded') {
      return (
        <div className="generation-stage generation-stage-outcome status-discarded">
          <div className="generation-stage-deleted-placeholder" role="status">
            <strong>{t(batchReviewSummary?.complete && reviewingBatch ? 'reviewComplete' : 'reviewDiscarded')}</strong>
            {reviewingBatch && renderNextReady()}
            {cleanupPending(selectedStageJob) && <button type="button" className="secondary" disabled={repairing} onClick={() => retryRepair(selectedStageJob)}>{t('reviewRepair')}</button>}
          </div>
        </div>
      );
    }
    const resultUrl = jobResultUrl(selectedStageJob);
    if (resultUrl) {
      const draftPreview = editingBatch && selectedStageJob.generation_group_id
        && selectedStageJob.generation_group_id === (batchDraftId || returnTo?.generation_group_id);
      return (
        <div className={`generation-stage generation-stage-result${isStageFullscreen ? ' is-mobile-fullscreen' : ''}`}>
          <div ref={fullscreenFrameRef} className="generation-fullscreen-frame">
            <img ref={resultImageRef} className="generation-result-image generation-result-fade-in" src={resultUrl} alt={t('saveGeneratedResultPreview')} />
            {(!draftPreview || batchReviewSession) && renderSiblingNavigation()}
            {outcomeLabel && <span className="generation-stage-outcome-label" role="status">{outcomeLabel}</span>}
            {reviewTargetId && (reviewOutcome === 'saved' || reviewOutcome === 'attached') && (
              <button type="button" className="generation-stage-open-target" onClick={() => openReviewTarget(reviewTargetId, reviewTargetTitle)}>{t('viewItem')}</button>
            )}
            <button ref={fullscreenCloseRef} className="modal-icon-button generation-fullscreen-close" type="button" onClick={closeStageFullscreen} aria-label={t('closeFullscreen')}><X size={20} strokeWidth={2.25} /></button>
          </div>
          {!isHistoryReview && <ResultQuality job={selectedStageJob} t={t} />}
          {!isHistoryReview && !draftPreview && canUseResultActions(selectedStageJob) && renderStageActions(selectedStageJob)}
          {selectedStageJob.status === 'accepted' && editResults.some(result => result.id === selectedStageJob.id) && <div className="generation-stage-actions">{renderEditAction(selectedStageJob)}</div>}
        </div>
      );
    }
    if (selectedStageJob.status === 'accepted') {
      return <div className="generation-stage generation-stage-outcome status-accepted"><strong>{outcomeLabel || t('queueSaved')}</strong>{reviewTargetId && <button type="button" className="secondary" onClick={() => openReviewTarget(reviewTargetId, reviewTargetTitle)}>{t('viewItem')}</button>}</div>;
    }
    if (selectedStageJob.status === 'cancelled') {
      return <div className="generation-stage generation-stage-outcome status-cancelled"><strong>{t('reviewFailedOrCancelled')}</strong></div>;
    }
    return (
      <div className="generation-stage generation-stage-ready">
        <strong>{statusLabel(selectedStageJob.status, t, isUsedAsGenerationReference(selectedStageJob))}</strong>
        {renderStageActions(selectedStageJob)}
      </div>
    );
  };

  const stageCard = (
    <section ref={stageRef} className="generation-stage-card">
       {selectedStageJob?.result_path && !['discarded', 'cancelled', 'failed'].includes(selectedStageJob.status) && <a className="modal-icon-button generation-download-overlay" href={jobResultUrl(selectedStageJob)} download={downloadFileName('generation-result', selectedStageJob.result_path)} aria-label={t('download')} title={t('download')}><Download size={16} /></a>}
       {selectedStageJob && jobResultUrl(selectedStageJob) && <button ref={fullscreenTriggerRef} className="modal-icon-button generation-fullscreen-overlay" onClick={toggleStageFullscreen} aria-label={t('viewFullscreen')} title={t('viewFullscreen')}><Maximize2 size={16} /></button>}
       {(!selectedStageJob || !jobResultUrl(selectedStageJob)) && renderSiblingNavigation()}
      {renderStage()}
      {isHistoryReview && reviewingBatch && <ReviewStrip t={t} slots={reviewJobs}
        current={selectedStageJob?.id} marks={currentMarks} locked={reviewLocked} onVisit={selectSibling} />}
    </section>
  );

  return (
    <><div style={editingResultId ? { display: 'none' } : undefined} inert={Boolean(editingResultId)} aria-hidden={Boolean(editingResultId) || undefined} className={`modal-backdrop${isClosing ? ' is-closing' : ''}`} onClick={reviewJob ? closeSaveAsNewReview : () => handleClose()}>
      <section
        ref={generationDialogRef}
        className={`generation-panel modal polished-modal${isHistoryReview && !reviewJob ? ' reviewing-results' : ''}`}
        onClick={event => event.stopPropagation()}
        onKeyDown={handleGenerationDialogKeyDown}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="generation-workspace-title"
      >
        <header className="generation-workspace-head" inert={showHistoryDrawer} aria-hidden={showHistoryDrawer || undefined}>
          {renderBatchReviewResume()}
          {isHistoryReview && !reviewJob && onBackToQueue && <button type="button" className="review-link review-queue-back" disabled={busy || readingAttachments}
            aria-label={t('reviewQueueBack')} onClick={backToQueue}><ArrowLeft size={17} /><span>{t('reviewQueueShort')}</span></button>}
          <div className="review-title">
            <h2 id="generation-workspace-title">{reviewJob ? t('saveGeneratedImageAsNew') : isHistoryReview
              ? reviewingBatch ? batchName(historyReviewJob, t) : t('reviewGeneration') : editingBatchPrompt ? t('reviewEditPrompt') : t('createImage')}</h2>
            {statusRefreshFailed && (
              <div className="provider-message" role="alert">
                <p>{t('generationStatusStale')}</p>
                <button type="button" className="secondary" onClick={() => void refreshStatus()}>{t('generationRefreshStatus')}</button>
              </div>
            )}
          </div>
          {readingResult && !referencePicker ? <button type="button" className="review-link review-cancel-read"
            onClick={() => readingResultRef.current?.abort()}>{t('reviewCancelRead')}</button>
            : historyReviewJob && (!reviewingBatch || isRefinement(historyReviewJob) || Boolean(historyReviewJob.parameters?.image_edit)) && !reviewJob && <button type="button" className="review-link generation-history-back"
            onClick={backToDraft} disabled={busy || readingAttachments}>{hasDraftToReturnTo ? <RotateCcw size={15} /> : <Plus size={15} />}{t(hasDraftToReturnTo ? 'backToDraft' : 'reviewNewDraft')}</button>}
          <button data-modal-initial-focus className="modal-icon-button generation-workspace-close" onClick={reviewJob ? closeSaveAsNewReview : () => handleClose()} disabled={busy || isClosing || isSavePanelClosing || (readingAttachments && !readingResult)} aria-label={t(readingResult ? 'reviewCancelRead' : 'close')}>
            <X size={20} strokeWidth={2.25} />
          </button>
        </header>
        {awaitingHistory && !reviewJob ? (
          <section className={historyMissing || statusRefreshFailed ? 'generation-history-missing' : 'generation-history-loading'} role="status">
            <p>{t(historyMissing || statusRefreshFailed ? 'generationHistoryMissing' : 'loading')}</p>
            {historyMissing && !statusRefreshFailed && (
              <button type="button" className="secondary" onClick={() => {
                setHistoryMissing(false);
                void refreshStatus(false);
              }}>{t('generationRefreshStatus')}</button>
            )}
          </section>
        ) : !reviewJob || !metadataDraft ? <div className="generation-layout" inert={showHistoryDrawer || (readingResult && !referencePicker)} aria-hidden={showHistoryDrawer || undefined}>
          {isHistoryReview && stageCard}
          <section className="generation-compose-card generation-composer-card" onFocus={event => {
            if (batchReviewSession && !isHistoryReview && !createJobInFlightRef.current &&
                event.target.matches('textarea,input,select,button,summary,[contenteditable]')) setBatchReviewPaused(true);
          }}>
            {!isHistoryReview ? (
              <>
                <div className="generation-prompt-area">
                  <div className="generation-prompt-head">
                    <label className="generation-prompt-label" htmlFor="generation-prompt-input">{t('gallerySingle')}</label>
                    <button className="generation-expand-prompt" type="button" aria-haspopup="dialog"
                      onClick={() => setInspection({ title: t('generationPrompt'), editable: true })}>
                      <Maximize2 size={15} aria-hidden="true" /> {t('expandDraft')}
                    </button>
                  </div>
                  <textarea id="generation-prompt-input" ref={promptInputRef} value={promptText}
                    onBlur={event => { const input = event.currentTarget; caret.current = { start: input.selectionStart, end: input.selectionEnd, scroll: input.scrollTop }; }}
                    onChange={event => { setPromptText(event.currentTarget.value); if (batchReviewSession) setBatchReviewPaused(true); }} placeholder={t('promptPlaceholder')} aria-label={t('generationPrompt')} />
                  {renderReferenceTray(editAttachments)}
                  {editAttachments.map((attachment, i) => attachment.id === missingInputId && (
                    <div className="review-input-error" key={attachment.id} role="alert">
                      <span>{t('reviewInputLost').replace('{n}', String(i + 1))}</span>
                      <button className="secondary" type="button" onClick={() => removeAttachment(attachment.id)}>{t('removeReference')}</button>
                      <button className="secondary" type="button" onClick={() => replaceReference(attachment.id)}>{t('reviewReplace')}</button>
                    </div>
                  ))}
                </div>
                {(!editingBatch || batchReviewSummary?.complete || batchReviewSummary?.failedOrCancelled ||
                  jobs.some(job => job.generation_group_id === batchDraftId && cleanupPending(job))) ? renderBatchReviewSummary() : null}
                {hasTemplateVariables && (
                    <div className="generation-template-variable-fields" aria-label={t('promptVariables')}>
                    <div className="generation-template-head">
                      <span>{t('promptVariables')}</span>
                      <em>{t('fillBeforeGenerating')}</em>
                    </div>
                    <div className="generation-template-grid">
                      {templateVariables.map(variable => (
                        <label key={variable.key} className="generation-template-variable-field">
                          <span>{variable.key}</span>
                          <input
                            value={templateValues[variable.key] || ''}
                            onChange={event => {
                              const value = event.currentTarget.value;
                              setTemplateValues(current => ({ ...current, [variable.key]: value }));
                            }}
                            placeholder={`${t('title')}: ${variable.key}`}
                          />
                        </label>
                      ))}
                    </div>
                    <div className="generation-template-preview">
                       <span>{t('finalPrompt')}</span>
                       <p>{resolvedPrompt || t('completeVariables')}</p>
                    </div>
                  </div>
                )}
                <div className={`generation-compact-controls${providersLoading || selectedProviderCanGenerateDraft ? '' : ' has-provider-attention'}`} onKeyDown={handleControlMenuKeyDown}>
                  <span className="sr-only" id="generation-provider-blocker" role="status" aria-live="polite">{providerBlocker}</span>
                  {providerBlocker && <div className="generation-provider-status">
                    <span className="generation-provider-readiness needs-attention" aria-hidden="true">{providerBlocker}</span>
                    {!selectedProviderCanGenerate && (
                      <button type="button" className="generation-provider-connect" onClick={paid ? imageApi.configure : onOpenProviders}>
                        {t(paid ? 'imageApiSetup' : 'openProviders')}
                      </button>
                    )}
                  </div>}
                  <div className="generation-control-wrap generation-provider-control">
                    <button
                      ref={element => { controlTriggerRefs.current.provider = element; }}
                      className="generation-control-trigger generation-provider-trigger"
                      type="button"
                      disabled={providersLoading || readingAttachments}
                      onClick={() => setOpenControl(openControl === 'provider' ? null : 'provider')}
                      aria-label={`${t('providers')}: ${providersLoading ? t('loading') : selectedProvider?.display_name || compactProviderLabel(selectedProvider)}`}
                      aria-haspopup="menu"
                      aria-expanded={openControl === 'provider'}
                      aria-describedby={blockerId}
                      title={selectedProvider?.display_name}
                    >
                      <span className="generation-control-label">{paid ? apiModelLabel(apiImageModel) : t('providers')}</span>
                      <span className="generation-control-value">{providersLoading ? t('loading') : compactProviderLabel(selectedProvider)}</span>
                    </button>
                    {openControl === 'provider' && (
                      <div className="generation-control-popover generation-provider-popover" role="menu">
                        {providers.map(option => {
                          const selected = provider === option.provider;
                          return (
                            <button
                              key={option.provider}
                              type="button"
                              role="menuitemradio"
                              aria-checked={selected}
                              className={selected ? 'is-selected' : ''}
                              onClick={() => {
                                setProvider(option.provider);
                                closeGenerationControl('provider');
                                if (option.provider === IMAGE_API && !imageApi.ready) imageApi.configure();
                              }}
                            >
                              <span className="generation-model-option-copy">
                                <strong>{compactProviderLabel(option)}</strong>
                                <small title={providerReadinessLabel(option, t)}>{option.provider === IMAGE_API ? t('imageApiBills') : compactProviderStateLabel(option, t)}</small>
                              </span>
                              {selected && <Check className="generation-control-option-check" size={15} aria-hidden="true" />}
                            </button>
                          );
                        })}
                        {paid && <div className="generation-control-option-group" role="group" aria-label={t('queueModel')}>
                          <span className="generation-control-group-label">GPT Image 2.6</span>
                          {IMAGE_API_MODELS.map(model => <button key={model} type="button" role="menuitemradio"
                            aria-checked={apiImageModel === model} className={apiImageModel === model ? 'is-selected' : ''}
                            onClick={() => { setApiImageModel(model); closeGenerationControl('provider'); }}>
                            {apiModelLabel(model)}
                            {apiImageModel === model && <Check size={15} aria-hidden="true" />}
                          </button>)}
                          <p className="generation-provider-popover-help">{t('imageApiModelHelp')}</p>
                        </div>}
                        {provider === 'xai_grok_oauth' && (
                          <p className="generation-provider-popover-help">
                            <Info size={14} aria-hidden="true" />
                            <span>{t('grokCapabilityGap')}</span>
                          </p>
                        )}
                      </div>
                    )}
                  </div>
                  <div className="generation-control-wrap">
                     <button ref={element => { controlTriggerRefs.current.aspect = element; }} className="generation-control-trigger generation-aspect-trigger" type="button" onClick={() => setOpenControl(openControl === 'aspect' ? null : 'aspect')} aria-label={`${t('queueAspectRatio')}: ${optionLabel(ASPECT_RATIO_OPTIONS, aspectRatio, t)}`} title={`${t('queueAspectRatio')}: ${optionLabel(ASPECT_RATIO_OPTIONS, aspectRatio, t)}`}>
                      <span className="generation-control-label">{t('queueAspectRatio')}</span>
                      <span className="generation-control-value">{optionLabel(ASPECT_RATIO_OPTIONS, aspectRatio, t)}</span>
                    </button>
                    {openControl === 'aspect' && (
                      <div className="generation-control-popover" role="menu">
                        {ASPECT_RATIO_OPTIONS.map(option => {
                          const selected = aspectRatio === option.value;
                          return (
                            <button key={option.value} type="button" role="menuitemradio" aria-checked={selected} className={selected ? 'is-selected' : ''} onClick={() => { setAspectRatio(option.value); closeGenerationControl('aspect'); }}>
                              <span className="generation-control-option-label">{optionLabel(ASPECT_RATIO_OPTIONS, option.value, t)}</span>
                              {selected && <Check className="generation-control-option-check" size={15} aria-hidden="true" />}
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                  {provider !== 'manual_upload' && <div className="generation-control-wrap">
                    <button ref={element => { controlTriggerRefs.current.quality = element; }} className="generation-control-trigger generation-quality-trigger" type="button" onClick={() => setOpenControl(openControl === 'quality' ? null : 'quality')} aria-label={selectedOutputAriaLabel} aria-haspopup="menu" aria-expanded={openControl === 'quality'} title={t(paid ? 'imageApiQualityHelp' : provider === 'openai_codex_oauth_native' ? 'codexPreferenceHelp' : 'qualityExplanation')}>
                      <span className="generation-control-label">
                        {provider === 'openai_codex_oauth_native'
                          ? <><SlidersHorizontal size={12} aria-hidden="true" /> {t('codexAdvanced')}</> : t('queueQuality')}
                      </span>
                      <span className="generation-control-value">{selectedOutputLabel}</span>
                    </button>
                    {openControl === 'quality' && (
                      <div className={`generation-control-popover${provider === 'xai_grok_oauth' ? ' generation-output-popover' : ''}`} role="menu">
                        {provider === 'openai_codex_oauth_native' &&
                          <span className="generation-control-group-label">{t('codexPreference')}</span>}
                        {provider === 'xai_grok_oauth' ? (
                          <>
                            <div className="generation-control-option-group" role="group" aria-label={t('queueQuality')}>
                              <span className="generation-control-group-label">{t('queueQuality')}</span>
                              {GROK_QUALITY_OPTIONS.map(option => {
                                const selected = grokQuality === option.value;
                                return (
                                  <button key={option.value} type="button" role="menuitemradio" aria-checked={selected} className={selected ? 'is-selected' : ''} onClick={() => { setGrokQuality(option.value); closeGenerationControl('quality'); }}>
                                    <span className="generation-control-option-label">{optionLabel(GROK_QUALITY_OPTIONS, option.value, t)}</span>
                                    {selected && <Check className="generation-control-option-check" size={15} aria-hidden="true" />}
                                  </button>
                                );
                              })}
                            </div>
                            <div className="generation-control-option-group" role="group" aria-label={t('generationResolution')}>
                              <span className="generation-control-group-label">{t('generationResolution')}</span>
                              {GROK_RESOLUTION_OPTIONS.map(option => {
                                const selected = grokResolution === option.value;
                                return (
                                  <button key={option.value} type="button" role="menuitemradio" aria-checked={selected} className={selected ? 'is-selected' : ''} onClick={() => { setGrokResolution(option.value); closeGenerationControl('quality'); }}>
                                    <span className="generation-control-option-label">{optionLabel(GROK_RESOLUTION_OPTIONS, option.value, t)}</span>
                                    {selected && <Check className="generation-control-option-check" size={15} aria-hidden="true" />}
                                  </button>
                                );
                              })}
                            </div>
                          </>
                        ) : (paid ? API_LEVELS.map(value => ({ value })) : QUALITY_OPTIONS).map(option => {
                            const selected = (paid ? apiQuality : quality) === option.value;
                            return (
                              <button key={option.value} type="button" role="menuitemradio" aria-checked={selected} className={selected ? 'is-selected' : ''} onClick={() => {
                                if (paid) setApiQuality(option.value);
                                else { setQuality(option.value); saveGenerationQuality(option.value); }
                                closeGenerationControl('quality');
                              }}>
                                <span className="generation-control-option-label">{optionLabel(QUALITY_OPTIONS, option.value, t)}</span>
                                {selected && <Check className="generation-control-option-check" size={15} aria-hidden="true" />}
                              </button>
                            );
                          })}
                        {provider !== 'xai_grok_oauth' && <p className="generation-provider-popover-help">
                          {t(paid ? 'imageApiQualityHelp' : 'codexPreferenceHelp')}
                        </p>}
                      </div>
                    )}
                  </div>}
                  {provider === 'xai_grok_oauth' && (
                    <div className="generation-control-wrap generation-model-control">
                      <button className="generation-control-trigger generation-model-trigger generation-has-long-value" type="button" disabled aria-label={`${t('queueModel')}: ${selectedModelLabel}`} title={selectedModelLabel}>
                        <span className="generation-control-label">{t('queueModel')}</span>
                        <span className="generation-control-value">{selectedModelLabel}</span>
                      </button>
                    </div>
                  )}
                  <input ref={attachmentInputRef} className="generation-attachment-input" type="file" accept="image/*" multiple disabled={readingAttachments} onChange={event => addUploadedAttachments(event.currentTarget.files)} />
                  <div
                    ref={generationCountMenuRef}
                    className="generation-generate-split"
                    onKeyDown={handleGenerationCountMenuKeyDown}
                    onBlur={event => {
                       if (!event.currentTarget.contains(event.relatedTarget as Node | null)) scheduleGenerationCountClose();
                    }}
                  >
                    <button
                      className="primary generation-primary-action"
                      aria-describedby={blockerId}
                      type="button"
                      onClick={() => createJob(1)}
                      disabled={busy || readingAttachments || missingReference || !selectedProviderCanGenerateDraft || !promptText.trim() || hasMissingTemplateValues}
                       aria-label={`${t('generate')} 1`}
                     >{t(busy ? 'sendingJob' : readingAttachments ? 'readingReference' : providersLoading ? 'loading' : 'generate')}</button>
                    <button
                        ref={generationCountTriggerRef}
                        className="primary generation-count-trigger"
                        aria-describedby={blockerId}
                        type="button"
                         aria-label={t('chooseGenerationCount')}
                        aria-haspopup="menu"
                        aria-expanded={generationCountMenuOpen}
                        aria-controls="generation-count-menu"
                        onClick={() => {
                          clearGenerationCountCloseTimer();
                          if (generationCountMenuOpen) {
                            generationCountFocusOnOpenRef.current = false;
                            setGenerationCountMenuOpen(false);
                            return;
                          }
                          generationCountFocusOnOpenRef.current = true;
                          setGenerationCountMenuOpen(true);
                        }}
                        onKeyDown={event => {
                          if (!['ArrowDown', 'Enter', ' '].includes(event.key)) return;
                          event.preventDefault();
                          generationCountFocusOnOpenRef.current = true;
                          setGenerationCountMenuOpen(true);
                        }}
                        disabled={busy || readingAttachments || missingReference || !selectedProviderCanGenerateDraft || !promptText.trim() || hasMissingTemplateValues}
                      ><span>{t('multipleImages')}</span><ChevronDown size={17} aria-hidden="true" /></button>
                    {generationCountMenuOpen && (
                       <div id="generation-count-menu" className="generation-count-menu" role="menu" aria-label={t('generateVariations')}>
                        {GENERATION_SET_OPTIONS.map(count => (
                          <button key={count} type="button" role="menuitem" onClick={() => createJob(count)}>
                             <strong>{t('generate')} ×{count}</strong>
                             <small>{t('usesGenerations').replace('${count}', String(count))}</small>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                    <button ref={historyTriggerRef} className="generation-history-control" onClick={openHistoryDrawer} aria-label={t('history')} title={t('history')} type="button"><Clock3 size={17} /><span>{t('history')}</span></button>
                </div>
                {selectedProviderQueueState && selectedProviderPauseSeconds > 0 && (
                   <section className="generation-provider-pause" aria-label={`${t('generationQueuePaused')}: ${selectedProviderQueueState.paused_until || ''}`}>
                     <strong>{t('generationQueuePaused')}</strong>
                     <span aria-hidden="true">{t('rateLimitedResumes').replace('${seconds}', String(selectedProviderPauseSeconds))}</span>
                     {selectedProviderQueueState.paused_until && <time className="sr-only" dateTime={selectedProviderQueueState.paused_until}>{t('pausedUntil').replace('${time}', selectedProviderQueueState.paused_until)}</time>}
                  </section>
                )}
                {currentSet && (!batchReviewSummary || currentSet.generation_group_id !== batchDraftId || currentSet.remaining > 0) && (
                  <section className="generation-set-progress" aria-live="polite">
                    <div className="generation-set-progress-head">
                       <strong>{t('generationSet')}</strong>
                       <span>{t('finished').replace('${completed}', String(currentSet.completed)).replace('${total}', String(currentSet.total))}</span>
                    </div>
                     <progress max={currentSet.total} value={currentSet.completed} aria-label={t('finished').replace('${completed}', String(currentSet.completed)).replace('${total}', String(currentSet.total))} />
                     <p>{localizedGenerationSetProgressText(currentSet, t)}</p>
                    {cancellableImages(currentSet) > 0 && (
                      <button type="button" className="generation-cancel-remaining" onClick={cancelRemainingGenerationSet} disabled={cancelSetBusy}>
                        {currentSet.provider === IMAGE_API ? `${t('reviewQueuedOnly')} (${cancellableImages(currentSet)})` : t('cancelRemaining').replace('${remaining}', String(cancellableImages(currentSet)))}
                      </button>
                    )}
                  </section>
                )}
              </>
            ) : historyReviewJob && (
              <>
                {reviewingBatch && <div className="review-info">
                  <div className="review-position" aria-live="polite">
                  <span><b>{String(historyReviewJob.generation_group_index).padStart(2, '0')}</b> / {batchReviewSummary?.total}</span>
                  <span>{isDraftReference(historyReviewJob) ? t('reviewInDraft') : currentMarks.includes(historyReviewJob.id)
                    ? t('reviewMark') : historyReviewJob.status === 'succeeded' ? t('reviewUnsaved') : statusLabel(historyReviewJob.status, t)}</span>
                  </div>
                  {renderBatchTools()}
                </div>}
                {canUseResultActions(historyReviewJob) && renderStageActions(historyReviewJob)}
                {renderMarkedActions()}
                {reviewingBatch && !isRefinement(historyReviewJob) && !historyReviewJob.parameters?.image_edit ? (
                  <div className="review-prompt">
                    <button type="button" className="generation-history-back" aria-label={t('reviewEditPrompt')}
                      disabled={busy || readingAttachments} onClick={() => {
                        if (composerStartedRef.current || hasUnsubmittedDraft()) backToDraft();
                        else useJobAsDraft(historyReviewJob);
                      }}>
                      <span>{t('reviewEditPrompt')}<ChevronRight size={17} /></span>
                      <small>{composerStartedRef.current ? promptText : jobPrompt(historyReviewJob)}</small>
                    </button>
                    <details>
                      <summary tabIndex={0}>{t('selectedHistoryPrompt')}</summary>
                      <button type="button" className="review-link" onClick={() => setInspection({ title: t('selectedHistoryPrompt'), prompt: jobPrompt(historyReviewJob) })}>
                        <Maximize2 size={15} />{t('expandPrompt')}
                      </button>
                      <textarea id="generation-history-text" readOnly value={jobPrompt(historyReviewJob)} aria-label={t('selectedHistoryPrompt')} />
                      {renderReferenceTray(jobAttachments(historyReviewJob), true, jobInputLimit(historyReviewJob))}
                      <div className="generation-history-prompt-primary-actions">
                        <button type="button" className="review-link" onClick={() => void copyJobPrompt(historyReviewJob)}><Clipboard size={15} />{t('copyPrompt')}</button>
                        {hasUnsubmittedDraft() && <button type="button" className="review-link" onClick={() => useJobAsDraft(historyReviewJob)}>{t('useAsDraft')}</button>}
                      </div>
                    </details>
                  </div>
                ) : <div className={`generation-history-prompt-preview${jobAttachments(historyReviewJob).length ? ' has-references' : ''}${!reviewingBatch && jobPrompt(historyReviewJob).length > 240 ? ' long-prompt' : ''}`}>
                  <div className="generation-history-label">
                    <label htmlFor="generation-history-text">{t('selectedHistoryPrompt')}</label>
                    <button type="button" className="generation-expand-prompt" aria-haspopup="dialog" onClick={() => {
                      setInspection({ title: t('selectedHistoryPrompt'), prompt: jobPrompt(historyReviewJob) });
                    }}>
                      <Maximize2 size={15} /> {t('expandPrompt')}
                    </button>
                  </div>
                  <textarea id="generation-history-text" readOnly value={jobPrompt(historyReviewJob)} aria-label={t('selectedHistoryPrompt')} />
                  {renderReferenceTray(jobAttachments(historyReviewJob), true, jobInputLimit(historyReviewJob))}
                  <div className="generation-history-prompt-actions">
                    <span className="generation-history-prompt-primary-actions">
                      <button className="secondary" onClick={() => copyJobPrompt(historyReviewJob)}><Clipboard size={15} /> {t('copyPrompt')}</button>
                      {!isRefinement(historyReviewJob) && <button className="secondary" onClick={() => useJobAsDraft(historyReviewJob)}>{t((isApiJob(historyReviewJob) || isDirectCutout(historyReviewJob) || isCanvasJob(historyReviewJob)) && historyReviewJob.parameters?.image_edit ? 'imageApiReviewEdit' : 'useAsDraft')}</button>}
                    </span>
                  </div>
                </div>}
                <AttemptHistory key={historyReviewJob.id} jobs={[historyReviewJob]} t={t} />
                {reviewingBatch && renderBatchReviewSummary()}
                {reviewingBatch && currentSet && currentSet.generation_group_id === batchDraftId && cancellableImages(currentSet) > 0 &&
                  <button type="button" className="secondary generation-cancel-remaining" onClick={cancelRemainingGenerationSet} disabled={cancelSetBusy}>
                    {currentSet.provider === IMAGE_API ? `${t('reviewQueuedOnly')} (${cancellableImages(currentSet)})` : t('cancelRemaining').replace('${remaining}', String(cancellableImages(currentSet)))}
                  </button>}
                {jobResultUrl(historyReviewJob) && <ResultQuality job={historyReviewJob} t={t} />}
              </>
            )}
          </section>

          {!isHistoryReview && stageCard}
        </div> : null}

        {discardSelection && <DiscardDialog t={t} selection={discardSelection} isLocked={reviewLocked}
          onUpdate={updateDiscarded} onClose={() => setDiscardSelection(undefined)} />}
        {referencePicker && createPortal((
          <div className="generation-reference-picker-backdrop" onClick={closeReferencePicker} onKeyDown={event => {
            if (event.key !== 'Escape') return;
            event.preventDefault();
            event.stopPropagation();
            closeReferencePicker();
          }}>
            <section ref={referencePickerDialogRef} className="generation-reference-picker" role="dialog" aria-modal="true" aria-label={referencePicker === 'library' ? t('chooseImagesFromLibrary') : t('chooseRecentGenerationResult')} onClick={event => event.stopPropagation()} onKeyDown={handleReferencePickerKeyDown} tabIndex={-1}>
              <div className="drawer-head">
                <div>
                <p className="drawer-eyebrow">{t('generationReferences')} · {editAttachments.length} / {selectedProviderMaxInputImages}</p>
                <h3>{referencePicker === 'library' ? t('chooseFromLibrary') : t('chooseRecentResult')}</h3>
                </div>
                <button className="modal-icon-button" type="button" onClick={closeReferencePicker} aria-label={t('closeReferencePicker')}><X size={20} /></button>
              </div>
              {pickerBusy && <p className="muted" role="status">{t('loading')}</p>}
              {referencePicker === 'library' && !libraryItem && (
                <>
                   <input ref={librarySearchRef} data-modal-initial-focus className="generation-reference-search" value={libraryQuery} onChange={event => setLibraryQuery(event.currentTarget.value)} placeholder={t('searchLibraryReferences')} aria-label={t('searchLibraryReferences')} />
                  <div className="generation-reference-picker-grid">
                    {libraryItems.filter(candidate => candidate.title.toLowerCase().includes(libraryQuery.trim().toLowerCase())).map(candidate => (
                      <button type="button" className="generation-reference-picker-card" key={candidate.id} onClick={() => openLibraryItem(candidate).catch(() => undefined)} disabled={pickerBusy}>
                        {candidate.first_image && <img src={mediaUrl(candidate.first_image.preview_path || candidate.first_image.thumb_path || candidate.first_image.original_path)} alt="" loading="lazy" />}
                        <span><b>{candidate.title}</b><em>{t('chooseImage')}</em></span>
                      </button>
                    ))}
                  </div>
                </>
              )}
              {referencePicker === 'library' && libraryItem && (
                <>
                  <button ref={libraryItemBackRef} className="generation-reference-back" type="button" onClick={() => setLibraryItem(undefined)}><ArrowLeft size={15} /> {t('backToLibrary')}</button>
                  <h4>{libraryItem.title}</h4>
                  <div className="generation-reference-picker-grid images">
                    {libraryItem.images.map(image => {
                      const selected = editAttachments.some(attachment => attachment.imageId === image.id);
                      return (
                        <button type="button" className={`generation-reference-picker-card${selected ? ' is-selected' : ''}`} key={image.id} onClick={() => addLibraryAttachment(image, libraryItem.title)} disabled={busy || readingAttachments || selected || editAttachments.length >= selectedProviderMaxInputImages}>
                          <img src={mediaUrl(image.preview_path || image.thumb_path || image.original_path)} alt="" loading="lazy" />
                          <span><b>{image.role === 'reference_image' ? t('reference') : t('result')}</b><em>{selected ? t('selected') : t('addReference')}</em></span>
                        </button>
                      );
                    })}
                  </div>
                </>
              )}
              {referencePicker === 'recent' && (
                <div className="generation-reference-picker-grid">
                  {recentJobs.map(job => {
                    const selected = editAttachments.some(attachment => attachment.resultPath === job.result_path);
                    return (
                      <button type="button" className={`generation-reference-picker-card${selected ? ' is-selected' : ''}`} key={job.id} onClick={() => addResultAsAttachment(job)} disabled={busy || readingAttachments || selected || editAttachments.length >= selectedProviderMaxInputImages}>
                        {job.result_path && <img src={jobResultUrl(job)} alt="" loading="lazy" />}
                        <span><b>{jobPrompt(job) || t('generatedResult')}</b><em>{selected ? t('selected') : t('generatedResult')}</em></span>
                      </button>
                    );
                  })}
                  {!pickerBusy && recentJobs.length === 0 && <p className="muted">{t('noRecentResults')}</p>}
                </div>
              )}
              <div className="generation-reference-picker-footer">
                {message && <p className="review-input-error" role="alert">{message}</p>}
                {readingResult ? <button className="secondary review-cancel-read" type="button" onClick={() => readingResultRef.current?.abort()}>{t('reviewCancelRead')}</button>
                  : <button className="primary" type="button" onClick={closeReferencePicker}>{t('doneSelected').replace('${count}', String(editAttachments.length))}</button>}
              </div>
            </section>
          </div>
        ), document.body)}

        {showHistoryDrawer && (
          <>
          <div className={`generation-history-scrim${isHistoryDrawerClosing ? ' is-closing' : ''}`} aria-hidden="true" onClick={closeHistoryDrawer} />
          <aside ref={historyDrawerRef} className={`generation-history-drawer open${isHistoryDrawerClosing ? ' is-closing' : ''}`} role="dialog" aria-modal="true" aria-label={t('recentGenerations')} tabIndex={-1} onKeyDown={handleHistoryDrawerKeyDown}>
            <div className="drawer-head">
              <div>
                <p className="drawer-eyebrow">{t('history')}</p>
                <h3>{t('recentGenerations')}</h3>
              </div>
              <button className="modal-icon-button" onClick={closeHistoryDrawer} aria-label={t('close')}><X size={20} strokeWidth={2.25} /></button>
            </div>
            {visibleJobs.length === 0 && <p className="muted">{t('noGenerationJobs')}</p>}
            {visibleJobs.map((job, index) => (
              <button key={job.id} className={`generation-history-item status-${job.status}`} onClick={() => previewHistoryJob(job)} aria-label={`${t('result')} ${index + 1}: ${jobPrompt(job).slice(0, 100)}, ${statusLabel(job.status, t, isUsedAsGenerationReference(job))}, ${jobAspectRatio(job)}, ${generationQualityInfo(job, t).detail}${job.provider === 'xai_grok_oauth' ? `, ${jobResolution(job)}` : ''}, ${jobModel(job)}`}>
                <span className="generation-history-media">
                  {jobResultUrl(job) ? <img src={jobResultUrl(job)} alt="" /> : <span className="generation-history-placeholder">{statusLabel(job.status, t, isUsedAsGenerationReference(job))}</span>}
                </span>
                <span className="generation-history-status-grid" aria-hidden="true">
                  <span className="generation-history-cell"><b>{t('queueAspectRatio')}</b><em>{optionLabel(ASPECT_RATIO_OPTIONS, jobAspectRatio(job), t)}</em></span>
                  <HistoryQuality job={job} t={t} />
                  {job.provider === 'xai_grok_oauth' && <span className="generation-history-cell"><b>{t('generationResolution')}</b><em>{optionLabel(GROK_RESOLUTION_OPTIONS, jobResolution(job), t)}</em></span>}
                  <span className="generation-history-cell"><b>{t('queueModel')}</b><em>{jobModel(job)}</em></span>
                  <span className="generation-history-cell"><b>{t('queueStatus')}</b><em>{statusLabel(job.status, t, isUsedAsGenerationReference(job))}</em></span>
                </span>
              </button>
            ))}
          </aside>
          </>
        )}

         {reviewJob && metadataDraft && (
           <section
             ref={element => { metadataPanelRef.current = element; saveAsNewDialogRef.current = element; }}
             tabIndex={-1}
             className={`generation-save-view${isSavePanelClosing ? ' is-closing' : ''}`}
             role="dialog"
             inert={isSavePanelClosing}
             aria-modal="true"
             aria-label={t('saveGeneratedImageAsNew')}
             aria-busy={busy}
             onKeyDown={handleSaveAsNewDialogKeyDown}
           >
            <div className="drawer-head generation-save-head">
              <div>
                <h3>{generationResultPosition(reviewJob) ? `${t('result')} ${generationResultPosition(reviewJob)?.index} / ${generationResultPosition(reviewJob)?.total}` : t('result')}</h3>
              </div>
            </div>
            <div className="save-new-metadata-grid">
              {jobResultUrl(reviewJob) && <img src={jobResultUrl(reviewJob)} alt={t('saveGeneratedResultPreview')} />}
              <fieldset className="save-new-fields" disabled={busy}>
                <SuggestedTitleField showProvider={isApiJob(reviewJob)} value={metadataDraft.title || ''} promptText={metadataDraft.prompts?.[0]?.text || ''} provider={isTitleSuggestionProvider(reviewJob.provider) ? reviewJob.provider : defaultAiProvider} t={t} onChange={title => updateMetadataDraft({ title })} autoFocus />
                <details className="save-new-more-details">
                  <summary tabIndex={0}>{t('moreDetails')}</summary>
                {renderReferenceTray(jobAttachments(reviewJob), true, jobInputLimit(reviewJob))}
                <label><span>{t('collection')}</span><input list="save-new-collection-suggestions" value={metadataDraft.cluster_name || ''} onChange={event => updateMetadataDraft({ cluster_name: event.currentTarget.value })} /></label>
                <datalist id="save-new-collection-suggestions">
                  {filteredMetadataClusters.map(collection => <option key={collection.id} value={collection.name} />)}
                </datalist>
                <label><span>{t('libraryModelLabel')}</span><input value={metadataDraft.model || ''} onChange={event => updateMetadataDraft({ model: event.currentTarget.value })} /></label>
                 <label><span>{t('tags')}</span><input list="save-new-tag-suggestions" placeholder={t('tagsPlaceholder')} value={metadataTagsText} onChange={event => { setMetadataTagsText(event.currentTarget.value); setMetadataTagQuery(event.currentTarget.value.split(',').pop()?.trim() || ''); }} /></label>
                <datalist id="save-new-tag-suggestions">
                  {filteredMetadataTags.map(tag => <option key={tag.id} value={tag.name} />)}
                </datalist>
                {filteredMetadataTags.length > 0 && <div className="tag-suggestions" aria-label={t('existingTagSuggestions')}>
                  {filteredMetadataTags.map(tag => <button type="button" key={tag.id} onClick={() => addSuggestedMetadataTag(tag.name)}>#{tag.name}</button>)}
                </div>}
                <label className="save-new-prompt-field"><span className="prompt-field-title">{t('promptText')} <span className="save-new-language-pills" aria-label={t('originalPromptLanguage')}><span>{t('origin')}</span>{SAVE_NEW_LANGUAGE_OPTIONS.map(language => <button type="button" key={language.value} className={`origin-marker ${metadataDraft.prompts?.[0]?.language === language.value ? 'active' : ''}`} onClick={() => updateMetadataPromptLanguage(language.value)}>{t(language.labelKey).replace(/ prompt$/i, '')}</button>)}</span></span><textarea value={metadataDraft.prompts?.[0]?.text || ''} onChange={event => updatePromptDraft(event.currentTarget.value)} /></label>
                <label><span>{t('notes')}</span><textarea value={metadataDraft.notes || ''} onChange={event => updateMetadataDraft({ notes: event.currentTarget.value })} /></label>
                <div className="generation-locked-record">
                  <strong>{t('generationRecord')}</strong>
                  <dl>
                    <div><dt>{t('providers')}</dt><dd>{providers.find(providerStatus => providerStatus.provider === reviewJob.provider)?.display_name || (reviewJob.provider === 'openai_codex_oauth_native' ? 'ChatGPT / Codex OAuth' : t('providers'))}</dd></div>
                    <div><dt>{t('queueModel')}</dt><dd>{jobModel(reviewJob)}</dd></div>
                    {reviewJob.source_item_id && <div><dt>{t('originalItem')}</dt><dd>{reviewJob.source_item_id === item?.id ? item.title : t('localReference')}</dd></div>}
                    {generationResultPosition(reviewJob) && <div><dt>{t('batchPosition')}</dt><dd>{generationResultPosition(reviewJob)?.index} / {generationResultPosition(reviewJob)?.total}</dd></div>}
                  </dl>
                </div>
                </details>
              </fieldset>
            </div>
            {message && <p className="provider-message generation-save-message" role="alert">{message}</p>}
            <footer className="generation-save-actions">
              <button className="secondary" onClick={closeSaveAsNewReview} disabled={busy}>{t('cancel')}</button>
              {saveTargetLost && jobResultUrl(reviewJob) ? (
                <a className="primary" href={jobResultUrl(reviewJob)} download={downloadFileName('generation-result', reviewJob.result_path)}>
                  <Download size={16} aria-hidden="true" /> {t('download')}
                </a>
              ) : (
                <button className="primary" onClick={acceptAsNew} disabled={busy || isSavePanelClosing}>{busy ? t('saving') : batchReviewSession && generationReviewNext(jobs, batchReviewSession, reviewJob.id, [...marked, reviewJob.id]) ? t('saveAndContinue') : t('confirmSave')}</button>
              )}
            </footer>
          </section>
        )}
        <dialog
          ref={inspectorRef}
          className="generation-inspector"
          aria-labelledby="generation-inspector-title"
          onClose={() => setInspection(undefined)}
          onKeyDown={event => event.stopPropagation()}
          onClick={event => { if (event.target === event.currentTarget) event.currentTarget.close(); }}
        >
          <header>
            <h3 id="generation-inspector-title">{inspection?.title}</h3>
            {inspection && 'editable' in inspection ? (
              <button type="button" className="finish-prompt" onClick={() => inspectorRef.current?.close()}>
                <Check size={17} aria-hidden="true" /> {t('finishPrompt')}
              </button>
            ) : (
              <button className="modal-icon-button" type="button" onClick={() => inspectorRef.current?.close()} aria-label={t('close')}>
                <X size={20} />
              </button>
            )}
          </header>
          {inspection && ('image' in inspection
            ? <img src={inspection.image} alt={inspection.title} />
            : 'editable' in inspection
            ? <textarea aria-label={t('generationPrompt')} value={promptText} onChange={event => setPromptText(event.currentTarget.value)}
                placeholder={t('promptPlaceholder')} onBlur={event => {
                  const original = promptInputRef.current;
                  if (!original) return;
                  original.setSelectionRange(event.currentTarget.selectionStart, event.currentTarget.selectionEnd);
                  original.scrollTop = event.currentTarget.scrollTop;
                }} />
            : <p tabIndex={0}>{inspection.prompt}</p>)}
        </dialog>
        {!referencePicker && (message || notice) && !(reviewJob && metadataDraft) && <p className={`generation-toast ${message ? 'provider-message' : 'review-notice'}`} role={message ? 'alert' : 'status'}>{message || notice}</p>}
      </section>
    </div>
    {imageApi.dialog}
    {editResults.map(({ id, job, reopen }) => (
      <ImageEditPanel key={id} item={item} sourceJob={job} reopen={reopen} language={uiLanguage}
        active={editingResultId === id}
        requestedVersionId={editingResultId === id ? editingResult?.versionId : undefined}
        onClose={() => setEditingResult(undefined)}
        onHistory={() => { setEditingResult(undefined); openHistoryDrawer(); onQueueChanged?.(); }}
        onSaved={() => { onQueueChanged?.(); onAcceptedRef.current(undefined, t('newVariantCreated')); }}
        onSessionChange={status => { editSessionStatus.current[id] = status; }}
      />
    ))}</>
  );
}
