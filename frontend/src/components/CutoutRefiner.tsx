import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { Eraser, Eye, Grid2x2, Hand, Lasso, Moon, Paintbrush, Redo2, Sun, Undo2, X, ZoomIn, ZoomOut } from 'lucide-react';
import { clipOutline, clipStrokePoint } from '../utils/images';
import { mediaUrl } from '../api/client';
import type { GenerationJobRecord, UiLanguage } from '../types';
import '../cutout-refiner.css';

const copy = {
  en: {
    isolate: 'Keep inside', outline: 'Draw around what you want to keep. Release to clear the outside.',
    outlineKeys: 'Arrows move. Space adds a point. Enter finishes. Esc cancels.',
    title: 'Refine edges', original: 'Show original', fit: 'Fit image', manual: 'Manual cutout', local: 'Local · no AI requests', hide: 'Remove', restore: 'Restore', pan: 'Pan',
    undo: 'Undo', redo: 'Redo', plus: 'Zoom in', minus: 'Zoom out', brush: 'Brush size', close: 'Close',
    save: 'Create version', saving: 'Applying…', failed: 'The matching original is unavailable. This version is unchanged.',
    checker: 'Transparency grid', light: 'Light background', dark: 'Dark background', discard: 'Discard brush strokes?',
    keep: 'Keep editing', leave: 'Discard', canvas: 'Cutout brush. Use arrows to move and Space to paint.',
    limit: 'Save this version before adding more strokes.',
  },
  zh_hant: {
    isolate: '圈選保留', outline: '沿著要保留的部分畫一圈，放手後會清除外圍。',
    outlineKeys: '方向鍵移動，空白鍵加點，Enter 完成，Esc 取消。',
    title: '修邊', original: '查看原圖', fit: '符合視窗', manual: '手動去背', local: '本機處理 · 不使用 AI 額度', hide: '擦走', restore: '補回', pan: '移動',
    undo: '復原', redo: '重做', plus: '放大', minus: '縮小', brush: '筆刷大小', close: '關閉',
    save: '建立新版本', saving: '套用中…', failed: '無法載入相符的原圖，已保留這個版本。',
    checker: '透明格紋', light: '淺色背景', dark: '深色背景', discard: '放棄剛才的修邊？',
    keep: '繼續修邊', leave: '放棄', canvas: '修邊筆刷。使用方向鍵移動，空白鍵繪畫。',
    limit: '請先建立新版本，再繼續修邊。',
  },
  zh_hans: {
    isolate: '圈选保留', outline: '沿着要保留的部分画一圈，松手后会清除外围。',
    outlineKeys: '方向键移动，空格键加点，Enter 完成，Esc 取消。',
    title: '修边', original: '查看原图', fit: '适合窗口', manual: '手动去背', local: '本地处理 · 不消耗 AI 额度', hide: '擦除', restore: '恢复', pan: '移动',
    undo: '撤销', redo: '重做', plus: '放大', minus: '缩小', brush: '画笔大小', close: '关闭',
    save: '创建新版本', saving: '应用中…', failed: '无法加载匹配的原图，已保留此版本。',
    checker: '透明网格', light: '浅色背景', dark: '深色背景', discard: '放弃刚才的修边？',
    keep: '继续修边', leave: '放弃', canvas: '修边画笔。使用方向键移动，空格键绘画。',
    limit: '请先创建新版本，再继续修边。',
  },
};

type Point = [number, number];
export type Repair = { action: 'hide' | 'restore' | 'keep'; radius: number; points: Point[] };
type Pair = { current: string; source: string };

// Store the actual pixel index in normalized coordinates. Half-pixel ties
// round differently in JS and Python, especially on even-sized originals.
function pixelPoint(value: number, size: number) {
  if (value < 0 || value > 1 || size <= 1) return value;
  return Math.min(size - 1, Math.floor(value * size)) / (size - 1);
}

export function isRefinement(job?: GenerationJobRecord) {
  const mode = (job?.parameters?.image_edit as { mode?: string } | undefined)?.mode;
  return mode === 'refine' || mode === 'local_cutout';
}

export function refinementInput(job?: GenerationJobRecord): Pair | undefined {
  const edit = job?.parameters?.image_edit as { mode?: string } | undefined;
  if (!job?.result_path || (edit?.mode !== 'cutout' && !isRefinement(job))) return;
  const images = job.parameters?.input_images;
  const path = Array.isArray(images) && images[images.length - 1]?.result_path;
  const copies = job.metadata?.reference_image_copies;
  const verified = Array.isArray(images) && images[images.length - 1]?.source_sha256
    || (Array.isArray(copies) && copies.some(copy => copy?.copied_path === path && copy?.sha256));
  if (verified && typeof path === 'string' && path.startsWith('generation-references/' + job.id + '/')) {
    return { current: job.result_path, source: path };
  }
}

export const refinementTitle = (language: UiLanguage) => copy[language].title;

type Props = {
  language: UiLanguage; pair: Pair; active: boolean; busy: boolean; error: string;
  retry?: { label: string; run: () => void };
  onApply: (repairs: Repair[]) => void;
  onClose: () => void;
};

type Preview = { base: HTMLImageElement; original: CanvasPattern; shortSide: number };

function paint(canvas: HTMLCanvasElement, preview: Preview, stroke: Repair) {
  const ctx = canvas.getContext('2d')!;
  const { width, height } = canvas;
  const radius = stroke.radius ? Math.max(1, Math.round(stroke.radius * preview.shortSide)) : 0;
  const diameter = Math.max(1, (2 * radius + 1) * Math.min(width, height) / preview.shortSide);
  ctx.lineCap = ctx.lineJoin = 'round';
  ctx.lineWidth = diameter;
  ctx.beginPath();
  stroke.points.forEach(([x, y], index) => {
    const px = stroke.action === 'keep' ? x * width : x * (width - 1) + .5;
    const py = stroke.action === 'keep' ? y * height : y * (height - 1) + .5;
    if (index) ctx.lineTo(px, py);
    else if (stroke.points.length === 1 && diameter === 1) ctx.rect(Math.floor(px), Math.floor(py), 1, 1);
    else if (stroke.points.length === 1) ctx.arc(px, py, diameter / 2, 0, Math.PI * 2);
    else ctx.moveTo(px, py);
  });
  if (stroke.action === 'keep') {
    ctx.save();
    ctx.globalCompositeOperation = 'destination-in';
    ctx.fillStyle = '#000';
    ctx.fill('evenodd');
    ctx.restore();
    return;
  }
  const draw = () => stroke.points.length === 1 ? ctx.fill() : ctx.stroke();
  ctx.globalCompositeOperation = 'destination-out';
  ctx.fillStyle = ctx.strokeStyle = '#000';
  draw();
  ctx.globalCompositeOperation = 'source-over';
  if (stroke.action === 'restore') {
    ctx.fillStyle = ctx.strokeStyle = preview.original;
    draw();
  }
}

export function CutoutRefiner({ pair, language, active, busy, retry, error, onApply, onClose }: Props) {
  const t = copy[language];
  const dialog = useRef<HTMLDialogElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const brush = useRef<HTMLDivElement>(null);
  const outline = useRef<SVGPolygonElement>(null);
  const pointer = useRef<number | undefined>(undefined);
  const cursor = useRef<Point>([.5, .5]);
  const drawing = useRef<Repair | undefined>(undefined);
  const pan = useRef<number[] | undefined>(undefined);
  const [tool, setTool] = useState<Repair['action']>('hide');
  const [moving, setMoving] = useState(false);
  const zoomCenter = useRef<Point>([.5, .5]);
  const [backdrop, setBackdrop] = useState<'checker' | 'dark' | 'light'>('checker');
  const [radiusPx, setRadiusPx] = useState<number>();
  const [original, setOriginal] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [steps, setSteps] = useState<Repair[]>([]);
  const [undone, setUndone] = useState<Repair[]>([]);
  const [preview, setPreview] = useState<Preview>();
  const [failed, setFailed] = useState(false);
  const [discard, setDiscard] = useState(false);
  const [limit, setLimit] = useState(false);
  const locked = !preview || busy || !!retry || discard;
  const shortSide = preview?.shortSide || 1;
  const maxRadius = Math.floor(shortSide * .15);
  const brushRadius = radiusPx ?? Math.round(shortSide * .04);
  const diameter = brushRadius * 2 + 1;
  const radius = brushRadius / shortSide;
  const title = pair.current === pair.source ? t.manual : t.title;
  const remaining = 10000 - steps.reduce((count, step) => count + step.points.length, 0);
  const detailed = zoom > 1 || diameter <= 3 || steps.some(step => step.action !== 'keep' && step.radius === 0);

  useLayoutEffect(() => {
    const node = dialog.current!;
    if (active) node.showModal();
    return () => node.close();
  }, [active]);

  useEffect(() => {
    let cancelled = false;
    const base = new Image(), source = pair.current === pair.source ? base : new Image();
    base.src = mediaUrl(pair.current);
    if (source !== base) source.src = mediaUrl(pair.source);
    Promise.all([base.decode(), source.decode()]).then(() => {
      if (cancelled) return;
      const { naturalWidth: w, naturalHeight: h } = base;
      if (!w || !h || w !== source.naturalWidth || h !== source.naturalHeight) throw new Error();
      const el = canvas.current!;
      const original = el.getContext('2d')?.createPattern(source, 'no-repeat');
      if (!original) throw new Error();
      cursor.current = [pixelPoint(.5, w), pixelPoint(.5, h)];
      setPreview({ base, original, shortSide: Math.min(w, h) });
    }).catch(() => { if (!cancelled) setFailed(true); });
    return () => { cancelled = true; };
  }, [pair.current, pair.source]);

  // Fit view is inexpensive. Zoom or a precision brush uses source pixels,
  // without keeping a second full-size canvas for Restore.
  useLayoutEffect(() => {
    const el = canvas.current;
    if (!preview || !el) return;
    const { naturalWidth: w, naturalHeight: h } = preview.base;
    const scale = detailed ? 1 : Math.min(1, 2048 / Math.max(w, h));
    const width = Math.max(1, Math.round(w * scale)), height = Math.max(1, Math.round(h * scale));
    if (el.width !== width) el.width = width;
    if (el.height !== height) el.height = height;
    preview.original.setTransform({ a: width / w, d: height / h });
  }, [preview, detailed]);

  const redraw = () => {
    if (!preview || !canvas.current) return;
    const el = canvas.current;
    const ctx = el.getContext('2d')!;
    ctx.clearRect(0, 0, el.width, el.height);
    if (original) {
      ctx.fillStyle = preview.original;
      ctx.fillRect(0, 0, el.width, el.height);
      return;
    }
    ctx.drawImage(preview.base, 0, 0, el.width, el.height);
    for (const stroke of steps) paint(el, preview, stroke);
  };
  useLayoutEffect(redraw, [preview, steps, original, detailed]);

  const position = ([x, y]: Point) => {
    cursor.current = [x, y];
    const ring = brush.current, el = canvas.current;
    if (!ring || !el || !preview) return;
    ring.style.width = (tool === 'keep' ? 8 : Math.max(1, Math.min(el.clientWidth, el.clientHeight) * diameter / shortSide)) + 'px';
    const { naturalWidth: w, naturalHeight: h } = preview.base;
    ring.style.left = ((w - 1) * x + .5) / w * 100 + '%';
    ring.style.top = ((h - 1) * y + .5) / h * 100 + '%';
  };
  useLayoutEffect(() => {
    const node = viewport.current;
    if (!node || !preview || !active) return;
    const fit = () => {
      const el = canvas.current!;
      const scale = zoom * Math.min(node.clientWidth / el.width, node.clientHeight / el.height);
      el.style.width = Math.floor(el.width * scale) + 'px';
      el.style.height = Math.floor(el.height * scale) + 'px';
      node.scrollLeft = zoomCenter.current[0] * el.clientWidth - node.clientWidth / 2;
      node.scrollTop = zoomCenter.current[1] * el.clientHeight - node.clientHeight / 2;
      position(cursor.current);
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(node);
    return () => observer.disconnect();
  }, [zoom, preview, active, detailed]);
  useLayoutEffect(() => position(cursor.current), [radius, tool]);

  const changeZoom = (next: number) => {
    const view = viewport.current!, el = canvas.current!;
    // Preserve the panned area. Moving the pointer to the zoom controls
    // must not change which part of the picture stays in view.
    zoomCenter.current = [
      el.clientWidth > view.clientWidth ? (view.scrollLeft + view.clientWidth / 2) / el.clientWidth : .5,
      el.clientHeight > view.clientHeight ? (view.scrollTop + view.clientHeight / 2) / el.clientHeight : .5,
    ];
    if (next === 1) setMoving(false);
    setZoom(next);
  };
  const location = (event: PointerEvent<HTMLCanvasElement>): Point => {
    const rect = event.currentTarget.getBoundingClientRect();
    const { naturalWidth: w, naturalHeight: h } = preview!.base;
    return [pixelPoint((event.clientX - rect.left) / rect.width, w),
      pixelPoint((event.clientY - rect.top) / rect.height, h)];
  };
  const add = (stroke: Repair) => {
    setUndone([]);
    setSteps(previous => [...previous, stroke]);
  };
  const undo = () => {
    if (locked || original || !steps.length || drawing.current) return;
    setUndone([...undone, steps[steps.length - 1]]);
    setSteps(steps.slice(0, -1));
    setLimit(false);
  };
  const redo = () => {
    if (locked || original || !undone.length || drawing.current) return;
    setSteps([...steps, undone[undone.length - 1]]);
    setUndone(undone.slice(0, -1));
  };
  const trace = ([x, y]: Point) => {
    const node = outline.current;
    if (!node?.ownerSVGElement) return;
    const point = node.ownerSVGElement.createSVGPoint();
    point.x = x; point.y = y;
    node.points.appendItem(point);
  };
  const close = () => {
    if (drawing.current || pan.current) { finish(true); return; }
    if (discard) setDiscard(false);
    else if (steps.length) setDiscard(true);
    else onClose();
  };
  const finish = (cancel: boolean) => {
    const pending = drawing.current;
    drawing.current = undefined;
    pan.current = undefined;
    pointer.current = undefined;
    if (pending?.action === 'keep') {
      outline.current?.points.clear();
      if (cancel) return;
      const points = clipOutline(pending.points);
      if (points.length > remaining) { setLimit(true); return; }
      pending.points = points;
      const area = points.reduce((sum, [x, y], i) => {
        const previous = points[(i + points.length - 1) % points.length];
        return sum + x * previous[1] - y * previous[0];
      }, 0);
      if (points.length < 3 || Math.abs(area) < 1e-8) return;
    }
    if (pending && !cancel) add(pending);
    else if (pending) redraw();
  };
  const canStart = () => {
    if (locked || original || drawing.current || pan.current) return false;
    if (steps.length < 200 && remaining > 0 &&
        (tool !== 'keep' || steps.filter(step => step.action === 'keep').length < 8)) return true;
    setLimit(true);
    return false;
  };

  return createPortal(<dialog className="cutout-refiner" ref={dialog} aria-label={title}
    onCancel={event => { event.preventDefault(); close(); }}
    onKeyDown={event => {
      event.stopPropagation();
      if (event.key === 'Escape' && (drawing.current || pan.current)) {
        event.preventDefault(); finish(true); return;
      }
      if (!locked && !event.metaKey && !event.ctrlKey && !event.altKey && !drawing.current) {
        if (event.key === '[' || event.key === ']') {
          event.preventDefault();
          setRadiusPx(Math.max(0, Math.min(maxRadius, brushRadius + (event.key === '[' ? -1 : 1))));
        }
        if (event.key === '+' || event.key === '=' || event.key === '-' || event.key === '0') {
          event.preventDefault();
          changeZoom(event.key === '0' ? 1 : event.key === '-' ? Math.max(1, zoom / 2) : Math.min(8, zoom * 2));
        }
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'z') {
        event.preventDefault();
        if (event.shiftKey) redo(); else undo();
      }
    }}>
    <header>
      <h2>{title}</h2>
      <span>{t.local}</span>
      <button type="button" className="cutout-original" title={t.original} aria-label={t.original}
        aria-pressed={original} disabled={locked} onClick={() => setOriginal(!original)}>
        <Eye size={17} aria-hidden="true" /><span>{t.original}</span>
      </button>
      <button type="button" title={t.close} aria-label={t.close} onClick={close}><X size={20} /></button>
    </header>
    <div className="cutout-view" data-surface={backdrop} ref={viewport}>
      <div className="cutout-sheet" data-pan={moving} data-original={original}>
        <canvas ref={canvas} aria-label={tool === 'keep' ? t.outlineKeys : t.canvas} tabIndex={locked || original ? -1 : 0}
          onBlur={() => { if (pointer.current === undefined && drawing.current) finish(true); }}
          onPointerDown={event => {
            if (!event.isPrimary || event.button !== 0 || locked || !preview || pointer.current !== undefined) return;
            const el = event.currentTarget;
            if (moving) {
              const view = viewport.current!;
              pan.current = [event.clientX + view.scrollLeft, event.clientY + view.scrollTop];
            } else {
              if (!canStart()) return;
              const point = location(event);
              position(point);
              drawing.current = { action: tool, radius: tool === 'keep' ? 0 : radius, points: [point] };
              if (tool === 'keep') trace(point);
              else paint(el, preview, drawing.current);
            }
            pointer.current = event.pointerId;
            el.setPointerCapture(event.pointerId);
          }}
          onPointerMove={event => {
            if (!event.isPrimary || !preview || (pointer.current !== undefined && pointer.current !== event.pointerId)) return;
            const el = event.currentTarget;
            if (pan.current) {
              const view = viewport.current!;
              view.scrollLeft = pan.current[0] - event.clientX;
              view.scrollTop = pan.current[1] - event.clientY;
              return;
            }
            const point = location(event);
            const outside = point.some(value => value < 0 || value > 1);
            const stroke = drawing.current;
            if (!stroke || !el.hasPointerCapture(event.pointerId)) {
              if (!outside && !moving) position(point);
              return;
            }
            if (stroke.points.length >= remaining) { setLimit(true); finish(stroke.action === 'keep'); return; }
            const start = stroke.points[stroke.points.length - 1];
            if (stroke.action === 'keep') {
              if (point[0] === start[0] && point[1] === start[1]) return;
              position(point.map(v => Math.min(1, Math.max(0, v))) as Point);
              stroke.points.push(point); trace(point);
              return;
            }
            const end = outside ? clipStrokePoint(start, point) : point;
            position(end);
            stroke.points.push(end);
            paint(el, preview, { ...stroke, points: [start, end] });
            if (outside) finish(false);
          }}
          onPointerUp={event => { if (pointer.current === event.pointerId) finish(false); }}
          onPointerCancel={event => { if (pointer.current === event.pointerId) finish(true); }}
          onLostPointerCapture={event => { if (pointer.current === event.pointerId) finish(true); }}
          onKeyDown={event => {
            if (locked || original || moving || !preview) return;
            const keys: Record<string, Point> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0,-1], ArrowDown: [0,1] };
            const dir = keys[event.key];
            if (dir) {
              event.preventDefault();
              const step = event.shiftKey ? 10 : 1;
              const size = [preview.base.naturalWidth, preview.base.naturalHeight];
              position(cursor.current.map((p, i) =>
                Math.max(0, Math.min(1, p + dir[i] * step / Math.max(1, size[i] - 1)))) as Point);
              brush.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
            } else if (event.key === 'Enter' && tool === 'keep' && pointer.current === undefined) {
              event.preventDefault(); finish(false);
            } else if (event.key === ' ' && !event.repeat && pointer.current === undefined) {
              event.preventDefault();
              if (tool === 'keep') {
                if (!drawing.current && canStart()) drawing.current = { action: 'keep', radius: 0, points: [] };
                if (drawing.current && drawing.current.points.length < remaining) {
                  drawing.current.points.push(cursor.current);
                  trace(cursor.current);
                }
              } else if (canStart()) add({ action: tool, radius, points: [cursor.current] });
            }
          }} />
        <svg className="cutout-outline" viewBox="0 0 1 1" preserveAspectRatio="none" aria-hidden="true">
          <polygon ref={outline} vectorEffect="non-scaling-stroke" />
        </svg>
        <div className="cutout-brush" aria-hidden="true" ref={brush} />
      </div>
    </div>
    {!discard && <div className="cutout-strip">
      <div>
        {([['hide', Eraser], ['restore', Paintbrush]] as const).map(([action, Icon]) => (
          <button type="button" key={action} aria-pressed={!moving && !original && action === tool} disabled={locked}
            onClick={() => { setMoving(false); setOriginal(false); setTool(action); }}><Icon size={17} />{t[action]}</button>
        ))}
        <button type="button" aria-label={t.isolate} title={t.isolate} aria-pressed={!moving && !original && tool === 'keep'}
          disabled={locked} onClick={() => { setMoving(false); setOriginal(false); setTool('keep'); }}>
          <Lasso size={17} /><span>{t.isolate}</span>
        </button>
        <button type="button" aria-label={t.undo} title={t.undo} disabled={locked || original || !steps.length} onClick={undo}><Undo2 size={17} /></button>
        <button type="button" aria-label={t.redo} title={t.redo} disabled={locked || original || !undone.length} onClick={redo}><Redo2 size={17} /></button>
      </div>
      {tool === 'keep'
        ? <p className="cutout-hint"><span>{t.outline}</span><span>{t.outlineKeys}</span></p>
        : <label>{t.brush}<input type="range" aria-label={t.brush} value={diameter} min={1} step={2} max={maxRadius * 2 + 1}
        aria-valuetext={diameter + ' px'} disabled={locked}
        onChange={e => setRadiusPx((e.target.valueAsNumber - 1) / 2)} /><span>{diameter} px</span></label>}
      <div>
        <button type="button" aria-label={t.minus} title={t.minus} disabled={locked || zoom <= 1}
          onClick={() => changeZoom(zoom / 2)}><ZoomOut size={17} /></button>
        <button type="button" className="cutout-fit" aria-label={t.fit} title={t.fit} disabled={locked || zoom === 1}
          onClick={() => changeZoom(1)}>{zoom}×</button>
        <button type="button" aria-label={t.plus} title={t.plus} disabled={locked || zoom >= 8} onClick={() => changeZoom(zoom * 2)}><ZoomIn size={17} /></button>
        <button type="button" aria-label={t.pan} title={t.pan} disabled={locked || zoom === 1} aria-pressed={moving} onClick={() => setMoving(!moving)}><Hand size={17} /></button>
        {([['checker', Grid2x2], ['light', Sun], ['dark', Moon]] as const).map(([value, Icon]) => (
          <button key={value} type="button" aria-pressed={backdrop === value} title={t[value]} aria-label={t[value]}
            onClick={() => setBackdrop(value)}><Icon size={16} /></button>
        ))}
      </div>
    </div>}
    <footer>
      {discard ? <>
        <span>{t.discard}</span>
        <button type="button" onClick={onClose}>{t.leave}</button>
        <button type="button" className="cutout-primary" onClick={() => setDiscard(false)}>{t.keep}</button>
      </> : <>
        {(failed || error || limit) && <span role="alert">{failed ? t.failed : error || t.limit}</span>}
        {retry ? <button type="button" className="cutout-primary" onClick={retry.run}>{retry.label}</button>
          : <button type="button" className="cutout-primary" disabled={locked || !steps.length || original}
            onClick={() => { if (!drawing.current) onApply(steps); }}>{busy ? t.saving : t.save}</button>}
      </>}
    </footer>
  </dialog>, document.body);
}
