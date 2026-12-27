import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { showcaseFiles } from '../scripts/showcase.mjs';

const files = showcaseFiles();
const data = key => JSON.parse(files.get('demo-data/' + key + '.json'));
const items = data('items');
const credits = files.get('demo-data/credits.txt');
const { works } = JSON.parse(readFileSync(new URL('../frontend/showcase/catalog.json', import.meta.url)));

test('the public gallery and four comparisons account for every demo image', () => {
  const featured = data('featured');
  const examples = Object.values(data('stories')).flat();
  assert.equal(featured.total, 30);
  assert.equal(featured.items.length, 22);
  assert.equal(examples.length, 8);
  assert.deepEqual([...featured.items, ...examples], items);
  assert.equal(data('metadata').item_count, items.length);
  const media = new Set();
  for (const item of items) {
    const { original_path, thumb_path } = item.first_image;
    const work = works.find(w => item.slug === 'showcase-' + w.id);
    assert(work);
    assert(item.prompts.every(p => p.text === work.prompt[p.language]));
    assert.equal(original_path, 'demo-data/media/' + work.id + '.webp');
    assert.deepEqual(item.prompts.map(p => p.language), ['en', 'zh_hant', 'zh_hans']);
    assert.equal(item.source_url, 'demo-data/credits.txt');
    assert(credits.includes(original_path));
    const digest = createHash('sha256').update(files.get(original_path)).digest('hex');
    assert(credits.includes(digest));
    assert(files.has(thumb_path));
    media.add(original_path).add(thumb_path);
  }
  assert.equal(media.size, 52);
  assert.deepEqual(new Set(files.keys()), new Set([...media, ...['items', 'stories', 'featured', 'metadata', 'clusters', 'tags']
    .map(key => 'demo-data/' + key + '.json'), 'demo-data/credits.txt']));
});

test('edits identify their demo originals and comparison pairs use matching prompts', () => {
  const { generate, stickers, winter, poster } = data('stories');
  for (const [a, b] of [generate, stickers]) {
    assert.deepEqual(a.prompts.map(p => p.text), b.prompts.map(p => p.text));
  }
  assert.equal(works.filter(w => w.edit_of).length, 2);
  for (const [a, b] of [winter, poster]) {
    const edit = works.find(w => b.slug === 'showcase-' + w.id);
    assert.equal(a.slug, 'showcase-' + edit.edit_of);
    assert(credits.includes('Edited from ' + edit.edit_of + '.webp'));
  }
});

test('the public demo excludes full sample catalog prompts and media', {
  skip: process.env.IPL_TEST_LOCAL_CATALOG !== '1' && 'Requires an explicitly supplied local catalog',
}, () => {
  const dir = process.env.SAMPLE_DATA_MANIFEST_DIR ||
    fileURLToPath(new URL('../.local-work/sample-data-installer/manifests/', import.meta.url));
  const prompts = new Set();
  for (const path of readdirSync(dir, { recursive: true })) {
    if (!path.endsWith('.json')) continue;
    const manifest = JSON.parse(readFileSync(join(dir, path)));
    for (const item of Object.values(manifest.items || manifest)) {
      for (const p of item.prompts || []) prompts.add(p.text.trim());
    }
  }
  assert(prompts.size >= 735);
  for (const item of items) {
    assert(item.prompts.every(p => !prompts.has(p.text.trim())));
    assert.match(item.first_image.original_path, /^demo-data\/media\/[a-z-]+\.webp$/);
  }
  assert.doesNotMatch(credits, /https?:\/\//);
});
