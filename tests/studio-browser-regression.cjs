// Verify the form with real trilingual data and a mock generation provider.
const assert = require('node:assert/strict');
const { withLibrary, fixtureImage } = require('./browser-fixture.cjs');

withLibrary(async ({ page, url, pageErrors }) => {
  const one = selector => page.locator(selector).first();
  const click = selector => one(selector).click();
  const close = async selector => {
    await page.keyboard.press('Escape');
    await one(selector).waitFor({ state: 'hidden' });
  };
  const viewport = width => page.setViewportSize({ width, height: width < 600 ? 812 : 940 });
  const noOverflow = async () => {
    assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll(
      '.generation-panel, .generation-layout, .editor.modal, .editor-grid, .editor-prompt-tabs, .generation-inspector[open], .generation-generate-split, .editor-image-field'
    )].filter(node => node.scrollWidth > node.clientWidth + 1).map(node => node.className)), []);
  };
  const verifyUploads = async () => {
    for (const field of ['.result-drop-zone', '.reference-drop-zone']) {
      const target = one(field);
      assert.ok(await target.evaluate(node => {
        const hit = node.querySelector('input').getBoundingClientRect();
        const box = node.getBoundingClientRect();
        return hit.bottom <= box.bottom + 1 && hit.right <= box.right + 1 && hit.left >= box.left - 1 && hit.top >= box.top - 1;
      }), 'file input must stay inside ' + field);
    }
    const collection = one('.editor-grid input[list="collection-suggestions"]');
    await collection.click();
    assert.ok(await collection.evaluate(node => document.activeElement === node));
  };
  await page.goto(url);
  const changeLanguage = async name => {
    await click('.gallery-config');
    await page.getByRole('button', { name, exact: true }).click();
    await close('.drawer.config.open');
  };
  const switchTo = async code => click('.editor-prompt-tabs [data-language="' + code + '"]');
  const activeText = one('.editor-prompt textarea:visible');
  await changeLanguage('繁體中文');
  await viewport(390);
  await click('.add-fab');
  await one('.editor.modal').waitFor();
  assert.equal(await one('.editor-prompt-tabs [aria-selected=true]').getAttribute('data-language'), 'zh_hant');
  assert.equal(await activeText.getAttribute('lang'), 'zh-Hant');
  await one('.editor.modal .suggested-title-field input').fill('朝霧');
  await activeText.fill('晨光灑落湖面');
  await switchTo('en');
  await activeText.fill('Morning over the lake');
  await switchTo('zh_hans');
  await activeText.fill('湖畔');
  await activeText.fill('');
  assert.equal(await activeText.getAttribute('lang'), 'zh-Hans');
  await page.keyboard.press('Tab');
  await switchTo('zh_hant');
  assert.equal(await activeText.inputValue(), '晨光灑落湖面');
  for (const width of [320, 390, 768]) {
    await viewport(width);
    await noOverflow();
    await verifyUploads();
  }
  await viewport(390);
  const result = one('.result-drop-zone');
  const ref = one('.reference-drop-zone');
  const choose = (field, name = 'fixture.png', buffer = fixtureImage) =>
    field.locator('input').setInputFiles({ name, mimeType: 'image/png', buffer });
  const submit = one('.editor.modal .editor-actions button.primary');
  await choose(result, 'corrupt.png', Buffer.from('Not an image'));
  await result.locator('[role=alert]').waitFor({ timeout: 5000 });
  assert.ok(await submit.isDisabled(), 'an unreadable file cannot create a partial work');
  await result.evaluate(node => {
    const files = new DataTransfer();
    files.items.add(new File([new ArrayBuffer(30 * 1024 * 1024 + 1)], 'large.png', { type: 'image/png' }));
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', { value: files });
    if (node.querySelector('input').dispatchEvent(event)) throw Error('File paste not handled');
  });
  await result.locator('[role=alert]').filter({ hasText: '30 MB' }).waitFor();
  assert.ok(await submit.isDisabled());
  await choose(result);
  await result.locator('img').evaluate(image => image.decode());
  assert.ok(await submit.isEnabled());
  await choose(ref, 'empty.png', Buffer.alloc(0));
  await ref.locator('[role=alert]').waitFor();
  assert.ok(await submit.isDisabled(), 'do not silently omit a selected reference');
  await ref.locator('.remove-file').click();
  assert.ok(await submit.isEnabled());
  assert.equal(await result.locator('[role=alert]').count(), 0);
  assert.equal(await result.locator('input').inputValue(), '');
  const firstURL = await result.locator('img').getAttribute('src');
  await result.locator('.remove-file').click();
  assert.ok(await submit.isDisabled());
  await page.waitForFunction(() => !document.querySelector('.result-drop-zone img'));
  assert.equal(await page.evaluate(async url => {
    try { await fetch(url); return true; } catch { return false; }
  }, firstURL), false, 'the thumbnail URL is released on removal');
  await choose(result);
  await result.locator('img').evaluate(image => image.decode());
  await ref.evaluate((node, bytes) => {
    const data = new DataTransfer();
    data.items.add(new File([new Uint8Array(bytes)], '參考圖片'.repeat(18) + '.png', { type: 'image/png' }));
    // Constructing DragEvent with a DataTransfer is not supported by every engine.
    const event = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'dataTransfer', { value: data });
    if (node.dispatchEvent(event)) throw Error('File drop not handled');
  }, Array.from(fixtureImage));
  await ref.locator('img').evaluate(image => image.decode());
  await viewport(320);
  await noOverflow();
  await verifyUploads();
  await choose(ref, 'bad.png', Buffer.alloc(0));
  await ref.locator('[role=alert]').waitFor();
  await verifyUploads();
  assert.equal(await ref.locator('img').count(), 1, 'a failed replacement keeps the previous selection');
  await ref.locator('.remove-file').click();
  await viewport(390);
  assert.equal(await activeText.inputValue(), '晨光灑落湖面');
  assert.equal(await ref.locator('img').count(), 0);
  console.log('Local preview, damaged and oversized files, paste, same-file retry, drop and removal passed.');
  const created = page.waitForResponse(r => r.request().method() === 'POST' && r.url() === url + '/api/items');
  await click('.editor.modal button.primary:enabled');
  const response = await created;
  assert.ok(response.ok(), await response.text());
  const work = await response.json();
  assert.equal(work.prompts.find(prompt => prompt.is_original)?.language, 'zh_hant');
  assert.equal(work.prompts.find(prompt => prompt.language === 'zh_hant').text, '晨光灑落湖面');
  assert.equal(work.prompts.find(prompt => prompt.language === 'en').text, 'Morning over the lake');
  assert.ok(!work.prompts.some(prompt => prompt.language === 'zh_hans' && prompt.text));
  await one('.editor.modal').waitFor({ state: 'hidden' });
  const stored = await (await page.request.get(url + '/api/items/' + work.id)).json();
  assert.deepEqual(stored.images.map(image => image.role), ['result_image']);
  console.log('Chinese first entry, retained translations and original language passed.');
  await changeLanguage('English');
  await page.getByRole('button', { name: 'Canvas control', exact: true }).click();
  await one('.prompt-reference-action').waitFor();
  await page.evaluate(() => document.fonts.ready);
  for (const width of [391, 430, 921, 960, 390]) {
    await viewport(width);
    const clipped = await page.locator('.detail-reuse button').evaluateAll(buttons => buttons.filter(button => {
      const outer = button.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(button);
      return [...range.getClientRects()].some(rect => rect.width > 0 &&
        (rect.left < outer.left + 3 || rect.right > outer.right - 3 || rect.top < outer.top || rect.bottom > outer.bottom));
    }).map(button => button.textContent));
    assert.deepEqual(clipped, [], `Detail action labels and icons must fit at ${width}px`);
  }
  await click('.prompt-reference-action');
  await click('.generation-reference-preview');
  const preview = one('.generation-inspector[open]');
  await preview.locator('img').evaluate(image => image.decode());
  const size = await preview.locator('img').boundingBox();
  assert.ok(size.width > 230 && size.height > 120);
  await noOverflow();
  await close('.generation-inspector[open]');
  assert.equal(await one('.generation-reference-card').count(), 1);
  assert.equal(await one('#generation-prompt-input').inputValue(), 'Canvas control');
  await click('.generation-reference-actions button');
  const composer = one('#generation-prompt-input');
  const longPrompt = 'Fresh single editor control ' + 'Rain falling across a summer pond. '.repeat(36);
  const selection = field => field.evaluate(input => [input.selectionStart, input.selectionEnd]);
  await composer.fill('Partial mobile draft');
  await composer.evaluate(input => input.setSelectionRange(3, 6));
  assert.ok((await composer.boundingBox()).height >= 260, 'use the available phone height before expanding');
  await click('.generation-prompt-head .generation-expand-prompt');
  const fullEditor = preview.locator('textarea');
  assert.equal(await fullEditor.inputValue(), 'Partial mobile draft');
  assert.deepEqual(await selection(fullEditor), [3, 6]);
  await fullEditor.fill(longPrompt);
  await fullEditor.evaluate(input => input.setSelectionRange(12, 24));
  await noOverflow();
  await close('.generation-inspector[open]');
  assert.equal(await composer.inputValue(), longPrompt);
  assert.deepEqual(await selection(composer), [12, 24]);
  await viewport(320);
  await click('.generation-prompt-head .generation-expand-prompt');
  assert.equal(await fullEditor.inputValue(), longPrompt);
  assert.deepEqual(await selection(fullEditor), [12, 24]);
  await fullEditor.evaluate(input => input.setSelectionRange(50, 50));
  await preview.getByRole('button', { name: 'Done', exact: true }).click();
  await preview.waitFor({ state: 'hidden' });
  assert.equal(await composer.inputValue(), longPrompt);
  assert.deepEqual(await selection(composer), [50, 50]);
  await viewport(390);
  await click('.generation-primary-action:enabled');
  await one('.generation-result-image:visible').evaluate(image => image.decode());
  await click('.generation-workspace-close:enabled');
  await one('.title-inline-edit').waitFor();
  await close('.detail.modal');
  await click('.generation-queue-trigger');
  await click('.generation-queue-quick-expand');
  const history = one('.generation-history-prompt-preview textarea');
  await history.waitFor();
  assert.equal(await history.inputValue(), longPrompt.trim());
  await click('.generation-expand-prompt');
  assert.equal(await preview.locator('p').textContent(), longPrompt.trim());
  await noOverflow();
  await close('.generation-inspector[open]');
  assert.equal(await history.inputValue(), longPrompt.trim());
  await viewport(1440);
  await page.waitForFunction(() => document.querySelector('.generation-history-prompt-preview textarea').clientHeight > 320);
  await noOverflow();
  console.log('Reference and full prompt inspection, dismiss and return, desktop reading height passed.');
  assert.deepEqual(pageErrors, []);
}, { reducedMotion: 'no-preference' }).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
