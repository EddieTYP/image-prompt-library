import type { GenerationJobRecord, GenerationJobSetRecord } from '../types';
import type { Translator } from './i18n';
import { isActionableGenerationResult, type GenerationReviewSession } from './generationSiblings';

type Job = GenerationJobRecord;
const positions = new Map<string, number>();

/** Tab lifetime only. A slot stays the same when a retry replaces its job ID. */
export function rememberReviewPosition(job?: Job) {
  const group = job?.generation_group_id;
  if (!group || !job.generation_group_index) return;
  positions.delete(group);
  positions.set(group, job.generation_group_index);
  if (positions.size > 64) positions.delete(positions.keys().next().value!);
}

export function lastReviewPosition(group: string) {
  return positions.get(group);
}

export function reviewSlots(session: GenerationReviewSession, jobs: Job[]) {
  const byId = new Map(jobs.map(job => [job.id, job]));
  return session.slots.map(slot => {
    const job = slot.currentJobId && byId.get(slot.currentJobId);
    if (!job) return undefined;
    if (!job.result_path && job.status === 'accepted' && slot.resultPath) return { ...job, result_path: slot.resultPath };
    return job;
  });
}

export function progressForReview(set: GenerationJobSetRecord, session: GenerationReviewSession | undefined, jobs: Job[]) {
  if (!session || set.generation_group_id !== session.generationGroupId) return set;
  const current = reviewSlots(session, jobs);
  if (current.length !== set.total || current.some(job => !job)) return set;
  const counts = { queued: 0, running: 0, succeeded: 0, failed: 0, discarded: 0, cancelled: 0, accepted: 0 };
  for (const job of current) {
    if (!job || !Object.hasOwn(counts, job.status)) return set;
    counts[job.status as keyof typeof counts]++;
  }
  const remaining = counts.queued + counts.running;
  return { ...set, ...counts, remaining, completed: set.total - remaining };
}

export function discardEligible(job: Job) {
  return isActionableGenerationResult(job) && Boolean(job.result_path?.startsWith(`generation-results/${job.id}/`));
}

export function cleanupPending(job: Job) {
  return job.status === 'discarded' && job.metadata?.discard_repair_pending === true;
}

export function sameDiscardResult(original: Job, current: Job) {
  return original.id === current.id && original.result_path === current.result_path
    && original.result_sha256 === current.result_sha256 && discardEligible(current);
}

export function imageCount(count: number, t: Translator) {
  return count + ' ' + t(count === 1 ? 'reviewOneImage' : 'reviewImages');
}

export function batchName(job: Job | undefined, t: Translator) {
  const prompt = (job?.edited_prompt_text || job?.prompt_text || '').trim().replace(/\s+/g, ' ');
  const first = prompt.split(/(?:[。！？]|[.!?]\s)/u, 1)[0];
  const name = first.length >= 3 ? first : prompt;
  const chars = Array.from(name);
  return chars.length > 36 ? chars.slice(0, 35).join('') + '…' : name || t('queueGenerationSet');
}

export function cancellationMessage(before: GenerationJobSetRecord, after: GenerationJobSetRecord, t: Translator) {
  return t('reviewStopped') + ' · ' + imageCount(after.cancelled_now ?? Math.max(0, after.cancelled - before.cancelled), t);
}

export function referenceIndex(error: unknown) {
  const code = (error as { status?: number; conflict?: string })?.status === 409
    ? (error as { conflict?: string }).conflict : '';
  const match = /^generation-reference-([1-9]\d*)$/.exec(code || '');
  return match ? Number(match[1]) - 1 : undefined;
}

const uploadLimit = 30 * 1024 * 1024;
const apiFormats = ['image/png', 'image/jpeg', 'image/webp'];

export function fitsApiUploads(attachments: { dataUrl?: string; resultSha256?: string }[], additions: File[] = []) {
  let size = 0;
  for (const file of additions) {
    if (!apiFormats.includes(file.type)) return false;
    size += file.size;
  }
  for (const { dataUrl, resultSha256 } of attachments) {
    // A path-only original exceeded the draft limit or has a non-API format.
    if (resultSha256 && !dataUrl) return false;
    if (!dataUrl) continue;
    const comma = dataUrl.indexOf(',');
    if (!apiFormats.some(type => dataUrl.slice(0, comma) === 'data:' + type + ';base64')) return false;
    const padding = dataUrl.endsWith('==') ? 2 : dataUrl.endsWith('=') ? 1 : 0;
    size += (dataUrl.length - comma - 1) * 3 / 4 - padding;
  }
  return size <= uploadLimit;
}

export async function captureDraftImage(url: string, signal?: AbortSignal) {
  // Read the original, never the thumbnail. Keep it only in the tab until
  // submission, when the host validates its digest against the recorded job.
  const response = await fetch(url, { cache: 'no-store', signal });
  if (!response.ok) throw new Error('Missing image');
  const blob = await response.blob();
  signal?.throwIfAborted();
  if (!blob.size) throw new Error('Invalid reference');
  // A native job can still refer to an intact, recorded original by path.
  if (blob.size > uploadLimit) return undefined;
  // An older result can have a filename extension different from its contents.
  const prefix = String.fromCharCode(...new Uint8Array(await blob.slice(0, 12).arrayBuffer()));
  const mime = prefix.startsWith('\x89PNG\r\n\x1a\n') ? 'image/png'
    : prefix.startsWith('\xff\xd8\xff') ? 'image/jpeg'
    : prefix.startsWith('RIFF') && prefix.slice(8) === 'WEBP' ? 'image/webp'
    : prefix.startsWith('BM') ? 'image/bmp'
    : /^(GIF87a|GIF89a)/.test(prefix) ? 'image/gif' : '';
  if (!mime) return undefined;
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    signal?.throwIfAborted();
    const cancel = () => reader.abort();
    signal?.addEventListener('abort', cancel, { once: true });
    reader.onloadend = () => signal?.removeEventListener('abort', cancel);
    reader.onerror = reader.onabort = () => reject(new Error('Unreadable image'));
    reader.onload = () => resolve(String(reader.result));
    reader.readAsDataURL(blob.slice(0, blob.size, mime));
  });
}
