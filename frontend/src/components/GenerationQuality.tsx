import { useEffect, useState, type ReactNode } from 'react';
import { api } from '../api/client';
import type { GenerationJobRecord } from '../types';
import { generationQualityInfo } from '../utils/generationQuality';
import type { Translator } from '../utils/i18n';

type Props = { job: GenerationJobRecord; t: Translator };

export function ResultQuality({ job, t }: Props) {
  const info = generationQualityInfo(job, t);
  return (
    <div className="generation-result-quality" data-mismatch={info.mismatch} title={t('qualityExplanation')}>
      {info.detail}
    </div>
  );
}

export function HistoryQuality({ job, t }: Props) {
  const info = generationQualityInfo(job, t);
  return (
    <span className="generation-history-cell generation-history-quality" data-mismatch={info.mismatch} title={info.detail}>
      <b>{t('queueQuality')}</b><em>{info.short}</em>
    </span>
  );
}

export function useSavedResult(jobId?: string | null, imageId?: string) {
  const [job, setJob] = useState<GenerationJobRecord | null>();
  useEffect(() => {
    setJob(undefined);
    if (!jobId || !imageId) return;
    const controller = new AbortController();
    api.generationJob(jobId, controller.signal).then(record => {
      if (!controller.signal.aborted) {
        setJob(record.id === jobId && record.accepted_image_id === imageId ? record : null);
      }
    }).catch(() => {
      if (!controller.signal.aborted) setJob(null);
    });
    return () => controller.abort();
  }, [jobId, imageId]);
  return job && (job.id !== jobId || job.accepted_image_id !== imageId) ? undefined : job;
}

export function SavedResultQuality({ jobId, imageId, t }: { jobId: string; imageId: string; t: Translator }) {
  const job = useSavedResult(jobId, imageId);
  if (!job) return <span className="muted" role="status">{t('queueQuality')} · {t(job === null ? 'loadFailed' : 'loading')}</span>;
  return <ResultQuality job={job} t={t} />;
}

export function GenerationDetails({ jobId, imageId, t, children }: {
  jobId?: string | null; imageId?: string; t: Translator; children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <details className="generation-details" onToggle={event => setOpen(event.currentTarget.open)}>
      <summary tabIndex={0}>{t('generationDetails')}</summary>
      {open && jobId && imageId && <SavedResultQuality key={jobId + imageId} jobId={jobId} imageId={imageId} t={t} />}
      {children}
    </details>
  );
}
