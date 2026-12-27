import type { ImageRecord, ItemCreate, ItemDetail, ItemUpdate, PromptRecord } from '../types';

type EditableFields = Pick<ItemUpdate, 'title' | 'model' | 'author' | 'source_url' | 'notes' | 'cluster_name' | 'tags' | 'favorite' | 'archived'>;
type ItemField = keyof EditableFields;
type PromptInput = ItemCreate['prompts'][number];

export interface ItemEdits {
  fields?: EditableFields;
  promptTexts?: Record<string, string>;
  promptReplacement?: PromptInput[];
  originalLanguage?: string;
  images?: ImageRecord[];
}

type ConflictKey = ItemField | 'prompts' | 'originalLanguage' | 'images' | `prompt:${string}`;
export interface ItemEditConflict {
  key: ConflictKey;
  draft: string | ImageRecord[];
  library: string | ImageRecord[];
  draftAvailable?: boolean;
}

export type ItemConflictResult = { status: 'conflict'; base: ItemDetail; current: ItemDetail; edits: ItemEdits; conflicts: ItemEditConflict[] };
type SaveResult = ItemConflictResult | { status: 'saved'; item: ItemDetail } | { status: 'deleted' } | { status: 'busy' };

interface ItemEditApi {
  item: (id: string) => Promise<ItemDetail>;
  updateItem: (id: string, payload: ItemUpdate, etag: string) => Promise<ItemDetail>;
}

function valuesEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((value, index) => valuesEqual(value, right[index]));
  }
  if (left && right && typeof left === 'object' && typeof right === 'object' && !Array.isArray(left) && !Array.isArray(right)) {
    const entries = Object.entries(left);
    return entries.length === Object.keys(right).length
      && entries.every(([key, value]) => Object.hasOwn(right, key) && valuesEqual(value, (right as Record<string, unknown>)[key]));
  }
  return false;
}

export function editTags(tags: string[]) {
  // The repository derives this tag from the stored prompts.
  return Array.from(new Set(tags.map(tag => tag.trim()).filter(tag => tag && tag !== 'template'))).sort();
}

function itemFields(item: ItemDetail): Required<EditableFields> {
  return {
    title: item.title.trim(),
    model: item.model.trim(),
    author: item.author?.trim() || null,
    source_url: item.source_url?.trim() || null,
    notes: item.notes?.trim() || null,
    cluster_name: item.cluster?.name || null,
    tags: editTags(item.tags.map(tag => tag.name)),
    favorite: item.favorite,
    archived: item.archived,
  };
}

export function itemPromptText(item: ItemDetail | undefined, language: string) {
  return item?.prompts.find(prompt => prompt.language === language)?.text || '';
}

export function traditionalPromptLanguage(item?: ItemDetail) {
  if (item?.prompts.some(prompt => prompt.language === 'zh_hant')) return 'zh_hant';
  return item?.prompts.some(prompt => prompt.language === 'original') ? 'original' : 'zh_hant';
}

export function itemOriginalLanguage(item?: ItemDetail) {
  const usable = item?.prompts.filter(prompt => prompt.text.trim()) || [];
  return (usable.find(prompt => prompt.is_original) || usable.find(prompt => prompt.is_primary) || usable[0])?.language;
}

function imageUpdates(images: ImageRecord[]) {
  return images.map(image => ({ id: image.id, role: image.role || 'result_image' }));
}

function applyPromptEdits(prompts: PromptRecord[], edits: ItemEdits, originalLanguage?: string): PromptInput[] {
  if (edits.promptReplacement) return edits.promptReplacement;
  const texts = edits.promptTexts || {};
  const next: PromptInput[] = prompts.map(({ language, text, is_primary, is_original, provenance }) => (
    { language, text, is_primary, is_original, provenance }
  ));
  for (const [language, text] of Object.entries(texts)) {
    const existing = next.find(prompt => prompt.language === language);
    if (!existing) {
      if (text) next.push({ language, text });
    } else if (text !== existing.text) {
      existing.text = text;
      existing.provenance = undefined;
    }
  }
  const usable = next.filter(prompt => prompt.text.trim() || !Object.hasOwn(texts, prompt.language));
  const withText = usable.filter(prompt => prompt.text.trim());
  const preferred = edits.originalLanguage || originalLanguage;
  const original = withText.find(prompt => prompt.language === preferred) || withText[0];
  const primary = withText.find(prompt => prompt.is_primary) || original;
  if (primary && !usable[0]?.is_primary) {
    // The repository also marks the first inserted prompt as primary.
    usable.splice(usable.indexOf(primary), 1);
    usable.unshift(primary);
  }
  for (const prompt of usable) {
    prompt.is_original = prompt === original;
    prompt.is_primary = prompt === primary;
    if (!prompt.provenance && original) {
      prompt.provenance = {
        kind: 'manual',
        source_language: original.language,
        derived_from: prompt === original ? null : original.language,
        method: null,
      };
    }
  }
  return usable;
}

export function itemCreateFromEdits(base: ItemDetail | undefined, edits: ItemEdits): ItemCreate {
  const fields = { ...(base ? itemFields(base) : {}), ...edits.fields };
  return {
    title: fields.title || '',
    model: fields.model,
    author: fields.author ?? undefined,
    cluster_name: fields.cluster_name ?? undefined,
    source_url: fields.source_url ?? undefined,
    source_name: base?.source_name ?? undefined,
    notes: fields.notes ?? undefined,
    tags: fields.tags,
    favorite: fields.favorite,
    prompts: applyPromptEdits(base?.prompts || [], edits, itemOriginalLanguage(base)),
  };
}

function mergePromptEdits(
  base: ItemDetail, current: ItemDetail, edits: ItemEdits, payload: ItemUpdate, conflicts: ItemEditConflict[],
) {
  const chooseVersion = (draft: PromptInput[]) => {
    const describe = (prompts: PromptInput[]) => prompts.filter(p => p.text.trim()).map(p => p.text).join('\n\n');
    conflicts.push({
      key: 'prompts', draft: describe(draft), library: describe(current.prompts),
      draftAvailable: draft.some(p => p.text.trim()),
    });
  };
  if (edits.promptReplacement) {
    if (valuesEqual(base.prompts, current.prompts)) payload.prompts = edits.promptReplacement;
    else chooseVersion(edits.promptReplacement);
    return;
  }
  const start = conflicts.length;
  const promptTexts: Record<string, string> = {};
  for (const [language, text] of Object.entries(edits.promptTexts || {})) {
    const before = base.prompts.find(prompt => prompt.language === language);
    const after = current.prompts.find(prompt => prompt.language === language);
    if (text === (before?.text.trim() || '') || text === (after?.text.trim() || '')) continue;
    if (before?.text === after?.text) {
      promptTexts[language] = text;
    } else {
      conflicts.push({ key: `prompt:${language}`, draft: text, library: after?.text || '' });
    }
  }
  const originalBefore = itemOriginalLanguage(base);
  const originalAfter = itemOriginalLanguage(current);
  let originalLanguage: string | undefined;
  if (edits.originalLanguage && edits.originalLanguage !== originalBefore && edits.originalLanguage !== originalAfter) {
    const draft = edits.originalLanguage;
    if (originalBefore === originalAfter && (promptTexts[draft] || itemPromptText(current, draft))) {
      originalLanguage = draft;
    } else {
      conflicts.push({ key: 'originalLanguage', draft, library: originalAfter || '', draftAvailable: Boolean(edits.promptTexts?.[draft] || itemPromptText(current, draft)) });
    }
  }
  if (Object.keys(promptTexts).length || originalLanguage) {
    payload.prompts = applyPromptEdits(current.prompts, { promptTexts, originalLanguage }, originalAfter);
    // Each tab can keep a different language and inadvertently remove the
    // other's last copy. Let the user compare the two complete versions.
    if (!payload.prompts.some(prompt => prompt.text.trim())) {
      delete payload.prompts;
      conflicts.splice(start);
      chooseVersion(applyPromptEdits(base.prompts, edits, originalBefore));
    }
  }
}

export function mergeItemEdits(base: ItemDetail, current: ItemDetail, edits: ItemEdits) {
  const payload: ItemUpdate = {};
  const conflicts: ItemEditConflict[] = [];
  const initial = itemFields(base);
  const latest = itemFields(current);
  for (const key of Object.keys(edits.fields || {}) as ItemField[]) {
    const value = edits.fields?.[key];
    if (valuesEqual(value, initial[key]) || valuesEqual(value, latest[key])) continue;
    if (valuesEqual(initial[key], latest[key])) {
      Object.assign(payload, { [key]: value });
    } else {
      conflicts.push({ key, draft: String(value ?? ''), library: String(latest[key] ?? '') });
    }
  }

  mergePromptEdits(base, current, edits, payload, conflicts);

  if (edits.images) {
    const before = imageUpdates(base.images);
    const after = imageUpdates(current.images);
    const initialIds = new Set(before.map(image => image.id));
    const addedElsewhere = current.images.filter(image => !initialIds.has(image.id));
    const draft = [...edits.images, ...addedElsewhere];
    if (!valuesEqual(imageUpdates(edits.images), before) && !valuesEqual(imageUpdates(draft), after)) {
      if (valuesEqual(before, after.filter(image => initialIds.has(image.id)))) {
        payload.images = imageUpdates(draft);
      } else {
        conflicts.push({
          key: 'images',
          draft,
          library: current.images,
          draftAvailable: draft.every(image => after.some(existing => existing.id === image.id)),
        });
      }
    }
  }
  return { payload, conflicts };
}

export function resolveItemEdits(result: ItemConflictResult, keepDraft: Set<ConflictKey>): ItemEdits {
  const { edits, base, current } = result;
  const fields = { ...edits.fields };
  let promptTexts = { ...edits.promptTexts };
  let { images, originalLanguage, promptReplacement } = edits;
  if (images) {
    const existingIds = new Set([...base.images, ...images].map(image => image.id));
    images = [...images, ...current.images.filter(image => !existingIds.has(image.id))];
  }
  for (const { key, draft } of result.conflicts) {
    if (key === 'prompts') {
      promptReplacement = keepDraft.has(key) && draft
        ? applyPromptEdits(base.prompts, edits, itemOriginalLanguage(base)) : undefined;
      originalLanguage = undefined;
      promptTexts = {};
      continue;
    }
    if (keepDraft.has(key)) {
      if (key === 'images' && Array.isArray(draft)) images = draft;
      continue;
    }
    if (key === 'images') images = undefined;
    else if (key === 'originalLanguage') originalLanguage = undefined;
    else if (key.startsWith('prompt:')) delete promptTexts[key.slice('prompt:'.length)];
    else delete fields[key as ItemField];
  }
  return { fields, promptTexts, images, originalLanguage, promptReplacement };
}

// If the first create response was lost, a retry returns the current record.
// Use the originally submitted fields as the base for the normal three-way
// merge, so edits made during the outage do not overwrite a different tab.
export function creationBaseline(saved: ItemDetail, sent: ItemCreate): ItemDetail {
  const prompts: PromptRecord[] = sent.prompts.map((prompt, index) => ({
    ...prompt, id: '', item_id: saved.id, is_primary: prompt.is_primary ?? index === 0,
  }));
  // A conversion written in the creation transaction did not come from another
  // tab. A later translation or a replacement record still requires a choice.
  if (prompts.some(p => p.language === 'zh_hans') && !prompts.some(p => p.language === 'zh_hant')) {
    const conversion = saved.prompts.find(p => p.language === 'zh_hant'
      && p.created_at && p.created_at === saved.created_at && p.provenance?.method === 'opencc-s2t'
      && p.provenance.kind === 'conversion' && p.provenance.derived_from === 'zh_hans');
    if (conversion) prompts.push(conversion);
  }
  return {
    ...saved, etag: undefined, title: sent.title, model: sent.model ?? saved.model,
    author: sent.author, source_url: sent.source_url, notes: sent.notes, favorite: Boolean(sent.favorite),
    cluster: sent.cluster_name ? { name: sent.cluster_name, id: '', count: 0, preview_images: [] } : undefined,
    tags: (sent.tags || []).map(name => ({ name, id: '', kind: '', count: 0 })),
    prompts,
  };
}

export function dirtyItemEdits(base: ItemDetail, edits: ItemEdits): ItemEdits {
  const fields = { ...edits.fields };
  const initial = itemFields(base);
  for (const key of Object.keys(fields) as ItemField[]) {
    if (valuesEqual(fields[key], initial[key])) delete fields[key];
  }
  const promptTexts = Object.fromEntries(Object.entries(edits.promptTexts || {}).filter(([language, text]) => text !== itemPromptText(base, language).trim()));
  return {
    fields,
    promptTexts,
    ...(edits.promptReplacement && { promptReplacement: edits.promptReplacement }),
    originalLanguage: edits.originalLanguage === itemOriginalLanguage(base) ? undefined : edits.originalLanguage,
    images: edits.images && !valuesEqual(imageUpdates(base.images), imageUpdates(edits.images)) ? edits.images : undefined,
  };
}

export function statusOf(error: unknown) {
  return typeof error === 'object' && error !== null && 'status' in error ? error.status : undefined;
}

export async function saveItemEdits(api: ItemEditApi, base: ItemDetail, edits: ItemEdits): Promise<SaveResult> {
  let current = base;
  const changes = dirtyItemEdits(base, edits);
  try {
    if (!current.etag) current = await api.item(base.id);
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const { payload, conflicts } = mergeItemEdits(base, current, changes);
      if (conflicts.length) return { status: 'conflict', base, current, edits: changes, conflicts };
      if (!Object.keys(payload).length) return { status: 'saved', item: current };
      if (!current.etag) throw new Error('The server did not provide an item version.');
      try {
        return { status: 'saved', item: await api.updateItem(base.id, payload, current.etag) };
      } catch (error) {
        if (statusOf(error) !== 412) throw error;
        current = await api.item(base.id);
      }
    }
    return { status: 'busy' };
  } catch (error) {
    if (statusOf(error) === 404) return { status: 'deleted' };
    throw error;
  }
}
