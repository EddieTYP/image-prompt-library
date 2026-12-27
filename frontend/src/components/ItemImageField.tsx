import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ImagePlus, X } from 'lucide-react';
import type { Translator } from '../utils/i18n';

// Check the browser preview against the server limits before creating a work.
const maxBytes = 30 * 1024 * 1024;
const maxPixels = 16_000_000;

export function useItemImage(initialImages?: File[]) {
  const [file, setFile] = useState<File>();
  const [pending, setPending] = useState<File>();
  const [error, setError] = useState<'imageUnreadable' | 'imageTooLarge' | 'oneImageAtATime'>();
  const choose = useCallback((files: FileList | File[] | null) => {
    if (!files?.length) return;
    const next = files[0];
    if (files.length !== 1) setError('oneImageAtATime');
    else if (next.size > maxBytes) setError('imageTooLarge');
    else if (next.size === 0 || (next.type && !next.type.startsWith('image/')) || next.type === 'image/svg+xml') setError('imageUnreadable');
    else {
      setError(undefined);
      setPending(next);
      return;
    }
    setPending(undefined);
  }, []);

  useEffect(() => { if (initialImages) choose(initialImages); }, [initialImages, choose]);

  useEffect(() => {
    if (!pending) return;
    const image = new Image();
    const url = URL.createObjectURL(pending);
    image.onload = () => {
      if (image.naturalWidth * image.naturalHeight > maxPixels) setError('imageTooLarge');
      else setFile(pending);
      setPending(undefined);
    };
    image.onerror = () => {
      setError('imageUnreadable');
      setPending(undefined);
    };
    image.src = url;
    return () => {
      image.onload = image.onerror = null;
      URL.revokeObjectURL(url);
    };
  }, [pending]);

  const clear = () => {
    setPending(undefined);
    setFile(undefined);
    setError(undefined);
  };
  return { file, choose, clear, error, checking: Boolean(pending) };
}

export default function ItemImageField({ selection, className, title, hint, required, existingPreview, t }: {
  selection: ReturnType<typeof useItemImage>;
  className: 'result-drop-zone' | 'reference-drop-zone';
  title: string;
  hint: string;
  required?: boolean;
  existingPreview?: string;
  t: Translator;
}) {
  const { file, choose, checking, error } = selection;
  const input = useRef<HTMLInputElement>(null);
  const [hover, setHover] = useState(false);
  const thumbnail = useRef<HTMLImageElement>(null);
  // Set the local source in the same commit as the image, before its first paint.
  useLayoutEffect(() => {
    if (!file || !thumbnail.current) return;
    const url = URL.createObjectURL(file);
    thumbnail.current.src = url;
    return () => URL.revokeObjectURL(url);
  }, [file]);

  const replacement = className === 'result-drop-zone' ? t('replaceResultFile') : t('replaceReferenceFile');
  return (
    <div className={`editor-image-field ${className}${file ? ' has-file' : existingPreview ? ' has-saved-image' : ''}${hover ? ' is-over' : ''}`}
      onDragOver={event => {
        if (!event.dataTransfer.types.includes('Files')) return;
        event.preventDefault();
        if (input.current?.matches(':disabled')) return;
        event.dataTransfer.dropEffect = 'copy';
        setHover(true);
      }}
      onDragLeave={event => {
        if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) setHover(false);
      }}
      onDrop={event => {
        event.preventDefault();
        setHover(false);
        if (!input.current?.matches(':disabled')) choose(event.dataTransfer.files);
      }}>
      <label className="drop-zone">
        {file ? <img key="local" ref={thumbnail} className="local-image-preview" alt="" />
          : existingPreview ? <img key="saved" src={existingPreview} className="local-image-preview" alt={t('primaryImage')} />
            : <ImagePlus size={23} aria-hidden="true" />}
        <span className="file-copy">
          <strong>{file ? replacement : title}</strong>
          <span role="status" title={file?.name}>{checking ? t('readingReference') : file?.name || hint}</span>
        </span>
        <input ref={input} type="file" accept="image/*" required={required} aria-label={file ? replacement : title}
          onPaste={event => {
            if (event.clipboardData.files.length) {
              event.preventDefault();
              choose(event.clipboardData.files);
            }
          }}
          onChange={event => {
            choose(event.currentTarget.files);
            event.currentTarget.value = '';
          }} />
      </label>
      {(file || checking || error) && (
        <button className="remove-file" type="button" aria-label={file ? t('removeImage') + ' · ' + file.name : t('cancel')}
          onClick={() => { selection.clear(); input.current?.focus({ preventScroll: true }); }}>
          <X size={18} aria-hidden="true" />
        </button>
      )}
      {error && <p className="form-error" role="alert">{t(error)}{file && ' ' + t('imageSelectionKept')}</p>}
    </div>
  );
}
