// A real library and local provider exercise the save and history paths.
const assert = require('node:assert/strict');
const { withLibrary } = require('./browser-fixture.cjs');

withLibrary(async ({ page, url, pageErrors }) => {
  const one = selector => page.locator(selector).first();
  const click = selector => one(selector).click();
  const close = async selector => {
    await page.keyboard.press('Escape');
    await one(selector).waitFor({ state: 'hidden' });
  };
  const countSaves = [];
  page.on('request', request => {
    if (request.method() === 'POST' && request.url().endsWith('/accept-as-new-item')) countSaves.push(request.postDataJSON());
  });
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  const failures = [];
  const check = (condition, description) => {
    console.log(condition ? 'PASS' : 'FAIL', description);
    if (!condition) failures.push(description);
  };
  await page.getByRole('button', { name: 'Canvas control', exact: true }).click();
  const chinese = page.getByRole('tab', { name: /繁中/ });
  const checkChoice = async action => {
    await chinese.waitFor();
    await one('.title-inline-edit').waitFor();
    check(await chinese.getAttribute('aria-selected') === 'true', action + ' returns to the selected empty translation');
  };
  await chinese.click();
  await click('.generate-variant-button:visible');
  await one('.image-edit-panel').waitFor();
  await close('.image-edit-panel');
  await checkChoice('Image editor');
  await chinese.click();
  await click('.prompt-generate-action');
  const prompt = one('#generation-prompt-input');
  assert.equal(await prompt.inputValue(), 'Canvas control', 'fallback language used for generation');
  await close('.generation-panel');
  await checkChoice('Composer');

  const showHistory = async () => {
    await click('.generation-details summary');
    await click('.generation-history-link');
  };
  await showHistory();
  const history = one('.generation-history-prompt-preview textarea');
  await page.waitForSelector('.generation-history-prompt-preview textarea, #generation-prompt-input, .generation-history-missing');
  check(await history.isVisible() && (await history.inputValue()) === 'Canvas control', 'standalone saved image opens its own read-only history');
  await close('.generation-panel');
  await page.route('**/api/generation-jobs/*', route => route.fulfill({ status: 404, json: { detail: 'No longer available' } }));
  await showHistory();
  await page.waitForSelector('.generation-history-missing, #generation-prompt-input, .generation-history-prompt-preview textarea');
  check(await one('.generation-history-missing').isVisible() && !await prompt.count(), 'unavailable history cannot fall through to a new job');
  await close('.generation-panel');
  await page.unroute('**/api/generation-jobs/*');
  await close('.detail.modal');

  // An unsaved reference must survive closing the composer, reviewing the
  // same result via the queue, and returning to the parked draft.
  await click('.generate-fab');
  await prompt.fill('Fresh single editor control');
  await click('.generation-primary-action');
  await one('.generation-result-image:visible').evaluate(image => image.decode());
  const more = one('.generation-secondary-actions');
  const ensureMore = async () => {
    await more.waitFor();
    if (!(await more.evaluate(details => details.open))) await more.locator('summary').click();
  };
  await ensureMore();
  await more.getByRole('button', { name: 'Use as reference image' }).click();
  await one('.generation-reference-card').waitFor();
  await ensureMore();
  const discard = more.locator('button.danger');
  check(await discard.isDisabled(), 'active reference disables result discard');
  await click('.generation-workspace-close:enabled');
  await one('.generation-panel').waitFor({ state: 'hidden' });
  await click('.generation-queue-trigger');
  const retained = one('.generation-queue-quick-discard');
  await retained.waitFor();
  check(await retained.isDisabled(), 'parked reference disables quick discard');
  await click('.generation-queue-quick-expand');
  await ensureMore();
  check(await discard.isDisabled(), 'history review cannot discard a parked reference');
  await click('.generation-workspace-close:enabled');
  await one('.generation-panel').waitFor({ state: 'hidden' });
  await click('.generate-fab');
  await one('.generation-reference-preview').waitFor();
  await click('.generation-reference-actions button[aria-label^="Remove reference"]');
  await click('.generation-workspace-close:enabled');
  await one('.generation-panel').waitFor({ state: 'hidden' });
  await click('.generation-queue-trigger');
  await retained.waitFor();
  check(await retained.isEnabled(), 'explicitly removing the reference restores discard');
  await retained.click();
  await one('.review-dialog[open]').waitFor();
  check(await retained.isVisible(), 'single result stays intact until explicit confirmation');
  await click('.review-dialog .review-confirm:enabled');
  await retained.waitFor({ state: 'hidden' });
  await close('.generation-queue-drawer.open');

  async function prepareResult() {
    await click('.generate-fab');
    await prompt.fill('Fresh single editor control');
    await click('.generation-primary-action');
    await one('.generation-result-image:visible').evaluate(image => image.decode());
    await click('.stage-action.primary');
  }
  await prepareResult();
  const title = one('.generation-save-view .suggested-title-field input');
  const confirm = one('.generation-save-actions .primary');
  assert.ok(await title.evaluate(async input => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return document.activeElement === input;
  }), 'opening the save view must not move focus out of the title during typing');
  await title.fill('Discard this title');
  await confirm.focus();
  // Exercise the closing frame directly. A browser round trip after the
  // native confirmation may already deliver Enter to the restored action.
  await confirm.evaluate(button => {
    const panel = button.closest('.generation-save-view');
    const observer = new MutationObserver(() => {
      if (!panel.classList.contains('is-closing')) return;
      observer.disconnect();
      window.saveExitBlocked = panel.inert && button.disabled;
      button.click();
    });
    observer.observe(panel, { attributes: true, attributeFilter: ['class'] });
  });
  page.once('dialog', d => d.accept());
  await page.keyboard.press('Escape');
  await one('.generation-save-view').waitFor({ state: 'hidden' });
  assert.equal(await page.evaluate(() => window.saveExitBlocked), true);
  assert.equal(countSaves.length, 0, 'confirming discard cannot submit the focused Save button during exit');
  const saveTrigger = one('.stage-action.primary');
  assert.ok(await saveTrigger.evaluate(button => document.activeElement === button),
    'discard must return focus to Save as new');
  await page.keyboard.press('Enter');
  await title.waitFor();
  assert.notEqual(await title.inputValue(), 'Discard this title');
  assert.equal(countSaves.length, 0);
  console.log('Save stays disabled on exit. Enter on the restored action opens a fresh review.');

  // During the exit the header close button is disabled. The parent dialog
  // itself is a focus target and must not lose focus to the remounted action.
  await confirm.evaluate(button => {
    const panel = button.closest('.generation-save-view');
    const observer = new MutationObserver(() => {
      if (!panel.classList.contains('is-closing')) return;
      observer.disconnect();
      document.querySelector('.generation-panel.modal').focus();
    });
    observer.observe(panel, { attributes: true, attributeFilter: ['class'] });
  });
  await page.keyboard.press('Escape');
  await one('.generation-save-view').waitFor({ state: 'hidden' });
  assert.ok(await one('.generation-panel.modal').evaluate(panel => document.activeElement === panel),
    'restoration must preserve another control focused during exit');
  // An interrupted save can lose its destination in another session. Rescue
  // the original bytes here without making the user dismiss their draft.
  await saveTrigger.click();
  await title.fill('Unsubmitted draft');
  const previewPath = await one('.generation-save-view img').getAttribute('src');
  await page.route('**/accept-as-new-item', route => route.fulfill({
    status: 409, headers: { 'X-Library-Conflict': 'generation-save-target-lost' },
    json: { detail: 'Target lost' },
  }), { times: 1 });
  await confirm.click();
  await one('.generation-save-message').waitFor();
  const rescue = page.locator('.generation-save-actions a[download]');
  assert.equal(await rescue.count(), 1, 'a lost destination offers Download in place of Save');
  assert.equal(await rescue.getAttribute('href'), previewPath);
  const [download] = await Promise.all([page.waitForEvent('download'), rescue.click()]);
  const chunks = [];
  for await (const chunk of await download.createReadStream()) chunks.push(chunk);
  assert.deepEqual(Buffer.concat(chunks), await (await page.request.get(new URL(previewPath, url).href)).body());
  assert.equal(await title.inputValue(), 'Unsubmitted draft');
  assert.equal(countSaves.length, 1, 'downloading must not resubmit');
  page.once('dialog', dialog => dialog.accept());
  await close('.generation-save-view');
  // Hold a pre-save status poll. A completed conflict must read the exact
  // job even when a list refresh is in flight or no longer includes it.
  await page.evaluate(() => {
    const originalFetch = window.fetch;
    const held = new Promise(resolve => { window.releaseHistoryPoll = resolve; });
    window.fetch = async (...args) => {
      const response = await originalFetch(...args);
      const path = new URL(response.url);
      if (path.pathname === '/api/generation-jobs' && path.searchParams.get('limit') === '100') {
        window.fetch = originalFetch;
        window.historyPollHeld = true;
        await held;
      }
      return response;
    };
  });
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.waitForFunction(() => window.historyPollHeld);
  await saveTrigger.click();
  assert.equal(await confirm.evaluate(el => el.tagName), 'BUTTON', 'reopening reviews the current result afresh');
  await title.fill('First title');
  assert.equal(await title.inputValue(), 'First title');
  // Another client has claimed this result but has not committed an item yet.
  await page.route('**/accept-as-new-item', route => route.fulfill({
    status: 409, headers: { 'X-Library-Conflict': 'generation-save-in-progress' },
    json: { detail: 'Generation job is already being accepted' },
  }), { times: 1 });
  await confirm.click();
  await one('.generation-save-message').filter({ hasText: /being saved/i }).waitFor();
  assert.equal(await title.inputValue(), 'First title');
  assert.equal(await confirm.isEnabled(), true);
  assert.equal(countSaves.length, 2, 'a pending save keeps the draft without resubmitting');
  await page.evaluate(() => {
    const originalFetch = window.fetch;
    window.fetch = async (...args) => {
      const response = await originalFetch(...args);
      if (response.url.endsWith('/accept-as-new-item') && response.ok) {
        window.fetch = originalFetch;
        throw new TypeError('Reply interrupted after commit');
      }
      return response;
    };
  });
  await confirm.click();
  const message = one('.generation-save-message');
  await message.waitFor();
  assert.match(await message.textContent(), /Reply interrupted/);
  await title.fill('Later title');
  const response = page.waitForResponse(r => r.url().endsWith('/accept-as-new-item'));
  const [conflict, refreshed] = await Promise.all([
    response,
    page.waitForResponse(r => r.request().method() === 'GET' && /^\/api\/generation-jobs\/[^/]+$/.test(new URL(r.url()).pathname)),
    confirm.click(),
  ]);
  const status = conflict.status();
  assert.equal(new URL(refreshed.url()).pathname, new URL(conflict.url()).pathname.replace('/accept-as-new-item', ''));
  assert.equal((await refreshed.json()).status, 'accepted');
  await page.evaluate(() => window.releaseHistoryPoll());
  await page.waitForFunction(() => !document.querySelector('.generation-save-actions .primary:disabled'));
  check(status === 409 && await title.isVisible() && await title.inputValue() === 'Later title',
    'changed metadata after a lost response stays editable without falsely reporting success');
  if (status === 409) {
    await message.waitFor();
    assert.match(await message.textContent(), /already saved/i);
    await title.fill('First title');
    await confirm.click();
    await one('.generation-save-view').waitFor({ state: 'hidden' });
  }
  const { items } = await (await page.request.get(url + '/api/items')).json();
  assert.equal(items.filter(item => item.title === 'First title').length, 1);
  assert.equal(items.filter(item => item.title === 'Later title').length, 0);
  await page.goto(url);
  const savedJobId = items.find(item => item.title === 'First title').id;
  const saved = await (await page.request.get(url + '/api/items/' + savedJobId)).json();
  const duplicate = await page.request.post(url + '/api/generation-jobs', { data: {
    source_item_id: savedJobId, provider: 'openai_codex_oauth_native',
    prompt_text: 'Fresh single editor control', parameters: { quality: 'medium' },
  }});
  assert.ok(duplicate.ok());
  const anotherJobPath = url + '/api/generation-jobs/' + (await duplicate.json()).id;
  for (let i = 0; i < 100; i++) {
    const state = (await (await page.request.get(anotherJobPath)).json()).status;
    if (!['queued', 'running'].includes(state)) { assert.equal(state, 'succeeded'); break; }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  const attached = await page.request.post(anotherJobPath + '/accept-into-item', { data: { item_id: savedJobId } });
  assert.ok(attached.ok());
  const { images } = (await attached.json()).item;
  assert.equal(images.length, 2);
  assert.equal(images[0].original_path, images[1].original_path);
  assert.notEqual(images[0].generation_job_id, images[1].generation_job_id);
  await page.reload();
  const jobPath = '/api/generation-jobs/' + saved.images[0].generation_job_id;
  let reads = 0;
  page.on('request', r => { if (new URL(r.url()).pathname === jobPath) reads++; });
  await page.getByRole('button', { name: 'First title', exact: true }).click();
  await one('.generation-details summary').waitFor();
  assert.equal(reads, 0, 'Opening a work does not load its generation job');
  await click('.generation-details summary');
  const quality = one('.generation-details .generation-result-quality');
  await quality.waitFor();
  assert.equal(await quality.innerText(), 'Requested Auto · Reported Low · 320 × 240 px');
  assert.equal(reads, 1, 'Quality is read only when the image details are expanded');
  const thumbnails = page.locator('.image-gallery-thumb');
  assert.equal(await thumbnails.count(), 2, 'same bytes with distinct generation records remain selectable');
  await thumbnails.nth(1).click();
  await page.locator('.generation-details .generation-result-quality').filter({hasText:'Requested Medium'}).waitFor();
  assert.equal(await quality.innerText(), 'Requested Medium · Reported Low · 320 × 240 px');
  await click('.generate-variant-button:visible');
  await page.locator('.image-edit-panel .generation-result-quality').filter({hasText:'Requested Medium'}).waitFor();
  assert.equal(await one('.image-edit-panel .generation-result-quality').innerText(), 'Requested Medium · Reported Low · 320 × 240 px');
  await close('.image-edit-panel');
  await page.evaluate(() => localStorage.setItem('image-prompt-library.generation_quality', 'high'));
  await page.reload();
  await click('.generate-fab');
  await page.locator('.generation-quality-trigger').getByText('High', { exact: true }).waitFor();
  await click('.generation-quality-trigger');
  await page.getByRole('menuitemradio', { name: 'High', checked: true }).waitFor();
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(failures, []);
  console.log('Generation recovery browser regression passed.');
}, { reducedMotion: 'no-preference' }).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
