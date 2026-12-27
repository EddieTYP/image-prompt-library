// Build with npm run build:demo first. All requests resolve inside the static
// build. Never use a real library, system clipboard or paid provider.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const playwright = require(process.env.EDITOR_PLAYWRIGHT || 'playwright');
const root = fs.realpathSync(process.argv[2] || path.join(__dirname, '../frontend/dist'));
const url = 'http://127.0.0.1/image-prompt-library/';
const read = name => JSON.parse(fs.readFileSync(path.join(root, 'demo-data', name + '.json'), 'utf8'));
const featured = read('featured');
const items = read('items');
const showcase = items.some(item => item.slug === 'showcase-cedar');
const stories = read('stories');
const text = (item, language) => item.prompts.find(p => p.language === language).text;

function contrast(a, b) {
  const luminance = rgb => rgb.match(/[\d.]+/g).slice(0, 3).reduce((sum, channel, i) => {
    const c = Number(channel) / 255;
    return sum + [0.2126, 0.7152, 0.0722][i] * (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  }, 0);
  const [dark, light] = [luminance(a), luminance(b)].sort((x, y) => x - y);
  return (light + 0.05) / (dark + 0.05);
}

async function check(browser, mobile) {
  const context = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
    hasTouch: mobile, locale: mobile ? 'zh-HK' : 'en-US', reducedMotion: 'reduce',
  });
  const requests = [], unexpected = [], errors = [];
  let failNext, blocked, delayed;
  const page = await context.newPage();
  page.setDefaultTimeout(9500);
  page.on('pageerror', error => errors.push(error.message));
  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      writeText: async text => { window.testClipboard = text; },
    }});
  });
  await context.route('**/*', async route => {
    const target = route.request().url();
    const file = target.startsWith(url) ? target.slice(url.length).split('?')[0] || 'index.html' : '';
    const absolute = path.resolve(root, file);
    if (!file || !absolute.startsWith(root + path.sep) || route.request().method() !== 'GET'
      || !fs.existsSync(absolute) || !fs.realpathSync(absolute).startsWith(root + path.sep)) {
      unexpected.push(target);
      return route.abort();
    }
    requests.push(file);
    if (file === failNext) {
      failNext = undefined;
      return route.fulfill({ status: 503, body: 'Temporary failure' });
    }
    if (file === blocked) await delayed;
    return route.fulfill({ path: absolute }).catch(error => {
      if (!page.isClosed() && !/cancel|abort|target.*closed/i.test(error.message)) throw error;
    });
  });

  const all = s => page.locator(s);
  const click = s => mobile ? all(s).first().tap() : all(s).first().click();
  const checkLayout = async () => {
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
    assert.equal(await page.evaluate(() => [...document.querySelectorAll('dialog[open], .demo-dock, .demo-content')]
      .every(node => node.scrollWidth <= node.clientWidth + 1)), true);
  };
  const count = value => page.waitForFunction(n => {
    const main = document.querySelector('main[aria-busy=false]');
    return main && main.querySelectorAll('.card-open-hit').length === n;
  }, value);
  const copy = async (selector, expected) => {
    await page.evaluate(() => { window.testClipboard = null; });
    await click(selector);
    await page.waitForFunction(() => window.testClipboard !== null);
    assert.equal(await page.evaluate(() => window.testClipboard), expected);
  };
  const close = async selector => {
    await page.keyboard.press('Escape');
    await all(selector).waitFor({ state: 'hidden' });
  };
  try {
    await page.goto(url);
    await count(featured.items.length);
    assert.equal(await all('.demo-total').innerText(), featured.items.length + ' / ' + items.length);
    await page.evaluate(() => document.fonts.ready);
    await checkLayout();
    assert.equal(await all('.tab-archived,.tab-favorites,.config-area-switcher,.provider-section').count(), 0);
    assert.equal(await all('.item-card img').first().evaluate(img => img.naturalWidth > 0), true);
    await click('.card-open-hit');
    await all('.detail .prompt-inline-edit p').first().waitFor();
    if (!showcase) {
      const work = featured.items[0];
      const repository = work.source_name.startsWith('wuyoscar/') ? 'wuyoscar/GPT-Image2-Skill' : 'freestylefly/awesome-gpt-image-2';
      assert.equal(await all('.detail .collection-source').getAttribute('href'), 'https://github.com/' + repository);
      assert.equal(await all('.detail .source-icon-link').getAttribute('href'), work.source_url);
      assert((await all('.detail .metadata-row').innerText()).includes(work.author));
      await checkLayout();
    }
    for (const [index, code] of ['en', 'zh_hant', 'zh_hans'].entries()) {
      await all('.detail .prompt-language-tab').nth(index).click();
      await copy('.detail .prompt-copy-icon', text(featured.items[0], code));
    }
    await close('.detail-backdrop');
    assert(!requests.includes('demo-data/items.json'));
    assert(!requests.includes('demo-data/stories.json'));
    if (!mobile) failNext = 'demo-data/stories.json';
    if (mobile) await click('.demo-dock .generate-fab');
    else {
      await page.keyboard.press('g');
      await click('.demo-status button');
    }
    await all('.demo-options').waitFor();
    await checkLayout();
    if (mobile) {
      const portrait = page.viewportSize();
      await page.setViewportSize({width: 844, height: 390});
      await page.evaluate(() => document.documentElement.style.setProperty('--safe-side', '55px'));
      // Let the gallery behind the dialog finish its ResizeObserver layout.
      await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
      await checkLayout();
      for (const button of ['.demo-close', '.demo-copy']) {
        const rect = await all(button).boundingBox();
        assert.ok(rect.x >= 55 && rect.x + rect.width <= 844 - 55, button + ' clear of the landscape cutout');
      }
      await page.evaluate(() => document.documentElement.style.removeProperty('--safe-side'));
      await page.setViewportSize(portrait);
    }
    assert.equal(await all('.demo-photos img').count(), 2);
    await click('.demo-photos button');
    assert.equal(await all('.demo-photos img').count(), 1);
    await click('.demo-photos button');
    await copy('.demo-copy', text(stories.generate[0], 'en'));
    await all('.demo-tabs button').nth(1).click();
    await all('.demo-languages button').nth(1).click();
    await copy('.demo-copy', text(stories.stickers[0], 'zh_hant'));
    await close('dialog.demo-viewer');
    if (!mobile) assert(await all('.generate-fab').evaluate(el => el === document.activeElement));
    await click('.demo-dock .add-fab');
    for (const [index, key] of ['winter', 'poster'].entries()) {
      await all('.demo-tabs button').nth(index).click();
      const slider = all('.demo-viewer input[type=range]');
      await slider.waitFor();
      await page.evaluate(() => Promise.all([...document.querySelectorAll('.demo-viewer img')].map(i => i.decode())));
      const box = await slider.boundingBox();
      assert(box.width > 130 && box.height > 120);
      await slider.press('Home');
      assert.equal(await slider.inputValue(), '0');
      await slider.press('End');
      assert.equal(await slider.inputValue(), '100');
      if (mobile) await page.touchscreen.tap(box.x + box.width / 4, box.y + box.height / 2);
      else {
        await page.mouse.move(box.x + box.width - 1, box.y + box.height / 2);
        await page.mouse.down();
        await page.mouse.move(box.x + box.width / 4, box.y + box.height / 2, { steps: 5 });
        await page.mouse.up();
      }
      assert(Math.abs(Number(await slider.inputValue()) - 25) < 3);
      await all('.demo-languages button').nth(2).click();
      await copy('.demo-copy', text(stories[key][1], 'zh_hans'));
      await checkLayout();
    }
    await close('dialog.demo-viewer');
    await click('.gallery-tools .display-trigger');
    const captions = all('.display-group').last().locator('button');
    assert.equal(await all('.gallery-grid .card-body').count(), 0);
    await captions.nth(1).click();
    await all('.gallery-grid .card-body p').first().waitFor();
    await captions.nth(0).click();
    await all('.gallery-grid .card-body p').first().waitFor({ state: 'hidden' });
    await all('.gallery-grid .card-body h3').first().waitFor();
    await captions.nth(2).click();
    await all('.gallery-grid .card-body').first().waitFor({ state: 'detached' });
    for (const [index, skin] of ['paper', 'darkroom', 'daylight'].entries()) {
      await all('.skin-options button').nth(index).click();
      await page.waitForFunction(expected => document.documentElement.dataset.skin === expected, skin);
      await checkLayout();
    }
    await close('.display-dialog');
    await click('.gallery-config');
    await all('.config.open .segmented-control').first().locator('button').nth(mobile ? 2 : 1).click();
    await click('.config.open .panel-close');
    await page.waitForFunction(() => document.activeElement?.matches('.gallery-config'));
    assert.equal(await page.locator('html').getAttribute('lang'), mobile ? 'en' : 'zh-Hans');
    assert(!requests.includes('demo-data/items.json'));

    if (!mobile) {
      let release;
      blocked = 'demo-data/items.json';
      delayed = new Promise(resolve => { release = resolve; });
      await Promise.all([page.waitForRequest('**/demo-data/items.json'), click('.demo-total')]);
      await click('.tab-featured');
      release();
      await count(featured.items.length);
      assert.equal(await all('.tab-featured').getAttribute('aria-pressed'), 'true');
    } else {
      failNext = 'demo-data/items.json';
      await click('.demo-total');
      await click('main .error button');
    }
    await click('.tab-library');
    await page.waitForFunction(n => document.querySelectorAll('.card-open-hit').length >= n, Math.min(96, items.length));
    assert((await all('.gallery-heading').innerText()).includes(String(items.length)));
    const foreign = showcase ? items.find(item => item.slug === 'showcase-cedar') : items.find(item => item.prompts.some(p => p.is_original && p.language === 'ja'));
    if (mobile) await click('.search-trigger');
    const search = all('.gallery-search input');
    for (const q of [foreign.demo_titles.zh_hans, foreign.demo_titles.zh_hant]) {
      await search.fill(q);
      await page.waitForFunction(id => {
        const main = document.querySelector('main[aria-busy=false]');
        return main?.querySelectorAll('.card-open-hit').length === 1 && main.querySelector('[data-card-id="' + id + '"]');
      }, foreign.id);
    }
    await search.fill(foreign.demo_titles.en);
    await search.press('Enter');
    const foreignCard = all('[data-card-id="' + foreign.id + '"]');
    await foreignCard.waitFor();
    await foreignCard.click();
    if (showcase) await all('.detail .prompt-language-tab').first().click();
    else await all('.prompt-language-tab[aria-selected=true]').filter({ hasText: '日本語' }).waitFor();
    await copy('.detail .prompt-copy-icon', text(foreign, showcase ? 'en' : 'ja'));
    await close('.detail-backdrop');
    if (!mobile && !showcase) {
      const record = items.find(item => item.slug.endsWith('case-145-zh-hant'));
      await search.fill(record.demo_titles.en);
      await click('[data-card-id="' + record.id + '"]');
      await all('.detail .prompt-language-tab').first().click();
      const note = record.prompts.find(p => p.language === 'en').provenance.source_note;
      assert.match(note, /T-800/);
      assert.equal(await all('.prompt-source-note').innerText(), note);
      assert(!(await all('.detail .metadata-row').innerText()).includes('@@'));
      await copy('.detail .prompt-copy-icon', text(record, 'en'));
      await close('.detail-backdrop');
    }
    await click('.gallery-brand');
    await count(featured.items.length);
    await click('.gallery-filter');
    await all('.filter-pill-grid button').nth(1).click();
    await page.waitForFunction(() => document.querySelector('.gallery-filter.has-collection') && document.querySelector('main[aria-busy=false]'));
    await click('.tab-explore');
    await all('.tab-explore[aria-pressed=true]').waitFor();
    await click('.scope-header .display-trigger');
    await all('.display-dialog[open]').waitFor();
    await close('.display-dialog');
    await all('.tab-explore[aria-pressed=true]').waitFor();
    await click('.gallery-brand');
    await count(featured.items.length);
    await checkLayout();
    assert.equal(requests.filter(file => file === 'demo-data/items.json').length, mobile ? 2 : 1);
    // Shared links should work from a fresh page, under the Pages subpath.
    if (mobile) await page.setViewportSize({ width: 320, height: 568 });
    await page.goto(url + (mobile ? '#edit' : '#stickers'));
    await page.reload();
    await all('.demo-content').waitFor();
    assert.equal(await all('.demo-prompt').innerText(), text(
      mobile ? stories.winter[1] : stories.stickers[0], 'en',
    ));
    if (mobile && browser.browserType().name() === 'chromium') {
      const cdp = await context.newCDPSession(page);
      const swipe = async (x, y, dx, dy) => {
        const send = (type, t) => cdp.send('Input.dispatchTouchEvent', { type,
          touchPoints: type === 'touchEnd' ? [] : [{ x: x + dx * t, y: y + dy * t }],
        });
        await send('touchStart', 0);
        for (let n = 1; n <= 10; n++) await send('touchMove', n / 10);
        await send('touchEnd', 1);
      };
      const slider = all('.demo-viewer input[type=range]');
      const { x, y, width, height } = await slider.boundingBox();
      await swipe(x + width / 2, y + height / 2, width / 3, 0);
      assert(Number(await slider.inputValue()) > 74);
      await swipe(x + width / 2, y + height / 2, 0, -105);
      await page.waitForFunction(() => document.querySelector('.demo-viewer').scrollTop > 15);
      await cdp.detach();
    }
    await close('dialog.demo-viewer');
    assert.equal(page.url(), url);
    await count(featured.items.length);
    assert(await all('.gallery-heading h1').evaluate(h => h.scrollWidth <= h.clientWidth + 1));
    await checkLayout();
    assert.equal(requests.filter(file => file === 'demo-data/items.json').length, mobile ? 2 : 1);
    if (mobile) failNext = 'demo-data/items.json';
    const warming = page.waitForResponse('**/demo-data/items.json');
    if (mobile) await click('.search-trigger');
    else await page.keyboard.press('/');
    assert.equal((await warming).status(), mobile ? 503 : 200);
    await search.fill(showcase ? foreign.demo_titles.en : 'Japanese Minimalist Living Room');
    await count(1);
    assert.equal(requests.filter(file => file === 'demo-data/items.json').length, mobile ? 4 : 2);
    // An upgrade leaves the old browser preference untouched for rollback. It
    // must never override the selected skin, even on the very first render.
    const oldKey = 'image-prompt-library.appearance.v1';
    const palettes = {
      paper: ['#305b55', 'rgb(254, 253, 250)', 'rgb(37, 38, 33)'],
      darkroom: ['#f2f2ef', 'rgb(0, 0, 0)', 'rgb(238, 238, 235)'],
      daylight: ['#165e4e', 'rgb(248, 250, 249)', 'rgb(200, 229, 218)'],
    };
    for (const preset of ['gallery_vermilion', 'pine_archive', 'aubergine_ink']) {
      await page.evaluate(([key, value]) => localStorage.setItem(key, value), [oldKey, preset]);
      await page.reload();
      await count(featured.items.length);
      assert.equal(await all('html').getAttribute('data-appearance'), null);
      for (const [skin, [accent, ground, action]] of Object.entries(palettes)) {
        await click('.gallery-tools .display-trigger');
        await click('button:has(.sample-' + skin + ')');
        await close('.display-dialog');
        await click('.gallery-config');
        assert.equal(await all('.config.open .appearance-control, .appearance-swatch').count(), 0);
        const state = await all('.config.open .segmented-control button.active').first().evaluate(el => {
          const root = document.documentElement;
          const css = getComputedStyle(root);
          const button = getComputedStyle(el);
          const generate = getComputedStyle(document.querySelector('.demo-dock .generate-fab'));
          const display = document.querySelector('.config.open .display-trigger span');
          return {
            skin: root.dataset.skin, ground: getComputedStyle(document.body).backgroundColor,
            brand: css.getPropertyValue('--brand').trim(), accent: css.getPropertyValue('--studio-accent').trim(),
            color: button.color, tint: button.backgroundColor,
            action: generate.backgroundColor, label: generate.color,
            fits: display.clientWidth > 0 && display.scrollWidth <= display.clientWidth + 1,
          };
        });
        assert.deepEqual([state.skin, state.brand, state.accent, state.ground, state.action],
          [skin, accent, accent, ground, action]);
        assert(contrast(state.color, state.tint) >= 4.5 && contrast(state.label, state.action) >= 4.5, JSON.stringify(state));
        assert(state.fits);
        await click('.config.open .panel-close');
      }
      assert.equal(await page.evaluate(key => localStorage.getItem(key), oldKey), preset);
    }
    await click('.gallery-config');
    if (!showcase) {
      const credits = all('.config.open .collection-credits');
      assert.deepEqual(await credits.locator('a').evaluateAll(links => links.map(link => link.href)), [
        'https://github.com/wuyoscar/GPT-Image2-Skill',
        'https://github.com/freestylefly/awesome-gpt-image-2',
        'https://github.com/EddieTYP/image-prompt-library/issues/new',
      ]);
      assert(await credits.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    }
    await click('.config.open .display-trigger');
    for (const group of await all('.display-group').all()) {
      await group.locator('button').nth(1).click();
    }
    await close('.display-dialog');
    await page.reload();
    await count(featured.items.length);
    assert.deepEqual(await all('html').evaluate(root => {
      const { skin, arrangement, density, captions } = root.dataset;
      return [skin, arrangement, density, captions];
    }), ['daylight', 'waterfall', 'compact', 'details']);
    assert.equal(await page.evaluate(key => localStorage.getItem(key), oldKey), 'aubergine_ink');
    assert.deepEqual(errors, []);
    assert.deepEqual(unexpected, []);
    console.log((mobile ? 'Touch' : 'Desktop') + ' demo passed, ' + requests.length + ' static asset requests');
  } finally {
    await context.close();
  }
}

(async () => {
  const engine = process.env.EDITOR_BROWSER || 'chromium';
  const channel = ['chrome', 'msedge'].includes(engine) ? engine : undefined;
  const browser = await (channel ? playwright.chromium : playwright[engine]).launch({
    channel, headless: true, executablePath: process.env.EDITOR_BROWSER_EXECUTABLE,
  });
  try {
    await check(browser, false);
    await check(browser, true);
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
