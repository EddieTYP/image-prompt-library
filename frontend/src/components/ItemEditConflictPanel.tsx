import { useEffect, useRef, useState } from 'react';
import { mediaUrl } from '../api/client';
import { imageThumbnailPath } from '../utils/images';
import type { Translator } from '../utils/i18n';
import type { ItemEditConflict } from '../utils/itemEdits';

const fieldLabels = {
  title: 'title',
  model: 'libraryModelLabel',
  author: 'author',
  source_url: 'sourceUrl',
  notes: 'notes',
  cluster_name: 'collection',
  tags: 'tags',
  originalLanguage: 'origin',
  prompts: 'itemEditPromptSet',
  images: 'itemImages',
  favorite: 'favorite',
  archived: 'scopeArchived',
} as const;

function languageLabel(t: Translator, language: string) {
  if (language === 'en') return t('englishPrompt');
  if (language === 'zh_hant' || language === 'original') return t('traditionalChinesePrompt');
  if (language === 'zh_hans') return t('simplifiedChinesePrompt');
  return language;
}

function conflictLabel(t: Translator, key: ItemEditConflict['key']) {
  return key.startsWith('prompt:')
    ? languageLabel(t, key.slice('prompt:'.length))
    : t(fieldLabels[key as keyof typeof fieldLabels]);
}

function ConflictValue({ conflict, value, t }: { conflict: ItemEditConflict; value: ItemEditConflict['draft']; t: Translator }) {
  if (Array.isArray(value)) {
    return <ol className="item-edit-conflict-images">{value.map(image => (
      <li key={image.id}>
        <img src={mediaUrl(imageThumbnailPath(image) || image.original_path)} alt="" />
        {image.role === 'reference_image' ? t('reference') : t('result')}
      </li>
    ))}</ol>;
  }
  return <span className="item-edit-conflict-value">
    {conflict.key === 'archived' ? t(value === 'true' ? 'scopeArchived' : 'allReferences') : conflict.key === 'favorite' ? t(value === 'true' ? 'favorite' : 'unfavorite') : value ? (conflict.key === 'originalLanguage' ? languageLabel(t, value) : value) : t('itemEditEmptyValue')}
  </span>;
}

export default function ItemEditConflictPanel({
  conflicts, t, onContinue, onCancel, busy = false,
}: {
  conflicts: ItemEditConflict[];
  t: Translator;
  onContinue: (keepDraft: Set<ItemEditConflict['key']>) => void;
  onCancel: () => void;
  busy?: boolean;
}) {
  const [choices, setChoices] = useState<Partial<Record<ItemEditConflict['key'], 'draft' | 'library'>>>({});
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus(); }, []);
  const ready = conflicts.every(conflict => choices[conflict.key]);
  return (
    <section className="item-edit-conflict">
      <h3 ref={heading} tabIndex={-1}>{t('itemEditConflictTitle')}</h3>
      <p>{t('itemEditConflictHelp')}</p>
      {conflicts.map(conflict => (
        <fieldset key={conflict.key} disabled={busy}>
          <legend>{conflictLabel(t, conflict.key)}</legend>
          <div className="item-edit-conflict-versions">
            {(['library', 'draft'] as const).map(version => (
              <label key={version}>
                <span>
                  <input
                    type="radio"
                    name={'item-edit-' + conflict.key}
                    checked={choices[conflict.key] === version}
                    disabled={version === 'draft' && conflict.draftAvailable === false}
                    onChange={() => setChoices(previous => ({ ...previous, [conflict.key]: version }))}
                  />
                  {t(version === 'draft' ? 'itemEditUseDraft' : 'itemEditUseLibrary')}
                </span>
                <ConflictValue conflict={conflict} value={conflict[version]} t={t} />
              </label>
            ))}
          </div>
          {conflict.draftAvailable === false && <p>{t(conflict.key === 'prompts' ? 'itemEditLastPrompt' : 'itemEditVersionUnavailable')}</p>}
        </fieldset>
      ))}
      <div className="item-edit-conflict-actions">
        <button type="button" className="secondary" disabled={busy} onClick={onCancel}>{t('cancel')}</button>
        <button type="button" className="primary" disabled={!ready || busy} onClick={() => onContinue(new Set(conflicts.filter(conflict => choices[conflict.key] === 'draft').map(conflict => conflict.key)))}>{t('itemEditApplyChoices')}</button>
      </div>
    </section>
  );
}
