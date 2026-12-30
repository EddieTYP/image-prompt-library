import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import ts from 'typescript';

async function typescriptUrl(relativePath, dependencies = {}) {
  const source = await readFile(new URL(relativePath, import.meta.url), 'utf8');
  const javascript = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const resolved = Object.entries(dependencies).reduce(
    (code, [name, url]) => code.replace(`from '${name}'`, `from '${url}'`), javascript,
  );
  return `data:text/javascript;base64,${Buffer.from(resolved).toString('base64')}`;
}

async function importTypescript(relativePath, dependencies) {
  return import(await typescriptUrl(relativePath, dependencies));
}

const {
  parseSearchSortQuery,
  parseStructuredSearchChips,
  removeSearchSortOperator,
} = await importTypescript('../frontend/src/utils/searchSort.ts');
const { resolveOriginalPrompt, resolvePromptText, resolveCopyPrompt } = await importTypescript('../frontend/src/utils/prompts.ts');
test('copy resolution exposes the actual fallback language without changing copied text', () => {
  const prompts = [{ language: 'en', text: 'English prompt', is_original: true }];
  assert.equal(resolveCopyPrompt(prompts, 'zh_hant')?.language, 'en');
  assert.equal(resolveCopyPrompt(prompts, 'origin')?.text, resolvePromptText(prompts, 'origin'));
  assert.equal(resolveCopyPrompt([], 'en'), undefined);
  assert.equal(resolvePromptText([], 'en', 'Title'), 'Title');
});
const { clipOutline, downloadFileName, editOverlaySize, imageDisplayPath, imageThumbnailPath, selectPrimaryImage } = await importTypescript('../frontend/src/utils/images.ts');

test('editing overlay follows displayed pixels without upscaling or allocating for hidden images', () => {
  assert.deepEqual(editOverlaySize(4000, 4000, 340.95, 1), [341, 341]);
  assert.deepEqual(editOverlaySize(4000, 3000, 350, 3), [1050, 788]);
  assert.deepEqual(editOverlaySize(1, 8192, .05, 1), [1, 410]);
  assert.deepEqual(editOverlaySize(320, 240, 320, 2), [320, 240]);
  assert.deepEqual(editOverlaySize(320, 240, 0, 2), [0, 0]);
  assert.deepEqual(editOverlaySize(0, 0, 320, 1), [0, 0]);
});
const { generationFailure } = await importTypescript('../frontend/src/utils/generationFailures.ts');
const { acceptGenerationSetJob, generationSaveError, generationSetProgressText, providerPauseSeconds } = await importTypescript('../frontend/src/utils/generationSets.ts');
const { readUiPreference, writeUiPreference } = await importTypescript('../frontend/src/utils/uiPreferences.ts');
const { DEFAULT_AI_PROVIDER_STORAGE_KEY, resolveDefaultAiProvider } = await importTypescript('../frontend/src/utils/defaultAiProvider.ts');
const {
  createGenerationReviewSession,
  generationReviewNext,
  generationResultPosition,
  generationReviewSummary,
  generationReviewSlotNavigation,
  generationRetryGroupFields,
  generationSiblingNavigation,
  mapGenerationRetryJobs,
  mapGenerationRetryToReviewSlot,
  reconcileGenerationReviewSession,
  resolveGenerationReviewSlot,
  resolveGenerationRetryGroup,
  retainPendingRetryJobIds,
} = await importTypescript('../frontend/src/utils/generationSiblings.ts');
const {
  reviewSlots, progressForReview, lastReviewPosition, rememberReviewPosition, sameDiscardResult, fitsApiUploads,
  imageCount, cancellationMessage, referenceIndex,
} = await importTypescript('../frontend/src/utils/generationReview.ts', {
  './generationSiblings': await typescriptUrl('../frontend/src/utils/generationSiblings.ts'),
});
const { makeTranslator } = await importTypescript('../frontend/src/utils/i18n.ts');
const { submitGenerationRequest, prepareGenerationRequest } = await importTypescript('../frontend/src/utils/generationSubmission.ts');
const { generationQualityInfo, loadGenerationQuality, saveGenerationQuality, normalizeGenerationQuality, GENERATION_QUALITY_STORAGE_KEY } = await importTypescript('../frontend/src/utils/generationQuality.ts');

test('interrupted save messages explain the available action in each language', () => {
  for (const [language, download, resume] of [['en', 'download', 'same save'], ['zh_hant', '下載', '再儲存'], ['zh_hans', '下载', '再保存']]) {
    const t = makeTranslator(language);
    const explain = conflict => generationSaveError(Object.assign(new Error('server detail'), {conflict}), t, 'fallback');
    assert.match(explain('generation-save-in-progress'), {en: /being saved/, zh_hant: /正在儲存/, zh_hans: /正在保存/}[language]);
    assert.ok(explain('generation-save-target-lost').includes(download));
    assert.ok(explain('generation-save-interrupted').includes(resume));
    assert.equal(explain('generation-save-changed'), t('generationSaveChanged'));
    assert.equal(explain('other'), 'server detail');
  }
});

test('result quality separates requested settings, provider reports and decoded pixels', () => {
  const t = makeTranslator('en');
  const result = { status: 'succeeded', parameters: { quality: 'high' }, result_width: 320, result_height: 240 };
  const info = (metadata, job = result) => generationQualityInfo({ ...job, metadata }, t);
  const mismatch = info({ quality: 'high', reported_quality: 'low', reported_size: '1024x1024' });
  assert.equal(mismatch.detail, 'Requested High · Reported Low · 320 × 240 px');
  assert.equal(mismatch.mismatch, true);
  assert.equal(mismatch.short, 'High → Low');
  assert.equal(info({ quality: 'high' }).detail, 'Requested High · Provider did not report quality · 320 × 240 px');
  assert.equal(info({ quality: 'high' }).short, 'High → No report');
  assert.equal(info({ quality: 'high' }).mismatch, false);
  assert.equal(generationQualityInfo(result, makeTranslator('zh_hant')).short, '高 → 未回報');
  assert.equal(generationQualityInfo(result, makeTranslator('zh_hans')).short, '高 → 未返回');
  assert.equal(info({ reported_quality: 'high' }).mismatch, false);
  assert.equal(info({ generation_route: 'local' }).detail, 'Local processing · 320 × 240 px');
  assert.equal(info({}, { provider: 'openai_codex_oauth_native', status: 'running', parameters: { image_edit: { mode: 'resize' }, quality: 'auto' } }).short, 'Local processing');
  assert.equal(info({ reported_quality: 'high' }, { ...result, provider: 'manual_upload' }).detail, 'Uploaded image · 320 × 240 px');
  assert.equal(info({ reported_quality: 'unexpected value' }).detail, info({}).detail);
  assert.equal(info({ reported_quality: 'low' }, { ...result, parameters: { quality: 'auto' } }).mismatch, false);
  assert.equal(info({ reported_quality: 'medium' }, { ...result, parameters: { quality: 'standard' } }).short, 'Medium → Medium');
  for (const provider of ['openai_codex_oauth_native', 'xai_grok_oauth']) {
    const standard = { ...result, provider, metadata: { quality: 'medium', reported_quality: 'standard' } };
    assert.equal(generationQualityInfo(standard, t).short, 'Medium → Standard');
    assert.equal(generationQualityInfo(standard, t).mismatch, false);
    assert.equal(generationQualityInfo(standard, makeTranslator('zh_hant')).short, '中 → 標準');
    assert.equal(generationQualityInfo(standard, makeTranslator('zh_hans')).short, '中 → 标准');
  }
  assert.equal(info({ reported_quality: 'auto' }).short, 'High → Auto');
  assert.equal(info({ reported_quality: 'auto' }).mismatch, false);
  assert.equal(info({}, { status: 'queued', parameters: { quality: 'low' } }).detail, 'Requested Low');
  assert.equal(info({}, { status: 'accepted' }).short, '—');
  for (const language of ['zh_hant', 'zh_hans']) {
    const detail = generationQualityInfo({ ...result, metadata: { reported_quality: 'low' } }, makeTranslator(language)).detail;
    assert.match(detail, /高.*低.*320 × 240 px/);
  }
});

test('batch review restores new-item and attached destinations and clears deleted targets', () => {
  const jobs = [1, 2, 3].map(index => ({
    id: String(index), generation_group_id: 'batch', generation_group_index: index,
    generation_group_size: 3, created_at: String(index), status: index === 3 ? 'succeeded' : 'accepted',
  }));
  jobs[0].accepted_destination = { id: 'target', title: 'Variant', created_as_new: true };
  jobs[1].accepted_destination = { id: 'target', title: 'Variant', created_as_new: false };
  const review = createGenerationReviewSession(jobs, jobs[2]);
  assert.equal(review.slots[0].resolution, 'saved');
  assert.equal(review.slots[0].targetItemId, 'target');
  assert.equal(review.slots[1].resolution, 'attached');
  const latest = jobs.map(job => ({ ...job, accepted_destination: null }));
  const updated = reconcileGenerationReviewSession(review, latest);
  assert.equal(updated.slots[0].resolution, 'saved');
  assert.equal(updated.slots[0].targetItemId, undefined);
  assert.equal(updated.slots[1].resolution, 'attached');
  assert.equal(updated.slots[1].targetItemId, undefined);
});

test('generation quality survives reopening and safely handles unavailable storage', () => {
  const previousWindow = globalThis.window;
  try {
    const data = new Map();
    globalThis.window = { localStorage: { getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value) } };
    assert.equal(loadGenerationQuality(), 'high');
    for (const quality of ['auto', 'low', 'medium', 'high']) {
      saveGenerationQuality(quality);
      assert.equal(loadGenerationQuality(), quality);
      assert.equal(data.get(GENERATION_QUALITY_STORAGE_KEY), quality);
    }
    assert.equal(normalizeGenerationQuality('unexpected'), 'high');
    globalThis.window = { get localStorage() { throw new Error('blocked'); } };
    assert.equal(loadGenerationQuality(), 'high');
    assert.doesNotThrow(() => saveGenerationQuality('low'));
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});

test('generation retains the selected language, with client-only comparison unless the user attaches the image', async () => {
  const source = (await readFile(new URL('../frontend/src/components/ItemDetailModal.tsx', import.meta.url), 'utf8')).replaceAll('\r\n', '\n');
  const handler = source.slice(source.indexOf('  const canOpenGeneration ='), source.indexOf('  const setPendingSave ='));
  const javascript = ts.transpileModule(`return function(withImage, prompt, resolvedPrompt, originalPrompt) {
    const item = { id: 'card' }, selectedImage = { id: 'second-image' }, lang = 'zh_hant';
    const editingPromptLanguage = undefined, inlineLocked = false;
    const canLeaveInlineEditor = () => true;
    const copyText = prompt?.text || resolvedPrompt?.text || originalPrompt?.text || '';
    let result;
    const onGenerate = (item, draft) => { result = { item, draft }; };
    ${handler}
    generateFromSelection(withImage);
    return result;
  }`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const invoke = new Function(javascript)();
  const chinese = { language: 'zh_hant', text: '一隻 {{顏色}} 杯' };
  const english = { language: 'en', text: 'A cup' };
  assert.deepEqual(invoke(true, chinese, chinese, english).draft, {
    promptText: chinese.text, promptLanguage: 'zh_hant', returnLanguage: 'zh_hant', referenceImage: { id: 'second-image' }, previewImage: { id: 'second-image' },
  });
  const promptOnly = invoke(false, chinese, chinese, english).draft;
  assert.equal(promptOnly.referenceImage, undefined);
  assert.deepEqual(promptOnly.previewImage, { id: 'second-image' });
  const fallback = invoke(true, undefined, english, english).draft;
  assert.equal(fallback.promptLanguage, 'en');
  assert.equal(fallback.returnLanguage, 'zh_hant');
  assert.match(source, /handleCopyPrompt\(selectedImage\.generation_prompt_text/);
  assert.match(source, /openGenerationHistory\(selectedImage\.generation_job_id!/);
});

test('partial generation polling failures preserve active jobs and recover without resubmission', async () => {
  const source = (await readFile(new URL('../frontend/src/components/GenerationPanel.tsx', import.meta.url), 'utf8')).replaceAll('\r\n', '\n');
  const refreshFunctions = source.slice(source.indexOf('  const refreshJobs = async'), source.indexOf('\n  useEffect(() => {\n    let cancelled = false;', source.indexOf('  const refreshJobs = async')));
  const harness = ts.transpileModule(`
    return async function(api, initialJobId, returnTo) {
      const active = { id: 'active', status: 'running' };
      const jobsRef = { current: [active] };
      const jobsRequestRef = { current: 0 }, generationSetRequestRef = { current: 0 };
      const previewRequestRef = { current: undefined };
      const statusRefreshRequestRef = { current: 0 }, statusRefreshBusyRef = { current: false };
      const initialFocusAppliedRef = { current: false };
      const item = undefined, activeGenerationSet = undefined, historyReviewJobId = undefined;
      const reviewJob = undefined, batchReviewSession = undefined, activeJobId = 'active';
      const MAX_OPEN_CONTEXT_ACTIVE_FETCHES = 10;
      const generationReviewOpenContext = () => initialJobId || returnTo ? undefined : { jobs: [active] };
      const mapGenerationRetryJobs = jobs => jobs;
      const mergeGenerationJobs = (a, b) => [...new Map([...a, ...b].map(job => [job.id, job])).values()];
      const replaceGenerationJobs = jobs => { jobsRef.current = jobs; };
      const updateGenerationJobs = update => { jobsRef.current = update(jobsRef.current); };
      const setProviderQueueStates = () => {}, setActiveGenerationSet = () => {}, setHistoryMissing = () => {};
      const setActiveJobId = () => {}, setFocusedJobHighlightId = () => {}, setHistoryReviewJobId = () => {};
      let stale = false;
      const setStatusRefreshFailed = value => { stale = value; };
      ${refreshFunctions}
      await refreshStatus(!returnTo);
      const first = { stale, jobs: jobsRef.current };
      await refreshStatus();
      return { first, recovered: { stale, jobs: jobsRef.current }, busy: statusRefreshBusyRef.current, current: () => jobsRef.current };
    };
  `, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText;
  const run = new Function(harness)();
  for (const initialJobId of [undefined, 'active']) {
    for (const error of [new TypeError('network unavailable'), Object.assign(new Error('unavailable'), { status: 503 })]) {
      let attempts = 0;
      const result = await run({
        generationJobs: async () => ({ jobs: [] }),
        generationJob: async () => {
          if (++attempts === 1) throw error;
          return { id: 'active', status: 'running' };
        },
      }, initialJobId);
      assert.equal(result.first.stale, true);
      assert.deepEqual(result.first.jobs, [{ id: 'active', status: 'running' }]);
      assert.equal(result.recovered.stale, false);
      assert.equal(result.recovered.jobs[0].id, 'active');
      assert.equal(result.busy, false);
      assert.equal(attempts, 2);
    }
  }
  for (const initialJobId of [undefined, 'active']) {
    const removed = await run({
      generationJobs: async () => ({ jobs: [] }),
      generationJob: async () => { throw Object.assign(new Error('not found'), { status: 404 }); },
    }, initialJobId);
    assert.deepEqual(removed.first.jobs, []);
    assert.equal(removed.first.stale, false);
  }
  const focused = { id: 'focused', generation_group_id: 'batch', status: 'succeeded' };
  const saved = { id: 'older-result', generation_group_id: 'batch', status: 'accepted',
    accepted_destination: { id: 'card', title: 'Saved variant', created_as_new: true } };
  const opened = await run({
    generationJobs: async () => ({ jobs: [focused] }),
    generationSet: async () => ({ generation_group_id: 'batch', jobs: [saved, focused] }),
  }, focused.id);
  assert.deepEqual(opened.first.jobs.find(job => job.id === saved.id), saved);
  // A launcher draft can point outside the first page without opening
  // History or changing the selected source. Never adopt another batch.
  const stalled = await Promise.race([
    run({
      generationJobs: async () => ({ jobs: [focused] }),
      generationJob: () => new Promise(() => {}),
    }, undefined, { id: saved.id, generation_group_id: 'batch' }),
    new Promise(resolve => setImmediate(() => resolve(null))),
  ]);
  assert.equal(stalled?.busy, false, 'an optional preview must never block status polling');
  assert.equal(stalled.recovered.jobs[0].id, focused.id);
  for (const newer of [undefined, { ...saved, status: 'discarded' }]) {
    let deliver, page = 0;
    const late = await run({
      generationJobs: async () => ({ jobs: ++page === 2 && newer ? [focused, newer] : [focused] }),
      generationJob: () => new Promise(resolve => { deliver = resolve; }),
    }, undefined, { id: saved.id, generation_group_id: 'batch' });
    deliver(saved);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(late.current().find(job => job.id === saved.id), newer || saved);
  }
  for (const record of [saved, { ...saved, generation_group_id: 'different' }, { ...saved, source_item_id: 'other' }]) {
    const preview = await run({
      generationJobs: async () => ({ jobs: [focused] }),
      generationJob: async id => { assert.equal(id, saved.id); return record; },
    }, undefined, { id: saved.id, generation_group_id: 'batch' });
    for (const step of [preview.first, preview.recovered]) {
      assert.equal(step.stale, false);
      assert.equal(step.jobs.some(job => job.id === saved.id), record === saved);
    }
  }
});

test('API errors retain HTTP status independently of their display message', async () => {
  const source = await readFile(new URL('../frontend/src/api/client.ts', import.meta.url), 'utf8');
  const jsonSource = source.slice(source.indexOf('async function json<T>'), source.indexOf('\nasync function demoJson'));
  const javascript = ts.transpileModule(`${jsonSource}\nreturn json;`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  for (const status of [404, 409, 503]) {
    const conflict = status === 409 ? 'generation-save-changed' : null;
    const headers = conflict ? { 'X-Library-Conflict': conflict } : {};
    const json = new Function('fetch', 'API', 'responseError', javascript)(
      async () => new Response('same message', { status, headers }), '', async () => 'same message');
    await assert.rejects(json('/api/generation-jobs/active'), error =>
      error.status === status && error.conflict === conflict && error.message === 'same message');
  }
});

test('unacknowledged generation submissions retain IDs without persisting private payloads', async () => {
  const storage = new Map();
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
    removeItem: key => storage.delete(key),
  } });
  try {
    // Keep the previous release's lookup keys, including UTF-8, leading
    // zeroes and inputs large enough to exercise high-word carries.
    for (const size of [0, 1, 6, 37, 200, 65536, 1048576]) {
      const endpoint = '/api/generation-jobs/openai-images';
      const payload = { prompt: '霧中的海岸 🚢 · café', reference: 'x'.repeat(size) };
      const bytes = new TextEncoder().encode(JSON.stringify([endpoint, payload]));
      let hash = 0xcbf29ce484222325n;
      for (const byte of bytes) hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
      const key = `generation-submission-v1:${bytes.length}:${hash.toString(16)}`;
      storage.set(key, 'previous-attempt');
      await submitGenerationRequest(endpoint, payload, async (id, recovering) => {
        assert.equal(id, 'previous-attempt');
        assert.equal(recovering, true);
        return { id: 'stored-image' };
      });
      assert.equal(storage.size, 0);
    }
    for (const endpoint of ['/api/generation-jobs', '/api/generation-jobs/sets']) {
      const payload = { prompt: 'private prompt', image: 'private image bytes' };
      let originalId;
      await assert.rejects(submitGenerationRequest(endpoint, payload, async id => {
        originalId = id;
        throw new TypeError('response lost after server commit');
      }));
      assert.equal(storage.size, 1);
      assert.doesNotMatch(JSON.stringify([...storage]), /private/);
      await assert.rejects(submitGenerationRequest(endpoint, payload, async id => {
        assert.equal(id, originalId);
        return null;
      }), /incomplete/);
      const originalResult = endpoint.endsWith('/sets')
        ? { generation_group_id: 'original-set', jobs: [{ id: 'original-job' }] }
        : { id: 'original-job' };
      const result = await submitGenerationRequest(endpoint, payload, async id => {
        assert.equal(id, originalId);
        return originalResult;
      });
      assert.deepEqual(result, originalResult);
      assert.equal(storage.size, 0);
      await submitGenerationRequest(endpoint, payload, async id => {
        assert.notEqual(id, originalId); // An acknowledged new action is a new request.
        return originalResult;
      });
    }
    // A duplicate in-flight check can acknowledge an earlier submission
    // after the next deliberate request has already lost its own response.
    const endpoint = '/api/generation-jobs/openai-images';
    let acknowledge;
    const late = submitGenerationRequest(endpoint, {}, () => new Promise(resolve => { acknowledge = resolve; }));
    await submitGenerationRequest(endpoint, {}, async (_id, recovering) => {
      assert.equal(recovering, true);
      return { id: 'first' };
    });
    let next;
    await assert.rejects(submitGenerationRequest(endpoint, {}, async id => {
      next = id;
      throw new TypeError('lost response');
    }));
    acknowledge({ id: 'first' });
    await late;
    assert.deepEqual([...storage.values()], [next]);
    const check = prepareGenerationRequest(endpoint, {});
    assert.equal(check.recovering, true);
    await submitGenerationRequest(endpoint, {}, async () => ({ id: 'second' }));
    let called = false;
    await assert.rejects(check.submit(async () => { called = true; }), { status: 409 });
    assert.equal(called, false, 'a lookup cannot turn into a new submission');
    assert.equal(storage.size, 0);
    sessionStorage.setItem = () => { throw new Error('storage unavailable'); };
    let sent = false;
    await assert.rejects(submitGenerationRequest('/api/generation-jobs', {}, async () => { sent = true; }));
    assert.equal(sent, false);
  } finally {
    if (previous) Object.defineProperty(globalThis, 'sessionStorage', previous);
    else delete globalThis.sessionStorage;
  }
});

test('saving and attaching batch results immediately updates the summary without polling', () => {
  const jobs = [1, 2, 3].map(id => ({ id: String(id), status: 'succeeded' }));
  const original = { generation_group_id: 'batch', total: 3, completed: 3, remaining: 0,
    queued: 0, running: 0, succeeded: 3, accepted: 0, failed: 0, discarded: 0, cancelled: 0, jobs };
  const saved = { ...jobs[0], status: 'accepted', accepted_image_id: 'saved-image' };
  const afterSave = acceptGenerationSetJob(original, saved);
  assert.equal(afterSave.succeeded, 2);
  assert.equal(afterSave.accepted, 1);
  assert.equal(afterSave.jobs[0], saved);
  const afterAttach = acceptGenerationSetJob(afterSave, { ...jobs[1], status: 'accepted' });
  assert.equal(afterAttach.succeeded, 1);
  assert.equal(afterAttach.accepted, 2);
  assert.equal(afterAttach.completed, 3);
  assert.equal(afterAttach.remaining, 0);
  assert.equal(original.succeeded, 3);
  assert.equal(original.jobs[0].status, 'succeeded');
  assert.equal(acceptGenerationSetJob(afterAttach, saved), afterAttach);
  assert.equal(acceptGenerationSetJob(afterAttach, { id: 'other-batch', status: 'accepted' }), afterAttach);
  assert.equal(acceptGenerationSetJob(afterAttach, jobs[2]), afterAttach);
  assert.equal(acceptGenerationSetJob(undefined, saved), undefined);
});

test('search helpers parse sort operators and supported filter chips', () => {
  assert.deepEqual(parseSearchSortQuery('  cats sort:title  tag:poster '), {
    q: 'cats tag:poster',
    sort: 'title_asc',
    explicitSort: true,
  });
  assert.equal(removeSearchSortOperator('cats sort:oldest source:demo'), 'cats source:demo');
  assert.deepEqual(
    parseStructuredSearchChips('created:7d tag:poster favorite:true has:image created:forever'),
    ['created:7d', 'tag:poster', 'favorite:true', 'has:image'],
  );
});

test('prompt helpers prefer requested text and fall back predictably', () => {
  const prompts = [
    { language: 'zh_hant', text: '原始提示', is_original: true },
    { language: 'en', text: 'English prompt', is_original: false },
  ];

  assert.equal(resolveOriginalPrompt(prompts)?.text, '原始提示');
  assert.equal(resolvePromptText(prompts, 'en'), 'English prompt');
  assert.equal(resolvePromptText(prompts, 'zh_hans'), 'English prompt');
  assert.equal(resolvePromptText([], 'origin', 'Fallback title'), 'Fallback title');
});

test('image helpers select result images and produce safe download names', () => {
  const reference = { role: 'reference_image', original_path: 'reference.png' };
  const result = { role: 'result_image', preview_path: 'preview.webp', original_path: 'result.png' };

  assert.equal(selectPrimaryImage([reference, result]), result);
  assert.equal(imageDisplayPath(result), 'preview.webp');
  assert.equal(imageThumbnailPath({ ...result, thumb_path: 'thumb.webp' }), 'thumb.webp');
  assert.equal(imageThumbnailPath({ ...result, thumb_path: undefined }), 'preview.webp');
  assert.equal(downloadFileName('  Poster / Study  ', 'preview.webp?size=large'), 'poster-study.webp');
});

test('multi-image downloads keep the position visible in the gallery', () => {
  assert.equal(downloadFileName('海岸', 'original.png', 1), '海岸-01.png');
  assert.equal(downloadFileName('海岸', 'edited.png', 2), '海岸-02.png');
  assert.equal(downloadFileName('  / ', 'photo.webp?size=large', 123), 'image-123.webp');
  assert.equal(downloadFileName('海岸', 'original.png'), '海岸.png');
});

test('batch review slots retain accepted target metadata and result image paths', () => {
  const job = {
    id: 'target-job', generation_group_id: 'target-batch', generation_group_index: 1, generation_group_size: 2,
    status: 'succeeded', result_path: 'generation-results/target-job/result.png',
    created_at: '2026-07-25T00:01:00Z', updated_at: '2026-07-25T00:01:00Z',
  };
  const sibling = { ...job, id: 'target-sibling', generation_group_index: 2, result_path: null, status: 'queued' };
  const session = createGenerationReviewSession([job, sibling], job);
  const resolved = resolveGenerationReviewSlot(session, { ...job, status: 'accepted', result_path: null }, 'saved', {
    targetItemId: 'item-target', targetItemTitle: 'Saved target', resultPath: job.result_path,
  });
  const slot = resolved.slots[0];
  assert.equal(slot.targetItemId, 'item-target');
  assert.equal(slot.targetItemTitle, 'Saved target');
  assert.equal(slot.resultPath, job.result_path);
  assert.equal(generationReviewSlotNavigation(resolved, 'target-job').next?.index, 2);

  const discarded = resolveGenerationReviewSlot(resolved, { ...job, status: 'discarded', result_path: null }, 'discarded');
  assert.equal(discarded.slots[0].resultPath, undefined, 'discarded slots must not retain deleted result paths');
});

test('review reconciliation clears deleted result paths for terminal jobs', () => {
  const job = {
    id: 'deleted-result', generation_group_id: 'deleted-batch', generation_group_index: 1, generation_group_size: 2,
    status: 'discarded', result_path: null,
    created_at: '2026-07-25T00:01:00Z', updated_at: '2026-07-25T00:01:00Z',
  };
  const sibling = { ...job, id: 'deleted-sibling', generation_group_index: 2, status: 'queued' };
  const session = createGenerationReviewSession([job, sibling], job);
  const withStalePath = { ...session, slots: session.slots.map(slot => slot.index === 1 ? { ...slot, resultPath: 'generation-results/deleted-result/result.png' } : slot) };
  const reconciled = reconcileGenerationReviewSession(withStalePath, [job, sibling]);
  assert.equal(reconciled.slots[0].resultPath, undefined);
  const failed = resolveGenerationReviewSlot(withStalePath, { ...job, status: 'failed' }, 'failed');
  assert.equal(failed.slots[0].resultPath, undefined);
});

test('pending retry ids clear after a loaded retry reaches a terminal state', () => {
  const base = { generation_group_id: 'retry-state', created_at: '2026-07-25T00:01:00Z', updated_at: '2026-07-25T00:01:00Z' };
  const jobs = [
    { ...base, id: 'queued-retry', status: 'queued' },
    { ...base, id: 'done-retry', status: 'succeeded' },
  ];
  assert.deepEqual(retainPendingRetryJobIds(['queued-retry', 'done-retry', 'not-loaded'], jobs), ['queued-retry', 'not-loaded']);
});

test('retry metadata preserves an absent-original batch only when identity and slot are explicit', () => {
  const base = { created_at: '2026-07-25T00:01:00Z', updated_at: '2026-07-25T00:01:00Z' };
  const retry = {
    ...base,
    id: 'metadata-retry',
    status: 'queued',
    metadata: {
      retry_of_generation_job_id: 'missing-original',
      generation_group_id: 'metadata-batch',
      generation_group_index: 2,
      generation_group_size: 3,
    },
  };
  const mapped = mapGenerationRetryJobs([retry])[0];
  assert.equal(generationRetryGroupFields(retry)?.generation_group_id, 'metadata-batch');
  assert.equal(mapped.generation_group_id, 'metadata-batch');
  assert.equal(mapped.generation_group_index, 2);
  assert.equal(mapped.generation_group_size, 3);

  const original = { ...base, id: 'chain-original', status: 'failed', generation_group_id: 'chain-batch', generation_group_index: 1, generation_group_size: 3 };
  const retryOne = { ...base, id: 'chain-retry-one', status: 'failed', metadata: { retry_of_generation_job_id: original.id } };
  const retryTwo = { ...base, id: 'chain-retry-two', status: 'queued', metadata: { retry_of_generation_job_id: retryOne.id } };
  const resolution = resolveGenerationRetryGroup(retryTwo, [retryTwo, retryOne, original]);
  assert.deepEqual(resolution?.ancestorIds, [retryOne.id, original.id]);
  assert.equal(resolution?.sourceJob?.id, original.id);
  assert.equal(mapGenerationRetryJobs([retryTwo, retryOne, original])[0].generation_group_id, original.generation_group_id);

  const unknown = { ...base, id: 'unknown-retry', status: 'queued', metadata: { retry_of_generation_job_id: 'missing-original' } };
  assert.equal(mapGenerationRetryJobs([unknown])[0].generation_group_id, undefined);

  const cycleA = { ...base, id: 'cycle-a', status: 'queued', metadata: { retry_of_generation_job_id: 'cycle-b', generation_group_id: 'cycle-batch', generation_group_index: 1, generation_group_size: 2 } };
  const cycleB = { ...base, id: 'cycle-b', status: 'queued', metadata: { retry_of_generation_job_id: 'cycle-a' } };
  assert.equal(resolveGenerationRetryGroup(cycleA, [cycleA, cycleB]), undefined);
});

test('generation failure guidance follows classified metadata exactly', () => {
  const cases = [
    ['policy_violation', 'Cannot generate this image', 'The provider refused this request because it may violate policy. Try changing the prompt.'],
    ['rate_limited', 'Generation is temporarily rate limited', 'Please wait a bit before trying again.'],
    ['provider_unavailable', 'Provider is temporarily unavailable', 'The provider is temporarily unavailable. Please try again shortly.'],
    ['provider_timeout', 'Generation outcome is uncertain', 'The provider timed out. The image may still be processing and a charge may apply. Check provider activity before retrying; a retry may create another image and charge.'],
    ['auth_required', 'Provider connection needs attention', 'Reconnect in Config → Providers before retrying.'],
    ['unknown', 'Generation failed', 'You can retry the job or adjust the prompt.'],
  ];

  for (const [kind, title, guidance] of cases) {
    assert.deepEqual(generationFailure({ metadata: { error_kind: kind } }), { kind, title, guidance });
  }
});

test('generation failure guidance never reclassifies diagnostic text', () => {
  assert.equal(generationFailure({
    metadata: { error_kind: 'provider_unavailable' },
    error: 'Token refresh is temporarily unavailable',
  }).kind, 'provider_unavailable');
  assert.equal(generationFailure({ metadata: { error_kind: 'not-a-kind' }, error: '429 rate limit' }).kind, 'unknown');
  assert.equal(generationFailure({ error: 'authentication required' }).kind, 'unknown');
});

test('timeout and stale-status guidance is localized and does not promise a free retry', () => {
  for (const language of ['en', 'zh_hant', 'zh_hans']) {
    const t = makeTranslator(language);
    const failure = generationFailure({ metadata: { error_kind: 'provider_timeout' } }, t);
    assert.equal(failure.title, t('generationFailureTimeoutTitle'));
    assert.match(failure.guidance, /charge|費用|费用/);
    assert.notEqual(t('generationStatusStale'), 'generationStatusStale');
    assert.notEqual(t('generationRefreshStatus'), 'generationRefreshStatus');
  }
});

test('generation set progress reports exact terminal and active counts', () => {
  assert.equal(generationSetProgressText({
    completed: 2,
    total: 5,
    running: 1,
    queued: 2,
    succeeded: 1,
    failed: 1,
    cancelled: 0,
  }), '2 of 5 finished · 1 running · 2 queued · 1 ready · 1 failed');
});

test('provider pause countdown derives from the authoritative deadline', () => {
  const currentTime = Date.parse('2026-07-19T00:00:00Z');
  assert.equal(providerPauseSeconds({ paused: true, paused_until: '2026-07-19T00:01:05Z', retry_after_seconds: 65 }, currentTime), 65);
  assert.equal(providerPauseSeconds({ paused: true, paused_until: 'invalid', retry_after_seconds: 60 }, currentTime), 60);
  assert.equal(providerPauseSeconds({ paused: true, paused_until: '2026-07-18T23:59:59Z', retry_after_seconds: 60 }, currentTime), 0);
  assert.equal(providerPauseSeconds({ paused: false, paused_until: '2026-07-19T00:01:05Z', retry_after_seconds: 65 }, currentTime), 0);
});

test('default AI provider uses the sole available provider and preserves an explicit preference', () => {
  const ready = provider => ({
    provider,
    configured: true,
    authenticated: true,
    available: true,
    features: { title_suggestion: true },
  });
  const disconnected = provider => ({
    provider,
    configured: true,
    authenticated: false,
    available: false,
    features: { title_suggestion: false },
  });

  assert.equal(DEFAULT_AI_PROVIDER_STORAGE_KEY, 'image-prompt-library.default_ai_provider');
  assert.equal(resolveDefaultAiProvider(null, [ready('xai_grok_oauth')]), 'xai_grok_oauth');
  assert.equal(resolveDefaultAiProvider(null, [ready('openai_codex_oauth_native')]), 'openai_codex_oauth_native');
  assert.equal(resolveDefaultAiProvider(null, [ready('openai_codex_oauth_native'), ready('xai_grok_oauth')]), 'openai_codex_oauth_native');
  assert.equal(resolveDefaultAiProvider(null, [disconnected('openai_codex_oauth_native'), disconnected('xai_grok_oauth')]), 'openai_codex_oauth_native');
  assert.equal(resolveDefaultAiProvider('xai_grok_oauth', [ready('openai_codex_oauth_native'), disconnected('xai_grok_oauth')]), 'xai_grok_oauth');
});

test('the display control and three skins are localized', () => {
  for (const [language, labels] of [
    ['zh_hant', ['外觀', '紙本', '暗房', '日光']],
    ['zh_hans', ['外观', '纸本', '暗房', '日光']],
    ['en', ['Display', 'Paper', 'Darkroom', 'Daylight']],
  ]) {
    const t = makeTranslator(language);
    assert.deepEqual(['galleryDisplay', 'skinPaper', 'skinDarkroom', 'skinDaylight'].map(key => t(key)), labels);
  }
});

test('generation sibling navigation sorts a batch and does not wrap', () => {
  const jobs = [1, 3, 2].map(index => ({
    id: `job-${index}`,
    generation_group_id: 'batch-1',
    generation_group_index: index,
    generation_group_size: 3,
    status: 'succeeded',
    created_at: `2026-07-25T00:0${index}:00Z`,
    updated_at: `2026-07-25T00:0${index}:00Z`,
  }));
  const first = generationSiblingNavigation(jobs, jobs[0]);
  assert.deepEqual(first.siblings.map(job => job.id), ['job-1', 'job-2', 'job-3']);
  assert.equal(first.index, 0);
  assert.equal(first.previous, undefined);
  assert.equal(first.next?.id, 'job-2');
  const last = generationSiblingNavigation(jobs, jobs[1]);
  assert.equal(last.index, 2);
  assert.equal(last.next, undefined);
  assert.equal(generationSiblingNavigation(jobs, { ...jobs[0], generation_group_id: null }).total, 1);
});

test('generation review advances forward, wraps, and skips resolved jobs', () => {
  const jobs = [1, 2, 3].map(index => ({
    id: `review-${index}`,
    generation_group_id: 'review-batch',
    generation_group_index: index,
    generation_group_size: 3,
    status: index === 1 ? 'accepted' : 'succeeded',
    accepted_image_id: index === 1 ? `image-${index}` : null,
    result_path: `generation-results/review-${index}/result.png`,
    created_at: `2026-07-25T00:0${index}:00Z`,
    updated_at: `2026-07-25T00:0${index}:00Z`,
  }));
  const session = createGenerationReviewSession(jobs, jobs[1]);
  assert.equal(session.generationGroupSize, 3);
  assert.equal(generationReviewNext(jobs, session, jobs[1].id)?.id, jobs[2].id);
  assert.equal(generationReviewNext(jobs, session, jobs[2].id)?.id, jobs[1].id, 'wraps to the next actionable slot');
});

test('generation review resumes when a later batch result becomes ready', () => {
  const completed = {
    id: 'later-1', generation_group_id: 'later-batch', generation_group_index: 1, generation_group_size: 2,
    status: 'succeeded', result_path: 'generation-results/later-1/result.png', created_at: '2026-07-25T00:01:00Z', updated_at: '2026-07-25T00:01:00Z',
  };
  const waiting = {
    ...completed,
    id: 'later-2', generation_group_index: 2, status: 'queued', result_path: null,
    created_at: '2026-07-25T00:02:00Z', updated_at: '2026-07-25T00:02:00Z',
  };
  const session = resolveGenerationReviewSlot(createGenerationReviewSession([completed, waiting], completed), completed, 'saved');
  assert.equal(generationReviewNext([completed, waiting], session, completed.id), undefined);
  const ready = { ...waiting, status: 'succeeded', result_path: 'generation-results/later-2/result.png' };
  assert.equal(generationReviewNext([completed, ready], session, completed.id)?.id, ready.id);
});

test('generation review keeps stable positions when a retry replaces a slot', () => {
  const original = {
    id: 'retry-original', generation_group_id: 'retry-batch', generation_group_index: 2, generation_group_size: 4,
    status: 'failed', result_path: null, created_at: '2026-07-25T00:02:00Z', updated_at: '2026-07-25T00:02:00Z',
  };
  const sibling = { ...original, id: 'retry-sibling', generation_group_index: 1, status: 'succeeded', result_path: 'generation-results/retry-sibling/result.png' };
  const retry = { ...original, id: 'retry-replacement', status: 'queued' };
  const session = createGenerationReviewSession([original, sibling], original);
  const mapped = mapGenerationRetryToReviewSlot(session, original, retry);
  assert.deepEqual(generationResultPosition({ ...retry, generation_group_id: mapped.generationGroupId, generation_group_index: 2, generation_group_size: 4 }), { index: 2, total: 4 });
  assert.equal(mapped.slots.find(slot => slot.index === 2)?.currentJobId, retry.id);
  assert.equal(generationReviewSummary([sibling, retry], mapped, [retry.id]).pendingRetry, 1);
});

test('generation review waits for missing paginated slots and reconciles them later', () => {
  const first = {
    id: 'paged-1', generation_group_id: 'paged-batch', generation_group_index: 1, generation_group_size: 3,
    status: 'succeeded', result_path: 'generation-results/paged-1/result.png', created_at: '2026-07-25T00:01:00Z', updated_at: '2026-07-25T00:01:00Z',
  };
  const later = [2, 3].map(index => ({
    ...first,
    id: `paged-${index}`,
    generation_group_index: index,
    result_path: `generation-results/paged-${index}/result.png`,
    created_at: `2026-07-25T00:0${index}:00Z`,
    updated_at: `2026-07-25T00:0${index}:00Z`,
  }));
  const initial = createGenerationReviewSession([first], first);
  assert.equal(generationReviewSummary([first], initial).pendingGeneration, 2);
  assert.equal(generationReviewSummary([first], initial).complete, false);

  const reconciled = reconcileGenerationReviewSession(initial, [first, ...later]);
  assert.deepEqual(reconciled.slots.map(slot => slot.currentJobId), ['paged-1', 'paged-2', 'paged-3']);
  assert.equal(generationReviewNext([first, ...later], reconciled, first.id)?.id, 'paged-2');
});

test('generation sibling navigation deduplicates a retry replacement at its stable slot', () => {
  const jobs = [1, 2, 3].map(index => ({
    id: `dedupe-${index}`,
    generation_group_id: 'dedupe-batch',
    generation_group_index: index,
    generation_group_size: 3,
    status: index === 2 ? 'failed' : 'succeeded',
    result_path: index === 2 ? null : `generation-results/dedupe-${index}/result.png`,
    created_at: `2026-07-25T00:0${index}:00Z`,
    updated_at: `2026-07-25T00:0${index}:00Z`,
  }));
  const replacement = {
    ...jobs[1],
    id: 'dedupe-2-retry',
    status: 'succeeded',
    result_path: 'generation-results/dedupe-2-retry/result.png',
    created_at: '2026-07-25T00:12:00Z',
    updated_at: '2026-07-25T00:12:00Z',
  };
  const navigation = generationSiblingNavigation([...jobs, replacement], replacement);
  assert.equal(navigation.total, 3);
  assert.deepEqual(navigation.siblings.map(job => job.id), ['dedupe-1', 'dedupe-2-retry', 'dedupe-3']);
  assert.equal(navigation.index, 1);
});

test('generation review records terminal actions and reports a complete batch summary', () => {
  const jobs = [1, 2, 3, 4, 5].map(index => ({
    id: `summary-${index}`,
    generation_group_id: 'summary-batch',
    generation_group_index: index,
    generation_group_size: 5,
    status: index === 5 ? 'cancelled' : 'succeeded',
    result_path: index === 5 ? null : `generation-results/summary-${index}/result.png`,
    created_at: `2026-07-25T00:0${index}:00Z`,
    updated_at: `2026-07-25T00:0${index}:00Z`,
  }));
  let session = createGenerationReviewSession(jobs, jobs[0]);
  session = resolveGenerationReviewSlot(session, jobs[0], 'saved');
  session = resolveGenerationReviewSlot(session, jobs[1], 'attached');
  session = resolveGenerationReviewSlot(session, jobs[2], 'discarded');
  session = resolveGenerationReviewSlot(session, jobs[3], 'saved');

  assert.equal(generationReviewNext(jobs, session, jobs[3].id), undefined);
  assert.deepEqual(generationReviewSummary(jobs, session), {
    total: 5,
    actionable: 0,
    pendingGeneration: 0,
    pendingRetry: 0,
    saved: 2,
    attached: 1,
    discarded: 1,
    failedOrCancelled: 1,
    resolved: 5,
    complete: true,
  });
  assert.deepEqual(session.slots.map(slot => slot.index), [1, 2, 3, 4, 5], 'original batch numbering remains stable');
});

test('frontend shell declares a mobile viewport and root mount point', async () => {
  const html = await readFile(new URL('../frontend/index.html', import.meta.url), 'utf8');

  assert.match(html, /name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"/);
  assert.match(html, /<div id="root"><\/div>/);
});

const { creationBaseline, dirtyItemEdits, itemCreateFromEdits, mergeItemEdits, resolveItemEdits, saveItemEdits } = await importTypescript('../frontend/src/utils/itemEdits.ts');

const editFixture = {
  id: 'item',
  etag: '"1"',
  title: 'Title',
  model: 'ChatGPT',
  notes: 'Original note',
  source_url: 'https://example.test/original',
  cluster: { id: 'collection', name: 'Collection' },
  favorite: false,
  tags: [{ name: 'tag' }, { name: 'template' }],
  images: [{ id: 'existing', role: 'result_image' }],
  prompts: [
    { language: 'en', text: 'Untouched prompt ', is_primary: true, is_original: true, provenance: { kind: 'manual' } },
    { language: 'zh_hant', text: '原文', is_primary: false, is_original: false, provenance: { kind: 'translation', method: 'fixture' } },
  ],
};

test('item edit payload sends explicit clears and omits identical prompts, metadata, and the derived template tag', () => {
  const edits = dirtyItemEdits(editFixture, {
    fields: { title: 'Next', source_url: null, cluster_name: null, notes: null, tags: ['tag'] },
    promptTexts: { en: 'Untouched prompt', zh_hant: '原文' },
    originalLanguage: 'en',
    images: editFixture.images,
  });
  assert.deepEqual(mergeItemEdits(editFixture, editFixture, edits), {
    payload: { title: 'Next', source_url: null, cluster_name: null, notes: null }, conflicts: [],
  });
});

test('item save rebases a stale title on the latest prompt version and guards the retry', async () => {
  const latest = {
    ...editFixture, etag: '"2"',
    prompts: [
      { ...editFixture.prompts[0], text: 'Another tab changed this' },
      editFixture.prompts[1],
    ],
  };
  const writes = [];
  const result = await saveItemEdits({
    item: async () => latest,
    updateItem: async (id, payload, etag) => {
      writes.push({ id, payload, etag });
      if (etag === editFixture.etag) throw Object.assign(new Error('Conflict'), { status: 412 });
      return { ...latest, ...payload };
    },
  }, editFixture, { fields: { title: 'Renamed' } });
  assert.deepEqual(writes, [
    { id: 'item', payload: { title: 'Renamed' }, etag: '"1"' },
    { id: 'item', payload: { title: 'Renamed' }, etag: '"2"' },
  ]);
  assert.equal(result.status, 'saved');
  assert.deepEqual(result.item.prompts, latest.prompts);
});

test('reciprocal translation removals require choosing one complete version instead of deleting every prompt', async () => {
  const current = {
    ...editFixture, etag: '"2"', prompts: [{ ...editFixture.prompts[1], is_original: true, is_primary: true }],
  };
  const base = { ...editFixture, etag: undefined };
  const result = await saveItemEdits({
    item: async () => current, updateItem: () => assert.fail('cannot write an empty prompt list'),
  }, base, { promptTexts: { zh_hant: '' }, fields: { notes: 'Other change' } });
  assert.equal(result.status, 'conflict');
  assert.deepEqual(result.conflicts.map(row => row.key), ['prompts']);
  assert.equal(result.conflicts[0].draftAvailable, true);
  const library = resolveItemEdits(result, new Set());
  assert.deepEqual(mergeItemEdits(current, current, library).payload, { notes: 'Other change' });
  const local = dirtyItemEdits(current, resolveItemEdits(result, new Set(['prompts'])));
  const keep = mergeItemEdits(current, current, local);
  assert.deepEqual(keep.conflicts, []);
  assert.deepEqual(keep.payload.prompts, [editFixture.prompts[0]]);
  assert.equal(keep.payload.notes, 'Other change');
  const again = mergeItemEdits(current, {
    ...current, prompts: [{ ...current.prompts[0], text: '下一版' }],
  }, local);
  assert.deepEqual(again.conflicts.map(row => row.key), ['prompts']);
  assert.deepEqual(mergeItemEdits(current, current, { promptTexts: { zh_hant: '' } }).conflicts.map(row => row.draftAvailable), [false]);
});

test('fallback origin is chosen after the user resolves a translation removal', () => {
  const current = { ...editFixture, prompts: [
    { ...editFixture.prompts[0], text: 'Their source' }, editFixture.prompts[1],
  ] };
  const edits = { promptTexts: { en: '' }, fields: { notes: 'Keep note' } };
  const result = { base: editFixture, current, edits, ...mergeItemEdits(editFixture, current, edits) };
  assert.deepEqual(result.conflicts.map(row => row.key), ['prompt:en']);
  assert.deepEqual(mergeItemEdits(current, current, resolveItemEdits(result, new Set())).payload, { notes: 'Keep note' });
  const keptDraft = mergeItemEdits(current, current, resolveItemEdits(result, new Set(['prompt:en'])));
  assert.equal(keptDraft.payload.prompts[0].is_original, true);
  assert.equal(keptDraft.payload.prompts[0].language, 'zh_hant');
  const custom = { ...current, prompts: [current.prompts[0], { language: 'ja', text: '夜' }] };
  assert.equal(mergeItemEdits(custom, custom, edits).payload.prompts[0].language, 'ja');
});

test('lost create can replace a server conversion but still detects a later manual translation', () => {
  const simplified = { language: 'zh_hans', text: '飞鸟', is_original: true, is_primary: true };
  const converted = { language: 'zh_hant', text: '飛鳥', created_at: 'before', is_primary: true, is_original: false,
    provenance: { kind: 'conversion', derived_from: 'zh_hans', method: 'opencc-s2t' } };
  const sent = { title: 'Bird', prompts: [simplified] };
  const saved = { ...editFixture, created_at: 'before', prompts: [converted, { ...simplified, is_primary: false }] };
  const edits = { promptTexts: { zh_hant: '飛鳥剪影' } };
  const merge = current => mergeItemEdits(creationBaseline(current, sent), current, edits);
  assert.deepEqual(merge(saved).conflicts, []);
  assert.equal(merge(saved).payload.prompts.find(p => p.language === 'zh_hant').text, '飛鳥剪影');
  assert.equal(merge({ ...saved, prompts: [{ ...converted, created_at: 'later' }, simplified] }).conflicts[0].key, 'prompt:zh_hant');
  const manual = { ...converted, text: '別的譯文', provenance: { kind: 'manual' } };
  assert.equal(merge({ ...saved, prompts: [manual, simplified] }).conflicts[0].key, 'prompt:zh_hant');
});

test('competing prompt languages merge independently and retain untouched provenance', () => {
  const latest = {
    ...editFixture,
    prompts: [
      editFixture.prompts[0],
      { ...editFixture.prompts[1], text: '較新版本', provenance: { kind: 'translation', method: 'new fixture' } },
    ],
  };
  const result = mergeItemEdits(editFixture, latest, { promptTexts: { en: 'My new prompt' } });
  assert.deepEqual(result.conflicts, []);
  assert.equal(result.payload.prompts[0].text, 'My new prompt');
  assert.deepEqual(result.payload.prompts[1], latest.prompts[1]);
});

test('prompt text can merge with another tab changing the original language and metadata', () => {
  const latest = {
    ...editFixture, notes: 'Another tab changed the notes',
    prompts: [
      { ...editFixture.prompts[0], is_original: false, provenance: { kind: 'manual', derived_from: 'zh_hant' } },
      { ...editFixture.prompts[1], is_original: true },
    ],
  };
  const { payload, conflicts } = mergeItemEdits(editFixture, latest, { promptTexts: { en: 'My revised English' } });
  assert.deepEqual(conflicts, []);
  assert.deepEqual(Object.keys(payload), ['prompts']);
  assert.equal(payload.prompts[0].text, 'My revised English');
  assert.equal(payload.prompts[0].is_original, false);
  assert.equal(payload.prompts[0].is_primary, true);
  assert.deepEqual(payload.prompts[1], latest.prompts[1]);
});

test('same-field conflicts present both values and choosing the library keeps other dirty fields', async () => {
  const latest = { ...editFixture, etag: '"2"', title: 'Library title' };
  const edits = { fields: { title: 'My title', notes: 'My note' } };
  const result = await saveItemEdits({
    item: async () => latest,
    updateItem: async (id, payload, etag) => {
      assert.equal(etag, editFixture.etag);
      throw Object.assign(new Error('Conflict'), { status: 412 });
    },
  }, editFixture, edits);
  assert.equal(result.status, 'conflict');
  assert.deepEqual(result.conflicts, [{ key: 'title', draft: 'My title', library: 'Library title' }]);
  assert.deepEqual(mergeItemEdits(latest, latest, resolveItemEdits(result, new Set())).payload, { notes: 'My note' });
  assert.deepEqual(mergeItemEdits(latest, latest, resolveItemEdits(result, new Set(['title']))).payload, edits.fields);
  assert.deepEqual(mergeItemEdits(editFixture, { ...latest, title: 'My title' }, edits).payload, { notes: 'My note' });
});

test('image reordering preserves newer attachments and unresolved copy leaves deleted draft text recoverable', async () => {
  const first = editFixture.images[0];
  const second = { id: 'other', role: 'result_image' };
  const newlyAttached = { id: 'new', role: 'reference_image' };
  const initial = { ...editFixture, images: [first, second] };
  const concurrent = { ...initial, images: [first, second, newlyAttached] };
  const imageEdit = mergeItemEdits(initial, concurrent, { images: [second, first] });
  assert.deepEqual(imageEdit, { payload: { images: [second, first, newlyAttached] }, conflicts: [] });

  const edits = { fields: { title: 'Recover this' }, promptTexts: { en: 'My unsaved prompt' } };
  const outcome = await saveItemEdits({
    item: async () => assert.fail('The stale item no longer exists'),
    updateItem: async () => { throw Object.assign(new Error('Deleted'), { status: 404 }); },
  }, editFixture, edits);
  assert.equal(outcome.status, 'deleted');
  const recovery = itemCreateFromEdits(editFixture, edits);
  assert.equal(recovery.title, 'Recover this');
  assert.equal(recovery.prompts[0].text, 'My unsaved prompt');
  assert.deepEqual(recovery.prompts[1].provenance, editFixture.prompts[1].provenance);
});

test('resolving successive conflicts keeps new attachments and never resurrects a discarded title', async () => {
  const first = editFixture.images[0];
  const second = { id: 'other', role: 'result_image' };
  const added = { id: 'added-elsewhere', role: 'reference_image' };
  const initial = { ...editFixture, images: [first, second] };
  const latest = { ...initial, etag: '"2"', title: 'Library title', images: [first, second, added] };
  const evenLater = {
    ...latest, etag: '"3"', notes: 'Library note',
    prompts: [initial.prompts[0], { ...initial.prompts[1], text: 'Library translation' }],
  };
  const edits = { fields: { title: 'My title', notes: 'My note' }, images: [second, first], promptTexts: { en: 'My prompt' } };
  const changed = (next, expectedEtag) => ({
    item: async () => next,
    updateItem: async (id, payload, etag) => {
      assert.equal(etag, expectedEtag);
      throw Object.assign(new Error('Changed again'), { status: 412 });
    },
  });

  const titleConflict = await saveItemEdits(changed(latest, initial.etag), initial, edits);
  assert.deepEqual(titleConflict.conflicts.map(conflict => conflict.key), ['title']);
  const rebased = resolveItemEdits(titleConflict, new Set());
  assert.deepEqual(rebased.images, [second, first, added]);
  const noteConflict = await saveItemEdits(changed(evenLater, latest.etag), latest, rebased);
  assert.deepEqual(noteConflict.conflicts.map(conflict => conflict.key), ['notes']);
  const finalEdits = resolveItemEdits(noteConflict, new Set());
  const { payload, conflicts } = mergeItemEdits(evenLater, evenLater, finalEdits);
  assert.deepEqual(conflicts, []);
  assert.deepEqual(Object.keys(payload).sort(), ['images', 'prompts']);
  assert.deepEqual(payload.images, [second, first, added]);
  assert.equal(payload.prompts[0].text, 'My prompt');
  assert.deepEqual(payload.prompts[1], evenLater.prompts[1]);
});

const { galleryScope, withoutTabOperators, loadDisplay, applyDisplay, DEFAULT_DISPLAY } =
  await importTypescript('../frontend/src/utils/galleryDisplay.ts');
const { layoutGallery } = await importTypescript('../frontend/src/utils/galleryLayout.ts');

test('gallery tabs isolate automatic filters and preserve explicit search operators', () => {
  assert.deepEqual(galleryScope('  海岸 tag:poster ', 'favorites'), { active: 'favorites', query: '海岸 tag:poster fav:true' });
  assert.deepEqual(galleryScope('archived:false 世界', 'archived'), { active: 'library', query: 'archived:false 世界' });
  assert.deepEqual(galleryScope('favorite:true', 'archived'), { active: 'archived', query: 'favorite:true archived:true' });
  assert.deepEqual(galleryScope('fav:false heart', 'favorites'), { active: 'library', query: 'fav:false heart' });
  assert.deepEqual(galleryScope('色彩 archived:true', 'library'), { active: 'archived', query: '色彩 archived:true' });
  assert.equal(withoutTabOperators('tag:x archived:true fav:true sort:title 山'), 'tag:x sort:title 山');
  assert.equal(withoutTabOperators('favorite:false, ARCHIVED:true'), '');
  assert.equal(withoutTabOperators('myfav:true blue'), 'myfav:true blue');
});

test('display preferences are local and tolerate blocked storage and obsolete values', () => {
  const original = { document: globalThis.document, window: globalThis.window };
  try {
    globalThis.document = { documentElement: { dataset: {} } };
    globalThis.window = { get localStorage() { throw new Error('disabled'); } };
    assert.deepEqual(loadDisplay(), DEFAULT_DISPLAY);
    for (const value of ['{', 'null', 'true', '{"skin":"unknown","density":0,"arrangement":"big","captions":null}']) {
      globalThis.window = { localStorage: { getItem: () => value } };
      assert.deepEqual(loadDisplay(), DEFAULT_DISPLAY);
    }
    for (const skin of ['paper', 'daylight', 'darkroom']) {
      const saved = { skin, arrangement: 'waterfall', density: 'compact', captions: 'details' };
      globalThis.window = { localStorage: { getItem: () => JSON.stringify(saved) } };
      assert.deepEqual(loadDisplay(), saved);
      applyDisplay(loadDisplay());
      assert.deepEqual(document.documentElement.dataset, { ...saved, layout: skin === 'paper' ? 'paper' : 'studio' });
    }
  } finally {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  }
});

test('gallery geometry keeps every tile and caption within bounds across all arrangements', () => {
  const ratios = [2/3, 1.5, 3/4, 3/4, 2/3, 16/9, 3/4, 2/3, 2/3, 1.5, 2/3, 2/3, 16/9, 1, 1, 9, .1, 0, -1, NaN, Infinity];
  const epsilon = .001;
  for (const width of [288, 358, 698, 960, 1380, 2020]) {
    for (const paper of [true, false]) for (const arrangement of ['rows', 'square', 'waterfall']) {
      for (const density of ['comfortable', 'compact']) for (const captions of ['images', 'title', 'details']) {
        const options = { mobile: width < 700, paper, arrangement, density, captions };
        const { positions, height, captionHeight } = layoutGallery(width, ratios, options);
        assert.equal(positions.length, ratios.length);
        assert.equal(captionHeight === 0, captions === 'images');
        for (const [i, a] of positions.entries()) {
          assert.ok(a.width > 0 && a.height > 0 && a.left >= 0 && a.top >= 0 && a.left + a.width <= width + epsilon);
          assert.ok(a.top + a.height + captionHeight <= height + epsilon);
          if (i) assert.ok(a.top >= positions[i - 1].top);
          if (arrangement === 'square') assert.equal(a.width, a.height);
          else if (i < 15) assert.ok(Math.abs(a.width / a.height - ratios[i]) < epsilon);
          for (const b of positions.slice(0, i)) {
            assert.ok(a.left + a.width <= b.left + epsilon || b.left + b.width <= a.left + epsilon
              || a.top + a.height + captionHeight <= b.top + epsilon || b.top + b.height + captionHeight <= a.top + epsilon);
          }
        }
        assert.ok(Math.abs(Math.max(...positions.map(p => p.top + p.height + captionHeight)) - height) < epsilon);
      }
    }
  }
  const options = { mobile: false, paper: true, arrangement: 'rows', density: 'comfortable', captions: 'images' };
  assert.equal(layoutGallery(1000, [], options).height, 0);
  assert.equal(layoutGallery(0, ratios, options).positions.length, 0);
  assert.ok(layoutGallery(1000, [2/3], options).height < 430, 'Do not blow up an incomplete last row');
  assert.equal(layoutGallery(1200, Array(10000).fill(1), options).positions.length, 10000);
});
test('blocked optional UI storage does not prevent language or navigation changes', () => {
  const current = globalThis.window;
  try {
    globalThis.window = { get localStorage() { throw new Error('storage disabled'); } };
    assert.equal(readUiPreference('language'), null);
    assert.doesNotThrow(() => writeUiPreference('language', 'en'));
  } finally {
    if (current === undefined) delete globalThis.window;
    else globalThis.window = current;
  }
});

test('a traced outline crossing outside a corner keeps the full image corner', () => {
  const path = clipOutline([[.1, .2], [.83, -.20], [1.25, .12], [.9, .95], [.1, .95]]);
  assert.ok(path.every(([x, y]) => x >= 0 && x <= 1 && y >= 0 && y <= 1));
  assert.ok(path.some(([x, y]) => x === 1 && y === 0));
  const inside = [[.1, .1], [.75, .1], [.75, .8]];
  assert.deepEqual(clipOutline(inside), inside);
  const full = clipOutline([[-.1,-.1], [1.1,-.1], [1.1,1.1], [-.1,1.1]]);
  assert.equal(full.length, 4);
  for (const point of [[0,0],[1,0],[0,1],[1,1]]) assert.ok(full.some(([x,y])=>point[0]===x && point[1]===y));
});

test('a retry in another tab replaces only its original slot, never a broken link or cycle', () => {
  const base = {
    generation_group_id: 'mixed', generation_group_index: 1, generation_group_size: 2,
    created_at: '2026-08-01T11:00:00Z', status: 'failed',
  };
  const parent = { ...base, id: 'a', metadata: { retried_by_generation_job_id: 'b' } };
  const second = { ...base, id: 'other', generation_group_index: 2, status: 'discarded' };
  const retry = { ...base, id: 'b', metadata: { retry_of_generation_job_id: 'a', retried_by_generation_job_id: 'c' } };
  const ready = { ...base, id: 'c', metadata: { retry_of_generation_job_id: 'b' },
    status: 'succeeded', result_path: 'generation-results/c/out.png', result_sha256: 'original' };
  const session = createGenerationReviewSession([parent, second], parent);
  const jobs = [parent, second, ready, retry];
  const current = reconcileGenerationReviewSession(session, jobs);
  assert.deepEqual(reviewSlots(current, jobs).map(job => job.id), ['c', 'other']);
  assert.equal(generationReviewNext(jobs, current, 'other', ['c']), undefined);
  assert.equal(generationReviewNext(jobs, current, 'other').id, 'c');
  const stale = { generation_group_id: 'mixed', total: 2, failed: 1, succeeded: 1, discarded: 0 };
  const real = progressForReview(stale, current, jobs);
  assert.deepEqual([real.failed, real.succeeded, real.discarded, real.remaining], [0, 1, 1, 0]);
  assert.equal(progressForReview(stale, current, [ready]), stale, 'never fill a missing slot with guessed counts');
  assert.equal(reconcileGenerationReviewSession(current, jobs), current);
  for (const bad of [{ ...retry, generation_group_index: 2 }, { ...retry, metadata: {} }]) {
    assert.equal(reconcileGenerationReviewSession(session, [parent, bad, second]), session);
  }
  const cycle = [
    { ...parent, metadata: { ...parent.metadata, retry_of_generation_job_id: 'b' } },
    { ...retry, metadata: { ...retry.metadata, retried_by_generation_job_id: 'a' } },
  ];
  assert.equal(reconcileGenerationReviewSession(session, cycle), session);
  rememberReviewPosition(second);
  rememberReviewPosition(ready);
  assert.equal(lastReviewPosition('mixed'), 1);
  assert.equal(sameDiscardResult(ready, { ...ready }), true);
  for (const change of [{ id: 'new' }, { result_sha256: 'new' }, { status: 'accepted' }, { result_path: null }]) {
    assert.equal(sameDiscardResult(ready, { ...ready, ...change }), false);
  }
});

test('cancellation uses the acknowledged delta and only indexed conflicts identify a missing input', () => {
  const before = { cancelled: 1 }, after = { cancelled: 4, cancelled_now: 1 };
  const en = makeTranslator('en');
  assert.equal(imageCount(0, en), '0 images');
  assert.equal(imageCount(1, en), '1 image');
  assert.match(cancellationMessage(before, after, en), /1 image$/);
  assert.match(cancellationMessage(before, { ...after, cancelled_now: 0 }, en), /0 images$/);
  assert.match(cancellationMessage(before, { cancelled: 4 }, en), /3 images$/);
  assert.equal(referenceIndex({ status: 409, conflict: 'generation-reference-2' }), 1);
  for (const bad of [{ status: 500, conflict: 'generation-reference-1' },
    { status: 409, conflict: 'generation-save-changed' }, { status: 409, conflict: 'generation-reference-0' }]) {
    assert.equal(referenceIndex(bad), undefined);
  }
});

test('API attachment checks include existing snapshots, exact padding and unsupported formats', () => {
  const max = 30 * 1024 * 1024;
  const ref = { dataUrl: 'data:image/png;base64,Qg==' };
  assert.equal(fitsApiUploads([ref, {}], [{ type: 'image/webp', size: max - 1 }]), true);
  assert.equal(fitsApiUploads([ref, ref], [{ type: 'image/jpeg', size: max - 1 }]), false);
  assert.equal(fitsApiUploads([{ dataUrl: 'data:image/gif;base64,QUJD' }]), false);
});

test('a batch with unresolved failures does not present a completion message', () => {
  const job = { id: 'first', generation_group_id: 'mixed', generation_group_size: 2, generation_group_index: 1, status: 'failed' };
  const jobs = [job, { ...job, id: 'second', status: 'discarded', generation_group_index: 2 }];
  const session = createGenerationReviewSession(jobs, job);
  assert.equal(generationReviewSummary(jobs, session).complete, false);
  assert.equal(generationReviewSummary(jobs, session).failedOrCancelled, 1);
});

test('the completion message waits for a pending file cleanup, even on a replaced attempt', () => {
  const base = { id: 'first', generation_group_id: 'repair', generation_group_size: 2, generation_group_index: 1, status: 'discarded' };
  const rows = [base, { ...base, id: 'second', generation_group_index: 2 }];
  const session = createGenerationReviewSession(rows, base);
  const pending = { ...base, id: 'previous', metadata: { discard_repair_pending: true } };
  assert.equal(generationReviewSummary([...rows, pending], session).complete, false);
  assert.equal(generationReviewSummary(rows, session).complete, true);
});
