// Uses the real UI + FastAPI + DB, with all external network I/O replaced by a recording stub.
const assert = require('node:assert/strict');
const path = require('node:path');
const { withLibrary } = require('./browser-fixture.cjs');

withLibrary(async ({ page, url, pageErrors }) => {
  const SHAM = 'sk-proj-' + 'browser-fixture-only';
  const action = (scope, name) => scope.getByRole('button', { name, exact: true });
  const calls = async () => (await page.request.post(url + '/test/image-api-calls')).json();
  const screenshot = async name => {
    if (process.env.EDITOR_SCREENSHOTS) await page.screenshot({ path: path.join(process.env.EDITOR_SCREENSHOTS, name + '.png') });
  };
  const studio = page.locator('.generation-panel:visible');
  const editor = page.locator('.image-edit-panel[role=dialog]:visible');
  const dialog = page.locator('dialog.image-api-dialog[open]');
  const prompt = studio.locator('#generation-prompt-input');
  const provider = studio.locator('.generation-provider-trigger');
  const generate = studio.locator('.generation-primary-action');
  const edit = editor.locator('textarea:visible');
  const submit = action(dialog, 'Confirm and send');
  const noLeaks = async () => {
    assert.equal(await page.evaluate(key => [localStorage,sessionStorage].some(store => JSON.stringify(store).includes(key)), SHAM), false);
    assert(!(await (await page.request.get(url + '/api/generation-jobs')).text()).includes(SHAM));
  };
  const connect = async () => {
    const key = dialog.locator('input[type=password]');
    await key.waitFor();
    await key.fill('invalid');
    await action(dialog, 'Use in this tab').click();
    await dialog.getByRole('alert').waitFor();
    assert.equal(await key.inputValue(), '');
    await key.fill(SHAM);
    await action(dialog, 'Use in this tab').click();
    await dialog.waitFor({ state: 'detached' });
    await noLeaks();
  };

  try {
    await page.goto(url);
    await page.locator('.generate-fab').click();
    await prompt.fill('Test for the API mode');
    await provider.click();
    await screenshot('providers');
    await studio.getByRole('menuitemradio', { name: /OpenAI API/ }).click();
    await dialog.locator('input[type=password]').waitFor();
    await screenshot('setup');
    await page.keyboard.press('Escape');
    await dialog.waitFor({state:'hidden'});
    assert.equal(await prompt.inputValue(), 'Test for the API mode');
    assert(await generate.isDisabled());
    await action(studio, 'Set up OpenAI API').click();
    await connect();
    assert.deepEqual(await calls(), []);
    await provider.click();
    await screenshot('models');
    await studio.getByRole('menuitemradio', { name: 'Flare' }).click();
    await studio.locator('.generation-quality-trigger').click();
    await screenshot('quality');
    await studio.getByRole('menuitemradio', { name: 'Auto', exact: true }).click();
    await generate.click();
    await submit.waitFor();
    assert.match(await dialog.innerText(), /Auto can select Extra high/);
    await screenshot('billing-auto');
    await action(dialog, 'Cancel').click();
    assert.deepEqual(await calls(), []);
    await studio.locator('.generation-quality-trigger').click();
    await studio.getByRole('menuitemradio', { name: 'Extra high', exact: true }).click();
    await generate.click();
    await submit.waitFor();
    assert.match(await dialog.innerText(), /gpt-image-2.6-flare/);
    assert.match(await dialog.innerText(), /Extra high/);
    assert.doesNotMatch(await dialog.innerText(), /Auto can select Extra high/);
    await screenshot('billing');
    await action(dialog, 'Cancel').click();
    assert.deepEqual(await calls(), []);
    assert.equal(await prompt.inputValue(), 'Test for the API mode');
    // A restored reference may only have a recorded path. The host checks
    // its actual bytes and can reject before sending anything to the provider.
    await page.route('**/api/generation-jobs/openai-images', route => route.fulfill({
      status: 409, headers: { 'X-Library-Conflict': 'generation-upload-limit' },
      json: { detail: 'Check image type and combined upload size' },
    }), { times: 1 });
    await generate.click();
    await submit.click();
    await studio.getByText('Use PNG, JPEG or WebP files up to 30 MB in total.', { exact: true }).waitFor();
    assert.equal(await prompt.inputValue(), 'Test for the API mode');
    assert.deepEqual(await calls(), []);
    await generate.click();
    await submit.click();
    await action(studio, 'Edit image').waitFor();
    assert.match(await studio.locator('.generation-stage-result .generation-result-quality').innerText(),
      /OpenAI API · Requested Extra high · Reported Medium · 300 × 210 px · 133 output tokens/);
    assert.deepEqual(await calls(), [{ path:'/v1/images/generations', quality:'xhigh', model:'gpt-image-2.6-flare', size:'auto',images:0 }]);
    await screenshot('api-preview');
    await action(studio, 'Edit image').click();
    await editor.locator('.image-edit-frame img').evaluate(el => el.decode());
    assert.equal(await editor.locator('.image-edit-provider').inputValue(),'gpt-image-2.6-flare');
    await action(editor,'Image').click();
    await edit.fill('Make this blue');
    await action(editor,'Apply').click();
    await submit.waitFor();
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(await edit.inputValue(),'Make this blue');
    assert.equal((await calls()).length,1);
    await action(editor,'Apply').click();
    await submit.click();
    await action(editor,'Version 1').waitFor();
    assert.equal((await calls())[1].path,'/v1/images/edits');
    await noLeaks();
    await screenshot('edited');
    console.log('Session, cancel, exact request and model, generated-result edit passed');

    page.on('dialog', d => d.accept());
    await page.setViewportSize({ width:390, height:844 });
    await page.reload();
    await action(page,'Canvas control').click();
    await action(page,'Edit image').last().click();
    await editor.locator('.image-edit-frame img').evaluate(el => el.decode());
    await action(editor,'Image').click();
    await edit.fill('Keep my instruction');
    await editor.locator('.image-edit-provider').selectOption('gpt-image-2.6-sunburst');
    await dialog.locator('input[type=password]').waitFor();
    await screenshot('mobile-setup');
    await connect();
    assert.equal(await edit.inputValue(),'Keep my instruction');
    await editor.getByRole('combobox',{name:'AI quality'}).selectOption('low');
    await screenshot('mobile-editor');
    await action(editor,'Apply').click();
    await submit.waitFor();
    await screenshot('mobile-billing');
    await submit.click();
    await action(editor,'Version 1').waitFor();
    assert.deepEqual((await calls())[2],{path:'/v1/images/edits',quality:'low',model:'gpt-image-2.6-sunburst',size:'auto',images:1});
    await action(editor,'Size').click();
    await action(editor,'Custom dimensions').click();
    await editor.getByLabel('Width (px)').fill('150');
    await action(editor,'Apply').click();
    await action(editor,'Version 2').waitFor();
    assert.equal((await calls()).length,3);
    assert.equal(await editor.locator('.image-edit-provider').count(),0);
    console.log('Reload requires key, library image, cancelled setup, mobile confirmation, free resize passed');

    // A flat cutout can finish locally despite the API selection. Touch-up
    // cannot inherit the prior consent, contact the model or reveal its inputs.
    await action(editor,'Close').click();
    await action(page,'Discard').click();
    await action(page,'Close').last().click();
    await action(page,'Flat control').click();
    await action(page,'Edit image').last().click();
    await editor.locator('.image-edit-frame img').evaluate(el => el.decode());
    await action(editor,'Cutout').click();
    await action(editor,'Cloud AI').click();
    await editor.locator('.image-edit-provider').selectOption('gpt-image-2.6-flare');
    await action(editor,'Apply').click();
    await submit.click();
    await action(editor,'Version 1').waitFor();
    await action(editor,'Refine edges').click();
    const refine=page.locator('dialog.cutout-refiner[open]');
    await refine.locator('canvas[tabindex="0"]').click();
    await action(refine,'Create version').click();
    await action(editor,'Version 2').waitFor();
    assert.equal((await calls()).length,3);
    assert.equal(await editor.locator('.image-edit-check').count(),0);
    const repairedPath=await editor.locator('.image-edit-frame img').getAttribute('src');
    await page.reload();
    await action(page,'Work queue').click();
    await page.locator('.generation-queue-result-main').filter({has:page.locator('img[data-queue-src='+JSON.stringify(repairedPath)+']')}).click();
    await action(studio,'Edit image').waitFor();
    assert.equal(await action(studio,'Edit from this prompt').count(),0);
    await studio.locator('.generation-secondary-actions summary').click();
    assert.equal(await studio.getByRole('button',{name:/Discard and (regenerate|retry)/i}).count(),0);
    await action(studio,'Edit image').click();
    await action(editor,'Refine edges').waitFor();
    assert.equal((await calls()).length,3);
    console.log('API-selected flat cutout, offline repair, protected history and reopen passed');

    await page.reload();
    await page.locator('.generate-fab').click();
    await prompt.fill('quota control');
    await provider.click();
    await studio.getByRole('menuitemradio', { name: /OpenAI API/ }).click();
    await connect();
    await generate.click(); await submit.click();
    await studio.getByText('API billing limit reached',{exact:true}).waitFor();
    assert.equal((await calls()).length,4);
    await screenshot('mobile-quota');
    await prompt.fill('timeout control');
    await generate.click(); await submit.click();
    await studio.getByText('API outcome uncertain',{exact:true}).waitFor();
    assert.equal((await calls()).length,5);
    assert.equal(await action(studio,'Retry').count(),0);
    await noLeaks();
    assert.deepEqual(pageErrors,[]);
    console.log('Quota, uncertain outcome and no silent retry passed');

    await page.setViewportSize({ width: 1280, height: 900 });
    const endpoint = '**/api/generation-jobs/openai-images';
    let originalReceipt;
    await page.route(endpoint, async route => {
      originalReceipt = route.request().headers()['idempotency-key'];
      const accepted = await route.fetch();
      assert.equal(accepted.status(), 200);
      await route.abort('failed');
    }, {times:1});
    await prompt.fill('Simulate a lost API response');
    await generate.click(); await submit.click();
    await studio.getByText(/Submission not confirmed/).first().waitFor();
    const lookup = page.waitForRequest(request => request.url().endsWith('/generation-jobs/openai-images'));
    await generate.click();
    const check = action(dialog, 'Check previous submission');
    await check.waitFor();
    assert.equal(await submit.count(),0);
    assert.match(await dialog.innerText(),/No new OpenAI request or charge/);
    await screenshot('lookup-only');
    await check.click();
    const headers = (await lookup).headers();
    assert.equal(headers['idempotency-key'], originalReceipt);
    assert.equal(headers['x-recover-image-request'], 'only');
    await action(studio, 'Edit image').waitFor();
    assert.equal((await calls()).length,6);
    await prompt.fill('auth control');
    await generate.click(); await submit.click();
    await action(studio,'Set up OpenAI API').first().waitFor();
    await page.waitForFunction(() => document.querySelector('.generation-primary-action')?.disabled);
    assert.equal((await calls()).length,7);
    await action(studio,'Set up OpenAI API').first().click();
    await connect();
    assert(await generate.isEnabled());
    console.log('Lost response lookup and revoked key status passed');

    await page.reload();
    await action(page,'Canvas control').click();
    await action(page,'Edit image').last().click();
    await editor.locator('.image-edit-frame img').evaluate(el => el.decode());
    await editor.locator('.image-edit-provider').selectOption('gpt-image-2.6-flare');
    await connect();
    await action(editor, 'Note').click();
    await editor.locator('canvas').first().click({position:{x:68,y:60}});
    const instruction = editor.locator('.image-edit-note textarea');
    await instruction.fill('quota control');
    await instruction.press('Escape');
    const noteCalls = [];
    page.on('request', request => {
      if (request.url().endsWith('/generation-jobs/openai-images')) noteCalls.push(request.postDataJSON());
    });
    await action(editor, 'Apply').click();
    await submit.waitFor();
    assert.match(await dialog.innerText(), /Maximum image requests · 2/);
    await action(dialog,'Cancel').click();
    assert.equal(await editor.locator('.image-edit-pin').count(),1);
    assert.equal(noteCalls.length,0);
    await action(editor, 'Apply').click(); await submit.click();
    await editor.getByText(/Check API credits/).first().waitFor();
    assert.equal(noteCalls.length,1);
    // A slow thumbnail above a failed job must not move its recovery action.
    let releaseImages;
    const deferred = new Promise(resolve => { releaseImages = resolve; });
    const imageRoute = '**/media/generation-results/**';
    const delayImage = async route => { await deferred; await route.continue(); };
    await page.route(imageRoute, delayImage);
    await page.reload();
    await page.locator('.generation-queue-trigger').click();
    const thumbnails = page.locator('.generation-queue-result-main img');
    const review = page.locator('.generation-queue-failure').filter({hasText:'Local edits'}).getByRole('button',{name:'Review before sending'}).first();
    await thumbnails.first().waitFor({state:'attached'});
    // Visit each row so the visibility gate has requested all test images
    // while the network is still paused, then return to the recovery action.
    for (const thumb of await thumbnails.all()) {
      await thumb.scrollIntoViewIfNeeded();
      await page.waitForFunction(img => Boolean(img.getAttribute('src')), await thumb.elementHandle());
    }
    await review.scrollIntoViewIfNeeded();
    const before = await thumbnails.evaluateAll(images => images.map(img => {
      img.loading = 'eager';
      return {height: img.getBoundingClientRect().height, loaded: img.complete};
    }));
    const buttonY = await review.evaluate(btn => btn.getBoundingClientRect().top);
    releaseImages();
    const after = await thumbnails.evaluateAll(images => Promise.all(images.map(async img => {
      await img.decode();
      return img.getBoundingClientRect().height;
    })));
    await page.unroute(imageRoute, delayImage);
    assert(before.length > 0 && before.every(img => !img.loaded));
    assert.deepEqual(before.map(img => img.height), after, 'reserve exact thumbnail space before download');
    assert(Math.abs(await review.evaluate(btn => btn.getBoundingClientRect().top) - buttonY) < 1);
    await review.click();
    await action(studio,'Reopen edit').first().click();
    await editor.locator('.image-edit-frame img').evaluate(el => el.decode());
    await editor.locator('.image-edit-pin').click();
    assert.equal(await instruction.inputValue(), 'quota control');
    await instruction.press('Escape');
    await screenshot('recovered-note');
    await action(editor, 'Set up OpenAI API').click();
    await connect();
    await action(editor, 'Apply').click();
    assert.match(await dialog.innerText(), /Maximum image requests · 2/);
    await submit.click();
    await editor.getByText(/Check API credits/).first().waitFor();
    assert.equal(noteCalls.length,2);
    assert.deepEqual(noteCalls[0].parameters.image_edit,noteCalls[1].parameters.image_edit);
    assert.equal(noteCalls[1].model, 'gpt-image-2.6-flare');
    assert.equal((await calls()).length, 9);
    await noLeaks();
    assert.deepEqual(pageErrors,[]);
    console.log('Paid note cancel, queue reopening with original pin and two-call confirmation passed');

    const settings = async tab => {
      await tab.locator('.config-button.gallery-config').click();
      await action(tab.locator('.config-area-switcher'), 'Generation').click();
      const panel = tab.locator('.image-api-settings');
      await panel.waitFor();
      return panel;
    };
    await page.reload();
    const first = await settings(page);
    await action(first, 'Set up OpenAI API').click();
    const optIn = dialog.getByRole('checkbox', {name:'Save on this host'});
    assert.equal(await optIn.isChecked(), false);
    await optIn.check();
    await screenshot('remember');
    await dialog.locator('input[type=password]').fill(SHAM);
    await action(dialog, 'Save and use').click();
    await action(first, 'Remove key').waitFor();
    await action(first, 'Disconnect').click();
    await first.getByText('Saved on this host', { exact: true }).waitFor();
    await action(first, 'Set up OpenAI API').waitFor();
    await page.reload();
    await settings(page);
    await action(first, 'Remove key').waitFor();
    await action(first, 'Set up OpenAI API').click();
    await action(dialog,'Use saved key').waitFor();
    assert.equal(await dialog.locator('input[type=password]').count(), 0);
    await screenshot('saved-key');
    const another = dialog.getByRole('checkbox', { name:'Use another key for this tab' });
    await another.check();
    await dialog.locator('input[type=password]').fill(SHAM + 'alternate');
    await another.uncheck();
    assert.equal(await dialog.locator('input[type=password]').count(), 0);
    await action(dialog,'Use saved key').click();
    await action(first,'Disconnect').waitFor();
    await action(first,'Remove key').click();
    await action(first,'Cancel').click();
    await noLeaks();
    await screenshot('saved-settings');
    const other = await page.context().newPage();
    other.setDefaultTimeout(9000);
    try {
      await other.goto(url);
      const second = await settings(other);
      await action(second,'Remove key').waitFor();
      await action(second,'Set up OpenAI API').click();
      await action(other.locator('dialog.image-api-dialog[open]'),'Use saved key').click();
      await action(second,'Disconnect').waitFor();
      await action(first,'Remove key').click();
      await action(first,'Confirm removal').waitFor();
      await screenshot('confirm-removal');
      await action(first,'Confirm removal').click();
      await first.getByRole('status').waitFor();
      await other.bringToFront();
      await action(second,'Set up OpenAI API').waitFor();
      await action(second,'Remove key').waitFor({state:'detached'});
      await action(second,'Set up OpenAI API').click();
      await other.locator('dialog.image-api-dialog[open] input[type=password]').waitFor();
      assert.equal(await other.locator('dialog.image-api-dialog[open] input[type=password]').inputValue(), '');
    } finally {
      await other.close();
    }
    await noLeaks();
    assert.equal((await calls()).length, 9);
    assert.deepEqual(pageErrors, []);
    console.log('Opt-in persistence, disconnect, reload, restore without key, alternate, cancel and cross-tab removal passed');

    await page.reload();
    await action(page,'Flat control').click();
    await action(page,'Edit image').last().click();
    await editor.locator('.image-edit-frame img').evaluate(el => el.decode());
    await action(editor,'Cutout').click();
    await action(editor,'Cloud AI').click();
    await action(editor,'Direct').click();
    await editor.locator('.image-edit-provider').selectOption('gpt-image-2.6-flare');
    await connect();
    await action(editor,'Apply').click();
    await submit.waitFor();
    assert.match(await dialog.innerText(), /Maximum image requests · 1/);
    await action(dialog,'Cancel').click();
    assert.equal((await calls()).length,9);
    await action(editor,'Apply').click();
    await submit.click();
    await action(editor,'Overlay original').click();
    await action(editor,'Overlay original 2').waitFor();
    assert.equal(await dialog.count(),0);
    assert.equal(await editor.locator('.image-edit-check').count(),0);
    assert.deepEqual((await calls()).slice(9), [
      {path:'/v1/images/edits',quality:'medium',model:'gpt-image-2.6-flare',size:'auto',images:1},
    ]);
    await noLeaks();
    assert.deepEqual(pageErrors, []);
    console.log('Direct API consent, cancellation and one paid edit followed by a local overlay passed');
  } catch (error) {
    await screenshot('failure');
    console.error(await page.locator('body').innerText().then(t=>t.slice(-1100)),pageErrors);
    throw error;
  }
}, {apiOnly:true,timeout:9000}).catch(error => {console.error(error);process.exitCode=1;});
