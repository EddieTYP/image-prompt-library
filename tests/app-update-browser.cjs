// Exercise the real drawer. Intercept all update traffic so a browser test
// can never install software, spend credits or restart the fixture.
const assert = require('node:assert/strict');
const { withLibrary } = require('./browser-fixture.cjs');

withLibrary(async ({ page, url, pageErrors }) => {
  const current = 'v1.0.0', target = 'v1.1.0';
  let capability = 'local_only', working = true, unavailable = false;
  let phase = 'accepted', receipt;
  let submissions = 0, checks = 0;
  await page.route('**/api/update-status*', route => {
    checks++;
    if (unavailable) return route.fulfill({ json: {
      current_version: current, latest_version: null, update_available: false, update_capability: capability,
      error: 'Could not check for updates', active_generation_jobs: { running: 1, queued: 1, paid_running: 1 },
    } });
    return route.fulfill({ json: {
      current_version: current, latest_version: target, update_available: true, update_capability: capability,
      active_generation_jobs: { running: +working, queued: +working, paid_running: +working },
    } });
  });
  await page.route('**/api/app-update/jobs', route => {
    const body = route.request().postDataJSON();
    submissions++;
    assert.match(body.request_id, /^[0-9a-f]{32}$/);
    assert.equal(body.target_version, target);
    assert.equal(body.cancel_active_generation_jobs, false);
    receipt = { id: body.request_id, target_version: target };
    return route.abort('connectionclosed');
  });
  await page.route('**/api/app-update/progress', route => route.fulfill({
    json: { version: phase === 'complete' ? target : current, job: { ...receipt, phase } },
  }));
  // Suppress the fixture's independent build-version refresh on first paint.
  await page.route('**/api/health', route => route.fulfill({ json: {
    ok: true, version: phase === 'complete' ? target : 'demo',
  } }));
  const open = async () => {
    await page.locator('[aria-controls="config-drawer"]:visible').first().click();
    await page.locator('.config-area-switcher button').last().click();
  };
  const panel = page.locator('.app-update-section');
  const button = name => panel.getByRole('button', { name, exact: true });
  const update = button('Update and restart');
  const wait = button('Update when finished');
  await page.goto(url);
  await open();
  await panel.getByText(/host computer/).waitFor();
  assert.equal(await update.count(), 0);
  capability = 'in_app';
  await button('Check for updates').press('Enter');
  await update.waitFor();
  for (const width of [320, 390, 1280]) {
    await page.setViewportSize({ width, height: 700 });
    assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  }
  await update.click();
  await wait.waitFor();
  assert.equal(await button('Cancel jobs and update').count(), 0);
  await wait.click();
  await button('Update later').click();
  assert.equal(submissions, 0);

  await update.click();
  await wait.click();
  unavailable = true;
  await panel.getByText('Could not check for updates.', { exact: true }).waitFor();
  assert.doesNotMatch(await panel.innerText(), /available version changed|up to date/i);
  assert.equal(submissions, 0);
  unavailable = false;
  const manual = page.waitForResponse(r => r.url().includes('/api/update-status?refresh=true'));
  await button('Check for updates').click();
  await manual;
  await update.waitFor();
  assert.equal(submissions, 0, 'rechecking must not restart an interrupted update');

  await update.click();
  await wait.click();
  working = false;
  await panel.getByText(/waiting to reconnect/i).waitFor();
  assert.equal(submissions, 1);
  assert.ok(checks >= 3);
  assert.equal(await page.evaluate(() => JSON.parse(sessionStorage.getItem('ipl:pending-update')).id), receipt.id);

  // A reload after a lost acknowledgement must only resume polling. Leave
  // Settings and start editing before the new backend confirms readiness.
  phase = 'checking';
  await page.reload();
  await open();
  await panel.getByText(/checking the release/i).waitFor();
  await page.evaluate(() => {
    const now = Date.now.bind(Date);
    Date.now = () => now() + 65_000;
  });
  await page.waitForResponse(r => r.url().endsWith('/api/app-update/progress'));
  assert.equal(await page.evaluate(() => JSON.parse(sessionStorage.getItem('ipl:pending-update')).id), receipt.id);
  phase = 'accepted';
  await panel.getByText(/waiting to reconnect/i).waitFor();
  await page.keyboard.press('Escape');
  await page.locator('.add-fab').click();
  const draft = page.locator('.editor.modal .field-title input');
  await draft.fill('An unsaved title');
  phase = 'complete';
  await page.waitForFunction(() => !sessionStorage.getItem('ipl:pending-update'));
  assert.equal(await draft.inputValue(), 'An unsaved title');
  assert.equal(submissions, 1);
  assert.deepEqual(pageErrors, []);
  console.log('Host-only update, paid queue wait, lost response, tab reload and draft protection passed.');
}).catch(error => { console.error(error); process.exitCode = 1; });
