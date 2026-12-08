// Runs against the loopback-only fixture from editor-browser-regression.cjs.
// Local resizes make each branch distinguishable without a live model or mocked saves.
const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');

module.exports = async function generatedResultEditor({page, url, capture}) {
  const generator = page.locator('.generation-panel:visible');
  const editor = page.locator('.image-edit-panel[role=dialog]:visible');
  const action = (scope, name) => scope.getByRole('button', {name, exact:true});
  const image = editor.locator('.image-edit-frame img');
  const stageImage = generator.locator('.generation-result-image:visible');
  const items = async () => (await (await page.request.get(url+'/api/items')).json()).items;
  const digest = async src => {
    const response = await page.request.get(new URL(src,url).href);
    assert.ok(response.ok()); return createHash('sha256').update(await response.body()).digest('hex');
  };
  const jobs = [];
  const onRequest = r => {
    if(r.method()==='POST' && r.url().endsWith('/api/generation-jobs')) jobs.push(r.postDataJSON());
  };
  const openBatch = async () => {
    await page.getByRole('button',{name:'Work queue',exact:true}).click();
    await page.locator('.generation-open-set:visible').click();
    await generator.locator('.generation-sibling-count').getByText('1 / 3',{exact:true}).waitFor();
    await generator.locator('.generation-sibling-next').click();
    await generator.locator('.generation-sibling-count').getByText('2 / 3',{exact:true}).waitFor();
    await stageImage.evaluate(el=>el.decode());
  };
  const resize = async (width, version) => {
    await action(editor,'Size').click();await action(editor,'Custom dimensions').click();
    await editor.getByLabel('Width (px)').fill(String(width));
    await action(editor,'Apply').click();await action(editor,'Version '+version).waitFor();
    await page.waitForFunction(w=>[...document.querySelectorAll('.image-edit-frame img')].some(el=>el.getClientRects().length && el.complete && el.naturalWidth===w),width);
    return image.getAttribute('src');
  };
  const back = async () => {
    await action(editor,'Return to result').click();
    await editor.waitFor({state:'hidden'});
    assert.equal(await page.getByRole('alertdialog').count(),0,'ordinary return is non-destructive');
  };
  await page.setViewportSize({width:1120,height:820});
  await page.goto(url); await openBatch();
  const base = await stageImage.getAttribute('src'), original = await digest(base);
  const before = new Set((await items()).map(i=>i.id));
  page.on('request',onRequest);
  try {
    const edit = action(generator,'Edit image');
    await edit.waitFor({timeout:4500});await capture('generated-actions');
    await generator.locator('.generation-secondary-actions summary').click();
    assert.ok(await action(generator,'Use as reference image').isVisible());
    await generator.locator('.generation-secondary-actions summary').click();
    await edit.click();await image.evaluate(el=>el.decode());
    assert.equal(await digest(await image.getAttribute('src')),original);assert.equal(jobs.length,0);
    const one=await resize(160,1), two=await resize(112,2);
    await action(editor,'Version 1').click();await image.evaluate(el=>el.decode());
    const three=await resize(144,3);
    assert.equal(jobs.length,3);
    for(const [job,parent] of [[jobs[0],base],[jobs[1],one],[jobs[2],one]]){
      const ref=job.parameters.input_images[0];
      assert.equal(ref.source,'generated');assert.ok(parent.includes(ref.result_path));
    }
    assert.ok(await action(editor,'Version 2').isVisible());
    await back();assert.equal(await stageImage.getAttribute('src'),base);
    await generator.locator('.generation-sibling-next').click();
    await action(generator,'Edit image').click();await image.evaluate(el=>el.decode());
    assert.equal(await action(editor,'Version 1').count(),0);
    await back();await generator.locator('.generation-sibling-previous').click();
    await action(generator,'Continue editing').click();
    assert.equal(await image.getAttribute('src'),three);
    await action(editor,'Version 2').click();await image.evaluate(el=>el.decode());
    assert.equal(await image.getAttribute('src'),two);
    await capture('generated-versions');
    await action(editor,'Save as new').click();await action(editor,'Saved').waitFor();
    assert.equal(jobs.length,3);
    const added=(await items()).filter(i=>!before.has(i.id));assert.equal(added.length,1);
    const copy=await (await page.request.get(url+'/api/items/'+added[0].id)).json();
    assert.equal(await digest('/media/'+copy.images[0].original_path),await digest(two));
    await back();assert.equal(await digest(await stageImage.getAttribute('src')),original);
    const close = generator.locator('.generation-workspace-close');
    const notices=[];
    for(const confirm of [false,true]){
      page.once('dialog',async d=>{notices.push(d.message());confirm?await d.accept():await d.dismiss()});
      await close.click();
      if(!confirm){
        assert.ok(await generator.isVisible());await action(generator,'Continue editing').click();
        assert.equal(await image.getAttribute('src'),two);assert.ok(await action(editor,'Saved').isDisabled());await back();
      }
    }
    await generator.waitFor({state:'hidden'});
    assert.equal(notices.length,2);assert.match(notices[0],/2.*(unsaved|version)|unsaved.*2/i);
    await openBatch();await action(generator,'Edit image').click();assert.equal(await action(editor,'Version 1').count(),0);
    assert.equal(await digest(await image.getAttribute('src')),original);
    assert.equal((await items()).length,before.size+1);
    for(const src of [one,two,three])assert.ok((await page.request.get(new URL(src,url).href)).ok(),'discarding editor workspace must not delete job media');
    console.log('Generated result: batch slot 2 → V1/V2, V1→V3 → slot 3 → save V2 only → cancel/confirm close, originals and saved bytes preserved');
    await page.goto(url);
    await page.setViewportSize({width:390,height:844});
    await page.locator('.generate-fab').click();
    await generator.locator('#generation-prompt-input').fill('Fresh single editor control');
    await generator.locator('.generation-primary-action').click();
    await action(generator,'Edit image').waitFor();
    const single = await stageImage.getAttribute('src'), count = jobs.length;
    await action(generator,'Edit image').scrollIntoViewIfNeeded();
    await capture('generated-single-mobile');
    await action(generator,'Edit image').click();
    assert.equal(await digest(await image.getAttribute('src')),await digest(single));
    assert.equal(jobs.length,count);
    await action(editor,'Image').click();
    await editor.locator('textarea:visible').fill('keep this draft');
    await back();await action(generator,'Continue editing').click();
    assert.equal(await editor.locator('textarea:visible').inputValue(),'keep this draft');
    assert.equal((await items()).length,before.size+1);
    await editor.locator('textarea:visible').fill('');
    const editedSingle = await resize(181,1);
    await back();
    await generator.locator('.generation-secondary-actions summary').click();
    for(const name of ['Discard','Discard and regenerate']){
      const button = action(generator,name);
      assert.ok(!await button.count() || await button.isDisabled(),'source removal must not strand unsaved revisions');
    }
    await generator.locator('.generation-secondary-actions summary').click();
    await action(generator,'Save to library').click();
    await generator.locator('.generation-save-actions .primary').click();
    await action(generator,'Continue editing').click();
    assert.equal(await image.getAttribute('src'),editedSingle);
    await action(editor,'Save as new').click();
    await action(editor,'Saved').waitFor();
    const singles=(await items()).filter(i=>!before.has(i.id)&&i.id!==copy.id);
    assert.equal(singles.length,2);
    const hashes=[];
    for(const item of singles){
      const saved=await (await page.request.get(url+'/api/items/'+item.id)).json();
      hashes.push(await digest('/media/'+saved.images[0].original_path));
    }
    assert.deepEqual(hashes.sort(),[await digest(single),await digest(editedSingle)].sort());
    console.log('Fresh single: Generate → edit unsaved preview on phone viewport → return/resume draft → V1 → save original → resume and save V1 separately');
    const unsavedChild = await resize(151,2);
    await editor.getByLabel('Width (px)').fill('147');
    let submitted;
    await page.route('**/api/generation-jobs',async route=>{
      if(route.request().method()!=='POST')return route.fallback();
      const response=await route.fetch();assert.ok(response.ok());submitted=(await response.json()).id;
      await route.abort('failed');
    },{times:1});
    await action(editor,'Apply').click();
    await action(editor,'Check submission').waitFor();
    const refreshed=page.waitForResponse(r=>r.request().method()==='GET' && new URL(r.url()).pathname==='/api/generation-jobs');
    await action(editor,'Return to queue').click();
    await generator.locator('.generation-history-drawer:visible').waitFor();
    const history=await (await refreshed).json();
    assert.ok(JSON.stringify(history).includes(submitted),'recovered job must be in refreshed history');
    console.log('Lost edit acknowledgment: opens refreshed history containing the actual submitted edit job');
    const target=generator.locator('.generation-history-item').filter({has:page.locator('img[src='+JSON.stringify(unsavedChild)+']')});
    await target.waitFor();
    await target.click();
    await action(editor,'Version 2').waitFor();
    assert.ok(await action(editor,'Version 1').isVisible(),'history must lead to the owner, not an independent editable copy');
    assert.ok((await page.request.get(new URL(unsavedChild,url).href)).ok());
    console.log('Selecting an unsaved revision in history returns to its owning version list');
  } finally {page.off('request',onRequest)}
};
