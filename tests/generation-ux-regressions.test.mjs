import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

// Execute the actual component handlers, without duplicating their logic.
const generation = await readFile(new URL('../frontend/src/components/GenerationPanel.tsx', import.meta.url), 'utf8');
const app = await readFile(new URL('../frontend/src/App.tsx', import.meta.url), 'utf8');
const detail = await readFile(new URL('../frontend/src/components/ItemDetailModal.tsx', import.meta.url), 'utf8');
const editor = await readFile(new URL('../frontend/src/components/ItemEditorModal.tsx', import.meta.url), 'utf8');
const modalFocus = await readFile(new URL('../frontend/src/hooks/useModalFocus.ts', import.meta.url), 'utf8');
const imageEditor = await readFile(new URL('../frontend/src/components/ImageEditPanel.tsx', import.meta.url), 'utf8');
function imageRequestContext() {
  return {
    requestPending: { current: false }, pendingSubmission: { current: undefined }, sourceJob: undefined,
    AbortController, setTimeout, clearTimeout, language: 'en', r: { uncertain: 'uncertain' },
    setSubmitting: () => {}, setSubmissionUncertain: () => {}, setPollPaused: () => {},
    setPrompt: () => {}, setStrokes: () => {}, setRedo: () => {},
    canApply: true, otherDraft: undefined, pendingEdits: false, revisions: [], revision: -1, notesMode: false, submittedMode: { current: 'whole' },
    setRevisions: () => {}, t: { erase: 'Erase', cutout: 'Cutout', resize: 'Size' },
  };
}

test('starting another erase stroke at the point limit keeps the current selection submittable', () => {
  const strokes = [{radius: .02, points: Array(9999).fill([.4, .4])}];
  const c = { editingLocked: false, notesMode: false, mode: 'erase', strokes, radius: .02,
    drawing: {current: undefined}, add: s => strokes.push(s), setCursor: () => {} };
  const start = handler(imageEditor, 'startArea', c);
  start([.5, .5]);
  assert.equal(strokes.length, 2);
  start([.6, .6]);
  assert.equal(strokes.reduce((total,s) => total+s.points.length,0), 10000);
});

test('image editor submits one canonical input and locks rapid apply activations', async () => {
  let finish;
  const calls = [];
  const c = {
    ...imageRequestContext(),
    locked: { current: false }, alive: { current: true }, prompt: ' change ', dimensions: [100, 80], mode: 'erase', strokes: [{ radius: .1, points: [[.3,.4]] }],
    result: { id: 'latest', result_path: 'generation-results/latest/result.png' }, image: { id: 'original' }, item: { id: 'source' }, ratio: '1:1',
    setBusy: () => {}, setError: () => {}, setJob: job => calls.push(job), l: { failed: 'failed' },
    api: { createGenerationJob: payload => { calls.push(payload); return new Promise(resolve => { finish = resolve; }); } },
  };
  const apply = handler(imageEditor, 'apply', c);
  const pending = apply(); await apply();
  c.strokes[0].points[0][0] = .9;
  assert.equal(calls.length, 1);
  assert.equal(calls[0].parameters.input_images.length, 1);
  assert.equal(calls[0].parameters.input_images[0].result_path, c.result.result_path);
  assert.equal(calls[0].parameters.input_images[0].image_id, undefined);
  assert.equal(calls[0].parameters.image_edit.strokes[0].points[0][0], .3);
  finish({ id: 'new' }); await pending;
  assert.equal(calls[1].id, 'new');
});

test('failed image edits retain last result and allow explicit retry only', async () => {
  const c = {
    ...imageRequestContext(),
    locked: { current: false }, alive: { current: true }, prompt: 'change', dimensions: [100,80], mode: 'whole', strokes: [], result: { id: 'last', result_path: 'last.png' }, image: {}, item: { id: 'source' }, ratio: '16:9',
    setBusy: () => {}, setError: () => {}, setJob: () => assert.fail('failed request cannot replace job'), l: { failed: 'failed' },
    api: { createGenerationJob: async () => { throw new Error('offline'); } },
  };
  await handler(imageEditor, 'apply', c)();
  assert.equal(c.result.id, 'last');
  assert.equal(c.locked.current, false);
});

test('pin and mark submit together with a neutral summary and frozen geometry', async () => {
  let payload;
  const c = { ...imageRequestContext(), notesMode: true, mode: 'pin', locked: { current: false }, alive: { current: true }, notes: [{ id: 8, kind: 'pin', radius: .1, points: [[0,1]], text: ' sky ' }, { id: 12, kind: 'mark', radius: .03, points: [[.2,.2],[.8,.2],[.5,.8]], text: ' grass ' }], item: { id: 'source' }, result: undefined, image: { id: 'original' }, ratio: '16:9', setBusy: () => {}, setError: () => {}, setJob: () => {}, api: { createGenerationJob: async value => { payload = value; return { id: 'notes-job' }; } } };
  await handler(imageEditor, 'apply', c)();
  assert.equal(payload.parameters.image_edit.mode, 'notes');
  assert.equal(payload.parameters.requested_aspect_ratio, 'auto');
  assert.equal(payload.prompt_text, 'Local edits');
  assert.equal(payload.parameters.image_edit.notes[0].text, 'sky');
  assert.equal(Object.hasOwn(payload.parameters.image_edit.notes[0], 'radius'), false);
  assert.equal(payload.parameters.image_edit.notes[1].radius, .03);
  assert.equal(payload.parameters.image_edit.notes[1].text, 'grass');
  assert.equal(payload.parameters.image_edit.notes[0].id, undefined);
  assert.equal(payload.parameters.image_edit.notes[1].kind, 'mark');
  c.notes[0].points[0][0] = .9;
  assert.equal(payload.parameters.image_edit.notes[0].points[0][0], 0);
});

test('notes keep stable IDs while enforcing 12 notes and per-note/global point limits', () => {
  const c = { editingLocked: false, notesMode: true, mode: 'pin', notes: [], radius: .04, nextNoteId: { current: 4 }, drawing: { current: undefined }, setSelectedNote: id => { c.selected = id; }, setCursor: () => {}, setNotes: fn => { c.notes = fn(c.notes); }, focusNote: () => {} };
  const start = handler(imageEditor, 'startArea', c);
  start([.1,.2]); start([.3,.4]);
  assert.ok(c.notes.every(note => note.kind === 'pin' && !Object.hasOwn(note, 'radius')));
  assert.equal(c.notes.map(note => note.id).join(','), '4,5');
  c.notes = c.notes.slice(1); start([.5,.6]);
  assert.equal(c.notes.map(note => note.id).join(','), '5,6');
  c.notes = Array.from({ length: 12 }, () => ({ points: [[0,0]] })); start([0,0]); assert.equal(c.notes.length, 12);
  c.notes = Array.from({ length: 10 }, () => ({ points: Array.from({ length: 1000 }, () => [0,0]) })); start([0,0]); assert.equal(c.notes.length, 10);
  c.mode = 'mark'; c.notes = [{ id: 8, kind: 'mark', points: Array.from({ length: 1000 }, () => [0,0]) }]; c.drawing.current = c.notes[0];
  start([.8,.8], true); assert.equal(c.notes[0].points.length, 1000);
});

test('resize validates local pixel bounds and keeps image dimensions out of notes requests', () => {
  const c = { otherDraft: undefined, dimensions: [100,80], mode: 'resize', size: [8192,1000], sizeDirty: true, notesMode: false };
  assert.equal(handler(imageEditor, 'canApply', c), true);
  c.size = [8193,100]; assert.equal(handler(imageEditor, 'canApply', c), false);
  c.size = [4001,4000]; assert.equal(handler(imageEditor, 'canApply', c), false);
  c.size = [100.5,80]; assert.equal(handler(imageEditor, 'canApply', c), false);
});

test('changing tool cannot move old marks onto a different revision', () => {
  const c = {mode:'whole', dimensions:[640,440], prompt:'move the tiger', notesMode:false,
    strokes:[], notes:[{kind:'pin', text:'eye'}], sizeEdited:false};
  c.otherDraft = handler(imageEditor, 'otherDraft', c);
  assert.equal(c.otherDraft, 'pin');
  assert.equal(handler(imageEditor, 'canApply', c), false);
  c.notes = []; c.otherDraft = handler(imageEditor, 'otherDraft', c);
  assert.equal(handler(imageEditor, 'canApply', c), true);
});

test('image editor save is serialized and creates a distinct new Library item', async () => {
  let finish;
  const calls = [];
  const c = { ...imageRequestContext(), locked: { current: false }, alive: { current: true }, result: { id: 'latest' }, item: { title: 'Original' }, language: 'en', l: { failed: 'failed' }, setSaving: () => {}, setError: () => {}, setResult: () => {}, onSaved: () => {}, api: { acceptGenerationJobAsNewItem: (id, payload) => { calls.push([id,payload]); return new Promise(resolve => { finish = resolve; }); } } };
  const save = handler(imageEditor, 'save', c);
  const pending = save(); await save();
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'latest');
  assert.equal(calls[0][1].title, 'Original · Edited');
  assert.equal(calls[0][1].notes, '');
  finish({ job: { id: 'latest', status: 'accepted' } }); await pending;
  assert.equal(c.locked.current, false);
});

test('saving an image edit preserves source reusable prompts without nested provenance', async () => {
  let payload;
  const c = { ...imageRequestContext(), locked: { current: false }, alive: { current: true }, result: { id: 'latest' }, item: { title: 'Original', prompts: [{ id: 'private-id', language: 'en', text: 'Reusable original', is_primary: true, is_original: true, provenance: { nested: 'not copied' } }] }, language: 'en', l: { failed: 'failed' }, setSaving: () => {}, setError: () => {}, setResult: () => {}, onSaved: () => {}, api: { acceptGenerationJobAsNewItem: async (_id, value) => { payload = value; return { job: { id: 'latest', status: 'accepted' } }; } } };
  await handler(imageEditor, 'save', c)();
  assert.equal(payload.prompts[0].text, 'Reusable original');
  assert.equal(payload.prompts[0].id, undefined);
  assert.equal(payload.prompts[0].provenance, undefined);
  assert.equal(payload.prompts[0].is_primary, true);
});

test('image editor X and Escape share inline discard/cancel and submission/save guards', () => {
  assert.match(imageEditor, /useModalFocus<HTMLDivElement>\(\(\) => \{ handleClose\(\); \}, \{ active \}\)/);
  assert.match(imageEditor, /onClick=\{\(\) => handleClose\(\)\}/);
  assert.doesNotMatch(imageEditor, /window\.confirm/);
  const c = { pendingEdits: false, revisions: [], revision:-1, requestPending: { current: false }, submitting: false, saving: false, prompt: '', strokes: [], result: undefined, pendingSubmission: { current: undefined }, job: undefined, closeDestination: undefined, closed: 0, history: 0 };
  c.setCloseDestination = value => { c.closeDestination = value; };
  c.onClose = () => { c.closed++; }; c.onHistory = () => { c.history++; };
  const close = handler(imageEditor, 'handleClose', c);
  assert.equal(close(), true); assert.equal(c.closeDestination, undefined);
  c.revisions = [{status:'succeeded'}]; // Currently looking at original, but the next version is unsaved.
  assert.equal(close(), false); assert.equal(c.closeDestination, false);
  c.revisions = []; handler(imageEditor, 'cancelClose', c)();
  for (const flag of ['request', 'submitting', 'saving']) {
    c.requestPending.current = flag === 'request'; c.submitting = flag === 'submitting'; c.saving = flag === 'saving';
    assert.equal(close(), false);
  }
  c.requestPending.current = false; c.submitting = false; c.saving = false;
  for (const dirty of [{ prompt: 'new' }, { strokes: [{ points: [[.5,.5]] }] }, { result: { status: 'succeeded' } }, { pendingSubmission: { current: { prompt_text: 'ambiguous' } } }]) {
    Object.assign(c, { prompt: '', strokes: [], result: undefined, pendingSubmission: { current: undefined }, job: undefined }, dirty);
    c.pendingEdits = !!c.prompt || c.strokes.length > 0;
    const before = c.closed;
    assert.equal(close(), false); assert.equal(c.closed, before); assert.equal(c.closeDestination, false);
    handler(imageEditor, 'cancelClose', c)(); assert.equal(c.closeDestination, undefined);
    assert.equal(close(), false); handler(imageEditor, 'discardAndClose', c)(); assert.equal(c.closed, before+1);
  }
  Object.assign(c, { pendingEdits: false, result: undefined, pendingSubmission: { current: undefined }, job: { id: 'running', status: 'running' } });
  assert.equal(close(true), true); assert.equal(c.history, 1); // Durable queued work is not lost by leaving.
  Object.assign(c, { prompt: '', strokes: [], result: { status: 'accepted' }, pendingSubmission: { current: undefined }, job: { status: 'succeeded' } });
  c.pendingEdits = false;
  c.closeDestination = undefined;
  assert.equal(close(), true); assert.equal(c.closeDestination, undefined);
});

test('inline image close confirmation focuses Keep editing and Escape cancels only the confirmation', () => {
  const c = { closeDestination: true, setCloseDestination: value => { c.closeDestination = value; } };
  const cancel = handler(imageEditor, 'cancelClose', c);
  let onEscape;
  const render = handler(imageEditor, 'CloseConfirmation', {
    recoveryLabels: { en: { discard: 'Discard?', keep: 'Keep editing', discardAction: 'Discard' } },
    useModalFocus: escape => { onEscape = escape; return { containerRef: {}, handleModalKeyDown: () => {} }; },
    React: { createElement: (type, props, ...children) => ({ type, props: props || {}, children }) },
  });
  const tree = render({ language: 'en', onCancel: cancel, onDiscard: () => assert.fail('Escape must not discard') });
  const nodes = [];
  const walk = node => { if (node && typeof node === 'object') { nodes.push(node); node.children?.forEach(walk); } }; walk(tree);
  assert.ok(nodes.some(node => node.props.role === 'alertdialog' && node.props['aria-modal'] === 'true'));
  const keep = nodes.find(node => node.props['data-modal-initial-focus']);
  assert.equal(keep.props.onClick, cancel); assert.equal(keep.children[0], 'Keep editing');
  const escape = handler(modalFocus, 'handleModalKeyDown', { onEscapeRef: { current: onEscape } });
  escape({ key: 'Escape', preventDefault: () => {}, stopPropagation: () => {} });
  assert.equal(c.closeDestination, undefined);
  assert.match(imageEditor, /inert=\{closeDestination !== undefined\}/);
});

test('pending next-edit draft B blocks stale save of image A and preserves its dirty-close guard', async () => {
  const c = { ...imageRequestContext(), pendingEdits: true, locked: { current: false }, alive: { current: true }, result: { id: 'A', status: 'succeeded' }, item: { title: 'Original' }, language: 'en', l: { failed: 'failed' }, prompt: 'Next B change', strokes: [{ radius: .1, points: [[.7,.4]] }], submitting: false, saving: false, job: { id: 'A', status: 'succeeded' }, setSaving: value => { c.saving = value; }, setError: () => {}, setResult: value => { c.result = value; }, onSaved: () => {}, api: { acceptGenerationJobAsNewItem: async () => assert.fail('pending B must block stale A save') } };
  c.setPrompt = () => assert.fail('saving A must not clear B prompt');
  c.setStrokes = () => assert.fail('saving A must not clear B selection');
  c.setRedo = () => assert.fail('saving A must not clear B history');
  await handler(imageEditor, 'save', c)();
  assert.equal(c.result.status, 'succeeded'); assert.equal(c.prompt, 'Next B change'); assert.equal(c.strokes.length, 1);
  c.setCloseDestination = value => { c.closeDestination = value; };
  c.onClose = () => assert.fail('B still needs confirmation'); c.onHistory = c.onClose;
  assert.equal(handler(imageEditor, 'handleClose', c)(), false); assert.equal(c.closeDestination, false);
});

test('ambiguous image submission retries the identical frozen payload without a new edit', async () => {
  const payloads = [];
  const c = { ...imageRequestContext(), locked: { current: false }, alive: { current: true }, prompt: '原本修改', language: 'zh_hant', dimensions: [100,80], mode: 'whole', strokes: [], result: undefined, image: { id: 'image' }, item: { id: 'item' }, ratio: 'auto', setBusy: () => {}, setError: () => {}, setJob: () => {}, l: { failed: 'failed' }, api: { createGenerationJob: async payload => { payloads.push(payload); if (payloads.length === 1) throw new Error('reply lost'); return { id: 'same-request-job' }; } } };
  c.setSubmissionUncertain = value => { c.uncertain = value; };
  const apply = handler(imageEditor, 'apply', c);
  await apply();
  assert.equal(c.uncertain, true); assert.equal(c.requestPending.current, false);
  c.prompt = 'changed after lost reply'; c.ratio = '16:9';
  await apply();
  assert.equal(payloads[0], payloads[1]);
  assert.equal(payloads[1].prompt_text, '原本修改'); assert.equal(payloads[1].prompt_language, 'zh_hant');
  assert.equal(c.pendingSubmission.current, undefined); assert.equal(c.uncertain, false);
  // The existing client retains its request ID until the acknowledgement succeeds.
  assert.match(imageEditor, /api\.createGenerationJob\(pendingSubmission.current, controller.signal\)/);
});

test('definitively rejected image submission releases frozen payload for correction', async () => {
  const c = { ...imageRequestContext(), locked: { current: false }, alive: { current: true }, prompt: 'English change', language: 'zh_hant', dimensions: [100,80], mode: 'whole', strokes: [], result: undefined, image: { id: 'image' }, item: { id: 'item' }, ratio: 'auto', setBusy: () => {}, setError: () => {}, setJob: () => {}, l: { failed: 'failed' }, api: { createGenerationJob: async payload => { assert.equal(payload.prompt_language, 'en'); throw Object.assign(new Error('invalid'), { status: 409 }); } } };
  c.setSubmissionUncertain = value => { c.uncertain = value; };
  await handler(imageEditor, 'apply', c)();
  assert.equal(c.pendingSubmission.current, undefined); assert.equal(c.uncertain, false); assert.equal(c.locked.current, false);
});

function imagePollingContext(responses) {
  const tasks = [];
  const calls = [];
  const c = {
    submittedMode: { current: 'whole' }, revisions: [], revision: -1, setRevisions: fn => { c.revisions = fn(c.revisions); }, setRevision: value => { c.revision = value; }, setSizeEdited: () => {},
    job: { id: 'original-job', status: 'running' }, pollPaused: false, locked: { current: true }, applied: { current: '' }, l: { failed: 'failed' }, r: { reconnecting: 'reconnecting', unreachable: 'unreachable' }, AbortController,
    setTimeout: (fn, delay) => { const task = { fn, delay, active: true }; tasks.push(task); return task; }, clearTimeout: task => { if (task) task.active = false; },
    setError: value => { c.error = value; }, setJob: value => { c.job = value; }, setPollPaused: value => { c.pollPaused = value; }, setBusy: value => { c.busy = value; },
    setPath: value => { c.path = value; }, setResult: value => { c.result = value; }, setStrokes: value => { c.strokes = value; }, setRedo: () => {}, setPrompt: value => { c.prompt = value; }, setDimensions: () => {}, setPollRetry: fn => { c.pollRetry = fn(c.pollRetry || 0); },
    api: { generationJob: async (id, signal) => { calls.push([id,signal]); const next = responses.shift(); if (next instanceof Error) throw next; return next; }, createGenerationJob: () => assert.fail('polling must never resubmit') },
  };
  c.tick = async () => { const task = tasks.find(t => t.active && t.delay !== 12000); assert.ok(task, 'missing scheduled poll'); task.active = false; await task.fn(); };
  c.pending = () => tasks.filter(t => t.active && t.delay !== 12000).length;
  c.calls = calls;
  c.fireReadTimeout = () => { const task = tasks.find(t => t.active && t.delay === 12000); assert.ok(task); task.active = false; task.fn(); };
  return c;
}

test('image poll transient failures are visible and recover the same job', async () => {
  const c = imagePollingContext([new Error('offline'), { id: 'original-job', status: 'running' }, new Error('offline again'), { id: 'original-job', status: 'succeeded', result_path: 'result.png' }]);
  const cleanup = handler(imageEditor, 'pollEffect', c)();
  await c.tick(); assert.equal(c.error, 'reconnecting');
  await c.tick(); assert.equal(c.error, '');
  await c.tick(); assert.equal(c.pollPaused, false);
  await c.tick(); assert.equal(c.job.status, 'succeeded'); assert.equal(c.pending(), 0);
  handler(imageEditor, 'pollEffect', c)();
  assert.equal(c.path, 'result.png'); assert.equal(c.prompt, ''); assert.equal(c.locked.current, false);
  assert.ok(c.calls.every(([id]) => id === 'original-job'));
  cleanup();
});

test('image poll persistent failures stop after three and reconnect without resubmitting', async () => {
  const c = imagePollingContext([new Error('offline'), new Error('offline'), new Error('offline')]);
  const cleanup = handler(imageEditor, 'pollEffect', c)();
  await c.tick(); await c.tick(); await c.tick();
  assert.equal(c.error, 'unreachable'); assert.equal(c.pollPaused, true); assert.equal(c.pending(), 0); assert.equal(c.calls.length, 3);
  cleanup();
  handler(imageEditor, 'retryPoll', c)(); assert.equal(c.pollPaused, false); assert.equal(c.pollRetry, 1);
  c.api.generationJob = async id => { assert.equal(id, 'original-job'); return { id, status: 'succeeded', result_path: 'recovered.png' }; };
  const retryCleanup = handler(imageEditor, 'pollEffect', c)(); await c.tick();
  handler(imageEditor, 'pollEffect', c)(); assert.equal(c.path, 'recovered.png');
  retryCleanup();
});

test('closing image polling aborts the read and ignores late results', async () => {
  const c = imagePollingContext([]);
  let finish;
  let signal;
  c.api.generationJob = (_id, requestSignal) => { signal = requestSignal; return new Promise(resolve => { finish = resolve; }); };
  const cleanup = handler(imageEditor, 'pollEffect', c)();
  const pending = c.tick(); cleanup();
  assert.equal(signal.aborted, true);
  finish({ id: 'original-job', status: 'succeeded', result_path: 'late.png' }); await pending;
  assert.equal(c.job.status, 'running'); assert.equal(c.path, undefined); assert.equal(c.pending(), 0);
});

test('hung image polling reads are aborted and bounded to three attempts', async () => {
  const c = imagePollingContext([]);
  let attempts = 0;
  c.api.generationJob = (id, signal) => { assert.equal(id, 'original-job'); attempts++; return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('timeout')))); };
  const cleanup = handler(imageEditor, 'pollEffect', c)();
  for (let i = 0; i < 3; i++) { const pending = c.tick(); c.fireReadTimeout(); await pending; }
  assert.equal(attempts, 3); assert.equal(c.pollPaused, true); assert.equal(c.pending(), 0);
  cleanup();
});

test('hung image submit/save time out without losing result or trapping close forever', async () => {
  for (const action of ['apply', 'save']) {
    let timeout;
    const c = { ...imageRequestContext(), locked: { current: false }, alive: { current: true }, prompt: 'change', dimensions: [100,80], mode: 'whole', strokes: [], result: { id: 'previous', status: 'succeeded', result_path: 'previous.png' }, image: {}, item: { id: 'item', title: 'Original' }, ratio: 'auto', submitting: false, saving: false, setBusy: () => {}, setError: () => {}, setJob: () => assert.fail('no acknowledgement'), setResult: () => assert.fail('no save acknowledgement'), onSaved: () => assert.fail('no save acknowledgement'), l: { failed: 'failed' }, setTimeout: (fn, delay) => { assert.equal(delay, 20000); timeout = fn; }, clearTimeout: () => {} };
    c.setSubmitting = value => { c.submitting = value; }; c.setSaving = value => { c.saving = value; };
    c.setCloseDestination = value => { c.closeDestination = value; }; c.onClose = () => assert.fail('unsaved result requires confirmation');
    const hang = signal => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('timeout'))));
    c.api = { createGenerationJob: (_payload, signal) => hang(signal), acceptGenerationJobAsNewItem: (_id, _payload, signal) => hang(signal) };
    const pending = handler(imageEditor, action, c)();
    assert.equal(handler(imageEditor, 'handleClose', c)(), false); assert.equal(c.closeDestination, undefined);
    timeout(); await pending;
    assert.equal(c.requestPending.current, false); assert.equal(c.locked.current, false);
    assert.equal(c.result.id, 'previous');
    assert.equal(handler(imageEditor, 'handleClose', c)(), false); assert.equal(c.closeDestination, false);
  }
});
function handler(source, name, context) {
  if (source === generation) {
    context.editSessionStatus ??= { current: {} };
    context.editResults ??= [];
    if (!['resumeOwnedEdit', 'hasProtectedEditSession'].includes(name)) {
      context.resumeOwnedEdit ??= handler(generation, 'resumeOwnedEdit', context);
      context.hasProtectedEditSession ??= handler(generation, 'hasProtectedEditSession', context);
    }
  }
  if (source === imageEditor) {
    if (!Object.hasOwn(context, 'sourceJob')) context.sourceJob = undefined;
    if (!Object.hasOwn(context, 'heldDraft')) Object.defineProperty(context, 'heldDraft', { get: () => Boolean(context.pendingEdits && !(context.busy && context.job && ['queued', 'running'].includes(context.job.status) && !context.pendingSubmission?.current)) });
    if (!Object.hasOwn(context, 'unsavedVersions')) Object.defineProperty(context, 'unsavedVersions', { get: () => (context.revisions?.length ? context.revisions : context.result ? [context.result] : []).filter(step => step.status !== 'accepted' && !step.accepted_image_id).length });
  }
  const tree = ts.createSourceFile('component.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let expression;
  function visit(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(tree) === name) expression = node.initializer;
    if (ts.isFunctionDeclaration(node) && node.name?.getText(tree) === name) expression = node;
    ts.forEachChild(node, visit);
  }
  visit(tree);
  assert.ok(expression, `Missing handler ${name}`);
  const code = ts.transpileModule(`(${expression.getText(tree).replace(/^export\s+/, '')})`, { compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React } }).outputText;
  return vm.runInNewContext(code, context);
}
function draftContext(overrides = {}) {
  const context = {
    busy: false, isClosing: false, isHistoryReview: false,
    editSessionStatus: { current: {} }, editCopy: { loss: 'Lose ${count} edited versions?' },
    promptText: 'draft', editAttachments: [{ id: 'ref' }], templateValues: {},
    openingDraftRef: { current: { prompt: 'draft', attachmentIds: 'ref', templateValues: {} } },
    t: value => value, confirms: 0, allowDiscard: false,
    setIsClosing: value => { context.isClosing = value; },
    window: { confirm: () => { context.confirms++; return context.allowDiscard; } },
    ...overrides,
  };
  context.hasUnsubmittedDraft = handler(generation, 'hasUnsubmittedDraft', context);
  return context;
}

test('generated editor submits the selected version without saving the base or requiring a library item', async () => {
  const payloads = [];
  const c = { ...imageRequestContext(), sourceJob: { id: 'base', result_path: 'generation-results/base/result.png' },
    item: undefined, image: undefined, result: undefined, locked: { current: false }, alive: { current: true },
    mode: 'whole', prompt: 'Change sky', ratio: 'auto', setBusy: () => {}, setError: () => {}, setJob: () => {},
    api: { createGenerationJob: async payload => { payloads.push(payload); return { id: 'edit' }; } } };
  await handler(imageEditor, 'apply', c)();
  assert.equal(payloads[0].source_item_id, undefined);
  assert.equal(payloads[0].parameters.input_images[0].result_path, c.sourceJob.result_path);
  c.locked.current = false; c.result = { id: 'v1', result_path: 'generation-results/v1/result.png' };
  await handler(imageEditor, 'apply', c)();
  assert.equal(payloads[1].parameters.input_images[0].result_path, c.result.result_path);
  assert.equal(payloads.length, 2);
});

test('generator close counts every session once, preserves cancellation, and allows durable jobs', () => {
  const c = draftContext({ editSessionStatus: { current: {
    first: { unsavedVersions: 2, pendingDraft: true, blocking: false },
    second: { unsavedVersions: 1, pendingDraft: false, blocking: false },
  } } });
  let message;
  c.window.confirm = text => { message = text; c.confirms++; return c.allowDiscard; };
  const close = handler(generation, 'handleClose', c);
  assert.equal(close(), false); assert.equal(message, 'Lose 3 edited versions?');
  assert.equal(c.confirms, 1); assert.equal(c.isClosing, false);
  c.allowDiscard = true; assert.equal(close(), true); assert.equal(c.confirms, 2);
  const safe = draftContext({ editSessionStatus: { current: { submitted: { unsavedVersions: 0, pendingDraft: false, blocking: false } } } });
  assert.equal(handler(generation, 'handleClose', safe)(), true); assert.equal(safe.confirms, 0);
  const submitting = draftContext({ editSessionStatus: { current: { submitted: { unsavedVersions: 0, pendingDraft: false, blocking: true } } } });
  assert.equal(handler(generation, 'handleClose', submitting)(), false); assert.equal(submitting.confirms, 0);
});

test('generated editor return preserves its session while library close checks older unsaved versions', () => {
  const c = { ...imageRequestContext(), sourceJob: { id: 'base' }, submitting: false, saving: false,
    pendingEdits: true, revisions: [{ id: 'v1', status: 'succeeded' }, { id: 'v2', status: 'accepted' }],
    setCloseDestination: () => assert.fail('return is not a destructive close'), onClose: () => { c.returned = true; } };
  assert.equal(handler(imageEditor, 'handleClose', c)(), true); assert.equal(c.returned, true);
  c.sourceJob = undefined; c.pendingEdits = false; c.setCloseDestination = destination => { c.destination = destination; };
  assert.equal(handler(imageEditor, 'handleClose', c)(), false); assert.equal(c.destination, false);
});

test('version completion appends a branch without erasing later versions', () => {
  const revisions = [{ id: 'v1' }, { id: 'v2' }];
  const c = { job: { id: 'v3', status: 'succeeded', result_path: 'v3.png' }, applied: { current: '' },
    revisions, revision: 0, submittedMode: { current: 'whole' }, locked: { current: true },
    setPath: () => {}, setResult: () => {}, setDimensions: () => {}, setPrompt: () => {}, setBusy: () => {},
    setRevisions: fn => { c.revisions = fn(c.revisions); }, setRevision: value => { c.revision = value; } };
  handler(imageEditor, 'pollEffect', c)();
  assert.equal(c.revisions.map(step => step.id).join(','), 'v1,v2,v3'); assert.equal(c.revision, 2);
});

test('source discard and retry cannot strand pending or running editor sessions', async () => {
  for (const session of [{ unsavedVersions: 1 }, { pendingDraft: true }, { running: true }, { blocking: true }]) {
    for (const name of ['discardJob', 'discardAndRetryJob']) {
      const c = { busy: false, editSessionStatus: { current: { base: session } },
        ensureBatchReviewSession: () => assert.fail('protected source cannot reach mutation'),
      };
      await handler(generation, name, c)({ id: 'base' });
    }
  }
});

test('history revision mutations and nested editing route to the owning session', async () => {
  for (const childId of ['v1', 'v2', 'running-child']) {
    for (const name of ['previewHistoryJob', 'acceptAttach', 'acceptIntoGroupedItem', 'openSaveAsNewReview', 'acceptAsNew', 'cancelJob', 'discardJob', 'discardAndRetryJob', 'retryFailedJob', 'markStaleRunningJobFailed']) {
      const c = { editSessionStatus: { current: { original: { childJobIds: ['v1', 'v2', 'running-child'] } } },
        reviewJob: { id: childId }, setEditingResultId: id => { c.owner = id; }, setShowHistoryDrawer: open => { c.historyOpen = open; },
        setBusy: () => assert.fail('session-owned revision must not mutate independently'),
      };
      await handler(generation, name, c)({ id: childId });
      assert.equal(c.owner, 'original', `${name}: ${childId}`); assert.equal(c.historyOpen, false);
    }
  }
  const c = { editSessionStatus: { current: { original: { childJobIds: ['v1'] } } } };
  assert.equal(handler(generation, 'resumeOwnedEdit', c)({ id: 'original' }), false);
  assert.equal(handler(generation, 'resumeOwnedEdit', c)({ id: 'unrelated' }), false);
  assert.match(generation, /onClick=\{\(\) => \{ if \(resumeOwnedEdit\(job\)\) return; setEditResults/);
});

test('generated edited save preserves actual generation prompt rather than gallery source prompt', async () => {
  let payload;
  const c = { ...imageRequestContext(), locked: { current: false }, alive: { current: true }, result: { id: 'v1', status: 'succeeded', result_path: 'v1.png' },
    item: { title: 'Source', prompts: [{ text: 'Gallery prompt' }] }, sourceJob: { id: 'technical-job-id', prompt_language: 'en', prompt_text: 'Actual generated prompt' },
    setSaving: () => {}, setError: () => {}, setResult: () => {}, onSaved: () => {},
    api: { acceptGenerationJobAsNewItem: async (_id, value) => { payload = value; return { job: { id: 'v1', status: 'accepted' } }; } } };
  await handler(imageEditor, 'save', c)();
  assert.equal(payload.prompts[0].text, 'Actual generated prompt');
  assert.equal(payload.prompts[0].is_original, true);
  assert.doesNotMatch(payload.title, /technical-job-id/);
});

test('history review cannot bypass dirty prompt, attachment or template cancellation', () => {
  for (const change of [{ promptText: 'edited' }, { editAttachments: [] }, { templateValues: { subject: 'cat' } }]) {
    const c = draftContext({ ...change, isHistoryReview: true });
    const close = handler(generation, 'handleClose', c);
    assert.equal(close(), false);
    assert.equal(c.confirms, 1);
    assert.equal(c.isClosing, false);
    c.allowDiscard = true;
    assert.equal(close(), true);
    assert.equal(c.isClosing, true);
  }
  const clean = draftContext({ isHistoryReview: true });
  assert.equal(handler(generation, 'handleClose', clean)(), true);
  assert.equal(clean.confirms, 0);
});

test('view saved target does not navigate after cancelled draft discard', () => {
  for (const allowed of [false, true]) {
    const pendingAcceptedRef = { current: undefined };
    const calls = [];
    const open = handler(generation, 'openReviewTarget', {
      pendingAcceptedRef, t: value => value,
      handleClose: (...args) => { calls.push(args); return allowed; },
    });
    open('saved-item', 'Saved');
    assert.deepEqual(calls, [[]]);
    assert.equal(pendingAcceptedRef.current?.item.id, allowed ? 'saved-item' : undefined);
  }
});

test('submitted template values are clean but later edits and cleared values remain dirty', () => {
  const c = draftContext({ templateValues: { subject: 'cup' } });
  c.openingDraftRef.current.templateValues = { subject: 'cup' };
  assert.equal(c.hasUnsubmittedDraft(), false);
  c.templateValues = { subject: 'cat' };
  assert.equal(c.hasUnsubmittedDraft(), true);
  c.templateValues = {};
  assert.equal(c.hasUnsubmittedDraft(), true);
});

test('replacing an unsent draft can be cancelled before any state changes', () => {
  const c = draftContext({ promptText: 'new unsent prompt' });
  handler(generation, 'useJobAsDraft', c)({ id: 'old-job' });
  assert.equal(c.confirms, 1);
  assert.equal(c.promptText, 'new unsent prompt');
});

test('generation acknowledgement rebaselines the submitted snapshot, not edits typed while waiting', async () => {
  let resolve;
  const c = draftContext({ promptText: 'submitted A', templateValues: { subject: 'cup' } });
  Object.assign(c, {
    createJobInFlightRef: { current: false }, hasMissingTemplateValues: false,
    resolvedPrompt: 'submitted A', selectedProviderCanGenerateDraft: true,
    provider: 'openai_codex_oauth_native', batchReviewSession: undefined, batchReviewPaused: false,
    jobsRequestRef: { current: 0 }, defaultPrompt: '', defaultPromptLanguage: 'en', item: undefined,
    hasTemplateVariables: false, selectedProvider: undefined, aspectRatio: 'auto', quality: 'high',
    imageAttachmentPayload: () => [], setBusy: () => {}, setMessage: value => { c.message = value; },
    setGenerationCountMenuOpen: () => {}, setHistoryReviewJobId: () => {}, invalidateGenerationSetRequest: () => {},
    setActiveGenerationSetSafely: () => {}, invalidateGenerationRefreshRequests: () => {}, updateGenerationJobs: () => {},
    setBatchReviewSession: () => {}, setBatchReviewPaused: () => {}, setPendingRetryJobIds: () => {}, setActiveJobId: () => {},
    onQueueChangedRef: { current: undefined }, api: { createGenerationJob: () => new Promise(done => { resolve = done; }) },
    window: { requestAnimationFrame: () => {} },
  });
  const pending = handler(generation, 'createJob', c)();
  c.promptText = 'new B';
  c.templateValues = { subject: 'cat' };
  resolve({ id: 'created', status: 'queued' });
  await pending;
  assert.equal(c.openingDraftRef.current.prompt, 'submitted A');
  assert.equal(c.openingDraftRef.current.templateValues.subject, 'cup');
  assert.equal(c.hasUnsubmittedDraft(), true);
  assert.equal(c.message, '');
  c.promptText = 'submitted A'; c.templateValues = { subject: 'cup' };
  assert.equal(c.hasUnsubmittedDraft(), false);
});

test('editor locks native fields while saving and keeps a focus destination', () => {
  assert.match(editor, /<fieldset className="editor-grid" disabled=\{saving \|\| deleting\}>/);
  assert.match(editor, /if \(saving \|\| deleting\) editorDialogRef\.current\?\.focus/);
});

test('both retry paths preserve edits made while the request is pending', async () => {
  for (const name of ['discardAndRetryJob', 'retryFailedJob']) {
    let resolve;
    const c = draftContext({ promptText: 'unsent B' });
    const pendingApi = () => new Promise(done => { resolve = done; });
    const overwrite = () => { throw new Error('Retry must not replace the composer'); };
    Object.assign(c, {
      allowDiscard: true, canRetryFailedJob: () => true, ensureBatchReviewSession: () => undefined,
      setBusy: () => {}, setActiveJobId: () => {}, setMessage: () => {},
      invalidateGenerationRefreshRequests: () => {}, updateGenerationJobs: update => update([]),
      setFocusedJobHighlightId: () => {}, onQueueChangedRef: {}, setHistoryReviewJobId: () => {},
      setPromptText: overwrite, setEditAttachments: overwrite, setAspectRatio: overwrite, setTemplateValues: overwrite,
      setQuality: overwrite, setProvider: overwrite,
      refreshJobs: () => { throw new Error('Unexpected retry failure'); },
      api: { discardAndRetryGenerationJob: pendingApi, retryGenerationJob: pendingApi },
    });
    const pending = handler(generation, name, c)({ id: 'old-A' });
    c.promptText = 'newer C'; c.templateValues = { subject: 'latest' };
    resolve(name === 'discardAndRetryJob' ? { retry_job: { id: 'retry' }, discarded_job: { id: 'old-A' } } : { id: 'retry' });
    await pending;
    assert.equal(c.promptText, 'newer C');
    assert.equal(c.templateValues.subject, 'latest');
    assert.equal(c.editAttachments[0].id, 'ref');
  }
});

test('history results expose prompt and position rather than identical configuration-only names', () => {
  assert.match(generation, /visibleJobs\.map\(\(job, index\)/);
  assert.match(generation, /aria-label=\{`\$\{t\('result'\)\} \$\{index \+ 1\}: \$\{jobPrompt\(job\)\.slice\(0, 100\)\}/);
});

test('history focus restores only after the closed drawer has committed', () => {
  const tree = ts.createSourceFile('component.tsx', generation, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let effect;
  function visit(node) {
    if (ts.isCallExpression(node) && node.expression.getText(tree) === 'useEffect'
      && node.arguments[0]?.getText(tree).includes('if (showHistoryDrawer || !historyFocusReturnPendingRef.current)')) effect = node.arguments[0];
    ts.forEachChild(node, visit);
  }
  visit(tree);
  assert.ok(effect);
  const code = ts.transpileModule(`(${effect.getText(tree)})`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  for (const showHistoryDrawer of [true, false]) {
    for (const pending of [true, false]) {
      let focused = 0;
      const context = { showHistoryDrawer, historyFocusReturnPendingRef: { current: pending }, historyTriggerRef: { current: null },
        generationDialogRef: { current: { querySelector: () => ({ focus: () => { focused++; } }) } } };
      vm.runInNewContext(code, context)();
      assert.equal(focused, !showHistoryDrawer && pending ? 1 : 0);
      if (focused) assert.equal(context.historyFocusReturnPendingRef.current, false);
    }
  }
});

test('accepting a result never closes the composer, and records only that job target', () => {
  for (const isHistoryReview of [true, false]) {
    const pendingAcceptedRef = { current: undefined };
    const notifications = [];
    const closes = [];
    let targets = {};
    const save = handler(generation, 'queueAccepted', {
      isHistoryReview, pendingAcceptedRef,
      onAcceptedRef: { current: (...args) => notifications.push(args) },
      handleClose: (...args) => closes.push(args),
      setAcceptedTargets: update => { targets = update(targets); },
    });
    save({ id: 'saved', title: 'Saved item' }, 'saved message', 'job-A');
    assert.equal(closes.length, 0);
    assert.equal(pendingAcceptedRef.current, undefined);
    assert.deepEqual(notifications, [[undefined, 'saved message']]);
    assert.equal(targets['job-A'].id, 'saved');
    assert.equal(targets['job-B'], undefined);
  }
});

test('discard and regenerate runs directly without confirmation and still respects busy state', async () => {
  const calls = [];
  const context = {
    busy: false, t: value => value,
    window: { confirm: () => { throw new Error('Must not prompt'); } },
    ensureBatchReviewSession: () => { calls.push('review'); },
    api: { discardAndRetryGenerationJob: async () => { calls.push('api'); return { retry_job: { id: 'retry' }, discarded_job: { id: 'result' } }; } },
    setBusy: value => { calls.push(`busy:${value}`); },
    setActiveJobId: () => {}, setMessage: () => {},
    invalidateGenerationRefreshRequests: () => {}, updateGenerationJobs: update => update([]),
    setFocusedJobHighlightId: () => {}, onQueueChangedRef: {}, setHistoryReviewJobId: () => {},
    refreshJobs: () => { throw new Error('Unexpected failure'); },
  };
  await handler(generation, 'discardAndRetryJob', context)({ id: 'result' });
  assert.deepEqual(calls, ['review', 'busy:true', 'api', 'busy:false']);
  context.busy = true;
  await handler(generation, 'discardAndRetryJob', context)({ id: 'result' });
  assert.deepEqual(calls, ['review', 'busy:true', 'api', 'busy:false']);
});

test('generation details suppress duplicated prompts but retain distinct historical text', async () => {
  const item = { prompts: [{ text: 'Original text' }, { text: '翻譯' }] };
  for (const [text, expected] of [[undefined, false], ['', false], ['  ', false], [' Original text\n', false], ['翻譯', false], ['Earlier prompt', true]]) {
    assert.equal(handler(detail, 'hasDistinctGenerationPrompt', { item, selectedImage: { generation_prompt_text: text } }), expected);
  }
  assert.match(detail, /selectedImage\?\.generation_job_id && canGenerate && <button[^>]*generation-history-link/);
  assert.match(detail, /className="prompt-generate-action"[^\n]*aria-label=\{t\('reusePrompt'\)\} title=\{t\('reusePrompt'\)\}>\{imageGenerateIcon\}<\/button>/);
  assert.doesNotMatch(detail, /prompt-panel-footer|mobile-generate-variant-label/);
  assert.doesNotMatch(detail, /prompt-copy-(?:label|full-label|short-label)/);
  assert.match(detail, /<span className="prompt-block-actions">[\s\S]*?className="prompt-copy-icon"[\s\S]*?className="prompt-edit-icon"[\s\S]*?className="prompt-generate-action"[\s\S]*?<\/span>/);
  assert.doesNotMatch(detail, /<strong>\{t\('cardPrompt'\)\}<\/strong>/);
  const styles = await readFile(new URL('../frontend/src/styles.css', import.meta.url), 'utf8');
  assert.match(styles, /\.detail-side \.prompt-panel-body\{max-height:min\(50dvh,480px\);overflow-y:auto/);
  assert.match(styles, /\.detail-side \.prompt-language-tabs\.tabs\{display:flex;flex:0 0 auto/);
  assert.match(styles, /@media\(max-width:360px\)\{\.detail-side \.prompt-language-tabs\.tabs\{gap:0\}\.detail-side \.prompt-language-tabs\.tabs button\{flex-basis:36px;width:36px;min-width:36px\}\}/);
});

test('detail toolbar keeps distinct generation silhouettes and accessible single-line language tabs', () => {
  assert.match(detail, /const imageEditIcon = <svg width="20" height="20"[^\n]*strokeWidth="1.75"/);
  assert.match(detail, /const imageGenerateIcon = <WandSparkles size=\{20\} strokeWidth=\{1.75\} aria-hidden="true"/);
  assert.doesNotMatch(detail, /className="prompt-origin-label"/);
  assert.match(detail, /aria-label=\{`\$\{LANG_LABELS\[promptLanguage\][^\n]*t\('origin'\)/);
  assert.match(detail, /title=\{isOriginalPrompt \? t\('origin'\)/);
  assert.match(detail, /className="detail-identity"/);
});

test('mobile toast clears the fixed command dock and respects the safe area', async () => {
  const styles = await readFile(new URL('../frontend/src/styles.css', import.meta.url), 'utf8');
  assert.match(styles, /\.toast\{bottom:calc\(84px \+ env\(safe-area-inset-bottom\)\);max-width:calc\(100vw - 24px\)\}/);
});

test('composer keeps a visible prompt label after typing', () => {
  assert.match(generation, /<label className="generation-prompt-label" htmlFor="generation-prompt-input">/);
  assert.match(generation, /<textarea id="generation-prompt-input"[^\n]*aria-label=\{t\('generationPrompt'\)\}/);
});

test('provider readiness stays loading until the request settles and ignores an unmounted response', async () => {
  const tree = ts.createSourceFile('component.tsx', generation, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let effect;
  function visit(node) {
    if (ts.isCallExpression(node) && node.expression.getText(tree) === 'useEffect'
      && node.getText(tree).includes('api.generationProviders()')) effect = node;
    ts.forEachChild(node, visit);
  }
  visit(tree);
  assert.ok(effect);
  const code = ts.transpileModule(effect.getText(tree), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  for (const outcome of ['success', 'failure', 'unmounted']) {
    let resolve, reject, cleanup;
    const request = new Promise((yes, no) => { resolve = yes; reject = no; });
    const loading = [], providers = [];
    vm.runInNewContext(code, {
      useEffect: callback => { cleanup = callback(); }, api: { generationProviders: () => request },
      setProvidersLoading: value => loading.push(value), setProviders: value => providers.push(value),
      setProvider: () => {}, providerCanGenerate: () => true, defaultAiProvider: 'openai_codex_oauth_native',
      item: undefined, initialJobId: undefined, refreshStatus: () => {},
      jobsRequestRef: { current: 0 }, statusRefreshRequestRef: { current: 0 }, statusRefreshBusyRef: { current: false },
    });
    assert.deepEqual(loading, [true]);
    if (outcome === 'unmounted') cleanup();
    if (outcome === 'failure') reject(new Error('unavailable'));
    else resolve([{ provider: 'openai_codex_oauth_native' }]);
    await new Promise(done => setImmediate(done));
    assert.deepEqual(loading, outcome === 'unmounted' ? [true] : [true, false]);
    assert.equal(providers.length, outcome === 'unmounted' ? 0 : 1);
  }
  assert.match(generation, /const selectedProviderCanGenerate = !providersLoading && providerCanGenerate\(selectedProvider\)/);
  assert.match(generation, /!providersLoading && !selectedProviderCanGenerateDraft && <div className="generation-provider-status"/);
});

test('pending generated-image save announces saving instead of an inert save action', () => {
  assert.match(generation, /aria-label=\{t\('saveGeneratedImageAsNew'\)\}\s+aria-busy=\{busy\}/);
  const expression = generation.match(/onClick=\{acceptAsNew\} disabled=\{busy\}>\{([^\n]+)\}<\/button>/)?.[1];
  assert.ok(expression);
  for (const [busy, hasNext, expected] of [[true, true, 'saving'], [true, false, 'saving'], [false, true, 'saveAndContinue'], [false, false, 'confirmSave']]) {
    assert.equal(vm.runInNewContext(expression, { busy, batchReviewSession: {}, generationReviewNext: () => hasNext, jobs: [], reviewJob: { id: 'job' }, t: key => key }), expected);
  }
});

test('detail generation cannot leave an unconfirmed prompt edit or pending save', () => {
  const calls = [];
  const context = { item: { id: 'item' }, copyText: 'saved prompt', prompt: { text: 'saved prompt', language: 'en' }, selectedImage: { id: 'image' }, onGenerate: (...args) => calls.push(args), editingPromptLanguage: 'en', inlineMutationBusy: false };
  const generate = handler(detail, 'generateFromSelection', context);
  generate(false); generate(true);
  assert.equal(calls.length, 0);
  context.editingPromptLanguage = undefined; context.inlineMutationBusy = true;
  generate(false); generate(true);
  assert.equal(calls.length, 0);
  context.inlineMutationBusy = false;
  generate(false); generate(true);
  assert.equal(calls.length, 2);
  assert.equal(calls[0][1].promptText, 'saved prompt');
  assert.equal(calls[0][1].referenceImage, undefined);
  assert.equal(calls[1][1].referenceImage.id, 'image');
  assert.equal((detail.match(/disabled=\{editingPromptLanguage !== undefined \|\| inlineMutationBusy\}/g) || []).length, 3);
});

test('failed generated-result save retains metadata and permits a successful retry', async () => {
  const reviewJob = { id: 'A', result_path: 'result.png' };
  const metadataDraft = { title: 'My draft', notes: 'keep notes', prompts: [{ text: 'keep prompt' }] };
  let attempt = 0;
  const accepted = [];
  const context = {
    reviewJob, metadataDraft, metadataTagsText: 'cat, art', busy: false, acceptAsNewInFlightRef: { current: false },
    ensureBatchReviewSession: () => undefined, t: value => value,
    api: { acceptGenerationJobAsNewItem: async (id, payload) => {
      assert.equal(id, 'A');
      assert.equal(payload.title, 'My draft');
      assert.equal(payload.notes, 'keep notes');
      assert.equal(payload.prompts[0].text, 'keep prompt');
      assert.deepEqual(Array.from(payload.tags), ['cat', 'art']);
      if (++attempt === 1) throw new Error('save failed');
      return { job: { ...reviewJob, status: 'accepted' }, item: { id: 'saved' } };
    } },
    setBusy: value => { context.busy = value; },
    setMessage: value => { context.message = value; },
    setReviewJob: value => { context.reviewJob = value; },
    setMetadataDraft: value => { context.metadataDraft = value; },
    setMetadataTagsText: value => { context.metadataTagsText = value; },
    setMetadataTagQuery: () => {}, invalidateGenerationRefreshRequests: () => {},
    setActiveGenerationSet: () => {}, updateGenerationJobs: () => [],
    onQueueChangedRef: { current: () => {} },
    queueAccepted: (...args) => accepted.push(args),
  };
  await handler(generation, 'acceptAsNew', context)();
  assert.equal(context.reviewJob, reviewJob);
  assert.equal(context.metadataDraft, metadataDraft);
  assert.equal(context.metadataTagsText, 'cat, art');
  assert.equal(context.busy, false);
  assert.ok(context.message);
  assert.equal(accepted.length, 0);
  await handler(generation, 'acceptAsNew', context)();
  assert.equal(attempt, 2);
  assert.equal(context.reviewJob, undefined);
  assert.equal(context.metadataDraft, undefined);
  assert.equal(accepted[0][2], 'A');
});

test('rapid save activation sends one request and unlocks after a lost response', async () => {
  let rejectRequest;
  let requests = 0;
  const context = {
    reviewJob: { id: 'result-A', result_path: 'result.png' },
    metadataDraft: { title: 'Keep this title', prompts: [{ text: 'Keep this prompt' }] },
    metadataTagsText: 'keep', busy: false, acceptAsNewInFlightRef: { current: false },
    ensureBatchReviewSession: () => undefined,
    // React state updates do not change the current render's captured busy value.
    setBusy: () => {}, setMessage: value => { context.message = value; }, t: key => key,
    api: { acceptGenerationJobAsNewItem: () => {
      requests++;
      return new Promise((_, reject) => { rejectRequest = reject; });
    } },
  };
  const save = handler(generation, 'acceptAsNew', context);
  const first = save();
  const second = save();
  const simultaneous = requests;
  rejectRequest(new Error('Connection lost'));
  // Do not await the first promise on the unfixed implementation: it was overwritten.
  await second;
  assert.equal(simultaneous, 1);
  await first;
  assert.equal(context.acceptAsNewInFlightRef.current, false);
  assert.equal(context.metadataDraft.title, 'Keep this title');
  assert.equal(context.reviewJob.result_path, 'result.png');
  assert.ok(context.message);
  const retry = save();
  assert.equal(requests, 2);
  rejectRequest(new Error('Still offline'));
  await retry;
  assert.equal(context.acceptAsNewInFlightRef.current, false);
});

test('failed provider retry and status refresh preserve the composer and result context', async () => {
  const c = draftContext({ promptText: 'Unsent changes', templateValues: { subject: 'vase' } });
  const job = { id: 'failed-A', status: 'failed', prompt_text: 'Original request' };
  Object.assign(c, {
    ensureBatchReviewSession: () => undefined, canRetryFailedJob: () => true,
    setBusy: value => { c.busy = value; }, setActiveJobId: value => { c.activeJobId = value; },
    setMessage: value => { c.message = value; },
    api: { retryGenerationJob: async () => { throw new Error('Network unavailable'); } },
    refreshJobs: async () => { throw new Error('Still offline'); },
  });
  await handler(generation, 'retryFailedJob', c)(job);
  assert.equal(c.busy, false);
  assert.equal(c.activeJobId, 'failed-A');
  assert.equal(c.promptText, 'Unsent changes');
  assert.equal(c.templateValues.subject, 'vase');
  assert.equal(c.editAttachments[0].id, 'ref');
  assert.ok(c.message);
});

test('prompt save waits for success, retains rejected drafts, and prevents overlapping edits', async () => {
  let finish;
  let requests = 0;
  const context = {
    item: { id: 'item', prompts: [{ language: 'en', text: 'old' }] },
    editingPromptLanguage: 'en', promptDraft: 'new', promptDisplayOrder: ['en', 'zh_hant', 'zh_hans'],
    inlineMutationBusyRef: { current: false }, t: value => value,
    api: { updateItem: () => { requests++; return new Promise((resolve, reject) => { finish = { resolve, reject }; }); } },
    setInlineMutationBusy: value => { context.busy = value; },
    setInlineMutationError: value => { context.error = value; },
    setEditingPromptLanguage: value => { context.editingPromptLanguage = value; },
    setPromptDraft: value => { context.promptDraft = value; },
    setItem: value => { context.item = value; }, onChanged: () => {},
  };
  for (const name of ['commitInlineUpdate', 'commitPrompt', 'cancelPromptEdit', 'startPromptEdit', 'confirmPromptEdit']) context[name] = handler(detail, name, context);
  const save = context.confirmPromptEdit();
  assert.equal(context.busy, true);
  assert.equal(context.promptDraft, 'new');
  await context.confirmPromptEdit();
  context.cancelPromptEdit();
  context.startPromptEdit('zh_hant', 'other');
  assert.equal(requests, 1);
  assert.equal(context.promptDraft, 'new');
  finish.reject(new Error('rejected'));
  await save;
  assert.ok(context.error);
  assert.equal(context.busy, false);
  assert.equal(context.editingPromptLanguage, 'en');
  assert.equal(context.promptDraft, 'new');
  const retry = context.confirmPromptEdit();
  finish.resolve({ ...context.item, prompts: [{ language: 'en', text: 'new' }] });
  await retry;
  assert.equal(requests, 2);
  assert.equal(context.editingPromptLanguage, undefined);
  assert.equal(context.promptDraft, '');
});

test('optional disclosures remain focusable in existing modal focus traps', () => {
  for (const source of [generation, detail, editor]) {
    const tree = ts.createSourceFile('component.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    let summaries = 0;
    function visit(node) {
      if (ts.isJsxOpeningElement(node) && node.tagName.getText(tree) === 'summary') {
        const parent = node.parent.parent;
        if (parent.getText(tree).includes('generation-failure-details')) return;
        summaries++;
        assert.ok(node.attributes.properties.some(attr => attr.name?.getText(tree) === 'tabIndex'));
      }
      ts.forEachChild(node, visit);
    }
    visit(tree);
    assert.ok(summaries > 0);
  }
});

test('single saved results expose only their own explicit item destination', () => {
  for (const id of ['job-A', 'job-B']) {
    const navigations = [];
    const render = handler(generation, 'renderStage', {
      selectedStageJob: { id, status: 'accepted' }, batchReviewSession: undefined,
      pendingRetryJobIds: [], acceptedTargets: { 'job-A': { id: 'saved-A', title: 'Saved A' } },
      t: value => value, jobResultUrl: () => 'result.png', isStageFullscreen: false,
      fullscreenFrameRef: {}, resultImageRef: {}, fullscreenCloseRef: {}, X: 'X',
      renderSiblingNavigation: () => null, closeStageFullscreen: () => {},
      canUseResultActions: () => false,
      openReviewTarget: (...args) => navigations.push(args),
      React: { createElement: (type, props, ...children) => ({ type, props, children }) },
    });
    const buttons = [];
    function visit(node) {
      if (!node || typeof node !== 'object') return;
      if (node.type === 'button' && node.children.includes('viewItem')) buttons.push(node);
      node.children?.forEach(visit);
    }
    visit(render());
    assert.equal(buttons.length, id === 'job-A' ? 1 : 0);
    buttons[0]?.props.onClick();
    assert.deepEqual(navigations, id === 'job-A' ? [['saved-A', 'Saved A']] : []);
  }
});

test('inline metadata editors keep the draft open until update success', async () => {
  for (const name of ['InlineEditableField', 'InlineEditableTextArea']) {
    const start = detail.indexOf(`function ${name}(`);
    const end = detail.indexOf('\nfunction ', start + 1);
    const source = detail.slice(start, end > start ? end : detail.indexOf('\nexport default', start));
    const context = { draft: 'edited', value: 'old', busy: false,
      onCommit: async () => false,
      setEditing: value => { context.editing = value; },
      setDraft: value => { context.draft = value; },
    };
    const confirm = handler(source, 'confirm', context);
    await confirm();
    assert.equal(context.editing, undefined);
    assert.equal(context.draft, 'edited');
    context.busy = true;
    handler(source, 'cancel', context)();
    assert.equal(context.draft, 'edited');
    context.busy = false;
    context.onCommit = async () => true;
    await confirm();
    assert.equal(context.editing, false);
  }
});

test('clearing translation text does not control or collapse its disclosure', () => {
  let open;
  const context = { item: {},
    initialTraditionalPrompt: () => 'existing translation', promptText: () => '',
    useState: initial => { open = initial; return [initial, () => {}]; },
  };
  // Execute the state initializer that is independent of subsequent field changes.
  handler(editor, '[translationsOpen, setTranslationsOpen]', context);
  assert.equal(open, true);
  assert.match(editor, /open=\{translationsOpen\} onToggle=/);
  assert.doesNotMatch(editor, /open=\{Boolean\(zhHantPrompt/);
});

test('loading a historical draft never claims a clipboard copy or runs a job', () => {
  let message;
  const context = {
    provider: 'provider', ensureBatchReviewSession: () => undefined,
    hasUnsubmittedDraft: () => false, setTemplateValues: () => {},
    jobAttachments: () => [{}, {}], restorableJobAttachments: () => [{}],
    jobPrompt: () => 'loaded prompt', jobAspectRatio: () => 'auto', jobQuality: () => 'medium',
    setPromptText: () => {}, setAspectRatio: () => {}, setQuality: () => {},
    setProvider: () => {}, setEditAttachments: () => {}, setHistoryReviewJobId: () => {},
    setMessage: value => { message = value; }, t: value => value,
    window: { requestAnimationFrame: () => {} },
  };
  handler(generation, 'useJobAsDraft', context)({ id: 'job' });
  assert.equal(message, 'draftLoaded draftReferencesMissing');
});

test('modal focus excludes controls disabled through a fieldset, not only their own attribute', () => {
  let focused = 0;
  const enabled = { matches: () => false, getClientRects: () => [1], focus: () => { focused++; } };
  const inheritedDisabled = {
    isConnected: true, matches: selector => selector === ':disabled', hasAttribute: () => false,
    getClientRects: () => [1], getAttribute: () => null, closest: () => null,
  };
  const document = { activeElement: enabled, body: {}, documentElement: {} };
  assert.equal(handler(modalFocus, 'isAvailableFocusTarget', { document })(inheritedDisabled), false);
  let prevented = false;
  const container = { querySelectorAll: () => [enabled, inheritedDisabled], contains: () => true };
  const trap = handler(modalFocus, 'handleModalKeyDown', { document, containerRef: { current: container }, FOCUSABLE_SELECTOR: 'button:not(:disabled)' });
  trap({ key: 'Tab', shiftKey: false, stopPropagation: () => {}, preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(focused, 1);
  prevented = false;
  trap({ key: 'Tab', shiftKey: true, stopPropagation: () => {}, preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(focused, 2);
});

test('starting a pending save moves focus off the newly disabled button into the save dialog', () => {
  const tree = ts.createSourceFile('component.tsx', generation, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let effect;
  function visit(node) {
    if (ts.isCallExpression(node) && node.expression.getText(tree) === 'useEffect'
      && node.getText(tree).includes("querySelector<HTMLElement>('summary')")) effect = node;
    ts.forEachChild(node, visit);
  }
  visit(tree);
  assert.ok(effect, 'Pending-save focus effect must exist');
  const code = ts.transpileModule(effect.getText(tree), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  for (const [busy, reviewJob, metadataDraft, expected] of [
    [true, {}, {}, 1], [false, {}, {}, 0], [true, undefined, {}, 0], [true, {}, undefined, 0],
  ]) {
    let focused = 0;
    vm.runInNewContext(code, {
      busy, reviewJob, metadataDraft, useEffect: callback => callback(),
      saveAsNewDialogRef: { current: { querySelector: selector => {
        assert.equal(selector, 'summary');
        return { focus: options => { assert.equal(options.preventScroll, true); focused++; } };
      } } },
    });
    assert.equal(focused, expected);
  }
});

test('return language is preserved for immediate return, reset on close or preference change', () => {
  const c = {
    detailReturnLanguage: undefined, preferredLanguage: 'en',
    setDetailReturnLanguage: value => { c.detailReturnLanguage = value; },
    setPreferredLanguage: value => { c.preferredLanguage = value; },
    setDetailId: () => {}, setFocusedGenerationJobId: () => {},
    setGenerationDraft: () => {}, generationJobRequestRef: { current: 0 },
    setStandaloneGenerationOpen: () => {}, setGenerationSourceItem: () => {},
    setGenerationQueueOpen: () => {}, cancelPendingEdit: () => {},
    normalizePromptLanguage: value => value,
    window: { localStorage: { setItem: () => {} } }, PROMPT_LANGUAGE_STORAGE_KEY: 'language',
  };
  const open = handler(app, 'openGenerationFromDetail', c);
  open({ id: 'A' }, { promptLanguage: 'zh_hant' });
  handler(app, 'closeStandaloneGeneration', c)();
  assert.equal(c.detailReturnLanguage.language, 'zh_hant');
  handler(app, 'closeItemDetail', c)();
  assert.equal(c.detailReturnLanguage, undefined);
  open({ id: 'A' }, { promptLanguage: 'zh_hant' });
  handler(app, 'updatePreferredLanguage', c)('en');
  assert.equal(c.detailReturnLanguage, undefined);
  assert.equal(c.preferredLanguage, 'en');
  assert.match(app, /useEffect\(\(\) => \{ setDetailReturnLanguage\(undefined\); \}, \[detailId\]\)/);
});

test('menu opening prefers checked enabled radio, then falls back to first enabled radio', () => {
  const start = generation.indexOf('    const menu = controlTriggerRefs.current[openControl]');
  assert.ok(start > 0);
  const body = generation.slice(start, generation.indexOf('  }, [openControl]);', start));
  const code = ts.transpileModule(body, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  for (const checked of [true, false]) {
    let focused;
    const menu = { querySelector: selector => {
      assert.ok(selector.includes(':not(:disabled)'));
      return selector.includes('[aria-checked="true"]')
        ? (checked ? { focus: () => { focused = '16:9'; } } : null)
        : { focus: () => { focused = 'Auto'; } };
    } };
    vm.runInNewContext(code, { openControl: 'aspect', controlTriggerRefs: { current: { aspect: { parentElement: { querySelector: () => menu } } } } });
    assert.equal(focused, checked ? '16:9' : 'Auto');
  }
});
