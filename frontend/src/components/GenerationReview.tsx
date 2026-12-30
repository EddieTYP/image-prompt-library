import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Check, Clock3, Link2, RotateCcw, Trash2, X, XCircle } from 'lucide-react';
import { api, mediaUrl } from '../api/client';
import { generationFailure } from '../utils/generationFailures';
import type { GenerationJobRecord as Job } from '../types';
import type { Translator } from '../utils/i18n';
import { cleanupPending, discardEligible, sameDiscardResult, imageCount } from '../utils/generationReview';

function reviewStatus(job: Job | undefined, t: Translator) {
  switch (job?.status) {
    case 'accepted': return t('queueSaved');
    case 'discarded': return t('queueDiscarded');
    case 'failed': return t('queueFailed');
    case 'cancelled': return t('queueCancelled');
    case 'running': return t('queueRunning');
    case 'succeeded': return t('reviewUnsaved');
    default: return t('queueQueued');
  }
}

function Thumb({ job, index, marked, locked }: { job?: Job; index: number; marked?: boolean; locked?: boolean }) {
  const image = job?.result_path && ['succeeded', 'accepted'].includes(job.status) ? job.result_path : undefined;
  const Icon = marked ? Trash2 : locked ? Link2 : job?.status === 'accepted' ? Check : job?.status === 'failed'
    ? XCircle : job?.status === 'discarded' || job?.status === 'cancelled' ? X : !image ? Clock3
    : job?.metadata?.retry_of_generation_job_id ? RotateCcw : undefined;
  return <>
    {image && <img src={mediaUrl(image)} alt="" decoding="async" />}
    <span className="review-index" aria-hidden="true">{index}</span>
    {Icon && <span className="review-symbol" aria-hidden="true"><Icon size={14} /></span>}
  </>;
}

export function ReviewStrip({ t, slots, current, marks, locked, onVisit }: {
  t: Translator; slots: (Job | undefined)[]; current?: string; marks: string[];
  locked: (job: Job) => boolean; onVisit: (job: Job) => void;
}) {
  const strip = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const row = strip.current;
    const selected = row?.querySelector<HTMLElement>('[aria-current="true"]');
    if (!row || !selected) return;
    if (row.contains(document.activeElement)) selected.focus({ preventScroll: true });
    const target = selected.getBoundingClientRect();
    const bounds = row.getBoundingClientRect();
    if (target.left < bounds.left + 4 || target.right > bounds.right - 4) {
      row.scrollLeft += target.left + target.width / 2 - bounds.left - bounds.width / 2;
    }
  }, [current, slots.length]);
  return <div ref={strip} className="review-strip" role="group" aria-label={t('reviewBatchImages')}>
    {slots.map((job, i) => {
      const marked = job && marks.includes(job.id);
      const protectedImage = job && locked(job);
      const label = [t('reviewImage') + ' ' + (i + 1), reviewStatus(job, t), protectedImage && t('reviewLocked'),
        marked && t('reviewMark'), job?.metadata?.retry_of_generation_job_id && t('reviewNewAttempt')].filter(Boolean).join(' · ');
      return <button type="button" key={i} className={`review-thumb${marked ? ' marked' : ''}`}
        aria-label={label} title={label} aria-current={job && job.id === current ? 'true' : undefined}
        disabled={!job} onClick={() => job && onVisit(job)}>
        <Thumb job={job} index={i + 1} marked={marked} locked={protectedImage} />
      </button>;
    })}
  </div>;
}

/** Read old attempts only on demand. Keep history separate from the active result. */
export function AttemptHistory({ jobs, t }: { jobs: Job[]; t: Translator }) {
  const [open, setOpen] = useState(false);
  const attempts = jobs.filter(job => typeof job.metadata?.retry_of_generation_job_id === 'string');
  if (!attempts.length) return null;
  return <div className="review-attempts">
    <button type="button" className="review-link" aria-expanded={open} onClick={() => setOpen(value => !value)}>
      <RotateCcw size={15} />{t('reviewAttempts')}
    </button>
    {open && attempts.map(job => <AttemptTrail key={job.id} job={job} t={t} />)}
  </div>;
}

function AttemptTrail({ job, t }: { job: Job; t: Translator }) {
  const [rows, setRows] = useState<Job[]>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const trail = useRef<HTMLElement>(null);
  const restoreFocus = useRef(false);
  const child = rows.at(-1) || job;
  const parentId = child.metadata?.retry_of_generation_job_id;
  const hasParent = typeof parentId === 'string' && /^[a-zA-Z0-9_-]+$/.test(parentId)
    && parentId !== job.id && !rows.some(row => row.id === parentId);

  useEffect(() => {
    if (!loading || !hasParent) return;
    const controller = new AbortController();
    api.generationJob(parentId, controller.signal).then(parent => {
      if (controller.signal.aborted) return;
      if (parent.id !== parentId || parent.metadata?.retried_by_generation_job_id !== child.id ||
          parent.provider !== job.provider || parent.source_item_id !== job.source_item_id ||
          (parent.generation_group_id && (parent.generation_group_id !== job.generation_group_id ||
            parent.generation_group_index !== job.generation_group_index)) ||
          !['discarded', 'failed'].includes(parent.status)) throw new Error('Unrelated attempt');
      restoreFocus.current = document.activeElement === trail.current?.querySelector('button');
      setRows(current => [...current, parent]);
      setLoading(false);
    }).catch(() => {
      if (controller.signal.aborted) return;
      setFailed(true);
      setLoading(false);
    });
    return () => controller.abort();
  }, [loading, hasParent, child.id, parentId, job.provider, job.source_item_id,
    job.generation_group_id, job.generation_group_index]);

  useLayoutEffect(() => {
    if (restoreFocus.current && !hasParent) trail.current?.focus();
    restoreFocus.current = false;
  }, [hasParent, rows]);

  return <section className="review-attempt-trail" aria-live="polite" aria-label={t('reviewAttempts')} ref={trail} tabIndex={-1}>
    {job.generation_group_index && <b>{t('reviewImage')} {job.generation_group_index}</b>}
    {rows.map(row => <div key={row.id}>
      <time dateTime={row.created_at}>{new Date(row.created_at).toLocaleString()}</time>
      <span>{row.status === 'failed' ? generationFailure(row, t).title : t('queueDiscarded')}</span>
      {row.status === 'failed' && row.error && <details>
        <summary>{t('providerDetails')}</summary>
        <small>{row.error}</small>
      </details>}
    </div>)}
    {(failed || (!rows.length && !hasParent)) && <span>{t('reviewAttemptUnavailable')}</span>}
    {hasParent && <button type="button" className="review-link" aria-disabled={loading}
      onClick={() => { if (loading) return; setFailed(false); setLoading(true); }}>
      {t(loading ? 'loading' : failed ? 'reviewRefresh' : 'reviewEarlierAttempt')}
    </button>}
  </section>;
}

// A lost response or cleanup completed by another tab should not result in
// another failure banner. Re-read the same job, never request a new image.
export async function retryFileCleanup(id: string) {
  try {
    return await api.discardGenerationJob(id);
  } catch (error) {
    const job = await api.generationJob(id);
    if (job.id === id && job.status === 'discarded' && !cleanupPending(job)) return job;
    throw error;
  }
}

export interface DiscardSelection {
  jobs: Job[];
  selected: string[];
  confirm?: boolean;
}

export type DiscardOutcome = { updated: Job[]; remaining: string[]; repair: boolean; summary: string };

/** Keep the set of candidates frozen from opening, even if polling finishes another image. */
export function DiscardDialog({ t, selection, isLocked, onClose, onUpdate }: {
  t: Translator; selection: DiscardSelection; isLocked: (job: Job) => boolean;
  onClose: () => void; onUpdate: (outcome: DiscardOutcome) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const submitting = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [jobs, setJobs] = useState(selection.jobs);
  const [ids, setIds] = useState(selection.selected);
  const [confirm, setConfirm] = useState(Boolean(selection.confirm));
  const [armed, setArmed] = useState(false);
  const [error, setError] = useState('');
  useLayoutEffect(() => {
    // The second tap of a double tap must never confirm a destructive action.
    setArmed(false);
    if (!confirm) return;
    const timer = window.setTimeout(() => setArmed(true), 400);
    return () => window.clearTimeout(timer);
  }, [confirm, error]);
  // A retry applies only to the remaining IDs. Keep totals for the full selection.
  const totals = useRef({ discarded: 0, skipped: 0, repair: false });
  const available = jobs.filter(job => discardEligible(job) && !isLocked(job));
  const selected = available.filter(job => ids.includes(job.id));
  const visible = confirm ? selected : jobs;
  useLayoutEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => {
      submitting.current?.abort();
      node.close();
    };
  }, []);
  useLayoutEffect(() => {
    const node = dialog.current;
    if (!node) return;
    node.scrollTop = 0;
    node.querySelector<HTMLButtonElement>('.review-dialog-cancel')?.focus({ preventScroll: true });
  }, [confirm, error]);

  const submit = async () => {
    if (!selected.length || submitting.current) return;
    if (!confirm) { setConfirm(true); setError(''); return; }
    if (!armed) return;
    const controller = new AbortController();
    submitting.current = controller;
    // Stop the whole selection on a stalled request. An earlier POST may
    // already have committed, so do not automatically submit any more jobs.
    const timer = window.setTimeout(() => controller.abort(), 30_000);
    setBusy(true);
    setError('');
    const updated: Job[] = [];
    const remaining: string[] = [];
    const counts = totals.current;
    try {
      for (const original of selected) {
        if (!dialog.current?.open) return;
        if (controller.signal.aborted) {
          remaining.push(original.id);
          continue;
        }
        // Re-read identity and eligibility. Never replace a selected result
        // with a new attempt in the same slot, or replay a destructive POST.
        let sent = false;
        try {
          const current = await api.generationJob(original.id, controller.signal);
          if (!sameDiscardResult(original, current) || isLocked(current)) {
            updated.push(current);
            counts.skipped++;
            continue;
          }
          controller.signal.throwIfAborted();
          sent = true;
          updated.push(await api.discardGenerationJob(current.id, original, controller.signal));
          counts.discarded++;
        } catch (error) {
          // A file lock can fail *after* discard committed. Show cleanup,
          // not a live result and never a second generation request.
          if (!dialog.current?.open) return;
          const check = new AbortController();
          const readTimer = window.setTimeout(() => check.abort(), 5_000);
          const latest = await api.generationJob(original.id, check.signal).catch(() => undefined)
            .finally(() => window.clearTimeout(readTimer));
          if (latest) updated.push(latest);
          if ((error as { conflict?: string })?.conflict === 'generation-selection-changed') counts.skipped++;
          else if (!latest || sameDiscardResult(original, latest)) remaining.push(original.id);
          else if (!sent || latest.status !== 'discarded') counts.skipped++;
          else counts.discarded++;
        }
      }
      if (!dialog.current?.open) return;
      counts.repair ||= updated.some(cleanupPending);
      const summary = [
        counts.discarded && counts.discarded + ' ' + t('reviewDiscarded'),
        counts.skipped && counts.skipped + ' ' + t('reviewSkipped'),
        remaining.length && remaining.length + ' ' + t(controller.signal.aborted ? 'reviewUnconfirmed' : 'queueFailed'),
        counts.repair && t('reviewRepairHint'),
      ].filter(Boolean).join(' · ');
      onUpdate({ updated, remaining, repair: counts.repair, summary });
      if (remaining.length) {
        setJobs(current => current.filter(job => remaining.includes(job.id)));
        setIds(remaining);
        setError(summary + ' · ' + t(controller.signal.aborted ? 'reviewDiscardTimeout' : 'reviewPartial'));
      } else onClose();
    } finally {
      window.clearTimeout(timer);
      submitting.current = null;
      setBusy(false);
    }
  };
  return <dialog className="review-dialog" ref={dialog} aria-labelledby="review-dialog-title"
    onKeyDown={event => event.stopPropagation()} onClick={event => event.stopPropagation()}
    onCancel={event => { event.preventDefault(); if (!submitting.current) onClose(); }}>
    <header><h3 id="review-dialog-title">{t(confirm ? 'reviewDiscardTitle' : 'reviewSelect')}</h3>
      <button type="button" className="modal-icon-button review-dialog-cancel" aria-label={t('close')} disabled={busy} onClick={onClose}><X size={20} /></button>
    </header>
    <div className="review-selection-intro">
      <p>{t(confirm ? 'reviewDiscardBody' : 'reviewSelectHint')}</p>
      {!confirm && available.length > 0 && <button type="button" className="review-link" onClick={() =>
      setIds(selected.length === available.length ? [] : available.map(job => job.id))
      }>{t(selected.length === available.length ? 'reviewClear' : 'reviewAll')}</button>}
    </div>
    <div className="review-dialog-grid">
      {visible.map((job, i) => {
        const index = job.generation_group_index || i + 1;
        const unavailable = !available.includes(job);
        const label = t('reviewImage') + ' ' + index + ' · ' + (unavailable && isLocked(job) ? t('reviewLocked') : reviewStatus(job, t));
        const thumb = <Thumb job={job} index={index} locked={unavailable && isLocked(job)} />;
        return confirm ? <div className="review-thumb" key={job.id} role="img" aria-label={label}>{thumb}</div>
          : <button key={job.id} type="button" className="review-thumb" aria-label={label} title={label} disabled={unavailable}
            aria-pressed={selected.includes(job)} onClick={() => setIds(current => current.includes(job.id)
              ? current.filter(id => id !== job.id) : [...current, job.id])}>
            {thumb}{selected.includes(job) && <span className="review-symbol"><Check size={16} /></span>}
          </button>;
      })}
    </div>
    {!available.length && <p role="status">{t('reviewNone')}</p>}
    {error && <p role="alert">{error}</p>}
    <footer>
      {confirm && selection.jobs.length > 1 && !error
        ? <button type="button" className="secondary" disabled={busy} onClick={() => setConfirm(false)}>{t('reviewChange')}</button>
        : <button type="button" className="secondary" disabled={busy} onClick={onClose}>{t('cancel')}</button>}
      <button key={confirm ? 'discard' : 'continue'} type="button" className={confirm ? 'danger review-confirm' : 'primary review-check'}
        disabled={busy || !selected.length || (confirm && !armed)} onClick={() => void submit()}>
        {busy ? t('reviewWorking') : confirm ? t('discard') + ' ' + imageCount(selected.length, t) : t('reviewCheck') + ' (' + selected.length + ')'}
      </button>
    </footer>
  </dialog>;
}
