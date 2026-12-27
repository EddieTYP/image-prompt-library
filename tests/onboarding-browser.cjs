// Exercise a first visit in an empty library, then revisit after archiving the only work.
const assert = require('node:assert/strict');
const { withLibrary, fixtureImage } = require('./browser-fixture.cjs');

withLibrary(async ({ page, url, pageErrors }) => {
  const field = selector => page.locator(selector);
  const viewport = (width, height) => page.setViewportSize({ width, height });
  const escape = () => page.keyboard.press('Escape');
  const menu = field('.first-run-language-options');
  const home = field('.first-run-empty');
  const dialog = field('.editor.modal');
  const preview = dialog.locator('.result-drop-zone img');
  const entries = async () => (await (await page.request.get(url + '/api/items')).json()).items;
  const verifyWidth = async () => {
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  };
  const sample = { name: 'window.png', mimeType: 'image/png', buffer: fixtureImage };
  await page.goto(url);
  await menu.waitFor();
  await page.evaluate(() => document.fonts.ready);
  assert.equal(await menu.getByRole('button').count(), 3);
  for (const [width, height] of [[320, 560], [744, 320], [390, 844]]) {
    await viewport(width, height);
    await verifyWidth();
    const card = field('.first-run-language-card');
    assert.ok(await card.evaluate(el => el.getBoundingClientRect().top >= 0));
    await menu.getByText('English', { exact: true }).scrollIntoViewIfNeeded();
    assert.ok(await menu.getByText('English', { exact: true }).evaluate(el => el.getBoundingClientRect().bottom <= innerHeight));
  }
  await menu.getByText('繁體中文', { exact: true }).click();
  await home.waitFor();
  await page.keyboard.press('t');
  await field('button:has(.sample-darkroom)').click();
  await escape();
  await field('.display-dialog').waitFor({ state: 'hidden' });
  await viewport(320, 644);
  await home.locator('summary').click();
  await verifyWidth();
  assert.ok((await home.locator('code').textContent()).includes('zh_hant'));
  const readable = selector => field(selector).evaluate(el => {
    const rgb = value => value.match(/[\d.]+/g).map(Number);
    const heading = rgb(getComputedStyle(el.querySelector('h2')).color);
    let background;
    for (let ancestor = el; ancestor; ancestor = ancestor.parentElement) {
      const color = rgb(getComputedStyle(ancestor).backgroundColor);
      if (color.length === 3 || color[3] === 1) { background = color; break; }
    }
    const luminance = values => values.slice(0, 3).reduce((sum, n, i) => {
      n /= 255;
      return sum + [0.2126, 0.7152, 0.0722][i] * (n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4);
    }, 0);
    const a = luminance(heading), b = luminance(background || [255, 255, 255]);
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  });
  assert.ok(await readable('.first-run-empty') >= 4.5, 'dark empty-library title must be readable');
  await home.locator('summary').click();
  const choose = async () => {
    const picked = page.waitForEvent('filechooser');
    await home.locator('.empty-primary').click();
    await (await picked).setFiles(sample);
    await preview.evaluate(image => image.decode());
  };
  await choose();
  assert.equal(await dialog.locator('.result-drop-zone [role=status]').textContent(), sample.name);
  assert.equal((await entries()).length, 0, 'opening a photo does not save it');
  page.once('dialog', d => d.accept());
  await escape();
  await dialog.waitFor({ state: 'hidden' });
  await field('.add-fab').click();
  await dialog.waitFor();
  assert.equal(await preview.count(), 0, 'the picker does not leak into the next edit');
  await escape();
  await dialog.waitFor({ state: 'hidden' });
  await viewport(1200, 860);
  await home.evaluate((el, bytes) => {
    const data = new DataTransfer();
    data.items.add(new File([new Uint8Array(bytes)], 'local.png', { type: 'image/png' }));
    const event = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'dataTransfer', { value: data });
    if (el.dispatchEvent(event)) throw Error('Drop navigated away from the gallery');
  }, Array.from(fixtureImage));
  await preview.evaluate(image => image.decode());
  await dialog.locator('.field-title input').fill('窗前的風景');
  await dialog.locator('.editor-prompt textarea:visible').fill('陽光透進落地玻璃。');
  await dialog.locator('.editor-actions .primary:enabled').click();
  await dialog.waitFor({ state: 'hidden' });
  const card = field('[data-card-id]');
  await card.waitFor();
  const [item] = await entries();
  assert.equal(item.title, '窗前的風景');
  const endpoint = url + '/api/items/' + item.id;
  const saved = await (await page.request.get(endpoint)).json();
  assert.equal(saved.images.length, 1);
  assert.equal(saved.prompts.find(p => p.is_original).language, 'zh_hant');
  assert.ok((await page.request.patch(endpoint, { data: { archived: true } })).ok());
  // Hold back only the small archive count while the main query settles.
  // The first-work picker must not flash (or accept drops) in this gap.
  let releaseArchive;
  const archiveReady = new Promise(resolve => { releaseArchive = resolve; });
  const isArchiveCount = u => u.pathname === '/api/items'
    && u.searchParams.get('archived') === 'true' && u.searchParams.get('limit') === '1';
  await page.route(isArchiveCount, async route => {
    await archiveReady;
    await route.continue();
  }, { times: 1 });
  const pending = page.waitForRequest(req => isArchiveCount(new URL(req.url())));
  await page.reload();
  await pending;
  await field('main.app-main[aria-busy="false"]').waitFor();
  try {
    assert.equal(await home.count(), 0, 'a pending archive count cannot offer the first-work picker');
  } finally {
    releaseArchive();
  }
  await field('.empty-open-archive').waitFor();
  assert.equal(await home.count(), 0, 'all archived does not mean a new install');
  assert.equal(await menu.count(), 0);
  assert.ok(await readable('.gallery-empty') >= 4.5);
  await field('.empty-open-archive').click();
  await card.waitFor();
  assert.equal(await card.getAttribute('data-card-id'), item.id);
  assert.deepEqual(pageErrors, []);
  console.log('First visit, dark mode, phone language choice, picker, drop, save and all-archived return passed.');
}, { firstRun: true, viewport: { width: 390, height: 844 } }).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
