// Build the public gallery from project artwork only. The full local sample
// library lives under frontend/public and must never be a fallback here.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const groups = {
  poster: ['Posters', '海報', '海报'],
  space: ['Architecture', '建築與空間', '建筑与空间'],
  art: ['Illustration', '插畫', '插画'],
  craft: ['Craft', '工藝', '工艺'],
  photo: ['Photography', '攝影', '摄影'],
  still: ['Still life', '靜物', '静物'],
};
const languages = ['en', 'zh_hant', 'zh_hans'];
const byline = 'Image Prompt Library';
const source = 'Image Prompt Library · AI';
const timestamp = '2026-12-26T00:00:00Z';

export function showcaseFiles(directory = new URL('../frontend/showcase/', import.meta.url)) {
  const { works, stories } = JSON.parse(readFileSync(new URL('catalog.json', directory), 'utf8'));
  const codes = new Set(works.map(work => work.id));
  const scenes = new Set(Object.values(stories).flat());
  if (works.length !== 30 || codes.size !== 30 || scenes.size !== 8 || Object.keys(stories).length !== 4) {
    throw Error('Expected 22 picks and 8 examples');
  }
  const files = new Map();
  const credits = [
    'Image Prompt Library · 30 demonstration works',
    'AI images created for this project with OpenAI image generation. People are fictional.',
    'The English prompts were written for this demo. Chinese translations are provided for reuse.',
    'No third-party reference images were supplied. Each edit identifies its source below.',
    'Images were resized and converted to WebP. The app code license is separate.',
  ];
  function media(name, metadata) {
    const bytes = readFileSync(new URL('media/' + name + '.webp', directory));
    if (!metadata || createHash('sha256').update(bytes).digest('hex') !== metadata.sha256) {
      throw Error('Artwork mismatch for ' + name);
    }
    const path = 'demo-data/media/' + name + '.webp';
    files.set(path, bytes);
    return path;
  }
  const items = works.map(work => {
    const { id, category, image, title, prompt } = work;
    if (!/^[a-z]+(?:-[a-z]+)?$/.test(id) || id.endsWith('-small') || !Object.hasOwn(groups, category)
        || languages.some(key => !title[key]?.trim() || !prompt[key]?.trim())) {
      throw Error('Invalid demo work ' + id);
    }
    const itemId = 'itm_' + id;
    const [en, zh_hant, zh_hans] = groups[category];
    const main = media(id, image);
    const thumb = scenes.has(id) ? main : media(id + '-small', work.thumb);
    const first = {
      id: 'img_' + id, item_id: itemId, original_path: main, thumb_path: thumb, preview_path: main,
      width: image.width, height: image.height, role: 'result_image', sort_order: 0,
    };
    credits.push('', title.en + ' · ' + title.zh_hant + ' · ' + main,
      work.edit_of ? 'Edited from ' + work.edit_of + '.webp' : 'Text to image', 'SHA-256 ' + image.sha256);
    return {
      id: itemId, slug: 'showcase-' + id, title: title.zh_hant, demo_titles: title,
      model: 'OpenAI Image Generation', source_name: source, author: byline,
      source_url: 'demo-data/credits.txt', favorite: false, archived: false, rating: 0,
      cluster: { id: 'clu_' + category, name: zh_hant, names: { en, zh_hant, zh_hans } },
      tags: [{ id: 'tag_' + category, name: category, kind: 'general' }],
      prompts: languages.map(language => ({
        id: itemId + '_' + language, item_id: itemId, language, text: prompt[language],
        is_original: language === 'en', is_primary: language === 'en',
        provenance: { kind: language === 'en' ? 'source' : 'manual', source_language: 'en' },
      })),
      prompt_snippet: prompt.en.slice(0, 140), first_image: first, images: [first],
      created_at: timestamp, updated_at: timestamp,
    };
  });
  const byId = new Map(works.map((work, i) => [work.id, items[i]]));
  const paired = {};
  for (const key of ['generate', 'stickers', 'winter', 'poster']) {
    const ids = stories[key];
    if (ids?.length !== 2 || !ids.every(id => codes.has(id))) throw Error('Incomplete story ' + key);
    const [a, b] = paired[key] = ids.map(id => byId.get(id));
    if (key === 'generate' || key === 'stickers') {
      if (a.prompts.some((p, i) => p.text !== b.prompts[i].text)) throw Error('Different prompts for ' + key);
    } else if (works.find(w => w.id === ids[1]).edit_of !== ids[0] ||
               a.first_image.width * b.first_image.height !== b.first_image.width * a.first_image.height) {
      throw Error('Incompatible edit for ' + key);
    }
  }
  const clusters = [], tags = [];
  for (const category of Object.keys(groups)) {
    const members = items.filter(item => item.cluster.id === 'clu_' + category);
    if (!members.length) continue;
    const preview = members.slice(0, 4);
    clusters.push({ ...members[0].cluster, count: members.length, sort_order: clusters.length,
      preview_images: preview.map(item => item.first_image.thumb_path), preview_item_ids: preview.map(item => item.id) });
    tags.push({ ...members[0].tags[0], count: members.length });
  }
  if (files.size !== 52 || new Set(works.map(w => w.image.sha256)).size !== 30) {
    throw Error('Expected 30 unique pictures and 22 thumbnails');
  }
  const featured = { total: items.length, items: items.filter((_, i) => !scenes.has(works[i].id)) };
  const metadata = { title: byline, mode: 'read-only', item_count: items.length, source };
  for (const [key, data] of Object.entries({ items, featured, stories: paired, clusters, tags, metadata })) {
    files.set('demo-data/' + key + '.json', JSON.stringify(data) + '\n');
  }
  files.set('demo-data/credits.txt', credits.join('\n') + '\n');
  return files;
}
