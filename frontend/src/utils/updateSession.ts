import type { AppUpdateProgress } from '../types';

export interface PendingUpdate {
  id: string;
  target: string;
  from: string;
}

const key = 'ipl:pending-update';
const installedKey = 'ipl:installed-version';

export function reloadInstalled(version: string) {
  try {
    sessionStorage.setItem(installedKey, version);
  } catch {
    // Confirmation is optional when session storage is disabled.
  }
  window.location.reload();
}

export function confirmInstalled(version: string): boolean {
  try {
    const installed = sessionStorage.getItem(installedKey);
    sessionStorage.removeItem(installedKey);
    return !!installed && installed === version;
  } catch {
    return false;
  }
}

export function rememberUpdate(job?: PendingUpdate) {
  try {
    if (job) sessionStorage.setItem(key, JSON.stringify(job));
    else sessionStorage.removeItem(key);
  } catch {
    // Storage can be disabled. The open tab can still follow the restart.
  }
}

export function pendingUpdate(): PendingUpdate | undefined {
  try {
    const job = JSON.parse(sessionStorage.getItem(key) || 'null');
    if (job && /^[0-9a-f]{32}$/.test(job.id) && /^v\d+\.\d+\.\d+$/.test(job.target)
        && typeof job.from === 'string') return job;
  } catch {
    // A stale or unreadable entry must never trigger another POST.
  }
}

export type UpdateOutcome = 'complete' | 'recovered' | 'backup_failed' | 'failed' | 'busy' | 'unknown';

export function updateOutcome(pending: PendingUpdate, progress: AppUpdateProgress): UpdateOutcome | undefined {
  const { version, job } = progress;
  if (!job || job.id !== pending.id || job.target_version !== pending.target) return 'unknown';
  if (job.phase === 'complete') return version === pending.target ? 'complete' : 'unknown';
  if (job.phase === 'recovered' || job.phase === 'failed' || job.phase === 'backup_failed' || job.phase === 'busy') {
    return version === pending.from ? job.phase : 'unknown';
  }
  if (job.phase === 'recovery_required' || job.phase === 'interrupted') return 'unknown';
  return undefined;
}
