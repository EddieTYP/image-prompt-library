// Exercise the real app and repository. The fixture replaces image providers only.
const assert = require('node:assert/strict');
const { withLibrary } = require('./browser-fixture.cjs');

withLibrary(async ({ page, url, pageErrors }) => {
  const select = selector => page.locator(selector);
  const click = selector => select(selector).click();
  const slot = index => select('.generation-sibling-count:visible').getByText(index + ' / 10', { exact: true }).waitFor();
  const jobs = async () => {
    const response = await page.request.get(url + '/api/generation-jobs?limit=100');
    assert.ok(response.ok());
    return (await response.json()).jobs;
  };
  const discards = [];
  const confirmations = [];
  page.on('request', request => {
    if (request.method() !== 'POST') return;
    const match = request.url().match(/generation-jobs\/([^/]+)\/discard$/);
    if (match) {
      discards.push(match[1]);
      confirmations.push(request.postDataJSON());
    }
  });
  await page.goto(url);
  // A queue-only batch has no composer yet. Follow the labels visible on a
  // phone, including the route back through the gallery with a parked draft.
  await page.setViewportSize({ width: 390, height: 710 });
  const control = select('.generation-queue-batch-card').filter({ hasText: 'Result editor control' });
  async function openControl() {
    await click('.generation-queue-trigger');
    await control.locator('.generation-open-set').click();
  }
  await openControl();
  await select('.review-strip button').nth(1).click();
  const viewedImage = await select('.generation-result-image').getAttribute('src');
  await click('.review-queue-back');
  await click('.generation-queue-drawer.open .drawer-head button:last-child');
  await click('.generate-fab');
  const returnToImage = page.getByRole('button', { name: 'Back to image 2', exact: true });
  await returnToImage.waitFor();
  await select('.generation-result-image').waitFor();
  assert.equal(await select('.generation-result-image').getAttribute('src'), viewedImage);
  assert.equal(await select('#generation-prompt-input').inputValue(), '');
  assert.equal(await select('.generation-reference-card').count(), 0);
  assert.equal(await select('.generation-stage-actions').count(), 0);
  const parked = 'An unrelated, unsent gallery draft';
  await select('#generation-prompt-input').fill(parked);
  await returnToImage.click();
  await select('.review-strip button:nth-child(2)[aria-current="true"]').waitFor();
  const editPrompt = page.getByRole('button', { name: 'Edit prompt', exact: true });
  assert.ok(await editPrompt.isVisible(), 'Batch review must expose Edit prompt');
  await editPrompt.click();
  assert.equal(await select('#generation-prompt-input').inputValue(), 'Result editor control');
  await select('#generation-prompt-input').fill('Second image draft');
  await page.setViewportSize({ width: 390, height: 390 });
  await returnToImage.waitFor();
  assert.ok(await returnToImage.evaluate(node => {
    const rect = node.getBoundingClientRect();
    return rect.bottom <= innerHeight && node.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
  }));
  await returnToImage.click();
  await page.setViewportSize({ width: 390, height: 710 });
  await select('.review-strip button:nth-child(2)[aria-current="true"]').waitFor();
  await click('.review-queue-back');
  await click('.generation-queue-drawer.open .drawer-head button:last-child');
  await click('.generate-fab');
  assert.equal(await select('#generation-prompt-input').inputValue(), parked);
  await click('.generation-workspace-close');
  await openControl();
  await editPrompt.click();
  assert.equal(await select('#generation-prompt-input').inputValue(), 'Second image draft');
  await returnToImage.click();
  await click('.generation-workspace-close');
  await page.setViewportSize({ width: 1280, height: 840 });
  await click('.generate-fab');
  const draft = select('#generation-prompt-input');
  const original = 'Hold gallery preview. Ten views of the coast.';
  await draft.fill(original);
  await click('.generation-count-trigger');
  const created = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/generation-jobs/sets'));
  await select('#generation-count-menu button').nth(2).click();
  const groupId = (await (await created).json()).generation_group_id;
  const group = async () => (await jobs()).filter(job => job.generation_group_id === groupId && !job.metadata?.retried_by_generation_job_id)
    .sort((a, b) => a.generation_group_index - b.generation_group_index);
  // The first result must not pull focus away from an open keyboard menu.
  await select('.generation-aspect-trigger').press('Enter');
  const option = select('[role="menuitemradio"]:focus');
  await option.waitFor();
  assert.ok((await page.request.post(url + '/test/release-preview')).ok());
  await select('.generation-result-image:visible').first().waitFor();
  assert.ok(await option.isVisible());
  await page.keyboard.press('Escape');
  await click('.generation-review-resume button');
  await page.waitForFunction(() => document.querySelectorAll('.review-strip img').length === 10);
  let rows = await group();
  assert.equal(rows.length, 10);
  const thumbs = select('.review-strip button');
  await thumbs.nth(4).click();
  await slot(5);
  // An unresponsive original must not trap the user or replace their draft.
  const resultUrl = await select('.generation-result-image:visible').first().evaluate(image => image.src);
  let release;
  const stalled = new Promise(resolve => { release = resolve; });
  await page.route(resultUrl, async route => {
    await stalled;
    await route.abort().catch(() => {});
  }, { times: 1 });
  try {
    await click('.generation-secondary-actions summary');
    await click('.generation-secondary-action-list button:first-child');
    await select('.review-cancel-read').waitFor();
    assert.ok(await select('.review-cancel-read').evaluate(el => el === document.activeElement));
    for (const key of ['Shift+Tab', 'Tab', 'Tab', 'Tab']) {
      await page.keyboard.press(key);
      assert.ok(await select('.generation-panel').evaluate(panel => panel.contains(document.activeElement)));
    }
    await page.keyboard.press('Escape');
    await select('.review-cancel-read').waitFor({ state: 'hidden' });
    await slot(5);
    if (await select('.generation-secondary-actions[open]').count()) await page.keyboard.press('Escape');
  } finally {
    release();
    await page.unroute(resultUrl);
  }
  await click('.generation-history-back');
  assert.equal(await draft.inputValue(), original);
  assert.ok(await draft.evaluate(input => document.activeElement === input));
  // Recent generations covers the entire phone screen. The missing-image
  // error must appear in this picker without making the user dismiss it.
  await page.setViewportSize({ width: 390, height: 844 });
  await click('.generation-reference-add');
  await select('.generation-reference-source-menu [role=menuitem]').last().click();
  const picker = select('.generation-reference-picker');
  const recent = picker.locator('.generation-reference-picker-card').first();
  const source = await recent.locator('img').evaluate(image => image.src);
  await page.route(source, r => r.fulfill({ status: 404, body: 'Unavailable' }), { times: 1 });
  await recent.click();
  await picker.getByRole('alert').waitFor();
  assert.ok(await picker.getByRole('alert').evaluate(e => e.getBoundingClientRect().bottom <= innerHeight + 1));
  await picker.locator('.generation-reference-picker-footer button').click();
  await page.setViewportSize({ width: 1280, height: 840 });
  assert.equal(await draft.inputValue(), original);
  const edited = '改一改光線，保留參考圖。';
  await draft.fill(edited);
  // A second draft lives under the same source (no item) but belongs to a
  // different batch. Switching via History must park the first draft intact.
  await click('.generation-history-control');
  await select('.generation-history-item[aria-label*="Result editor control"]').first().click();
  await editPrompt.click();
  assert.equal(await draft.inputValue(), 'Second image draft');
  await click('.generation-history-control');
  await select('.generation-history-item[aria-label*="Hold gallery preview"]').first().click();
  await thumbs.nth(4).click();
  await editPrompt.click();
  assert.equal(await draft.inputValue(), edited);
  await draft.evaluate(input => input.setSelectionRange(2, 5));
  await draft.dispatchEvent('keydown', { key: 'Escape', isComposing: true });
  await draft.press('ArrowRight');
  assert.ok(await draft.isVisible());
  await draft.evaluate(input => input.setSelectionRange(2, 5));
  const resume = select('.generation-review-resume button');
  await resume.focus();
  await page.keyboard.press('ArrowRight');
  assert.equal(await draft.inputValue(), edited);
  assert.ok(await draft.isVisible(), 'Arrow keys on draft controls must not open the review');
  // Simulate another tab replacing the paused attempt. Returning should follow
  // the fifth slot while keeping the unsent draft intact.
  const originalId = rows[4].id;
  const retry = await page.request.post(url + '/api/generation-jobs/' + originalId + '/discard-and-retry');
  assert.ok(retry.ok());
  const replacement = (await retry.json()).retry_job.id;
  await page.waitForFunction(async id => {
    const response = await fetch('/api/generation-jobs/' + id);
    return (await response.json()).status === 'succeeded';
  }, replacement, { polling: 150 });
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.waitForFunction(id => document.querySelector('.generation-result-image')?.src.includes(id), replacement);
  assert.equal(await draft.inputValue(), edited);
  rows = await group();
  assert.equal(rows[4].id, replacement);
  await page.keyboard.press('Enter');
  await slot(5);
  const currentThumbFocused = () => page.waitForFunction(() => document.activeElement?.matches('.review-thumb[aria-current="true"]'));
  await currentThumbFocused();
  assert.equal(await select('#generation-history-text').inputValue(), original);
  assert.ok((await select('.generation-result-image').first().getAttribute('src')).includes(replacement));
  await click('.generation-panel .review-attempts > button');
  await select('.generation-panel .review-attempt-trail time').waitFor();
  await click('.generation-panel .review-attempts > button');
  let replacements = 0;
  page.once('dialog', async dialog => { replacements++; await dialog.dismiss(); });
  await click('.review-prompt summary');
  await click('.generation-history-prompt-primary-actions button:last-child');
  assert.equal(replacements, 1);
  await click('.generation-history-back');
  assert.equal(await draft.inputValue(), edited);
  assert.deepEqual(await draft.evaluate(input => [input.selectionStart, input.selectionEnd]), [2, 5]);
  await click('.generation-review-resume button');
  await slot(5);
  await thumbs.nth(4).focus();
  await page.keyboard.press('ArrowRight');
  await slot(6);
  await currentThumbFocused();
  await page.keyboard.press('ArrowLeft');
  await slot(5);
  assert.equal(await select('.generation-sibling-navigation:visible').count(), 1);

  const mark = select('.review-mark');
  await mark.dblclick();
  await slot(6);
  assert.equal(await select('.review-strip .marked').count(), 1);
  await select('.review-undo').press('Enter');
  await slot(5);
  await currentThumbFocused();
  assert.equal(await select('.review-strip .marked').count(), 0);
  assert.deepEqual(discards, []);
  await click('.review-select');
  const modal = select('dialog.review-dialog');
  await click('.review-dialog .review-link');
  assert.equal(await modal.locator('[aria-pressed="true"]').count(), 10);
  await page.keyboard.press('Escape');
  await modal.waitFor({ state: 'hidden' });
  await slot(5);
  assert.deepEqual(discards, []);

  // An intervening save must be skipped. A transient failure must keep just
  // its own thumbnail for explicit retry, never replay the successful POST.
  await click('.review-select');
  for (const index of [1, 2, 4, 9]) await modal.locator('.review-thumb').nth(index).click();
  await click('.review-check');
  assert.equal(await modal.locator('.review-thumb').count(), 4);
  const [saved, failed, discarded] = [rows[1].id, rows[2].id, rows[4].id];
  const base = url + '/api/generation-jobs/';
  const accepted = await page.request.post(base + saved + '/accept-as-new-item', { data: { title: 'Keep this result' } });
  assert.ok(accepted.ok());
  // Another tab discards the last image while the local preflight fails.
  // No local POST was sent for it, so count it as skipped, not discarded.
  const elsewhere = rows[9].id;
  await page.route(base + elsewhere, async route => {
    const other = await page.request.post(base + elsewhere + '/discard');
    assert.ok(other.ok());
    await route.fulfill({ status: 503, json: { detail: 'Lost preflight' } });
  }, { times: 1 });
  await page.route(base + failed + '/discard', route => route.fulfill({ status: 503, json: { detail: 'Temporarily busy' } }), { times: 1 });
  await click('.review-confirm');
  await modal.locator('[role="alert"]').waitFor();
  assert.match(await modal.innerText(), /2 skipped/);
  assert.deepEqual(discards, [failed, discarded]);
  assert.equal(await modal.locator('.review-thumb').count(), 1);
  await click('.review-confirm');
  await modal.waitFor({ state: 'hidden' });
  assert.deepEqual(discards, [failed, discarded, failed]);
  assert.deepEqual((await group()).map(job => job.status), [
    'succeeded', 'accepted', 'discarded', 'succeeded', 'discarded',
    'succeeded', 'succeeded', 'succeeded', 'succeeded', 'discarded',
  ]);
  await thumbs.nth(6).click();
  await slot(7);
  await click('.review-queue-back');
  const card = select('[data-queue-group="' + groupId + '"]');
  await card.waitFor();
  await card.locator('.generation-open-set').click();
  await slot(7);
  await click('.generation-history-back');
  assert.equal(await draft.inputValue(), edited);
  assert.deepEqual(await draft.evaluate(input => [input.selectionStart, input.selectionEnd]), [2, 5]);
  await click('.generation-review-resume button');
  await slot(7);
  await click('.review-queue-back');
  await page.waitForFunction(() => document.activeElement?.matches('.generation-open-set'));
  await card.locator('.review-attempts > button').click();
  await card.locator('.review-attempt-trail time').waitFor();
  await card.locator('.review-attempts > button').click();
  await card.locator('.queue-batch-select').click();
  await click('.review-dialog .review-link');
  assert.equal(await modal.locator('[aria-pressed="true"]').count(), 6);
  await page.setViewportSize({ width: 844, height: 390 });
  await click('.review-check');
  assert.ok(await modal.locator('.review-dialog-cancel').evaluate(el => el === document.activeElement &&
    el.getBoundingClientRect().top >= 0 && el.getBoundingClientRect().bottom <= innerHeight && el.closest('dialog').scrollTop === 0));
  // Lose the acknowledgement after the server commits. Accelerate only this
  // deadline. Re-read the first image and offer the five not yet sent.
  const heldEndpoint = base + rows[0].id + '/discard';
  let acknowledge;
  const hold = new Promise(resolve => { acknowledge = resolve; });
  await page.route(heldEndpoint, async route => {
    const response = await route.fetch();
    await hold;
    await route.fulfill({ response }).catch(() => {});
  }, { times: 1 });
  await page.evaluate(() => {
    const schedule = window.setTimeout;
    window.setTimeout = (fn, delay, ...args) => {
      if (delay !== 30_000) return schedule(fn, delay, ...args);
      window.setTimeout = schedule;
      return schedule(fn, 2500, ...args);
    };
  });
  try {
    await click('.review-confirm');
    await modal.locator('[role="alert"]').waitFor();
    assert.match(await modal.innerText(), /5 unconfirmed/);
    assert.equal(await modal.locator('.review-thumb').count(), 5);
    assert.equal(discards.length, 4);
  } finally {
    acknowledge();
    await page.unroute(heldEndpoint);
  }
  await click('.review-confirm');
  await modal.waitFor({ state: 'hidden' });
  await page.setViewportSize({ width: 1280, height: 840 });
  assert.equal(discards.length, 9);
  assert.ok(!discards.includes(elsewhere));
  assert.equal(discards.filter(id => id === rows[0].id).length, 1);
  assert.ok(!discards.includes(saved));
  assert.deepEqual(confirmations, discards.map(id => {
    const job = rows.find(candidate => candidate.id === id);
    return { result_path: job.result_path, result_sha256: job.result_sha256, generation_group_id: groupId,
      generation_group_index: job.generation_group_index };
  }));
  const before = (await group()).map(job => [job.id, job.status]);
  assert.equal(before.filter(([, status]) => status === 'discarded').length, 9);
  await click('.queue-hide-finished');
  await card.waitFor({ state: 'hidden' });
  await page.reload();
  await click('.generation-queue-trigger');
  await select('.generation-queue-batch-card').first().waitFor();
  assert.equal(await card.count(), 0);
  await click('.queue-hide-finished');
  await card.waitFor();
  assert.deepEqual((await group()).map(job => [job.id, job.status]), before);
  await card.locator('.generation-open-set').click();
  await select('.generation-batch-review-summary.is-complete').waitFor();
  await select('.review-targets button').filter({ hasText: 'Keep this result' }).waitFor();
  assert.equal(await select('.generation-sibling-navigation:visible').count(), 1);
  // The button should promise another image only when one is actually next.
  await page.reload();
  await openControl();
  const save = select('.generation-save-actions .primary');
  await click('.stage-action.primary');
  assert.equal(await save.innerText(), 'Save and continue');
  await click('.generation-save-actions .secondary');
  await select('.generation-save-view').waitFor({ state: 'hidden' });
  await mark.click();
  await select('.review-strip .marked').first().waitFor();
  await mark.press('Space', { delay: 450 }); // independent of the first tap's double-click guard
  await select('.review-strip .marked').nth(1).waitFor();
  await click('.stage-action.primary');
  assert.equal(await save.innerText(), 'Save');
  await page.reload();
  await openControl();
  const controls = (await jobs()).filter(job => job.prompt_text === 'Result editor control' && job.generation_group_id)
    .sort((a, b) => a.generation_group_index - b.generation_group_index);
  assert.equal(controls.length, 3);
  const saveElsewhere = async (index, title) => {
    const response = await page.request.post(base + controls[index].id + '/accept-as-new-item', { data: { title } });
    assert.ok(response.ok());
  };
  const savedPosition = select('.review-position').getByText('Saved', { exact: true });
  // The stale form must keep its edits, but closing it should reveal the actual save.
  await thumbs.first().click();
  await click('.stage-action.primary');
  const draftTitle = select('.generation-save-view .save-new-fields input').first();
  await draftTitle.fill('Local draft');
  await saveElsewhere(0, 'From another device');
  await save.click();
  await select('.generation-save-message').filter({ hasText: /already saved/i }).waitFor();
  assert.equal(await draftTitle.inputValue(), 'Local draft');
  page.once('dialog', dialog => dialog.accept());
  await click('.generation-save-actions .secondary');
  await select('.generation-save-view').waitFor({ state: 'hidden' });
  await savedPosition.waitFor();
  assert.equal(await thumbs.first().getAttribute('aria-current'), 'true');
  const summaryCounts = select('.generation-batch-review-counts');
  await summaryCounts.getByText('1 Saved', { exact: true }).waitFor();
  // The same conflict can occur outside the form, from the grouped attach action.
  await thumbs.nth(1).click();
  await click('.generation-secondary-actions summary');
  const attach = page.getByRole('button', { name: 'Add to “From another device”', exact: true });
  await attach.waitFor();
  await saveElsewhere(1, 'Separate work');
  await attach.click();
  await select('.generation-toast').filter({ hasText: /already saved/i }).waitFor();
  await savedPosition.waitFor();
  assert.equal(await thumbs.nth(1).getAttribute('aria-current'), 'true');
  await summaryCounts.getByText('2 Saved', { exact: true }).waitFor();
  assert.equal(await summaryCounts.getByText('1 Unsaved', { exact: true }).count(), 1);
  assert.equal(await select('.stage-action.primary:visible').count(), 0);
  const destinations = (await jobs()).filter(job => controls.some(control => control.id === job.id))
    .map(job => job.accepted_destination?.title).filter(Boolean).sort();
  assert.deepEqual(destinations, ['From another device', 'Separate work']);
  assert.deepEqual(pageErrors, []);
  console.log('Batch: menu, draft, cross-tab retry, attempts, keyboard, marks, stale selection, failed-only retry, queue focus, completion filter and cross-device save conflicts passed.');
}).catch(error => { console.error(error); process.exitCode = 1; });
