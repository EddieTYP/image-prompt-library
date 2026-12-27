const assert = require('node:assert/strict');
const { withLibrary, fixtureImage } = require('./browser-fixture.cjs');

withLibrary(async ({ page, url, pageErrors }) => {
  const endpoint = url + '/api/items';
  const seed = await page.request.post(endpoint, { data: {
    title: 'Version fixture', cluster_name: 'Fixture collection', source_url: 'https://example.test/reference', notes: 'Fixture note',
    prompts: [
      { language: 'en', text: 'Moonlight', is_primary: true, is_original: true },
      { language: 'zh_hant', text: '月光', provenance: { kind: 'translation', source_language: 'en', method: 'browser-test' } },
    ],
  } });
  assert.ok(seed.ok(), await seed.text());
  const { id } = await seed.json();
  const itemUrl = endpoint + '/' + id;
  const getItem = async () => (await page.request.get(itemUrl)).json();
  const otherTab = async data => {
    const response = await page.request.patch(itemUrl, { data });
    assert.ok(response.ok(), await response.text());
    return response.json();
  };
  const image = await page.request.post(itemUrl + '/images', { multipart: {
    file: { name: 'fixture.png', mimeType: 'image/png', buffer: fixtureImage },
  } });
  assert.ok(image.ok(), await image.text());

  const editor = page.locator('.editor.modal');
  const editorTitle = editor.locator('.field-title input');
  const detail = page.locator('.detail.modal');
  const save = async () => {
    await editor.getByRole('button', { name: 'Save reference', exact: true }).click();
    await editor.waitFor({ state: 'hidden' });
  };
  const openDetail = async title => {
    await page.getByRole('button', { name: title, exact: true }).click();
    await detail.locator('.title-inline-edit').waitFor();
  };
  const openEditor = async title => {
    await openDetail(title);
    await detail.locator('.detail-management-actions summary:visible').click();
    await detail.locator('.detail-management-menu:visible').getByRole('button', { name: 'Edit', exact: true }).click();
    await editorTitle.waitFor();
  };
  await page.goto(url);

  const newReference = page.locator('.add-fab');
  await newReference.click();
  await editorTitle.press('Escape');
  await editor.waitFor({ state: 'hidden' });
  await newReference.click();
  await editorTitle.fill('Unsaved title');
  for (const close of [
    () => editorTitle.press('Escape'),
    () => page.locator('.modal-backdrop').click({ position: { x: 2, y: 2 } }),
    () => editor.getByRole('button', { name: 'Close', exact: true }).click(),
  ]) {
    const confirm = page.waitForEvent('dialog').then(async dialog => {
      assert.match(dialog.message(), /Discard your unsaved changes/);
      await dialog.dismiss();
    });
    await Promise.all([confirm, close()]);
    assert.equal(await editorTitle.inputValue(), 'Unsaved title');
  }
  const acceptDiscard = page.waitForEvent('dialog').then(dialog => dialog.accept());
  await Promise.all([acceptDiscard, editorTitle.press('Escape')]);
  await editor.waitFor({ state: 'hidden' });

  // A failed image request can leave the metadata saved on the server.
  // Clearing the pending file must not turn a required image into an optional one.
  await newReference.click();
  await editorTitle.fill('Retry my picture');
  await editor.locator('.prompt-field textarea:visible').first().fill('Still blue');
  const pendingImage = editor.locator('.result-drop-zone input');
  const chooseImage = () => pendingImage.setInputFiles({ name: 'required.png', mimeType: 'image/png', buffer: fixtureImage });
  const savePartial = editor.getByRole('button', { name: 'Save reference', exact: true });
  await chooseImage();
  const imageEndpoint = url + '/api/items/*/images';
  const refuseImage = route => route.fulfill({ status: 503, json: { detail: 'Image upload unavailable' } });
  await page.route(imageEndpoint, refuseImage);
  await savePartial.click();
  await editor.getByRole('alert').filter({ hasText: /Some changes were saved/ }).waitFor();
  const matchingItems = async () => (await (await page.request.get(endpoint, { params: { q: 'Retry my picture' } })).json()).items;
  const [incomplete] = await matchingItems();
  assert.ok(incomplete.id);
  await editor.locator('.result-drop-zone .remove-file').click();
  assert.ok(await savePartial.isDisabled(), 'a newly created work still needs its required image');
  assert.equal(await editorTitle.inputValue(), 'Retry my picture');
  await page.unroute(imageEndpoint, refuseImage);
  await chooseImage();
  await save();
  assert.deepEqual((await matchingItems()).map(item => item.id), [incomplete.id]);
  const completed = await (await page.request.get(endpoint + '/' + incomplete.id)).json();
  assert.deepEqual(completed.images.map(image => image.role), ['result_image']);
  console.log('Partial create requires the selected file and reuses the same work on retry.');

  // A bad replacement keeps the previous valid file. Once that upload
  // succeeds its old validation error must not block retrying the reference.
  await newReference.click();
  await editorTitle.fill('Retry only the reference');
  await editor.locator('.prompt-field textarea:visible').first().fill('Green garden');
  await chooseImage();
  await editor.locator('.result-drop-zone img').waitFor();
  await pendingImage.setInputFiles({ name: 'damaged.png', mimeType: 'image/png', buffer: Buffer.from('corrupt') });
  await editor.locator('.result-drop-zone [role=alert]').filter({ hasText: 'previous selection' }).waitFor();
  await editor.locator('.reference-drop-zone input').setInputFiles({
    name: 'reference.png', mimeType: 'image/png', buffer: fixtureImage,
  });
  let fileRequests = 0;
  const failSecond = route => ++fileRequests === 2 ? refuseImage(route) : route.continue();
  await page.route(imageEndpoint, failSecond);
  await savePartial.click();
  await editor.getByRole('alert').filter({ hasText: /Some changes were saved/ }).waitFor();
  assert.equal(await editor.locator('.result-drop-zone [role=alert]').count(), 0);
  assert.ok(await savePartial.isEnabled());
  await save();
  await page.unroute(imageEndpoint, failSecond);
  assert.equal(fileRequests, 3, 'only the unfinished reference should be retried');
  const [both] = (await (await page.request.get(endpoint, { params: { q: 'Retry only the reference' } })).json()).items;
  const finished = await (await page.request.get(endpoint + '/' + both.id)).json();
  assert.deepEqual(finished.images.map(image => image.role), ['result_image', 'reference_image']);
  console.log('Acknowledged result clears its previous preview error before reference retry.');

  // Lose the successful create response, then edit before retrying while
  // another tab adds a note. The partial reference must be reused once.
  const creationKeys = [];
  let createdId;
  const dropCreateResponse = async route => {
    if (route.request().method() !== 'POST') return route.fallback();
    creationKeys.push(route.request().headers()['idempotency-key']);
    const response = await route.fetch();
    assert.ok(response.ok(), await response.text());
    if (creationKeys.length === 1) {
      createdId = (await response.json()).id;
      return route.abort('connectionreset');
    }
    return route.fulfill({ response });
  };
  await page.route(endpoint, dropCreateResponse);
  await newReference.click();
  await editorTitle.fill('Unconfirmed create');
  await editor.locator('.prompt-field textarea:visible').first().fill('Blue door');
  await editor.locator('.result-drop-zone input').setInputFiles({
    name: 'fixture.png', mimeType: 'image/png', buffer: fixtureImage,
  });
  await editor.getByRole('button', { name: 'Save reference', exact: true }).click();
  await editor.getByText(/Save confirmation was interrupted/).waitFor();
  assert.ok(createdId);
  assert.ok((await page.request.patch(endpoint + '/' + createdId, { data: { notes: 'Other tab' } })).ok());
  await editorTitle.fill('Updated after disconnection');
  await save();
  assert.ok(creationKeys[0]);
  assert.deepEqual(creationKeys, [creationKeys[0], creationKeys[0]]);
  const createdOnce = await (await page.request.get(endpoint + '/' + createdId)).json();
  assert.equal(createdOnce.title, 'Updated after disconnection');
  assert.equal(createdOnce.notes, 'Other tab');
  assert.equal(createdOnce.images.length, 1);
  assert.equal((await (await page.request.get(endpoint, { params: { q: 'Unconfirmed create' } })).json()).total, 0);
  await page.unroute(endpoint, dropCreateResponse);

  // A delayed tag save must not accept and then erase another value.
  await openDetail('Updated after disconnection');
  const createdUrl = endpoint + '/' + createdId;
  let releaseTag;
  const delayedTag = new Promise(resolve => { releaseTag = resolve; });
  const holdTag = async route => {
    if (route.request().method() === 'PATCH') await delayedTag;
    return route.fallback();
  };
  await page.route(createdUrl, holdTag);
  await detail.locator('.add-tag-chip').click();
  const tagInput = detail.locator('.tag-add-input');
  await tagInput.fill('Coast');
  const tagRequest = page.waitForRequest(r => r.url() === createdUrl && r.method() === 'PATCH');
  await tagInput.press('Enter');
  await tagRequest;
  const tagLocked = await tagInput.isDisabled();
  releaseTag();
  await tagInput.waitFor({ state: 'hidden' });
  await page.unroute(createdUrl, holdTag);

  // If another tab deletes the work while several editors are active, saving
  // a new copy must include all of the local drafts, not just the last submit.
  await detail.locator('.notes-inline-edit').dblclick();
  await detail.locator('.notes-inline-edit textarea').fill('Unsubmitted notes');
  await detail.locator('.prompt-edit-icon').click();
  await detail.locator('.prompt-edit-textarea').fill('The complete prompt');
  await detail.locator('.add-tag-chip').click();
  await tagInput.fill('Window');
  await detail.locator('.title-inline-edit').dblclick();
  await detail.locator('.title-inline-edit input').fill('Recovered together');
  assert.ok((await page.request.delete(createdUrl)).ok());
  await detail.locator('.title-inline-edit .inline-edit-confirm').click();
  const recovery = page.waitForResponse(r => r.url() === endpoint && r.request().method() === 'POST');
  await detail.locator('.item-edit-conflict button.primary').click();
  const completeDraft = await (await recovery).json();
  assert.equal(completeDraft.title, 'Recovered together');
  assert.deepEqual({
    notes: completeDraft.notes,
    prompt: completeDraft.prompts.find(prompt => prompt.language === 'en')?.text,
    tags: completeDraft.tags.map(tag => tag.name).sort(),
    tagLocked,
  }, { notes: 'Unsubmitted notes', prompt: 'The complete prompt', tags: ['Coast', 'Window'], tagLocked: true });
  await detail.locator('.title-inline-edit').filter({ hasText: 'Recovered together' }).waitFor();
  await detail.locator('.detail-side-actions > .close').click();
  await detail.waitFor({ state: 'hidden' });
  console.log('Delayed tag save and multi-field recovery after deletion passed.');

  await openEditor('Version fixture');
  const baseline = await getItem();
  const concurrent = await otherTab({ prompts: baseline.prompts.map(prompt => (
    prompt.language === 'en' ? { ...prompt, text: 'New prompt in another tab' } : prompt
  )) });
  await editorTitle.fill('Renamed fixture');
  await save();
  const merged = await getItem();
  assert.equal(merged.title, 'Renamed fixture');
  assert.deepEqual(merged.prompts, concurrent.prompts);

  await openEditor('Renamed fixture');
  await editorTitle.fill('Draft title');
  await otherTab({ title: 'Library title' });
  const saveButton = editor.getByRole('button', { name: 'Save reference', exact: true });
  await saveButton.click();
  const choices = editor.locator('.item-edit-conflict');
  await choices.getByRole('heading', { name: 'This reference has changed' }).waitFor();
  assert.match(await choices.innerText(), /Draft title/);
  assert.match(await choices.innerText(), /Library title/);
  assert.equal((await getItem()).title, 'Library title');
  await choices.getByRole('button', { name: 'Cancel', exact: true }).click();
  assert.equal(await editorTitle.inputValue(), 'Draft title');
  await saveButton.click();
  await choices.getByRole('radio', { name: /Keep my draft/ }).check();
  await choices.getByRole('button', { name: 'Save choices', exact: true }).click();
  await editor.waitFor({ state: 'hidden' });
  assert.equal((await getItem()).title, 'Draft title');

  await openEditor('Draft title');
  for (const field of [editor.locator('input[list="collection-suggestions"]'), editor.getByLabel('Source URL', { exact: true }), editor.locator('.notes-field textarea')]) {
    await field.click();
    await field.fill('');
    assert.equal(await field.inputValue(), '');
  }
  const clearingResponse = page.waitForResponse(response => response.url() === itemUrl && response.request().method() === 'PATCH');
  const [clearing] = await Promise.all([clearingResponse, save()]);
  assert.ok(clearing.ok(), await clearing.text());
  assert.deepEqual(clearing.request().postDataJSON(), { cluster_name: null, notes: null, source_url: null });
  const cleared = await getItem();
  assert.equal(cleared.cluster, null);
  assert.equal(cleared.source_url, null);
  assert.equal(cleared.notes, null);
  assert.deepEqual(cleared.prompts, merged.prompts);

  await openDetail('Draft title');
  await detail.locator('.prompt-edit-icon').click();
  const inlinePrompt = detail.locator('.prompt-edit-textarea');
  await inlinePrompt.fill('Inline prompt edit');
  await otherTab({ notes: 'A concurrent note' });
  await detail.locator('.prompt-edit-controls .inline-edit-confirm').click();
  await inlinePrompt.waitFor({ state: 'hidden' });
  const inlineSaved = await getItem();
  assert.equal(inlineSaved.notes, 'A concurrent note');
  assert.equal(inlineSaved.prompts.find(prompt => prompt.language === 'en').text, 'Inline prompt edit');
  assert.deepEqual(inlineSaved.prompts.find(prompt => prompt.language === 'zh_hant').provenance,
    cleared.prompts.find(prompt => prompt.language === 'zh_hant').provenance);

  let favoriteFailed = false;
  await page.route(itemUrl, route => {
    if (!favoriteFailed && route.request().method() === 'PATCH') {
      favoriteFailed = true;
      return route.fulfill({ status: 500, json: { detail: 'Synthetic failure' } });
    }
    return route.fallback();
  });
  await detail.locator('.favorite-button:visible').click();
  await detail.getByRole('alert').filter({ hasText: 'Save failed' }).waitFor();
  await detail.locator('.favorite-button:visible').click();
  await detail.getByRole('button', { name: 'Saved', exact: true }).waitFor();
  assert.equal((await getItem()).favorite, true);

  await detail.locator('.detail-side-actions > .close').click();
  await detail.waitFor({ state: 'hidden' });
  await openEditor('Draft title');
  const attempts = [];
  const uploadUrl = itemUrl + '/images';
  page.on('request', request => {
    if (request.method() === 'POST' && request.url() === uploadUrl) attempts.push(request.headers()['idempotency-key']);
  });
  // Lose the response after a real browser upload. Replaying a multipart
  // request with route.fetch() can strip WebKit's file-backed body.
  await page.evaluate(target => {
    const send = window.fetch;
    window.fetch = async function(...args) {
      const response = await send.apply(window, args);
      if (response.url === target && response.ok && args[1]?.method === 'POST') {
        window.fetch = send;
        throw new TypeError('Simulated connection reset after upload');
      }
      return response;
    };
  }, uploadUrl);
  // Only meaningful controls are offered for an existing single image.
  const rows = editor.locator('.item-image-manager-row');
  const existingPreview = editor.locator('.result-drop-zone img');
  assert.equal(await rows.count(), 0);
  assert.equal(await existingPreview.getAttribute('alt'), 'Primary');
  await existingPreview.evaluate(image => image.decode());
  assert.equal(await editor.locator('.result-drop-zone .remove-file').count(), 0);
  const imageCount = (await getItem()).images.length;
  await editor.locator('.result-drop-zone input').setInputFiles({
    name: 'another.png', mimeType: 'image/png', buffer: fixtureImage,
  });
  await saveButton.click();
  await editor.getByRole('alert').waitFor();
  assert.equal((await getItem()).images.length, imageCount + 1);
  await save();
  assert.ok(attempts[0]);
  assert.deepEqual(attempts, [attempts[0], attempts[0]]);
  assert.equal((await getItem()).images.length, imageCount + 1);

  const [first, second] = (await getItem()).images;
  await openEditor('Draft title');
  await page.setViewportSize({ width: 320, height: 700 });
  await rows.nth(1).waitFor();
  assert.deepEqual(await editor.locator('.item-image-manager, .item-image-manager-row, .item-image-manager-actions')
    .evaluateAll(nodes => nodes.filter(node => node.scrollWidth > node.clientWidth + 1).map(node => node.className)), []);
  const action = (index, name) => rows.nth(index).getByRole('button', { name, exact: true });
  assert.ok((await action(1, 'Set as primary image').boundingBox()).width >= 44);
  await action(1, 'Set as primary image').click();
  await save();
  assert.deepEqual((await getItem()).images.map(image => image.id), [second.id, first.id]);
  await page.setViewportSize({ width: 1280, height: 900 });
  await openEditor('Draft title');
  await action(0, 'Move image later').click();
  await rows.nth(1).locator('select').selectOption('reference_image');
  assert.ok(await action(0, 'Remove image').isDisabled());
  assert.ok(await rows.first().locator('select').isDisabled());
  await save();
  assert.deepEqual((await getItem()).images.map(image => [image.id, image.role]),
    [[first.id, 'result_image'], [second.id, 'reference_image']]);
  await openEditor('Draft title');
  await action(1, 'Remove image').click();
  await existingPreview.waitFor();
  assert.equal(await rows.count(), 0);
  await save();
  assert.deepEqual((await getItem()).images.map(image => image.id), [first.id]);
  console.log('Primary image, role, move, last result protection and removal passed.');
  await openEditor('Draft title');
  await editorTitle.fill('Recovered draft');
  assert.ok((await page.request.delete(itemUrl)).ok());
  await saveButton.click();
  await editor.getByText(/This reference was deleted/).waitFor();
  assert.equal(await editorTitle.inputValue(), 'Recovered draft');
  await editor.getByRole('button', { name: 'Save as new reference', exact: true }).click();
  await editor.waitFor({ state: 'hidden' });
  const recovered = (await (await page.request.get(endpoint, { params: { q: 'Recovered draft' } })).json()).items[0];
  assert.notEqual(recovered.id, id);
  assert.equal(recovered.prompts.find(prompt => prompt.language === 'en').text, 'Inline prompt edit');
  // Provider settings can be opened over a draft. A successful connection
  // removes the opener, so focus must fall back inside the composer.
  let connected = false;
  let submissions = 0;
  page.on('request', request => {
    if (request.method() === 'POST' && request.url().includes('/api/generation-jobs')) submissions++;
  });
  await page.route('**/api/generation-providers', route => route.fulfill({ json: [{
    provider: 'openai_codex_oauth_native', display_name: 'ChatGPT', configured: true,
    available: connected, authenticated: connected, can_generate: connected,
    state: connected ? 'connected' : 'not_connected', max_input_images: 4,
    features: { text_to_image: true, image_edit: true, text_reference_to_image: true },
  }] }));
  const generate = page.locator('.generate-fab');
  const promptBox = page.locator('#generation-prompt-input');
  await generate.click();
  await promptBox.fill('Unsent with reference');
  const providerBlocker = page.locator('#generation-provider-blocker');
  await page.waitForFunction(() => Boolean(document.querySelector('#generation-provider-blocker')?.textContent));
  assert.equal(await providerBlocker.getAttribute('role'), 'status');
  assert.match(await providerBlocker.textContent(), /ChatGPT/);
  for (const selector of ['.generation-provider-trigger', '.generation-primary-action', '.generation-count-trigger']) {
    assert.equal(await page.locator(selector).getAttribute('aria-describedby'), 'generation-provider-blocker');
  }
  await page.locator('.generation-attachment-input').setInputFiles({
    name: 'test.png', mimeType: 'image/png', buffer: fixtureImage,
  });
  await page.locator('.generation-reference-card').waitFor();
  await page.locator('.generation-provider-connect').click();
  await page.locator('#config-drawer:not([inert]) .panel-close').waitFor();
  connected = true;
  await page.locator('#config-drawer .panel-close').click();
  await page.locator('.generation-primary-action:enabled').waitFor();
  await page.waitForFunction(() => document.activeElement?.id === 'generation-prompt-input');
  assert.equal(await promptBox.inputValue(), 'Unsent with reference');
  await page.keyboard.press('Escape');
  await promptBox.waitFor({ state: 'detached' });
  await generate.click();
  await promptBox.waitFor();
  assert.equal(await promptBox.inputValue(), 'Unsent with reference');
  assert.equal(await page.locator('.generation-reference-card').count(), 1);
  await page.keyboard.press('Escape');
  await promptBox.waitFor({ state: 'detached' });
  assert.equal(submissions, 0);
  assert.deepEqual(pageErrors, []);
  console.log('Item editing browser regression passed.');
}).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
