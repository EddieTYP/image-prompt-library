// Exercise touch, keyboard and version recovery against the same local fixture as the gallery.
const assert = require('node:assert/strict');
const path = require('node:path');
const { withLibrary } = require('./browser-fixture.cjs');

withLibrary(
  async ({ page, url, pageErrors: errors }) => {
    const capture=n=>process.env.EDITOR_SCREENSHOTS && page.screenshot({path:path.join(process.env.EDITOR_SCREENSHOTS,n+'.png')});
    await require('./generated-result-editor.cjs')({page,url,capture});
    assert.deepEqual(errors,[]);
    if(process.argv.includes('--generated-only'))return;
    const editor=page.locator('.image-edit-panel'),btn=name=>editor.getByRole('button',{name,exact:true}),im=editor.locator('.image-edit-frame img'),canvas=editor.locator('canvas');
    // A save refreshes both the gallery and its filter metadata. Verify that
    // refresh before a hard navigation cancels the pending requests in WebKit.
    const saveAndRefresh = async button => {
      const refreshed = ['clusters','tags','gallery'].map(async kind => {
        const response = await page.waitForResponse(r => {
          if (r.request().method() !== 'GET') return false;
          const {pathname,searchParams} = new URL(r.url());
          if (kind === 'clusters' || kind === 'tags') return pathname === '/api/'+kind;
          return pathname === '/api/items' && searchParams.get('limit') !== '1';
        });
        assert.ok(response.ok(),kind+' refresh failed');
        return response.json();
      });
      await button.click();
      const [,,gallery] = await Promise.all(refreshed);
      const stored = await (await page.request.get(url+'/api/items?limit=1')).json();
      assert.equal(gallery.total, stored.total);
      await page.waitForFunction(n => document.querySelector('.filter-pill-grid button b')?.textContent === String(n), stored.total);
    };
    const open=async title=>{await page.goto(url);await page.getByRole('button',{name:title,exact:true}).click();await page.getByRole('button',{name:'Edit image',exact:true}).last().click();await im.evaluate(el=>el.decode())};
    await open('Canvas control');
    const qualitySelect=editor.getByRole('combobox',{name:'Quality preference'});
    const preferenceLabel=editor.locator('.image-edit-quality span');
    assert.equal(await preferenceLabel.innerText(),'Quality preference');
    assert.ok((await preferenceLabel.boundingBox()).width>60);
    assert.equal(await qualitySelect.inputValue(),'auto');
    await page.setViewportSize({width:1280,height:900});
    const bar=editor.locator('.image-edit-toolbar'),stage=editor.locator('.image-edit-stage'),grip=bar.locator('.image-edit-grip');
    const box=async l=>{const r=await l.boundingBox();assert.ok(r);return r};
    const contained=(a,b)=>a.x>=b.x-1&&a.y>=b.y-1&&a.x+a.width<=b.x+b.width+1&&a.y+a.height<=b.y+b.height+1;
    await page.evaluate(() => document.fonts.ready);
    await page.waitForFunction(() => {
      const area = document.querySelector('.image-edit-stage').getBoundingClientRect();
      const bar = document.querySelector('.image-edit-toolbar').getBoundingClientRect();
      return area.width > 500 && bar.bottom <= area.bottom + 1 && area.bottom - bar.bottom < 40;
    });
    const dock=await box(bar),area=await box(stage);assert.ok(contained(dock,area));assert.ok(area.y+area.height-dock.y-dock.height<40);
    await btn('Erase').click();
    const boundary = await box(canvas);
    const brush = editor.locator('.image-edit-brush');
    await page.mouse.move(boundary.x + boundary.width * .31, boundary.y + boundary.height * .56);
    await brush.waitFor({timeout:3000});
    const ring = await box(brush);
    assert.ok(Math.abs(ring.x+ring.width/2-boundary.x-boundary.width*.31)<2);
    assert.ok(Math.abs(ring.y+ring.height/2-boundary.y-boundary.height*.56)<2);
    // The server includes both endpoints of a diameter (2r + 1 source pixels).
    assert.ok(Math.abs(ring.width-21*boundary.height/240)<1);
    assert.ok(await btn('Undo').isDisabled(), 'hover must not mark the image');
    await canvas.focus();await canvas.press(']');
    const radius = editor.getByRole('slider',{name:'Brush size'});
    assert.equal(Number(await radius.inputValue()),.045);
    await canvas.press('[');
    assert.equal(Number(await radius.inputValue()),.04);
    const dragFrom = async () => {
      await page.mouse.move(boundary.x + boundary.width * .18, boundary.y + boundary.height * .22);
      await page.mouse.down();
    };
    const interrupt = async () => {
      await canvas.evaluate(el => el.addEventListener('pointerdown', down => {
        el.dataset.testPointer = String(down.pointerId);
      }, { once: true }));
      await dragFrom();
      await page.mouse.move(boundary.x + boundary.width * .3, boundary.y + boundary.height * .15);
      await canvas.evaluate(el => el.dispatchEvent(new PointerEvent('pointercancel', {
        pointerId: Number(el.dataset.testPointer), isPrimary: true, bubbles: true,
      })));
      await page.mouse.up();
    };
    await dragFrom();
    await page.mouse.move(boundary.x + boundary.width * .18, boundary.y - 10);
    await page.mouse.move(boundary.x + boundary.width * .8, boundary.y - 10, {steps:8});
    await page.mouse.up();
    // WebKit can dispatch pointerup just before React presents the stroke.
    await page.waitForFunction(() => {
      const el=document.querySelector('.image-edit-frame canvas');
      return el.getContext('2d').getImageData(el.width*.18,1,1,1).data[3]>0;
    });
    const border = await canvas.evaluate(el => [.18,.6].map(x =>
      el.getContext('2d').getImageData(el.width*x, 1, 1, 1).data[3]));
    assert.ok(border[0] > 0 && border[1] === 0, 'Erase must stop at the first boundary crossing');
    await canvas.press('Control+z');
    assert.ok(await btn('Undo').isDisabled());
    await canvas.press('Control+Shift+z');
    assert.ok(await btn('Undo').isEnabled());
    await btn('Undo').click();
    await dragFrom();await page.keyboard.press('Escape');await page.mouse.up();
    assert.ok(await btn('Undo').isDisabled());
    assert.ok(await btn('Redo').isEnabled());
    await interrupt();
    assert.ok(await btn('Undo').isDisabled(), 'Interrupted eraser must leave no draft');
    assert.ok(await btn('Redo').isEnabled(), 'Interruption must preserve redo');
    await btn('Mark').click();
    await interrupt();
    assert.equal(await editor.locator('.image-edit-pin').count(),0,'Interrupted mark must leave no note');
    await btn('Image').click();await btn('Size').hover();const menu=editor.locator('.image-edit-size-menu');await menu.waitFor();
    assert.equal(await btn('Image').getAttribute('aria-pressed'),'true','hover is inspection only');
    assert.ok(contained(await box(menu),{x:0,y:0,width:1280,height:900}));
    await btn('Size').focus();await page.keyboard.press('Escape');await menu.waitFor({state:'hidden'});
    await btn('Size').press('ArrowUp');
    await menu.locator('button:last-of-type:focus').waitFor({timeout:2000});
    await page.keyboard.press('ArrowDown');
    await menu.locator('button:first-of-type:focus').waitFor({timeout:2000});
    await page.keyboard.press('Escape');
    const g=await box(grip);await page.mouse.move(g.x+g.width/2,g.y+g.height/2);await page.mouse.down();await page.mouse.move(g.x+g.width/2-100,area.y+28,{steps:9});await page.mouse.up();
    await page.waitForFunction(y => document.querySelector('.image-edit-toolbar').getBoundingClientRect().y < y - 60, dock.y);
    const moved=await box(bar);assert.ok(contained(moved,area));assert.ok(moved.y<dock.y-60);
    await btn('Size').click();await menu.waitFor();await btn('1:1').focus();await page.keyboard.press('Escape');
    await page.setViewportSize({width:390,height:844});await open('Canvas control');await btn('Note').click();
    for(let i=0;i<16&&!await canvas.evaluate(c=>c===document.activeElement);i++)await page.keyboard.press('Tab');
    assert.ok(await canvas.evaluate(c=>c===document.activeElement && c.matches(':focus-visible')));
    await page.keyboard.press('Shift+ArrowRight');
    await page.waitForFunction(()=>{const c=document.querySelector('.image-edit-panel canvas');return c.getContext('2d').getImageData(Math.round(.52*c.width),c.height/2,1,1).data[3]>0});
    await capture('keyboard-phone');
    const dark=await canvas.evaluate(c=>{
      const data=c.getContext('2d').getImageData(Math.round(.52*c.width)-10,c.height/2-10,21,21).data;
      return data.some((v,i)=>i%4===0 && v<100 && data[i+3]>140);
    });
    assert.ok(dark,'keyboard target needs a visible stroke against a white photograph');
    for(let i=0;i<15;i++)await page.keyboard.press('Shift+ArrowDown');
    const help=await editor.locator('.image-edit-keyhelp').boundingBox(), frame=await canvas.boundingBox();
    assert.ok(help && (help.y>=frame.y+frame.height-1 || help.x>=frame.x+frame.width-1 || help.y+help.height<=frame.y+1),'keyboard guidance must not cover any image target');
    await capture('keyboard-bottom-phone');
    const fresh=async action=>{
      const prev=await im.getAttribute('src');
      await action();
      await page.waitForFunction(s=>{const el=document.querySelector('.image-edit-frame img');return el?.getAttribute('src')!==s && el?.complete && el.naturalWidth},prev);
      await im.evaluate(el=>el.decode());
    };
    const size=()=>im.evaluate(el=>[el.naturalWidth,el.naturalHeight]);
    const pixels=()=>im.evaluate(el=>{
      const c=document.createElement('canvas');c.width=el.naturalWidth;c.height=el.naturalHeight;
      const ctx=c.getContext('2d');ctx.drawImage(el,0,0);
      return [ctx.getImageData(2,2,1,1).data[3],ctx.getImageData(c.width/2,c.height/2,1,1).data[3]];
    });
    const requests=[];
    page.on('request',r=>{if(r.method()==='POST'&&r.url().endsWith('/api/generation-jobs'))requests.push({key:r.headers()['idempotency-key'],body:r.postDataJSON()})});
    const input=editor.locator('.image-edit-note textarea'),pins=editor.locator('.image-edit-pin');
    await page.keyboard.press('Space');await input.fill('unsaved note');
    await input.dispatchEvent('keydown',{key:'Escape',code:'Escape',isComposing:true,keyCode:229,bubbles:true});
    assert.equal(await input.isVisible(),true,'IME candidate dismissal must not dismiss the editor');
    await input.press('Escape');assert.equal(await input.count(),0);await pins.first().click();assert.equal(await input.inputValue(),'unsaved note');
    await input.press('Escape');
    const markBox=await canvas.boundingBox(), anchor=await pins.first().boundingBox();
    // 18 CSS pixels is just outside the visible button, inside the former
    // invisible 22px radius. This must add a distinct neighbouring object.
    await canvas.tap({position:{x:Math.round(anchor.x+anchor.width/2-markBox.x+18),y:Math.round(anchor.y+anchor.height/2-markBox.y)}});
    await pins.nth(1).waitFor({timeout:3500});
    assert.equal(await input.inputValue(),'');
    await input.fill('nearby target');
    await input.press('Escape');
    await pins.first().click();
    assert.equal(await input.inputValue(),'unsaved note');
    await pins.nth(1).click();
    assert.equal(await input.inputValue(),'nearby target');
    await btn('Delete').click();
    assert.equal(await pins.count(),1);
    await canvas.tap({position:{x:33,y:34}});
    // A compatibility mouse press after touch must not close the new note.
    await pins.nth(1).waitFor();
    await input.waitFor();
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    assert.ok(await input.evaluate(note => note === document.activeElement));
    assert.equal(await pins.count(),2);
    await pins.first().click();assert.equal(await input.inputValue(),'unsaved note');
    assert.equal(await pins.count(),1,'leaving a new empty pin must remove it');
    await input.press('Escape');await canvas.tap({position:{x:33,y:34}});
    await input.fill('　 ');await input.press('Escape');
    assert.equal(await pins.count(),1,'whitespace alone is not a note');
    await canvas.tap({position:{x:33,y:34}});
    await input.dispatchEvent('compositionstart',{data:''});
    await input.dispatchEvent('keydown',{key:'Escape',code:'Escape',isComposing:true,keyCode:229,bubbles:true});
    assert.equal(await pins.count(),2);assert.ok(await input.isVisible());
    await input.fill('橙色');await input.dispatchEvent('compositionend',{data:'橙色'});
    await pins.first().click();await pins.nth(1).click();assert.equal(await input.inputValue(),'橙色');
    await input.fill('');await btn('Image').click();assert.equal(await pins.count(),0);
    await btn('Note').click();assert.equal(await pins.count(),1);await pins.first().click();
    await btn('Size').click();await btn('1:1').click();await editor.getByRole('button',{name:/Return.*Note/}).click();
    assert.ok(await btn('Apply').isEnabled(),'a preset cannot leave two incompatible drafts');
    await btn('Whole image').count().then(async count=>{if(count)await btn('Whole image').click();else await btn('Image').click()});
    assert.equal(await btn('Apply').isDisabled(),true);
    await editor.getByRole('button',{name:/Return.*Note/}).click();
    await btn('Close').click();await page.getByRole('button',{name:'Keep editing'}).click();
    await pins.first().click();assert.equal(await input.inputValue(),'unsaved note');await input.press('Escape');
    // Touch adds a second object; keyboard adds vertices to one mark, not new notes.
    await canvas.scrollIntoViewIfNeeded();
    await canvas.tap({position:{x:33,y:34}});
    await editor.locator('.image-edit-note textarea').fill('second object');
    assert.equal(await pins.count(),2);assert.ok(await btn('Apply 2 edits').isEnabled());await input.press('Escape');
    await btn('Mark').click();await canvas.focus();
    for(const key of ['Space','ArrowRight','Space','ArrowDown','Space','Enter'])await page.keyboard.press(key);
    await editor.locator('.image-edit-note textarea').fill('within the mark');
    assert.equal(await pins.count(),3);
    await capture('mixed-phone');
    await input.press('Escape');await pins.first().click();await btn('Delete').click();await pins.first().click();
    assert.equal(await editor.locator('.image-edit-note textarea').inputValue(),'second object');
    assert.equal(await pins.count(),2);await input.press('Escape');
    await editor.locator('.image-edit-notes button').click();await btn('Size').click();await btn('Custom dimensions').click();
    const width=editor.getByLabel('Width (px)'),height=editor.getByLabel('Height (px)');
    assert.equal(await qualitySelect.count(),0);
    await width.fill('9000');assert.equal(await btn('Apply').isDisabled(),true);
    await capture('resize-invalid');await width.fill('160');assert.equal(await height.inputValue(),'120');
    // Let the real backend accept a local resize, but lose the acknowledgement.
    let realJob;
    await page.route('**/api/generation-jobs',async route=>{
      if(route.request().method()!=='POST')return route.fallback();
      const response=await route.fetch();assert.ok(response.ok());realJob=(await response.json()).id;
      await route.abort('failed');
    },{times:1});
    await btn('Apply').click();await btn('Check submission').waitFor();await capture('lost-response');
    assert.ok(realJob);
    let failures=0;
    // Local resize may finish before the retry. Replay its queued acknowledgement
    // for the same actual job to exercise the polling failure path deterministically.
    await page.route('**/api/generation-jobs',async route=>{
      if(route.request().method()!=='POST')return route.fallback();
      const response=await route.fetch(), job=await response.json();
      assert.equal(job.id,realJob);
      await route.fulfill({response,json:{...job,status:'queued',result_path:null}});
    },{times:1});
    await page.route('**/api/generation-jobs/'+realJob,async route=>{
      if(failures++<3) await route.abort('failed'); else await route.fallback();
    });
    await btn('Check submission').click();await btn('Reconnect').waitFor({timeout:20000});
    assert.equal(failures,3);await capture('reconnect');
    await fresh(()=>btn('Reconnect').click());
    assert.deepEqual(await size(),[160,120]);assert.deepEqual(await pixels(),[0,255]);
    assert.equal(await editor.locator('.generation-result-quality').innerText(),'Local processing · 160 × 120 px');
    assert.equal(requests.length,2);assert.ok(requests[0].key);assert.equal(requests[0].key,requests[1].key);
    const firstPath=await im.getAttribute('src');
    const compare=btn('Compare');
    await compare.click();
    const proof=editor.locator('dialog.edit-comparison[open]'),split=proof.getByRole('slider');
    await split.waitFor();
    assert.equal(await proof.locator('img').count(),2);
    assert.notEqual(await proof.locator('img').first().getAttribute('src'),firstPath);
    assert.equal(await proof.locator('img').last().getAttribute('src'),firstPath);
    assert.equal(await split.inputValue(),'50');
    await split.press('ArrowRight');
    assert.equal(await split.inputValue(),'51');
    await proof.getByRole('button',{name:'Dark background'}).click();
    assert.equal(await proof.locator('.edit-comparison-stage').getAttribute('data-surface'),'dark');
    const rangeArea=await split.boundingBox();
    await split.tap({position:{x:Math.round(rangeArea.width*.25),y:Math.round(rangeArea.height*.25)}});
    assert.ok(Math.abs(Number(await split.inputValue())-25)<=2);
    await capture('compare-mobile');
    await split.press('Escape');
    await proof.waitFor({state:'hidden'});
    await page.waitForFunction(()=>document.activeElement?.classList.contains('image-edit-compare'));
    assert.equal(await im.getAttribute('src'),firstPath);
    assert.equal(requests.length,2,'comparison must not start any jobs');
    await editor.getByLabel('Keep proportions').uncheck();await width.fill('71');await height.fill('109');
    let resume, observe;
    const paused=new Promise(resolve=>{resume=resolve});
    const started=new Promise(resolve=>{observe=resolve});
    await page.route('**/api/generation-jobs',async route=>{
      if(route.request().method()!=='POST')return route.fallback();
      observe();await paused;await route.continue();
    },{times:1});
    const changed=fresh(()=>btn('Apply').dblclick());
    await started;
    try {
      assert.ok(await compare.isDisabled(),'cannot start comparing a version about to be replaced');
    } finally {resume()}
    await changed;assert.deepEqual(await size(),[71,109]);assert.equal(requests.length,3);
    await page.setViewportSize({width:1440,height:760});
    await compare.click();await split.waitFor();
    const space=await proof.locator('.edit-comparison-space').boundingBox();
    const pair=await split.boundingBox();
    assert.ok(pair.width<space.width-50 && Math.abs(pair.width/pair.height-4/3)<.01,
      'do not include letterboxing beyond the wider picture');
    const fits=await proof.locator('img').evaluateAll(imgs=>imgs.map(i=>[i.naturalWidth,i.naturalHeight,getComputedStyle(i).objectFit]));
    assert.deepEqual(fits,[[320,240,'contain'],[71,109,'contain']]);
    await split.press('End');assert.equal(await split.getAttribute('aria-valuetext'),'100%');
    await split.press('Home');assert.equal(await split.inputValue(),'0');
    await proof.getByRole('button',{name:'Light background'}).click();
    await proof.getByRole('button',{name:'Close comparison'}).click();
    await proof.waitFor({state:'hidden'});
    await page.setViewportSize({width:390,height:844});
    // Record the first frame of the switch, even when WebKit uses a cached
    // image and the new dimensions are ready by the next automation command.
    await im.evaluate(image=>{
      const observer=new MutationObserver(()=>{
        observer.disconnect();
        const fields=document.querySelectorAll('.image-edit-size input');
        window.resizeDuringSwitch=Array.from(fields,field=>[field.value,field.matches(':disabled')]);
      });
      observer.observe(image,{attributes:true,attributeFilter:['src']});
    });
    await fresh(()=>btn('Version 1').click());assert.equal(await im.getAttribute('src'),firstPath);
    assert.deepEqual(await page.evaluate(()=>window.resizeDuringSwitch),[['',true],['',true]],
      'old dimensions must not remain editable while a different revision loads');
    await page.waitForFunction(()=>document.querySelector('.image-edit-size input:enabled'));
    assert.deepEqual([await width.inputValue(),await height.inputValue()],['160','120']);
    // Branch from the selected version, not the newer revision we stepped away from.
    await width.fill('130');await btn('Apply').focus();await fresh(()=>page.keyboard.press('Enter'));assert.deepEqual(await size(),[130,120]);
    await page.waitForFunction(()=>document.activeElement?.matches('.image-edit-save,.image-edit-versions button[aria-pressed=true]'));
    assert.ok(requests.at(-1).body.parameters.input_images[0].result_path && firstPath.includes(requests.at(-1).body.parameters.input_images[0].result_path));
    await fresh(()=>btn('Version 1').click());assert.equal(await im.getAttribute('src'),firstPath);
    const count=requests.length;
    await saveAndRefresh(btn('Save as new'));await btn('Saved').waitFor();
    assert.equal(requests.length,count);
    await open('Canvas control · Edited');assert.deepEqual(await size(),[160,120]);assert.deepEqual(await pixels(),[0,255]);
    await open('Canvas control');assert.deepEqual(await size(),[320,240]);
    const beforeAttach = (await (await page.request.get(url+'/api/items')).json()).items;
    const originalItem = beforeAttach.find(item=>item.title==='Canvas control');
    const originalRecord = await (await page.request.get(url+'/api/items/'+originalItem.id)).json();
    await btn('Size').click();await btn('Custom dimensions').click();
    await width.fill('135');await fresh(()=>btn('Apply').click());
    assert.deepEqual(await size(),[135,101]);
    await saveAndRefresh(btn('Add to original as a new result'));await btn('Saved').waitFor();
    const attachedRecord = await (await page.request.get(url+'/api/items/'+originalItem.id)).json();
    assert.equal(attachedRecord.images.length,2);
    assert.deepEqual(attachedRecord.images[0].original_path,originalRecord.images[0].original_path);
    assert.deepEqual(attachedRecord.prompts,originalRecord.prompts);
    assert.equal(attachedRecord.images[1].role,'result_image');
    assert.equal(attachedRecord.images[1].width,135);
    assert.equal((await (await page.request.get(url+'/api/items')).json()).items.length,beforeAttach.length);

    // After leaving the editor, a completed revision can still be attached
    // without submitting a second edit or changing the source prompt.
    await open('Canvas control');
    await btn('Size').click();await btn('Custom dimensions').click();
    await width.fill('146');await fresh(()=>btn('Apply').click());
    const pendingPath=await im.getAttribute('src');
    const studio=page.locator('.generation-panel:visible');
    const reopenEdit=async()=>{
      await page.goto(url);
      await page.getByRole('button',{name:'Work queue',exact:true}).click();
      const card=page.locator('.generation-queue-result-main').filter({has:page.locator('img[data-queue-src='+JSON.stringify(pendingPath)+']')});
      await card.click();
      await studio.getByText(/Local processing · 146 ×/).waitFor();
    };
    await reopenEdit();
    await studio.getByRole('button',{name:'Edit from this prompt'}).click();
    await studio.locator('.generation-quality-trigger').getByText('Auto',{exact:true}).waitFor();
    await reopenEdit();
    await studio.locator('.generation-secondary-actions summary').click();
    const attached=page.waitForResponse(r=>r.url().endsWith('/accept-into-item') && r.request().method()==='POST');
    await saveAndRefresh(studio.getByRole('button',{name:'Attach to current item'}));
    assert.equal((await attached).status(),200);
    const savedFromQueue=await (await page.request.get(url+'/api/items/'+originalItem.id)).json();
    assert.deepEqual(savedFromQueue.images.map(image=>image.width),[320,135,146]);
    assert.deepEqual(savedFromQueue.prompts,originalRecord.prompts);
    console.log('Recovered edit: Work queue → Auto settings → attach to original without re-editing');
    // A failed reload must not mark the old gallery total as current.
    await open('Canvas control · Edited');
    await btn('Size').click();await btn('Custom dimensions').click();
    await width.fill('128');await fresh(()=>btn('Apply').click());
    const totalBefore = (await (await page.request.get(url+'/api/items?limit=1')).json()).total;
    const listRequest = u => u.pathname === '/api/items' && u.searchParams.get('limit') !== '1';
    await page.route(listRequest, route => route.fulfill({ status: 503, json: { detail: 'Refresh unavailable' } }), { times: 1 });
    const recount = page.waitForResponse(r => {
      const u = new URL(r.url());
      return u.pathname === '/api/items' && u.searchParams.get('limit') === '1';
    });
    await btn('Save as new').click();await btn('Saved').waitFor();
    assert.equal((await (await recount).json()).total, totalBefore + 1);
    await page.waitForFunction(n => document.querySelector('.filter-pill-grid button b')?.textContent === String(n), totalBefore + 1);
    console.log('Saved despite a failed gallery refresh, and filter count recovered');
    await open('Flat control');await btn('Cutout').click();
    assert.equal(await editor.locator('.image-edit-provider').count(),0);
    assert.equal(await btn('Solid background').getAttribute('aria-pressed'),'true');
    assert.equal(await btn('Subject').count(),0);
    await fresh(()=>btn('Apply').click());
    assert.deepEqual(requests.at(-1).body.parameters.image_edit,{mode:'local_cutout',method:'solid'});
    assert.deepEqual(await pixels(),[0,255]);
    assert.ok(await editor.getByRole('link',{name:'Download PNG'}).getAttribute('download'));
    assert.equal(await editor.locator('.image-edit-check').count(),0);
    // The two destinations belong together. A second, unprompted Apply
    // next to Save would cut out the finished version again.
    const beforeSizing=page.viewportSize();
    for (const viewport of [{width:1280,height:720},{width:710,height:730},{width:390,height:844},{width:320,height:680}]) {
      await page.setViewportSize(viewport);
      await editor.evaluate(e=>{e.scrollTop=0;return new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))});
      const panel=await editor.boundingBox(), add=await btn('Add to original as a new result').boundingBox(), create=await btn('Save as new').boundingBox();
      assert.ok(contained(add,panel) && contained(create,panel) && Math.abs(add.y-create.y)<=1,
        'both save actions must be visible together at '+viewport.width+'px');
      assert.ok(await editor.evaluate(e=>e.scrollWidth<=e.clientWidth+1));
      assert.equal(await btn('Apply').count(),0);
      if(viewport.width===320)await capture('destinations-phone');
    }
    await page.setViewportSize(beforeSizing);
    await btn('Cutout').click();await btn('Apply').waitFor();
    await btn('Image').click();
    const refiner=page.locator('dialog.cutout-refiner[open]');
    const tool=name=>refiner.getByRole('button',{name,exact:true});
    const sheet=refiner.locator('canvas');
    const openEdges=async()=>{
      await btn('Refine edges').click();
      await refiner.locator('canvas[tabindex="0"]').waitFor();
      assert.ok(await refiner.evaluate(d=>d.scrollWidth<=d.clientWidth+1));
    };
    const readAlpha=()=>sheet.evaluate(c=>c.getContext('2d').getImageData(c.width/2,c.height/2,1,1).data[3]);
    const firstCutout=await im.getAttribute('src'),beforeRepair=requests.length;
    await openEdges();
    assert.equal(await readAlpha(),255);
    await tool('Dark background').click();
    await sheet.tap();
    assert.equal(await readAlpha(),0);
    await tool('Undo').click();assert.equal(await readAlpha(),255);
    await tool('Redo').click();assert.equal(await readAlpha(),0);
    await tool('Show original').click();assert.equal(await readAlpha(),255);
    await sheet.tap();assert.equal(await readAlpha(),255,'comparison must not paint');
    await tool('Show original').click();assert.equal(await readAlpha(),0);
    await tool('Restore').click();
    const frameBox=await sheet.boundingBox();
    await page.mouse.move(frameBox.x+frameBox.width*.2,frameBox.y+frameBox.height*.08);
    await page.mouse.down();
    await page.mouse.move(frameBox.x+frameBox.width*.2,frameBox.y-15,{steps:4});
    await page.mouse.move(frameBox.x+frameBox.width*.85,frameBox.y-15,{steps:12});
    await page.mouse.up();
    assert.deepEqual(await sheet.evaluate(c=>[.2,.7].map(x=>c.getContext('2d').getImageData(c.width*x,0,1,1).data[3])),[255,0],
      'dragging entirely outside the image must not paint along its border');
    await tool('Undo').click();
    await tool('Zoom in').click();await tool('Pan').click();
    const panView=refiner.locator('.cutout-view'), panBox=await panView.boundingBox();
    const centre=()=>panView.evaluate(view=>(view.scrollLeft+view.clientWidth/2)/view.querySelector('canvas').clientWidth);
    const x=panBox.x+panBox.width*.4,y=panBox.y+panBox.height*.5;
    await page.mouse.move(x,y);await page.mouse.down();
    await page.mouse.move(x+90,y,{steps:5});await page.mouse.up();
    const panned=await centre();
    assert.ok(panned<.46);
    await tool('Zoom in').click();
    assert.ok(Math.abs(await centre()-panned)<.015);
    await tool('Zoom out').click();await tool('Zoom out').click();
    assert.equal(await tool('Restore').getAttribute('aria-pressed'),'true');
    await tool('Close').click();await tool('Keep editing').click();
    assert.equal(await readAlpha(),0);
    await capture('refine-phone');
    await fresh(()=>tool('Create version').click());
    await refiner.waitFor({state:'hidden'});
    assert.equal(requests.length,beforeRepair+1);
    const localRepair=requests.at(-1).body;
    assert.equal(localRepair.provider,'openai_codex_oauth_native');
    assert.equal(localRepair.parameters.image_edit.mode,'refine');
    assert.equal(localRepair.parameters.input_images.length,2);
    assert.deepEqual(await pixels(),[0,0]);
    assert.match(await editor.locator('.generation-result-quality').innerText(),/Local processing/);
    await openEdges();
    await tool('Restore').click();await sheet.focus();await sheet.press('Space');
    assert.equal(await readAlpha(),255);
    await fresh(()=>tool('Create version').click());await refiner.waitFor({state:'hidden'});
    assert.deepEqual(await pixels(),[0,255]);
    await fresh(()=>btn('Version 1').click());
    assert.equal(await im.getAttribute('src'),firstCutout);
    assert.deepEqual(await pixels(),[0,255]);
    await openEdges();
    await sheet.tap();await sheet.press('Escape');await tool('Discard').click();
    await refiner.waitFor({state:'hidden'});
    assert.equal(await im.getAttribute('src'),firstCutout);
    assert.equal(requests.length,beforeRepair+2);
    await fresh(()=>btn('Version 3').click());
    await saveAndRefresh(btn('Save as new'));await btn('Saved').waitFor();
    await open('Flat control · Edited');
    assert.deepEqual(await pixels(),[0,255]);
    await openEdges();
    await tool('Close').click();await refiner.waitFor({state:'hidden'});
    assert.equal(requests.length,beforeRepair+2);
    // A saved card's job can arrive after the user has already begun a
    // manual brush pass. Pending metadata must never switch its original.
    const savedPng = new URL(await editor.locator('.image-edit-download').getAttribute('href'),url);
    const download = await page.request.get(savedPng.href);
    assert.equal(download.status(),200);
    assert.equal(download.headers()['content-type'],'image/png');
    assert.match(download.headers()['cache-control'],/no-store/);
    assert.deepEqual([...(await download.body()).subarray(0,8)],[137,80,78,71,13,10,26,10]);
    const savedId=savedPng.pathname.split('/').at(-2);
    let releaseMetadata;
    const metadataHold=new Promise(resolve=>{releaseMetadata=resolve});
    const savedRoute='**/api/generation-jobs/'+savedId;
    await page.route(savedRoute,async route=>{await metadataHold;await route.continue()});
    await open('Flat control · Edited');
    await btn('Cutout').click();await btn('Manual cutout').click();
    await refiner.locator('canvas[tabindex="0"]').waitFor();
    await sheet.focus();await sheet.press('Space');
    assert.equal(await readAlpha(),0);
    releaseMetadata();
    await editor.locator('.image-edit-refine').waitFor();
    assert.equal(await refiner.getAttribute('aria-label'),'Manual cutout');
    assert.equal(await readAlpha(),0);
    await fresh(()=>tool('Create version').click());
    assert.equal(requests.at(-1).body.parameters.image_edit.method,'manual');
    assert.equal(requests.at(-1).body.parameters.input_images.length,1);
    await page.unroute(savedRoute);
    await open('Flat control');
    await btn('Cutout').click();
    await btn('Manual cutout').click();
    await refiner.locator('canvas[tabindex="0"]').waitFor();
    await page.setViewportSize({width:320,height:680});
    await tool('Keep inside').locator('span').waitFor();
    assert.ok(await refiner.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
    await page.setViewportSize(beforeSizing);
    await tool('Keep inside').click();
    const trace = async (cancel=false) => {
      const box=await sheet.boundingBox();
      const move=(x,y)=>page.mouse.move(box.x+x*box.width,box.y+y*box.height);
      await move(.25,.25);await page.mouse.down();
      await move(.75,.25);await move(.75,.75);await move(.25,.75);
      if(cancel)await page.keyboard.press('Escape');
      await page.mouse.up();
    };
    const edge=()=>sheet.evaluate(c=>c.getContext('2d').getImageData(2,2,1,1).data[3]);
    await trace(true);assert.equal(await edge(),255);assert.ok(await tool('Undo').isDisabled());
    await trace();
    await refiner.locator('.cutout-primary:enabled').waitFor();
    assert.equal(await edge(),0);assert.equal(await readAlpha(),255);
    await tool('Undo').click();assert.equal(await edge(),255);
    // A loop that crosses two edges must include the corner between them.
    // Keep the whole mouse path on screen. On phones the canvas fills the
    // viewport and Firefox substitutes a sentinel for off-screen coordinates.
    await page.setViewportSize({width:1440,height:680});
    await sheet.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
    const rect = await sheet.boundingBox();
    assert.ok(rect.y > .125*rect.height && rect.x+1.25*rect.width < page.viewportSize().width);
    const dragTo = (x,y)=>page.mouse.move(rect.x+x*rect.width,rect.y+y*rect.height);
    await dragTo(.25,.25);await page.mouse.down();
    await dragTo(.83,-.125);await dragTo(1.25,.12);
    await dragTo(.85,.9);await dragTo(.12,.9);await page.mouse.up();
    await refiner.locator('.cutout-primary:enabled').waitFor();
    assert.equal(await edge(),0);
    assert.equal(await sheet.evaluate(c=>c.getContext('2d').getImageData(c.width-1,0,1,1).data[3]),255);
    await tool('Undo').click();assert.equal(await edge(),255);
    await tool('Close').click();await refiner.waitFor({state:'hidden'});
    await page.setViewportSize(beforeSizing);
    await btn('Manual cutout').click();
    await refiner.locator('canvas[tabindex="0"]').waitFor();
    const slider=refiner.getByRole('slider',{name:'Brush size'});
    await slider.press('Home');
    assert.equal(await slider.inputValue(),'1');
    await sheet.focus();await sheet.press(']');assert.equal(await slider.inputValue(),'3');
    await sheet.press('[');
    await sheet.press('ArrowRight');await sheet.press('Space');
    await sheet.press('Control+z');assert.ok(await tool('Create version').isDisabled());
    await sheet.press('Control+Shift+z');
    await page.route('**/api/generation-jobs',route=>route.abort(),{times:1});
    await tool('Create version').click();
    await tool('Check submission').waitFor();
    await tool('Close').click();await tool('Keep editing').click();
    await fresh(()=>tool('Check submission').click());
    await refiner.waitFor({state:'hidden'});
    const manual=requests.at(-1).body;
    assert.equal(manual.parameters.input_images.length,1);
    assert.equal(manual.parameters.input_images[0].source,'library');
    assert.equal(manual.parameters.image_edit.method,'manual');
    const [dot]=manual.parameters.image_edit.strokes;
    assert.equal(dot.radius,0);
    const [w,h]=await size();
    assert.equal(Math.round(dot.points[0][0]*(w-1)),Math.floor(w/2)+1);
    assert.equal(Math.round(dot.points[0][1]*(h-1)),Math.floor(h/2));
    assert.deepEqual(await im.evaluate(img=>{
      const c=document.createElement('canvas');
      c.width=img.naturalWidth;c.height=img.naturalHeight;
      const ctx=c.getContext('2d');ctx.drawImage(img,0,0);
      return [0,1,2].map(i=>ctx.getImageData(c.width/2+i,c.height/2,1,1).data[3]);
    }),[255,0,255],'one keyboard step changes the neighboring pixel only');
    assert.deepEqual(await pixels(),[255,255]);
    await openEdges();await tool('Close').click();await refiner.waitFor({state:'hidden'});
    // Direct uses one model response. The overlay stays local, keeps alpha,
    // has its own version, and can be compared without resubmitting either.
    await open('Flat control');await btn('Cutout').click();await btn('Cloud AI').click();
    assert.equal(await btn('Original colors').getAttribute('aria-pressed'),'true');
    await btn('Direct').click();
    const prior=requests.length;
    await page.setViewportSize({width:320,height:680});
    assert.ok(await editor.evaluate(e=>e.scrollWidth<=e.clientWidth+1));
    await capture('direct-options');
    await fresh(()=>btn('Apply').click());
    assert.deepEqual(requests.at(-1).body.parameters.image_edit,{mode:'cutout',method:'direct'});
    assert.equal(await btn('Apply').count(),0);
    assert.deepEqual(await pixels(),[0,254]);
    const directPath=await im.getAttribute('src');
    const directFrame=await im.boundingBox();
    const overlay=btn('Overlay original');
    await overlay.waitFor();
    assert.ok(await editor.evaluate(e=>e.scrollWidth<=e.clientWidth+1));
    await capture('direct-result');
    // Measure before decode too. Even a cached response can briefly move
    // the picture if the loading status takes space beside the frame.
    await im.evaluate(img=>{
      const observer=new MutationObserver(()=>{
        observer.disconnect();
        const {x,y,width,height}=img.getBoundingClientRect();
        window.overlayLoadingFrame={x,y,width,height};
      });
      observer.observe(img,{attributes:true,attributeFilter:['src']});
    });
    await fresh(()=>overlay.click());
    const loadingFrame=await page.evaluate(()=>window.overlayLoadingFrame);
    for(const key of ['x','y','width','height']){
      assert.ok(Math.abs(loadingFrame[key]-directFrame[key])<=1,
        'overlay loading moved '+key+' from '+directFrame[key]+' to '+loadingFrame[key]);
    }
    const composite=requests.at(-1).body;
    assert.deepEqual(composite.parameters.image_edit,{mode:'refine',method:'overlay'});
    assert.equal(composite.parameters.input_images.length,2);
    assert.deepEqual(await pixels(),[0,254]);
    const overlayPath=await im.getAttribute('src');
    const overlayFrame=await im.boundingBox();
    assert.ok(Math.abs(directFrame.y-overlayFrame.y)<=1,'the cutout should not jump between versions');
    assert.equal(await overlay.count(),0);
    await compare.click();await split.waitFor();
    assert.deepEqual(await proof.locator('img').evaluateAll(list=>list.map(i=>i.alt)),['Direct','Overlay original']);
    await capture('direct-comparison');
    await proof.getByRole('button',{name:'Close comparison'}).click();
    await fresh(()=>btn('View Direct').click());
    assert.equal(await btn('Direct 1').getAttribute('aria-pressed'),'true');
    assert.equal(await im.getAttribute('src'),directPath);
    await fresh(()=>overlay.click());
    assert.equal(await im.getAttribute('src'),overlayPath);
    assert.equal(requests.length,prior+2);
    assert.ok(await editor.evaluate(e=>e.scrollWidth<=e.clientWidth+1));
    await page.setViewportSize(beforeSizing);
    await capture('direct-overlay');
    await open('Canvas control');await btn('Cutout').click();await btn('Cloud AI').click();await btn('Direct').click();
    const beforeFailure=await im.getAttribute('src');
    await btn('Apply').click();
    await editor.getByRole('alert').filter({hasText:'transparent PNG'}).waitFor();
    assert.equal(await im.getAttribute('src'),beforeFailure);
    assert.equal(await overlay.count(),0);
    assert.equal(requests.length,prior+3);
    console.log('Direct, local overlay, version comparison and opaque response recovery passed');
    // Legacy automatic cutout (may use a provider) remains available explicitly.
    await open('Flat control');await btn('Cutout').click();await btn('Cloud AI').click();
    await fresh(()=>btn('Apply').click());
    assert.equal(requests.at(-1).body.parameters.image_edit.mode,'cutout');
    console.log('Cutout touch-up: hide, undo/redo, retain, local version, keyboard restore, branch and cancel passed');
    await btn('Erase').click();await canvas.focus();await page.keyboard.press('ArrowLeft');await page.keyboard.press('Space');
    await qualitySelect.selectOption('high');
    await btn('Undo').click();assert.ok(!await btn('Apply').count() || await btn('Apply').isDisabled());await btn('Redo').click();
    await fresh(()=>btn('Apply').click());const lastGood=await im.getAttribute('src');
    assert.match(await editor.locator('.generation-result-quality').innerText(),/Requested High · Reported Low/);
    await capture('edit-quality');
    await btn('Image').click();await editor.locator('textarea:visible').fill('deliberate failure');
    await btn('Apply').click();await editor.getByRole('alert').waitFor();assert.equal(await im.getAttribute('src'),lastGood);
    assert.equal(await editor.locator('textarea:visible').inputValue(),'deliberate failure');
    await btn('Close').click();await page.getByRole('button',{name:'Discard',exact:true}).click();assert.equal(await editor.count(),0);
    // A refused object boundary should explain the recovery in the UI language.
    await page.evaluate(()=>localStorage.setItem('image-prompt-library.ui_language','zh_hant'));
    await page.reload();await page.getByRole('button',{name:'Flat control',exact:true}).click();
    await page.getByRole('button',{name:'編輯圖片',exact:true}).last().click();await btn('留言').click();
    await canvas.tap({position:{x:40,y:40}});await editor.locator('.image-edit-note textarea').fill('unanchored test boundary');
    await btn('套用').click();await editor.getByRole('alert').waitFor();
    assert.match(await editor.getByRole('alert').innerText(),/未能辨認.*標註/);
    if(!await input.isVisible())await pins.first().click();
    assert.equal(await input.inputValue(),'unanchored test boundary');
    assert.deepEqual(errors,[]);
    console.log('Keyboard, cancellation, lost ACK, reconnect, local sizing, branch/save/reopen, cutout/erase and failure recovery passed');
  },
  { viewport: { width: 390, height: 844 }, hasTouch: true, reducedMotion: 'no-preference', timeout: 30000 },
).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
