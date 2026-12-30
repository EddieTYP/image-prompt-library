import type { GenerationJobCreate, GenerationJobRecord, GenerationJobSetRecord, GenerationProviderStatus, GenerationSetCount } from '../types';
import { prepareGenerationRequest } from '../utils/generationSubmission';
import type { Translator } from '../utils/i18n';

export const IMAGE_API = 'openai_images_api';
export const IMAGE_API_MODELS = ['gpt-image-2.6-sunburst', 'gpt-image-2.6-flare'] as const;
export const API_LEVELS = ['auto', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export const API_ENABLED = import.meta.env.VITE_DEMO_MODE !== 'true';
const SESSION = '/api/generation-providers/openai-images/session';
const SEND = '/api/generation-jobs/openai-images';

// Keep only the local capability in this tab, never in a draft, URL or web storage.
let session = '';
let fromHost = false;
let deadline = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
let stopWatching: (() => void) | undefined;
const listeners = new Set<() => void>();
export function subscribeImageApi(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function imageApiReady() {
  return Boolean(session && Date.now() < deadline);
}

export function usesSavedKey() {
  return imageApiReady() && fromHost;
}

function setSession(value = '', seconds = 0, saved = false) {
  fromHost = saved;
  clearTimeout(timer);
  stopWatching?.();
  stopWatching = value ? watchImageKey(checkImageSession) : undefined;
  session = value;
  deadline = Date.now() + seconds * 1000;
  if (value) timer = setTimeout(() => setSession(), seconds * 1000);
  listeners.forEach(listener => listener());
}

export function imageApiProvider(ready: boolean): GenerationProviderStatus {
  return {
    provider: IMAGE_API, display_name: 'OpenAI API', optional: true, configured: ready,
    authenticated: ready, available: ready, state: ready ? 'available' : 'not_connected',
    can_generate: ready, max_input_images: 4, default_image_model: IMAGE_API_MODELS[0],
    features: { text_to_image: true, text_reference_to_image: true, image_edit: true, title_suggestion: false },
  };
}

function local(url: string, init: RequestInit) {
  if (!API_ENABLED || !['127.0.0.1', 'localhost', '[::1]'].includes(window.location.hostname)) {
    return Promise.reject(new Error('Local app required'));
  }
  return fetch(url, { ...init, mode: 'same-origin', redirect: 'error', cache: 'no-store' });
}

export type ImageKeyState = {
  local: boolean;
  persistence?: 'windows' | 'macos' | 'linux' | 'error' | 'unavailable';
  corrupt?: boolean;
  saved?: boolean;
  revision?: string;
};

export async function imageKeyState(signal: AbortSignal): Promise<ImageKeyState> {
  const response = await local(SESSION + '/availability', { method: 'POST', signal });
  if (!response.ok) return { local: false };
  const state = await response.json();
  if (state.local !== true) return { local: false };
  if (['windows', 'macos', 'linux'].includes(state.persistence) && typeof state.saved === 'boolean' &&
      typeof state.revision === 'string' && /^[a-f0-9]{32}$/.test(state.revision)) {
    return {
      local: true, persistence: state.persistence, revision: state.revision,
      saved: state.saved, corrupt: state.corrupt === true,
    };
  }
  return { local: true, persistence: state.persistence === 'error' ? 'error' : 'unavailable' };
}

// This is an invalidation signal only. The server always checks the actual
// credential again before sending, even in tabs that miss the signal.
const changed = 'ipl-image-key-changed';
function notifyKeyChange() {
  window.dispatchEvent(new Event(changed));
  try {
    const channel = new BroadcastChannel(changed);
    channel.postMessage('changed');
    channel.close();
  } catch { /* Recheck on focus in browsers without BroadcastChannel. */ }
}

export function watchImageKey(listener: () => void) {
  let channel: BroadcastChannel | undefined;
  try {
    channel = new BroadcastChannel(changed);
    channel.onmessage = listener;
  } catch { /* The focus check remains available. */ }
  window.addEventListener(changed, listener);
  window.addEventListener('focus', listener);
  return () => {
    channel?.close();
    window.removeEventListener(changed, listener);
    window.removeEventListener('focus', listener);
  };
}

export async function checkImageSession() {
  const token = session;
  if (!token) return;
  try {
    const response = await local(SESSION + '/status', { method: 'POST', headers: { Authorization: 'Bearer ' + token } });
    if ([401, 403].includes(response.status) && session === token) setSession();
  } catch {
    // A temporary local disconnect is not evidence the key was revoked.
  }
}

export async function connectImages(
  key: string, signal: AbortSignal, operation: 'temporary' | 'restore' | 'save', revision?: string,
) {
  if (operation !== 'restore' && !/^sk-[A-Za-z0-9_-]{16,512}$/.test(key)) return false;
  if (operation !== 'temporary' && !revision) throw new Error('Refresh key status');
  const response = await local(operation === 'temporary' ? SESSION : SESSION + '/' + operation, {
    method: 'POST', signal,
    headers: {
      ...(operation !== 'restore' ? { Authorization: 'Bearer ' + key } : {}),
      ...(revision ? { 'X-Image-Key-Revision': revision } : {}),
    },
  });
  if (response.status === 400) return false;
  if (!response.ok) throw Object.assign(new Error('Failed to set project key'), { status: response.status });
  const { token, expires_in: seconds } = await response.json();
  if (typeof token !== 'string' || !token || !Number.isInteger(seconds) || seconds <= 0) throw new Error('Invalid session');
  const previous = session;
  if (!signal.aborted) setSession(token, seconds, operation !== 'temporary');
  const revoke = signal.aborted ? token : previous;
  if (revoke && revoke !== session) {
    void local(SESSION, { method: 'DELETE', headers: { Authorization: 'Bearer ' + revoke } }).catch(() => undefined);
  }
  if (operation === 'save') notifyKeyChange();
  return true;
}

export async function forgetImageKey(revision: string) {
  const response = await local(SESSION + '/forget', {
    method: 'POST', headers: { 'X-Image-Key-Revision': revision },
  });
  if (!response.ok) throw Object.assign(new Error('Cannot remove key'), { status: response.status });
  notifyKeyChange();
  await checkImageSession();
}

export async function disconnectImages() {
  if (!session) return;
  const token = session;
  const response = await local(SESSION, { method: 'DELETE', headers: { Authorization: 'Bearer ' + token } });
  if (!response.ok) throw new Error('Failed to disconnect');
  if (session === token) setSession();
}

export function apiCallLimit(job: GenerationJobCreate, count: number) {
  const edit = job.parameters?.image_edit as { mode?: string; notes?: { kind: string }[] } | undefined;
  return edit?.mode === 'notes' && edit.notes?.some(note => note.kind === 'pin') ? count * 2 : count;
}

export function isApiJob(job?: GenerationJobCreate | null) {
  return job?.provider === IMAGE_API;
}

export function cancellableImages(set: GenerationJobSetRecord) {
  return set.provider === IMAGE_API || set.jobs.some(isApiJob) ? set.queued : set.remaining;
}

export function imageApiError(error: unknown, t: Translator) {
  const status = (error as { status?: number })?.status;
  if (status === 401) return t('imageApiReconnect');
  if (status === 403) return t('imageApiLocal');
  if (status === 410) return t('imageApiReceiptMissing');
  if (status === 413 || (status === 409 && (error as { conflict?: string }).conflict === 'generation-upload-limit')) {
    return t('imageApiUploadLimit');
  }
  return status && status >= 400 && status < 500 ? t('imageApiRejected') : t('imageApiUncertain');
}

// Prepare the billing or lookup dialog. Lost responses reuse the
// original durable creation receipt. Neither the key nor its capability is hashed.
export function prepareImageRequest(job: GenerationJobCreate, count: GenerationSetCount) {
  const token = session;
  const limit = apiCallLimit(job, count);
  const endpoint = count === 1 ? SEND : SEND + '/sets';
  const payload = count === 1 ? job : { job, count };
  const receipt = prepareGenerationRequest(endpoint, payload);
  const send = async (signal?: AbortSignal): Promise<GenerationJobRecord | GenerationJobSetRecord> => {
    if (!isApiJob(job) || !imageApiReady() || session !== token) throw Object.assign(new Error('Reconnect'), { status: 401 });
    return receipt.submit(async (id, recovering) => {
      const response = await local(endpoint, {
        method: 'POST', signal, body: JSON.stringify(payload),
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json',
          'Idempotency-Key': id, 'X-Confirm-Image-Requests': String(limit),
          ...(recovering ? { 'X-Recover-Image-Request': 'only' } : {}) },
      });
      if ([401, 403].includes(response.status) && session === token) setSession();
      if (!response.ok) throw Object.assign(new Error('API submission failed'), {
        status: response.status, conflict: response.headers.get('X-Library-Conflict'),
        releaseReceipt: response.status === 410 || (!recovering && [400, 401, 403, 404, 409, 411, 413, 422].includes(response.status)),
      });
      return response.json();
    });
  };
  return { send, recovering: receipt.recovering, saved: usesSavedKey() };
}
