// Build the frontend first. Optional EDITOR_PYTHON, EDITOR_PLAYWRIGHT and
// EDITOR_BROWSER_EXECUTABLE select already-installed Python/Playwright/browser.
const {chromium}=require(process.env.EDITOR_PLAYWRIGHT || 'playwright');
const assert=require('node:assert/strict'),path=require('node:path');
const {spawn}=require('node:child_process');
(async()=>{
  const cwd=path.resolve(__dirname,'..'), errors=[];
  const server=spawn(process.env.EDITOR_PYTHON || 'python',['-u',path.join(__dirname,'editor_browser_fixture.py')],{cwd,windowsHide:true});
  let browser;
  try {
    const url=await new Promise((resolve,reject)=>{
      const t=setTimeout(()=>reject(Error('Fixture server startup timed out')),30000);
      server.once('error',e=>{clearTimeout(t);reject(e)});
      server.once('exit',code=>{clearTimeout(t);reject(Error('Fixture exited: '+code))});
      server.stderr.on('data',chunk=>{const m=String(chunk).match(/http:\/\/127\.0\.0\.1:\d+/);
        if(m){clearTimeout(t);resolve(m[0])}else process.stderr.write(chunk)});
    });
    browser=await chromium.launch({headless:true,executablePath:process.env.EDITOR_BROWSER_EXECUTABLE});
    const page=await browser.newPage({viewport:{width:390,height:844},hasTouch:true});
    await page.route('**/*',r=>r.request().url().startsWith(url+'/')?r.continue():r.abort());
    await page.addInitScript(()=>{if(!localStorage.getItem('image-prompt-library.ui_language'))localStorage.setItem('image-prompt-library.ui_language','en');localStorage.setItem('image-prompt-library.view_mode.v2','cards')});
    page.on('pageerror',err=>errors.push(err.message));
    const capture=n=>process.env.EDITOR_SCREENSHOTS && page.screenshot({path:path.join(process.env.EDITOR_SCREENSHOTS,n+'.png')});
    await require('./generated-result-editor.cjs')({page,url,capture});
    assert.deepEqual(errors,[]);
    if(process.argv.includes('--generated-only'))return;
    const editor=page.locator('.image-edit-panel'),btn=name=>editor.getByRole('button',{name,exact:true}),im=editor.locator('.image-edit-frame img'),canvas=editor.locator('canvas');
    const open=async title=>{await page.goto(url);await page.getByRole('button',{name:title,exact:true}).click();await page.getByRole('button',{name:'Edit image',exact:true}).last().click();await im.evaluate(el=>el.decode())};
    await open('Canvas control');
    await page.setViewportSize({width:1280,height:900});
    const bar=editor.locator('.image-edit-toolbar'),stage=editor.locator('.image-edit-stage'),grip=bar.locator('.image-edit-grip');
    const box=async l=>{const r=await l.boundingBox();assert.ok(r);return r};
    const contained=(a,b)=>a.x>=b.x-1&&a.y>=b.y-1&&a.x+a.width<=b.x+b.width+1&&a.y+a.height<=b.y+b.height+1;
    const dock=await box(bar),area=await box(stage);assert.ok(contained(dock,area));assert.ok(area.y+area.height-dock.y-dock.height<40);
    await btn('Image').click();await btn('Size').hover();const menu=editor.locator('.image-edit-size-menu');await menu.waitFor();
    assert.equal(await btn('Image').getAttribute('aria-pressed'),'true','hover is inspection only');
    assert.ok(contained(await box(menu),{x:0,y:0,width:1280,height:900}));
    await btn('Size').focus();await page.keyboard.press('Escape');await menu.waitFor({state:'hidden'});
    const g=await box(grip);await page.mouse.move(g.x+g.width/2,g.y+g.height/2);await page.mouse.down();await page.mouse.move(g.x+g.width/2-100,area.y+28,{steps:9});await page.mouse.up();
    const moved=await box(bar);assert.ok(contained(moved,area));assert.ok(moved.y<dock.y-60);
    await btn('Size').click();await menu.waitFor();await btn('1:1').focus();await page.keyboard.press('Escape');
    await page.setViewportSize({width:390,height:844});await open('Canvas control');await btn('Note').click();
    for(let i=0;i<16&&!await canvas.evaluate(c=>c===document.activeElement);i++)await page.keyboard.press('Tab');
    assert.ok(await canvas.evaluate(c=>c===document.activeElement && c.matches(':focus-visible')));
    await page.keyboard.press('ArrowRight');
    await page.waitForFunction(()=>{const c=document.querySelector('.image-edit-panel canvas');return c.getContext('2d').getImageData(Math.round(.52*c.width),c.height/2,1,1).data[3]>0});
    await capture('keyboard-phone');
    const dark=await canvas.evaluate(c=>{
      const data=c.getContext('2d').getImageData(Math.round(.52*c.width)-10,c.height/2-10,21,21).data;
      return data.some((v,i)=>i%4===0 && v<100 && data[i+3]>140);
    });
    assert.ok(dark,'keyboard target needs a visible stroke against a white photograph');
    for(let i=0;i<15;i++)await page.keyboard.press('ArrowDown');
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
    await input.press('Escape');await canvas.tap({position:{x:33,y:34}});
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
    assert.equal(requests.length,2);assert.ok(requests[0].key);assert.equal(requests[0].key,requests[1].key);
    const firstPath=await im.getAttribute('src');
    await editor.getByLabel('Keep proportions').uncheck();await width.fill('109');await height.fill('71');
    await fresh(()=>btn('Apply').dblclick());assert.deepEqual(await size(),[109,71]);assert.equal(requests.length,3);
    await fresh(()=>btn('Version 1').click());assert.equal(await im.getAttribute('src'),firstPath);
    // Branch from the selected version, not the newer revision we stepped away from.
    await width.fill('130');await btn('Apply').focus();await fresh(()=>page.keyboard.press('Enter'));assert.deepEqual(await size(),[130,120]);
    await page.waitForFunction(()=>document.activeElement?.matches('.image-edit-save,.image-edit-versions button[aria-pressed=true]'));
    assert.ok(requests.at(-1).body.parameters.input_images[0].result_path && firstPath.includes(requests.at(-1).body.parameters.input_images[0].result_path));
    await fresh(()=>btn('Version 1').click());assert.equal(await im.getAttribute('src'),firstPath);
    const count=requests.length;
    await btn('Save as new').click();await btn('Saved').waitFor();
    assert.equal(requests.length,count);
    await open('Canvas control · Edited');assert.deepEqual(await size(),[160,120]);assert.deepEqual(await pixels(),[0,255]);
    await open('Canvas control');assert.deepEqual(await size(),[320,240]);
    await open('Flat control');await btn('Cutout').click();await fresh(()=>btn('Apply').click());assert.deepEqual(await pixels(),[0,255]);
    await btn('Erase').click();await canvas.focus();await page.keyboard.press('ArrowLeft');await page.keyboard.press('Space');
    await btn('Undo').click();assert.ok(!await btn('Apply').count() || await btn('Apply').isDisabled());await btn('Redo').click();
    await fresh(()=>btn('Apply').click());const lastGood=await im.getAttribute('src');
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
  } finally {if(browser)await browser.close();server.kill()}
})().catch(e=>{console.error(e);process.exitCode=1});
