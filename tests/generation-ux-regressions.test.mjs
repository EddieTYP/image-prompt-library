import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

// Execute the actual component handlers, without duplicating their logic.
const queueDrawer = await readFile(new URL('../frontend/src/components/GenerationQueueDrawer.tsx', import.meta.url), 'utf8');
const generation = await readFile(new URL('../frontend/src/components/GenerationPanel.tsx', import.meta.url), 'utf8');
const generationSets = await readFile(new URL('../frontend/src/utils/generationSets.ts', import.meta.url), 'utf8');
const generationReview = await readFile(new URL('../frontend/src/utils/generationReview.ts', import.meta.url), 'utf8');
const app = await readFile(new URL('../frontend/src/App.tsx', import.meta.url), 'utf8');
const detail = await readFile(new URL('../frontend/src/components/ItemDetailModal.tsx', import.meta.url), 'utf8');
const editor = await readFile(new URL('../frontend/src/components/ItemEditorModal.tsx', import.meta.url), 'utf8');
const modalFocus = await readFile(new URL('../frontend/src/hooks/useModalFocus.ts', import.meta.url), 'utf8');
const imageEditor = await readFile(new URL('../frontend/src/components/ImageEditPanel.tsx', import.meta.url), 'utf8');
const brushEditor = await readFile(new URL('../frontend/src/components/CutoutRefiner.tsx', import.meta.url), 'utf8');
const cutoutUtils = await readFile(new URL('../frontend/src/utils/cutout.ts', import.meta.url), 'utf8');
const IMAGE_API = 'openai_images_api';
const isApiJob = job => job?.provider === IMAGE_API;

const isRefinement = handler(brushEditor, 'isRefinement', {});
const isDirectCutout = handler(cutoutUtils, 'isDirectCutout', {});

function imageRequestContext() {
  return {
    requestPending: { current: false }, pendingSubmission: { current: undefined }, sourceJob: undefined, quality: 'auto',
    paidEdit: false, localCutout: false, apiChoice: '', apiQuality: 'medium', recovered: undefined,
    AbortController, setTimeout, clearTimeout, language: 'en', r: { uncertain: 'uncertain' },
    setSubmitting: () => {}, setSubmissionUncertain: () => {}, setPollPaused: () => {},
    setPrompt: () => {}, setStrokes: () => {}, setRedo: () => {},
    canApply: true, otherDraft: undefined, pendingEdits: false, revisions: [], revision: -1, notesMode: false, submittedMode: { current: 'whole' },
    setRevisions: () => {}, t: { erase: 'Erase', cutout: 'Cutout', resize: 'Size' },
  };
}

test('reselecting the original or current edit keeps its loaded dimensions', () => {
  for (const revision of [-1, 0]) {
    const c = {
      editingLocked: false, pendingEdits: false, revision, path: revision < 0 ? 'original.png' : 'v1.png',
      originalPath: 'original.png', revisions: [{ result_path: 'v1.png' }],
      setRevision: () => assert.fail('the current version stays selected'),
      setResult: () => assert.fail('the current result stays selected'),
      setPath: () => assert.fail('the selected image must stay loaded'),
      setSizeEdited: () => assert.fail('the current size stays editable'),
      setDimensions: () => assert.fail('dimensions cannot clear without a new image load'),
    };
    handler(imageEditor, 'changeRevision', c)(revision);
  }
});

test('switching revisions clears size inputs until the selected image loads', () => {
  const c = {
    editingLocked: false, pendingEdits: false, revision: 1, path: 'v2.png',
    revisions: [{ result_path: 'v1.png' }, { result_path: 'v2.png' }],
    size: [109, 71], dimensions: [109, 71], sizeEdited: true,
    setError: value => { c.error = value; },
    setRevision: value => { c.revision = value; }, setResult: value => { c.result = value; },
    setSize: value => { c.size = [...value]; }, setSizeEdited: value => { c.sizeEdited = value; },
    setPath: value => { c.path = value; }, setDimensions: value => { c.dimensions = [...value]; },
  };
  handler(imageEditor, 'changeRevision', c)(0);
  assert.equal(c.path, 'v1.png');
  assert.equal(c.error, '');
  assert.deepEqual(c.size, [0, 0]);
  assert.deepEqual(c.dimensions, [0, 0]);
  assert.equal(c.sizeEdited, false);
});

test('closing a gesture before its animation frame commits all points or cancels exactly once', () => {
  const committed = [], cancelled = [], cursors = [];
  const c = { cancelAnimationFrame: n => cancelled.push(n), setCursor: point => cursors.push(point), add: s => committed.push(s) };
  const end = handler(imageEditor, 'endGesture', c);
  const stroke = { radius: .02, points: [[.1, .2], [.3, .4], [.5, .6]] };
  c.gesture.current = { id: 3, stroke, frame: 0, cursor: stroke.points[2] };
  end(4, false);
  assert.equal(c.gesture.current.id, 3);
  end(3, false);
  end(3, true);
  assert.deepEqual(cancelled, [0]);
  assert.deepEqual(committed, [stroke]);
  assert.deepEqual(cursors, [[.5, .6]]);
  c.gesture.current = { id: 5, stroke, frame: 1, cursor: stroke.points[1] };
  end(5, true);
  end(5, false);
  assert.deepEqual(cancelled, [0, 1]);
  assert.deepEqual(committed, [stroke]);
});

test('starting another erase stroke at the point limit keeps the current selection submittable', () => {
  const strokes = [{radius: .02, points: Array(9999).fill([.4, .4])}];
  const c = { editingLocked: false, notesMode: false, mode: 'erase', strokes, radius: .02,
    dimensions: [900,600], otherDraft: undefined, add: s => strokes.push(s), setCursor: () => {} };
  const start = handler(imageEditor, 'startArea', c);
  const end = handler(imageEditor, 'endGesture', c);
  c.gesture.current = { id: 1, stroke: start([.5, .5]) };
  c.drawing = true;
  assert.equal(strokes.length, 1);
  assert.equal(handler(imageEditor, 'canApply', c), false);
  end(1, true);
  assert.equal(strokes.length, 1);
  c.gesture.current = { id: 2, stroke: start([.5, .5]) };
  c.drawing = true;
  end(2, false);
  assert.equal(strokes.length, 2);
  assert.equal(handler(imageEditor, 'canApply', c), true);
  assert.equal(start([.6, .6]), undefined);
  start([.6, .6], true);
  assert.equal(strokes.reduce((total,s) => total+s.points.length,0), 10000);
});

test('image editor submits one canonical input and locks rapid apply activations', async () => {
  let finish;
  const calls = [];
  const c = {
    ...imageRequestContext(), quality: 'high',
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
  assert.equal(calls[0].parameters.quality, 'high');
  assert.equal(calls[0].parameters.input_images[0].result_path, c.result.result_path);
  assert.equal(calls[0].parameters.input_images[0].image_id, undefined);
  assert.equal(calls[0].parameters.image_edit.strokes[0].points[0][0], .3);
  finish({ id: 'new' }); await pending;
  assert.equal(calls[1].id, 'new');
});

test('Direct reopens in the editor with one retained source and cannot be blindly resubmitted', () => {
  const job = { id: 'direct', mode: 'image_edit', provider: 'openai_codex_oauth_native', status: 'failed',
    parameters: { quality: 'high', image_edit: { mode: 'cutout', method: 'direct' },
      input_images: [{result_path:'generation-references/direct/original.jpg'}] } };
  const recover = handler(imageEditor, 'recoverApiEdit', {});
  const retry = handler(generation, 'canRetryFailedJob', { retriedByJobId: () => undefined });
  const attachments = handler(generation, 'jobAttachments', {});
  for (const provider of [job.provider, IMAGE_API]) {
    const item = { ...job, provider };
    assert.equal(retry(item), false);
    assert.equal(attachments(item).length, 0);
    assert.deepEqual({ ...recover(item) }, { path: 'generation-references/direct/original.jpg', mode: 'cutout', direct: true });
    assert.equal(recover({ ...item, id: 'other' }), undefined);
  }
});

test('canvas drafts recover only their own complete geometry without weakening protection', () => {
  const recover = handler(imageEditor, 'recoverApiEdit', {});
  const path = 'generation-references/old_job/kept-source.png';
  const area = {radius:.02, points:[[.75,.5],[.22,.23]]};
  const box = {...area, shape:'box'};
  const pin = {kind:'pin',points:[[.4,.7]],text:'Keep the text'};
  const mark = {...area,kind:'mark',text:'Change this area'};
  for (const provider of ['openai_codex_oauth_native',IMAGE_API]) {
    const reopen = (image_edit, result_path=path) => recover({id:'old_job',provider,mode:'image_edit',
      prompt_text:'original',edited_prompt_text:'Change the light', parameters: {
        input_images:[{result_path}],requested_aspect_ratio:'4:3',image_edit,
      }});
    for (const foreign of [path.replace('old_job','other'),path.replace('kept-source','../photo'),
      path.replace('kept-source','%2e%2e%2foriginal'),'originals/file.png',path+'/more.png']) {
      assert.equal(reopen({mode:'whole'},foreign),undefined);
    }
    assert.equal(reopen({mode:'whole'}).ratio,'4:3');
    const draft = reopen({mode:'whole',protect:[area,box]});
    assert.deepEqual({...draft},{path,mode:'whole',prompt:'Change the light',ratio:'auto',protect:[area,box]});
    const strokes = [area,{...area,action:'subtract'}];
    assert.deepEqual(reopen({mode:'erase',strokes}).strokes,strokes);
    assert.deepEqual(JSON.parse(JSON.stringify(reopen({mode:'notes',notes:[pin,mark]}).notes)),
      [{...pin,id:1},{...mark,id:2}]);
    for (const bad of [null,[],[null],[{...box,points:[[.3,.2]]}],[{...box,radius:-.1}],
      [{...area,points:[[1.01,0]]}],[{...area,action:'subtract'}]]) {
      assert.equal(reopen({mode:'whole',protect:bad}),undefined);
    }
    for (const sample of [[null],[{...pin,points:[]}],[{...pin,text:null}],[{...mark,radius:NaN}],
        [{...mark,points:[[.1]]}],[{...mark,kind:'unknown'}],Array(13).fill(pin)]) {
      assert.equal(reopen({mode:'notes',notes:sample}),undefined);
    }
  }
});

test('reopened gallery Direct keeps original prompts and languages when saving the local overlay', async () => {
  const prompts = [
    { language: 'zh_hant', text: '紅葉', is_primary: true, is_original: false },
    { language: 'en', text: 'Red leaves', is_primary: false, is_original: true },
  ];
  let body;
  const job = { id: 'direct', mode: 'image_edit', source_item_id: 'source', prompt_text: 'Cutout · Direct' };
  const c = { ...imageRequestContext(), sourceJob: job, item: { id: 'source', title: 'Gallery', prompts },
    locked: {current: false}, alive: {current: true}, result: { id: 'overlay' },
    setSaving() {}, setError() {}, setResult() {}, onSaved() {}, l: {failed: 'failed'},
    api: { acceptGenerationJobAsNewItem: async (id, payload) => { body = payload; return {job:{id,status:'accepted'}}; } } };
  await handler(imageEditor,'save',c)();
  assert.deepEqual(JSON.parse(JSON.stringify(body.prompts)), prompts);
  assert.equal(body.include_reference_images, false);
});

test('local cutouts never carry a paid model or expose working files as a prompt draft', async () => {
  for (const method of ['subject', 'solid', 'manual']) {
    const calls = [];
    const c = {
      ...imageRequestContext(), mode: 'cutout', localCutout: true, apiChoice: 'previous-model',
      locked: { current: false }, alive: { current: true }, dimensions: [1024, 1024],
      result: undefined, item: undefined, sourceJob: { result_path: 'generation-results/j/image.png' },
      cutout: { method, t: { [method]: method } }, brushPair: undefined,
      setBusy: () => {}, setError: () => {}, setJob: () => {},
      api: { createGenerationJob: async payload => { calls.push(payload); return { id: 'local' }; } },
    };
    const steps = [{ action: 'hide', radius: 0, points: [[.5, .5]] }];
    await handler(imageEditor, 'apply', c)(method === 'manual' ? steps : undefined);
    assert.equal(calls.length, 1);
    const [sent] = calls;
    assert.equal(sent.provider, 'openai_codex_oauth_native');
    assert.equal(sent.model, undefined);
    assert.equal(sent.parameters.quality, undefined);
    assert.equal(sent.parameters.input_images[0].result_path, c.sourceJob.result_path);
    assert.equal(sent.parameters.image_edit.method, method);
    assert.equal(isRefinement(sent), true);
  }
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
  const c = { editingLocked: false, notesMode: true, mode: 'pin', notes: [], radius: .04, nextNoteId: { current: 4 }, setSelectedNote: id => { c.selected = id; }, setCursor: () => {}, setNotes: fn => { c.notes = fn(c.notes); }, focusNote: () => {} };
  const start = handler(imageEditor, 'startArea', c);
  start([.1,.2]); start([.3,.4]);
  assert.ok(c.notes.every(note => note.kind === 'pin' && !Object.hasOwn(note, 'radius')));
  assert.equal(c.notes.map(note => note.id).join(','), '4,5');
  c.notes = c.notes.slice(1); start([.5,.6]);
  assert.equal(c.notes.map(note => note.id).join(','), '5,6');
  c.notes = Array.from({ length: 12 }, () => ({ points: [[0,0]] })); start([0,0]); assert.equal(c.notes.length, 12);
  c.notes = Array.from({ length: 10 }, () => ({ points: Array.from({ length: 1000 }, () => [0,0]) })); start([0,0]); assert.equal(c.notes.length, 10);
  c.mode = 'mark'; c.notes = [];
  c.keyboardMark = { id: 8, kind: 'mark', points: Array.from({ length: 999 }, () => [0,0]) };
  start([.8,.8], true); assert.equal(c.keyboardMark.points.length, 1000);
  start([.9,.9], true); assert.equal(c.keyboardMark.points.length, 1000);
  assert.equal(c.notes.length,0);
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
  c.gesture.current = { id: 4 };
  await save();
  assert.equal(calls.length, 0, 'An active stroke blocks saving the previous version');
  c.gesture.current = undefined;
  const pending = save(); await save();
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'latest');
  assert.equal(calls[0][1].title, 'Original · Edited');
  assert.equal(calls[0][1].notes, '');
  assert.equal(calls[0][1].include_reference_images, false);
  finish({ job: { id: 'latest', status: 'accepted' } }); await pending;
  assert.equal(c.locked.current, false);
});

test('image edit can explicitly attach only the selected version to its source', async () => {
  let request;
  const c = {
    ...imageRequestContext(), locked: { current: false }, alive: { current: true },
    result: { id: 'v2', source_item_id: 'source' }, item: { id: 'source' },
    l: { failed: 'failed' }, setSaving: () => {}, setError: () => {}, setResult: () => {}, onSaved: () => {},
    api: {
      acceptGenerationJobIntoItem: async (id, itemId) => {
        request = [id, itemId];
        return { job: { id, status: 'accepted' } };
      },
      acceptGenerationJobAsNewItem: () => assert.fail('explicit source save cannot create a new item'),
    },
  };
  await handler(imageEditor, 'save', c)(true);
  assert.deepEqual(request, ['v2', 'source']);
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
  escape({ key: 'Escape', nativeEvent: { isComposing: true }, preventDefault: () => assert.fail('Do not intercept IME keys') });
  assert.equal(c.closeDestination, true);
  escape({ key: 'Escape', nativeEvent: { keyCode: 229 }, preventDefault: () => assert.fail('Do not intercept IME keys') });
  assert.equal(c.closeDestination, true);
  escape({ key: 'Escape', nativeEvent: {}, preventDefault: () => {}, stopPropagation: () => {} });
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
    submittedMode: { current: 'whole' }, revisions: [], revision: -1, setRevisions: fn => { c.revisions = fn(c.revisions); }, setRevision: value => { c.revision = value; }, setSizeEdited: () => {}, setSize: () => {},
    job: { id: 'original-job', status: 'running' }, pollPaused: false, locked: { current: true }, applied: { current: '' }, l: { failed: 'failed' }, r: { reconnecting: 'reconnecting', unreachable: 'unreachable' }, AbortController,
    setTimeout: (fn, delay) => { const task = { fn, delay, active: true }; tasks.push(task); return task; }, clearTimeout: task => { if (task) task.active = false; },
    setError: value => { c.error = value; }, setJob: value => { c.job = value; }, setPollPaused: value => { c.pollPaused = value; }, setBusy: value => { c.busy = value; },
    setPath: value => { c.path = value; }, setResult: value => { c.result = value; }, setStrokes: value => { c.strokes = value; }, setRedo: () => {}, setPrompt: value => { c.prompt = value; }, setDimensions: () => {}, setPollRetry: fn => { c.pollRetry = fn(c.pollRetry || 0); },
    api: { generationJob: async (id, signal) => { calls.push([id,signal]); const next = responses.shift(); if (next instanceof Error) throw next; return next; }, createGenerationJob: () => assert.fail('polling must never resubmit') },
  };
  c.tick = async () => { const task = tasks.find(t => t.active && t.delay !== 12000); assert.ok(task, 'missing scheduled poll'); task.active = false; await task.fn(); };
  c.pending = () => tasks.filter(t => t.active && t.delay !== 12000).length;
  c.nextDelay = () => tasks.find(t => t.active && t.delay !== 12000)?.delay;
  c.calls = calls;
  c.fireReadTimeout = () => { const task = tasks.find(t => t.active && t.delay === 12000); assert.ok(task); task.active = false; task.fn(); };
  return c;
}

test('only local edits request a prompt status read and a running job backs off', async () => {
  for (const mode of ['resize', 'refine', 'local_cutout', 'cutout', 'erase', 'notes', 'whole']) {
    const local = ['resize', 'refine', 'local_cutout'].includes(mode);
    const c = imagePollingContext([]);
    c.job.parameters = { image_edit: { mode } };
    c.api.generationJob = async (id, signal, preferWait) => {
      assert.equal(id, c.job.id);
      assert.equal(preferWait, local);
      return c.job;
    };
    const close = handler(imageEditor, 'pollEffect', c)();
    assert.equal(c.nextDelay(), local ? 0 : 500);
    await c.tick();
    assert.equal(c.nextDelay(), 1500);
    close();
    assert.equal(c.pending(), 0);
  }
});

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
  if ([generation, imageEditor, queueDrawer].includes(source)) {
    context.generationSaveError ??= handler(generationSets, 'generationSaveError', context);
    context.makeTranslator ??= () => key => key;
  }
  context.isApiJob ??= isApiJob;
  if (source !== brushEditor) context.isRefinement ??= isRefinement;
  if (source !== brushEditor && source !== cutoutUtils) context.isDirectCutout ??= isDirectCutout;
  if (source === generation || source === imageEditor && name !== 'isCanvasJob') {
    context.isCanvasJob ??= handler(imageEditor, 'isCanvasJob', {});
  }
  context.IMAGE_API ??= IMAGE_API;
  context.paid ??= false;
  if (source === generation) {
    context.savePanelClosingRef ??= { current: false };
    context.editSessionStatus ??= { current: {} };
    context.editResults ??= [];
    context.isHistoryReview ??= false;
    context.readingAttachments ??= false;
    context.readingResultRef ??= { current: undefined };
    context.caret ??= { current: undefined };
    context.restoreDraftFocus ??= { current: false };
    context.missingReference ??= false;
    context.missingInputId ??= undefined;
    context.promptInputRef ??= { current: null };
    context.setNotice ??= () => {};
    context.setMissingInputId ??= id => { context.missingInput = id; };
    context.setBatchReviewPaused ??= paused => { context.paused = paused; };
    context.inform ??= value => context.setMessage?.(value);
    if (['acceptAttach', 'acceptIntoGroupedItem', 'acceptAsNew'].includes(name)) {
      context.showSaveError ??= handler(generation, 'showSaveError', context);
    }
    if (['discardJob', 'discardAndRetryJob'].includes(name)) {
      context.reviewLocked ??= handler(generation, 'reviewLocked', context);
      context.discardEligible ??= handler(generationReview, 'discardEligible', {
        isActionableGenerationResult: job => job.status === 'succeeded' && !job.accepted_image_id && job.result_path,
      });
      context.editAttachments ??= [];
      context.parkedResultPaths ??= [];
      context.isDraftReference ??= handler(generation, 'isDraftReference', context);
    }
    if (!['resumeOwnedEdit', 'hasProtectedEditSession'].includes(name)) {
      context.resumeOwnedEdit ??= handler(generation, 'resumeOwnedEdit', context);
      context.hasProtectedEditSession ??= handler(generation, 'hasProtectedEditSession', context);
    }
  }
  if (source === imageEditor) {
    if (name === 'pollEffect' || name === 'changeRevision') {
      context.loadRevision ??= handler(imageEditor, 'loadRevision', context);
    }
    context.refining ??= false;
    context.gesture ??= { current: undefined };
    context.drawing ??= false;
    context.setDrawing ??= value => { context.drawing = value; };
    context.protectedAreas ??= [];
    context.eraseStrokes ??= context.strokes || [];
    context.retarget ??= undefined;
    context.keyboardMark ??= undefined;
    context.setKeyboardMark ??= value => { context.keyboardMark = value; };
    context.placeholder ??= { current: undefined };
    context.boxAnchor ??= undefined;
    context.subtract ??= false;
    context.setRetarget ??= () => {};
    context.rememberNotes ??= () => {};
    context.setProtectedAreas ??= () => {};
    context.setProtection ??= () => {};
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
  if (ts.isCallExpression(expression) && expression.expression.getText(tree) === 'useCallback') {
    expression = expression.arguments[0];
  }
  const code = ts.transpileModule(`(${expression.getText(tree).replace(/^export\s+/, '')})`, { compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React } }).outputText;
  return vm.runInNewContext(code, context);
}
function draftContext(overrides = {}) {
  const context = {
    draftGroup: { current: undefined }, batchDraftId: undefined, savedDraft: undefined,
    reviewTarget: () => undefined, busy: false, isClosing: false, isHistoryReview: false, onSaveDraft: undefined, initialJobId: undefined,
    readingAttachments: false, readingAttachmentsRef: { current: false }, closeStartedRef: { current: false },
    createJobInFlightRef: { current: false }, hasParkedDraft: false,
    promptLanguage: 'en', provider: 'openai_codex_oauth_native', aspectRatio: 'auto', quality: 'high', grokQuality: 'medium', grokResolution: '1k',
    apiQuality: 'medium', apiImageModel: 'gpt-image-2.6-sunburst',
    editSessionStatus: { current: {} }, editCopy: { loss: 'Lose ${count} edited versions?' },
    promptText: 'draft', editAttachments: [{ id: 'ref' }], templateValues: {},
    openingDraftRef: { current: { prompt: 'draft', attachmentIds: 'ref', templateValues: {} } },
    t: value => value, confirms: 0, allowDiscard: false,
    setIsClosing: value => { context.isClosing = value; },
    window: { confirm: () => { context.confirms++; return context.allowDiscard; } },
    ...overrides,
  };
  context.composerStartedRef = { current: !context.initialJobId };
  const settings = ['promptLanguage', 'provider', 'aspectRatio', 'quality', 'grokQuality', 'grokResolution', 'apiQuality', 'apiImageModel'];
  Object.defineProperty(context, 'draftSettings', { get: () => Object.fromEntries(settings.map(key => [key, context[key]])) });
  context.openingDraftRef.current.settings ??= context.draftSettings;
  context.hasUnsubmittedDraft = handler(generation, 'hasUnsubmittedDraft', context);
  return context;
}

test('closing during loading keeps the last image only for its own batch', () => {
  const returnTo = { id: 'retry', generation_group_id: 'one', generation_group_index: 5 };
  for (const groupId of ['one', 'two']) {
    const c = draftContext({ savedDraft: { groupId: 'one', returnTo }, draftGroup: { current: groupId },
      onSaveDraft: draft => { c.saved = draft; } });
    handler(generation, 'handleClose', c)();
    assert.equal(c.saved.returnTo, groupId === 'one' ? returnTo : undefined);
  }
});

test('detail history looks up a retried batch and ignores stale opens after leaving the item', async () => {
  const item = { id: 'source' };
  const job = { id: 'new-attempt', generation_group_id: 'group', source_item_id: item.id };
  const c = {
    storedDrafts: [{ item, draft: { groupId: 'group' } }], generationJobRequestRef: { current: 0 },
    api: { generationJob: async () => job }, normalizePromptLanguage: value => value,
    setDetailReturnLanguage: value => { c.detail = value; },
    openGenerationJob: (record, source) => { c.job = record; c.item = source; },
  };
  const history = handler(app, 'openImageHistory', c);
  const stale = history(item, job.id, 'image', 'en');
  c.generationJobRequestRef.current++;
  await stale;
  assert.equal(c.detail, undefined);
  await history(item, job.id, 'image', 'en');
  assert.equal(c.item, item);
  assert.equal(c.job, job);
  assert.equal(c.detail.imageId, 'image');
});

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

test('closing a composer keeps its prompt, options, and attachments for the next open', () => {
  let saved;
  const c = draftContext({
    promptText: 'Keep this draft', promptLanguage: 'en', templateValues: { subject: 'cup' },
    provider: 'xai_grok_oauth', aspectRatio: '16:9', quality: 'high', grokQuality: 'low', grokResolution: '2k',
    onSaveDraft: draft => { saved = draft; },
  });
  assert.equal(handler(generation, 'handleClose', c)(), true);
  assert.equal(c.confirms, 0);
  assert.equal(saved.dirty, true);
  assert.equal(saved.promptText, 'Keep this draft');
  assert.equal(saved.promptLanguage, 'en');
  assert.equal(saved.attachments, c.editAttachments);
  assert.equal(saved.templateValues, c.templateValues);
  assert.equal(saved.provider, c.provider);
  assert.equal(saved.aspectRatio, c.aspectRatio);
  assert.equal(saved.grokResolution, c.grokResolution);
  assert.equal(saved.baseline, c.openingDraftRef.current);
});

test('history saves a draft only after explicit conversion and honors a distinct parked draft', () => {
  const saved = [];
  const history = draftContext({ initialJobId: 'history', hasParkedDraft: true, onSaveDraft: draft => saved.push(draft) });
  assert.equal(handler(generation, 'handleClose', history)(), true);
  assert.equal(handler(generation, 'handleClose', history)(), false);
  assert.equal(saved.length, 0);
  assert.equal(history.confirms, 0);

  for (const hasParkedDraft of [false, true]) {
    const c = draftContext({ initialJobId: 'history', hasParkedDraft, onSaveDraft: draft => saved.push(draft) });
    Object.assign(c, {
      ensureBatchReviewSession: () => undefined, setTemplateValues: values => { c.templateValues = values; },
      jobAttachments: () => [], restorableJobAttachments: () => [], jobPrompt: () => 'Loaded prompt',
      jobAspectRatio: () => '3:2', jobQuality: () => 'high',
      setPromptText: value => { c.promptText = value; }, setPromptLanguage: value => { c.promptLanguage = value; },
      setAspectRatio: value => { c.aspectRatio = value; }, setQuality: () => {}, setProvider: () => {},
      setEditAttachments: value => { c.editAttachments = value; }, setHistoryReviewJobId: () => {},
      setMessage: () => {}, api: { createGenerationJob: () => assert.fail('loading cannot submit a job') },
    });
    c.window.requestAnimationFrame = () => {};
    const load = handler(generation, 'useJobAsDraft', c);
    if (hasParkedDraft) {
      load({ id: 'history' });
      assert.equal(c.confirms, 1);
      assert.equal(c.promptText, 'draft');
      assert.equal(c.composerStartedRef.current, false);
      c.allowDiscard = true;
    }
    load({ id: 'history' });
    assert.equal(c.confirms, hasParkedDraft ? 2 : 0);
    c.promptText = 'Modified after loading';
    const close = handler(generation, 'handleClose', c);
    assert.equal(close(), true);
    assert.equal(close(), false);
    assert.equal(saved.at(-1).promptText, 'Modified after loading');
    assert.equal(saved.at(-1).dirty, true);
  }
  assert.equal(saved.length, 2);
});

test('a changed composer reached from history asks before replacing a parked draft on exit', () => {
  const saved = [];
  const c = draftContext({ initialJobId: 'history', hasParkedDraft: true, onSaveDraft: draft => saved.push(draft) });
  c.editAttachments = [{ id: 'result-from-history' }];
  const close = handler(generation, 'handleClose', c);
  assert.equal(close(), false);
  assert.equal(c.confirms, 1);
  assert.equal(saved.length, 0);
  c.allowDiscard = true;
  assert.equal(close(), true);
  assert.equal(close(), false);
  assert.equal(saved[0].attachments[0].id, 'result-from-history');
});

test('returning to history after editing a draft cannot silently drop it', () => {
  const saved = [];
  const c = draftContext({ initialJobId: 'history', hasParkedDraft: true, onSaveDraft: draft => saved.push(draft) });
  c.promptText = 'Edited from Back to draft';
  c.isHistoryReview = true;
  const close = handler(generation, 'handleClose', c);
  assert.equal(close(), false);
  assert.equal(c.confirms, 1);
  assert.equal(saved.length, 0);
  c.allowDiscard = true;
  assert.equal(close(), true);
  assert.equal(saved[0].promptText, c.promptText);
});

test('options-only changes count as an unsent draft, and restoring options clears it', () => {
  const c = draftContext();
  for (const [key, value] of [['promptLanguage', 'zh_hant'], ['aspectRatio', '16:9'], ['quality', 'low'], ['provider', 'xai_grok_oauth'], ['grokResolution', '2k']]) {
    const initial = c[key];
    c[key] = value;
    assert.equal(c.hasUnsubmittedDraft(), true, key);
    c[key] = initial;
    assert.equal(c.hasUnsubmittedDraft(), false, key);
  }
});

test('selected attachments finish or report errors before Generate and close can proceed', async () => {
  for (const outcome of ['onload', 'onerror', 'onabort']) {
    let reader;
    const messages = [];
    const saved = [];
    const c = draftContext({ editAttachments: [], onSaveDraft: draft => saved.push(draft) });
    Object.assign(c, {
      selectedProviderMaxInputImages: 4, setGenerationCountMenuOpen: () => {},
      setReadingAttachments: value => { c.readingAttachments = value; },
      setEditAttachments: update => { c.editAttachments = update(c.editAttachments); },
      setMessage: value => messages.push(value), attachmentInputRef: { current: { value: 'chosen' } },
      FileReader: class { readAsDataURL() { reader = this; } },
    });
    const upload = handler(generation, 'addUploadedAttachments', c)([{ type: 'image/png', name: 'source.png' }]);
    assert.equal(c.readingAttachments, true);
    await handler(generation, 'createJob', c)();
    const close = handler(generation, 'handleClose', c);
    assert.equal(close(), false);
    assert.equal(saved.length, 0);
    reader.result = 'data:image/png;base64,YQ==';
    reader[outcome]();
    await upload;
    assert.equal(c.readingAttachments, false);
    assert.equal(c.attachmentInputRef.current.value, '');
    assert.equal(close(), true);
    assert.equal(saved[0].attachments.length, outcome === 'onload' ? 1 : 0);
    assert.equal(messages.at(-1), outcome === 'onload' ? 'attachmentAdded' : 'attachmentReadFailed');
    if (outcome === 'onload') assert.equal(saved[0].attachments[0].dataUrl, reader.result);
  }
});

test('the final attachment slot remains reserved until its file read finishes', async () => {
  let reader;
  const c = draftContext({ editAttachments: [{ id: 'first' }], selectedProviderMaxInputImages: 2 });
  Object.assign(c, {
    setGenerationCountMenuOpen: () => {}, setHistoryReviewJobId: () => {}, setMessage: () => {},
    setReadingAttachments: value => { c.readingAttachments = value; },
    setEditAttachments: update => { c.editAttachments = update(c.editAttachments); },
    attachmentInputRef: { current: {} },
    jobResultUrl: job => job.result_path,
    libraryAttachment: image => ({ id: image.id, imageId: image.id }),
    FileReader: class { readAsDataURL() { reader = this; } },
  });
  const upload = handler(generation, 'addUploadedAttachments', c)([{ type: 'image/png', name: 'last.png' }]);
  handler(generation, 'addResultAsAttachment', c)({ id: 'stage', result_path: 'result.png' });
  handler(generation, 'addLibraryAttachment', c)({ id: 'library' }, 'Library');
  reader.result = 'data:image/png;base64,YQ==';
  reader.onload();
  await upload;
  assert.equal(c.editAttachments.length, 2);
  assert.equal(c.editAttachments[1].dataUrl, reader.result);
});

test('native drafts bind unusual originals by digest and never bypass API upload limits', async () => {
  const job = { id: 'old', result_path: 'generation-results/old/result.png', result_sha256: 'a'.repeat(64) };
  const c = draftContext({
    AbortController, editAttachments: [], selectedProviderMaxInputImages: 4,
    window: { setTimeout, clearTimeout }, jobResultUrl: item => '/' + item.result_path,
    setMessage: value => { c.message = value; }, setReadingAttachments() {}, setHistoryReviewJobId() {},
    setEditAttachments: update => { c.editAttachments = update(c.editAttachments); },
    uploadLimit: 30, apiFormats: ['image/png', 'image/jpeg', 'image/webp'],
    fetch: async () => ({ ok: true, blob: async () => c.blob }),
    FileReader: class {
      readAsDataURL(blob) { this.result = 'data:' + blob.type + ';base64,Qk0='; this.onload(); this.onloadend(); }
    },
  });
  c.fitsApiUploads = handler(generationReview, 'fitsApiUploads', c);
  c.captureDraftImage = handler(generationReview, 'captureDraftImage', c);
  const add = handler(generation, 'addResultAsAttachment', c);
  const payload = handler(generation, 'imageAttachmentPayload', c);
  for (const blob of [new Blob(['II*\0']), new Blob(['x'.repeat(c.uploadLimit + 1)])]) {
    c.blob = blob;
    c.paid = false;
    c.editAttachments = [];
    await add(job);
    const [ref] = payload();
    assert.equal(ref.source_sha256, job.result_sha256);
    assert.equal(ref.result_path, job.result_path);
    assert.equal(ref.data_url, undefined);
    assert.equal(c.fitsApiUploads(c.editAttachments), false);
    c.paid = true;
    c.editAttachments = [];
    await add(job);
    assert.equal(c.message, 'imageApiUploadLimit');
    assert.equal(c.editAttachments.length, 0);
  }
  c.paid = false;
  c.blob = new Blob(['BM']);
  await add(job);
  assert.equal(payload()[0].draft_result_path, job.result_path);
  assert.match(payload()[0].data_url, /^data:image\/bmp;/);
  assert.equal(c.fitsApiUploads(c.editAttachments), false);
});

test('results referenced by a current or parked draft cannot be discarded or replaced', async () => {
  for (const name of ['discardJob', 'discardAndRetryJob']) {
    for (const active of [true, false]) {
      const path = 'generation-results/stage/result.png';
      const c = draftContext({
        editAttachments: active ? [{ resultPath: path }] : [],
        parkedResultPaths: active ? [] : [path],
        setDiscardSelection: () => assert.fail('cannot offer to discard an attached reference'),
        ensureBatchReviewSession: () => assert.fail('draft reference must stay usable'),
      });
      await handler(generation, name, c)({ id: 'stage', status: 'succeeded', result_path: path });
      assert.equal(c.confirms, 0);
    }
  }
});

test('source attachment uses the actual submitted prompt, language, and item', () => {
  const c = {
    item: { id: 'A', prompts: [{ language: 'en', text: 'Source' }, { language: 'zh_hant', text: '原文' }] },
    promptText: 'Unsubmitted local draft',
  };
  const eligible = handler(generation, 'canAttachToSourceItem', c);
  const record = { source_item_id: 'A', prompt_text: 'Source', prompt_language: 'en' };
  assert.equal(eligible(record), true);
  assert.equal(eligible({ ...record, edited_prompt_text: 'Different scene' }), false);
  assert.equal(eligible({ ...record, edited_prompt_text: ' 原文 ', prompt_language: 'zh_hant' }), true);
  assert.equal(eligible({ ...record, prompt_language: 'zh_hans' }), false);
  assert.equal(eligible({ ...record, source_item_id: 'B' }), false);
  const edit = { ...record, mode: 'image_edit', prompt_text: 'Resize', parameters: { image_edit: { mode: 'resize' } } };
  assert.equal(eligible(edit), true);
  assert.equal(eligible({ ...edit, source_item_id: 'B' }), false);
  assert.equal(eligible({ ...edit, parameters: { input_images: [{}] } }), false);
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
    setPath: () => {}, setResult: () => {}, setDimensions: () => {}, setSize: () => {}, setSizeEdited: () => {}, setPrompt: () => {}, setBusy: () => {},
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
      await handler(generation, name, c)({ id: 'base', status: 'succeeded', result_path: 'generation-results/base/result.png' });
    }
  }
});

test('history revision mutations and nested editing route to the owning session', async () => {
  for (const childId of ['v1', 'v2', 'running-child']) {
    for (const name of ['previewHistoryJob', 'acceptAttach', 'acceptIntoGroupedItem', 'openSaveAsNewReview', 'acceptAsNew', 'cancelJob', 'discardJob', 'discardAndRetryJob', 'retryFailedJob', 'markStaleRunningJobFailed']) {
      const c = { editSessionStatus: { current: { original: { childJobIds: ['v1', 'v2', 'running-child'] } } },
        reviewJob: { id: childId }, setEditingResult: choice => { c.choice = choice; }, setShowHistoryDrawer: open => { c.historyOpen = open; },
        setBusy: () => assert.fail('session-owned revision must not mutate independently'),
      };
      await handler(generation, name, c)({ id: childId });
      assert.equal(c.choice.sourceId, 'original', `${name}: ${childId}`);
      assert.equal(c.choice.versionId, childId);
      assert.equal(c.historyOpen, false);
    }
  }
  const c = { editSessionStatus: { current: { original: { childJobIds: ['v1'] } } } };
  assert.equal(handler(generation, 'resumeOwnedEdit', c)({ id: 'original' }), false);
  assert.equal(handler(generation, 'resumeOwnedEdit', c)({ id: 'unrelated' }), false);
  assert.match(generation, /const renderEditAction =[\s\S]*?if \(resumeOwnedEdit\(job\)\) return;\s*setEditResults/);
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
    jobsRequestRef: { current: 0 }, defaultPrompt: '', promptLanguage: 'en', item: undefined,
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
    if (ts.isCallExpression(node) && node.expression.getText(tree) === 'useLayoutEffect'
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

test('discard and regenerate requires explicit confirmation and respects busy state', async () => {
  const calls = [];
  const context = {
    busy: false, t: value => value,
    window: { confirm: message => { calls.push(message); return false; } },
    ensureBatchReviewSession: () => { calls.push('review'); },
    api: { discardAndRetryGenerationJob: async () => { calls.push('api'); return { retry_job: { id: 'retry' }, discarded_job: { id: 'result' } }; } },
    setBusy: value => { calls.push(`busy:${value}`); },
    setActiveJobId: () => {}, setMessage: () => {},
    invalidateGenerationRefreshRequests: () => {}, updateGenerationJobs: update => update([]),
    setFocusedJobHighlightId: () => {}, onQueueChangedRef: {}, setHistoryReviewJobId: () => {},
    refreshJobs: () => { throw new Error('Unexpected failure'); },
  };
  const retry = handler(generation, 'discardAndRetryJob', context);
  await retry({ id: 'result' });
  assert.deepEqual(calls, ['reviewRegenerateConfirm']);
  context.window.confirm = () => true;
  await retry({ id: 'result' });
  assert.deepEqual(calls, ['reviewRegenerateConfirm', 'review', 'busy:true', 'api', 'busy:false']);
  context.busy = true;
  context.window.confirm = () => assert.fail('busy request must not prompt');
  await retry({ id: 'result' });
  assert.equal(calls.length, 5);
});

test('generation details suppress duplicated prompts but retain distinct historical text', async () => {
  const item = { prompts: [{ text: 'Original text' }, { text: '翻譯' }] };
  for (const [text, expected] of [[undefined, false], ['', false], ['  ', false], [' Original text\n', false], ['翻譯', false], ['Earlier prompt', true]]) {
    assert.equal(handler(detail, 'hasDistinctGenerationPrompt', { item, selectedImage: { generation_prompt_text: text } }), expected);
  }
  assert.match(detail, /selectedImage\?\.generation_job_id && canGenerate && <button[^>]*generation-history-link/);
  assert.match(detail, /className="prompt-generate-action"[\s\S]*?generateFromSelection\(false\)[\s\S]*?t\('galleryReuse'\)/);
  assert.match(detail, /selectedImage && <button type="button" className="prompt-reference-action"[\s\S]*?generateFromSelection\(true\)[\s\S]*?t\('galleryReuseImage'\)/);
  assert.doesNotMatch(detail, /prompt-panel-footer|mobile-generate-variant-label/);
  assert.doesNotMatch(detail, /prompt-copy-(?:label|full-label|short-label)/);
  assert.match(detail, /<span className="prompt-block-actions">[\s\S]*?className="prompt-copy-icon"[\s\S]*?className="prompt-edit-icon"[\s\S]*?<\/span>/);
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
  assert.match(generation, /<textarea id="generation-prompt-input"[\s\S]*?aria-label=\{t\('generationPrompt'\)\}/);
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
    vm.runInNewContext(code, { IMAGE_API,
      useEffect: callback => { cleanup = callback(); }, api: { generationProviders: () => request },
      setProvidersLoading: value => loading.push(value), setProviders: value => providers.push(value),
      setProvider: () => {}, providerRef: { current: 'openai_codex_oauth_native' }, providerCanGenerate: () => true, defaultAiProvider: 'openai_codex_oauth_native', providerRefreshKey: 0,
    });
    assert.deepEqual(loading, [true]);
    if (outcome === 'unmounted') cleanup();
    if (outcome === 'failure') reject(new Error('unavailable'));
    else resolve([{ provider: 'openai_codex_oauth_native' }]);
    await new Promise(done => setImmediate(done));
    assert.deepEqual(loading, outcome === 'unmounted' ? [true] : [true, false]);
    assert.equal(providers.length, outcome === 'unmounted' ? 0 : 1);
  }
  const selectedProvider = { current: 'xai_grok_oauth' };
  const states = [];
  const dependencyKeys = [];
  for (const providerRefreshKey of [0, 1]) {
    vm.runInNewContext(code, { IMAGE_API,
      useEffect: (callback, dependencies) => {
        dependencyKeys.push(dependencies[1]);
        callback();
      },
      api: { generationProviders: async () => [
        { provider: 'openai_codex_oauth_native', available: true },
        { provider: 'xai_grok_oauth', available: providerRefreshKey > 0 },
      ] },
      setProvidersLoading: () => {}, setProviders: value => states.push(value),
      setProvider: value => { selectedProvider.current = value; }, providerRef: selectedProvider,
      providerCanGenerate: value => value.available, defaultAiProvider: 'openai_codex_oauth_native', providerRefreshKey,
    });
    await new Promise(done => setImmediate(done));
  }
  assert.deepEqual(dependencyKeys, [0, 1]);
  assert.equal(states[0][1].available, false);
  assert.equal(states[1][1].available, true);
  assert.equal(selectedProvider.current, 'xai_grok_oauth');
  const automatic = draftContext();
  await vm.runInNewContext(code, { IMAGE_API,
    useEffect: callback => { callback(); },
    api: { generationProviders: async () => [{ provider: 'xai_grok_oauth', available: true }] },
    setProvidersLoading: () => {}, setProviders: () => {},
    setProvider: value => { automatic.provider = value; }, providerRef: { current: automatic.provider },
    openingDraftRef: automatic.openingDraftRef,
    providerCanGenerate: value => value.available, defaultAiProvider: automatic.provider, providerRefreshKey: 0,
  });
  await new Promise(done => setImmediate(done));
  assert.equal(automatic.provider, 'xai_grok_oauth');
  assert.equal(automatic.hasUnsubmittedDraft(), false);
  const paid = draftContext({ provider: IMAGE_API });
  await vm.runInNewContext(code, {
    IMAGE_API, useEffect: callback => { callback(); },
    api: { generationProviders: async () => [{ provider: 'xai_grok_oauth', available: true }] },
    setProvidersLoading: () => {}, setProviders: () => {},
    setProvider: value => { paid.provider = value; }, providerRef: { current: paid.provider },
    openingDraftRef: paid.openingDraftRef,
    providerCanGenerate: value => value.available, defaultAiProvider: 'xai_grok_oauth', providerRefreshKey: 0,
  });
  await new Promise(done => setImmediate(done));
  assert.equal(paid.provider, IMAGE_API, 'never switch a parked API draft to an OAuth account');
  assert.match(generation, /const selectedProviderCanGenerate = !providersLoading && providerCanGenerate\(selectedProvider\)/);
  const blocker = generation.match(/const providerBlocker = ([^;\n]+);/)?.[1];
  assert.ok(blocker);
  for (const providersLoading of [true, false]) {
    for (const selectedProviderCanGenerateDraft of [true, false]) {
      const actual = vm.runInNewContext(blocker, { providersLoading, selectedProviderCanGenerateDraft, compactProviderMessage: 'Reconnect' });
      assert.equal(actual, !providersLoading && !selectedProviderCanGenerateDraft ? 'Reconnect' : undefined);
    }
  }
  assert.match(generation, /providerBlocker && <div className="generation-provider-status"/);
  assert.match(generation, /id="generation-provider-blocker" role="status" aria-live="polite">\{providerBlocker\}/);
});

test('pending generated-image save announces saving instead of an inert save action', () => {
  assert.match(generation, /aria-label=\{t\('saveGeneratedImageAsNew'\)\}\s+aria-busy=\{busy\}/);
  const expression = generation.match(/onClick=\{acceptAsNew\} disabled=\{busy \|\| isSavePanelClosing\}>\{([^\n]+)\}<\/button>/)?.[1];
  assert.ok(expression);
  for (const [busy, hasNext, expected] of [[true, true, 'saving'], [true, false, 'saving'], [false, true, 'saveAndContinue'], [false, false, 'confirmSave']]) {
    assert.equal(vm.runInNewContext(expression, {
      busy, batchReviewSession: {}, jobs: [], reviewJob: { id: 'job' }, marked: ['other'], t: key => key,
      generationReviewNext: (_jobs, _batch, id, skip) => {
        assert.equal(id, 'job');
        assert.deepEqual(Array.from(skip), ['other', 'job']);
        return hasNext;
      },
    }), expected);
  }
});

test('detail generation cannot leave an unconfirmed prompt edit or pending save', () => {
  const calls = [];
  const historyCalls = [];
  const context = { item: { id: 'item' }, lang: 'en', copyText: 'saved prompt', prompt: { text: 'saved prompt', language: 'en' }, selectedImage: { id: 'image' }, onGenerate: (...args) => calls.push(args), onGenerationHistory: (...args) => historyCalls.push(args), editingPromptLanguage: 'en', inlineLocked: false, canLeaveInlineEditor: () => true };
  context.canOpenGeneration = handler(detail, 'canOpenGeneration', context);
  const generate = handler(detail, 'generateFromSelection', context);
  const history = handler(detail, 'openGenerationHistory', context);
  generate(false); generate(true); history('saved-job');
  assert.equal(calls.length, 0);
  assert.equal(historyCalls.length, 0);
  context.editingPromptLanguage = undefined; context.inlineLocked = true;
  generate(false); generate(true); history('saved-job');
  assert.equal(calls.length, 0);
  assert.equal(historyCalls.length, 0);
  context.inlineLocked = false;
  context.canLeaveInlineEditor = () => false;
  generate(false); generate(true); history('saved-job');
  assert.equal(calls.length, 0);
  assert.equal(historyCalls.length, 0);
  context.canLeaveInlineEditor = () => true;
  generate(false); generate(true); history('saved-job');
  assert.equal(calls.length, 2);
  assert.equal(calls[0][1].promptText, 'saved prompt');
  assert.equal(calls[0][1].referenceImage, undefined);
  assert.equal(calls[1][1].referenceImage.id, 'image');
  assert.deepEqual(historyCalls, [[context.item, 'saved-job', 'image', 'en']]);
  assert.equal((detail.match(/disabled=\{editingPromptLanguage !== undefined \|\| inlineLocked\}/g) || []).length, 5);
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
  const baseline = { id: 'item', prompts: [{ language: 'en', text: 'old' }] };
  const context = {
    item: baseline,
    editingPromptLanguage: 'en', promptDraft: 'new', promptEditBase: { current: baseline },
    inlineMutationBusyRef: { current: false }, inlineLocked: false, pendingInlineSaveRef: {}, t: value => value,
    api: {},
    saveItemEdits: (api, item, edits) => {
      assert.equal(item, baseline);
      assert.equal(edits.promptTexts.en, 'new');
      requests++;
      return new Promise((resolve, reject) => { finish = { resolve, reject }; });
    },
    dirtyItemEdits: (item, edits) => edits,
    setPendingSave: () => {},
    setInlineMutationBusy: value => { context.inlineLocked = value; },
    setInlineMutationError: value => { context.error = value; },
    setEditingPromptLanguage: value => { context.editingPromptLanguage = value; },
    setPromptDraft: value => { context.promptDraft = value; },
    setItem: value => { context.item = value; }, onChanged: () => {},
  };
  for (const name of ['saveInlineUpdate', 'commitInlineUpdate', 'endPromptEdit', 'cancelPromptEdit', 'startPromptEdit', 'confirmPromptEdit']) {
    context[name] = handler(detail, name, context);
  }
  const save = context.confirmPromptEdit();
  assert.equal(context.inlineLocked, true);
  assert.equal(context.promptDraft, 'new');
  await context.confirmPromptEdit();
  context.cancelPromptEdit();
  context.startPromptEdit('zh_hant', 'other');
  assert.equal(requests, 1);
  assert.equal(context.promptDraft, 'new');
  finish.reject(new Error('rejected'));
  await save;
  assert.ok(context.error);
  assert.equal(context.inlineLocked, false);
  assert.equal(context.editingPromptLanguage, 'en');
  assert.equal(context.promptDraft, 'new');
  const retry = context.confirmPromptEdit();
  finish.resolve({ status: 'saved', item: { ...context.item, prompts: [{ language: 'en', text: 'new' }] } });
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
      selectedStageJob: { id, status: 'accepted' }, batchReviewSession: undefined, editingBatch: false, ResultQuality: 'ResultQuality',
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
  const source = detail.slice(detail.indexOf('function useInlineEditor('), detail.indexOf('function InlineEditableField('));
  const context = {
    draft: 'edited', busy: false, baseline: { current: { onCommit: async () => false } },
    finish: () => { context.finished = true; },
  };
  const confirm = handler(source, 'confirm', context);
  await confirm();
  assert.equal(context.finished, undefined);
  assert.equal(context.draft, 'edited');
  context.busy = true;
  handler(source, 'cancel', context)();
  assert.equal(context.draft, 'edited');
  context.busy = false;
  context.baseline.current.onCommit = async () => true;
  await confirm();
  assert.equal(context.finished, true);
});

test('a new form defaults to the UI language while existing works open at their original prompt', () => {
  const language = handler(editor, 'editorLanguage', { itemOriginalLanguage: item => item?.language });
  assert.equal(language(undefined, 'zh_hant'), 'zh_hant');
  assert.equal(language({ language: 'zh_hans' }, 'en'), 'zh_hans');
  assert.equal(language({ language: 'original' }, 'en'), 'zh_hant');
  assert.equal(language({ language: 'en' }, 'zh_hant'), 'en');
  assert.match(editor, /hidden=\{activeLanguage !== field.code\}/);
});

test('loading a historical draft never claims a clipboard copy or runs a job', () => {
  let message;
  const context = {
    ...draftContext({ initialJobId: 'job' }),
    setBatchReviewPaused: value => { context.paused = value; },
    provider: 'provider', ensureBatchReviewSession: () => undefined,
    hasUnsubmittedDraft: () => false, setTemplateValues: () => {},
    jobAttachments: () => [{}, {}], restorableJobAttachments: () => [{}],
    jobPrompt: () => 'loaded prompt', jobAspectRatio: () => 'auto', jobQuality: () => 'medium',
    setPromptText: () => {}, setPromptLanguage: value => { context.promptLanguage = value; }, setAspectRatio: () => {}, setQuality: () => {},
    setProvider: () => {}, setEditAttachments: () => {}, setHistoryReviewJobId: () => {},
    setMessage: value => { message = value; }, t: value => value,
    window: { requestAnimationFrame: () => {} },
  };
  handler(generation, 'useJobAsDraft', context)({ id: 'job', prompt_language: 'zh_hant' });
  assert.equal(context.promptLanguage, 'zh_hant');
  assert.equal(message, 'draftReferencesMissing');
  assert.equal(context.paused, true);
});

test('modal focus excludes disabled fieldsets and the inert review stage in both Tab directions', () => {
  let focused = 0;
  const enabled = {
    isConnected: true, getAttribute: () => null, closest: () => null, matches: () => false,
    getClientRects: () => [1], focus: () => { focused++; },
  };
  const inert = { ...enabled, closest: selector => selector.includes('[inert]') ? {} : null };
  const inheritedDisabled = {
    isConnected: true, matches: selector => selector === ':disabled', hasAttribute: () => false,
    getClientRects: () => [1], getAttribute: () => null, closest: () => null,
  };
  const document = { activeElement: enabled, body: {}, documentElement: {} };
  assert.equal(handler(modalFocus, 'isAvailableFocusTarget', { document })(inheritedDisabled), false);
  let prevented = false;
  const container = { querySelectorAll: () => [inert, enabled, inheritedDisabled, inert], contains: () => true };
  const isAvailableFocusTarget = handler(modalFocus, 'isAvailableFocusTarget', {
    document, window: { getComputedStyle: () => ({ display: 'block', visibility: 'visible' }) },
  });
  const trap = handler(modalFocus, 'handleModalKeyDown', {
    document, containerRef: { current: container }, FOCUSABLE_SELECTOR: 'button:not(:disabled)', isAvailableFocusTarget,
  });
  trap({ key: 'Tab', nativeEvent: {}, shiftKey: false, stopPropagation: () => {}, preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(focused, 1);
  prevented = false;
  trap({ key: 'Tab', nativeEvent: {}, shiftKey: true, stopPropagation: () => {}, preventDefault: () => { prevented = true; } });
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

test('leaving a generation draft preserves it until the user agrees to replace it', () => {
  const source = { id: 'A' };
  const initialDraft = { promptText: 'source text', promptLanguage: 'en' };
  const draft = { dirty: true, promptText: 'my edits', attachments: [{ id: 'photo' }] };
  let mayReplace = false;
  const ctx = {
    composerDraftRef: { current: { item: source, draft, initialDraft } },
    generationJobRequestRef: { current: 0 },
    setGenerationDraft: value => { ctx.initial = value; },
    setGenerationSourceItem: value => { ctx.source = value; },
    setRestoredComposerDraft: value => { ctx.restored = value; },
    setStandaloneGenerationOpen: value => { ctx.open = value; },
    setFocusedGenerationJobId() {}, cancelPendingEdit() {}, setGenerationQueueOpen() {},
    setDetailReturnLanguage() {}, normalizePromptLanguage: lang => lang,
    window: { confirm: () => mayReplace }, t: key => key,
  };
  handler(app, 'openStandaloneGeneration', ctx)();
  assert.equal(ctx.source, source);
  assert.equal(ctx.initial, initialDraft);
  assert.equal(ctx.restored, draft);
  handler(app, 'closeStandaloneGeneration', ctx)();
  const useAnother = handler(app, 'openGenerationFromDetail', ctx);
  useAnother({ id: 'B' }, { promptText: 'new' });
  assert.equal(ctx.open, false);
  assert.equal(ctx.composerDraftRef.current.draft, draft);
  mayReplace = true;
  useAnother({ id: 'B' }, { promptText: 'new' });
  assert.equal(ctx.open, true);
  assert.equal(ctx.initial.promptText, 'new');
  assert.equal(ctx.restored, undefined);
  assert.equal(ctx.composerDraftRef.current, undefined);
});

test('return language is preserved for immediate return, reset on close or preference change', () => {
  const c = {
    detailReturnLanguage: undefined, preferredLanguage: 'en',
    setDetailReturnLanguage: value => { c.detailReturnLanguage = value; },
    setPreferredLanguage: value => { c.preferredLanguage = value; },
    setDetailId: () => {}, setFocusedGenerationJobId: () => {},
    setGenerationDraft: () => {}, generationJobRequestRef: { current: 0 },
    composerDraftRef: { current: undefined }, setRestoredComposerDraft: () => {},
    setStandaloneGenerationOpen: () => {}, setGenerationSourceItem: () => {},
    setGenerationQueueOpen: () => {}, cancelPendingEdit: () => {},
    normalizePromptLanguage: value => value,
    writeUiPreference() {}, PROMPT_LANGUAGE_STORAGE_KEY: 'language',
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

test('queue previews are confined to remote results and retry the original only for the current image', () => {
  const source = '/media/generation-results/gen_0123456789abcdef/result-0123456789ab.png';
  function load(hostname, queueSrc = source) {
    const img = {
      dataset: { queueSrc }, isConnected: true,
      getAttribute(key) { return this[key]; },
      addEventListener(name, listener, options) {
        assert.equal(name, 'error');
        assert.equal(options.once, true);
        this.fail = listener;
      },
    };
    handler(queueDrawer, 'loadQueueImage', { window: { location: { hostname } } })(img);
    assert.equal(img.dataset.queueSrc, queueSrc);
    return img;
  }
  for (const host of ['127.0.0.1', 'localhost', '[::1]']) {
    const img = load(host);
    assert.equal(img.src, source);
    assert.equal(img.fail, undefined);
  }
  for (const other of ['/media/originals/ab/result.png', '/media/generation-references/ref.png', source + '.webp', 'blob:demo']) {
    const img = load('studio.local', other);
    assert.equal(img.src, other);
    assert.equal(img.fail, undefined);
  }
  const remote = load('192.168.1.2');
  assert.equal(remote.src, source + '?preview=queue');
  remote.fail();
  assert.equal(remote.src, source);
  const detached = load('studio.local');
  detached.isConnected = false;
  detached.fail();
  assert.equal(detached.src, source + '?preview=queue');
  const replaced = load('studio.local');
  replaced.src = '/media/other.png';
  replaced.fail();
  assert.equal(replaced.src, '/media/other.png');
});
