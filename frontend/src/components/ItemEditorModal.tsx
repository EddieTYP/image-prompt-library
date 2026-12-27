import { useUnsavedChanges } from '../hooks/useUnsavedChanges';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, Star, Trash2, X } from 'lucide-react';
import { api, mediaUrl } from '../api/client';
import { newRequestId } from '../utils/generationSubmission';
import { useModalFocus } from '../hooks/useModalFocus';
import type { ClusterRecord, ImageRecord, ItemCreate, ItemDetail, TagRecord, TitleSuggestionProvider, UiLanguage, UploadImageRole } from '../types';
import { imageThumbnailPath } from '../utils/images';
import type { Translator } from '../utils/i18n';
import SuggestedTitleField from './SuggestedTitleField';
import ItemImageField, { useItemImage } from './ItemImageField';
import ItemEditConflictPanel from './ItemEditConflictPanel';
import { creationBaseline, dirtyItemEdits, editTags, itemCreateFromEdits, itemOriginalLanguage, itemPromptText, resolveItemEdits, saveItemEdits, statusOf, traditionalPromptLanguage, type ItemConflictResult, type ItemEditConflict, type ItemEdits } from '../utils/itemEdits';

const traditionalText = (item?: ItemDetail) => itemPromptText(item, traditionalPromptLanguage(item));

function editorLanguage(item: ItemDetail | undefined, uiLanguage: UiLanguage): UiLanguage {
  const language = itemOriginalLanguage(item);
  if (language === 'original') return 'zh_hant';
  return language === 'zh_hant' || language === 'zh_hans' || language === 'en' ? language : uiLanguage;
}

export default function ItemEditorModal({
  item,
  initialImages,
  uiLanguage,
  t,
  clusters,
  tags: existingTags,
  defaultAiProvider,
  onClose,
  onSaved,
  onDeleted,
  allowDelete = true,
}: {
  item?: ItemDetail;
  initialImages?: File[];
  uiLanguage: UiLanguage;
  t: Translator;
  clusters: ClusterRecord[];
  tags: TagRecord[];
  defaultAiProvider: TitleSuggestionProvider;
  onClose: () => void;
  onSaved: () => void;
  onDeleted: () => void;
  allowDelete?: boolean;
}) {
  const [persistedItem, setPersistedItem] = useState(item);
  const [title, setTitle] = useState(item?.title || '');
  const [model, setModel] = useState(item?.model ?? 'ChatGPT');
  const [author, setAuthor] = useState(item?.author || '');
  const [focusTitle] = useState(() => typeof window === 'undefined' || !window.matchMedia('(max-width: 760px), (pointer: coarse)').matches);
  const [sourceUrl, setSourceUrl] = useState(item?.source_url || '');
  const [notes, setNotes] = useState(item?.notes || '');
  const [cluster, setCluster] = useState(item?.cluster?.name || '');
  const [tags, setTags] = useState(item?.tags.map(t => t.name).join(', ') || '');
  const [zhHantPrompt, setZhHantPrompt] = useState(traditionalText(item));
  const [zhHansPrompt, setZhHansPrompt] = useState(itemPromptText(item, 'zh_hans'));
  const [englishPrompt, setEnglishPrompt] = useState(itemPromptText(item, 'en'));
  const [activeLanguage, setActiveLanguage] = useState(() => editorLanguage(item, uiLanguage));
  const [originalLanguage, setOriginalLanguage] = useState(itemOriginalLanguage(item) || uiLanguage);
  const resultChoice = useItemImage(initialImages);
  const referenceChoice = useItemImage();
  const resultFile = resultChoice.file;
  const referenceFile = referenceChoice.file;
  const checkingImages = resultChoice.checking || referenceChoice.checking;
  const imageIssue = (!resultFile && resultChoice.error) || (!referenceFile && referenceChoice.error);
  const [imageDrafts, setImageDrafts] = useState<ImageRecord[]>(item?.images || []);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [isClosing, setIsClosing] = useState(false);
  const [conflict, setConflict] = useState<ItemConflictResult>();
  const [deletedRemotely, setDeletedRemotely] = useState(false);
  const saveInFlight = useRef(false);
  const pendingCreate = useRef<{ key: string; payload: ItemCreate }>(undefined);

  const beginClose = () => {
    if (isClosing) return;
    setIsClosing(true);
    onClose();
  };
  const handleClose = () => {
    if (isClosing || saving || deleting || saveInFlight.current) return;
    if (isDirty && !window.confirm(t('itemEditDiscardDraft'))) return;
    beginClose();
  };
  const editorFallbackSelector = '.card-open-hit, .add-fab, .empty-primary';
  const { containerRef: editorDialogRef, handleModalKeyDown } = useModalFocus<HTMLDivElement>(handleClose, { fallbackFocusSelector: editorFallbackSelector });
  useEffect(() => {
    if (saving || deleting) editorDialogRef.current?.focus({ preventScroll: true });
  }, [saving, deleting]);

  const traditionalLanguage = traditionalPromptLanguage(persistedItem);
  const hasExistingResultImage = !deletedRemotely && imageDrafts.some(image => image.role !== 'reference_image');
  const onlyResult = hasExistingResultImage && imageDrafts.length === 1 ? imageDrafts[0] : undefined;
  const hasPrompt = Boolean(zhHantPrompt.trim() || zhHansPrompt.trim() || englishPrompt.trim()
    || persistedItem?.prompts.some(prompt => !['en', 'zh_hans', traditionalLanguage].includes(prompt.language) && prompt.text.trim()));
  const promptFields = [
    { code: 'zh_hant', language: traditionalLanguage, short: '繁中', lang: 'zh-Hant', text: zhHantPrompt, setText: setZhHantPrompt, label: 'traditionalChinesePrompt', placeholder: 'traditionalPromptPlaceholder' },
    { code: 'zh_hans', language: 'zh_hans', short: '简中', lang: 'zh-Hans', text: zhHansPrompt, setText: setZhHansPrompt, label: 'simplifiedChinesePrompt', placeholder: 'simplifiedPromptPlaceholder' },
    { code: 'en', language: 'en', short: 'EN', lang: 'en', text: englishPrompt, setText: setEnglishPrompt, label: 'englishPrompt', placeholder: 'englishPromptPlaceholder' },
  ] as const;
  const promptTexts = { en: englishPrompt.trim(), [traditionalLanguage]: zhHantPrompt.trim(), zh_hans: zhHansPrompt.trim() };
  const textFor = (language: string) => Object.hasOwn(promptTexts, language)
    ? promptTexts[language] : itemPromptText(persistedItem, language).trim();
  const chosenOrigin = textFor(originalLanguage) ? originalLanguage : undefined;
  const currentOrigin = chosenOrigin || persistedItem?.prompts.find(prompt => textFor(prompt.language))?.language
    || Object.keys(promptTexts).find(language => promptTexts[language]);
  const titleSuggestionPrompt = (
    originalLanguage === traditionalLanguage ? zhHantPrompt
      : originalLanguage === 'zh_hans' ? zhHansPrompt
        : englishPrompt
  ).trim() || englishPrompt.trim() || zhHantPrompt.trim() || zhHansPrompt.trim();
  // Creating the metadata can succeed before the first image reaches the server.
  const needsFirstResult = !item && !hasExistingResultImage;
  const missingRequiredImage = needsFirstResult && !resultFile;
  const missingFields = [!title.trim() && t('title'), !hasPrompt && t('gallerySingle'), missingRequiredImage && t('missingImage')].filter(Boolean);
  const [saveError, setSaveError] = useState('');
  const filteredClusters = useMemo(() => {
    const query = cluster.trim().toLowerCase();
    if (!query) return clusters.slice(0, 8);
    return clusters.filter(c => c.name.toLowerCase().includes(query)).slice(0, 8);
  }, [cluster, clusters]);
  const filteredTags = useMemo(() => {
    const selected = new Set(tags.split(',').map(t => t.trim()).filter(Boolean));
    const query = tags.split(',').pop()?.trim().toLowerCase() || '';
    return existingTags
      .filter(tag => !selected.has(tag.name) && (!query || tag.name.toLowerCase().includes(query)))
      .slice(0, 10);
  }, [tags, existingTags]);
  const addSuggestedTag = (tagName: string) => {
    const parts = tags.split(',').map(t => t.trim()).filter(Boolean);
    const selected = new Set(parts);
    selected.add(tagName);
    setTags(Array.from(selected).join(', '));
  };
  const primaryImageId = imageDrafts.find(image => image.role !== 'reference_image')?.id;
  const draft: ItemEdits = {
    fields: {
      title: title.trim(),
      model: model.trim() || (persistedItem ? persistedItem.model.trim() : 'ChatGPT'),
      author: author.trim() || null,
      source_url: sourceUrl.trim() || null,
      notes: notes.trim() || null,
      cluster_name: cluster.trim() || null,
      tags: editTags(tags.split(',')),
    },
    promptTexts,
    // A fallback after clearing the source is only a preview. Resolve it after
    // conflict choices, when we know which languages have actually survived.
    originalLanguage: chosenOrigin !== itemOriginalLanguage(persistedItem) ? chosenOrigin : undefined,
    images: persistedItem ? imageDrafts : undefined,
  };
  const edits = persistedItem ? dirtyItemEdits(persistedItem, draft) : draft;
  const isDirty = Boolean(checkingImages || resultFile || referenceFile || conflict || deletedRemotely || (persistedItem
    ? edits.originalLanguage || edits.images || Object.keys(edits.fields || {}).length || Object.keys(edits.promptTexts || {}).length
    : title || model !== 'ChatGPT' || author || sourceUrl || notes || cluster || tags || hasPrompt));
  useUnsavedChanges(!isClosing && isDirty);
  const normalizeImageDrafts = (images: ImageRecord[]) => [
    ...images.filter(image => image.role !== 'reference_image'),
    ...images.filter(image => image.role === 'reference_image'),
  ];
  const updateImageRole = (imageId: string, role: UploadImageRole) => {
    setSaveError('');
    const image = imageDrafts.find(candidate => candidate.id === imageId);
    if (!image || image.role === role) return;
    if (image.role !== 'reference_image' && role === 'reference_image' && imageDrafts.filter(candidate => candidate.role !== 'reference_image').length === 1) {
      setSaveError(t('keepOneResultImage'));
      return;
    }
    setImageDrafts(current => normalizeImageDrafts(current.map(candidate => candidate.id === imageId ? { ...candidate, role } : candidate)));
  };
  const moveImage = (imageId: string, direction: -1 | 1) => {
    setImageDrafts(current => {
      const index = current.findIndex(image => image.id === imageId);
      if (index < 0) return current;
      const role = current[index].role || 'result_image';
      const sameRoleIndexes = current.map((image, candidateIndex) => ({ image, candidateIndex }))
        .filter(candidate => (candidate.image.role || 'result_image') === role)
        .map(candidate => candidate.candidateIndex);
      const roleIndex = sameRoleIndexes.indexOf(index);
      const swapIndex = sameRoleIndexes[roleIndex + direction];
      if (swapIndex === undefined) return current;
      const next = [...current];
      [next[index], next[swapIndex]] = [next[swapIndex], next[index]];
      return next;
    });
  };
  const makePrimaryImage = (imageId: string) => {
    setImageDrafts(current => {
      const selected = current.find(image => image.id === imageId && image.role !== 'reference_image');
      if (!selected) return current;
      return [selected, ...current.filter(image => image.id !== imageId)];
    });
  };
  const removeImage = (imageId: string) => {
    setSaveError('');
    const image = imageDrafts.find(candidate => candidate.id === imageId);
    if (image?.role !== 'reference_image' && imageDrafts.filter(candidate => candidate.role !== 'reference_image').length === 1) {
      setSaveError(t('keepOneResultImage'));
      return;
    }
    setImageDrafts(current => current.filter(candidate => candidate.id !== imageId));
  };

  const loadSavedItem = (saved: ItemDetail) => {
    setPersistedItem(saved);
    setTitle(saved.title);
    setModel(saved.model);
    setAuthor(saved.author || '');
    setSourceUrl(saved.source_url || '');
    setNotes(saved.notes || '');
    setCluster(saved.cluster?.name || '');
    setTags(saved.tags.map(tag => tag.name).join(', '));
    setEnglishPrompt(itemPromptText(saved, 'en'));
    setZhHantPrompt(traditionalText(saved));
    setZhHansPrompt(itemPromptText(saved, 'zh_hans'));
    setOriginalLanguage(itemOriginalLanguage(saved) || 'en');
    setImageDrafts(saved.images);
  };

  const save = async (base = persistedItem, changes = edits) => {
    if (isClosing || !title.trim() || !hasPrompt || missingRequiredImage || checkingImages || imageIssue || saveInFlight.current || deleting) return;
    saveInFlight.current = true;
    setSaving(true);
    setSaveError('');
    try {
      let saved: ItemDetail;
      if (!base || deletedRemotely) {
        const payload = itemCreateFromEdits(base, changes);
        const attempt = pendingCreate.current ??= { key: newRequestId(), payload };
        try {
          saved = await api.createItem(attempt.payload, attempt.key);
        } catch (error) {
          const status = statusOf(error);
          if (typeof status !== 'number' || status >= 500) {
            setSaveError(t('itemCreateInterrupted'));
            return;
          }
          pendingCreate.current = undefined;
          if (status === 410) {
            setDeletedRemotely(true);
            return;
          }
          throw error;
        }
        pendingCreate.current = undefined;
        setDeletedRemotely(false);
        if (JSON.stringify(attempt.payload) !== JSON.stringify(payload)) {
          base = creationBaseline(saved, attempt.payload);
          setPersistedItem(base);
          setImageDrafts(saved.images);
          const changedTexts = Object.fromEntries(Object.entries(promptTexts).filter(([language, text]) =>
            text !== (attempt.payload.prompts.find(prompt => prompt.language === language)?.text || '')));
          changes = { ...draft, promptTexts: changedTexts, images: undefined };
        } else {
          base = undefined;
        }
      } else {
        saved = base;
      }

      if (base) {
        const outcome = await saveItemEdits(api, base, changes);
        if (outcome.status === 'conflict') {
          setConflict(outcome);
          return;
        }
        if (outcome.status === 'busy') {
          setSaveError(t('itemEditChangedAgain'));
          return;
        }
        setConflict(undefined);
        if (outcome.status === 'deleted') {
          // Keep all form values and selected File objects for Save as new.
          setDeletedRemotely(true);
          return;
        }
        saved = outcome.item;
      }

      loadSavedItem(saved);
      let resultUploaded = false;
      try {
        if (resultFile) {
          await api.uploadImage(saved.id, resultFile, 'result_image');
          resultUploaded = true;
        }
        if (referenceFile) {
          await api.uploadImage(saved.id, referenceFile, 'reference_image');
        }
      } catch (error) {
        // A completed metadata write is safe to retry in place. Never roll it back over changes made in another tab.
        let deleted = statusOf(error) === 404;
        const reconciled = await api.item(saved.id).catch(error => {
          if (statusOf(error) === 404) deleted = true;
          return undefined;
        });
        if (reconciled) loadSavedItem(reconciled);
        if (deleted) {
          setDeletedRemotely(true);
        } else if (statusOf(error) === 410) {
          resultChoice.clear();
          if (resultUploaded || !resultFile) referenceChoice.clear();
          setSaveError(t('itemUploadRemoved'));
        } else {
          if (resultUploaded) resultChoice.clear();
          setSaveError(t('savePartiallyCompleted'));
        }
        onSaved();
        return;
      }
      resultChoice.clear();
      referenceChoice.clear();
      onSaved();
      beginClose();
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : t('saveFailed'));
    } finally {
      saveInFlight.current = false;
      setSaving(false);
    }
  };

  const applyChoices = (keepDraft: Set<ItemEditConflict['key']>) => {
    if (!conflict) return;
    void save(conflict.current, resolveItemEdits(conflict, keepDraft));
  };

  const deleteReference = async () => {
    if (!allowDelete || !persistedItem || deleting || saving) return;
    if (conflict || deletedRemotely) return;
    if (!persistedItem.etag) {
      setSaveError(t('itemDeleteChanged'));
      return;
    }
    if (!confirm(t('deleteReferenceConfirm'))) return;
    setDeleting(true);
    try {
      await api.deleteItem(persistedItem.id, persistedItem.etag);
      onDeleted();
      beginClose();
    } catch (error) {
      setSaveError(t(statusOf(error) === 412 ? 'itemDeleteChanged' : 'deleteFailed'));
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className={`modal-backdrop${isClosing ? ' is-closing' : ''}`} onClick={handleClose}
      onDragOver={event => { if (event.dataTransfer.types.includes('Files')) event.preventDefault(); }}
      onDrop={event => event.preventDefault()}>
      <div
        ref={editorDialogRef}
        className="editor modal polished-modal"
        onClick={event => event.stopPropagation()}
        onKeyDown={handleModalKeyDown}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="reference-editor-title"
      >
        <button className="close" onClick={handleClose} aria-label={t('close')}>
          <X size={20} strokeWidth={2.25} />
        </button>
        <div className="editor-head">
          <h2 id="reference-editor-title" tabIndex={-1} data-modal-initial-focus={!focusTitle || undefined}>{persistedItem ? t('editPromptCard') : t('addPromptCard')}</h2>
          {needsFirstResult && <p id="item-requirements" role="status">{checkingImages ? t('readingReference') : imageIssue ? t('reviewImageSelection') : missingFields.length === 3 ? t('referenceRequirements')
            : missingFields.length ? t('missingForSave').replace('${fields}', missingFields.join(' · ')) : t('readyToSave')}</p>}
        </div>

        {conflict ? (
          <ItemEditConflictPanel key={conflict.current.etag} t={t} conflicts={conflict.conflicts} busy={saving} onContinue={applyChoices} onCancel={() => setConflict(undefined)} />
        ) : <fieldset className="editor-grid" disabled={saving || deleting}>
          <SuggestedTitleField className="field field-title" value={title} promptText={titleSuggestionPrompt} provider={defaultAiProvider} t={t} onChange={setTitle} autoFocus={focusTitle} />
          <div className="field prompt-field editor-prompt">
            <div className="editor-prompt-head">
              <span>{t('gallerySingle')}</span>
              <div className="editor-prompt-tabs" role="tablist" aria-label={t('promptLanguage')}
                onKeyDown={event => {
                  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
                  event.preventDefault();
                  const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role=tab]'));
                  const current = tabs.indexOf(document.activeElement as HTMLButtonElement);
                  const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1
                    : (current + (event.key === 'ArrowLeft' ? -1 : 1) + tabs.length) % tabs.length;
                  tabs[next]?.click();
                  tabs[next]?.focus();
                }}>
                {promptFields.map(field => (
                  <button type="button" key={field.code} role="tab" data-language={field.code}
                    id={`editor-tab-${field.code}`} aria-controls={`editor-prompt-${field.code}`}
                    aria-label={t(field.label)} aria-selected={activeLanguage === field.code}
                    tabIndex={activeLanguage === field.code ? 0 : -1}
                    onClick={() => setActiveLanguage(field.code)}>
                    {field.short}
                    {field.text.trim() && <i aria-hidden="true" />}
                  </button>
                ))}
              </div>
            </div>
            {promptFields.map(field => (
              <div role="tabpanel" className="editor-prompt-body" key={field.code}
                hidden={activeLanguage !== field.code} id={`editor-prompt-${field.code}`}
                aria-labelledby={`editor-tab-${field.code}`}>
                <textarea aria-label={t(field.label)} lang={field.lang} placeholder={t(field.placeholder)}
                  value={field.text} onChange={event => {
                    if (!hasPrompt && event.target.value.trim()) setOriginalLanguage(field.language);
                    field.setText(event.target.value);
                  }} />
                {field.text.trim() && promptFields.filter(candidate => candidate.text.trim()).length > 1 && (
                  <button type="button" className={`origin-marker ${currentOrigin === field.language ? 'active' : ''}`}
                    aria-pressed={currentOrigin === field.language}
                    onClick={() => setOriginalLanguage(field.language)}>
                    {currentOrigin === field.language ? t('origin') : t('markAsOriginal')}
                  </button>
                )}
              </div>
            ))}
          </div>
          <ItemImageField className="result-drop-zone" selection={resultChoice} t={t} required={missingRequiredImage}
            title={t(hasExistingResultImage ? 'resultImageAlreadySaved' : missingRequiredImage ? 'resultImageRequired' : 'uploadImage')}
            existingPreview={onlyResult ? mediaUrl(imageThumbnailPath(onlyResult) || onlyResult.original_path) : undefined}
            hint={t(onlyResult ? 'keepCurrentPrimary' : 'resultImageHelp')} />
          <label className="field">
            <span>{t('collection')}</span>
            <input list="collection-suggestions" placeholder={t('collectionPlaceholder')} value={cluster} onChange={e => setCluster(e.target.value)} />
            <datalist id="collection-suggestions">
              {filteredClusters.map(collection => <option key={collection.id} value={collection.name} />)}
            </datalist>
          </label>
          <label className="field">
            <span>{t('libraryModelLabel')}</span>
            <input placeholder={t('defaultModel')} value={model} onChange={e => setModel(e.target.value)} />
          </label>
          <details className="editor-metadata" open={Boolean(item)}>
            <summary tabIndex={0}>{t('optionalMetadata')}</summary>
            <div className="editor-metadata-fields">
              <label className="field">
                <span>{t('author')}</span>
                <input placeholder={t('galleryAddAuthor')} value={author} onChange={e => setAuthor(e.target.value)} />
              </label>
              <label className="field">
                <span>{t('sourceUrl')}</span>
                <input type="url" placeholder="https://…" value={sourceUrl} onChange={e => setSourceUrl(e.target.value)} />
              </label>
              <label className="field tag-field">
                <span>{t('tags')}</span>
                <input list="tag-suggestions" placeholder={t('tagsPlaceholder')} value={tags} onChange={e => setTags(e.target.value)} />
                <datalist id="tag-suggestions">
                  {filteredTags.map(tag => <option key={tag.id} value={tag.name} />)}
                </datalist>
                {filteredTags.length > 0 && (
                  <div className="tag-suggestions" aria-label={t('existingTagSuggestions')}>
                    {filteredTags.map(tag => <button type="button" key={tag.id} onClick={() => addSuggestedTag(tag.name)}>#{tag.name}</button>)}
                  </div>
                )}
              </label>
              <label className="field prompt-field notes-field">
                <span>{t('notes')}</span>
                <textarea placeholder={t('addNote')} value={notes} onChange={e => setNotes(e.target.value)} />
              </label>
            </div>
          </details>
          {persistedItem && !deletedRemotely && !onlyResult && imageDrafts.length > 0 && (
            <section className="item-image-manager" aria-labelledby="item-image-manager-title">
              <header>
                <span>
                  <strong id="item-image-manager-title">{t('itemImages')}</strong>
                  <small>{t('imageManagerHelp')}</small>
                </span>
                <b>{imageDrafts.length}</b>
              </header>
              <div className="item-image-manager-list">
                {imageDrafts.map((image, index) => {
                  const role = image.role || 'result_image';
                  const sameRole = imageDrafts.filter(candidate => (candidate.role || 'result_image') === role);
                  const roleIndex = sameRole.findIndex(candidate => candidate.id === image.id);
                  const isPrimary = image.id === primaryImageId;
                  const canReorder = sameRole.length > 1;
                  const lastResult = role === 'result_image' && !canReorder;
                  return (
                    <article className={`item-image-manager-row${canReorder ? ' can-reorder' : ''}`} key={image.id}>
                      <img className="item-image-manager-preview" src={mediaUrl(imageThumbnailPath(image) || image.original_path)} alt="" />
                      <label>
                        <span>
                          <span>{index + 1}</span>
                          {isPrimary ? <strong>{t('primaryImage')}</strong> : t('imageRole')}
                        </span>
                        <select value={role} disabled={lastResult} title={lastResult ? t('keepOneResultImage') : undefined} onChange={event => updateImageRole(image.id, event.target.value as UploadImageRole)}>
                          <option value="result_image">{t('result')}</option>
                          <option value="reference_image">{t('reference')}</option>
                        </select>
                      </label>
                      <div className="item-image-manager-actions">
                        {canReorder && <>
                          {role === 'result_image' && (
                            <button type="button" onClick={() => makePrimaryImage(image.id)} disabled={isPrimary} aria-pressed={isPrimary}
                              aria-label={t('setPrimaryImage')} title={t(isPrimary ? 'primaryImage' : 'setPrimaryImage')}>
                              <Star size={17} fill={isPrimary ? 'currentColor' : 'none'} />
                            </button>
                          )}
                          <button type="button" onClick={() => moveImage(image.id, -1)} disabled={roleIndex <= 0}
                            aria-label={t('moveImageEarlier')} title={t('moveImageEarlier')}><ChevronUp size={19} /></button>
                          <button type="button" onClick={() => moveImage(image.id, 1)} disabled={roleIndex >= sameRole.length - 1}
                            aria-label={t('moveImageLater')} title={t('moveImageLater')}><ChevronDown size={19} /></button>
                        </>}
                        <button type="button" className="remove" onClick={() => removeImage(image.id)} disabled={lastResult}
                          aria-label={t('removeImage')} title={t(lastResult ? 'keepOneResultImage' : 'removeImage')}><Trash2 size={17} /></button>
                      </div>
                    </article>
                  );
                })}
              </div>
            </section>
          )}
          <ItemImageField className="reference-drop-zone" selection={referenceChoice} t={t}
            title={t('referencePhotoOptional')} hint={t('referencePhotoHelp')} />
        </fieldset>}

        {deletedRemotely && <p className="form-error" role="status">{t('itemEditDeletedHelp')}</p>}
        {saveError && <p className="form-error" role="alert">{saveError}</p>}

        {!conflict && <div className="editor-actions">
          {allowDelete && persistedItem && !deletedRemotely && <button className="danger" disabled={deleting || saving} onClick={deleteReference}><Trash2 size={16} /> {t('deleteReference')}</button>}
          <button className="secondary" disabled={deleting || saving} onClick={handleClose}>{t('cancel')}</button>
          <button className="primary" aria-describedby={needsFirstResult ? 'item-requirements' : undefined} disabled={!title.trim() || !hasPrompt || missingRequiredImage || checkingImages || Boolean(imageIssue) || saving || deleting} onClick={() => void save()}>{saving ? t('saving') : t(deletedRemotely ? 'itemEditSaveAsNew' : 'saveReference')}</button>
        </div>}
      </div>
    </div>
  );
}
