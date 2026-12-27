import { useLayoutEffect, useRef, useState, type PointerEvent } from 'react';
import { Hand, Minus, Plus } from 'lucide-react';
import type { UiLanguage } from '../types';

export const detailLabels = {
  en: {
    zoomIn: 'Zoom in', zoomOut: 'Zoom out', fit: 'Fit image', pan: 'Pan image', view: 'Image view',
    clearText: 'Clear instruction', boxKeys: 'Move with arrows. Press Space at two opposite corners.',
    done: 'Done', protect: 'Protect areas', box: 'Rectangle', paint: 'Brush', clear: 'Clear protection',
    lock: 'Original', boxHint: 'Drag around details to keep. The original size stays fixed.',
    brushHint: 'Brush over details to keep. The original size stays fixed.',
    handHint: 'Drag to move the image. Turn off the hand to draw.',
    restoreMark: 'Draw instead', replace: 'Draw around the object to keep this instruction.',
    undoNote: 'Undo note', redoNote: 'Redo note', newBrush: 'Next brush', full: 'The entire image is protected. Leave an area to edit.',
    subtract: 'Subtract from selection', subtractHint: 'Brush over the selection to keep those details.', emptyArea: 'Select an area to erase.',
    boxEnd: 'Move to the other corner and press Space. Esc cancels.',
    request: 'Requested', actual: 'Result', moved: 'Move note', moveHint: 'Tap a new position for this note.',
  },
  zh_hant: {
    zoomIn: '放大', zoomOut: '縮小', fit: '顯示全圖', pan: '移動畫面', view: '圖片檢視',
    clearText: '清除修改指示', boxKeys: '用方向鍵移動，在兩個對角各按一次空白鍵。',
    done: '完成', protect: '保護範圍', box: '方框', paint: '筆刷', clear: '清除保護範圍',
    lock: '原圖比例', boxHint: '拖曳框住要保留的細節，輸出沿用原圖尺寸。',
    brushHint: '塗過要保留的細節，輸出沿用原圖尺寸。',
    handHint: '拖曳移動畫面，關閉手掌工具可繼續落筆。',
    restoreMark: '改用標註', replace: '圈起物件，沿用這則留言的修改指示。',
    undoNote: '復原標註或留言', redoNote: '重做標註或留言', newBrush: '下一筆', full: '已保護整張圖片，請留出要修改的範圍。',
    subtract: '減去範圍', subtractHint: '掃過已選範圍，保留這些細節。', emptyArea: '請塗過要擦除的範圍。',
    boxEnd: '移到另一角按空白鍵，按 Esc 取消。',
    request: '要求比例', actual: '實際輸出', moved: '移動留言', moveHint: '點選這則留言的新位置。',
  },
  zh_hans: {
    zoomIn: '放大', zoomOut: '缩小', fit: '显示全图', pan: '移动画面', view: '图片视图',
    clearText: '清除修改指示', boxKeys: '方向键移动，在两个对角各按一次空格键。',
    done: '完成', protect: '保护范围', box: '方框', paint: '画笔', clear: '清除保护范围',
    lock: '原图比例', boxHint: '拖动框住要保留的细节，输出沿用原图尺寸。',
    brushHint: '涂过要保留的细节，输出沿用原图尺寸。',
    handHint: '拖动移画面，关闭手形工具可继续绘制。',
    restoreMark: '改用标注', replace: '圈出物体，沿用这条留言的修改指示。',
    undoNote: '撤销标注或留言', redoNote: '重做标注或留言', newBrush: '下一笔', full: '已保护整张图片，请留出要修改的范围。',
    subtract: '减去范围', subtractHint: '涂过已选范围，保留这些细节。', emptyArea: '请涂过要擦除的范围。',
    boxEnd: '移到另一角按空格键，按 Esc 取消。',
    request: '期望比例', actual: '实际输出', moved: '移动留言', moveHint: '点击这条留言的新位置。',
  },
};

type Camera = { zoom: number; x: number; y: number };
type XY = { x: number; y: number };
const initial: Camera = { zoom: 1, x: .5, y: .5 };
const stops = [1, 1.5, 2, 3, 4, 6, 8];

// Measure the unscaled image once per resize. All drawing coordinates come
// from the transformed canvas; view state never becomes part of an edit.
export function useEditViewport(enabled: boolean, path: string, cancelDraw: () => void) {
  const windowRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLDivElement>(null);
  const [view, setView] = useState(initial);
  const [hand, setHand] = useState(false);
  const pointers = useRef(new Map<number, XY>());
  const moving = useRef(false);
  const metrics = useRef({ w: 1, h: 1, vw: 1, vh: 1 });
  const limit = ({ x, y, zoom }: Camera) => {
    const { w, h, vw, vh } = metrics.current;
    const padX = Math.min(.5, vw / (2 * zoom * w));
    const padY = Math.min(.5, vh / (2 * zoom * h));
    return { zoom, x: Math.max(padX, Math.min(1-padX, x)), y: Math.max(padY, Math.min(1-padY, y)) };
  };
  const fit = () => {
    moving.current = false;
    pointers.current.clear();
    setView(initial); setHand(false);
  };
  useLayoutEffect(() => { fit(); }, [enabled, path]);
  useLayoutEffect(() => {
    const frame = frameRef.current, host = windowRef.current;
    if (!enabled || !frame || !host) return;
    const measure = () => {
      if (!frame.offsetWidth || !frame.offsetHeight || !host.clientWidth || !host.clientHeight) return;
      metrics.current = { w: frame.offsetWidth, h: frame.offsetHeight, vw: host.clientWidth, vh: host.clientHeight };
      setView(previous => previous.zoom === 1 ? previous : limit(previous));
    };
    const observer = new ResizeObserver(measure);
    observer.observe(frame); observer.observe(host);
    measure();
    return () => observer.disconnect();
  }, [enabled, path]);
  const zoomBy = (direction: number) => {
    const next = direction > 0 ? stops.find(n => n > view.zoom) : [...stops].reverse().find(n => n < view.zoom);
    if (!next || next === 1) { if (direction < 0) fit(); return; }
    setView(limit({ ...view, zoom: next }));
  };
  const reveal = ([x, y]: number[]) => {
    if (view.zoom === 1) return;
    const { w, h, vw, vh } = metrics.current;
    if (Math.abs(x-view.x)*w*view.zoom > vw/2-20 || Math.abs(y-view.y)*h*view.zoom > vh/2-20) {
      setView(limit({ ...view, x, y }));
    }
  };
  const down = (event: PointerEvent<HTMLDivElement>) => {
    if (!enabled || event.button > 1) return;
    const element = event.currentTarget;
    const touch = event.pointerType === 'touch';
    if (touch) pointers.current.set(event.pointerId, {x: event.clientX, y: event.clientY});
    if (!(touch && pointers.current.size > 1) && !(view.zoom > 1 && (hand || event.button === 1))) return;
    event.preventDefault(); event.stopPropagation();
    cancelDraw();
    moving.current = true;
    pointers.current.set(event.pointerId, {x: event.clientX, y: event.clientY});
    for (const id of pointers.current.keys()) {
      try { element.setPointerCapture(id); } catch { pointers.current.delete(id); }
    }
  };
  const move = (event: PointerEvent<HTMLDivElement>) => {
    if (!pointers.current.has(event.pointerId)) return;
    const before = [...pointers.current.values()];
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (!moving.current) return;
    event.preventDefault(); event.stopPropagation();
    const after = [...pointers.current.values()];
    const center = (pts: XY[]) => ({x: (pts[0].x+(pts[1] || pts[0]).x)/2, y: (pts[0].y+(pts[1] || pts[0]).y)/2});
    const distance = (pts: XY[]) => pts.length < 2 ? 1 : Math.max(10, Math.hypot(pts[1].x-pts[0].x, pts[1].y-pts[0].y));
    const a = center(before), b = center(after);
    const rect = event.currentTarget.getBoundingClientRect();
    const { w, h } = metrics.current;
    const cx = rect.left + rect.width/2, cy = rect.top + rect.height/2;
    setView(previous => {
      const zoom = Math.min(8, Math.max(1, previous.zoom * distance(after)/distance(before)));
      return limit({ zoom, x: previous.x + ((a.x-cx)/previous.zoom - (b.x-cx)/zoom)/w,
        y: previous.y + ((a.y-cy)/previous.zoom - (b.y-cy)/zoom)/h });
    });
  };
  const up = (event: PointerEvent<HTMLDivElement>) => {
    if (!pointers.current.delete(event.pointerId)) return;
    if (moving.current) event.stopPropagation();
    if (!pointers.current.size) moving.current = false;
    if (view.zoom === 1) setHand(false);
  };
  const panKey = (key: string) => {
    if (!hand || view.zoom === 1) return false;
    const directions: Record<string, XY> = {
      ArrowLeft: {x:-1,y:0}, ArrowRight: {x:1,y:0}, ArrowUp: {x:0,y:-1}, ArrowDown: {x:0,y:1},
    };
    const d = directions[key];
    if (!d) return false;
    setView(limit({...view,x:view.x+d.x*.22/view.zoom,y:view.y+d.y*.22/view.zoom}));
    return true;
  };
  const zoom = enabled ? view.zoom : 1;
  return {
    zoom, hand: enabled && hand && zoom > 1, setHand, zoomBy, fit, reveal, panKey,
    windowProps: {
      ref: windowRef, onPointerDownCapture: down, onPointerMoveCapture: move,
      onPointerUpCapture: up, onPointerCancelCapture: up,
      onLostPointerCapture: (event: PointerEvent<HTMLDivElement>) => { if (event.target === event.currentTarget) up(event); },
    },
    frameProps: {
      ref: frameRef,
      style: zoom > 1 ? { transform: 'translate(' + (50 - view.x*100)*zoom + '%, ' + (50 - view.y*100)*zoom + '%) scale(' + zoom + ')' } : undefined,
    },
  };
}

export function EditViewTools({ view, language, disabled }: {
  view: ReturnType<typeof useEditViewport>; language: UiLanguage; disabled: boolean;
}) {
  const t = detailLabels[language];
  return <div className="image-edit-view-tools" role="group" aria-label={t.view}>
    <button type="button" aria-label={t.zoomOut} title={t.zoomOut} onClick={() => view.zoomBy(-1)}
      disabled={disabled || view.zoom <= 1}><Minus size={16} aria-hidden="true" /></button>
    <button type="button" className="image-edit-zoom-value" aria-label={t.fit} title={t.fit}
      onClick={view.fit} disabled={disabled || view.zoom <= 1}>{Number(view.zoom.toFixed(1))}×</button>
    <button type="button" aria-label={t.zoomIn} title={t.zoomIn} onClick={() => view.zoomBy(1)}
      disabled={disabled || view.zoom >= 8}><Plus size={16} aria-hidden="true" /></button>
    <button type="button" aria-label={t.pan} title={t.pan} aria-pressed={view.hand}
      onClick={() => view.setHand(!view.hand)} disabled={disabled || view.zoom <= 1}>
      <Hand size={17} aria-hidden="true" />
    </button>
  </div>;
}
