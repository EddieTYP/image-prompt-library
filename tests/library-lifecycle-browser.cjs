const assert = require('node:assert/strict');
const { withLibrary, shortcutOnDismiss } = require('./browser-fixture.cjs');

const blockedLeave = p => p.evaluate(() =>
  !window.dispatchEvent(new Event('beforeunload', { cancelable: true })));

async function openActions(tab, title) {
  await tab.bringToFront();
  await tab.getByRole('button', { name: title, exact: true }).click();
  await tab.locator('.detail-management-actions summary:visible').click();
  return tab.locator('.detail-management-menu:visible');
}

async function openForm(tab, title) {
  const menu = await openActions(tab, title);
  await menu.getByRole('button', { name: 'Edit', exact: true }).click();
  const modal = tab.locator('.editor.modal');
  const titleField = modal.locator('.field-title input');
  await titleField.waitFor();
  return {
    modal, titleField, notes: modal.locator('.notes-field textarea'),
    submit: async () => {
      await tab.bringToFront();
      await modal.locator('.editor-actions .primary').click();
    },
    closed: () => modal.waitFor({ state: 'hidden' }),
  };
}

async function withRestrictedStorage(browser, url) {
  const context = await browser.newContext({ viewport: { width: 360, height: 750 } });
  try {
    await context.route('**/*', route => route.request().url().startsWith(url + '/') ? route.continue() : route.abort());
    const tab = await context.newPage();
    tab.setDefaultTimeout(15000);
    const errors = [];
    tab.on('pageerror', error => errors.push(error.message));
    await tab.addInitScript(() => {
      Object.defineProperty(window, 'localStorage', {
        get() { throw new DOMException('Storage disabled for this test', 'SecurityError'); },
      });
    });
    await tab.goto(url);
    await tab.locator('.first-run-language-card').getByRole('button', { name: /English/ }).click();
    await tab.locator('[data-card-id]').first().waitFor();
    await tab.locator('.gallery-config').click();
    await tab.locator('.config.open .display-trigger').click();
    await tab.locator('.config.open').waitFor({ state: 'hidden' });
    await tab.locator('button:has(.sample-darkroom)').click();
    await tab.waitForFunction(() => document.documentElement.dataset.skin === 'darkroom');
    await tab.locator('.display-dialog [role="status"]').waitFor();
    await tab.keyboard.press('Escape');
    await tab.locator('.add-fab').click();
    await tab.locator('.editor.modal').waitFor();
    assert.equal(await tab.evaluate(() => document.activeElement.id), 'reference-editor-title');
    assert.equal(await blockedLeave(tab), false);
    await tab.locator('.field-title input').fill('Temporary title');
    await tab.waitForFunction(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
    tab.once('dialog', dialog => dialog.dismiss());
    await tab.keyboard.press('Escape');
    assert.equal(await tab.locator('.field-title input').inputValue(), 'Temporary title');
    tab.once('dialog', dialog => dialog.accept());
    await tab.keyboard.press('Escape');
    await tab.locator('.editor.modal').waitFor({ state: 'detached' });
    assert.equal(await blockedLeave(tab), false);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
}

withLibrary(async ({ page, url, pageErrors }) => {
  const endpoint = url + '/api/items';
  const seed = await page.request.post(endpoint, { data: {
    title: 'Evening light', cluster_name: 'One-work collection', notes: 'Original note',
    prompts: [
      { language: 'en', text: 'A coastal village', is_primary: true, is_original: true },
      { language: 'zh_hant', text: '海邊小村' },
    ],
  } });
  assert.ok(seed.ok(), await seed.text());
  const { id } = await seed.json();
  const read = async () => (await page.request.get(endpoint + '/' + id)).json();
  const peer = await page.context().newPage();
  peer.setDefaultTimeout(15000);
  peer.on('pageerror', error => pageErrors.push(error.message));
  await Promise.all([page.goto(url), peer.goto(url)]);
  let a = await openForm(page, 'Evening light');
  await a.titleField.fill('Blue hour');
  assert.equal(await blockedLeave(page), true);
  let b = await openForm(peer, 'Evening light');
  await b.notes.fill('Written in a second tab');
  await b.submit();
  await b.closed();
  await a.submit();
  await a.closed();
  assert.equal((await read()).title, 'Blue hour');
  assert.equal((await read()).notes, 'Written in a second tab');
  assert.equal(await blockedLeave(page), false);
  console.log('Concurrent edits to different fields merged.');

  await peer.reload();
  a = await openForm(page, 'Blue hour');
  await a.titleField.fill('Morning');
  b = await openForm(peer, 'Blue hour');
  await b.titleField.fill('Night');
  await b.submit();
  await b.closed();
  await a.submit();
  const conflict = a.modal.locator('.item-edit-conflict');
  await conflict.waitFor();
  assert.match(await conflict.innerText(), /Morning/);
  assert.match(await conflict.innerText(), /Night/);
  assert.equal((await read()).title, 'Night');
  await conflict.getByRole('radio', { name: /Keep my draft/ }).check();
  await conflict.getByRole('button', { name: 'Save choices' }).click();
  await a.closed();
  assert.equal((await read()).title, 'Morning');
  console.log('Conflicting titles required an explicit choice.');

  const activePrompt = form => form.modal.locator('.editor-prompt textarea:visible');
  await peer.reload();
  a = await openForm(page, 'Morning');
  await activePrompt(a).fill('');
  await a.notes.fill('Keep the new note');
  b = await openForm(peer, 'Morning');
  await activePrompt(b).fill('New source in the second tab');
  await b.submit();
  await b.closed();
  await a.submit();
  await conflict.getByRole('radio', { name: /Use Library version/ }).check();
  await conflict.getByRole('button', { name: 'Save choices' }).click();
  await a.closed();
  const kept = await read();
  assert.equal(kept.notes, 'Keep the new note');
  assert.equal(kept.prompts.find(p => p.is_original).language, 'en');

  // Each tab keeps a different language. Combining the removals blindly would
  // lose the last prompt even though each form contained a valid text.
  await peer.reload();
  a = await openForm(page, 'Morning');
  await a.modal.locator('[data-language="zh_hant"]').click();
  await activePrompt(a).fill('');
  b = await openForm(peer, 'Morning');
  await activePrompt(b).fill('');
  await b.submit();
  await b.closed();
  await a.submit();
  await conflict.getByText('Keep one complete prompt set').waitFor();
  assert.match(await conflict.innerText(), /海邊小村/);
  assert.match(await conflict.innerText(), /New source in the second tab/);
  assert.deepEqual((await read()).prompts.map(p => p.language), ['zh_hant']);
  await conflict.getByRole('radio', { name: /Keep my draft/ }).check();
  await conflict.getByRole('button', { name: 'Save choices' }).click();
  await a.closed();
  const chosen = await read();
  assert.equal(chosen.prompts.length, 1);
  assert.equal(chosen.prompts[0].text, 'New source in the second tab');
  assert.equal(chosen.prompts[0].is_original, true);

  a = await openForm(page, 'Morning');
  await a.modal.locator('[data-language="zh_hans"]').click();
  await activePrompt(a).fill('海边小村');
  await a.submit();
  await a.closed();
  a = await openForm(page, 'Morning');
  await a.modal.locator('[data-language="zh_hant"]').click();
  assert.ok(await activePrompt(a).inputValue());
  await activePrompt(a).fill('');
  await a.submit();
  await a.closed();
  assert.deepEqual((await read()).prompts.map(p => p.language).sort(), ['en', 'zh_hans']);
  console.log('Concurrent translation removals, original choice and clearing an automatic conversion passed.');

  await peer.reload();
  a = await openForm(page, 'Morning');
  b = await openForm(peer, 'Morning');
  await b.notes.fill('Do not delete this newer change');
  await b.submit();
  await b.closed();
  await page.bringToFront();
  page.once('dialog', dialog => dialog.accept());
  const deletion = page.waitForResponse(response => response.request().method() === 'DELETE');
  await a.modal.locator('.editor-actions .danger').click();
  assert.equal((await deletion).status(), 412);
  await a.modal.getByRole('alert').filter({ hasText: 'another tab' }).waitFor();
  assert.equal((await read()).notes, 'Do not delete this newer change');
  await page.keyboard.press('Escape');
  await a.closed();
  await peer.close();
  console.log('Stale delete preserved the current version.');

  await (await openActions(page, 'Morning')).getByRole('button', { name: 'Archive', exact: true }).click();
  await page.locator('.detail.modal').waitFor({ state: 'hidden' });
  await page.locator('.tab-archived').click();
  await (await openActions(page, 'Morning')).getByRole('button', { name: 'Restore', exact: true }).click();
  await page.locator('.detail.modal').waitFor({ state: 'hidden' });
  await page.locator('.tab-library').click();
  await page.getByRole('button', { name: 'Morning', exact: true }).waitFor();
  assert.equal((await read()).cluster.name, 'One-work collection');
  assert.equal((await read()).archived, false);
  console.log('Archive and restore preserved the sole item’s collection.');

  await page.locator('.select-fab').click();
  await page.getByRole('button', { name: 'Select Morning', exact: true }).click();
  const changedAfterSelection = await page.request.patch(endpoint + '/' + id, { data: { notes: 'Revised after selection' } });
  assert.ok(changedAfterSelection.ok(), await changedAfterSelection.text());
  page.once('dialog', dialog => dialog.accept());
  const batch = page.waitForResponse(response => response.url() === endpoint + '/batch');
  await shortcutOnDismiss(page, '.selection-toolbar', 'g');
  await page.locator('.selection-toolbar-desktop-delete').click();
  const batchResult = await (await batch).json();
  assert.equal(batchResult.changed, 0);
  assert.equal(batchResult.failed, 1);
  await page.getByText(/changed after selection/).waitFor();
  await page.locator('.selection-toolbar').waitFor({ state: 'detached' });
  assert.equal((await read()).notes, 'Revised after selection');
  console.log('Batch delete rechecked the version selected before the other tab wrote.');

  await page.locator('#generation-prompt-input').fill('Still editing');
  console.log('Generate is available immediately when batch selection ends.');
  assert.equal(await blockedLeave(page), true);
  await page.keyboard.press('Escape');
  await page.locator('.generation-panel').waitFor({ state: 'detached' });
  assert.equal(await blockedLeave(page), true);
  await page.locator('.generate-fab').click();
  assert.equal(await page.locator('#generation-prompt-input').inputValue(), 'Still editing');
  await page.locator('#generation-prompt-input').fill('');
  await page.keyboard.press('Escape');
  await page.locator('.generation-panel').waitFor({ state: 'detached' });
  await page.locator('.select-fab').waitFor();
  assert.equal(await blockedLeave(page), false);
  await withRestrictedStorage(page.context().browser(), url);
  assert.deepEqual(pageErrors, []);
  console.log('Dirty reload guards, mobile focus and restricted browser storage passed.');
}).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
