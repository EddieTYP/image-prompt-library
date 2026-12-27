import { useId, useLayoutEffect, useRef, useState } from 'react';
import { ChevronsLeftRight, Columns2, Grid2x2, Moon, Sun, X } from 'lucide-react';
import { mediaUrl } from '../api/client';
import type { UiLanguage } from '../types';
import '../edit-comparison.css';

const copy = {
  en: {
    compare: 'Compare', original: 'Original', version: 'Version', close: 'Close comparison',
    split: 'Drag to compare', checker: 'Transparency grid', dark: 'Dark background', light: 'Light background',
    error: 'One of the images could not be loaded.',
  },
  zh_hant: {
    compare: '對照', original: '原圖', version: '版本', close: '關閉對照',
    split: '拖動分隔線對照', checker: '透明格紋', dark: '深色背景', light: '淺色背景',
    error: '未能載入其中一張圖片。',
  },
  zh_hans: {
    compare: '对照', original: '原图', version: '版本', close: '关闭对照',
    split: '拖动分隔线对照', checker: '透明网格', dark: '深色背景', light: '浅色背景',
    error: '无法加载其中一张图片。',
  },
};

interface Props {
  language: UiLanguage;
  original: string;
  selected: string;
  version: number;
  originalLabel?: string;
  selectedLabel?: string;
  disabled: boolean;
}

function ComparisonView({ original, selected, language, version, originalLabel, selectedLabel, onClose }: Props & { onClose: () => void }) {
  const t = copy[language];
  const dialog = useRef<HTMLDialogElement>(null);
  const slider = useRef<HTMLInputElement>(null);
  const heading = useId();
  const [split, setSplit] = useState(50);
  const [surface, setSurface] = useState<'checker' | 'light' | 'dark'>('checker');
  const [dimensions, setDimensions] = useState<{ width: number; height: number }[]>([]);
  const [failed, setFailed] = useState(false);
  const ready = Boolean(dimensions[0] && dimensions[1]) && !failed;
  const label = selectedLabel || t.version + ' ' + version;
  const baseline = originalLabel || t.original;
  // Align the centre of both frames. Bound the divider to the wider rendered
  // image, leaving no dead travel in the margins of portrait images.
  const ratios = ready ? dimensions.map(d => d.width / d.height) : [1];
  const extent = (index: number) => ready && dimensions[index].width + ' × ' + dimensions[index].height;
  useLayoutEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);
  useLayoutEffect(() => {
    if (ready && dialog.current?.querySelector('button') === document.activeElement) {
      slider.current?.focus({ preventScroll: true });
    }
  }, [ready]);

  return <dialog className="edit-comparison" ref={dialog} aria-labelledby={heading}
    onKeyDown={event => event.stopPropagation()}
    onCancel={event => { event.preventDefault(); onClose(); }}
    onClick={event => {
      if (event.target !== event.currentTarget) return;
      const box = event.currentTarget.getBoundingClientRect();
      if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) onClose();
    }}>
    <header>
      <h2 id={heading}>{t.compare}</h2>
      {([['checker', Grid2x2], ['light', Sun], ['dark', Moon]] as const).map(([value, Icon]) => (
        <button key={value} type="button" title={t[value]} aria-label={t[value]} aria-pressed={surface === value}
          onClick={() => setSurface(value)}><Icon size={17} aria-hidden="true" /></button>
      ))}
      <button type="button" title={t.close} aria-label={t.close} onClick={onClose}><X size={21} aria-hidden="true" /></button>
    </header>
    <div className="edit-comparison-space" data-surface={surface}>
    <div className="edit-comparison-stage" data-surface={surface} aria-busy={!ready && !failed}
      style={ready ? {
        width: `min(100cqw, ${Math.max(...ratios) * 100}cqh)`,
        height: `min(100cqh, ${100 / Math.min(...ratios)}cqw)`,
      } : { width: '100%' }}>
      {[original, selected].map((path, index) => (
        <img key={path} alt={index ? label : baseline} draggable={false} src={mediaUrl(path)}
          style={{ visibility: ready ? 'visible' : 'hidden', clipPath: index ? 'inset(0 0 0 ' + split + '%)' : 'inset(0 ' + (100 - split) + '% 0 0)' }}
          onError={() => setFailed(true)} onLoad={event => {
            const { naturalWidth, naturalHeight } = event.currentTarget;
            setDimensions(previous => {
              const next = previous.slice();
              next[index] = { width: naturalWidth, height: naturalHeight };
              return next;
            });
          }} />
      ))}
      {failed && <p role="alert">{t.error}</p>}
      {ready && <>
        <div className="edit-comparison-divider" style={{ left: split + '%' }} aria-hidden="true">
          <ChevronsLeftRight size={20} />
        </div>
        <input ref={slider} type="range" min="0" max="100" value={split} aria-label={t.split}
          aria-valuetext={split + '%'}
          onChange={event => setSplit(event.target.valueAsNumber)} />
      </>}
    </div>
    </div>
    <footer><span>{baseline} <small>{extent(0)}</small></span><span>{label} <small>{extent(1)}</small></span></footer>
  </dialog>;
}

export function EditComparison(props: Props) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  return <>
    <button className="image-edit-compare" type="button" disabled={props.disabled} ref={button} aria-haspopup="dialog"
      title={copy[props.language].compare} aria-label={copy[props.language].compare}
      onClick={() => setOpen(true)}><Columns2 size={17} aria-hidden="true" /><span>{copy[props.language].compare}</span></button>
    {open && <ComparisonView {...props} onClose={() => {
      setOpen(false);
      requestAnimationFrame(() => button.current?.focus({ preventScroll: true }));
    }} />}
  </>;
}
