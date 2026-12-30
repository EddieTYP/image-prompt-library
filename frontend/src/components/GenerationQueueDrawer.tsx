import { AttemptHistory, DiscardDialog, retryFileCleanup, type DiscardOutcome, type DiscardSelection } from './GenerationReview';
import { batchName, cancellationMessage, cleanupPending, imageCount, lastReviewPosition } from '../utils/generationReview';
import { readUiPreference, writeUiPreference } from '../utils/uiPreferences';
import { isDirectCutout } from '../utils/cutout';
import { focusDrawerButton, isAvailableFocusTarget, restoreFocusAfterMotion } from '../hooks/useModalFocus';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { CheckCircle2, Clock3, ImageOff, ImagePlus, ListTodo, LoaderCircle, Maximize2, RefreshCw, Trash2, X, XCircle } from 'lucide-react';
import { api, mediaUrl } from '../api/client';
import { IMAGE_API, cancellableImages, isApiJob } from '../api/openaiImages';
import { apiModelLabel } from './ImageApiControls';
import type { GenerationJobRecord, GenerationJobSetRecord, GenerationJobStatusCounts, GenerationProviderQueueState } from '../types';
import { generationFailure } from '../utils/generationFailures';
import { generationQualityInfo } from '../utils/generationQuality';
import { HistoryQuality } from './GenerationQuality';
import { generationSaveError, providerPauseSeconds } from '../utils/generationSets';
import { mapGenerationRetryJob, rememberGenerationReviewOpenContext, resolveGenerationRetryGroup } from '../utils/generationSiblings';
import type { Translator } from '../utils/i18n';

function isActive(job: GenerationJobRecord) {
  return job.status === 'queued' || job.status === 'running';
}

function hasDisplayableResult(job: GenerationJobRecord) {
  return Boolean(job.result_path && !['discarded', 'cancelled', 'failed'].includes(job.status));
}

function statusIcon(job: GenerationJobRecord) {
  if (isActive(job)) return <Clock3 size={16} />;
  if (job.status === 'succeeded') return <ImagePlus size={16} />;
  if (job.status === 'failed') return <XCircle size={16} />;
  return <CheckCircle2 size={16} />;
}

function statusLabel(job: GenerationJobRecord, t: Translator, isUsedAsGenerationReference = false) {
  if (job.status === 'queued') return t('queueQueued');
  if (job.status === 'running') return t('queueRunning');
  if (job.status === 'succeeded') return isUsedAsGenerationReference ? t('queueUsedAsReference') : t('queueReady');
  if (job.status === 'failed') return t('queueFailed');
  if (job.status === 'accepted') return t('queueSaved');
  if (job.status === 'discarded') return t('queueDiscarded');
  if (job.status === 'cancelled') return t('queueCancelled');
  return job.status;
}

export type GenerationQueueBatchCard = {
  generationGroupId: string;
  jobs: GenerationJobRecord[];
  total: number;
  waitingReview: number;
  accepted: number;
  active: number;
  discarded: number;
  failed: number;
  cancelled: number;
  previews: GenerationJobRecord[];
  previewOverflow: number;
  retryAdjustments: Array<{ status: string; delta: -1 | 1 }>;
};

/** Group the already-loaded jobs page without fetching per-batch details. */
export function groupGenerationQueueJobs(jobs: GenerationJobRecord[], previewLimit = 3): GenerationQueueBatchCard[] {
  const supersededOriginalIds = new Set<string>();
  const jobsById = new Map(jobs.map(job => [job.id, job]));
  const backendCountedJobIds = new Set(
    jobs.filter(job => Boolean(job.generation_group_id)).map(job => job.id),
  );
  const retryResolutions = new Map<string, ReturnType<typeof resolveGenerationRetryGroup>>();
  jobs.forEach(job => {
    const resolution = resolveGenerationRetryGroup(job, jobs);
    if (!resolution) return;
    retryResolutions.set(job.id, resolution);
    resolution.ancestorIds.forEach(ancestorId => {
      const ancestor = jobsById.get(ancestorId);
      const mappedAncestor = ancestor ? mapGenerationRetryJob(ancestor) : undefined;
      if (mappedAncestor
        && mappedAncestor.generation_group_id === resolution.fields.generation_group_id
        && mappedAncestor.generation_group_index === resolution.fields.generation_group_index
        && mappedAncestor.generation_group_size === resolution.fields.generation_group_size) {
        supersededOriginalIds.add(ancestorId);
      }
    });
  });
  const associatedJobs = jobs
    .filter(job => !supersededOriginalIds.has(job.id))
    .map(job => {
      if (job.generation_group_id) return job;
      const resolution = retryResolutions.get(job.id);
      return resolution ? { ...job, ...resolution.fields } : job;
    });
  const groups = new Map<string, GenerationJobRecord[]>();
  associatedJobs.forEach(job => {
    if (!job.generation_group_id) return;
    const existing = groups.get(job.generation_group_id) || [];
    existing.push(job);
    groups.set(job.generation_group_id, existing);
  });
  return Array.from(groups, ([generationGroupId, groupedJobs]) => {
    const previews = groupedJobs.filter(hasDisplayableResult)
      .sort((a, b) => (a.generation_group_index || 0) - (b.generation_group_index || 0)).slice(0, previewLimit);
    const adjustedAncestorIds = new Set<string>();
    const retryAdjustments = groupedJobs.flatMap(job => {
      const resolution = retryResolutions.get(job.id);
      // Current backend rows carry physical group fields and are already
      // collapsed by logical retry slot. Only compensate legacy replacements
      // that the backend generation-set aggregate cannot associate.
      if (!resolution || backendCountedJobIds.has(job.id)) return [];
      const adjustments: GenerationQueueBatchCard['retryAdjustments'] = resolution.ancestorIds.flatMap(ancestorId => {
        const ancestor = jobsById.get(ancestorId);
        if (ancestor?.generation_group_id !== generationGroupId || adjustedAncestorIds.has(ancestorId)) return [];
        adjustedAncestorIds.add(ancestorId);
        return [{ status: ancestor.status, delta: -1 as const }];
      });
      const oldestLoadedAncestor = resolution.ancestorIds.length > 0
        ? jobsById.get(resolution.ancestorIds[resolution.ancestorIds.length - 1])
        : job;
      const omittedAncestorId = oldestLoadedAncestor?.metadata?.retry_of_generation_job_id;
      const omittedAncestorStatus = oldestLoadedAncestor?.metadata?.retry_reason === 'failed_retry'
        ? 'failed'
        : oldestLoadedAncestor?.metadata?.retry_reason === 'discard_and_retry' ? 'discarded' : undefined;
      if (typeof omittedAncestorId === 'string' && !jobsById.has(omittedAncestorId)
        && !adjustedAncestorIds.has(omittedAncestorId) && omittedAncestorStatus) {
        adjustedAncestorIds.add(omittedAncestorId);
        adjustments.push({ status: omittedAncestorStatus, delta: -1 });
      }
      adjustments.push({ status: job.status, delta: 1 });
      return adjustments;
    });
    return {
      generationGroupId,
      jobs: groupedJobs,
      total: Math.max(groupedJobs.length, ...groupedJobs.map(job => job.generation_group_size || 0)),
      waitingReview: groupedJobs.filter(job => job.status === 'succeeded').length,
      accepted: groupedJobs.filter(job => job.status === 'accepted').length,
      active: groupedJobs.filter(isActive).length,
      discarded: groupedJobs.filter(job => job.status === 'discarded').length,
      failed: groupedJobs.filter(job => job.status === 'failed').length,
      cancelled: groupedJobs.filter(job => job.status === 'cancelled').length,
      previews,
      previewOverflow: Math.max(0, groupedJobs.filter(hasDisplayableResult).length - previews.length),
      retryAdjustments,
    };
  }).filter(group => group.total > 1);
}

export function generationQueueBatchCounts(group: GenerationQueueBatchCard, set?: GenerationJobSetRecord) {
  if (!set) {
    return {
      total: group.total,
      active: group.active,
      waitingReview: group.waitingReview,
      accepted: group.accepted,
      discarded: group.discarded,
      failed: group.failed,
      cancelled: group.cancelled,
    };
  }
  const representedSlots = new Set(group.jobs
    .map(job => job.generation_group_index)
    .filter(index => typeof index === 'number' && Number.isInteger(index) && index >= 1 && index <= set.total));
  // Complete slot coverage makes the collapsed retry jobs authoritative.
  if (group.retryAdjustments.length > 0 && group.total === set.total
    && group.jobs.length === set.total && representedSlots.size === set.total) {
    return {
      total: set.total,
      active: group.active,
      waitingReview: group.waitingReview,
      accepted: group.accepted,
      discarded: group.discarded,
      failed: group.failed,
      cancelled: group.cancelled,
    };
  }
  const counts = {
    total: set.total,
    active: set.queued + set.running,
    waitingReview: set.succeeded,
    accepted: set.accepted,
    discarded: set.discarded,
    failed: set.failed,
    cancelled: set.cancelled,
  };
  const bucket = (status: string) => {
    if (status === 'queued' || status === 'running') return 'active' as const;
    if (status === 'succeeded') return 'waitingReview' as const;
    if (status === 'accepted') return 'accepted' as const;
    if (status === 'discarded') return 'discarded' as const;
    if (status === 'failed') return 'failed' as const;
    if (status === 'cancelled') return 'cancelled' as const;
    return undefined;
  };
  group.retryAdjustments.forEach(({ status, delta }) => {
    const statusBucket = bucket(status);
    if (statusBucket) counts[statusBucket] = Math.max(0, counts[statusBucket] + delta);
  });
  return counts;
}

export function generationQueueStatusCounts(jobs: GenerationJobRecord[], statusCounts?: GenerationJobStatusCounts) {
  return {
    waitingReview: statusCounts?.succeeded ?? jobs.filter(job => job.status === 'succeeded').length,
    accepted: statusCounts?.accepted ?? jobs.filter(job => job.status === 'accepted').length,
    discarded: statusCounts?.discarded ?? jobs.filter(job => job.status === 'discarded').length,
    failed: statusCounts?.failed ?? jobs.filter(job => job.status === 'failed').length,
    cancelled: statusCounts?.cancelled ?? jobs.filter(job => job.status === 'cancelled').length,
  };
}

function referencedJobs(jobs: GenerationJobRecord[]) {
  const consumers = new Map<string, Set<string>>();
  for (const job of jobs) {
    const inputs = job.parameters?.input_images;
    if (!Array.isArray(inputs)) continue;
    for (const input of inputs) {
      if (!input || typeof input !== 'object') continue;
      for (const path of [input.result_path, input.source_result_path]) {
        if (typeof path !== 'string' || !path) continue;
        const ids = consumers.get(path) ?? new Set<string>();
        ids.add(job.id);
        consumers.set(path, ids);
      }
    }
  }
  return new Set(jobs.filter(job => {
    const ids = job.result_path && consumers.get(job.result_path);
    return ids && (ids.size > 1 || !ids.has(job.id));
  }).map(job => job.id));
}

function canOpenJob(job: GenerationJobRecord) {
  return job.status !== 'discarded' || Boolean(job.metadata?.retry_of_generation_job_id);
}

const STALE_RUNNING_JOB_MS = 10 * 60 * 1000;
const QUEUE_PAGE_SIZE = 100;
const QUEUE_HIDE_FINISHED = 'image-prompt-library.queue.hide-finished';
const QUEUE_FOCUSABLE_SELECTOR = 'button:not([disabled]), a[href], summary:not([tabindex="-1"]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function retriedByJobId(job: GenerationJobRecord) {
  const value = job.metadata?.retried_by_generation_job_id;
  return typeof value === 'string' && value ? value : '';
}

function canRetryFailedJob(job: GenerationJobRecord) {
  return job.status === 'failed' && !isApiJob(job) && !isDirectCutout(job) && !retriedByJobId(job);
}

function canDiscardTransientResult(job: GenerationJobRecord) {
  return Boolean(job.status === 'succeeded' && !job.accepted_image_id && job.result_path && job.result_path?.startsWith(`generation-results/${job.id}/`));
}

function jobResultUrl(job: GenerationJobRecord) {
  return hasDisplayableResult(job) ? mediaUrl(job.result_path as string) : '';
}

// Request a smaller remote transfer only in the drawer. Keep the original
// result path for viewing, editing and saving.
function loadQueueImage(image: HTMLImageElement) {
  const src = image.dataset.queueSrc;
  if (!src) return;
  if (['127.0.0.1', 'localhost', '[::1]'].includes(window.location.hostname)
      || !src.startsWith('/media/generation-results/') || !src.endsWith('.png')) {
    image.src = src;
    return;
  }
  const preview = src + '?preview=queue';
  image.addEventListener('error', () => {
    if (image.isConnected && image.getAttribute('src') === preview) image.src = src;
  }, { once: true });
  image.src = preview;
}

function jobParameter(job: GenerationJobRecord, key: string, fallback: string) {
  const value = job.parameters?.[key];
  return typeof value === 'string' && value ? value : fallback;
}

function jobAspectRatio(job: GenerationJobRecord, t: Translator) {
  const aspectRatio = jobParameter(job, 'requested_aspect_ratio', 'auto');
  return aspectRatio === 'auto' ? t('generationAuto') : aspectRatio;
}

function jobModel(job: GenerationJobRecord) {
  if (isApiJob(job)) return `API · ${apiModelLabel(job.model || '')}`;
  return job.model || jobParameter(job, 'orchestrator_model', 'default');
}

function isStaleRunningJob(job: GenerationJobRecord) {
  if (isApiJob(job) || job.status !== 'running') return false;
  const started = Date.parse(job.started_at || job.updated_at || job.created_at);
  return Number.isFinite(started) && Date.now() - started > STALE_RUNNING_JOB_MS;
}

function mergeGenerationJobs(current: GenerationJobRecord[], incoming: GenerationJobRecord[]) {
  const updates = new Map(incoming.map(job => [job.id, job]));
  return [...incoming, ...current.filter(job => !updates.has(job.id))];
}

export default function GenerationQueueDrawer({
  t,
  open,
  refreshKey,
  onOpen,
  onClose,
  onOpenJob,
  onOpenProviders,
  parkedResultPaths = [],
}: {
  t: Translator;
  open: boolean;
  refreshKey: number;
  onOpen: () => void;
  onClose: () => void;
  onOpenJob: (job: GenerationJobRecord) => void;
  onOpenProviders: () => void;
  parkedResultPaths?: readonly string[];
}) {
  const [jobs, setJobs] = useState<GenerationJobRecord[]>([]);
  const [generationSets, setGenerationSets] = useState<GenerationJobSetRecord[]>([]);
  const [providerQueueStates, setProviderQueueStates] = useState<GenerationProviderQueueState[]>([]);
  const [statusCounts, setStatusCounts] = useState<GenerationJobStatusCounts>();
  const [jobTotal, setJobTotal] = useState(0);
  const [loadError, setLoadError] = useState('');
  const [cancelBusyIds, setCancelBusyIds] = useState<Set<string>>(() => new Set());
  const [retryBusyIds, setRetryBusyIds] = useState<Set<string>>(() => new Set());
  const [markFailedBusyIds, setMarkFailedBusyIds] = useState<Set<string>>(() => new Set());
  const [discardSelection, setDiscardSelection] = useState<DiscardSelection>();
  const [repairing, setRepairing] = useState<string>();
  const [cleanupCount, setCleanupCount] = useState(0);
  const [repairsOnly, setRepairsOnly] = useState(false);
  const previousPage = useRef(0);
  const [feedback, setFeedback] = useState('');
  const [refreshError, setRefreshError] = useState('');
  const [lastUpdated, setLastUpdated] = useState<Date>();
  const [pendingOnly, setPendingOnly] = useState(() => readUiPreference(QUEUE_HIDE_FINISHED) === 'true');
  const [cancelSetBusyIds, setCancelSetBusyIds] = useState<Set<string>>(() => new Set());
  const [openingSetId, setOpeningSetId] = useState<string>();
  const [offset, setOffset] = useState(0);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [queueClock, setQueueClock] = useState(() => Date.now());
  const [hasLoaded, setHasLoaded] = useState(false);
  const pageRef = useRef(0);
  const origin = useRef<{ top: number; focus: HTMLElement | null; group?: string } | undefined>(undefined);
  const refreshRequestRef = useRef(0);
  const openSetRequestRef = useRef(0);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  // Keep the live badge, polling and dialog target mounted. Defer expensive
  // history rows until their first use, then preserve the drawer's scroll.
  const hasOpened = useRef(false);
  const drawerRef = useRef<HTMLElement | null>(null);
  const cancelFocusRestore = useRef<(() => void) | undefined>(undefined);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const refresh = useCallback(async (page = pageRef.current) => {
    const requestId = refreshRequestRef.current + 1;
    refreshRequestRef.current = requestId;
    try {
      const params = { limit: QUEUE_PAGE_SIZE, offset: page, queue_view: repairsOnly ? 'repairs' : pendingOnly ? 'pending' : 'all' };
      let result = await api.generationJobs(params);
      if (refreshRequestRef.current !== requestId) return;
      if (page > 0 && page >= result.total) {
        page = Math.floor(Math.max(result.total - 1, 0) / QUEUE_PAGE_SIZE) * QUEUE_PAGE_SIZE;
        result = await api.generationJobs({ ...params, offset: page });
        if (refreshRequestRef.current !== requestId) return;
      }
      pageRef.current = page;
      setOffset(page);
      setJobs(result.jobs);
      setJobTotal(result.total);
      setStatusCounts(result.status_counts);
      setCleanupCount(result.pending_cleanup_count ?? 0);
      if (repairsOnly && !result.total) {
        pageRef.current = previousPage.current;
        setRepairsOnly(false);
      }
      setGenerationSets(result.generation_sets || []);
      setProviderQueueStates(result.provider_queue_states || []);
      setRefreshError('');
      setLastUpdated(new Date());
      setHasLoaded(true);
    } catch (error) {
      if (refreshRequestRef.current !== requestId) return;
      setRefreshError(error instanceof Error ? error.message : t('queueLoadFailed'));
      setHasLoaded(true);
    }
  }, [t, pendingOnly, repairsOnly]);

  // A cleanup or retry can finish after a filter or page change. Refresh
  // the currently visible list, never the one from the original click.
  const refreshAfterMutation = useRef(refresh);
  useLayoutEffect(() => { refreshAfterMutation.current = refresh; }, [refresh]);

  const toggleRepairs = () => {
    refreshRequestRef.current++;
    if (!repairsOnly) previousPage.current = pageRef.current;
    pageRef.current = repairsOnly ? previousPage.current : 0;
    setRepairsOnly(!repairsOnly);
  };

  const toggleFinished = () => {
    pageRef.current = 0;
    refreshRequestRef.current++;
    setPendingOnly(!pendingOnly);
    writeUiPreference(QUEUE_HIDE_FINISHED, String(!pendingOnly));
  };
  const visitJob = (job: GenerationJobRecord, focus: HTMLElement) => {
    // WebKit does not always focus the button that was clicked. Retain the
    // actual opener even if an asynchronous group lookup disables it first.
    origin.current = { top: drawerRef.current?.scrollTop || 0, focus, group: job.generation_group_id || undefined };
    onOpenJob(job);
  };

  const hasActiveWork = Boolean(
    (statusCounts?.queued || 0)
    + (statusCounts?.running || 0)
    + generationSets.filter(set => set.total > 1).reduce((total, set) => total + set.remaining, 0),
  );
  useEffect(() => {
    const update = () => {
      if (!document.hidden) void refresh();
    };
    update();
    document.addEventListener('visibilitychange', update);
    return () => document.removeEventListener('visibilitychange', update);
  }, [refresh, refreshKey]);
  useEffect(() => {
    if (!open && !hasActiveWork) return;
    const timer = window.setInterval(() => { if (!document.hidden) void refresh(); }, 6000);
    return () => window.clearInterval(timer);
  }, [hasActiveWork, open, refresh]);

  useEffect(() => {
    if (!open || !providerQueueStates.some(state => providerPauseSeconds(state) > 0)) return undefined;
    setQueueClock(Date.now());
    const timer = window.setInterval(() => setQueueClock(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [open, providerQueueStates]);

  // Queue entries point to full outputs. Native lazy loading can fetch
  // several screens at once, competing with the result in view.
  useLayoutEffect(() => {
    const root = drawerRef.current;
    if (!open || !root) return;
    const images = root.querySelectorAll<HTMLImageElement>('img[data-queue-src]:not([src])');
    if (typeof IntersectionObserver === 'undefined') {
      images.forEach(loadQueueImage);
      return;
    }
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting || !root.contains(entry.target)) continue;
        loadQueueImage(entry.target as HTMLImageElement);
        observer.unobserve(entry.target);
      }
    }, { root, rootMargin: '96px 0px' });
    images.forEach(image => observer.observe(image));
    return () => observer.disconnect();
  }, [open, jobs]);

  useLayoutEffect(() => {
    if (!open) return;
    hasOpened.current = true;
    cancelFocusRestore.current?.();
    const drawer = drawerRef.current;
    if (!drawer) return;
    const saved = origin.current;
    origin.current = undefined;
    if (saved) {
      drawer.scrollTop = saved.top;
      const card = saved.group && Array.from(drawer.querySelectorAll<HTMLElement>('[data-queue-group]'))
        .find(node => node.dataset.queueGroup === saved.group);
      // Preview buttons are unmounted with the drawer. Find the same slot
      // again, falling back to the batch when a preview no longer exists.
      const preview = card && saved.focus?.dataset.previewIndex
        ? Array.from(card.querySelectorAll<HTMLElement>('[data-preview-index]'))
          .find(button => button.dataset.previewIndex === saved.focus?.dataset.previewIndex)
        : undefined;
      const target = saved.focus && drawer.contains(saved.focus) && !saved.focus.matches(':disabled')
        ? saved.focus : preview || (card && card.querySelector<HTMLElement>('.generation-open-set'));
      if (target) {
        target.focus({ preventScroll: true });
        const bounds = target.getBoundingClientRect();
        const visible = drawer.getBoundingClientRect();
        if (bounds.top < visible.top || bounds.bottom > visible.bottom) target.scrollIntoView({ block: 'nearest' });
        return;
      }
    }
    drawer.querySelector<HTMLElement>(QUEUE_FOCUSABLE_SELECTOR)?.focus({ preventScroll: true });
  }, [open]);

  useEffect(() => () => cancelFocusRestore.current?.(), []);

  useEffect(() => {
    if (open) return;
    openSetRequestRef.current += 1;
    setOpeningSetId(undefined);
  }, [open]);

  useEffect(() => () => {
    openSetRequestRef.current += 1;
  }, []);

  // Removing the focused job (e.g. quick discard) puts focus on the page
  // body. Keep keyboard navigation and Escape inside the open drawer.
  useLayoutEffect(() => {
    if (open && document.activeElement === document.body) drawerRef.current?.focus({ preventScroll: true });
  });

  const closeDrawer = (restoreFocus = true) => {
    openSetRequestRef.current += 1;
    cancelFocusRestore.current?.();
    if (restoreFocus) cancelFocusRestore.current = restoreFocusAfterMotion(drawerRef.current, [triggerRef.current]);
    onCloseRef.current();
  };

  const handleQueueKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeDrawer();
      return;
    }
    if (event.key !== 'Tab' || !drawerRef.current) return;
    const focusable = Array.from(drawerRef.current.querySelectorAll<HTMLElement>(QUEUE_FOCUSABLE_SELECTOR))
      .filter(isAvailableFocusTarget);
    if (focusable.length === 0) {
      event.preventDefault();
      drawerRef.current.focus({ preventScroll: true });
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

  const cancelJob = async (job: GenerationJobRecord) => {
    if (!isActive(job) || cancelBusyIds.has(job.id)) return;
    setCancelBusyIds(current => new Set(current).add(job.id));
    try {
      const updated = await api.cancelGenerationJob(job.id);
      setJobs(current => current.map(candidate => candidate.id === updated.id ? updated : candidate));
      setLoadError('');
      await refreshAfterMutation.current();
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : t('queueCancelFailed'));
    } finally {
      setCancelBusyIds(current => {
        const next = new Set(current);
        next.delete(job.id);
        return next;
      });
    }
  };

  const retryJob = async (job: GenerationJobRecord) => {
    if (!canRetryFailedJob(job) || retryBusyIds.has(job.id)) return;
    setRetryBusyIds(current => new Set(current).add(job.id));
    try {
      const retry = await api.retryGenerationJob(job.id);
      setJobs(current => [retry, ...current.filter(candidate => candidate.id !== retry.id)]);
      setLoadError('');
      await refreshAfterMutation.current();
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : t('queueRetryFailedError'));
    } finally {
      setRetryBusyIds(current => {
        const next = new Set(current);
        next.delete(job.id);
        return next;
      });
    }
  };

  const markFailedJob = async (job: GenerationJobRecord) => {
    if (!isStaleRunningJob(job) || markFailedBusyIds.has(job.id)) return;
    setMarkFailedBusyIds(current => new Set(current).add(job.id));
    try {
      const updated = await api.markGenerationJobFailed(job.id);
      setJobs(current => current.map(candidate => candidate.id === updated.id ? updated : candidate));
      setLoadError('');
      await refreshAfterMutation.current();
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : t('queueMarkFailedError'));
    } finally {
      setMarkFailedBusyIds(current => {
        const next = new Set(current);
        next.delete(job.id);
        return next;
      });
    }
  };

  const isDraftReference = (job: GenerationJobRecord) => Boolean(job.result_path && parkedResultPaths.includes(job.result_path));
  const isLocked = (job: GenerationJobRecord) => isDraftReference(job)
    || (Boolean(job.generation_group_id) && referencedJobIds.has(job.id));

  const discardJob = (job: GenerationJobRecord) => {
    if (!canDiscardTransientResult(job) || isLocked(job) || discardSelection) return;
    setDiscardSelection({ jobs: [job], selected: [job.id], confirm: true });
  };
  const updateDiscarded = ({ updated, remaining, repair, summary }: DiscardOutcome) => {
    setJobs(current => current.map(job => updated.find(result => result.id === job.id) || job));
    setFeedback(repair || remaining.length ? '' : summary);
    setLoadError(repair || remaining.length ? summary : '');
    void refreshAfterMutation.current();
  };
  const retryCleanup = async (job: GenerationJobRecord) => {
    if (!cleanupPending(job) || repairing) return;
    setRepairing(job.id);
    try {
      await retryFileCleanup(job.id);
      setFeedback(t('reviewRepairDone'));
      setLoadError('');
    } catch {
      setLoadError(t('reviewRepairFailed'));
    } finally {
      await refreshAfterMutation.current();
      setRepairing(undefined);
    }
  };

  const cancelRemainingGenerationSet = async (set: GenerationJobSetRecord) => {
    if (!cancellableImages(set) || cancelSetBusyIds.has(set.generation_group_id)) return;
    if (!window.confirm(t('reviewCancelQuestion'))) return;
    setCancelSetBusyIds(current => new Set(current).add(set.generation_group_id));
    try {
      const updated = await api.cancelRemainingGenerationSet(set.generation_group_id);
      setGenerationSets(current => current.map(candidate => candidate.generation_group_id === updated.generation_group_id ? updated : candidate));
      setJobs(current => mergeGenerationJobs(current, updated.jobs));
      setFeedback(cancellationMessage(set, updated, t));
      setLoadError('');
      void refreshAfterMutation.current();
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : t('queueCancelSetFailed'));
    } finally {
      setCancelSetBusyIds(current => {
        const next = new Set(current);
        next.delete(set.generation_group_id);
        return next;
      });
    }
  };

  const openGenerationSet = async (group: GenerationQueueBatchCard, trigger: HTMLButtonElement, slot?: number, select = false) => {
    if (openingSetId) return;
    const requestId = openSetRequestRef.current + 1;
    openSetRequestRef.current = requestId;
    setOpeningSetId(group.generationGroupId);
    try {
      let groupJobs = group.jobs;
      let expansionError: unknown;
      if (group.total > group.jobs.length) {
        try {
          const expanded = await api.generationSet(group.generationGroupId);
          if (openSetRequestRef.current !== requestId) return;
          const mergedJobs = mergeGenerationJobs(group.jobs, expanded.jobs);
          const mergedGroup = groupGenerationQueueJobs(mergedJobs).find(candidate => candidate.generationGroupId === group.generationGroupId);
          groupJobs = mergedGroup?.jobs || mergedJobs;
        } catch (error) {
          expansionError = error;
        }
      }
      if (openSetRequestRef.current !== requestId) return;
      groupJobs = [...groupJobs].sort((a, b) => (a.generation_group_index || 0) - (b.generation_group_index || 0));
      if (expansionError || groupJobs.length < group.total) {
        setLoadError(t('reviewDisplayError'));
        return;
      }
      if (select) {
        setLoadError('');
        setDiscardSelection({ jobs: groupJobs, selected: [] });
        return;
      }
      const target = slot || lastReviewPosition(group.generationGroupId);
      const openableJobs = groupJobs.filter(canOpenJob);
      const job = groupJobs.find(candidate => candidate.generation_group_index === target)
        || openableJobs.find(candidate => candidate.status === 'succeeded')
        || openableJobs.find(candidate => candidate.status === 'failed')
        || openableJobs.find(candidate => candidate.status === 'running')
        || openableJobs.find(candidate => candidate.status === 'queued')
        || openableJobs[0]
        || groupJobs[0];
      if (!job) throw new Error(t('queueOpenBatchFailed'));
      rememberGenerationReviewOpenContext(job.id, {
        generationGroupId: group.generationGroupId,
        generationGroupSize: Math.max(group.total, ...groupJobs.map(candidate => candidate.generation_group_size || 0)),
        jobs: groupJobs,
      });
      setLoadError('');
      visitJob(job, trigger);
    } catch (error) {
      if (openSetRequestRef.current === requestId) setLoadError(error instanceof Error ? error.message : t('queueOpenBatchFailed'));
    } finally {
      if (openSetRequestRef.current === requestId) setOpeningSetId(undefined);
    }
  };

  const goToPage = async (page: number) => {
    if (loadingOlder) return;
    pageRef.current = page;
    setLoadingOlder(true);
    try {
      await refresh(page);
      if (drawerRef.current) drawerRef.current.scrollTop = 0;
    } finally {
      setLoadingOlder(false);
    }
  };

  const renderFailedJob = (job: GenerationJobRecord) => {
    const failure = generationFailure(job, t);
    const retryId = retriedByJobId(job);
    const retry = retryId ? jobs.find(candidate => candidate.id === retryId) : undefined;
    return (
      <article className="generation-queue-failure status-failed" key={job.id}>
        <button type="button" className="generation-queue-failure-summary" onClick={event => visitJob(job, event.currentTarget)}>
          <span className="generation-queue-failure-icon" aria-hidden="true">{statusIcon(job)}</span>
          <span className="generation-queue-failure-copy">
            <strong>{retryId ? t('queueRetried') : failure.title}</strong>
            <span>{failure.guidance}</span>
            <small>{job.edited_prompt_text || job.prompt_text}</small>
          </span>
        </button>
        <div className="generation-queue-failure-actions" aria-label={t('queueFailedActions')}>
          {failure.kind === 'auth_required' && (
            <button type="button" className="primary" onClick={onOpenProviders}>{t('queueOpenProviders')}</button>
          )}
          {(isApiJob(job) || isDirectCutout(job)) && (
            <button type="button" className="secondary" onClick={event => visitJob(job, event.currentTarget)}>{t(isDirectCutout(job) ? 'imageApiReviewEdit' : 'apiReviewBeforeSend')}</button>
          )}
          {canRetryFailedJob(job) && (
            <button
              type="button"
              className={failure.kind === 'auth_required' ? 'secondary' : 'primary'}
              onClick={() => retryJob(job).catch(() => undefined)}
              disabled={retryBusyIds.has(job.id)}
            >{t('queueRetry')}</button>
          )}
          {retryId && (
            <button type="button" className="secondary" onClick={event => visitJob(retry || job, event.currentTarget)}>{t('queueOpenRetryJob')}</button>
          )}
        </div>
      </article>
    );
  };

  const counts = useMemo(() => {
    const running = statusCounts?.running ?? jobs.filter(job => job.status === 'running').length;
    const queued = statusCounts?.queued ?? jobs.filter(job => job.status === 'queued').length;
    return {
      running,
      queued,
      active: running + queued,
      ready: statusCounts?.succeeded ?? jobs.filter(job => job.status === 'succeeded').length,
      failed: statusCounts?.failed ?? jobs.filter(job => job.status === 'failed').length,
    };
  }, [jobs, statusCounts]);
  const queuePersistentCounts = useMemo(() => generationQueueStatusCounts(jobs, statusCounts), [jobs, statusCounts]);
  const queueStatusItems = [
    { key: 'active', count: counts.running + counts.queued, label: t('queueInProgress') },
    { key: 'ready', count: queuePersistentCounts.waitingReview, label: t('queueReady') },
    { key: 'saved', count: queuePersistentCounts.accepted, label: t('queueSaved') },
    { key: 'discarded', count: queuePersistentCounts.discarded, label: t('queueDiscarded') },
    { key: 'failed', count: queuePersistentCounts.failed, label: t('queueFailed') },
    { key: 'cancelled', count: queuePersistentCounts.cancelled, label: t('queueCancelled') },
  ].filter(item => item.count > 0).filter(item => !pendingOnly || ['active', 'ready', 'failed'].includes(item.key));
  const generationBatchCards = useMemo(() => groupGenerationQueueJobs(jobs), [jobs]);
  const referencedJobIds = useMemo(() => referencedJobs(jobs), [jobs]);
  const groupedJobIds = useMemo(() => new Set(generationBatchCards.flatMap(group => group.jobs.map(job => job.id))), [generationBatchCards]);
  const hasActiveGenerationSet = generationBatchCards.some(group => group.jobs.some(isActive));
  const signal = counts.ready > 0 ? 'ready' : counts.active > 0 || hasActiveGenerationSet ? 'active' : 'failed';
  const activeCount = counts.active || Number(hasActiveGenerationSet);
  const repairs = jobs.filter(cleanupPending);
  const outstandingRepairs = Math.max(cleanupCount, repairs.length);
  const badgeCount = counts.ready || activeCount || counts.failed || outstandingRepairs;
  const badgeDescription = [
    outstandingRepairs && t('reviewRepairHint'),
    activeCount && t('galleryActiveCount').replace('${count}', String(activeCount)),
    counts.ready && t('galleryReadyCount').replace('${count}', String(counts.ready)),
    counts.failed && t('galleryFailedCount').replace('${count}', String(counts.failed)),
  ].filter(Boolean).join(' · ');
  const pausedProviderQueues = providerQueueStates
    .map(state => ({ state, seconds: providerPauseSeconds(state, queueClock) }))
    .filter(entry => entry.seconds > 0);

  const sections = [
    { key: 'active', title: t('queueInProgress'), jobs: jobs.filter(job => !groupedJobIds.has(job.id) && isActive(job)) },
    { key: 'ready', title: t('queueReadyForReview'), jobs: jobs.filter(job => !groupedJobIds.has(job.id) && job.status === 'succeeded') },
    { key: 'failed', title: t('queueNeedsAttention'), jobs: jobs.filter(job => !groupedJobIds.has(job.id) && job.status === 'failed') },
    { key: 'recent', title: t('queueRecent'), jobs: jobs.filter(job => !groupedJobIds.has(job.id) && ['accepted', 'discarded', 'cancelled'].includes(job.status)) },
  ];
  const visibleSections = sections.filter(section => section.jobs.length > 0);
  const hasHistoricalActivity = jobTotal > 0 || Object.values(statusCounts || {}).some(count => Number(count) > 0);
  const hasQueueContent = pausedProviderQueues.length > 0 || generationBatchCards.length > 0 || visibleSections.length > 0 || hasHistoricalActivity;
  useEffect(() => {
    if (!feedback) return;
    const timeout = window.setTimeout(() => setFeedback(''), 5000);
    return () => window.clearTimeout(timeout);
  }, [feedback]);

  const trigger = (
    <button
        ref={triggerRef}
        className={`generation-queue-trigger ${badgeCount ? 'has-signal' : ''}`}
        onClick={open ? () => closeDrawer() : onOpen}
        aria-label={t('workQueue')}
        aria-description={badgeDescription || undefined}
        title={badgeDescription || t('workQueue')}
        aria-expanded={open}
        aria-controls="generation-work-queue"
      >
        {activeCount > 0
          ? <LoaderCircle size={18} aria-hidden="true" className="queue-progress-icon spin" />
          : <ListTodo size={18} aria-hidden="true" />}
        {badgeCount > 0 && <span className={`queue-badge ${signal}`} aria-hidden="true">{badgeCount > 99 ? '99+' : badgeCount}</span>}
        <span className="sr-only" role="status">{badgeDescription}</span>
      </button>
  );
  const queueLayer = (
    <>
      {open && <div className="generation-queue-scrim" aria-hidden="true" onClick={() => closeDrawer()} />}
      <aside
        id="generation-work-queue"
        ref={drawerRef}
        className={`generation-queue-drawer${open ? ' open' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby="generation-work-queue-title"
        aria-hidden={!open}
        inert={!open}
        tabIndex={-1}
        onClickCapture={focusDrawerButton}
        onKeyDown={handleQueueKeyDown}
      >
          <div className="drawer-head">
            <h2 id="generation-work-queue-title">{t('workQueue')}</h2>
            <button className="modal-icon-button" onClick={() => closeDrawer()} aria-label={t('close')}><X size={20} strokeWidth={2.25} /></button>
          </div>
          <div className="review-queue-controls">
            {!repairsOnly && <button type="button" className="review-link queue-hide-finished" onClick={toggleFinished}>
              {t(pendingOnly ? 'reviewQueueShow' : 'reviewQueueHide')}
            </button>}
            {(repairsOnly || outstandingRepairs > repairs.length) && <button type="button" className="review-link queue-filter-repairs" onClick={toggleRepairs}>
              {repairsOnly ? t('reviewQueueBack') : t('reviewCleanups') + ' (' + outstandingRepairs + ')'}
            </button>}
            <button type="button" className="review-link queue-refresh" aria-label={t('reviewRefresh')} title={t('reviewRefresh')} onClick={() => void refresh()}><RefreshCw size={17} /></button>
          </div>
          {!hasLoaded && !refreshError && <p className="muted queue-loading" role="status">{t('queueLoading')}</p>}
          {refreshError && <div className="queue-refresh-error" role="alert">
            <strong>{t('reviewQueueStale')}</strong>
            {lastUpdated && <time dateTime={lastUpdated.toISOString()}>{t('reviewUpdated')} · {lastUpdated.toLocaleTimeString()}</time>}
            <details><summary>{t('reviewErrorDetail')}</summary>{refreshError.slice(0, 320)}</details>
          </div>}
          {loadError && <p className="error" role="alert">{loadError}</p>}
          {feedback && <p className="review-queue-feedback" role="status">{feedback}</p>}
          {repairs.map(job => <div className="review-cleanup" key={job.id}>
            <span>{batchName(job, t)}{job.generation_group_index ? ' · ' + job.generation_group_index : ''}</span>
            <p>{t('reviewRepairHint')}</p>
            <button type="button" className="secondary" onClick={() => retryCleanup(job)} disabled={Boolean(repairing)}>{t('reviewRepair')}</button>
          </div>)}
          {!repairsOnly && hasLoaded && hasQueueContent && queueStatusItems.length > 0 && (
            <ul className="queue-summary generation-queue-persistent-counts">
              {queueStatusItems.map(item => (
                <li key={item.key} className={`queue-status-${item.key}`}>
                  <b>{item.count}</b> {item.label.toLocaleLowerCase()}
                </li>
              ))}
            </ul>
          )}
          {hasLoaded && (offset > 0 || jobTotal > QUEUE_PAGE_SIZE) && (
            <div className="queue-window">
              <button type="button" className="queue-load-newer" onClick={() => void goToPage(Math.max(0, offset - QUEUE_PAGE_SIZE))}
                disabled={loadingOlder || !offset}>{t('reviewLater')}</button>
              <p className="muted queue-window-note" aria-live="polite">{offset + 1}–{Math.min(offset + QUEUE_PAGE_SIZE, jobTotal)} / {jobTotal}</p>
              <button type="button" className="queue-load-older" onClick={() => void goToPage(offset + QUEUE_PAGE_SIZE)}
                disabled={loadingOlder || offset + QUEUE_PAGE_SIZE >= jobTotal}>{t('reviewEarlier')}</button>
            </div>
          )}
          {!repairsOnly && hasLoaded && pendingOnly && !jobs.length && !refreshError && <p className="review-queue-empty">{t('reviewQueueClear')}</p>}
          {!repairsOnly && hasLoaded && !pendingOnly && !hasQueueContent && !loadError && !refreshError && (
            <div className="generation-queue-empty">
              <span className="generation-queue-empty-icon" aria-hidden="true"><ListTodo size={22} /></span>
              <strong>{t('noGenerationActivity')}</strong>
              <p>{t('generationActivityHelp')}</p>
            </div>
          )}
          {!repairsOnly && pausedProviderQueues.map(({ state, seconds }) => (
             <section className="generation-provider-pause queue" key={state.provider} aria-label={`${state.provider}: ${t('queueProviderPaused')} ${state.paused_until || ''}`}>
              <strong>{t('queueProviderPaused')}</strong>
              <span aria-hidden="true">{t('queueRateLimitedResume').replace('${seconds}', String(seconds))}</span>
               {state.paused_until && <time className="sr-only" dateTime={state.paused_until}>{t('pausedUntil').replace('${time}', state.paused_until)}</time>}
            </section>
          ))}
          {!repairsOnly && (open || hasOpened.current) && generationBatchCards.length > 0 && (
            <section className="generation-queue-section generation-set-section">
              <h3 className={groupedJobIds.size === jobs.length ? 'sr-only' : undefined}>{t('queueGenerationSets')}</h3>
              {generationBatchCards.map(group => {
                const set = generationSets.find(candidate => candidate.generation_group_id === group.generationGroupId);
                const summary = generationQueueBatchCounts(group, set);
                const prompt = batchName(group.jobs[0], t);
                const stamp = set?.created_at || group.jobs[0]?.created_at;
                const created = stamp && new Date(stamp);
                const time = created && Number.isFinite(created.getTime()) ? created.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
                const last = lastReviewPosition(group.generationGroupId);
                return (
                  <article className="generation-set-card generation-queue-batch-card" key={group.generationGroupId} data-queue-group={group.generationGroupId}>
                    <div className="generation-set-progress-head">
                      <strong>{prompt}</strong>
                      <span>{imageCount(summary.total, t)}</span>
                    </div>
                    <div className="queue-batch-date">
                      <time dateTime={stamp}>{time}</time>
                      {last && <span>{t('reviewPosition')} · {last} / {summary.total}</span>}
                    </div>
                    {group.previews.length > 0 ? (
                      <div className="generation-queue-batch-previews" aria-label={`${group.previews.length}${group.previewOverflow ? ` +${group.previewOverflow}` : ''} ${t('result')}`}>
                        {open
                          ? group.previews.map(job => <button type="button" key={job.id + job.result_path}
                            className="queue-batch-preview" data-preview-index={job.generation_group_index}
                            onClick={event => void openGenerationSet(group, event.currentTarget, job.generation_group_index || undefined)}
                            aria-label={`${prompt} · ${t('reviewImage')} ${job.generation_group_index} · ${statusLabel(job, t)}`}>
                            <img data-queue-src={jobResultUrl(job)} alt="" loading="lazy" decoding="async" />
                            <span className="review-index">{job.generation_group_index}</span>
                          </button>)
                          : <span className="generation-queue-batch-preview-closed">{group.previews.length}</span>}
                        {group.previewOverflow > 0 && <span className="generation-queue-batch-overflow">+{group.previewOverflow}</span>}
                      </div>
                    ) : summary.discarded === summary.total ? null : <div className="generation-queue-batch-placeholder" role="img" aria-label={t('noImage')} title={t('noImage')}><ImageOff size={17} aria-hidden="true" /></div>}
                    <p className="generation-queue-batch-counts">
                      {summary.active > 0 && <span>{summary.active} {t('queueInProgress').toLowerCase()}</span>}
                      {summary.waitingReview > 0 && <span>{summary.waitingReview} {t('reviewUnsaved').toLowerCase()}</span>}
                      {summary.accepted > 0 && <span>{summary.accepted} {t('queueSaved').toLowerCase()}</span>}
                      {summary.discarded > 0 && <span>{summary.discarded} {t('queueDiscarded').toLowerCase()}</span>}
                      {summary.failed > 0 && <span>{summary.failed} {t('queueFailed').toLowerCase()}</span>}
                      {summary.cancelled > 0 && <span>{summary.cancelled} {t('queueCancelled').toLowerCase()}</span>}
                    </p>
                    <div className="generation-set-actions">
                      <button
                        type="button"
                        className="generation-open-set"
                        aria-label={`${t('queueOpenBatch')} · ${prompt} · ${time} · ${summary.waitingReview} ${t('reviewUnsaved')}`}
                        onClick={event => void openGenerationSet(group, event.currentTarget)}
                        disabled={openingSetId === group.generationGroupId}
                      >{t('queueOpenBatch')}</button>
                      {summary.waitingReview > 0 && <button type="button" className="review-link queue-batch-select"
                        aria-label={t('reviewSelect') + ' · ' + prompt} disabled={Boolean(openingSetId)}
                        onClick={event => void openGenerationSet(group, event.currentTarget, undefined, true)}>{t('reviewSelect')}</button>}
                      {set && cancellableImages(set) > 0 && (
                        <button
                          type="button"
                          className="generation-cancel-remaining"
                          onClick={() => cancelRemainingGenerationSet(set).catch(() => undefined)}
                          disabled={cancelSetBusyIds.has(set.generation_group_id)}
                        >{set.provider === IMAGE_API ? `${t('reviewQueuedOnly')} (${cancellableImages(set)})`
                          : t('queueCancelRemaining').replace('${remaining}', String(cancellableImages(set)))}</button>
                      )}
                    </div>
                    <AttemptHistory jobs={group.jobs} t={t} />
                  </article>
                );
              })}
            </section>
          )}
          {!repairsOnly && (open || hasOpened.current) && visibleSections.map(section => (
            <section className="generation-queue-section" key={section.key}>
              <h3>{section.title}</h3>
              {section.jobs.map(job => (
                section.key === 'failed' && job.status === 'failed' ? renderFailedJob(job) : section.key === 'ready' && job.status === 'succeeded' ? (
                  <article
                    key={job.id}
                    className="generation-queue-result generation-history-item status-succeeded"
                  >
                    <button
                      type="button"
                      className="generation-queue-result-main"
                      onClick={event => visitJob(job, event.currentTarget)}
                      aria-label={`${statusLabel(job, t, referencedJobIds.has(job.id))} ${t('result')}, ${jobAspectRatio(job, t)}, ${generationQualityInfo(job, t).detail}, ${jobModel(job)}`}
                    >
                      <span className="generation-history-media">
                        {open && jobResultUrl(job) ? (
                          <img
                            key={jobResultUrl(job)}
                            data-queue-src={jobResultUrl(job)}
                            style={{ aspectRatio: job.result_width && job.result_height ? 'auto ' + job.result_width + '/' + job.result_height : 'auto 1' }}
                            alt=""
                            width={job.result_width || undefined}
                            height={job.result_height || undefined}
                            loading="lazy"
                            decoding="async"
                          />
                        ) : (
                          <span className="generation-history-placeholder">{statusLabel(job, t, referencedJobIds.has(job.id))}</span>
                        )}
                      </span>
                      <span className="generation-history-status-grid" aria-hidden="true">
                        <span className="generation-history-cell"><b>{t('queueAspectRatio')}</b><em>{jobAspectRatio(job, t)}</em></span>
                        <HistoryQuality job={job} t={t} />
                        <span className="generation-history-cell"><b>{t('queueModel')}</b><em>{jobModel(job)}</em></span>
                        <span className="generation-history-cell"><b>{t('queueStatus')}</b><em>{statusLabel(job, t, referencedJobIds.has(job.id))}</em></span>
                      </span>
                    </button>
                    <span className="generation-queue-preview-actions">
                      <button type="button" className="generation-queue-quick-expand" onClick={event => visitJob(job, event.currentTarget)} aria-label={t('queueExpandResult')} title={t('queueExpandResult')}>
                        <Maximize2 size={15} aria-hidden="true" />
                      </button>
                      {canDiscardTransientResult(job) && (
                        <button
                          type="button"
                          className="generation-queue-quick-discard"
                          onClick={() => discardJob(job)}
                          disabled={Boolean(discardSelection) || isDraftReference(job)}
                          aria-label={t(isDraftReference(job) ? 'draftReferenceLocked' : 'queueDiscardResult')}
                          title={t(isDraftReference(job) ? 'draftReferenceLocked' : 'queueDiscardResult')}
                        >
                          <Trash2 size={15} aria-hidden="true" />
                        </button>
                      )}
                    </span>
                  </article>
                ) : (
                  <article
                    key={job.id}
                    className={`generation-queue-row status-${job.status}`}
                  >
                    <button
                      type="button"
                      className="generation-queue-row-main"
                      onClick={event => visitJob(job, event.currentTarget)}
                      disabled={!canOpenJob(job)}
                    >
                      {statusIcon(job)}
                      <span>{job.edited_prompt_text || job.prompt_text}</span>
                    </button>
                    <span className="generation-queue-row-actions">
                      <b>{statusLabel(job, t, referencedJobIds.has(job.id))}</b>
                       {isStaleRunningJob(job) && <em className="generation-stale-copy">{t('generationStalled')}</em>}
                      {isActive(job) && (
                        <em className="generation-cancel-copy">
                          {job.status === 'running' ? t(isApiJob(job) ? 'imageApiPending' : 'queueRunningCancelNote') : t('queueQueuedCancelNote')}
                        </em>
                      )}
                      {isActive(job) && (!isApiJob(job) || job.status === 'queued') && (
                        <button
                          type="button"
                          className="generation-queue-cancel"
                          onClick={event => {
                            event.stopPropagation();
                            cancelJob(job).catch(() => undefined);
                          }}
                          disabled={cancelBusyIds.has(job.id)}
                        >{job.status === 'running' ? t('queueStopSaving') : t('cancel')}</button>
                      )}
                      {isStaleRunningJob(job) && (
                        <button
                          type="button"
                          className="generation-queue-cancel"
                          onClick={event => {
                            event.stopPropagation();
                            markFailedJob(job).catch(() => undefined);
                          }}
                          disabled={markFailedBusyIds.has(job.id)}
                          aria-label={t('queueMarkFailed')}
                          title={t('queueMarkFailed')}
                        >{t('queueMarkFailed')}</button>
                      )}
                      {canRetryFailedJob(job) && (
                        <button
                          type="button"
                          className="generation-queue-cancel"
                          onClick={event => {
                            event.stopPropagation();
                            retryJob(job).catch(() => undefined);
                          }}
                          disabled={retryBusyIds.has(job.id)}
                          aria-label={t('queueRetryFailed')}
                          title={t('queueRetryFailed')}
                        >{t('queueRetry')}</button>
                      )}
                      {job.status === 'failed' && retriedByJobId(job) && <em>{t('queueRetried')}</em>}
                    </span>
                  </article>
                )
              ))}
            </section>
          ))}
          {open && discardSelection && <DiscardDialog t={t} selection={discardSelection} isLocked={isLocked}
            onUpdate={updateDiscarded} onClose={() => setDiscardSelection(undefined)} />}
        </aside>
    </>
  );
  return (
    <>
      {trigger}
      {typeof document === 'undefined' ? queueLayer : createPortal(queueLayer, document.body)}
    </>
  );
}
