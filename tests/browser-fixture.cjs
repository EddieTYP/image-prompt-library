// Build the frontend first. EDITOR_PYTHON, EDITOR_PLAYWRIGHT and
// EDITOR_BROWSER_EXECUTABLE can select an existing local test runtime.
const playwright = require(process.env.EDITOR_PLAYWRIGHT || 'playwright');
const path = require('node:path');
const { spawn } = require('node:child_process');

const fixtureImage = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4nGP4/x8AAwAB//wl3FEAAAAASUVORK5CYII=', 'base64',
);

async function withLibrary(test, {
  reducedMotion = 'reduce', viewport = { width: 1280, height: 900 }, hasTouch = false, timeout = 15000, firstRun = false, apiOnly = false,
} = {}) {
  const args = ['-u', path.join(__dirname, 'editor_browser_fixture.py')];
  if (firstRun) args.push('--empty');
  if (apiOnly) args.push('--api-only');
  const server = spawn(process.env.EDITOR_PYTHON || 'python', args, {
    cwd: path.resolve(__dirname, '..'), windowsHide: true,
  });
  let browser;
  try {
    const url = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Fixture startup timed out')), 60000);
      server.once('error', error => { clearTimeout(timer); reject(error); });
      server.once('exit', code => { clearTimeout(timer); reject(new Error('Fixture exited: ' + code)); });
      server.stderr.on('data', chunk => {
        const address = String(chunk).match(/http:\/\/127\.0\.0\.1:\d+/);
        if (address) { clearTimeout(timer); resolve(address[0]); }
        else process.stderr.write(chunk);
      });
    });
    const engine = process.env.EDITOR_BROWSER || 'chromium';
    if (!['chromium', 'webkit', 'firefox', 'chrome', 'msedge'].includes(engine)) throw new Error('Unsupported test browser');
    const channel = ['chrome', 'msedge'].includes(engine) ? engine : undefined;
    const browserType = channel ? playwright.chromium : playwright[engine];
    browser = await browserType.launch({
      headless: true, channel,
      executablePath: engine === 'chromium' ? process.env.EDITOR_BROWSER_EXECUTABLE : undefined,
    });
    const context = await browser.newContext({ viewport, hasTouch, reducedMotion });
    const page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    page.setDefaultTimeout(timeout);
    await context.route('**/*', route => {
      const target = route.request().url();
      return target.startsWith(url + '/') || target.startsWith('blob:' + url + '/') ? route.continue() : route.abort();
    });
    if (!firstRun) await context.addInitScript(() => {
      if (!localStorage.getItem('image-prompt-library.ui_language')) localStorage.setItem('image-prompt-library.ui_language', 'en');
      localStorage.setItem('image-prompt-library.view_mode.v2', 'cards');
      localStorage.setItem('image-prompt-library.preferred_prompt_language', 'en');
    });

    await test({ page, url, pageErrors });
  } finally {
    await browser?.close();
    server.kill();
  }
}

// Send the very next shortcut at the first DOM update that releases the
// gallery. A separate automation round trip can mask stale focus or handlers.
async function shortcutOnDismiss(page, selector, key) {
  await page.locator(selector).evaluate((panel, { selector, key }) => {
    const observer = new MutationObserver(() => {
      if (panel.isConnected && panel.matches(selector)) return;
      observer.disconnect();
      document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    });
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
  }, { selector, key });
}

module.exports = { withLibrary, fixtureImage, shortcutOnDismiss };
