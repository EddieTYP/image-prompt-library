import { ArrowRight, ArrowUpRight, Check, CircleAlert, LoaderCircle, RefreshCw } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { api, isDemoMode } from '../api/client';
import { hasUnsavedChanges } from '../hooks/useUnsavedChanges';
import type { AppUpdateStatus } from '../types';
import { newRequestId } from '../utils/generationSubmission';
import type { Translator } from '../utils/i18n';
import { pendingUpdate, reloadInstalled, rememberUpdate, updateOutcome, type PendingUpdate, type UpdateOutcome } from '../utils/updateSession';

type Message = Parameters<Translator>[0];
const outcomes: Record<UpdateOutcome, Message> = {
  complete: 'updateInstalled', recovered: 'updateRecovered', backup_failed: 'updateBackupFailed',
  failed: 'updateUnchanged', busy: 'updateBusy', unknown: 'updateUnconfirmed',
};

export function AppUpdateSection({ t, active, status, refresh, onInstalled }: {
  t: Translator;
  active: boolean;
  status?: AppUpdateStatus;
  refresh: (force?: boolean) => Promise<AppUpdateStatus | undefined>;
  onInstalled: (version: string) => void;
}) {
  const [pending, setPending] = useState(() => isDemoMode ? undefined : pendingUpdate());
  const [timedOut, setTimedOut] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [checking, setChecking] = useState(false);
  const [sending, setSending] = useState(false);
  const [message, setMessage] = useState<Message>();
  const [waiting, setWaiting] = useState<string>();
  const [confirm, setConfirm] = useState(false);
  const submitted = useRef(false);
  const here = useRef(active);
  here.current = active;

  // The serving process actually exits. Keep the receipt through disconnects,
  // but never replay a submission or reload a tab with a draft.
  useEffect(() => {
    if (!pending || timedOut) return;
    let disposed = false;
    let next: number;
    let request: AbortController;
    let delay = 600;
    const started = Date.now();
    const deadline = started + 35 * 60_000;
    const poll = async () => {
      request = new AbortController();
      const timeout = window.setTimeout(() => request.abort(), 4500);
      try {
        const progress = await api.updateProgress(request.signal);
        const result = updateOutcome(pending, progress);
        if (disposed) return;
        setVerifying(progress.job?.id === pending.id && progress.job.phase === 'checking');
        // A reload while the POST is verifying the release may still see
        // the previous job, or no receipt yet. Never retry the POST.
        if (result && (result !== 'unknown' || Date.now() - started > 60_000)) {
          const health = await api.updateHealth(request.signal);
          if (!health.ok || health.version !== progress.version) throw new Error();
          if (disposed) return;
          rememberUpdate();
          setPending(undefined);
          setMessage(outcomes[result]);
          if (result === 'complete') {
            onInstalled(pending.target);
            if (here.current && !hasUnsavedChanges()) reloadInstalled(pending.target);
          } else void refresh();
          return;
        }
      } catch {
        // Connection refused, a draining server and trial 503s are expected.
      } finally {
        window.clearTimeout(timeout);
      }
      if (disposed) return;
      if (Date.now() >= deadline) setTimedOut(true);
      else next = window.setTimeout(poll, delay = Math.min(delay * 1.4, 4000));
    };
    next = window.setTimeout(poll, delay);
    return () => { disposed = true; request?.abort(); window.clearTimeout(next); };
  }, [pending, timedOut, refresh, onInstalled]);

  const begin = async (target: string, from: string, cancel = false) => {
    if (submitted.current || pending) return;
    submitted.current = true;
    setVerifying(false);
    setSending(true);
    setMessage(undefined);
    setConfirm(false);
    setWaiting(undefined);
    const job = { id: newRequestId().replaceAll('-', ''), target, from };
    rememberUpdate(job);
    try {
      const result = await api.startAppUpdate({
        request_id: job.id, target_version: target, cancel_active_generation_jobs: cancel,
      });
      if (result.status !== 'accepted' || result.job_id !== job.id || result.target_version !== target) {
        rememberUpdate();
        setMessage('updateUnconfirmed');
        return;
      }
      setPending(job);
    } catch (err) {
      // A lost response is ambiguous. Reconcile by ID against the host.
      const httpStatus = (err as { status?: number }).status;
      if (!httpStatus || httpStatus >= 500) {
        setPending(job);
        return;
      }
      rememberUpdate();
      const error = err instanceof Error ? err.message : '';
      if (error.includes('active_generation_jobs')) setConfirm(true);
      else if (error.includes('write_in_progress') || error.includes('update_in_progress')) setMessage('updateBusy');
      else if (error.includes('release_changed')) setMessage('updateChanged');
      else setMessage('updateInstallFailed');
      void refresh();
    } finally {
      submitted.current = false;
      setSending(false);
    }
  };

  // Wait only while this panel is open and only for the chosen release.
  useEffect(() => {
    if (!active) { setWaiting(undefined); setConfirm(false); return; }
    if (!waiting) return;
    let stopped = false;
    let timer: number;
    const check = async () => {
      const latest = await refresh();
      if (stopped) return;
      if (!latest || latest.error || latest.latest_version !== waiting || !latest.update_available || latest.update_capability !== 'in_app') {
        setWaiting(undefined);
        // The status line already reports a failed check. Only a successful
        // response can tell us that the selected release is no longer available.
        setMessage(latest && !latest.error ? 'updateChanged' : undefined);
      } else if (latest.active_generation_jobs.running || latest.active_generation_jobs.queued) {
        timer = window.setTimeout(check, 4000);
      } else void begin(waiting, latest.current_version);
    };
    timer = window.setTimeout(check, 1000);
    return () => { stopped = true; window.clearTimeout(timer); };
  }, [active, waiting, refresh]);

  const checkForUpdates = async () => {
    setChecking(true);
    setMessage(undefined);
    setConfirm(false);
    try { await refresh(true); } finally { setChecking(false); }
  };
  const target = status?.latest_version;
  const jobs = status?.active_generation_jobs;
  const available = status?.update_available && !!target;
  const installed = message === 'updateInstalled';
  const canCheck = !isDemoMode && status && status.update_capability !== 'source'
    && !waiting && !confirm && !pending && !sending && !installed;
  const versions = <div className="update-versions">
    <span>{pending?.from || status?.current_version}</span>
    <ArrowRight size={16} aria-hidden="true" />
    <strong>{pending?.target || target}</strong>
  </div>;
  return <section className="setting-group app-update-section" hidden={!active}>
    <div className="update-heading">
      <h3>{t('appUpdate')}</h3>
      {canCheck && <button type="button" className="update-check" onClick={checkForUpdates} disabled={checking}
        title={t('checkForUpdates')} aria-label={t(checking ? 'updateChecking' : 'checkForUpdates')}>
        <RefreshCw size={17} aria-hidden="true" className={checking ? 'update-spinner' : undefined} />
      </button>}
    </div>
    {pending || sending ? (
      <div className="update-card" role="status">
        {versions}
        <div className="update-feedback">
          {timedOut ? <CircleAlert size={17} aria-hidden="true" /> : <LoaderCircle size={17} aria-hidden="true" className="update-spinner" />}
          {t(timedOut ? 'updateUnconfirmed' : sending || verifying ? 'updateVerifying' : 'updateRestarting')}
        </div>
        {timedOut && <div className="provider-actions">
          <button className="secondary" onClick={() => setTimedOut(false)}>{t('updateReconnect')}</button>
          <button className="secondary" onClick={() => {
            rememberUpdate();
            setPending(undefined);
            setTimedOut(false);
            setMessage('updateUnconfirmed');
            void refresh();
          }}>{t('checkForUpdates')}</button>
        </div>}
      </div>
    ) : installed ? (
      <div className="update-card update-complete-card" role="status">
        <strong className="update-feedback"><Check size={18} aria-hidden="true" />{t('updateInstalled')} {status?.current_version}</strong>
        <p>{t('updateReloadHelp')}</p>
        <button className="primary" onClick={() => window.location.reload()}>{t('updateReload')}</button>
      </div>
    ) : <>
      {message && <p className="provider-message update-feedback" role="status"><CircleAlert size={17} aria-hidden="true" />{t(message)}</p>}
      {!status ? <p className="muted">{t('updateChecking')}</p>
        : status.error ? <p className="muted" role="status">{t('updateStatusFailed')}</p>
        : status.update_capability === 'source' ? <p className="muted">{t('updateSourceManaged')}</p>
        : !available ? <p className="muted">{t('upToDate')} <code>{status.current_version}</code></p>
        : <div className="update-card">
          <div className="update-release">
            {versions}
            {status.release_url && <a href={status.release_url} target="_blank" rel="noreferrer">
              {t('viewRelease')}<ArrowUpRight size={14} aria-hidden="true" />
            </a>}
          </div>
          {status.update_capability === 'local_only' ? <p className="muted">{t('updateOnHost')}</p>
            : status.update_capability !== 'in_app' ? <>
              <p className="muted">{t(status.update_reason === 'managed_release_required' ? 'updateCommandOnly' : 'updateCommandHelp')}</p>
              {status.update_command && <p className="update-command-hint"><code>{status.update_command}</code></p>}
            </> : waiting ? <div role="status">
              <p>{t('updateWaiting')}</p>
              <button className="secondary" onClick={() => { setWaiting(undefined); setConfirm(false); }}>{t('updateLater')}</button>
            </div> : confirm && jobs ? <div className="update-warning">
              <p>{t('updateActiveJobs').replace('${running}', String(jobs.running)).replace('${queued}', String(jobs.queued))}</p>
              <div className="provider-actions">
                <button className="primary" onClick={() => { setConfirm(false); setWaiting(target); }}>{t('updateWait')}</button>
                <button className="secondary" onClick={() => setConfirm(false)}>{t('updateLater')}</button>
                {!jobs.paid_running && <button className="danger" onClick={() => void begin(target, status.current_version, true)}>{t('cancelJobsAndUpdate')}</button>}
              </div>
            </div> : <>
              <p className="provider-help">{t('updateBackupHelp')}</p>
              <button className="primary" disabled={checking} onClick={() => jobs?.running || jobs?.queued
                ? setConfirm(true) : void begin(target, status.current_version)}>{t('updateAndRestart')}</button>
            </>}
        </div>}
    </>}
  </section>;
}
