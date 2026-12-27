// Start with two images on one card. The test provider and image data are local.
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { withLibrary, fixtureImage, shortcutOnDismiss } = require('./browser-fixture.cjs');

// Check the published table against the resolved skin, including aliases such
// as --counter and the RGB channels used in translucent editor surfaces.
const colorRows = readFileSync(path.join(__dirname, '../docs/COLORS.md'), 'utf8')
  .split(/\r?\n/).filter(line => line.startsWith('| ') && line.includes('`--'))
  .map(line => line.split('|').slice(2, 6).map(cell => cell.replaceAll('`', '').trim()));

async function checkDisplayColors(page, skin) {
  const column = ['paper', 'darkroom', 'daylight'].indexOf(skin) + 1;
  const expected = Object.fromEntries(colorRows.map(row => [row[0], row[column]]));
  assert.equal(Object.keys(expected).length, 23, 'documented color roles');
  const actual = await page.evaluate(names => {
    const css = getComputedStyle(document.documentElement);
    return Object.fromEntries(names.map(name => [name, css.getPropertyValue(name).trim()]));
  }, [...Object.keys(expected), '--studio-ink-rgb', '--studio-surface-rgb', '--studio-accent-rgb']);
  for (const [name, value] of Object.entries(expected)) {
    const hex = actual[name].replace(/^#([\da-f])([\da-f])([\da-f])$/i, '#$1$1$2$2$3$3');
    assert.equal(hex.toLowerCase(), value.toLowerCase(), skin + ' ' + name);
  }
  for (const [key, name] of [['ink', '--text'], ['surface', '--paper'], ['accent', '--brand']]) {
    const channels = expected[name].slice(1).match(/../g).map(byte => parseInt(byte, 16));
    assert.equal(actual['--studio-' + key + '-rgb'], channels.join(' '), skin + ' ' + key);
  }
}

// Force fresh URLs even if the browser cached these previews in the grid.
// A promoted preview and the next speculative one must both be released.
async function checkPendingPreviews(page, endpoint, detail, open) {
  const [primary, version] = detail.images;
  const images = [primary, ...[1, 2].map(i => ({
    ...version, id: 'held-' + i, thumb_path: version.thumb_path + '?held=' + i,
    preview_path: 'previews/held-' + i + '.webp',
  }))];
  let unblock, failPreview;
  const gate = new Promise(resolve => { unblock = resolve; });
  const failure = new Promise(resolve => { failPreview = resolve; });
  const preview = '**/media/previews/held-*.webp';
  await page.route(endpoint, route => route.fulfill({ json: { ...detail, images } }));
  await page.route(preview, async route => {
    if (route.request().url().endsWith('held-1.webp')) {
      await failure;
      return route.fulfill({ status: 404, body: 'Preview missing' }).catch(() => {});
    }
    await gate;
    await route.fulfill({ body: fixtureImage, contentType: 'image/png' }).catch(() => {});
  });
  await page.evaluate(() => {
    window.originalImage = window.Image;
    window.preloads = [];
    window.Image = class extends Image {
      constructor(...args) { super(...args); window.preloads.push(this); }
    };
  });
  const pending = () => page.evaluate(() => window.preloads
    .filter(img => !img.complete && img.src.includes('/previews/held-')).length);
  try {
    await Promise.all([page.waitForRequest('**/previews/held-1.webp'), open.click()]);
    assert.equal(await pending(), 1);
    const choice = page.locator('.image-gallery-thumb').nth(1);
    await choice.locator('img').evaluate(image => image.decode());
    await Promise.all([
      page.waitForRequest('**/previews/held-2.webp'),
      choice.click(),
    ]);
    const placeholder = page.locator('.detail .version-preview');
    await placeholder.waitFor();
    assert.equal(await placeholder.getAttribute('src'), '/media/' + images[1].thumb_path);
    assert.equal(await page.locator('.detail .hero-image').getAttribute('src'), '/media/' + images[1].preview_path);
    assert.equal(await pending(), 1, 'only the next preload is still pending');
    failPreview();
    await page.locator('.detail .version-preview-notice[role="status"]').waitFor();
    await placeholder.evaluate(image => image.decode());
    assert.equal(await placeholder.isVisible(), true, 'a missing preview keeps its loaded thumbnail');
    assert.equal(await choice.getAttribute('aria-pressed'), 'true');
    await page.keyboard.press('Escape');
    await page.locator('.detail.modal').waitFor({ state: 'hidden' });
    assert.equal(await pending(), 0, 'dismissal releases the last pending preload');
  } finally {
    failPreview();
    unblock();
    await page.unroute(preview);
    await page.unroute(endpoint);
    await page.evaluate(() => {
      window.Image = window.originalImage;
      delete window.originalImage;
      delete window.preloads;
    });
  }
}

// Browsers without native fullscreen keep the rail in the same stacking
// context as the image. Exercise the actual hit target at phone width.
async function checkFullscreenFallback(page, version) {
  const viewport = page.viewportSize();
  const frame = page.locator('.detail-fullscreen-frame');
  const hero = frame.locator('.hero-image');
  const rail = page.locator('.image-gallery-rail');
  const close = frame.locator('.detail-fullscreen-close');
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    // Make the two-version fixture overflow like a long list of versions.
    const offset = await rail.evaluate(el => {
      el.style.width = '106px';
      el.scrollLeft = el.scrollWidth;
      return el.scrollLeft;
    });
    assert.ok(offset > 0);
    await frame.evaluate(el => Object.defineProperty(el, 'requestFullscreen', { configurable: true, value: undefined }));
    await hero.click();
    await page.waitForFunction(() => document.activeElement?.matches('.detail-fullscreen-close'));
    assert.equal(await hero.getAttribute('src'), '/media/' + version.original_path);
    assert.equal(await rail.isVisible(), false);
    const covered = page.locator('.detail-compact-header, .detail-side, .detail-reuse');
    assert.equal(await covered.count(), 3);
    assert.ok(await covered.evaluateAll(nodes => nodes.every(node => node.inert)));
    for (const key of ['Tab', 'Shift+Tab']) {
      await page.keyboard.press(key);
      assert.ok(await close.evaluate(el => el === document.activeElement));
    }
    await close.click();
    await close.waitFor({ state: 'hidden' });
    assert.ok(await covered.evaluateAll(nodes => nodes.every(node => !node.inert)));
    assert.ok(Math.abs(await rail.evaluate(el => el.scrollLeft) - offset) <= 1, 'restore the scrolled strip');
    assert.equal(await hero.getAttribute('src'), '/media/' + version.preview_path);
    assert.equal(await page.locator('.image-gallery-thumb').nth(1).getAttribute('aria-pressed'), 'true');
  } finally {
    await frame.evaluate(el => { delete el.requestFullscreen; });
    await rail.evaluate(el => el.style.removeProperty('width'));
    await page.setViewportSize(viewport);
  }
}

// The Library window only hydrates nearby media. Verify the visible work,
// not the old scroll offset, after switching to a different grid geometry.
async function checkDisplayAtDepth(page, width, height) {
  await page.setViewportSize({ width, height });
  const header = page.locator('.gallery-header');
  const gear = header.locator('.gallery-config');
  const work = page.locator('[data-card-id="scroll-79"]');
  const dialog = page.locator('.display-dialog');
  const settled = () => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
  await page.evaluate(() => { document.activeElement.blur(); window.scrollTo(0, 0); });
  await page.waitForFunction(() => !document.querySelector('.gallery-header[data-away]'));
  await settled();
  await work.evaluate(node => {
    const box = node.getBoundingClientRect();
    window.scrollBy(0, box.top + box.height / 2 - innerHeight * .25 + 48);
  });
  await page.waitForFunction(() => document.querySelector('.gallery-header').getBoundingClientRect().bottom < 1);
  const top = await work.evaluate(el => el.getBoundingClientRect().top);
  await page.evaluate(() => window.scrollBy(0, -48));
  await page.waitForFunction(() => document.querySelector('.gallery-header').getBoundingClientRect().top >= -.1);
  assert.ok(Math.abs((await work.boundingBox()).y - top - 48) < 2, 'revealing navigation does not push the gallery');
  assert.ok((await page.locator('.gallery-sort').boundingBox()).y < 0, 'sorting stays with the heading');
  await gear.click();
  await page.locator('#config-drawer.open .display-trigger').click();
  await dialog.waitFor();
  assert.equal(await page.locator('#config-drawer.open, .drawer-scrim').count(), 0, 'one display layer');
  const panel = await dialog.boundingBox();
  const groups = dialog.locator('.display-group');
  const choice = (group, index) => groups.nth(group).locator('button').nth(index);
  for (const button of [
    dialog.locator('button:has(.sample-paper)'), choice(0, 1), choice(1, 1), choice(2, 1), choice(0, 2),
  ]) {
    await button.click();
    await settled();
    assert.equal(await button.getAttribute('aria-pressed'), 'true');
    assert.ok(await button.evaluate(el => {
      const style = getComputedStyle(el);
      return style.color !== style.backgroundColor;
    }), 'the selected label remains readable under the pointer');
    const rect = await dialog.boundingBox();
    assert.ok(Math.abs(rect.x - panel.x) < 2 && Math.abs(rect.y - panel.y) < 2, 'controls stay put when previewing');
    const tile = await work.boundingBox();
    assert.ok(tile.y + tile.height > 0 && tile.y < height, 'work 80 stays in the viewport during reflow');
  }
  await dialog.getByRole('button', { name: 'Done', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  await settled();
  assert.ok(await gear.evaluate(el => document.activeElement === el));
  const final = await work.boundingBox();
  assert.ok(final.y + final.height > (await header.boundingBox()).height && final.y < height - 80,
    'Done returns to the same work without opening Config');
  await work.focus();
  await page.keyboard.press('t');
  await dialog.waitFor();
  await dialog.locator('.reset-display').click();
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  await settled();
  assert.ok(await work.evaluate(el => {
    const box = el.getBoundingClientRect();
    return document.activeElement === el && box.top < innerHeight - 80 &&
      box.bottom > document.querySelector('.gallery-header').getBoundingClientRect().bottom;
  }), 'changing layout with T keeps the focused work in view');
  assert.deepEqual(await page.evaluate(() => {
    const { skin, arrangement, density, captions } = document.documentElement.dataset;
    return [skin, arrangement, density, captions];
  }), ['paper', 'rows', 'comfortable', 'images'], 'reset keeps the current skin');
  await work.evaluate(el => window.scrollBy(0, el.getBoundingClientRect().bottom - 21));
  await page.waitForFunction(() => document.querySelector('.gallery-header').getBoundingClientRect().bottom < 1);
  const before = await page.evaluate(() => window.scrollY);
  await page.keyboard.press('t');
  await dialog.waitFor();
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  await settled();
  assert.ok(Math.abs(await page.evaluate(() => window.scrollY) - before) < 2,
    'opening Display without changing layout preserves even a partially visible work');
}

withLibrary(async ({ page, url, pageErrors }) => {
  const one = selector => page.locator(selector).first();
  const click = selector => one(selector).click();
  const press = key => page.keyboard.press(key);
  const close = async selector => {
    await press('Escape');
    await one(selector).waitFor({ state: 'hidden' });
  };
  const waitForCards = count => page.waitForFunction(n => document.querySelectorAll('[data-card-id]').length === n, count);
  const { items } = await (await page.request.get(url + '/api/items')).json();
  const source = items.find(item => item.title === 'Canvas control');
  const endpoint = url + '/api/items/' + source.id;
  const uploaded = await page.request.post(endpoint + '/images', { multipart: {
    file: { name: 'different.png', mimeType: 'image/png', buffer: fixtureImage }, role: 'result_image',
  } });
  assert.ok(uploaded.ok(), await uploaded.text());
  const updated = await page.request.patch(endpoint, { data: {
    favorite: true, cluster_name: 'Studio',
    prompts: [
      { language: 'en', text: 'Fresh single editor control', is_primary: true, is_original: true },
      { language: 'zh_hant', text: '夜色中的山脈' },
    ],
  } });
  assert.ok(updated.ok(), await updated.text());
  const posts = [];
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/generation-jobs') posts.push(request.postDataJSON());
  });
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await waitForCards(2);
  // A closed drawer can delay its first layout. On opening it must
  // be immediately focusable and stay laid out for the exit animation.
  for (const [trigger, panel] of [['.gallery-filter', '#filters-drawer'], ['.gallery-config', '#config-drawer']]) {
    const drawer = one(panel);
    if (await page.evaluate(() => CSS.supports('content-visibility', 'hidden'))) {
      assert.equal(await drawer.evaluate(el => getComputedStyle(el).contentVisibility), 'hidden');
    }
    await click(trigger);
    await page.waitForFunction(s => document.querySelector(s).contains(document.activeElement), panel);
    assert.ok(await drawer.evaluate(el => document.activeElement.getBoundingClientRect().height > 0));
    await close(panel + '.open');
    assert.ok(await drawer.evaluate(el => el.inert && getComputedStyle(el).contentVisibility !== 'hidden'));
  }
  const canvasCard = page.getByRole('button', { name: source.title, exact: true });
  const prompt = one('#generation-prompt-input');
  const dialog = '.detail.modal';
  const selected = page.locator('.image-gallery-thumb').nth(1);
  const chinese = page.getByRole('tab', { name: /繁中/ });
  const assertChoice = async () => {
    await selected.waitFor();
    assert.equal(await selected.getAttribute('aria-pressed'), 'true', 'return to the same image');
    await page.locator('.prompt-language-tab.active', { hasText: '繁中' }).waitFor();
  };
  const detail = await (await page.request.get(endpoint)).json();
  const version = detail.images[1];
  await checkPendingPreviews(page, endpoint, detail, canvasCard);
  const originalRequests = [];
  const watchOriginals = request => {
    if (new URL(request.url()).pathname.startsWith('/media/originals/')) originalRequests.push(request.url());
  };
  page.on('request', watchOriginals);
  await Promise.all([
    page.waitForRequest(url + '/media/' + version.preview_path, { timeout: 5000 }),
    canvasCard.click(),
  ]);
  page.off('request', watchOriginals);
  assert.equal(await page.locator('.detail.modal .display-trigger').count(), 0);
  await press('t');
  assert.equal(await page.locator('.display-dialog').count(), 0, 'T cannot open the Library under detail');
  assert.deepEqual(originalRequests, [], 'prepare the adjacent preview without loading original files');
  assert.equal(await selected.getAttribute('aria-pressed'), 'false', 'warming a version does not select it');
  const downloadNames = () => page.locator('.detail .download-button').evaluateAll(links => links.map(link => link.download));
  assert.deepEqual(await downloadNames(), ['canvas-control-01.png', 'canvas-control-01.png']);
  const thumbnail = selected.locator('img');
  await thumbnail.waitFor();
  assert.ok(version.thumb_path && version.preview_path && version.original_path);
  assert.equal(await thumbnail.getAttribute('src'), '/media/' + version.thumb_path);
  // Simulate a missing legacy thumbnail and then a missing fallback. An
  // error may change the display copy once, never the version or original.
  await thumbnail.evaluate(img => img.dispatchEvent(new Event('error')));
  await thumbnail.evaluate(img => img.decode());
  assert.equal(await thumbnail.getAttribute('src'), '/media/' + version.preview_path);
  const mutations = await thumbnail.evaluate(async img => {
    const observer = new MutationObserver(() => {});
    observer.observe(img, { attributes: true, attributeFilter: ['src'] });
    img.dispatchEvent(new Event('error'));
    const changes = observer.takeRecords().length;
    observer.disconnect();
    return changes;
  });
  assert.equal(mutations, 0);
  assert.equal(await selected.getAttribute('aria-pressed'), 'false');
  await selected.click();
  assert.equal(await one('.detail .hero-image').getAttribute('src'), '/media/' + version.preview_path);
  assert.equal(await one('.detail .download-button').getAttribute('href'), '/media/' + version.original_path);
  assert.deepEqual(await downloadNames(), ['canvas-control-02.png', 'canvas-control-02.png']);
  await checkFullscreenFallback(page, version);
  await chinese.click();
  await assertChoice();
  await click('.prompt-generate-action');
  await prompt.waitFor();
  assert.equal(await prompt.inputValue(), '夜色中的山脈');
  assert.equal(await page.locator('.generation-reference-card').count(), 0);
  await one('.reference-stage-image img').evaluate(image => image.decode());
  await click('.reference-stage-caption button');
  await one('.generation-reference-card').waitFor();
  await click('.reference-stage-caption button');
  await one('.generation-reference-card').waitFor({ state: 'hidden' });
  await close('.generation-panel');
  await assertChoice();
  await click('.prompt-reference-action');
  await one('.generation-reference-card').waitFor();
  assert.equal(await prompt.inputValue(), '夜色中的山脈');
  for (const trigger of ['.generation-reference-add', '.generation-provider-trigger']) {
    await click(trigger);
    await one('.generation-panel [role="menu"] :focus').waitFor();
    // Escape twice can be faster than one paint, especially on a busy machine.
    const restored = await page.evaluate(async selector => {
      document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await Promise.resolve();
      return document.activeElement === document.querySelector(selector)
        && document.activeElement.getAttribute('aria-expanded') === 'false';
    }, trigger);
    assert.equal(restored, true, 'restore focus before the next key after closing ' + trigger);
  }
  await close('.generation-panel');
  await assertChoice();
  await click('.generate-variant-button:visible');
  await one('.image-edit-panel').waitFor();
  await close('.image-edit-panel');
  await assertChoice();
  assert.deepEqual(posts, []);
  await close(dialog);
  console.log('Comparison, explicit references, return image and language passed.');
  const measure = async function geometry() {
    await document.fonts.ready;
    const grid = document.querySelector('.gallery-grid');
    await new Promise(resolve => {
      // WebKit can dispatch a viewport's resize observer after the first two
      // animation frames. Wait for the actual container, then for React to paint.
      const observer = new ResizeObserver(() => {
        observer.disconnect();
        requestAnimationFrame(() => requestAnimationFrame(resolve));
      });
      observer.observe(grid);
    });
    const body = document.documentElement;
    const pick = selector => Array.from(document.querySelectorAll(selector)).filter(el => el.getBoundingClientRect().width > 0);
    const rect = el => {
      const { x, y, width, height } = el.getBoundingClientRect();
      return [x, y, width, height].map(v => Math.round(v * 10) / 10);
    };
    const controls = pick('.gallery-brand > span, .gallery-brand > svg, .gallery-tabs button, .gallery-search, .gallery-config, .gallery-heading, .gallery-tools > *, .app-command-dock button');
    const errors = [];
    const dock = document.querySelector('.app-command-dock');
    const radius = el => parseFloat(getComputedStyle(el).borderTopRightRadius);
    const compact = innerWidth <= 730;
    const paper = body.dataset.skin === 'paper';
    const gallery = grid.getBoundingClientRect();
    if (innerWidth > 920) {
      const masthead = document.querySelector('.gallery-masthead').getBoundingClientRect();
      if (Math.abs(masthead.left - gallery.left) > 1 || Math.abs(masthead.right - gallery.right) > 1 ||
          Math.abs(dock.getBoundingClientRect().right - gallery.right) > 1)
        errors.push('gallery, masthead and dock do not align');
      if (innerWidth >= 1920 && Math.abs(gallery.width - 1800) > 1) errors.push('wide gallery capped too early');
    }
    if (radius(dock) !== (compact ? 9 : paper ? 6 : 8) || radius(dock.querySelector('.generate-fab')) !== (compact ? 5 : 4))
      errors.push('unexpected toolbar or Generate corners');
    const label = el => typeof el.className === 'string' && el.className || el.tagName;
    if (body.scrollWidth > body.clientWidth + 1) errors.push('scroll ' + body.scrollWidth);
    for (const [i, el] of controls.entries()) {
      const [x, y, w, h] = rect(el);
      if (x < -1 || x + w > body.clientWidth + 1) errors.push(label(el) + ' outside');
      if (el.matches('.gallery-brand > span') && el.scrollWidth > el.clientWidth + 2) errors.push('brand clipped');
      if (innerWidth <= 730 && el.matches('button,.gallery-search,.gallery-tools > *') && Math.min(w, h) < 43.9) errors.push(label(el) + ' ' + w + 'x' + h);
      for (const next of controls.slice(i + 1)) {
        const [nx, ny, nw, nh] = rect(next);
        if (Math.min(nx + nw, x + w) > Math.max(x,nx) + 1 && Math.min(ny + nh, y + h) > Math.max(y,ny) + 1)
          errors.push(label(el) + '/' + label(next));
      }
    }
    return { errors, rects: [grid, ...controls, ...pick('[data-card-id]')].map(rect) };
  };
  const pickSkin = async skin => {
    await press('t');
    await click('button:has(.sample-' + skin + ')');
    await close('.display-dialog');
    await page.waitForFunction(expected => document.documentElement.dataset.skin === expected, skin);
  };
  const daylight = new Map();
  const desktopWidth = new Map();
  for (const skin of ['paper', 'daylight', 'darkroom']) {
    await pickSkin(skin);
    await checkDisplayColors(page, skin);
    for (const width of [320, 375, 390, 430, 730, 731, 768, 920, 921, 1070, 1280, 1440, 1920, 2048, 2560]) {
      await page.setViewportSize({ width, height: width > 730 ? 910 : 780 });
      let measurement = await page.evaluate(measure);
      for (let attempt = 0; attempt < 3; attempt++) {
        const next = await page.evaluate(measure);
        if (JSON.stringify(next.rects) === JSON.stringify(measurement.rects)) break;
        assert.ok(attempt < 2, 'layout did not settle after resizing');
        measurement = next;
      }
      assert.deepEqual(measurement.errors, [], skin + ' at ' + width + 'px');
      if (width > 920) {
        const gridWidth = measurement.rects[0][2];
        if (skin === 'paper') desktopWidth.set(width, gridWidth);
        else assert.equal(gridWidth, desktopWidth.get(width), 'same gallery width at ' + width + 'px');
      }
      if (skin === 'daylight') daylight.set(width, measurement.rects);
      if (skin === 'darkroom') assert.deepEqual(measurement.rects, daylight.get(width), 'shared geometry at ' + width + 'px');
    }
    // Selection is drawn over arbitrary artwork. The focus outline must have
    // a contrasting edge even on a photograph matching either of its colors.
    await click('.select-fab');
    const targets = page.locator('.card-select-action');
    await targets.nth(1).focus();
    await press('Shift+Tab');
    const focused = targets.first();
    assert.deepEqual(await focused.evaluate(button => {
      const ring = getComputedStyle(button);
      const edge = getComputedStyle(button, '::after');
      return [button.matches(':focus-visible'), ring.outlineColor, ring.outlineWidth, ring.outlineOffset,
        edge.borderTopColor, edge.borderTopWidth, edge.pointerEvents];
    }), [true, 'rgb(255, 255, 255)', '2px', '-6px', 'rgb(16, 16, 16)', '1px', 'none'], skin);
    await press('Space');
    await one('.is-selected .selection-check svg').waitFor();
    assert.equal(await focused.getAttribute('aria-pressed'), 'true');
    assert.ok(await focused.evaluate(el => el.matches(':focus-visible')));
    const cancel = one('.selection-toolbar-cancel');
    await cancel.focus();
    assert.ok(await cancel.evaluate(el => {
      const s = getComputedStyle(el);
      return el.matches(':focus-visible') && s.outlineColor === s.color && s.outlineWidth === '2px';
    }), skin + ' selection toolbar focus');
    await close('.selection-toolbar');
  }
  await page.setViewportSize({ width: 320, height: 568 });
  await one('.gallery-masthead .search-trigger').waitFor();
  await page.waitForFunction(() => document.querySelector('.gallery-search + .gallery-tabs'));
  await one('.gallery-brand').focus();
  await press('Tab');
  const checkSearchFocus = async (keyboard) => {
    const focus = await one('.search-trigger').evaluate(button => ({
      wrapper: getComputedStyle(button.closest('.gallery-search')).outlineStyle,
      ring: button.matches(':focus-visible') && parseFloat(getComputedStyle(button).outlineWidth) >= 2,
    }));
    assert.deepEqual(focus, {wrapper: 'none', ring: keyboard}, 'only keyboard navigation marks the compact search button');
  };
  await checkSearchFocus(true);
  await press('Enter');
  await one('.gallery-search input').waitFor();
  await press('Escape');
  await checkSearchFocus(true);
  await click('.search-trigger');
  const mobileInput = one('.gallery-search input');
  await mobileInput.fill('Canvas');
  await waitForCards(1);
  await mobileInput.blur();
  await page.getByRole('button', { name: 'Close search', exact: true }).click();
  await one('.gallery-config').waitFor();
  await checkSearchFocus(false);
  assert.equal(await one('.gallery-mobile-query').innerText(), 'Canvas');
  await click('.gallery-config');
  await click('.config.open .display-trigger');
  await one('.display-dialog').waitFor();
  await page.mouse.click(5, 12);
  await one('.display-dialog').waitFor({ state: 'hidden' });
  assert.equal(await one('.gallery-mobile-query').innerText(), 'Canvas', 'outside click preserves search');
  assert.equal(await page.locator('.drawer.config.open').count(), 0);
  await click('.gallery-mobile-query');
  assert.equal(await mobileInput.inputValue(), 'Canvas');
  await click('.search-clear');
  await checkSearchFocus(false);
  await click('.search-trigger');
  await mobileInput.press('Enter');
  await checkSearchFocus(false);
  await waitForCards(2);
  await click('.select-fab');
  await click('.card-select-action');
  const more = page.getByRole('button', {name: 'More', exact: true});
  await more.waitFor();
  assert.ok(await one('.selection-toolbar').evaluate(bar => {
    const controls = [...bar.querySelectorAll('button, .selection-toolbar-count')].filter(e => e.offsetWidth);
    const rects = controls.map(e => e.getBoundingClientRect());
    return bar.scrollWidth <= bar.clientWidth + 1 && rects.every((r,i) =>
      r.right <= innerWidth && r.left >= 0 && (!i || rects[i-1].right <= r.left + 1));
  }), 'Keep all selection actions inside the toolbar on a narrow phone');
  const actions = page.locator('.selection-toolbar-menu [role=menuitem]');
  const focusedAction = async () => actions.evaluateAll(items => items.indexOf(document.activeElement));
  await more.focus();
  await press('Enter');
  await actions.first().waitFor();
  assert.equal(await focusedAction(), 0);
  await press('ArrowUp');
  assert.equal(await focusedAction(), 2);
  await press('ArrowDown');
  assert.equal(await focusedAction(), 0);
  await press('Escape');
  await actions.first().waitFor({state:'hidden'});
  assert.ok(await more.evaluate(button => document.activeElement === button));
  await press('ArrowUp');
  await actions.first().waitFor();
  assert.equal(await focusedAction(), 2);
  await press('Home');
  assert.equal(await focusedAction(), 0);
  await press('End');
  assert.equal(await focusedAction(), 2);
  await page.setViewportSize({width:844,height:390});
  await page.waitForFunction(() => !document.querySelector('.selection-toolbar-menu'));
  assert.ok(await one('.selection-toolbar-cancel').evaluate(button => button === document.activeElement));
  await page.setViewportSize({width:320,height:568});
  await more.waitFor();
  assert.equal(await more.getAttribute('aria-expanded'), 'false');
  await more.click();
  await actions.first().waitFor();
  await more.click();
  await actions.first().waitFor({state:'hidden'});
  await click('.selection-toolbar-cancel');
  await page.setViewportSize({ width: 667, height: 375 });
  await page.evaluate(() => document.documentElement.style.setProperty('--safe-side', '44px'));
  await one('.app-command-dock').waitFor();
  assert.equal(await page.locator('.gallery-tools .display-trigger').count(), 0);
  for (const selector of ['.gallery-brand', '.gallery-config', '.gallery-sort', '.app-command-dock']) {
    const box = await one(selector).boundingBox();
    assert.ok(box.x >= 44 && box.x + box.width <= 667 - 44, selector + ' clears both landscape cutouts');
  }
  await page.evaluate(() => document.documentElement.style.removeProperty('--safe-side'));
  await page.setViewportSize({ width: 390, height: 812 });
  await click('.gallery-filter');
  await click('.filter-explore');
  await one('.explore-directory').waitFor();
  assert.equal(await page.locator('.scope-header .display-trigger').count(), 0);
  await click('.gallery-config');
  await one('.config.open .panel-close').focus();
  await press('t');
  await one('.display-dialog h3').waitFor();
  await close('.display-dialog');
  await one('.explore-directory').waitFor();
  await click('.gallery-brand');
  await waitForCards(2);
  await one('.explore-directory').waitFor({ state: 'hidden' });
  await page.setViewportSize({ width: 1440, height: 910 });
  await page.reload();
  await waitForCards(2);
  assert.equal(await page.locator('html').getAttribute('data-skin'), 'darkroom');
  await click('.gallery-config');
  await page.getByRole('button', { name: '繁體中文', exact: true }).click();
  await page.getByRole('button', { name: 'English', exact: true }).click();
  const settingsBar = one('.config-area-switcher');
  assert.equal(await settingsBar.evaluate(bar => getComputedStyle(bar).borderBottomWidth), '1px');
  for (const tab of await settingsBar.locator('button').all()) {
    await tab.click();
    const dividers = await page.locator('.config.open > .setting-group:visible').evaluateAll(groups =>
      groups.map(group => getComputedStyle(group).borderTopWidth));
    assert.equal(dividers[0], '0px', (await tab.innerText()) + ' starts below the existing tab divider');
    assert.ok(dividers.slice(1).every(width => width === '1px'), 'Separate subsequent visible settings groups');
  }
  assert.deepEqual(await one('.local-setup-list').evaluate(list =>
    ['dt', 'dd'].map(tag => getComputedStyle(list.querySelector(tag)).color)),
  ['rgb(183, 183, 181)', 'rgb(243, 243, 241)'], 'Darkroom status labels and values');
  await shortcutOnDismiss(page, '.drawer.config.open', 't');
  await close('.drawer.config.open');
  await one('.display-dialog').waitFor();
  await close('.display-dialog');
  console.log('Opening display as settings closes uses the active gallery.');
  await click('.tab-favorites');
  await waitForCards(1);
  await canvasCard.waitFor();
  await click('.tab-library');
  await waitForCards(2);
  await press('/');
  const search = one('.gallery-search input');
  assert.ok(await search.evaluate(el => el === document.activeElement));
  await search.dispatchEvent('compositionstart', { data: '夜' });
  await search.fill('夜色');
  await search.dispatchEvent('keydown', { key: 'Escape', keyCode: 229, isComposing: true });
  assert.equal(await search.inputValue(), '夜色');
  await search.dispatchEvent('compositionend', { data: '夜色' });
  await waitForCards(1);
  await press('Escape');
  await waitForCards(2);
  await canvasCard.click();
  await one('.title-inline-edit').waitFor();
  const direction = (await one('[data-card-id]').getAttribute('data-card-id')) === source.id ? 'ArrowRight' : 'ArrowLeft';
  await press(direction);
  await page.getByRole('dialog', { name: 'Flat control' }).waitFor();
  await close(dialog);
  console.log('Themes, responsive controls, search composition and navigation passed.');
  // Keep the mock provider waiting until the user has left the composer.
  const badgeCount = () => one('.queue-badge.ready').evaluate(el => Number(el.textContent));
  const previousCount = await badgeCount();
  await canvasCard.click();
  await click('.prompt-generate-action');
  await one('.generation-workspace-close').focus();
  await press('t');
  assert.equal(await page.locator('.generation-panel .display-trigger, .display-dialog').count(), 0,
    'generation has no display shortcut');
  await prompt.fill('Hold gallery preview');
  const submitted = page.waitForResponse(response =>
    response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/generation-jobs');
  await click('.generation-primary-action');
  const response = await submitted;
  assert.ok(response.ok(), await response.text());
  assert.equal(posts.length, 1);
  assert.equal(posts[0].mode, 'text_to_image');
  assert.deepEqual(posts[0].parameters.input_images, []);
  await click('.generation-workspace-close:enabled');
  await one(dialog).waitFor();
  await close(dialog);
  await press('/');
  assert.ok(await search.evaluate(el => el === document.activeElement));
  const trigger = one('.generation-queue-trigger');
  await page.waitForFunction(() => document.querySelector('.generation-queue-trigger')
    ?.getAttribute('aria-description')?.includes('in progress'));
  assert.equal(await badgeCount(), previousCount);
  assert.ok(await trigger.locator('.queue-progress-icon').isVisible(),
    'running work must stay visible when older results are ready');
  const release = await page.request.post(url + '/test/release-preview');
  assert.ok(release.ok(), await release.text());
  await page.waitForFunction(previous => Number(document.querySelector('.queue-badge.ready')?.textContent) === previous + 1, previousCount,
    { timeout: 30000 });
  assert.equal(await trigger.locator('.queue-progress-icon').count(), 0);
  assert.ok(await search.evaluate(el => el === document.activeElement), 'completion must leave the current focus alone');
  assert.equal(await page.locator('.generation-panel').count(), 0);
  await press('Escape');
  await click('.generation-queue-trigger');
  const drawer = one('.generation-queue-drawer.open');
  await drawer.locator('.generation-queue-row-actions b').first().waitFor();
  for (const selector of ['.generation-queue-row-actions b', '.generation-set-progress-head span', '.generation-queue-batch-counts span']) {
    const color = await drawer.locator(selector).first().evaluate(el => getComputedStyle(el).color);
    assert.equal(color, 'rgb(183, 183, 181)', 'Darkroom queue metadata ' + selector);
  }
  await click('.generation-queue-result .generation-queue-quick-expand');
  await one('.generation-result-image:visible').evaluate(image => image.decode());
  await click('.stage-action.primary');
  const title = one('.generation-save-view .suggested-title-field input');
  await title.fill('Keep the unsaved title');
  page.once('dialog', request => request.dismiss());
  await press('Escape');
  assert.equal(await title.inputValue(), 'Keep the unsaved title');
  page.once('dialog', request => request.accept());
  await click('.generation-save-actions .secondary');
  await one('.generation-save-view').waitFor({ state: 'hidden' });
  await close('.generation-panel');
  assert.equal(posts.length, 1);
  console.log('Prompt-only payload, background completion, unobtrusive badge and queue reopening passed.');
  // Keep a real, keyboard-accessible open button per record while hydrating
  // media and tools only for the visible area, an open menu or retained focus.
  const pageSize = 96;
  let releasePage;
  const holdPage = new Promise(resolve => { releasePage = resolve; });
  const collection = Array.from({ length: pageSize * 3 }, (_, index) => ({
    ...source, id: 'scroll-' + index, title: 'Window ' + index,
    first_image: { ...source.first_image, width: [800, 1800, 900, 800, 1200, 1600, 900][index % 7], height: 1200 },
  }));
  await page.route(u => u.pathname === '/api/items', async route => {
    const query = new URL(route.request().url()).searchParams;
    const limit = Number(query.get('limit')) || 96;
    const offset = Number(query.get('offset')) || 0;
    if (offset === pageSize) await holdPage;
    return route.fulfill({ json: {
      items: collection.slice(offset, offset + limit), total: collection.length, limit, offset,
    } });
  });
  await page.setViewportSize({ width: 1180, height: 700 });
  await page.reload();
  await waitForCards(pageSize);
  const first = page.locator('.gallery-grid article').first();
  const last = page.locator('.gallery-grid article').nth(pageSize - 1);
  const firstCopy = first.locator('.card-action-copy');
  // Stop at the end of the first page. Appending results must not let
  // the browser keep the pagination footer pinned and skip the new cards.
  const nextPage = page.waitForRequest(request => {
    const target = new URL(request.url());
    return target.pathname === '/api/items' && Number(target.searchParams.get('offset')) === pageSize;
  });
  let scrollBefore;
  try {
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await nextPage;
    await last.locator('.card-actions').waitFor({ state: 'attached' });
    scrollBefore = await page.evaluate(() => window.scrollY);
  } finally {
    releasePage();
  }
  await page.locator('[data-card-id]').nth(pageSize).waitFor({ state: 'attached' });
  const scrollAfter = await page.evaluate(async () => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return window.scrollY;
  });
  assert.ok(Math.abs(scrollBefore - scrollAfter) < 2, 'appending a page cannot skip ahead with the footer');
  await page.evaluate(() => window.scrollTo(0, 0));
  await firstCopy.waitFor({ state: 'attached' });
  await firstCopy.focus();
  await last.locator('.card-open-hit').evaluate(el => el.scrollIntoView({ block: 'center' }));
  await last.locator('.card-actions').waitFor({ state: 'attached' });
  assert.ok(await page.evaluate(() => document.activeElement.matches('.card-action-copy')),
    'scrolling must not discard a focused card tool');
  await press('t');
  await one('.display-dialog').waitFor();
  assert.equal(await firstCopy.count(), 1, 'the display dialog must retain its offscreen return target');
  await close('.display-dialog');
  assert.ok(await page.evaluate(() => {
    const target = document.activeElement;
    const box = target.getBoundingClientRect();
    return target.matches('.card-open-hit') && box.bottom > 0 && box.top < innerHeight && window.scrollY > innerHeight;
  }), 'stale focus does not pull the user back to a previous screen or strand focus there');
  await last.locator('.card-open-hit').focus();
  await first.locator('.card-media').waitFor({ state: 'detached' });
  assert.equal(await page.locator('.gallery-grid .card-open-hit').count(), pageSize * 2);
  await first.locator('.card-open-hit').focus();
  await press('Tab');
  assert.ok(await firstCopy.evaluate(node => node === document.activeElement), 'hydrated controls join the tab order');
  assert.ok(await page.locator('.gallery-grid .card-media').count() < pageSize);
  await press('t');
  await one('.display-dialog').waitFor();
  await close('.display-dialog');
  assert.ok(await firstCopy.evaluate(node => node === document.activeElement),
    'the display shortcut must return focus to the card action that invoked it');
  console.log('Pagination and the display shortcut preserve the reading position.');
  console.log('Windowed cards retain keyboard focus, offscreen tools and media are released.');
  await checkDisplayAtDepth(page, 1180, 780);
  await checkDisplayAtDepth(page, 390, 844);
  console.log('Deep Library navigation, live reflow, focus and reset passed.');

  // Library layout controls must not rearrange the Explore results.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForFunction(() => document.querySelector('.gallery-header').getBoundingClientRect().top >= -.1);
  await click('.tab-explore');
  await one('.explore-directory').waitFor();
  await search.fill('Window');
  await search.press('Enter');
  await page.waitForFunction(() => !document.querySelector('.content-plane.to-explore'));
  const reference = one('.explore-masonry [data-card-id="scroll-16"]');
  await reference.evaluate(el => {
    el.scrollIntoView({ block: 'center' });
    el.focus({ preventScroll: true });
  });
  await press('t');
  await click('.skin-options button:has(.sample-darkroom)');
  await page.waitForFunction(() => document.documentElement.dataset.skin === 'darkroom');
  const column = await reference.boundingBox();
  await one('.display-group').locator('button').last().click();
  assert.equal(await one('html').getAttribute('data-arrangement'), 'square');
  assert.deepEqual(await reference.boundingBox(), column);
  await close('.display-dialog');
  assert.ok(await reference.evaluate(el => {
    const box = el.getBoundingClientRect();
    return el === document.activeElement && box.top < innerHeight && box.bottom > 0;
  }), 'Explore retains the focused result after a skin change');
  assert.equal(await search.inputValue(), 'Window');
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForFunction(() => document.querySelector('.gallery-header').getBoundingClientRect().top >= -.1);
  await click('.tab-library');
  await one('.gallery-grid .card-open-hit').waitFor();
  await page.waitForFunction(() => !document.documentElement.dataset.viewTransition && !document.querySelector('.content-plane.to-cards'));
  assert.equal(await search.inputValue(), 'Window');
  console.log('Explore keeps the query, masonry layout and focused result.');
  assert.deepEqual(pageErrors, []);
  console.log('Gallery browser regression passed.');
}, { reducedMotion: 'no-preference' }).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
