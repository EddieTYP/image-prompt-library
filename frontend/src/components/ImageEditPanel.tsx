import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from 'react';
import { X, Image, Pencil, MapPin, Eraser, Scissors, Scaling, GripVertical, Check, Trash2, ChevronDown } from 'lucide-react';
import { api, mediaUrl } from '../api/client';
import '../image-edit.css';
import { useModalFocus } from '../hooks/useModalFocus';
import type { GenerationJobCreate, GenerationJobRecord, ImageRecord, ItemDetail, UiLanguage } from '../types';

type Stroke = { radius: number; points: number[][] };
type Note = { id: number; text: string; points: number[][] } & ({ kind: 'pin'; radius?: never } | { kind: 'mark'; radius: number });
type Tool = 'whole' | 'mark' | 'pin' | 'erase' | 'cutout' | 'resize';
const toolCopy = {
  en: { whole: 'Image', mark: 'Mark', pin: 'Note', erase: 'Erase', cutout: 'Cutout', resize: 'Size', held: 'Finish or clear the current edit before starting another.', back: 'Return', touchPin:'Tap the object to edit.', touchMark:'Draw around the area to change.', touchErase:'Brush over the object to remove.', pinCost:'Object edits use two AI requests: edit, then isolate the object.', note: 'Instruction', remove: 'Delete', empty: 'Tap to add a note, or draw an area with Mark. Each area needs a short instruction.', width: 'Width (px)', height: 'Height (px)', linked: 'Keep proportions', selected: 'Selected area', limits: 'Up to 12 notes · 300 characters each', keyboard: 'Arrow keys move. Space adds a point. Enter finishes a mark. ', pending: 'Apply or clear pending edits before saving.', previous: 'Previous image', next: 'Next image' },
  zh_hant: { whole: '整圖', mark: '標註', pin: '留言', erase: '擦除', cutout: '去背', resize: '尺寸', held: '先套用或清除上一項修改。', back: '返回', touchPin: '點選要修改的物件。', touchMark: '圈起要修改的範圍。', touchErase: '塗過要擦除的物件。', pinCost: '物件修改會用兩次 AI 請求：改圖、辨認物件邊界。', note: '修改指示', remove: '刪除', empty: '點圖片新增留言，或用標註畫出範圍。每個範圍各自填寫修改指示。', width: '闊度（px）', height: '高度（px）', linked: '保持比例', selected: '已選範圍', limits: '最多 12 項 · 每項 300 字', keyboard: '方向鍵移動；空白鍵加點；Enter 完成標註。', pending: '請先套用或清除未套用修改，再儲存。', previous: '上一張', next: '下一張' },
  zh_hans: { whole: '整图', mark: '标注', pin: '留言', erase: '擦除', cutout: '去背', resize: '尺寸', held: '请先应用或清除上一项修改。', back: '返回', touchPin: '点选要修改的物体。', touchMark: '圈出要修改的区域。', touchErase: '涂过要擦除的物体。', pinCost: '物体修改会用两次 AI 请求：改图、识别物体边界。', note: '修改指示', remove: '删除', empty: '点图片新增留言，或用标注画出范围。每个范围各自填写修改指示。', width: '宽度（px）', height: '高度（px）', linked: '保持比例', selected: '已选范围', limits: '最多 12 项 · 每项 300 字', keyboard: '方向键移动；空格键加点；Enter 完成标注。', pending: '请先应用或清除待应用修改，再保存。', previous: '上一张', next: '下一张' },
};
const labels = {
  en: { title: 'Edit image', whole: 'Whole image', selection: 'Selected area', brush: 'Brush size', undo: 'Undo', redo: 'Redo', clear: 'Clear', prompt: 'Describe the change', apply: 'Apply', working: 'Editing…', save: 'Save as new', saved: 'Saved', ratio: 'Aspect ratio', keyboard: 'Draw over the area. Keyboard: arrows move the brush; Space selects.', failed: 'Edit failed. Try again.', saving: 'Saving…', close: 'Close', loading: 'Loading image…' },
  zh_hant: { title: '編輯圖片', whole: '整張圖片', selection: '選取範圍', brush: '筆刷大小', undo: '復原', redo: '重做', clear: '清除', prompt: '修改指示', apply: '套用', working: '編輯中…', save: '另存新圖', saved: '已儲存', ratio: '圖片比例', keyboard: '塗畫選取範圍。鍵盤：方向鍵移動筆刷；空白鍵選取。', failed: '編輯失敗，請重試。', saving: '儲存中…', close: '關閉', loading: '載入圖片…' },
  zh_hans: { title: '编辑图片', whole: '整张图片', selection: '选取范围', brush: '画笔大小', undo: '撤销', redo: '重做', clear: '清除', prompt: '描述修改内容', apply: '应用', working: '编辑中…', save: '另存新项目', saved: '已保存', ratio: '图片比例', keyboard: '涂画选取范围。键盘：方向键移动画笔；空格键选取。', failed: '编辑失败，请重试。', saving: '保存中…', close: '关闭', loading: '加载图片…' },
};
const recoveryLabels = {
  en: { discard: 'Discard unsaved edits? Submitted jobs stay in the queue.', keep: 'Keep editing', discardAction: 'Discard', retry: 'Reconnect', history: 'Return to queue', reconnecting: 'Connection lost. Reconnecting…', unreachable: 'Cannot reach this job. Reconnect or return to the queue; it may still finish.', uncertain: 'Submission not confirmed. Retry the same request or check the queue.', retrySubmission: 'Check submission' },
  zh_hant: { discard: '捨棄未儲存修改？已提交的工作會保留在佇列。', keep: '繼續編輯', discardAction: '捨棄', retry: '重新連線', history: '返回佇列', reconnecting: '連線中斷，正在重試…', unreachable: '暫時無法讀取工作。可重新連線或返回佇列，工作仍可能完成。', uncertain: '未能確認提交結果。請重試同一請求或查看佇列。', retrySubmission: '確認提交' },
  zh_hans: { discard: '丢弃未保存修改？已提交的任务会保留在队列。', keep: '继续编辑', discardAction: '丢弃', retry: '重新连接', history: '返回队列', reconnecting: '连接中断，正在重试…', unreachable: '暂时无法读取任务。可重新连接或返回队列，任务仍可能完成。', uncertain: '未能确认提交结果。请重试同一请求或查看队列。', retrySubmission: '确认提交' },
};

function CloseConfirmation({ language, onCancel, onDiscard }: { language: UiLanguage; onCancel: () => void; onDiscard: () => void }) {
  const r = recoveryLabels[language];
  const { containerRef, handleModalKeyDown } = useModalFocus<HTMLDivElement>(onCancel);
  return <div className="image-edit-overlay"><div ref={containerRef} className="image-edit-panel image-edit-confirmation" role="alertdialog" aria-modal="true" aria-label={r.discard} tabIndex={-1} onKeyDown={handleModalKeyDown}>
    <p>{r.discard}</p><div className="image-edit-controls"><button type="button" data-modal-initial-focus onClick={onCancel}>{r.keep}</button><button type="button" onClick={onDiscard}>{r.discardAction}</button></div>
  </div></div>;
}

export type ImageEditSessionStatus = { unsavedVersions: number; hasVersions: boolean; pendingDraft: boolean; blocking: boolean; running: boolean; childJobIds: string[] };

export default function ImageEditPanel({ item, image, sourceJob, active = true, language, onClose, onHistory, onSaved, onSessionChange }: { item?: ItemDetail; image?: ImageRecord; sourceJob?: GenerationJobRecord; active?: boolean; language: UiLanguage; onClose: () => void; onHistory: () => void; onSaved: () => void; onSessionChange?: (status: ImageEditSessionStatus) => void }) {
  const l = labels[language];
  const r = recoveryLabels[language];
  const originalPath = sourceJob?.result_path || image?.original_path || '';
  const [path, setPath] = useState(originalPath);
  const t = toolCopy[language];
  const [result, setResult] = useState<GenerationJobRecord>();
  const [job, setJob] = useState<GenerationJobRecord>();
  const [mode, setMode] = useState<Tool>('pin');
  const [ratio, setRatio] = useState('auto');
  const [prompt, setPrompt] = useState('');
  const [radius, setRadius] = useState(.04);
  const [strokes, setStrokes] = useState<Stroke[]>([]);
  const [redo, setRedo] = useState<Stroke[]>([]);
  const [notes, setNotes] = useState<Note[]>([]);
  const [selectedNote, setSelectedNote] = useState<number>();
  const [writing, setWriting] = useState(false);
  const [sizeMenu, setSizeMenu] = useState(false);
  const [toolbarPosition, setToolbarPosition] = useState<{ x: number; y: number }>();
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const stage = useRef<HTMLDivElement>(null);
  const toolbar = useRef<HTMLDivElement>(null);
  const composer = useRef<HTMLDivElement>(null);
  const sizeButton = useRef<HTMLButtonElement>(null);
  const sizePopup = useRef<HTMLDivElement>(null);
  const sizeWrap = useRef<HTMLDivElement>(null);
  const sizeHover = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const sizePinned = useRef(false);
  const toolbarDrag = useRef<{ id: number; x: number; y: number } | undefined>(undefined);
  const pinButtons = useRef(new Map<number, HTMLButtonElement>());
  const typingHeight = useRef(0);
  const nextNoteId = useRef(1);
  const [size, setSize] = useState<[number, number]>([0, 0]);
  const [sizeEdited, setSizeEdited] = useState(false);
  const [keepRatio, setKeepRatio] = useState(true);
  const [revisions, setRevisions] = useState<GenerationJobRecord[]>([]);
  const [revision, setRevision] = useState(-1);
  const [dimensions, setDimensions] = useState<[number, number]>([0, 0]);
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submissionUncertain, setSubmissionUncertain] = useState(false);
  const [pollPaused, setPollPaused] = useState(false);
  const [pollRetry, setPollRetry] = useState(0);
  const [closeDestination, setCloseDestination] = useState<boolean>();
  const [error, setError] = useState('');
  const [cursor, setCursor] = useState([.5, .5]);
  const [keyboardTarget, setKeyboardTarget] = useState(false);
  const editingLocked = busy || saving || submissionUncertain;
  const canvas = useRef<HTMLCanvasElement>(null);
  const [displayWidth, setDisplayWidth] = useState(0);
  useEffect(() => {
    const element = canvas.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => setDisplayWidth(entry.contentRect.width));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const noteInput = useRef<HTMLTextAreaElement>(null);
  const drawing = useRef<Stroke | Note | undefined>(undefined);
  const locked = useRef(false);
  const alive = useRef(true);
  const applied = useRef('');
  const requestPending = useRef(false);
  const pendingSubmission = useRef<GenerationJobCreate | undefined>(undefined);
  const submittedMode = useRef<Tool>('whole');
  const applyButton = useRef<HTMLButtonElement>(null);
  const selectedVersionButton = useRef<HTMLButtonElement>(null);
  const restoreApplyFocus = useRef(false);
  const focusSourceResult = useRef<string | undefined>(undefined);
  const notesMode = mode === 'mark' || mode === 'pin';
  const canvasActive = notesMode || mode === 'erase';
  const activeNote = notes.find(note => note.id === selectedNote);
  // A pin is only a placeholder until it has text. Brush marks have geometry
  // of their own, so leaving their text field must not discard them.
  useLayoutEffect(() => {
    setNotes(previous => {
      const kept = previous.filter(note => note.kind !== 'pin' || note.text.trim()
        || (active && writing && note.id === selectedNote));
      return kept.length === previous.length ? previous : kept;
    });
  }, [active, writing, selectedNote]);
  const closeComposer = (restore = false) => {
    setWriting(false); setKeyboardOpen(false);
    if (restore && selectedNote !== undefined) {
      const target = activeNote?.kind === 'pin' && !activeNote.text.trim() ? canvas.current : pinButtons.current.get(selectedNote);
      target?.focus({ preventScroll: true });
    }
  };
  const dismissSize = () => { clearTimeout(sizeHover.current); sizePinned.current = false; setSizeMenu(false); };
  const openSize = (pinned = false) => { clearTimeout(sizeHover.current); sizePinned.current = pinned; setSizeMenu(true); };
  const sizeDirty = size[0] !== dimensions[0] || size[1] !== dimensions[1];
  const pendingEdits = !!prompt.trim() || strokes.length > 0 || notes.some(note => note.kind === 'mark' || note.text.trim()) || (sizeEdited && sizeDirty);
  const heldDraft = pendingEdits && !(busy && job && ['queued', 'running'].includes(job.status) && !pendingSubmission.current);
  const unsavedVersions = revisions.filter(step => step.status !== 'accepted' && !step.accepted_image_id).length;
  const sessionChange = useRef(onSessionChange);
  sessionChange.current = onSessionChange;
  useEffect(() => {
    sessionChange.current?.({ unsavedVersions, hasVersions: revisions.length > 0, pendingDraft: heldDraft || submissionUncertain, blocking: submitting || saving, running: busy, childJobIds: [...new Set([...revisions.map(step => step.id), ...(job ? [job.id] : [])])] });
  }, [unsavedVersions, revisions.length, heldDraft, submitting, saving, submissionUncertain, busy, job?.id]);
  const otherDraft: Tool | undefined = !notesMode && notes.length ? notes[0].kind : mode !== 'erase' && strokes.length ? 'erase' : mode !== 'whole' && prompt.trim() ? 'whole' : mode !== 'resize' && sizeEdited && sizeDirty ? 'resize' : undefined;
  const canApply = !otherDraft && dimensions[0] > 0 && (mode === 'whole' ? !!prompt.trim() : notesMode ? notes.length > 0 && notes.every(note => !!note.text.trim()) : mode === 'erase' ? strokes.length > 0 : mode === 'resize' ? size.every(value => Number.isInteger(value) && value > 0 && value <= 8192) && size[0]*size[1] <= 16000000 && sizeDirty : true);
  const handleClose = (history = false) => {
    if (requestPending.current || submitting || saving) return false;
    if (sourceJob) { (history ? onHistory : onClose)(); return true; }
    const dirty = heldDraft || unsavedVersions > 0 || pendingSubmission.current;
    if (dirty) { setCloseDestination(history); return false; }
    (history ? onHistory : onClose)();
    return true;
  };
  const cancelClose = () => { setCloseDestination(undefined); };
  const discardAndClose = () => {
    if (requestPending.current || submitting || saving || closeDestination === undefined) return;
    (closeDestination ? onHistory : onClose)();
  };
  const retryPoll = () => { setPollPaused(false); setError(''); setPollRetry(value => value + 1); };
  const { containerRef: dialog, handleModalKeyDown } = useModalFocus<HTMLDivElement>(() => { handleClose(); }, { active });
  // Keep floating controls inside the visible viewport, including the mobile keyboard.
  useLayoutEffect(() => {
    if (!active) return;
    const place = () => {
      const s = stage.current?.getBoundingClientRect(), bar = toolbar.current;
      if (!s || !bar) return;
      const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(value, Math.max(min, max)));
      const mx = Math.max(0, s.width - bar.offsetWidth), my = Math.max(0, s.height - bar.offsetHeight);
      bar.style.left = `${clamp(toolbarPosition?.x ?? mx / 2, 0, mx)}px`;
      bar.style.top = `${clamp(toolbarPosition?.y ?? my - 18, 0, my)}px`;
      const v = window.visualViewport, vl = v?.offsetLeft || 0, vt = v?.offsetTop || 0;
      const vr = vl + (v?.width || innerWidth), vb = vt + (v?.height || innerHeight);
      const menu = sizePopup.current, button = sizeButton.current;
      if (sizeMenu && menu && button) {
        const r = button.getBoundingClientRect(), above = r.top - vt > vb - r.bottom;
        menu.style.maxHeight = `${Math.max(44, above ? r.top - vt - 8 : vb - r.bottom - 8)}px`;
        menu.style.left = `${clamp(r.right - menu.offsetWidth, vl + 8, vr - menu.offsetWidth - 8)}px`;
        menu.style.top = `${above ? Math.max(vt + 8, r.top - menu.offsetHeight) : r.bottom}px`;
      }
      const box = composer.current, input = noteInput.current;
      const pin = activeNote && pinButtons.current.get(activeNote.id)?.getBoundingClientRect();
      if (writing && box && input && pin) {
        const left = Math.max(s.left, vl) + 6, right = Math.min(s.right, vr) - 6;
        const top = Math.max(s.top, vt) + 4, bottom = Math.min(s.bottom, vb) - 4;
        const spaceL = pin.left - 6 - left, spaceR = right - pin.right - 6;
        const width = Math.min(252, Math.max(spaceL, spaceR));
        let dock = width < 150 || pin.bottom < top || pin.top > bottom || bottom - top < 52;
        box.classList.toggle('docked', dock);
        box.style.width = `${dock ? Math.min(340, vr - vl - 16) : width}px`;
        input.style.height = '0px'; input.style.height = `${Math.min(112, input.scrollHeight)}px`;
        if (!dock && box.offsetHeight > bottom - top) { dock = true; box.classList.add('docked'); box.style.width = `${Math.min(340, vr - vl - 16)}px`; }
        box.style.left = `${dock ? (vl + vr - box.offsetWidth) / 2 : spaceR >= width ? pin.right + 6 : pin.left - 6 - width}px`;
        box.style.top = `${dock ? Math.max(vt + 4, vb - box.offsetHeight - 8) : clamp((pin.top + pin.bottom - box.offsetHeight) / 2, top, bottom - box.offsetHeight)}px`;
      }
    };
    place();
    const observer = new ResizeObserver(place);
    if (stage.current) observer.observe(stage.current);
    if (toolbar.current) observer.observe(toolbar.current);
    const viewportChange = () => {
      const height = window.visualViewport?.height || innerHeight;
      if (document.activeElement === noteInput.current) {
        if (height < typingHeight.current) { typingHeight.current = height; setKeyboardOpen(true); }
        else if (height - typingHeight.current > 100) setKeyboardOpen(false);
      }
      place();
    };
    window.addEventListener('resize', place); window.addEventListener('scroll', place, true);
    window.visualViewport?.addEventListener('resize', viewportChange); window.visualViewport?.addEventListener('scroll', place);
    return () => { observer.disconnect(); window.removeEventListener('resize', place); window.removeEventListener('scroll', place, true); window.visualViewport?.removeEventListener('resize', viewportChange); window.visualViewport?.removeEventListener('scroll', place); };
  }, [toolbarPosition, sizeMenu, writing, activeNote, dimensions, mode, displayWidth, active]);
  useEffect(() => {
    if (!active) return;
    const outside = (event: globalThis.PointerEvent) => {
      const target = event.target as Node;
      if (!applyButton.current?.contains(target)) restoreApplyFocus.current = false;
      if (!sizeWrap.current?.contains(target)) dismissSize();
      if (!composer.current?.contains(target) && !(target instanceof Element && target.closest('.image-edit-pin'))) closeComposer();
    };
    const focusElsewhere = (event: FocusEvent) => {
      if (event.target !== document.body && event.target !== applyButton.current) restoreApplyFocus.current = false;
    };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('focusin', focusElsewhere);
    return () => { document.removeEventListener('pointerdown', outside, true); document.removeEventListener('focusin', focusElsewhere); clearTimeout(sizeHover.current); };
  }, [active]);
  useEffect(() => {
    if (!active || busy || !result || focusSourceResult.current === result.id || applied.current !== result.id) return;
    if (!restoreApplyFocus.current || closeDestination !== undefined) return;
    const frame = requestAnimationFrame(() => {
      const active = document.activeElement;
      if (restoreApplyFocus.current && (active === document.body || active === applyButton.current) && dialog.current?.getAttribute('aria-hidden') !== 'true') {
        restoreApplyFocus.current = false;
        selectedVersionButton.current?.focus({ preventScroll: true });
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [result?.id, busy, closeDestination, active]);
  useEffect(() => {
    if (active && writing && activeNote) noteInput.current?.focus({ preventScroll: true });
  }, [writing, selectedNote, active]);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => { if (!active) return; const overflow = document.body.style.overflow; document.body.style.overflow = 'hidden'; return () => { document.body.style.overflow = overflow; }; }, [active]);
  const pollEffect = () => {
    if (!job) return;
    if (!['queued', 'running'].includes(job.status)) {
      if (['succeeded', 'accepted'].includes(job.status) && job.result_path && applied.current !== job.id) {
        applied.current = job.id;
        setPath(job.result_path); setResult(job); setDimensions([0, 0]);
        setRevision(revisions.length); setRevisions(previous => [...previous, job]);
        if (submittedMode.current === 'whole') setPrompt('');
        if (submittedMode.current === 'erase') { setStrokes([]); setRedo([]); }
        if (submittedMode.current === 'pin' || submittedMode.current === 'mark') { setNotes([]); setSelectedNote(undefined); setWriting(false); }
        if (submittedMode.current === 'resize') setSizeEdited(false);
      }
      locked.current = false; setBusy(false);
      if (!['succeeded', 'accepted'].includes(job.status)) {
        const boundaryRejected = /^Semantic (?:matte|pins?|surface)\b/i.test(job.error || '');
        setError(boundaryRejected
          ? language === 'en' ? 'Could not identify the edit boundary. Your image is unchanged. Use Mark to draw the area.'
            : language === 'zh_hant' ? '未能辨認修改範圍，圖片未有改動。請用「標註」圈起要改的位置。'
            : '未能辨认修改范围，图片没有改动。请用“标注”圈出要修改的位置。'
          : job.error || l.failed);
      }
      return;
    }
    if (pollPaused) return;
    let active = true;
    let failures = 0;
    let timer: ReturnType<typeof setTimeout>;
    let controller: AbortController | undefined;
    const poll = async () => {
      controller = new AbortController();
      const timeout = setTimeout(() => controller?.abort(), 12000);
      try {
        const next = await api.generationJob(job.id, controller.signal);
        if (!active) return;
        failures = 0;
        setError('');
        setJob(next);
        if (!['queued', 'running'].includes(next.status)) {
          return;
        }
      } catch {
        if (!active) return;
        failures += 1;
        setError(failures < 3 ? r.reconnecting : r.unreachable);
        if (failures >= 3) { setPollPaused(true); return; }
      } finally { clearTimeout(timeout); }
      if (active) timer = setTimeout(poll, 1500);
    };
    timer = setTimeout(poll, 500);
    return () => { active = false; clearTimeout(timer); controller?.abort(); };
  };
  useEffect(pollEffect, [job?.id, job?.status, pollPaused, pollRetry, l.failed, r.reconnecting, r.unreachable]);
  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    const ctx = c.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, c.width, c.height);
    if (!active || !canvasActive || otherDraft) return;
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    const areas = notesMode ? notes : strokes;
    for (const stroke of areas) {
      const note = 'kind' in stroke ? stroke as Note : undefined;
      const selected = note?.id === selectedNote;
      ctx.strokeStyle = selected ? 'rgba(20,110,220,.35)' : 'rgba(45,54,65,.24)';
      ctx.fillStyle = selected ? 'rgba(20,110,220,.3)' : 'rgba(65,75,85,.16)';
      if (stroke.radius !== undefined) {
        const r = Math.max(1, Math.round(stroke.radius * Math.min(c.width, c.height)));
        ctx.lineWidth = r * 2;
        ctx.beginPath(); stroke.points.forEach(([x, y], i) => i ? ctx.lineTo(x*c.width, y*c.height) : ctx.moveTo(x*c.width, y*c.height));
        if (note && stroke.points.length >= 3) { ctx.closePath(); ctx.fill(); }
        ctx.stroke();
        if (stroke.points.length === 1) { const [x,y] = stroke.points[0]; ctx.beginPath(); ctx.arc(x*c.width,y*c.height,r,0,Math.PI*2); ctx.fill(); }
      }
    }
    if (mode !== 'pin' || keyboardTarget) {
      const x = cursor[0]*c.width, y = cursor[1]*c.height;
      const unit = c.width / Math.max(1, displayWidth || c.getBoundingClientRect().width);
      ctx.beginPath();
      if (mode === 'pin') { ctx.moveTo(x-6*unit,y); ctx.lineTo(x+6*unit,y); ctx.moveTo(x,y-6*unit); ctx.lineTo(x,y+6*unit); }
      else ctx.arc(x,y,radius*Math.min(c.width,c.height),0,Math.PI*2);
      // Two edges keep the target visible over both highlights and shadows.
      ctx.strokeStyle = '#242321'; ctx.lineWidth = 3.5*unit; ctx.stroke();
      ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.5*unit; ctx.stroke();
    }
  }, [strokes, notes, selectedNote, dimensions, mode, radius, cursor, keyboardTarget, canvasActive, notesMode, otherDraft, displayWidth, active]);
  const point = (e: PointerEvent<HTMLCanvasElement>) => { const r = e.currentTarget.getBoundingClientRect(); return [Math.max(0, Math.min(1, (e.clientX-r.left)/r.width)), Math.max(0, Math.min(1, (e.clientY-r.top)/r.height))]; };
  const add = (stroke: Stroke) => { setStrokes(s => [...s, stroke]); setRedo([]); };
  const focusNote = () => { if (!notesMode) return; setWriting(true); setTimeout(() => noteInput.current?.focus({ preventScroll: true }), 0); };
  const startArea = (p: number[], keyboard = false) => {
    if (editingLocked) return;
    if (notesMode) {
      if (keyboard && mode === 'mark' && drawing.current && 'kind' in drawing.current) {
        if (drawing.current.points.length < 1000 && notes.reduce((total,note) => total+note.points.length,0) < 10000) { drawing.current.points.push(p); setNotes(value => [...value]); }
        return;
      }
      if (notes.length >= 12 || notes.reduce((total,note) => total+note.points.length,0) >= 10000) return;
      const note: Note = { id: nextNoteId.current++, ...(mode === 'pin' ? {kind: 'pin'} : {kind: 'mark', radius}), points: [p], text: '' };
      setNotes(value => [...value, note]); setSelectedNote(note.id); drawing.current = note.kind === 'mark' ? note : undefined;
      if (note.kind === 'pin') focusNote();
    } else if (strokes.length < 200 && strokes.reduce((count, stroke) => count + stroke.points.length, 0) < 10000) {
      drawing.current = { radius, points: [p] }; add(drawing.current);
    }
    setCursor(p);
  };
  const changeRevision = (index: number) => {
    if (editingLocked || pendingEdits) return;
    const previous = revisions[index]; setRevision(index); setResult(previous); setPath(previous?.result_path || originalPath); setSizeEdited(false); setDimensions([0,0]);
  };
  const apply = async () => {
    if (locked.current || (!pendingSubmission.current && !canApply)) return;
    locked.current = true; requestPending.current = true; setSubmitting(true); setBusy(true); setError('');
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 20000);
    try {
      if (!pendingSubmission.current) {
        submittedMode.current = mode;
        const edit = notesMode ? { mode: 'notes', notes: notes.map(note => ({ kind: note.kind, points: note.points.map(point => [...point]), ...(note.kind === 'mark' ? { radius: note.radius } : {}), text: note.text.trim() })) } : mode === 'erase' ? { mode, strokes: strokes.map(stroke => ({ radius: stroke.radius, points: stroke.points.map(point => [...point]) })) } : mode === 'resize' ? { mode, width: size[0], height: size[1] } : { mode };
        const instruction = mode === 'whole' ? prompt.trim() : notesMode ? language === 'en' ? 'Local edits' : language === 'zh_hant' ? '局部修改' : '局部修改' : t[mode];
        pendingSubmission.current = { source_item_id: item?.id, provider: 'openai_codex_oauth_native', prompt_text: instruction, prompt_language: /^[\x00-\x7F]*$/.test(instruction) ? 'en' : language, mode: 'image_edit', parameters: { requested_aspect_ratio: mode === 'whole' ? ratio : 'auto', quality: 'auto', input_images: [result || sourceJob ? { source: 'generated', result_path: result?.result_path || sourceJob?.result_path } : { source: 'library', image_id: image?.id }], image_edit: edit } };
      }
      const created = await api.createGenerationJob(pendingSubmission.current, controller.signal);
      pendingSubmission.current = undefined;
      if (alive.current) { setSubmissionUncertain(false); setPollPaused(false); setJob(created); }
    } catch (e) {
      if (alive.current) {
        const status = (e as { status?: number })?.status;
        const rejected = status !== undefined && status >= 400 && status < 500;
        if (rejected) pendingSubmission.current = undefined;
        setSubmissionUncertain(!rejected);
        setError(rejected && e instanceof Error ? e.message : r.uncertain);
        setBusy(false); locked.current = false;
      }
    } finally { clearTimeout(timeout); requestPending.current = false; if (alive.current) setSubmitting(false); }
  };
  const save = async () => {
    if (locked.current || !result || result.status === 'accepted' || result.accepted_image_id || pendingEdits) return;
    locked.current = true; setSaving(true); setError('');
    requestPending.current = true;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 20000);
    try { const accepted = await api.acceptGenerationJobAsNewItem(result.id, { title: `${item?.title || (language === 'en' ? 'Generated image' : language === 'zh_hant' ? '生成圖片' : '生成图片')} · ${language === 'en' ? 'Edited' : language === 'zh_hant' ? '已編輯' : '已编辑'}`, notes: '', ...(sourceJob ? { prompts: [{ language: sourceJob.prompt_language || 'en', text: sourceJob.edited_prompt_text || sourceJob.prompt_text, is_primary: true, is_original: true }] } : item?.prompts?.length ? { prompts: item.prompts.map(({ language, text, is_primary, is_original }) => ({ language, text, is_primary, is_original })) } : {}) }, controller.signal); if (alive.current) { const savedJob = { ...accepted.job, result_path: accepted.job.result_path || result.result_path }; setResult(savedJob); setRevisions(previous => previous.map(value => value.id === savedJob.id ? savedJob : value)); onSaved(); } }
    catch (e) { if (alive.current) setError(e instanceof Error ? e.message : l.failed); }
    finally { clearTimeout(timeout); requestPending.current = false; locked.current = false; if (alive.current) setSaving(false); }
  };
  const moveToolbar = (x: number, y: number) => { dismissSize(); setToolbarPosition({ x, y }); };
  const chooseSize = (value?: string) => {
    if (editingLocked) return;
    drawing.current = undefined; closeComposer(); setMode('resize'); dismissSize();
    sizeButton.current?.focus({ preventScroll: true });
    if (!value || !dimensions[0] || notes.length || strokes.length || prompt.trim()) return;
    setSizeEdited(true); setKeepRatio(value === 'original');
    if (value === 'original') setSize([...dimensions]);
    else {
      const [w,h] = value.split(':').map(Number), scale = Math.min(dimensions[0]/w,dimensions[1]/h);
      setSize([Math.max(1,Math.round(w*scale)),Math.max(1,Math.round(h*scale))]);
    }
  };
  const pinPositions: { x: number; y: number; anchorX: number; anchorY: number }[] = [];
  if (displayWidth && dimensions[0]) {
    const height = displayWidth * dimensions[1] / dimensions[0];
    for (const note of notes) {
      const anchorX = note.points[0][0] * displayWidth, anchorY = note.points[0][1] * height;
      const clamp = (value: number, max: number) => Math.max(13, Math.min(value, max - 13));
      let position = { x: clamp(anchorX, displayWidth), y: clamp(anchorY, height), anchorX, anchorY };
      // Separate touch badges only; the edit points sent to the API stay untouched.
      search: for (let ring = 0; ring <= 12; ring++) {
        for (let dy = -ring; dy <= ring; dy++) for (let dx = -ring; dx <= ring; dx++) {
          if (Math.max(Math.abs(dx), Math.abs(dy)) !== ring) continue;
          const x = clamp(anchorX + dx * 30, displayWidth), y = clamp(anchorY + dy * 30, height);
          if (pinPositions.every(pin => Math.hypot(pin.x-x, pin.y-y) >= 28)) { position = { x, y, anchorX, anchorY }; break search; }
        }
      }
      pinPositions.push(position);
    }
  }
  const applyName = notesMode && notes.length > 1 ? `${l.apply} ${notes.length} ${language === 'en' ? 'edits' : language === 'zh_hant' ? '項' : '项'}` : l.apply;
  const dragLabel = language === 'en' ? 'Move toolbar' : language === 'zh_hant' ? '移動工具列' : '移动工具栏';
  return <div className="image-edit-overlay" style={active ? undefined : { display: 'none' }} inert={!active} aria-hidden={!active || undefined}><div className={`image-edit-panel${keyboardOpen ? ' keyboard-open' : ''}`} role="dialog" aria-modal={active ? 'true' : undefined} aria-label={l.title} tabIndex={-1} ref={dialog} onKeyDown={e => {
    if (e.key === 'Escape') {
      if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) { e.stopPropagation(); return; }
      if (sizeMenu) { e.preventDefault(); e.stopPropagation(); dismissSize(); sizeButton.current?.focus({ preventScroll: true }); return; }
      if (writing) { e.preventDefault(); e.stopPropagation(); closeComposer(true); return; }
    }
    handleModalKeyDown(e);
  }} inert={closeDestination !== undefined} aria-hidden={closeDestination !== undefined || undefined}>
    <header><h2>{l.title}</h2><button type="button" className="modal-icon-button" disabled={submitting || saving} onClick={() => handleClose()} aria-label={sourceJob ? language === 'en' ? 'Return to result' : language === 'zh_hant' ? '返回生成結果' : '返回生成结果' : l.close}><X /></button></header>
    <div className="image-edit-workspace"><div className="image-edit-stage" ref={stage}>
    <div className="image-edit-toolbar" ref={toolbar} role="group" aria-label={l.title}>
      <button type="button" className="image-edit-grip" aria-label={dragLabel} title={dragLabel} disabled={editingLocked}
        onPointerDown={e => { if (e.button !== 0 || !e.isPrimary) return; e.preventDefault(); const r = toolbar.current!.getBoundingClientRect(); toolbarDrag.current = { id: e.pointerId, x: e.clientX-r.left, y: e.clientY-r.top }; e.currentTarget.setPointerCapture(e.pointerId); dismissSize(); }}
        onPointerMove={e => { const d = toolbarDrag.current, s = stage.current?.getBoundingClientRect(); if (d?.id === e.pointerId && s) moveToolbar(e.clientX-s.left-d.x, e.clientY-s.top-d.y); }}
        onLostPointerCapture={() => { toolbarDrag.current = undefined; }}
        onKeyDown={e => { const d: Record<string,number[]> = { ArrowLeft:[-12,0],ArrowRight:[12,0],ArrowUp:[0,-12],ArrowDown:[0,12] }; if (!d[e.key]) return; e.preventDefault(); const b = toolbar.current!.getBoundingClientRect(), s = stage.current!.getBoundingClientRect(); moveToolbar(b.left-s.left+d[e.key][0],b.top-s.top+d[e.key][1]); }}><GripVertical size={19} aria-hidden="true" /></button>
      {(['whole','mark','pin','erase','cutout'] as const).map(tool => {
      const Icon = { whole: Image, mark: Pencil, pin: MapPin, erase: Eraser, cutout: Scissors, resize: Scaling }[tool];
      return <button type="button" className="image-edit-tool" key={tool} disabled={editingLocked} aria-label={t[tool]} title={t[tool]} aria-pressed={mode === tool} onClick={() => { drawing.current = undefined; closeComposer(); dismissSize(); setMode(tool); }}><Icon size={19} aria-hidden="true" /><span>{t[tool]}</span></button>;
    })}
      <div className="image-edit-size-wrap" ref={sizeWrap} onPointerEnter={e => { if (e.pointerType === 'mouse' && !editingLocked) { clearTimeout(sizeHover.current); sizeHover.current = setTimeout(() => openSize(), 220); } }} onPointerLeave={() => { clearTimeout(sizeHover.current); if (!sizePinned.current) sizeHover.current = setTimeout(dismissSize, 220); }} onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) dismissSize(); }}
        onKeyDown={e => { if (!['ArrowDown','ArrowUp'].includes(e.key)) return; e.preventDefault(); openSize(true); setTimeout(() => { const options = Array.from(sizePopup.current?.querySelectorAll<HTMLButtonElement>('button') || []), index = options.indexOf(document.activeElement as HTMLButtonElement); options[(index + (e.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length]?.focus(); }, 0); }}>
        <button type="button" ref={sizeButton} className="image-edit-tool" aria-label={t.resize} title={t.resize} disabled={editingLocked} aria-pressed={mode === 'resize'} aria-expanded={sizeMenu} aria-controls="image-edit-size-menu" onClick={e => { closeComposer(); if (sizeMenu && sizePinned.current) dismissSize(); else { openSize(true); if (e.detail === 0) setTimeout(() => sizePopup.current?.querySelector<HTMLButtonElement>('button')?.focus(), 0); } }}><Scaling size={19} aria-hidden="true" /><span>{t.resize}</span><ChevronDown size={12} aria-hidden="true" /></button>
        {sizeMenu && <div className="image-edit-size-menu" id="image-edit-size-menu" ref={sizePopup} role="group" aria-label={t.resize}>
          <button type="button" disabled={editingLocked} onClick={() => chooseSize()}>{language === 'en' ? 'Custom dimensions' : language === 'zh_hant' ? '自訂尺寸' : '自定义尺寸'}</button>
          {['original','1:1','3:4','9:16','4:3','16:9'].map(value => <button key={value} type="button" disabled={editingLocked || !dimensions[0]} onClick={() => chooseSize(value)}>{value === 'original' ? language === 'en' ? 'Original ratio' : language === 'zh_hant' ? '原比例' : '原比例' : value}</button>)}
          <p>{language === 'en' ? 'Resize pixels; no crop or outpainting.' : language === 'zh_hant' ? '調整像素尺寸，不裁剪或擴圖。' : '调整像素尺寸，不裁剪或扩图。'}</p>
        </div>}
      </div>
    </div>
    <div className="image-edit-frame">
      {active && <img src={mediaUrl(path)} alt={item?.title || l.title} onLoad={e => { const next: [number,number] = [e.currentTarget.naturalWidth, e.currentTarget.naturalHeight]; if (next[0]*next[1] > 16_000_000 || Math.max(...next) > 8192) { setDimensions([0,0]); setError(language === 'en' ? 'Image exceeds the editor limit (16 MP / 8,192 px per side).' : language === 'zh_hant' ? '圖片超出編輯上限（1,600 萬像素／每邊 8,192 px）。' : '图片超出编辑上限（1,600 万像素／每边 8,192 px）。'); return; } setDimensions(next); if (!sizeEdited) setSize(next); }} onError={() => { setDimensions([0,0]); setError(l.failed); }} />}
      <canvas ref={canvas} width={active ? dimensions[0] : 0} height={active ? dimensions[1] : 0} tabIndex={canvasActive && !otherDraft && !editingLocked ? 0 : -1} aria-hidden={!canvasActive} aria-label={t.keyboard} style={{ pointerEvents: canvasActive && !otherDraft && !editingLocked ? 'auto' : 'none', touchAction: canvasActive ? 'none' : 'auto' }}
        onFocus={e => setKeyboardTarget(e.currentTarget.matches(':focus-visible'))} onBlur={() => setKeyboardTarget(false)}
        onPointerDown={e => {
          if (editingLocked || otherDraft || !e.isPrimary || e.button !== 0) return;
          e.currentTarget.focus(); const p = point(e), bounds = e.currentTarget.getBoundingClientRect();
          const hit = notesMode && [...notes].reverse().find(note => Math.hypot((p[0]-note.points[0][0])*bounds.width,(p[1]-note.points[0][1])*bounds.height) <= 22);
          if (hit) { drawing.current = undefined; setSelectedNote(hit.id); setCursor(hit.points[0]); focusNote(); return; }
          if (notesMode && writing) { closeComposer(); return; }
          e.currentTarget.setPointerCapture(e.pointerId); startArea(p);
        }}
        onPointerMove={e => { if (editingLocked || !drawing.current || !e.currentTarget.hasPointerCapture(e.pointerId)) return; const p = point(e); if (drawing.current.points.length >= (notesMode ? 1000 : 10000) || (notesMode ? notes : strokes).reduce((n,s) => n+s.points.length, 0) >= 10000) return; drawing.current.points.push(p); if (notesMode) setNotes(s => [...s]); else setStrokes(s => [...s]); setCursor(p); }}
        onPointerUp={() => { const mark = drawing.current && 'kind' in drawing.current; drawing.current = undefined; if (mark) focusNote(); }} onPointerCancel={() => { drawing.current = undefined; }}
        onKeyDown={e => { if (editingLocked || otherDraft) return; const directions: Record<string, number[]> = { ArrowLeft: [-.02,0], ArrowRight: [.02,0], ArrowUp: [0,-.02], ArrowDown: [0,.02] }; const d = directions[e.key]; if (d) { e.preventDefault(); setCursor(p => p.map((v,i) => Math.max(0,Math.min(1,v+d[i])))); } if (e.key === ' ') { e.preventDefault(); startArea([...cursor], true); } if (e.key === 'Enter') { e.preventDefault(); drawing.current = undefined; focusNote(); } if (e.key === 'Delete' && notesMode && selectedNote !== undefined) { e.preventDefault(); drawing.current = undefined; setNotes(previous => previous.filter(note => note.id !== selectedNote)); setSelectedNote(undefined); } }} />
      {notesMode && !otherDraft && <svg className="image-edit-pin-links" aria-hidden="true">{pinPositions.map((pin,index) => Math.hypot(pin.x-pin.anchorX,pin.y-pin.anchorY)>2 && <line key={notes[index].id} x1={pin.anchorX} y1={pin.anchorY} x2={pin.x} y2={pin.y} />)}</svg>}
      {notesMode && !otherDraft && notes.map((note,index) => <button type="button" key={note.id} ref={el => { if (el) pinButtons.current.set(note.id,el); else pinButtons.current.delete(note.id); }} className={`image-edit-pin${writing && note.id === selectedNote ? ' active' : ''}`} style={{ left: pinPositions[index] ? `${pinPositions[index].x}px` : `${note.points[0][0]*100}%`, top: pinPositions[index] ? `${pinPositions[index].y}px` : `${note.points[0][1]*100}%` }} aria-label={`${t.note} ${index+1}`} title={`${t.note} ${index+1}${note.text ? `: ${note.text}` : ''}`} aria-pressed={writing && note.id === selectedNote} disabled={editingLocked} onClick={() => { drawing.current = undefined; setSelectedNote(note.id); setCursor(note.points[0]); focusNote(); }}>{index+1}</button>)}
    </div>{!dimensions[0] && !error && <p role="status">{l.loading}</p>}
    {notesMode && writing && activeNote && !otherDraft && <div className="image-edit-note image-edit-composer" ref={composer} role="group" aria-labelledby="image-edit-note-label" onBlur={e => {
      const next = e.relatedTarget;
      if (activeNote.kind === 'pin' && !activeNote.text.trim() && next instanceof Element
        && !e.currentTarget.contains(next) && !next.closest('.image-edit-pin')) closeComposer();
    }}>
      <label id="image-edit-note-label" htmlFor="image-edit-note-input">{t.note} {notes.indexOf(activeNote)+1}</label>
      <textarea key={activeNote.id} id="image-edit-note-input" ref={noteInput} disabled={editingLocked} maxLength={300} rows={1} placeholder={language === 'en' ? 'Add a note…' : language === 'zh_hant' ? '新增留言…' : '添加留言…'} value={activeNote.text} onFocus={() => { drawing.current = undefined; typingHeight.current = window.visualViewport?.height || innerHeight; }} onBlur={() => setKeyboardOpen(false)} onChange={e => { const text = e.currentTarget.value; setNotes(previous => previous.map(value => value.id === activeNote.id ? { ...value, text } : value)); }} />
      <button type="button" className="image-edit-delete" aria-label={t.remove} title={t.remove} disabled={editingLocked} onClick={() => { drawing.current = undefined; setNotes(previous => previous.filter(note => note.id !== activeNote.id)); setSelectedNote(undefined); closeComposer(); canvas.current?.focus({ preventScroll: true }); }}><Trash2 size={18} aria-hidden="true" /></button>
      <span className="image-edit-sr-only" aria-live="polite">{activeNote.text.length} / 300</span>
    </div>}
    </div>
    <div className="image-edit-version-row"><div className="image-edit-versions" role="group" aria-label={language === 'en' ? 'Image versions' : '圖片版本'}>{[-1,...revisions.map((_,i) => i)].map(index => <button type="button" key={index} ref={revision === index ? selectedVersionButton : undefined} aria-pressed={revision === index} disabled={editingLocked || pendingEdits} onClick={() => changeRevision(index)}>{index < 0 ? language === 'en' ? 'Original' : language === 'zh_hant' ? '原圖' : '原图' : `${language === 'en' ? 'Version' : '版本'} ${index+1}`}</button>)}</div>
      {result && <button type="button" className="image-edit-save" disabled={editingLocked || pendingEdits || result.status === 'accepted'} onClick={save}>{saving ? l.saving : result.status === 'accepted' ? l.saved : l.save}</button>}
      {(!notesMode || notes.length > 0) && (!result || pendingEdits || mode === 'cutout') && <button type="button" ref={applyButton} className={`image-edit-apply primary${notesMode && notes.length > 1 ? ' multi' : ''}`} aria-label={busy ? l.working : applyName} title={busy ? l.working : applyName} aria-busy={busy} disabled={editingLocked || !canApply} onClick={() => { restoreApplyFocus.current = document.activeElement === applyButton.current; focusSourceResult.current = result?.id; void apply(); }}>{busy ? '…' : notesMode && notes.length > 1 ? applyName : <Check size={20} aria-hidden="true" />}</button>}
    </div>
    <div className="image-edit-controls">{otherDraft && <div className="image-edit-held"><p>{t.held}</p><button onClick={() => setMode(otherDraft)}>{t.back} · {t[otherDraft]}</button></div>}<fieldset hidden={!!otherDraft} disabled={editingLocked || !!otherDraft} className="image-edit-fields">
      {canvasActive && <><div className="image-edit-guidance"><p className="image-edit-help">{mode === 'pin' ? t.touchPin : mode === 'mark' ? t.touchMark : t.touchErase}</p><p className="image-edit-keyhelp">{t.keyboard}</p></div>{mode !== 'pin' && <label>{l.brush}<input type="range" min=".005" max=".15" step=".005" value={activeNote?.kind === 'mark' && mode === 'mark' ? activeNote.radius : radius} onChange={e => { const value = Number(e.target.value); setRadius(value); if (mode === 'mark' && activeNote?.kind === 'mark') setNotes(previous => previous.map(note => note.kind === 'mark' && note.id === activeNote.id ? { ...note, radius: value } : note)); }} /></label>}</>}
      {notesMode && <div className="image-edit-notes">{notes.length >= 12 && <p role="status">{t.limits}</p>}
      {notes.length > 1 && <button type="button" className="image-edit-clear-all" onClick={() => { drawing.current = undefined; setNotes([]); setSelectedNote(undefined); closeComposer(); }}>{language === 'en' ? 'Clear all' : '清除全部'}</button>}</div>}
      {mode === 'erase' && <div className="image-edit-tools"><button type="button" disabled={!strokes.length} onClick={() => { setRedo(r => [...r, strokes[strokes.length-1]]); setStrokes(s => s.slice(0,-1)); }}>{l.undo}</button><button type="button" disabled={!redo.length} onClick={() => { setStrokes(s => [...s,redo[redo.length-1]]); setRedo(r => r.slice(0,-1)); }}>{l.redo}</button><button type="button" disabled={!strokes.length} onClick={() => { setStrokes([]); setRedo([]); }}>{l.clear}</button></div>}
      {mode === 'whole' && <><label>{l.ratio}<select value={ratio} onChange={e => setRatio(e.target.value)}>{['auto','1:1','3:2','2:3','16:9','9:16'].map(v => <option key={v} value={v}>{v === 'auto' ? language === 'en' ? 'Auto' : language === 'zh_hant' ? '自動' : '自动' : v}</option>)}</select></label><label>{l.prompt}<textarea value={prompt} rows={4} onChange={e => setPrompt(e.target.value)} /></label>{prompt && <button type="button" onClick={() => setPrompt('')}>{l.clear}</button>}</>}
      {mode === 'resize' && <><div className="image-edit-size">{([0,1] as const).map(axis => <label key={axis}>{axis === 0 ? t.width : t.height}<input type="number" min={1} max={8192} step={1} value={size[axis] || ''} onChange={e => { const value = Number(e.target.value); setSizeEdited(true); setSize(previous => { const next: [number,number] = [...previous]; next[axis] = value; if (keepRatio && dimensions[axis]) next[axis === 0 ? 1 : 0] = Math.max(1, Math.round(value * dimensions[axis === 0 ? 1 : 0] / dimensions[axis])); return next; }); }} /></label>)}</div><label className="image-edit-check"><input type="checkbox" checked={keepRatio} onChange={e => setKeepRatio(e.target.checked)} />{t.linked}</label><button type="button" disabled={!sizeDirty} onClick={() => { setSize([...dimensions]); setSizeEdited(false); }}>{l.clear}</button></>}
      {mode === 'cutout' && <p className="image-edit-help">{language === 'en' ? 'Keep the subject on a transparent background. Complex backgrounds use AI.' : language === 'zh_hant' ? '保留主體，背景變透明。複雜背景會用 AI 處理。' : '保留主体，背景变透明。复杂背景会用 AI 处理。'}</p>}
      {mode === 'resize' && sizeDirty && !canApply && <p role="status">{language === 'en' ? 'Use whole pixels: up to 8,192 per side and 16 megapixels in total.' : language === 'zh_hant' ? '請輸入整數：每邊最多 8,192 px，總像素最多 1,600 萬。' : '请输入整数：每边最多 8,192 px，总像素最多 1,600 万。'}</p>}
      </fieldset>
      {!otherDraft && notesMode && notes.some(note => note.kind === 'pin') && <p className="image-edit-help">{t.pinCost}</p>}
      {error && <p role="alert">{error}</p>}<p role="status">{busy ? l.working : result?.status === 'accepted' ? l.saved : ''}</p>
      {pollPaused && <button type="button" onClick={retryPoll}>{r.retry}</button>}
      {submissionUncertain && <button type="button" disabled={submitting} onClick={apply}>{r.retrySubmission}</button>}
      {(pollPaused || submissionUncertain) && <button type="button" disabled={submitting || saving} onClick={() => handleClose(true)}>{r.history}</button>}
      {result && pendingEdits && !otherDraft && <p className="image-edit-help">{t.pending}</p>}
    </div></div>
  </div>{closeDestination !== undefined && <CloseConfirmation language={language} onCancel={cancelClose} onDiscard={discardAndClose} />}</div>;
}
