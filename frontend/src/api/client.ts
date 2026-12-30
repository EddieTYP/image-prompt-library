import type { AppConfig, AppUpdateProgress, AppUpdateRequest, AppUpdateResult, AppUpdateStatus, CleanupPreview, ClusterRecord, CodexNativeAuthPollRequest, CodexNativeAuthPollResponse, CodexNativeAuthStart, GenerationJobAcceptAsNewItemPayload, GenerationJobAcceptResult, GenerationJobCreate, GenerationJobList, GenerationJobRecord, GenerationJobRetryResult, GenerationJobSetCreate, GenerationJobSetRecord, GenerationProviderStatus, GrokOAuthPollRequest, ItemBatchRequest, ItemBatchResult, ItemCreate, ItemDetail, ItemImageUpdate, ItemList, ItemSortMode, ItemSummary, ItemUpdate, ProviderDeviceAuthStart, TagRecord, TitleSuggestionProvider, TitleSuggestionRequest, TitleSuggestionResponse, UploadImageRole } from '../types';
import { DEFAULT_ITEM_SORT } from '../utils/searchSort';
import { newRequestId, submitGenerationRequest } from '../utils/generationSubmission';

// A pending File stays in the form after an interrupted upload. A deliberate
// second attachment receives a fresh ID, even when its contents are identical.
const pendingUploads = new WeakMap<File, { item: string; role: UploadImageRole; key: string }>();

async function uploadImage(id: string, file: File, role: UploadImageRole = 'result_image') {
  const previous = pendingUploads.get(file);
  const key = previous?.item === id && previous.role === role ? previous.key : newRequestId();
  pendingUploads.set(file, { item: id, role, key });
  const body = new FormData();
  body.set('file', file);
  body.set('role', role);
  const result = await json(`/api/items/${id}/images`, { method: 'POST', headers: { 'Idempotency-Key': key }, body });
  if (pendingUploads.get(file)?.key === key) pendingUploads.delete(file);
  return result;
}

const API = '';
const isDemoMode = import.meta.env.VITE_DEMO_MODE === 'true';
const DEMO_DATA_BASE = `${import.meta.env.BASE_URL || '/'}demo-data`.replace(/\/+/g, '/');

async function responseError(response: Response) {
  const body = await response.text();
  try {
    const payload = JSON.parse(body) as { detail?: unknown };
    if (typeof payload.detail === 'string' && payload.detail.trim()) return payload.detail;
  } catch {
    // Keep plain-text provider and server errors unchanged.
  }
  return body || `${response.status} ${response.statusText}`;
}

// Bind a confirmation to the exact attempt and image the user reviewed.
function discardRequest(job?: GenerationJobRecord): RequestInit {
  return { method: 'POST', body: job ? JSON.stringify({
    result_path: job.result_path,
    result_sha256: job.result_sha256 ?? null,
    generation_group_id: job.generation_group_id,
    generation_group_index: job.generation_group_index,
  }) : undefined };
}

function demoUrl(path: string) {
  const base = import.meta.env.BASE_URL || '/';
  return `${base}${path.replace(/^\/+/, '')}`;
}

async function json<T>(url: string, init?: RequestInit, parse?: (response: Response) => Promise<T>): Promise<T> {
  const r = await fetch(API + url, { headers: init?.body instanceof FormData ? undefined : { 'Content-Type': 'application/json' }, ...init });
  if (!r.ok) throw Object.assign(new Error(await responseError(r)), {
    status: r.status, conflict: r.headers.get('X-Library-Conflict'),
  });
  return parse ? parse(r) : r.json();
}

async function versionedItem(response: Response): Promise<ItemDetail> {
  const item: ItemDetail = await response.json();
  return { ...item, etag: response.headers.get('ETag') || undefined };
}

async function demoJson<T>(path: string): Promise<T> {
  const r = await fetch(demoUrl(path));
  if (!r.ok) throw new Error(await responseError(r));
  return r.json();
}

let featuredCache: Promise<{ items: ItemDetail[]; total: number }> | undefined;
export function demoSelection() {
  return featuredCache ??= demoJson<{ items: ItemDetail[]; total: number }>('demo-data/featured.json').catch(error => {
    featuredCache = undefined;
    throw error;
  });
}

let demoItemsCache: Promise<ItemDetail[]> | undefined;
function demoItems() {
  return demoItemsCache ??= demoJson<ItemDetail[]>('demo-data/items.json').catch(error => {
    demoItemsCache = undefined;
    throw error;
  });
}

// Opening search gives the full catalog a head start while the keyboard
// appears. A failed speculative request is retried by the actual query.
export function prepareDemoSearch() {
  if (!isDemoMode || demoItemsCache) return;
  void demoItems().then(items => {
    // Yield between small batches. Queries can still index any missing row
    // immediately and both paths reuse the same strings.
    let next = 0;
    const warm = () => {
      const until = performance.now() + 3;
      while (next < items.length && performance.now() < until) normalizeSearchText(items[next++]);
      if (next < items.length) window.setTimeout(warm, 0);
    };
    window.setTimeout(warm, 0);
  }).catch(() => {});
}

const searchIndex = new WeakMap<ItemDetail, string>();
function normalizeSearchText(item: ItemDetail) {
  const indexed = searchIndex.get(item);
  if (indexed) return indexed;
  // Leave ordinary single spaces alone in the long multilingual prompts.
  const text = [
    item.title,
    ...Object.values(item.demo_titles || {}),
    ...Object.values(item.cluster?.names || {}),
    item.author,
    item.cluster?.name,
    item.source_name,
    item.model,
    ...item.tags.map(tag => tag.name),
    ...item.prompts.map(prompt => prompt.text),
  ].filter(Boolean).map(value => value!.trim().replace(/\s{2,}|[^\S ]/g, ' ')).join('\n').toLowerCase();
  searchIndex.set(item, text);
  return text;
}

function normalizeDemoText(value?: string) {
  return (value || '').toLowerCase();
}

function demoItemSort(sort: ItemSortMode) {
  const ui = globalThis.document?.documentElement.lang || 'en';
  const language = ui === 'zh-Hant' ? 'zh_hant' : ui === 'zh-Hans' ? 'zh_hans' : 'en';
  const title = (item: ItemSummary) => item.demo_titles?.[language] || item.title;
  if (sort === 'created_desc') return (a: ItemSummary, b: ItemSummary) => b.created_at.localeCompare(a.created_at);
  if (sort === 'created_asc') return (a: ItemSummary, b: ItemSummary) => a.created_at.localeCompare(b.created_at);
  if (sort === 'title_asc' || sort === 'title_desc') {
    const collator = new Intl.Collator(ui || 'en', { sensitivity: 'base', numeric: true });
    return (a: ItemSummary, b: ItemSummary) => collator.compare(title(a), title(b)) * (sort === 'title_desc' ? -1 : 1);
  }
  if (sort === 'source_asc') return (a: ItemSummary, b: ItemSummary) => (a.source_name || '').localeCompare(b.source_name || '', undefined, { sensitivity: 'base' });
  if (sort === 'model_asc') return (a: ItemSummary, b: ItemSummary) => a.model.localeCompare(b.model, undefined, { sensitivity: 'base' });
  return (a: ItemSummary, b: ItemSummary) => b.updated_at.localeCompare(a.updated_at);
}

function demoStructuredSearch(rawQuery: string) {
  const filters: Record<string, string[]> = {};
  const q = rawQuery.replace(/(?:^|\s)(tag|collection|model|source|fav|favorite|archived|has):([^\s]+)/gi, (_match, key: string, value: string) => {
    const normalizedKey = key.toLowerCase();
    (filters[normalizedKey] ||= []).push(value.toLowerCase());
    return ' ';
  }).replace(/\s+/g, ' ').trim().toLowerCase();
  return { q, filters };
}

function demoMatchesStructuredSearch(item: ItemSummary, filters: Record<string, string[]>) {
  if (filters.tag?.some(tag => !item.tags.some(itemTag => normalizeDemoText(itemTag.name).includes(tag) || normalizeDemoText(itemTag.id).includes(tag)))) return false;
  if (filters.collection?.some(collection => ![item.cluster?.name, item.cluster?.id, ...Object.values(item.cluster?.names || {})]
    .some(name => normalizeDemoText(name).includes(collection)))) return false;
  if (filters.model?.some(model => !normalizeDemoText(item.model).includes(model))) return false;
  if (filters.source?.some(source => !normalizeDemoText(item.source_name).includes(source))) return false;
  if (filters.has?.includes('image') && !item.first_image) return false;
  if (filters.has?.includes('prompt') && !item.prompts.some(prompt => prompt.text.trim())) return false;
  if ((filters.fav?.includes('true') || filters.favorite?.includes('true')) && !item.favorite) return false;
  if ((filters.fav?.includes('false') || filters.favorite?.includes('false')) && item.favorite) return false;
  if (filters.archived?.includes('true') && !item.archived) return false;
  if (filters.archived?.includes('false') && item.archived) return false;
  return true;
}

async function demoItemList(params: Record<string, string | number | boolean | undefined>): Promise<ItemList> {
  const allItems = params.featured ? (await demoSelection()).items : await demoItems();
  const structured = demoStructuredSearch(String(params.q || ''));
  const q = structured.q;
  const cluster = String(params.cluster || '').trim();
  const tag = String(params.tag || '').trim();
  const sort = (['updated_desc', 'created_desc', 'created_asc', 'title_asc', 'title_desc', 'source_asc', 'model_asc'].includes(String(params.sort))) ? params.sort as ItemSortMode : DEFAULT_ITEM_SORT;
  const limit = Math.max(0, Number(params.limit || 100));
  const offset = Math.max(0, Number(params.offset || 0));
  const filtered = allItems.filter(item => {
    if (!structured.filters.archived && item.archived) return false;
    if (cluster && item.cluster?.id !== cluster) return false;
    if (tag && !item.tags.some(itemTag => itemTag.name === tag || itemTag.id === tag)) return false;
    if (!demoMatchesStructuredSearch(item, structured.filters)) return false;
    if (q && !normalizeSearchText(item).includes(q)) return false;
    return true;
  });
  // Fixture dates are intentionally fixed. Break ties in catalog order.
  if (sort === 'created_asc') filtered.reverse();
  return { items: filtered.sort(demoItemSort(sort)).slice(offset, offset + limit), total: filtered.length, limit, offset };
}

async function demoItem(id: string): Promise<ItemDetail> {
  const featured = (await featuredCache)?.items.find(candidate => candidate.id === id);
  const item = featured || (await demoItems()).find(candidate => candidate.id === id);
  if (!item) throw new Error('Demo item not found');
  return item;
}

export type DemoStory = 'generate' | 'stickers' | 'winter' | 'poster';
export function demoStories() {
  return demoJson<Record<DemoStory, [ItemDetail, ItemDetail]>>('demo-data/stories.json');
}

function demoReadOnly(): Promise<never> {
  return Promise.reject(new Error('The online sandbox is read-only. Run Image Prompt Library locally to create your own private library.'));
}

export class TitleSuggestionRequestError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = 'TitleSuggestionRequestError';
  }
}

async function suggestTitleRequest(provider: TitleSuggestionProvider, payload: TitleSuggestionRequest): Promise<TitleSuggestionResponse> {
  const response = await fetch(`${API}/api/generation-providers/${encodeURIComponent(provider)}/suggest-title`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!response.ok) {
    let message = '';
    try {
      const body = await response.json() as { detail?: unknown };
      if (typeof body.detail === 'string') message = body.detail;
    } catch {
      message = '';
    }
    throw new TitleSuggestionRequestError(response.status, message || 'Title suggestion failed.');
  }
  return response.json();
}

export const mediaUrl = (path?: string) => {
  if (!path) return '';
  if (isDemoMode && path.startsWith('demo-data/')) return demoUrl(path);
  return `/media/${path}`;
};

export const api = isDemoMode ? {
  health: () => Promise.resolve({ ok: true, version: 'demo', trial: false }),
  config: () => Promise.resolve<AppConfig>({ version: 'demo', library_path: 'GitHub Pages read-only sandbox', database_path: 'Static JSON bundle', preferred_prompt_language: 'en', features: { camelot: { percival: true } } }),
  updateStatus: (_refresh = false) => Promise.resolve<AppUpdateStatus>({ current_version: 'demo', latest_version: null, update_available: false, checked_at: new Date().toISOString(), error: null, update_capability: 'command_only', update_reason: 'demo_mode', service_mode: 'not_applicable', active_generation_jobs: { running: 0, queued: 0 }, can_restart: false, requires_manual_restart: true }),
  updateProgress: (_signal: AbortSignal) => demoReadOnly(),
  updateHealth: (_signal: AbortSignal) => demoReadOnly(),
  startAppUpdate: (_payload: AppUpdateRequest) => demoReadOnly(),
  cleanupPreview: () => Promise.resolve<CleanupPreview>({ broken_image_records: [], unreferenced_files: [], total_bytes: 0, preview_token: 'demo' }),
  items: demoItemList,
  item: demoItem,
  createItem: (_payload: ItemCreate, _key: string) => demoReadOnly(),
  updateItem: (_id: string, _payload: ItemUpdate, _etag: string) => demoReadOnly(),
  deleteItem: (_id: string, _etag: string) => demoReadOnly(),
  batchItems: (_payload: ItemBatchRequest) => demoReadOnly(),
  setFavorite: (_id: string, _favorite: boolean) => demoReadOnly(),
  favorite: (_id: string) => demoReadOnly(),
  uploadImage: (_id: string, _file: File, _role: UploadImageRole = 'result_image') => demoReadOnly(),
  updateImages: (_id: string, _images: ItemImageUpdate[]) => demoReadOnly(),
  generationProviders: () => Promise.resolve<GenerationProviderStatus[]>([
    {
      provider: 'manual_upload',
      display_name: 'Manual upload',
      optional: false,
      configured: true,
      authenticated: true,
      available: true,
      state: 'available',
      status: 'ready',
      message: null,
      can_generate: true,
      reason: null,
      features: { manual_result_upload: true, title_suggestion: false },
    },
    {
      provider: 'openai_codex_oauth_native',
      display_name: 'ChatGPT / Codex OAuth',
      auth_mode: 'codex_oauth_native',
      optional: true,
      configured: false,
      authenticated: false,
      available: false,
      state: 'demo_unavailable',
      status: 'unavailable',
      message: 'Generation requires a local install.',
      can_generate: false,
      reason: 'local_only',
      features: { text_to_image: false, text_reference_to_image: false, image_edit: false, title_suggestion: false },
      max_input_images: 4,
      token_present: false,
      account_id: null,
    },
    {
      provider: 'xai_grok_oauth',
      display_name: 'Grok OAuth · Experimental',
      auth_mode: 'grok_oauth_device',
      optional: true,
      configured: true,
      authenticated: false,
      available: false,
      state: 'demo_unavailable',
      status: 'unavailable',
      message: 'Generation requires a local install.',
      can_generate: false,
      reason: 'local_only',
      features: { text_to_image: false, text_reference_to_image: false, image_edit: false, title_suggestion: false },
      max_input_images: 3,
      token_present: false,
    },
  ]),
  codexNativeAuthStart: () => demoReadOnly(),
  codexNativeAuthPoll: (_payload: CodexNativeAuthPollRequest) => demoReadOnly(),
  codexNativeAuthDisconnect: () => demoReadOnly(),
  grokOAuthAuthStart: () => demoReadOnly(),
  grokOAuthAuthPoll: (_payload: GrokOAuthPollRequest) => demoReadOnly(),
  grokOAuthAuthDisconnect: () => demoReadOnly(),
  suggestTitle: (_provider: TitleSuggestionProvider, _payload: TitleSuggestionRequest) => demoReadOnly(),
  generationJobs: () => Promise.resolve<GenerationJobList>({
    jobs: [],
    total: 0,
    limit: 100,
    offset: 0,
    status_counts: { queued: 0, running: 0, succeeded: 0, failed: 0, accepted: 0, discarded: 0, cancelled: 0 },
    generation_sets: [],
    provider_queue_states: [],
  }),
  localCutout: (_signal: AbortSignal) => Promise.resolve({ subject: false }),
  generationJob: (_id: string, _signal?: AbortSignal, _waitForLocalEdit?: boolean) => demoReadOnly(),
  createGenerationJob: (_payload: GenerationJobCreate, _signal?: AbortSignal) => demoReadOnly(),
  createGenerationSet: (_payload: GenerationJobSetCreate) => demoReadOnly(),
  generationSet: (_id: string) => demoReadOnly(),
  cancelRemainingGenerationSet: (_id: string) => demoReadOnly(),
  runGenerationJob: (_id: string) => demoReadOnly(),
  uploadGenerationResult: (_id: string, _file: File) => demoReadOnly(),
  acceptGenerationJob: (_id: string, _signal?: AbortSignal) => demoReadOnly(),
  acceptGenerationJobIntoItem: (_id: string, _itemId: string, _signal?: AbortSignal) => demoReadOnly(),
  acceptGenerationJobAsNewItem: (_id: string, _payload?: GenerationJobAcceptAsNewItemPayload, _signal?: AbortSignal) => demoReadOnly(),
  cancelGenerationJob: (_id: string) => demoReadOnly(),
  retryGenerationJob: (_id: string) => demoReadOnly(),
  markGenerationJobFailed: (_id: string) => demoReadOnly(),
  discardGenerationJob: (_id: string) => demoReadOnly(),
  discardAndRetryGenerationJob: (_id: string) => demoReadOnly(),
  clusters: () => demoJson<ClusterRecord[]>('demo-data/clusters.json'),
  tags: () => demoJson<TagRecord[]>('demo-data/tags.json'),
} : {
  health: () => json('/api/health', { cache: 'no-store' }, async r => {
    const body: { ok: boolean; version: string } = await r.json();
    return { ...body, trial: r.headers.has('X-IPL-Update') };
  }),
  config: () => json<AppConfig>('/api/config'),
  updateStatus: (refresh = false) => json<AppUpdateStatus>(refresh ? '/api/update-status?refresh=true' : '/api/update-status'),
  updateProgress: (signal: AbortSignal) => json<AppUpdateProgress>('/api/app-update/progress', { cache: 'no-store', signal }),
  updateHealth: (signal: AbortSignal) => json<{ ok: boolean; version: string }>('/api/health', { cache: 'no-store', signal }),
  startAppUpdate: (payload: AppUpdateRequest) => json<AppUpdateResult>('/api/app-update/jobs', { method: 'POST', body: JSON.stringify(payload) }),
  cleanupPreview: () => json<CleanupPreview>('/api/cleanup/preview'),
  items: (params: Record<string, string | number | boolean | undefined>, signal?: AbortSignal) => {
    const qs = new URLSearchParams();
    Object.entries(params).forEach(([k,v]) => { if (v !== undefined && v !== '') qs.set(k, String(v)); });
    return json<ItemList>(`/api/items?${qs}`, { signal });
  },
  item: (id: string, signal?: AbortSignal) => json(`/api/items/${id}`, { signal }, versionedItem),
  createItem: (payload: ItemCreate, key: string) => json('/api/items', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key }, body: JSON.stringify(payload),
  }, versionedItem),
  updateItem: (id: string, payload: ItemUpdate, etag: string) => json(`/api/items/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json', 'If-Match': etag }, body: JSON.stringify(payload) }, versionedItem),
  deleteItem: (id: string, etag: string) => json<ItemDetail>(`/api/items/${id}`, { method: 'DELETE', headers: { 'If-Match': etag } }),
  batchItems: (payload: ItemBatchRequest) => json<ItemBatchResult>('/api/items/batch', { method: 'POST', body: JSON.stringify(payload) }),
  setFavorite: (id: string, favorite: boolean) => json<ItemDetail>(`/api/items/${id}`, { method: 'PATCH', body: JSON.stringify({ favorite }) }),
  favorite: (id: string) => json(`/api/items/${id}/favorite`, { method: 'POST' }, versionedItem),
  uploadImage,
  updateImages: (id: string, images: ItemImageUpdate[]) => json<ItemDetail>(`/api/items/${id}/images`, { method: 'PUT', body: JSON.stringify({ images }) }),
  generationProviders: () => json<GenerationProviderStatus[]>('/api/generation-providers'),
  codexNativeAuthStart: () => json<CodexNativeAuthStart>('/api/generation-providers/openai-codex-native/auth/start', { method: 'POST' }),
  codexNativeAuthPoll: (payload: CodexNativeAuthPollRequest) => json<CodexNativeAuthPollResponse>('/api/generation-providers/openai-codex-native/auth/poll', { method: 'POST', body: JSON.stringify(payload) }),
  codexNativeAuthDisconnect: () => json<GenerationProviderStatus>('/api/generation-providers/openai-codex-native/auth/disconnect', { method: 'POST' }),
  grokOAuthAuthStart: () => json<ProviderDeviceAuthStart>('/api/generation-providers/xai-grok-oauth/auth/start', { method: 'POST' }),
  grokOAuthAuthPoll: (payload: GrokOAuthPollRequest) => json<CodexNativeAuthPollResponse>('/api/generation-providers/xai-grok-oauth/auth/poll', { method: 'POST', body: JSON.stringify(payload) }),
  grokOAuthAuthDisconnect: () => json<GenerationProviderStatus>('/api/generation-providers/xai-grok-oauth/auth/disconnect', { method: 'POST' }),
  suggestTitle: suggestTitleRequest,
  generationJobs: (params: Record<string, string | number | boolean | undefined> = {}) => { const qs = new URLSearchParams(); Object.entries(params).forEach(([k,v]) => { if (v !== undefined && v !== '') qs.set(k, String(v)); }); return json<GenerationJobList>(`/api/generation-jobs?${qs}`); },
  localCutout: (signal: AbortSignal) => json<{subject: boolean}>('/api/images/local-cutout', { signal }),
  generationJob: (id: string, signal?: AbortSignal, waitForLocalEdit = false) => json<GenerationJobRecord>(`/api/generation-jobs/${id}`, {
    signal, ...(waitForLocalEdit ? { headers: { Prefer: 'wait=1' } } : {}),
  }),
  createGenerationJob: (payload: GenerationJobCreate, signal?: AbortSignal) => submitGenerationRequest('/api/generation-jobs', payload, requestId => json<GenerationJobRecord>('/api/generation-jobs', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': requestId }, body: JSON.stringify(payload), signal })),
  createGenerationSet: (payload: GenerationJobSetCreate) => submitGenerationRequest('/api/generation-jobs/sets', payload, requestId => json<GenerationJobSetRecord>('/api/generation-jobs/sets', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': requestId }, body: JSON.stringify(payload) })),
  generationSet: (id: string) => json<GenerationJobSetRecord>(`/api/generation-jobs/sets/${id}`),
  cancelRemainingGenerationSet: (id: string) => json<GenerationJobSetRecord>(`/api/generation-jobs/sets/${id}/cancel-remaining`, { method: 'POST' }),
  runGenerationJob: (id: string) => json<GenerationJobRecord>(`/api/generation-jobs/${id}/run`, { method: 'POST' }),
  uploadGenerationResult: (id: string, file: File) => { const fd = new FormData(); fd.set('file', file); return json<GenerationJobRecord>(`/api/generation-jobs/${id}/result`, { method: 'POST', body: fd }); },
  acceptGenerationJob: (id: string, signal?: AbortSignal) => json<GenerationJobAcceptResult>(`/api/generation-jobs/${id}/accept?require_matching_prompt=true`, { method: 'POST', signal }),
  acceptGenerationJobIntoItem: (id: string, itemId: string, signal?: AbortSignal) => json<GenerationJobAcceptResult>(`/api/generation-jobs/${id}/accept-into-item`, { method: 'POST', body: JSON.stringify({ item_id: itemId }), signal }),
  acceptGenerationJobAsNewItem: (id: string, payload: GenerationJobAcceptAsNewItemPayload = {}, signal?: AbortSignal) => json<GenerationJobAcceptResult>(`/api/generation-jobs/${id}/accept-as-new-item`, { method: 'POST', body: JSON.stringify(payload), signal }),
  cancelGenerationJob: (id: string) => json<GenerationJobRecord>(`/api/generation-jobs/${id}/cancel`, { method: 'POST' }),
  retryGenerationJob: (id: string) => json<GenerationJobRecord>(`/api/generation-jobs/${id}/retry`, { method: 'POST' }),
  markGenerationJobFailed: (id: string) => json<GenerationJobRecord>(`/api/generation-jobs/${id}/mark-failed`, { method: 'POST' }),
  discardGenerationJob: (id: string, checked?: GenerationJobRecord, signal?: AbortSignal) =>
    json<GenerationJobRecord>(`/api/generation-jobs/${id}/discard`, { ...discardRequest(checked), signal }),
  discardAndRetryGenerationJob: (id: string, checked: GenerationJobRecord) =>
    json<GenerationJobRetryResult>(`/api/generation-jobs/${id}/discard-and-retry`, discardRequest(checked)),
  clusters: () => json<ClusterRecord[]>('/api/clusters'),
  tags: () => json<TagRecord[]>('/api/tags'),
};

export { DEMO_DATA_BASE, isDemoMode };
