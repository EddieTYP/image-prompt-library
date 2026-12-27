import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const directory = fileURLToPath(new URL('../.local-work/catalog-input/demo-data', import.meta.url));

// This input is opt-in and never a Vite public directory. Copy only known
// indexes and media referenced by those works, never the surrounding tree.
export function localCatalogFiles(root = directory) {
  function read(name) {
    const path = join(root, name);
    if (!lstatSync(path).isFile() || realpathSync(path) !== resolve(path)) {
      throw new Error('Unexpected local catalog path: ' + name);
    }
    return readFileSync(path);
  }

  const files = new Map();
  for (const name of ['items.json', 'featured.json', 'stories.json', 'clusters.json', 'tags.json', 'metadata.json', 'credits.txt']) {
    files.set('demo-data/' + name, read(name));
  }
  const items = JSON.parse(files.get('demo-data/items.json'));
  for (const item of items) {
    for (const image of item.images) {
      for (const name of [image.original_path, image.thumb_path, image.preview_path]) {
        if (typeof name !== 'string' || !/^demo-data\/media\/[a-zA-Z0-9_-]+\.webp$/.test(name)) {
          throw new Error('Invalid local catalog media path');
        }
        if (!files.has(name)) files.set(name, read(name.slice('demo-data/'.length)));
      }
    }
  }
  return files;
}
