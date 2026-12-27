// Synthetic fixture. Verify the actual editor requests, before any provider work.
const assert = require('node:assert/strict');
const { withLibrary } = require('./browser-fixture.cjs');

withLibrary(async ({ page, url, pageErrors }) => {
  const editor = page.locator('.image-edit-panel:visible');
  const button = name => editor.getByRole('button', {name, exact:true});
  const canvas = editor.locator('canvas');
  const image = editor.locator('.image-edit-frame img');
  const pins = editor.locator('.image-edit-pin');
  const text = editor.locator('.image-edit-composer textarea');
  const note = async value => { await text.fill(value); await button('Done').click(); };
  const commands = [];
  page.on('request', req => {
    if (req.method() === 'POST' && req.url().endsWith('/api/generation-jobs')) commands.push(req.postDataJSON());
  });
  const open = async () => {
    await page.goto(url);
    await page.getByRole('button',{name:'Canvas control',exact:true}).click();
    await page.getByRole('button',{name:'Edit image',exact:true}).last().click();
    await image.evaluate(i=>i.decode());
    await button('Zoom in').waitFor();
  };
  const at = async (x,y) => {
    const r = await canvas.boundingBox();
    return [r.x+r.width*x, r.y+r.height*y];
  };
  const stroke = async (start, end) => {
    await page.mouse.move(...await at(...start));
    await page.mouse.down();
    await page.mouse.move(...await at(...end),{steps:8});
    await page.mouse.up();
  };
  const apply = async () => {
    const before = await image.getAttribute('src'), count = commands.length;
    await button('Apply').click();
    await page.waitForFunction(prev => {
      const img=document.querySelector('.image-edit-frame img');
      return img?.getAttribute('src')!==prev && img.complete && img.naturalWidth;
    },before);
    assert.equal(commands.length,count+1);
    return commands.at(-1);
  };
  await page.addInitScript(() => localStorage.setItem('image-prompt-library.gallery-display.v1', JSON.stringify({skin:'darkroom'})));
  await open();
  await button('Zoom in').click();
  await button('Zoom in').click();
  // Enter by Tab. Firefox can keep programmatic focus in pointer mode.
  await canvas.press('Shift+Tab');
  await page.keyboard.press('Tab');
  assert.ok(await editor.locator('.image-edit-window').evaluate(el => {
    const ring = getComputedStyle(el);
    return el.querySelector('canvas:focus-visible') && ring.outlineStyle === 'solid' && ring.outlineWidth === '2px';
  }), 'The keyboard focus ring stays on the viewport when the canvas is cropped');
  // At 2x the canvas is clipped. The original normalized coordinates still
  // describe what the user clicked, even after a pan.
  await button('Pan image').click();
  const left = (await canvas.boundingBox()).x;
  const center = await at(.5,.5);
  await page.mouse.move(...center); await page.mouse.down();
  await page.mouse.move(center[0]-48,center[1],{steps:6}); await page.mouse.up();
  await page.waitForFunction(x => document.querySelector('.image-edit-frame canvas')?.getBoundingClientRect().x < x-25, left);
  assert.equal(await pins.count(),0);
  await button('Pan image').click();
  await page.touchscreen.tap(...await at(.56,.52));
  // Browser chrome can move without an IME. Simulate just the visual viewport
  // so the layout viewport and the pin's normalized coordinates stay fixed.
  const changeViewport = async (height, top = 0) => page.evaluate(async ([height, top]) => {
    const v = window.visualViewport;
    if (height) {
      Object.defineProperty(v, 'height', { value: height, configurable: true });
      Object.defineProperty(v, 'offsetTop', { value: top, configurable: true });
    } else {
      delete v.height;
      delete v.offsetTop;
    }
    v.dispatchEvent(new Event('resize'));
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  }, [height, top]);
  await editor.locator('.image-edit-composer.docked').waitFor();
  assert.ok(await editor.locator('.image-edit-guidance .image-edit-help').isHidden(),
    'Do not leave the tap instruction partly visible behind a docked note');
  const longNote = 'Keep the shaded edge.\n'.repeat(9);
  await text.fill(longNote);
  try {
    await editor.evaluate(el => el.style.setProperty('--gallery-safe', '34px'));
    await changeViewport(814);
    await changeViewport();
    assert.ok(await editor.locator('.image-edit-toolbar').isVisible(), 'A small resize must not hide the tools');
    assert.ok(await button('Done').evaluate(el => el.getBoundingClientRect().bottom <= innerHeight - 34),
      'Done sits above the home indicator when the keyboard is closed');
    assert.ok(await editor.getByText('2 AI requests', { exact: true }).isVisible(),
      'The docked pin composer keeps the request count visible');
    assert.ok(await editor.evaluate(el => {
      const apply = el.querySelector('.image-edit-apply');
      const note = el.querySelector('.image-edit-composer');
      return getComputedStyle(apply).visibility === 'hidden' ||
        apply.getBoundingClientRect().bottom <= note.getBoundingClientRect().top;
    }), 'A long note never leaves Apply partially exposed');
    await changeViewport(114, 76);
    await editor.locator('.image-edit-toolbar').waitFor({state:'hidden'});
    assert.ok(await button('Done').evaluate(el => {
      const v = window.visualViewport, r = el.getBoundingClientRect();
      return r.top >= v.offsetTop && r.bottom <= v.offsetTop + v.height;
    }), 'Done remains above a tall keyboard');
    assert.equal(await text.inputValue(), longNote);
  } finally {
    await editor.evaluate(el => el.style.removeProperty('--gallery-safe'));
    await changeViewport();
  }
  await editor.locator('.image-edit-toolbar').waitFor();
  await note('Remove the first spot');
  await button('Apply').waitFor();
  await editor.locator('.image-edit-guidance .image-edit-help').waitFor();
  assert.ok(await editor.getByText(/Object edits use two AI requests/).isVisible());
  const badge = await pins.first().boundingBox();
  const [px,py] = await at(.56,.52);
  assert.ok(Math.abs(badge.width-25)<2 && Math.abs(badge.x+badge.width/2-px)<2 && Math.abs(badge.y+badge.height/2-py)<2);
  const idleShadow = await pins.first().evaluate(el => getComputedStyle(el).boxShadow);
  await pins.first().click();
  assert.notEqual(await pins.first().evaluate(el => getComputedStyle(el).boxShadow), idleShadow, 'Active note has an extra ring');
  await text.press('Tab');
  assert.ok(await editor.locator('.image-edit-delete').evaluate(el =>
    el.matches(':focus-visible') && getComputedStyle(el).color === 'rgb(255, 165, 152)'), 'Darkroom note delete focus');
  await button('Move note').click();
  await page.mouse.click(...await at(.53,.58));
  assert.equal(await text.inputValue(),'Remove the first spot');
  await button('Draw instead').click();
  await canvas.press('Space');
  assert(await button('Apply').isDisabled(), 'An unfinished keyboard mark must not submit the original note');
  await canvas.press('Escape');
  await pins.first().click();
  assert.equal(await text.inputValue(), 'Remove the first spot');
  await button('Draw instead').click();
  await stroke([.51,.53],[.58,.59]);
  assert.equal(await text.inputValue(),'Remove the first spot');
  await note('Remove the marked spot');
  assert.equal(await pins.count(),1);
  await button('Fit image').click();
  await button('Note').click();
  await page.mouse.click(...await at(.82,.27)); await note('Remove the second spot');
  await pins.first().click(); await note('Remove the first mark only');
  await button('Undo note').click(); assert.equal(await pins.count(),1);
  await pins.first().click(); assert.equal(await text.inputValue(),'Remove the first mark only');
  await text.press('Escape');
  await page.mouse.click(...await at(.21,.31));
  await text.fill('  ');
  await text.press('Escape');
  assert.equal(await pins.count(),1);
  assert(await button('Redo note').isEnabled(), 'Abandoning an empty note must preserve redo');
  await button('Redo note').click(); assert.equal(await pins.count(),2);
  await button('Undo note').click();
  await pins.first().click(); await note('Remove only this small area');
  assert(await button('Redo note').isDisabled());
  await button('Mark').click();
  const brush = editor.getByRole('slider',{name:'Brush size'});
  await brush.press('End'); // Must only set the next radius.
  const mark = (await apply()).parameters.image_edit.notes[0];
  assert.equal(mark.kind,'mark'); assert.equal(mark.radius,.005);
  assert.equal(mark.text,'Remove only this small area');
  assert.ok(Math.abs(mark.points[0][0]-.51)<.008 && Math.abs(mark.points[0][1]-.53)<.008);
  await button('Erase').click();
  const versionBeforeHold = await image.getAttribute('src');
  await page.mouse.move(...await at(.35,.44));
  await page.mouse.down();
  await page.mouse.move(...await at(.45,.44));
  await page.waitForFunction(() => {
    const canvas = document.querySelector('.image-edit-frame canvas');
    return canvas.getContext('2d').getImageData(canvas.width*.4,canvas.height*.44,1,1).data[3] > 0;
  });
  // A second input cannot save the previous result or navigate away from
  // a live preview. Cancelling must immediately restore both actions.
  for (const selector of ['.image-edit-save','.image-edit-attach','.image-edit-versions button:first-child']) {
    assert(await editor.locator(selector).evaluate(el => el.disabled || !!el.closest('[inert]')),selector+' must be blocked while drawing');
  }
  await page.keyboard.press('Escape');
  await page.mouse.up();
  assert.equal(await image.getAttribute('src'),versionBeforeHold);
  assert(await button('Undo').isDisabled());
  assert(await button('Save as new').isEnabled());
  assert(await button('Original').isEnabled());
  assert.equal(commands.length,1);
  await stroke([.26,.4],[.41,.5]);
  await button('Undo').click(); assert(await button('Redo').isEnabled());
  await button('Original').click();
  assert(await button('Redo').isDisabled(), 'Undo history cannot move a stroke to another revision');

  await open(); await button('Image').click();
  await button('Zoom in').click(); await button('Zoom in').click();
  await button('Pan image').click();
  const top = (await image.boundingBox()).y;
  await button('Pan image').press('ArrowDown');
  await page.waitForFunction(y => document.querySelector('.image-edit-frame img')?.getBoundingClientRect().y < y, top);
  await button('Fit image').click();
  const ratio = editor.getByRole('combobox',{name:'Aspect ratio'});
  await ratio.selectOption('16:9');
  await editor.locator('.image-edit-whole textarea').fill('Remove stray marks');
  await button('Protect areas').click();
  await canvas.focus();
  await canvas.press('Space');
  assert(await button('Apply').isDisabled());
  await canvas.press('Shift+ArrowDown'); await canvas.press('Shift+ArrowRight');
  await canvas.press('Escape');
  assert(await button('Apply').isEnabled());
  await canvas.press('Space'); await canvas.press('Shift+ArrowUp');
  assert(await button('Redo').isDisabled());
  await canvas.press('Control+y');
  assert(await button('Apply').isDisabled(), 'Redo cannot discard a pending protection corner');
  await canvas.press('Shift+ArrowRight'); await canvas.press('Space');
  assert(await button('Apply').isEnabled()); assert(await ratio.isDisabled());
  await button('Undo').click();
  assert(await ratio.isEnabled());
  await stroke([.72,.57],[.55,.29]);
  assert.equal(await ratio.inputValue(),'auto'); assert(await ratio.isDisabled());
  await button('Undo').click();
  assert.equal(await ratio.inputValue(),'16:9'); assert(await ratio.isEnabled());
  await button('Redo').click();
  await button('Brush').click(); await stroke([.15,.17],[.23,.31]);
  await button('Protect areas').click();
  assert(await ratio.isDisabled(),'Hiding the overlay must keep protection');
  const whole = (await apply()).parameters;
  assert.equal(whole.requested_aspect_ratio,'auto'); assert.equal(whole.aspect_ratio_prompt_injection,false);
  const areas = whole.image_edit.protect;
  assert.equal(areas.length,2); assert.equal(areas[0].shape,'box'); assert.equal(areas[0].points.length,2);
  assert(areas[0].points[0][0] > areas[0].points[1][0]); assert(areas[1].points.length>2);
  const result = await image.getAttribute('src');
  // Discard component state. Only the stored job can restore this draft.
  await page.goto(url);
  await page.getByRole('button',{name:'Work queue',exact:true}).click();
  await page.locator('.generation-queue-result-main').filter({has:page.locator('img[data-queue-src='+JSON.stringify(result)+']')}).click();
  await page.getByRole('button',{name:'Reopen edit',exact:true}).first().click();
  await image.evaluate(i=>i.decode());
  assert.equal(await editor.locator('.image-edit-whole textarea').inputValue(),'Remove stray marks');
  assert(await button('Undo').isEnabled());
  assert.equal(commands.length,2,'Reopening must not send an edit');
  assert.deepEqual((await apply()).parameters.image_edit,whole.image_edit);
  await open(); await button('Erase').click();
  assert(await button('Subtract from selection').isDisabled());
  await stroke([.3,.4],[.65,.4]);
  await button('Subtract from selection').click();
  await stroke([.47,.26],[.47,.5]);
  const waitMask = (x, y, painted) => page.waitForFunction(([px,py,expected]) => {
    const c = document.querySelector('.image-edit-frame canvas');
    const alpha = c.getContext('2d').getImageData(Math.round(px*c.width),Math.round(py*c.height),1,1).data[3];
    return (alpha > 120) === expected;
  }, [x,y,painted]);
  await waitMask(.35,.4,true);
  await waitMask(.47,.4,false);
  await button('Undo').click();
  await waitMask(.47,.4,true);
  await button('Redo').click();
  await waitMask(.47,.4,false);
  await button('Zoom in').click();
  await button('Zoom in').click();
  await waitMask(.35,.4,true);
  await waitMask(.47,.4,false);
  const erase = (await apply()).parameters.image_edit;
  assert.equal(erase.strokes.length,2);
  assert.equal(erase.strokes[1].action,'subtract');
  await open();
  await page.mouse.click(...await at(.64,.31));
  await note('unanchored test boundary');
  await button('Apply').click();
  await editor.getByRole('alert').waitFor();
  const sent = commands.length;
  await button('Draw instead').click();
  await canvas.press('Space');
  await canvas.press('Shift+ArrowRight'); await canvas.press('Space');
  assert(await button('Redo note').isDisabled());
  await canvas.press('Control+Shift+z');
  await canvas.press('Shift+ArrowDown'); await canvas.press('Space');
  await canvas.press('Control+y');
  await canvas.press('Enter');
  assert(await text.isVisible(), 'Disabled Redo shortcuts must keep unfinished keyboard marks');
  assert.equal(await text.inputValue(),'unanchored test boundary');
  assert.equal(await pins.count(),1);
  assert.equal(commands.length,sent);
  await note('Remove the marked area');
  const restored = (await apply()).parameters.image_edit.notes[0];
  assert.equal(restored.kind,'mark');
  assert.equal(restored.points.length,3);

  // Dropping the last pin used to hide the two-request notice on pointerdown,
  // recentering the dialog and clipping the next point at the top edge.
  await page.setViewportSize({width:900,height:934});
  await open();
  await page.mouse.click(...await at(.64,.24));
  await note('Remove this small object');
  await pins.first().click();
  await button('Draw instead').click();
  const beforeDrag = await canvas.boundingBox();
  const stable = async () => {
    await page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));
    assert.deepEqual(await canvas.boundingBox(),beforeDrag,'The target must stay under the pointer for the entire stroke');
  };
  await page.mouse.move(...await at(.19,.007));
  await page.mouse.down();
  await stable();
  await page.mouse.move(...await at(.29,.007));
  await stable();
  await page.mouse.move(...await at(.29,.099));
  await page.mouse.move(...await at(.19,.099));
  await page.mouse.up();
  assert.equal(await text.inputValue(),'Remove this small object');
  await button('Done').click();
  const outlined = (await apply()).parameters.image_edit.notes[0];
  assert.equal(outlined.kind,'mark');
  assert.ok(outlined.points.some(([x,y])=>Math.abs(x-.29)<.004 && Math.abs(y-.099)<.004));
  assert.ok(outlined.points.some(([x,y])=>Math.abs(x-.19)<.004 && Math.abs(y-.099)<.004));

  await open();
  await button('Erase').click();
  const provider = editor.locator('.image-edit-provider');
  await provider.selectOption('gpt-image-2.6-flare');
  const setup = page.locator('dialog.image-api-dialog[open]');
  await setup.waitFor();
  await page.keyboard.press('Escape');
  await setup.waitFor({state:'hidden'});
  const configure = button('Set up OpenAI API');
  assert(await configure.isEnabled());
  const sentBeforeHold = commands.length;
  await page.mouse.move(...await at(.43,.41));
  await page.mouse.down();
  await page.mouse.move(...await at(.55,.46));
  assert(await configure.isDisabled(), 'An unfinished stroke must not open API setup');
  await page.keyboard.press('Escape');
  await page.mouse.up();
  assert(await configure.isEnabled());
  assert(await button('Undo').isDisabled());
  assert.equal(commands.length,sentBeforeHold);
  assert.deepEqual(pageErrors,[]);
  console.log('Zoom, pan, retarget, undo, brush width, protection and native editor recovery passed');
}, { viewport:{width:390,height:844}, hasTouch:true, timeout:12000 }).catch(e=>{console.error(e);process.exitCode=1;});
