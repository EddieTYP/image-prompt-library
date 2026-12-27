import { useUnsavedChanges } from '../hooks/useUnsavedChanges';
import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from 'react';
import { X, Download, Image, Pencil, MapPin, Eraser, Scissors, Scaling, GripVertical, Check, Trash2, ChevronDown, Paintbrush, Layers, Shield, Square, Undo2, Redo2, LocateFixed } from 'lucide-react';
import { api, mediaUrl } from '../api/client';
import { API_ENABLED, IMAGE_API, IMAGE_API_MODELS, imageApiError, isApiJob } from '../api/openaiImages';
import { ImageQualityOptions, apiLevel, apiModel, apiModelLabel, useCheckImageSession, useImageApi } from './ImageApiControls';
import { isDirectCutout, overlayInput } from '../utils/cutout';
import { generationFailure } from '../utils/generationFailures';
import { makeTranslator } from '../utils/i18n';
import { generationSaveError } from '../utils/generationSets';
import { clipStrokePoint, downloadFileName, editOverlaySize } from '../utils/images';
import { ResultQuality, useSavedResult } from './GenerationQuality';
import '../image-edit.css';
import { CutoutTools, cutoutError, useCutout } from './CutoutTools';
import { detailLabels, EditViewTools, useEditViewport } from './EditViewport';
import { EditComparison } from './EditComparison';
import { CutoutRefiner, isRefinement, refinementInput, refinementTitle, type Repair } from './CutoutRefiner';
import { useModalFocus } from '../hooks/useModalFocus';
import type { GenerationJobCreate, GenerationJobRecord, ImageRecord, ItemDetail, UiLanguage } from '../types';

type Stroke = { radius: number; points: number[][]; shape?: 'box'; action?: 'subtract' };
type Note = { id: number; text: string; points: number[][] } & ({ kind: 'pin'; radius?: never } | { kind: 'mark'; radius: number });
type Tool = 'whole' | 'mark' | 'pin' | 'erase' | 'cutout' | 'resize';
const toolCopy = {
  en: { whole: 'Image', mark: 'Mark', pin: 'Note', erase: 'Erase', cutout: 'Cutout', resize: 'Size', held: 'Finish or clear the current edit before starting another.', back: 'Return', touchPin:'Tap the object to edit.', touchMark:'Draw around the area to change.', touchErase:'Brush over the object and its shadow.', eraseKeys: 'Arrows move. Space paints. [ and ] resize the brush.', pinCost:'Object edits use two AI requests: edit, then isolate the object.', note: 'Instruction', remove: 'Delete', empty: 'Tap to add a note, or draw an area with Mark. Each area needs a short instruction.', width: 'Width (px)', height: 'Height (px)', linked: 'Keep proportions', selected: 'Selected area', limits: 'Up to 12 notes · 300 characters each', keyboard: 'Arrow keys move. Space adds a point. Enter finishes a mark. ', pending: 'Apply or clear pending edits before saving.', previous: 'Previous image', next: 'Next image' },
  zh_hant: { whole: '整圖', mark: '標註', pin: '留言', erase: '擦除', cutout: '去背', resize: '尺寸', held: '先套用或清除上一項修改。', back: '返回', touchPin: '點選要修改的物件。', touchMark: '圈起要修改的範圍。', touchErase: '塗過要擦除的物件和陰影。', eraseKeys: '方向鍵移動，空白鍵塗抹，[ 和 ] 調整筆刷。', pinCost: '物件修改會用兩次 AI 請求：改圖、辨認物件邊界。', note: '修改指示', remove: '刪除', empty: '點圖片新增留言，或用標註畫出範圍。每個範圍各自填寫修改指示。', width: '闊度（px）', height: '高度（px）', linked: '保持比例', selected: '已選範圍', limits: '最多 12 項 · 每項 300 字', keyboard: '方向鍵移動；空白鍵加點；Enter 完成標註。', pending: '請先套用或清除未套用修改，再儲存。', previous: '上一張', next: '下一張' },
  zh_hans: { whole: '整图', mark: '标注', pin: '留言', erase: '擦除', cutout: '去背', resize: '尺寸', held: '请先应用或清除上一项修改。', back: '返回', touchPin: '点选要修改的物体。', touchMark: '圈出要修改的区域。', touchErase: '涂过要擦除的物体和阴影。', eraseKeys: '方向键移动，空格键涂抹，[ 和 ] 调整画笔。', pinCost: '物体修改会用两次 AI 请求：改图、识别物体边界。', note: '修改指示', remove: '删除', empty: '点图片新增留言，或用标注画出范围。每个范围各自填写修改指示。', width: '宽度（px）', height: '高度（px）', linked: '保持比例', selected: '已选范围', limits: '最多 12 项 · 每项 300 字', keyboard: '方向键移动；空格键加点；Enter 完成标注。', pending: '请先应用或清除待应用修改，再保存。', previous: '上一张', next: '下一张' },
};
const labels = {
  en: { title: 'Edit image', whole: 'Whole image', selection: 'Selected area', brush: 'Brush size', undo: 'Undo', redo: 'Redo', clear: 'Clear', prompt: 'Describe the change', apply: 'Apply', working: 'Editing…', save: 'Save as new', saved: 'Saved', ratio: 'Aspect ratio', keyboard: 'Draw over the area. Keyboard: arrows move the brush; Space selects.', failed: 'Edit failed. Try again.', saving: 'Saving…', close: 'Close', loading: 'Loading image…' },
  zh_hant: { title: '編輯圖片', whole: '整張圖片', selection: '選取範圍', brush: '筆刷大小', undo: '復原', redo: '重做', clear: '清除', prompt: '修改指示', apply: '套用', working: '編輯中…', save: '另存新作品', saved: '已儲存', ratio: '圖片比例', keyboard: '塗畫選取範圍。鍵盤：方向鍵移動筆刷；空白鍵選取。', failed: '編輯失敗，請重試。', saving: '儲存中…', close: '關閉', loading: '載入圖片…' },
  zh_hans: { title: '编辑图片', whole: '整张图片', selection: '选取范围', brush: '画笔大小', undo: '撤销', redo: '重做', clear: '清除', prompt: '描述修改内容', apply: '应用', working: '编辑中…', save: '另存新作品', saved: '已保存', ratio: '图片比例', keyboard: '涂画选取范围。键盘：方向键移动画笔；空格键选取。', failed: '编辑失败，请重试。', saving: '保存中…', close: '关闭', loading: '加载图片…' },
};
const saveLabels = {
  en: { short: 'Add to original', attach: 'Add to original as a new result', reference: 'Keep the selected version’s input image as a reference in the new item' },
  zh_hant: { short: '加入原作品', attach: '加入原作品作為新結果圖', reference: '在新作品保留此版本用來編輯的圖片作為參考' },
  zh_hans: { short: '加入原作品', attach: '加入原作品作为新结果图', reference: '在新作品保留此版本用于编辑的图片作为参考' },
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

// Only rebuild an edit from the verified copy held by its original job.
// Reusing the generic prompt would silently drop brush strokes or pin locations.
export function isCanvasJob(job: GenerationJobRecord | undefined) {
  const edit = job?.parameters?.image_edit as { mode?: string } | undefined;
  return job?.provider === 'openai_codex_oauth_native' && ['notes', 'erase', 'whole'].includes(edit?.mode || '');
}

export function recoverApiEdit(job: GenerationJobRecord) {
  if (!isApiJob(job) && !isDirectCutout(job) && !isCanvasJob(job)) return;
  const refs = job.parameters?.input_images;
  const path = Array.isArray(refs) && refs.length === 1 && refs[0]?.result_path;
  if (typeof path !== 'string' || !/^generation-references\/[\w-]+\/[\w-]+\.(?:png|jpe?g|gif|webp)$/i.test(path)
      || path.split('/')[1] !== (isCanvasJob(job) ? job.metadata?.legacy_edit_source_id ?? job.id : job.id)) return;
  // History can come from an older library. Do not render incomplete
  // geometry or silently convert a malformed protected edit into a whole one.
  let count = 0;
  const pointsOk = (points: number[][]) => Array.isArray(points) && points.length > 0
    && (count += points.length) <= 10000 && points.every(p => Array.isArray(p) && p.length === 2
      && p.every(n => Number.isFinite(n) && n >= 0 && n <= 1));
  const radiusOk = (n: number) => Number.isFinite(n) && n >= .001 && n <= .25;
  const strokesOk = (strokes: Stroke[], boxes: boolean) => Array.isArray(strokes) && strokes.length > 0
    && strokes.length <= 200 && strokes.every((s, index) => s && pointsOk(s.points) && radiusOk(s.radius)
      && (s.action === undefined || (!boxes && index > 0 && s.action === 'subtract'))
      && (s.shape === undefined || (boxes && s.shape === 'box' && s.points.length === 2
        && s.points[0].every((n,i) => n !== s.points[1][i]))));
  const spec = job.parameters?.image_edit as { mode?: string; strokes?: Stroke[]; protect?: Stroke[]; notes?: Note[] } | undefined;
  const ratio = job.parameters?.requested_aspect_ratio;
  if (spec?.mode === 'whole') {
    if (spec.protect !== undefined && !strokesOk(spec.protect, true)) return;
    return { path, mode: 'whole' as const, protect: spec.protect, ratio: !spec.protect && typeof ratio === 'string' ? ratio : 'auto',
      prompt: job.edited_prompt_text || job.prompt_text || '' };
  }
  if (spec?.mode === 'cutout') return { path, mode: 'cutout' as const, direct: isDirectCutout(job) };
  if (spec?.mode === 'erase' && spec.strokes && strokesOk(spec.strokes, false)) {
    return { path, mode: 'erase' as const, strokes: spec.strokes };
  }
  if (spec?.mode === 'notes' && Array.isArray(spec.notes) && spec.notes.length) {
    if (spec.notes.length > 12 || !spec.notes.every(note => note && typeof note.text === 'string'
        && !!note.text.trim() && note.text.length <= 300 && pointsOk(note.points)
        && (note.kind === 'pin' ? note.points.length === 1 :
          note.kind === 'mark' && note.points.length <= 1000 && radiusOk(note.radius)))) return;
    const notes = spec.notes.map((note, index) => ({ ...note, id: index + 1 }));
    return { path, mode: notes[0].kind, notes };
  }
}

export default function ImageEditPanel({ item, image, sourceJob, reopen, requestedVersionId, active = true, language, onClose, onHistory, onSaved, onSessionChange }: {
  item?: ItemDetail; image?: ImageRecord; sourceJob?: GenerationJobRecord; reopen?: boolean; requestedVersionId?: string;
  active?: boolean; language: UiLanguage; onClose: () => void; onHistory: () => void; onSaved: () => void;
  onSessionChange?: (status: ImageEditSessionStatus) => void;
}) {
  const l = labels[language];
  const r = recoveryLabels[language];
  const [recovered] = useState(() => (reopen && sourceJob) ? recoverApiEdit(sourceJob) : undefined);
  const originalPath = recovered?.path || sourceJob?.result_path || image?.original_path || '';
  const [path, setPath] = useState(originalPath);
  const t = toolCopy[language];
  const detail = detailLabels[language];
  const [result, setResult] = useState<GenerationJobRecord>();
  const [job, setJob] = useState<GenerationJobRecord>();
  const [mode, setMode] = useState<Tool | 'review'>(recovered?.mode || 'pin');
  const [ratio, setRatio] = useState(recovered?.ratio || 'auto');
  const [quality, setQuality] = useState(() => {
    const value = sourceJob?.parameters?.quality;
    return recovered && !isApiJob(sourceJob) && (value === 'low' || value === 'medium' || value === 'high')
      ? String(value) : 'auto';
  });
  const translate = makeTranslator(language);
  const imageApi = useImageApi(translate);
  useCheckImageSession(job);
  const [apiChoice, setApiChoice] = useState<string>(() => isApiJob(sourceJob) ? apiModel(sourceJob?.model) : '');
  const [apiQuality, setApiQuality] = useState<string>(() => apiLevel(isApiJob(sourceJob) ? sourceJob?.parameters?.quality : undefined));
  const cutout = useCutout(language, recovered?.mode === 'cutout', recovered?.direct);
  const localCutout = mode === 'cutout' && cutout.method !== 'cloud';
  const localEdit = mode === 'resize' || localCutout || mode === 'review';
  const paidEdit = Boolean(apiChoice) && !localEdit;
  const [prompt, setPrompt] = useState(recovered?.prompt || '');
  const [brushes, setBrushes] = useState({ mark: .005, erase: .04, whole: .012 });
  const brushName = mode === 'whole' || mode === 'mark' ? mode : 'erase';
  const radius = brushes[brushName];
  const setRadius = (value: number) => setBrushes(prev => ({...prev, [brushName]: value}));
  const [eraseStrokes, setEraseStrokes] = useState<Stroke[]>(recovered?.strokes || []);
  const [eraseRedo, setEraseRedo] = useState<Stroke[]>([]);
  const [subtracting, setSubtracting] = useState(false);
  const [boxAnchor, setBoxAnchor] = useState<number[]>();
  const [protectedAreas, setProtectedAreas] = useState<Stroke[]>(recovered?.protect || []);
  const [protectRedo, setProtectRedo] = useState<Stroke[]>([]);
  const [protection, setProtection] = useState<'brush' | 'box' | undefined>(recovered?.protect ? 'box' : undefined);
  const protecting = mode === 'whole' && !!protection;
  const subtract = mode === 'erase' && subtracting && eraseStrokes.length > 0;
  useLayoutEffect(() => { if (!eraseStrokes.length) setSubtracting(false); }, [eraseStrokes.length]);
  useLayoutEffect(() => { setBoxAnchor(undefined); }, [mode, protection, path]);
  const strokes = mode === 'whole' ? protectedAreas : eraseStrokes;
  const setStrokes = mode === 'whole' ? setProtectedAreas : setEraseStrokes;
  const redo = mode === 'whole' ? protectRedo : eraseRedo;
  const setRedo = mode === 'whole' ? setProtectRedo : setEraseRedo;
  const [pastNotes, setPastNotes] = useState<Note[][]>([]);
  const [futureNotes, setFutureNotes] = useState<Note[][]>([]);
  const [retarget, setRetarget] = useState<Note>();
  const [keyboardMark, setKeyboardMark] = useState<Note>();
  const placeholder = useRef<number | undefined>(undefined);
  const [notes, setNotes] = useState<Note[]>(recovered?.notes || []);
  const [selectedNote, setSelectedNote] = useState<number | undefined>(recovered?.notes?.[0]?.id);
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
  const typingViewport = useRef({ width: 0, height: 0 });
  const nextNoteId = useRef((recovered?.notes?.length || 0) + 1);
  const [size, setSize] = useState<[number, number]>([0, 0]);
  const [sizeEdited, setSizeEdited] = useState(false);
  const [keepRatio, setKeepRatio] = useState(true);
  const [revisions, setRevisions] = useState<GenerationJobRecord[]>([]);
  const [revision, setRevision] = useState(-1);
  // Resolve both the preview and the queued job against the same input.
  // Saved-job metadata can arrive while a manual stroke is already visible.
  const [brushPair, setBrushPair] = useState<ReturnType<typeof refinementInput>>();
  const refining = !!brushPair;
  const refineButton = useRef<HTMLButtonElement>(null);
  const manualButton = useRef<HTMLButtonElement>(null);
  const brushOpener = useRef<HTMLButtonElement | null>(null);
  const [revisionBlocked, setRevisionBlocked] = useState(false);
  const [dimensions, setDimensions] = useState<[number, number]>([0, 0]);
  // A different image can take a while to decode. Do not allow a new width
  // to be paired with the previous revision's height (or aspect ratio).
  const loadRevision = (nextPath: string) => {
    setPath(nextPath);
    setDimensions([0, 0]);
    setSize([0, 0]);
    setSizeEdited(false);
  };
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [retainedReferenceJobId, setRetainedReferenceJobId] = useState<string>();
  const [submitting, setSubmitting] = useState(false);
  const [submissionUncertain, setSubmissionUncertain] = useState(false);
  const [pollPaused, setPollPaused] = useState(false);
  const [pollRetry, setPollRetry] = useState(0);
  const [closeDestination, setCloseDestination] = useState<boolean>();
  const [error, setError] = useState('');
  const [cursor, setCursor] = useState([.5, .5]);
  const [keyboardTarget, setKeyboardTarget] = useState(false);
  const brushRing = useRef<HTMLSpanElement>(null);
  const brushWidth = Math.max(1, Math.round(radius * Math.min(...dimensions))) * 2 + 1;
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
  // Only preview the live stroke. Updating the controls while the pointer is
  // down can recenter the dialog and move an edge through the user's brush.
  const [drawing, setDrawing] = useState(false);
  const gesture = useRef<{
    id: number; stroke: Stroke | Note; limit: number; exited?: boolean;
    frame?: number;
    cursor?: number[];
  } | undefined>(undefined);
  const repaint = useRef<((append?: boolean) => void) | undefined>(undefined);
  const locked = useRef(false);
  const alive = useRef(true);
  const applied = useRef('');
  const requestPending = useRef(false);
  const pendingSubmission = useRef<GenerationJobCreate | undefined>(undefined);
  const submittedMode = useRef<Tool | 'refine'>('whole');
  const applyButton = useRef<HTMLButtonElement>(null);
  const selectedVersionButton = useRef<HTMLButtonElement>(null);
  const restoreApplyFocus = useRef(false);
  const focusSourceResult = useRef<string | undefined>(undefined);
  const notesMode = mode === 'mark' || mode === 'pin';
  const canvasActive = notesMode || mode === 'erase' || protecting;
  const boxTool = protecting && protection === 'box';
  const canvasHelp = notesMode ? t.keyboard : boxTool ? (boxAnchor ? detail.boxEnd : detail.boxKeys) : t.eraseKeys;
  const pendingTap = useRef<{ id: number; point: number[]; x: number; y: number } | undefined>(undefined);
  const viewing = active && (canvasActive || mode === 'whole') && dimensions[0] > 0;
  const view = useEditViewport(viewing, path, () => {
    pendingTap.current = undefined;
    if (gesture.current) endGesture(gesture.current.id, true);
    hideBrush();
  });
  // A redo belongs to exactly one source, even when the draft was undone
  // to empty before changing versions. Never resurrect it on a new image.
  useLayoutEffect(() => {
    setEraseRedo([]); setProtectRedo([]); setPastNotes([]); setFutureNotes([]);
    setRetarget(undefined); setKeyboardMark(undefined);
    setCursor([.5, .5]); setKeyboardTarget(false);
  }, [path]);
  useLayoutEffect(() => {
    gesture.current = undefined; setDrawing(false);
    pendingTap.current = undefined;
    return () => {
      const frame = gesture.current?.frame;
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, [active, mode, protection, path]);
  const zoomWidth = displayWidth * view.zoom;
  // Redrawing a full 16 MP overlay for each pen event stalls mobile devices.
  const overlayLimit = Math.sqrt(2_100_000 * dimensions[0] / Math.max(1, dimensions[1]));
  const [overlayWidth, overlayHeight] = editOverlaySize(
    dimensions[0], dimensions[1], active && canvasActive ? Math.min(zoomWidth, overlayLimit / Math.max(1, window.devicePixelRatio)) : 0, window.devicePixelRatio,
  );
  const displayedJob = result ?? (recovered ? undefined : sourceJob);
  const savedJob = useSavedResult(active && !sourceJob ? image?.generation_job_id : undefined, image?.id);
  const qualityJob = displayedJob ?? savedJob;
  const sourceVersion = recovered ? undefined : sourceJob ?? (image?.file_sha256 && image.file_sha256 === savedJob?.result_sha256 ? savedJob : undefined);
  const repairJob = result ?? sourceVersion;
  const repairPair = refinementInput(repairJob);
  const direct = isDirectCutout(repairJob) && repairJob?.metadata?.generation_route === 'images';
  const overlay = overlayInput(repairJob);
  const directIndex = overlay?.parent ? revisions.findIndex(step => step.result_path === overlay.parent) : -1;
  const canReturnToDirect = directIndex >= 0 || !!overlay?.parent && overlay.parent === sourceVersion?.result_path;
  const baseline = overlay?.path ?? (direct ? repairPair?.source : result && originalPath);
  const versionName = (step?: GenerationJobRecord) =>
    isDirectCutout(step) ? 'Direct' : overlayInput(step) ? cutout.t.overlay : undefined;
  const versionLabel = (index: number) => {
    const step = index < 0 ? sourceVersion : revisions[index];
    const name = versionName(step);
    if (index < 0) return name || (language === 'en' ? 'Original' : language === 'zh_hant' ? '原圖' : '原图');
    return (name || (language === 'en' ? 'Version' : '版本')) + ' ' + (index + 1);
  };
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
  const pendingEdits = !!keyboardMark || !!prompt.trim() || eraseStrokes.length > 0 || protectedAreas.length > 0 || notes.some(note => note.kind === 'mark' || note.text.trim()) || (sizeEdited && sizeDirty);
  const heldDraft = pendingEdits && !(busy && job && ['queued', 'running'].includes(job.status) && !pendingSubmission.current);
  const unsavedVersions = revisions.filter(step => step.status !== 'accepted' && !step.accepted_image_id).length;
  useUnsavedChanges(Boolean(refining || heldDraft || submissionUncertain || unsavedVersions || submitting || saving));
  const sessionChange = useRef(onSessionChange);
  sessionChange.current = onSessionChange;
  useEffect(() => {
    sessionChange.current?.({ unsavedVersions, hasVersions: revisions.length > 0, pendingDraft: refining || heldDraft || submissionUncertain, blocking: submitting || saving, running: busy, childJobIds: [...new Set([...revisions.map(step => step.id), ...(job ? [job.id] : [])])] });
  }, [unsavedVersions, revisions.length, refining, heldDraft, submitting, saving, submissionUncertain, busy, job?.id]);
  const otherDraft: Tool | undefined = !notesMode && notes.length ? notes[0].kind : mode !== 'erase' && eraseStrokes.length ? 'erase' : mode !== 'whole' && (prompt.trim() || protectedAreas.length) ? 'whole' : mode !== 'resize' && sizeEdited && sizeDirty ? 'resize' : undefined;
  const canApply = !drawing && mode !== 'review' && !retarget && !keyboardMark && !boxAnchor && !otherDraft && (mode !== 'cutout' || cutout.ready) && dimensions[0] > 0 && (mode === 'whole' ? !!prompt.trim() : notesMode ? notes.length > 0 && notes.every(note => !!note.text.trim()) : mode === 'erase' ? strokes.length > 0 : mode === 'resize' ? size.every(value => Number.isInteger(value) && value > 0 && value <= 8192) && size[0]*size[1] <= 16000000 && sizeDirty : true);
  const handleClose = (history = false) => {
    if (gesture.current || requestPending.current || submitting || saving) return false;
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
      bar.style.top = `${clamp(toolbarPosition?.y ?? my - 10, 0, my)}px`;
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
        // The home indicator belongs to the screen edge, not the keyboard.
        const safeBottom = parseFloat(getComputedStyle(box).getPropertyValue('--gallery-safe')) || 0;
        const noteBottom = Math.min(vb, innerHeight - safeBottom);
        const left = Math.max(s.left, vl) + 6, right = Math.min(s.right, vr) - 6;
        const top = Math.max(s.top, vt) + 4, bottom = Math.min(s.bottom, noteBottom) - 4;
        const spaceL = pin.left - 6 - left, spaceR = right - pin.right - 6;
        const width = Math.min(252, Math.max(spaceL, spaceR));
        let dock = width < 220 || pin.bottom < top || pin.top > bottom || bottom - top < 52;
        // Reserve the action row first. Long notes scroll inside the input when
        // the keyboard leaves little height, especially in landscape.
        box.style.setProperty('--note-space', `${Math.max(0, noteBottom - vt - 12)}px`);
        box.classList.toggle('short', noteBottom - vt < 144);
        box.classList.toggle('docked', dock);
        box.style.width = `${dock ? Math.min(340, vr - vl - 16) : width}px`;
        input.style.height = '0px'; input.style.height = `${Math.min(112, input.scrollHeight)}px`;
        if (!dock && box.offsetHeight > bottom - top) { dock = true; box.classList.add('docked'); box.style.width = `${Math.min(340, vr - vl - 16)}px`; }
        box.style.left = `${dock ? (vl + vr - box.offsetWidth) / 2 : spaceR >= width ? pin.right + 6 : pin.left - 6 - width}px`;
        const noteTop = dock ? Math.max(vt + 4, noteBottom - box.offsetHeight - 8)
          : clamp((pin.top + pin.bottom - box.offsetHeight) / 2, top, bottom - box.offsetHeight);
        box.style.top = `${noteTop}px`;
        const actions = dock && dialog.current?.querySelector('.image-edit-version-row');
        box.classList.toggle('covers-actions', !!actions && actions.getBoundingClientRect().bottom > noteTop);
      }
    };
    place();
    const observer = new ResizeObserver(place);
    if (stage.current) observer.observe(stage.current);
    if (toolbar.current) observer.observe(toolbar.current);
    const viewportChange = () => {
      const height = window.visualViewport?.height || innerHeight;
      if (noteInput.current && document.activeElement === noteInput.current) {
        // A rotation changes the baseline. Small browser chrome movements and
        // pinch zoom should never leave the toolbar hidden after typing.
        if (typingViewport.current.width !== innerWidth) {
          typingViewport.current = { width: innerWidth, height: innerHeight };
        }
        const heightLoss = Math.max(typingViewport.current.height, innerHeight) - height;
        setKeyboardOpen(heightLoss > 100 && (window.visualViewport?.scale ?? 1) <= 1);
      }
      place();
    };
    window.addEventListener('resize', viewportChange); window.addEventListener('scroll', place, true);
    window.visualViewport?.addEventListener('resize', viewportChange); window.visualViewport?.addEventListener('scroll', place);
    return () => { observer.disconnect(); window.removeEventListener('resize', viewportChange); window.removeEventListener('scroll', place, true); window.visualViewport?.removeEventListener('resize', viewportChange); window.visualViewport?.removeEventListener('scroll', place); };
  }, [toolbarPosition, sizeMenu, writing, activeNote, dimensions, mode, displayWidth, active, view.zoom]);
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
  useLayoutEffect(() => {
    if (active && writing && activeNote) noteInput.current?.focus({ preventScroll: true });
  }, [writing, selectedNote, active]);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => { if (!active) return; const overflow = document.body.style.overflow; document.body.style.overflow = 'hidden'; return () => { document.body.style.overflow = overflow; }; }, [active]);
  const pollEffect = () => {
    if (!job) return;
    if (!['queued', 'running'].includes(job.status)) {
      if (['succeeded', 'accepted'].includes(job.status) && job.result_path && applied.current !== job.id) {
        applied.current = job.id;
        loadRevision(job.result_path); setResult(job);
        if (submittedMode.current === 'refine') {
          setBrushPair(undefined);
          requestAnimationFrame(() => selectedVersionButton.current?.focus({ preventScroll: true }));
        }
        setRevision(revisions.length); setRevisions(previous => [...previous, job]);
        // A cutout has no draft. Leaving Apply armed here would offer a second
        // model request right beside the completed version's save choices.
        if (submittedMode.current === 'cutout' || submittedMode.current === 'refine') setMode('review');
        if (submittedMode.current === 'whole') { setPrompt(''); setProtectedAreas([]); setProtection(undefined); }
        if (submittedMode.current === 'erase') { setStrokes([]); setRedo([]); }
        if (submittedMode.current === 'pin' || submittedMode.current === 'mark') { setNotes([]); setSelectedNote(undefined); setWriting(false); }
      }
      locked.current = false; setBusy(false);
      if (!['succeeded', 'accepted'].includes(job.status)) {
        const boundaryRejected = /^Semantic (?:matte|pins?|surface)\b/i.test(job.error || '');
        setError(job.error === 'Select an area to edit' ? detail.emptyArea : boundaryRejected
          ? language === 'en' ? 'Could not identify the edit boundary. Your image is unchanged. Use Mark to draw the area.'
            : language === 'zh_hant' ? '未能辨認修改範圍，圖片未有改動。請用「標註」圈起要改的位置。'
            : '未能辨认修改范围，图片没有改动。请用“标注”圈出要修改的位置。'
          : isApiJob(job) || isDirectCutout(job) || job.metadata?.error_kind === 'direct_overlay'
            ? generationFailure(job, makeTranslator(language)).guidance
          : cutoutError(language, job.error || '') || job.error || l.failed);
      }
      return;
    }
    if (pollPaused) return;
    const edit = job.parameters?.image_edit as { mode?: string } | undefined;
    const local = ['resize', 'refine', 'local_cutout'].includes(edit?.mode ?? '');
    let active = true;
    let failures = 0;
    let timer: ReturnType<typeof setTimeout>;
    let controller: AbortController | undefined;
    const poll = async () => {
      controller = new AbortController();
      const timeout = setTimeout(() => controller?.abort(), 12000);
      try {
        const next = await api.generationJob(job.id, controller.signal, local);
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
    timer = setTimeout(poll, local ? 0 : 500);
    return () => { active = false; clearTimeout(timer); controller?.abort(); };
  };
  useEffect(pollEffect, [job?.id, job?.status, pollPaused, pollRetry, l.failed, r.reconnecting, r.unreachable]);
  const drawOverlay = (append = false) => {
    const c = canvas.current;
    if (!c || !c.width || !c.height) return;
    const ctx = c.getContext('2d');
    if (!ctx) return;
    const current = drawing ? gesture.current : undefined;
    if (!active || !canvasActive || otherDraft) {
      ctx.clearRect(0, 0, c.width, c.height);
      return;
    }
    const preview = current?.stroke ?? keyboardMark;
    const areas: (Stroke | Note)[] = notesMode ? notes.filter(note => note.id !== retarget?.id || !preview) : [...strokes];
    if (preview) areas.push(preview);
    else if (boxAnchor && boxTool) areas.push({ shape: 'box', points: [boxAnchor, cursor], radius });
    // Clip to the full erase drawing during a drag. Keeping each stroke
    // intact preserves antialiasing at joins, overlaps and subtractions.
    const clipped = append && current && mode === 'erase' && !keyboardTarget;
    if (clipped) {
      let left = 1, top = 1, right = 0, bottom = 0, maxRadius = 0;
      for (const area of areas) {
        maxRadius = Math.max(maxRadius, area.radius ?? 0);
        for (const [x, y] of area.points) {
          left = Math.min(left, x); top = Math.min(top, y);
          right = Math.max(right, x); bottom = Math.max(bottom, y);
        }
      }
      const pad = Math.ceil(maxRadius * Math.min(c.width, c.height)) + 4;
      const x = Math.floor(left * c.width) - pad, y = Math.floor(top * c.height) - pad;
      ctx.save(); ctx.beginPath();
      ctx.rect(x, y, Math.ceil(right*c.width) + pad - x, Math.ceil(bottom*c.height) + pad - y);
      ctx.clip();
    }
    ctx.clearRect(0, 0, c.width, c.height);
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    for (const stroke of areas) {
      const note = 'kind' in stroke ? stroke : undefined;
      const selected = !note || note === preview || note.id === selectedNote;
      ctx.strokeStyle = selected ? 'rgba(20,110,220,.35)' : 'rgba(45,54,65,.24)';
      ctx.fillStyle = selected ? 'rgba(20,110,220,.3)' : 'rgba(65,75,85,.16)';
      if (mode === 'erase') {
        ctx.globalCompositeOperation = 'action' in stroke && stroke.action === 'subtract' ? 'destination-out' : 'source-over';
        ctx.strokeStyle = ctx.fillStyle = '#146edc';
      }
      if (mode === 'whole') {
        ctx.strokeStyle = 'rgba(10,141,109,.56)';
        ctx.fillStyle = 'rgba(10,141,109,.38)';
        if ('shape' in stroke && stroke.shape === 'box') {
          const [[x, y], [ex, ey] = [x, y]] = stroke.points;
          ctx.lineWidth = Math.max(1, 1.5*c.width / Math.max(1, zoomWidth));
          ctx.fillRect(x*c.width, y*c.height, (ex-x)*c.width, (ey-y)*c.height);
          const pending = boxAnchor === stroke.points[0];
          if (pending) ctx.setLineDash([5, 4]);
          ctx.strokeRect(x*c.width, y*c.height, (ex-x)*c.width, (ey-y)*c.height);
          if (pending) ctx.setLineDash([]);
          continue;
        }
      }
      if (stroke.radius !== undefined) {
        const shortSide = Math.min(...dimensions);
        const r = (Math.max(1, Math.round(stroke.radius * shortSide)) + .5) * Math.min(c.width, c.height) / shortSide;
        ctx.lineWidth = r * 2;
        ctx.beginPath();
        for (let i = 0; i < stroke.points.length; i++) {
          const x = stroke.points[i][0]*c.width, y = stroke.points[i][1]*c.height;
          if (!i) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        if (note && stroke.points.length >= 3) { ctx.closePath(); ctx.fill(); }
        ctx.stroke();
        if (stroke.points.length === 1) { const [x,y] = stroke.points[0]; ctx.beginPath(); ctx.arc(x*c.width,y*c.height,r,0,Math.PI*2); ctx.fill(); }
      }
    }
    if (clipped) ctx.restore();
    ctx.globalCompositeOperation = 'source-over';
    if (keyboardTarget) {
      const x = cursor[0]*c.width, y = cursor[1]*c.height;
      const unit = c.width / Math.max(1, zoomWidth || c.getBoundingClientRect().width);
      ctx.beginPath();
      if (mode === 'pin' || protecting && protection === 'box') { ctx.moveTo(x-6*unit,y); ctx.lineTo(x+6*unit,y); ctx.moveTo(x,y-6*unit); ctx.lineTo(x,y+6*unit); }
      else ctx.arc(x,y,brushWidth / 2 * c.width / Math.max(1, dimensions[0]),0,Math.PI*2);
      // Two edges keep the target visible over both highlights and shadows.
      ctx.strokeStyle = '#242321'; ctx.lineWidth = 3.5*unit; ctx.stroke();
      ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.5*unit; ctx.stroke();
    }
  };
  useLayoutEffect(() => {
    repaint.current = drawOverlay;
    drawOverlay();
  }, [strokes, notes, selectedNote, dimensions, mode, brushWidth, cursor, keyboardTarget, canvasActive, notesMode, otherDraft, zoomWidth, overlayWidth, overlayHeight, active, protecting, protection, boxAnchor, keyboardMark, drawing, retarget]);
  const point = (e: PointerEvent<HTMLCanvasElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    return [(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height];
  };
  // Hover moves a separate cursor. Do not repaint every saved stroke for it.
  const hideBrush = () => brushRing.current?.removeAttribute('data-visible');
  const followBrush = (event: PointerEvent<HTMLCanvasElement>, [x, y]: number[]) => {
    if (keyboardTarget) setKeyboardTarget(false);
    const ring = brushRing.current;
    if (!ring) return;
    if (event.pointerType === 'touch' || x < 0 || x > 1 || y < 0 || y > 1) { hideBrush(); return; }
    ring.style.left = x * 100 + '%';
    ring.style.top = y * 100 + '%';
    ring.dataset.visible = 'true';
  };
  const rememberNotes = (snapshot: Note[]) => {
    setPastNotes(previous => [...previous.slice(-23), snapshot]);
    setFutureNotes([]);
  };
  const editInstruction = (id: number, text: string) => {
    // History tracks geometry. Undoing a different note must never roll the
    // surviving instructions back to stale text.
    if (id === placeholder.current) {
      if (text.trim()) {
        rememberNotes(notes.filter(n => n.id !== id));
        placeholder.current = undefined;
      }
      setNotes(list => list.map(n => n.id === id ? { ...n, text } : n));
      return;
    }
    const update = (list: Note[]) => list.map(value => value.id === id ? { ...value, text } : value);
    setNotes(update);
    setPastNotes(history => history.map(update));
    setFutureNotes([]);
  };
  const changeNotes = (next: Note[]) => {
    if (!notes.some(n => n.id === placeholder.current) || next.length !== notes.length - 1) {
      rememberNotes(notes.filter(n => n.id !== placeholder.current));
    }
    setKeyboardMark(undefined);
    setNotes(next);
    setRetarget(undefined); setSelectedNote(undefined); closeComposer();
  };
  const stepNotes = (back: boolean) => {
    if (gesture.current) return;
    if (keyboardMark) {
      if (back) setKeyboardMark(undefined);
      return;
    }
    const stack = back ? pastNotes : futureNotes;
    if (!stack.length) return;
    const previous = stack[stack.length - 1];
    (back ? setFutureNotes : setPastNotes)(other => [...other, notes.filter(n => n.id !== placeholder.current)]);
    (back ? setPastNotes : setFutureNotes)(stack.slice(0, -1));
    setNotes(previous);
    const selected = previous[previous.length-1];
    setSelectedNote(selected?.id); setRetarget(undefined); closeComposer();
    if (selected) { view.reveal(selected.points[0]); setCursor(selected.points[0]); }
  };
  const reposition = (kind: 'pin' | 'mark', note = activeNote) => {
    if (!note) return;
    setError(''); setSelectedNote(note.id); setCursor(note.points[0]); view.reveal(note.points[0]);
    setKeyboardMark(undefined); setRetarget(note); setMode(kind); view.setHand(false);
    closeComposer();
    canvas.current?.focus({ preventScroll: true });
  };
  const undoErase = () => {
    if (boxAnchor) { setBoxAnchor(undefined); return; }
    if (gesture.current || !strokes.length) return;
    setRedo([...redo, strokes[strokes.length - 1]]);
    setStrokes(strokes.slice(0, -1));
  };
  const redoErase = () => {
    if (gesture.current || boxAnchor || !redo.length) return;
    setStrokes([...strokes, redo[redo.length - 1]]);
    setRedo(redo.slice(0, -1));
  };
  const add = (stroke: Stroke) => { setError(''); setStrokes(s => [...s, stroke]); setRedo([]); };
  const focusNote = () => {
    if (!notesMode) return;
    // The layout effect focuses a new input. Reopening the same pin reuses
    // its input. A deferred second focus would steal the user's first Tab.
    if (writing) noteInput.current?.focus({ preventScroll: true });
    setWriting(true);
  };
  const commitMark = (mark: Note) => {
    rememberNotes(notes);
    setNotes(retarget ? notes.map(note => note.id === mark.id ? mark : note) : [...notes, mark]);
    setSelectedNote(mark.id); setKeyboardMark(undefined); setRetarget(undefined);
    focusNote();
  };
  const startArea = (p: number[], keyboard = false): Note | Stroke | undefined => {
    if (editingLocked) return;
    setCursor(p);
    if (notesMode) {
      const used = notes.reduce((total,n) => total + (n === retarget ? 0 : n.points.length), 0);
      if (keyboard && mode === 'mark' && keyboardMark) {
        if (keyboardMark.points.length < 1000 && used + keyboardMark.points.length < 10000) {
          setKeyboardMark({ ...keyboardMark, points: [...keyboardMark.points, p] });
        }
        return;
      }
      if ((notes.length >= 12 && !retarget) || used >= 10000) return;
      const note: Note = { id: retarget?.id ?? nextNoteId.current++, ...(mode === 'pin' ? {kind: 'pin'} : {kind: 'mark', radius}), points: [p], text: retarget?.text || '' };
      if (note.kind === 'mark') {
        if (!keyboard) return note;
        setKeyboardMark(note);
        return;
      }
      if (retarget) rememberNotes(notes);
      else placeholder.current = note.id;
      setNotes(prev => retarget ? prev.map(n => n.id === note.id ? note : n) : [...prev, note]);
      setRetarget(undefined); setSelectedNote(note.id);
      focusNote();
    } else if (mode === 'whole' && protection === 'box') {
      if (strokes.length >= 200 || strokes.reduce((count,s) => count+s.points.length,0) > 9998) return;
      if (!keyboard) return { radius, points: [p], shape: 'box' };
      if (!boxAnchor) setBoxAnchor(p);
      else if (boxAnchor.every((v,i) => v !== p[i])) {
        add({ radius, points: [boxAnchor, p], shape: 'box' });
        setBoxAnchor(undefined);
      }
    } else if (strokes.length < 200 && strokes.reduce((count, stroke) => count + stroke.points.length, 0) < 10000) {
      const stroke: Stroke = { radius, points: [p], ...(subtract ? { action: 'subtract' } : {}) };
      if (!keyboard) return stroke;
      add(stroke);
    }
  };
  const endGesture = (id: number, cancelled: boolean) => {
    const current = gesture.current;
    if (!current || current.id !== id) return;
    if (current.frame !== undefined) cancelAnimationFrame(current.frame);
    if (current.cursor) setCursor(current.cursor);
    gesture.current = undefined;
    setDrawing(false);
    if (cancelled) return;
    const { stroke } = current;
    if ('kind' in stroke) {
      commitMark(stroke);
    } else {
      if (stroke.shape === 'box') {
        if (stroke.points.length < 2 || stroke.points[0].some((v,i) => v === stroke.points[1][i])) return;
        setBoxAnchor(undefined);
      }
      add(stroke);
    }
  };
  useLayoutEffect(() => {
    const button = selectedVersionButton.current, versions = button?.parentElement;
    if (!active || !versions || !button) return;
    const reveal = () => {
      const bounds = versions.getBoundingClientRect(), selected = button.getBoundingClientRect();
      if (selected.left < bounds.left) versions.scrollLeft += selected.left - bounds.left;
      if (selected.right > bounds.right) versions.scrollLeft += selected.right - bounds.right;
    };
    reveal();
    const observer = new ResizeObserver(reveal);
    observer.observe(versions);
    return () => observer.disconnect();
  }, [revision, active, mode]);
  const changeRevision = (index: number) => {
    if (gesture.current || editingLocked || pendingEdits || refining || index === revision) return;
    const previous = revisions[index];
    const nextPath = previous?.result_path || originalPath;
    setError(''); setRevision(index);
    setResult(previous);
    if (nextPath !== path) loadRevision(nextPath);
  };
  // A history click selects once, on return. Never defer a blocked switch
  // until the user finishes a draft or a running edit.
  useLayoutEffect(() => {
    setRevisionBlocked(false);
    if (!active || !requestedVersionId) return;
    const index = revisions.findIndex(step => step.id === requestedVersionId);
    if (index < 0 || index === revision) return;
    if (gesture.current || editingLocked || pendingEdits) setRevisionBlocked(true);
    else changeRevision(index);
  }, [active, requestedVersionId]);
  const apply = async (repairs?: Repair[] | 'overlay') => {
    if (locked.current || gesture.current || (!pendingSubmission.current && !repairs && !canApply)) return;
    let submission = pendingSubmission.current;
    const input = result || sourceJob
      ? { source: 'generated', result_path: result?.result_path || recovered?.path || sourceJob?.result_path }
      : { source: 'library', image_id: image?.id };
    if (!submission && (repairs || localCutout)) {
      if (pendingEdits || !dimensions[0] || (repairs && !repairs.length)) return;
      // Use the verified pre-cutout copy for follow-up repairs. A first
      // manual pass can start directly from any editable image.
      const restoring = repairs === 'overlay';
      if (restoring && (!direct || !repairPair)) return;
      const pair = restoring ? repairPair
        : repairs && brushPair && brushPair.current !== brushPair.source ? brushPair : undefined;
      const method = repairs ? 'manual' : cutout.method;
      submission = {
        source_item_id: item?.id, provider: 'openai_codex_oauth_native',
        mode: 'image_edit', prompt_text: restoring ? cutout.t.overlay : pair ? refinementTitle(language) : t.cutout + ' · ' + cutout.t[method],
        prompt_language: language,
        parameters: {
          input_images: pair ? [pair.current, pair.source].map(result_path => ({ source: 'generated', result_path })) : [input],
          image_edit: restoring ? { mode: 'refine', method: 'overlay' }
            : pair ? { mode: 'refine', strokes: repairs } : { mode: 'local_cutout', method, strokes: repairs },
        },
      };
    }
    if (!submission) {
      if (mode === 'review') return;
      if (mode === 'whole' && protectedAreas.some(stroke => stroke.shape === 'box' &&
          stroke.points[0].every((n,i) => Math.min(n,stroke.points[1][i]) === 0 && Math.max(n,stroke.points[1][i]) === 1))) {
        setError(detail.full); return;
      }
      const edit = notesMode ? { mode: 'notes', notes: notes.map(note => ({ kind: note.kind, points: note.points.map(point => [...point]), ...(note.kind === 'mark' ? { radius: note.radius } : {}), text: note.text.trim() })) } : mode === 'erase' ? { mode, strokes: strokes.map(stroke => ({ radius: stroke.radius, ...(stroke.action ? { action: stroke.action } : {}), points: stroke.points.map(point => [...point]) })) } : mode === 'resize' ? { mode, width: size[0], height: size[1] }
        : mode === 'whole' && protectedAreas.length ? { mode, protect: protectedAreas.map(s => ({ ...s, points: s.points.map(p => [...p]) })) }
        : mode === 'cutout' && cutout.direct ? { mode, method: 'direct' } : { mode };
      const instruction = mode === 'whole' ? prompt.trim() : notesMode ? language === 'en' ? 'Local edits' : language === 'zh_hant' ? '局部修改' : '局部修改'
        : mode === 'cutout' && cutout.direct ? t.cutout + ' · Direct' : t[mode];
      submission = {
        source_item_id: item?.id, provider: paidEdit ? IMAGE_API : 'openai_codex_oauth_native',
        model: paidEdit ? apiChoice : undefined, prompt_text: instruction,
        prompt_language: /^[\x00-\x7F]*$/.test(instruction) ? 'en' : language, mode: 'image_edit',
        parameters: {
          requested_aspect_ratio: mode === 'whole' && !protectedAreas.length ? ratio : 'auto',
          aspect_ratio_prompt_injection: !paidEdit && mode === 'whole' && !protectedAreas.length && ratio !== 'auto',
          quality: mode === 'resize' ? 'auto' : paidEdit ? apiQuality : quality,
          input_images: [input],
          image_edit: edit,
        },
      };
    }
    const send = isApiJob(submission) ? await imageApi.approve(submission) : undefined;
    if ((isApiJob(submission) && !send) || locked.current || !alive.current) return;
    if (!pendingSubmission.current) submittedMode.current = repairs || mode === 'review' ? 'refine' : mode;
    pendingSubmission.current = submission;
    locked.current = true; requestPending.current = true; setSubmitting(true); setBusy(true); setError('');
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 20000);
    try {
      const created = send ? await send(controller.signal) : await api.createGenerationJob(pendingSubmission.current, controller.signal);
      if ('jobs' in created) throw new Error('Unexpected image set');
      pendingSubmission.current = undefined;
      if (alive.current) { setSubmissionUncertain(false); setPollPaused(false); setJob(created); }
    } catch (e) {
      if (alive.current) {
        const status = (e as { status?: number })?.status;
        const rejected = status !== undefined && status >= 400 && status < 500;
        if (rejected) pendingSubmission.current = undefined;
        setSubmissionUncertain(!rejected);
        setError(isApiJob(submission) ? imageApiError(e, translate) : rejected && e instanceof Error ? e.message : r.uncertain);
        setBusy(false); locked.current = false;
      }
    } finally { clearTimeout(timeout); requestPending.current = false; if (alive.current) setSubmitting(false); }
  };
  const save = async (attach = false, includeReferenceImages = false) => {
    if (gesture.current || locked.current || !result || result.status === 'accepted' || result.accepted_image_id || pendingEdits) return;
    if (attach && (!item || result.source_item_id !== item.id)) return;
    locked.current = true; setSaving(true); setError('');
    requestPending.current = true;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 20000);
    try {
      const accepted = attach && item
        ? await api.acceptGenerationJobIntoItem(result.id, item.id, controller.signal)
        : await api.acceptGenerationJobAsNewItem(result.id, {
          title: `${item?.title || (language === 'en' ? 'Generated image' : language === 'zh_hant' ? '生成圖片' : '生成图片')} · ${language === 'en' ? 'Edited' : language === 'zh_hant' ? '已編輯' : '已编辑'}`,
          notes: '',
          include_reference_images: includeReferenceImages,
          ...(item?.prompts?.length && (!sourceJob || (sourceJob.mode === 'image_edit' && sourceJob.source_item_id === item.id))
            ? { prompts: item.prompts.map(({ language, text, is_primary, is_original }) => ({ language, text, is_primary, is_original })) }
            : sourceJob ? { prompts: [{ language: sourceJob.prompt_language || 'en',
              text: sourceJob.edited_prompt_text || sourceJob.prompt_text, is_primary: true, is_original: true }] } : {}),
        }, controller.signal);
      if (alive.current) {
        const savedJob = { ...accepted.job, result_path: accepted.job.result_path || result.result_path };
        setResult(savedJob);
        setRevisions(previous => previous.map(value => value.id === savedJob.id ? savedJob : value));
        onSaved();
      }
    }
    catch (e) {
      if (alive.current) setError(generationSaveError(e, makeTranslator(language), l.failed));
    }
    finally { clearTimeout(timeout); requestPending.current = false; locked.current = false; if (alive.current) setSaving(false); }
  };
  const moveToolbar = (x: number, y: number) => { dismissSize(); setToolbarPosition({ x, y }); };
  const chooseSize = (value?: string) => {
    if (editingLocked) return;
    setKeyboardMark(undefined); setRetarget(undefined); closeComposer(); setMode('resize'); dismissSize();
    sizeButton.current?.focus({ preventScroll: true });
    if (!value || !dimensions[0] || notes.length || eraseStrokes.length || protectedAreas.length || prompt.trim()) return;
    setSizeEdited(true); setKeepRatio(value === 'original');
    if (value === 'original') setSize([...dimensions]);
    else {
      const [w,h] = value.split(':').map(Number), scale = Math.min(dimensions[0]/w,dimensions[1]/h);
      setSize([Math.max(1,Math.round(w*scale)),Math.max(1,Math.round(h*scale))]);
    }
  };
  const pinPositions: { x: number; y: number; anchorX: number; anchorY: number }[] = [];
  if (zoomWidth && dimensions[0]) {
    const height = zoomWidth * dimensions[1] / dimensions[0];
    for (const note of notes) {
      const anchorX = note.points[0][0] * zoomWidth, anchorY = note.points[0][1] * height;
      const clamp = (value: number, max: number) => Math.max(13, Math.min(value, max - 13));
      let position = { x: clamp(anchorX, zoomWidth), y: clamp(anchorY, height), anchorX, anchorY };
      // Separate touch badges only; the edit points sent to the API stay untouched.
      search: for (let ring = 0; ring <= 12; ring++) {
        for (let dy = -ring; dy <= ring; dy++) for (let dx = -ring; dx <= ring; dx++) {
          if (Math.max(Math.abs(dx), Math.abs(dy)) !== ring) continue;
          const x = clamp(anchorX + dx * 30, zoomWidth), y = clamp(anchorY + dy * 30, height);
          if (pinPositions.every(pin => Math.hypot(pin.x-x, pin.y-y) >= 28)) { position = { x, y, anchorX, anchorY }; break search; }
        }
      }
      pinPositions.push(position);
    }
  }
  const selectCutout = (index: number) => {
    changeRevision(index);
    requestAnimationFrame(() => selectedVersionButton.current?.focus({ preventScroll: true }));
  };
  const showOverlay = () => {
    if (gesture.current || !repairPair || !direct || editingLocked || pendingEdits || !dimensions[0]) return;
    const existing = revisions.findIndex(step => overlayInput(step)?.parent === repairPair.current);
    if (existing < 0) { void apply('overlay'); return; }
    selectCutout(existing);
  };
  const applyName = notesMode && notes.length > 1 ? `${l.apply} ${notes.length} ${language === 'en' ? 'edits' : language === 'zh_hant' ? '項' : '项'}` : l.apply;
  const openBrush = (button: HTMLButtonElement | null) => {
    if (gesture.current || !dimensions[0] || editingLocked || pendingEdits) return;
    brushOpener.current = button;
    setError(''); setBrushPair(repairPair ?? { current: path, source: path });
  };
  const applyButtonNode = (
    <button type="button" ref={applyButton} className="image-edit-apply primary" aria-label={busy ? l.working : applyName}
      aria-busy={busy} disabled={editingLocked || !canApply} onClick={() => {
        restoreApplyFocus.current = document.activeElement === applyButton.current;
        focusSourceResult.current = result?.id;
        void apply();
      }}>
      {!busy && <Check size={17} aria-hidden="true" />}{busy ? l.working : applyName}
    </button>
  );
  const drawingHint = view.hand ? detail.handHint
    : retarget ? mode === 'pin' ? detail.moveHint : detail.replace
    : mode === 'pin' ? t.touchPin : mode === 'mark' ? t.touchMark
    : mode === 'erase' ? (subtract ? detail.subtractHint : t.touchErase) : boxTool ? (boxAnchor ? detail.boxEnd : detail.boxHint) : detail.brushHint;
  const showPinCost = !otherDraft && notesMode && (mode === 'pin' || notes.some(note => note.kind === 'pin'));
  const retryPin = error && notesMode && !writing && !retarget && !keyboardMark &&
    /^Semantic (?:matte|pins?|surface)\b/i.test(job?.error || '') &&
    notes.filter(n => n.kind === 'pin').length === 1 ? notes.find(n => n.kind === 'pin') : undefined;
  const requested = result?.parameters?.requested_aspect_ratio;
  const requestedParts = typeof requested === 'string' && /^\d+:\d+$/.test(requested) ? requested.split(':').map(Number) : undefined;
  const ratioMiss = (result?.parameters?.image_edit as { mode?: string })?.mode === 'whole'
    && requestedParts && dimensions[0] && Math.abs(dimensions[0] * requestedParts[1] / (dimensions[1] * requestedParts[0]) - 1) > .02;
  const dragLabel = language === 'en' ? 'Move toolbar' : language === 'zh_hant' ? '移動工具列' : '移动工具栏';
  return <div className="image-edit-overlay" style={active ? undefined : { display: 'none' }} inert={!active} aria-hidden={!active || undefined}><div className={`image-edit-panel${keyboardOpen ? ' keyboard-open' : ''}`} role="dialog" aria-modal={active ? 'true' : undefined} aria-label={l.title} tabIndex={-1} ref={dialog} onKeyDown={e => {
    if (view.hand && !e.altKey && !e.ctrlKey && !e.metaKey && !(e.target as HTMLElement).closest('textarea,select,input,[contenteditable=true]')
        && view.panKey(e.key)) { e.preventDefault(); e.stopPropagation(); return; }
    if (e.key === 'Escape') {
      if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) { e.stopPropagation(); return; }
      if (gesture.current) {
        e.preventDefault(); e.stopPropagation();
        const id = gesture.current.id;
        endGesture(id, true);
        if (canvas.current?.hasPointerCapture(id)) canvas.current.releasePointerCapture(id);
        return;
      }
      if (keyboardMark) {
        e.preventDefault(); e.stopPropagation(); setKeyboardMark(undefined);
        if (retarget) { setMode(retarget.kind); setRetarget(undefined); }
        return;
      }
      if (boxAnchor) { e.preventDefault(); e.stopPropagation(); setBoxAnchor(undefined); return; }
      if (sizeMenu) { e.preventDefault(); e.stopPropagation(); dismissSize(); sizeButton.current?.focus({ preventScroll: true }); return; }
      if (writing) { e.preventDefault(); e.stopPropagation(); closeComposer(true); return; }
      if (retarget) { e.preventDefault(); e.stopPropagation(); setMode(retarget.kind); setRetarget(undefined); return; }
      if (view.hand) { e.preventDefault(); e.stopPropagation(); view.setHand(false); return; }
    }
    if (canvasActive && !otherDraft && !editingLocked && !gesture.current && !sizeMenu &&
        !e.altKey && !e.nativeEvent.isComposing && !(e.target as HTMLElement).closest('textarea,select,[contenteditable=true],input:not([type=range])')) {
      const key = e.key.toLowerCase();
      if ((e.ctrlKey || e.metaKey) && (key === 'z' || key === 'y')) {
        e.preventDefault(); e.stopPropagation();
        const undo = key === 'z' && !e.shiftKey;
        if (notesMode) stepNotes(undo);
        else if (undo) undoErase(); else redoErase();
        return;
      }
      if (!e.ctrlKey && !e.metaKey && mode !== 'pin' && (key === '[' || key === ']')) {
        e.preventDefault(); e.stopPropagation();
        setRadius(Math.min(150, Math.max(1, Math.round(radius * 1000) + (key === '[' ? -1 : 1) * (radius <= .01 ? 1 : 5))) / 1000);
        return;
      }
    }
    handleModalKeyDown(e);
  }} inert={closeDestination !== undefined} aria-hidden={closeDestination !== undefined || undefined}>
    <header inert={drawing}>
      <h2>{l.title}</h2>
      {dimensions[0] > 0 && <span className="image-edit-dimensions">{dimensions[0]} × {dimensions[1]}</span>}
      {mode === 'review' ? null : localEdit ? <span className="image-edit-local">{cutout.t.local}</span> : (
        <div className="image-edit-sources">
          {API_ENABLED && <select className="image-edit-provider" aria-label={translate('providers')}
            value={apiChoice} disabled={editingLocked} onChange={event => {
              const next = event.currentTarget.value;
              setApiChoice(next);
              if (next && !imageApi.ready) imageApi.configure();
            }}>
            <option value="">ChatGPT</option>
            {IMAGE_API_MODELS.map(model =>
              <option key={model} value={model}>OpenAI API · {apiModelLabel(model)}</option>)}
          </select>}
          <label className="image-edit-quality" title={translate(paidEdit ? 'imageApiQualityHelp' : 'codexPreferenceHelp')}>
            <span>{translate(paidEdit ? 'qualityEdit' : 'codexPreference')}</span>
            <select aria-label={translate(paidEdit ? 'qualityEdit' : 'codexPreference')} value={paidEdit ? apiQuality : quality} disabled={editingLocked}
              onChange={event => (paidEdit ? setApiQuality : setQuality)(event.currentTarget.value)}>
              <ImageQualityOptions t={translate} paid={paidEdit} />
            </select>
          </label>
        </div>
      )}
      <button type="button" className="modal-icon-button" disabled={submitting || saving} onClick={() => handleClose()} aria-label={sourceJob ? language === 'en' ? 'Return to result' : language === 'zh_hant' ? '返回生成結果' : '返回生成结果' : l.close}><X /></button></header>
    <div className="image-edit-workspace" data-tool={mode}><div className="image-edit-stage" ref={stage}>
    <div className="image-edit-toolbar" inert={drawing} ref={toolbar} role="group" aria-label={l.title}>
      <button type="button" className="image-edit-grip" aria-label={dragLabel} title={dragLabel} disabled={editingLocked}
        onPointerDown={e => { if (e.button !== 0 || !e.isPrimary) return; e.preventDefault(); const r = toolbar.current!.getBoundingClientRect(); toolbarDrag.current = { id: e.pointerId, x: e.clientX-r.left, y: e.clientY-r.top }; e.currentTarget.setPointerCapture(e.pointerId); dismissSize(); }}
        onPointerMove={e => { const d = toolbarDrag.current, s = stage.current?.getBoundingClientRect(); if (d?.id === e.pointerId && s) moveToolbar(e.clientX-s.left-d.x, e.clientY-s.top-d.y); }}
        onLostPointerCapture={() => { toolbarDrag.current = undefined; }}
        onKeyDown={e => { const d: Record<string,number[]> = { ArrowLeft:[-12,0],ArrowRight:[12,0],ArrowUp:[0,-12],ArrowDown:[0,12] }; if (!d[e.key]) return; e.preventDefault(); const b = toolbar.current!.getBoundingClientRect(), s = stage.current!.getBoundingClientRect(); moveToolbar(b.left-s.left+d[e.key][0],b.top-s.top+d[e.key][1]); }}><GripVertical size={19} aria-hidden="true" /></button>
      {(['whole','mark','pin','erase','cutout'] as const).map(tool => {
      const Icon = { whole: Image, mark: Pencil, pin: MapPin, erase: Eraser, cutout: Scissors, resize: Scaling }[tool];
      return <button type="button" className="image-edit-tool" key={tool} disabled={editingLocked} aria-label={t[tool]} title={t[tool]} aria-pressed={mode === tool} onClick={() => { closeComposer(); dismissSize(); setKeyboardMark(undefined); setRetarget(undefined); view.setHand(false); setMode(tool); }}><Icon size={19} aria-hidden="true" /><span>{t[tool]}</span></button>;
    })}
      <div className="image-edit-size-wrap" ref={sizeWrap} onPointerEnter={e => { if (e.pointerType === 'mouse' && !editingLocked) { clearTimeout(sizeHover.current); sizeHover.current = setTimeout(() => openSize(), 220); } }} onPointerLeave={() => { clearTimeout(sizeHover.current); if (!sizePinned.current) sizeHover.current = setTimeout(dismissSize, 220); }} onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) dismissSize(); }}
        onKeyDown={e => {
          if (!['ArrowDown', 'ArrowUp'].includes(e.key)) return;
          e.preventDefault(); openSize(true);
          const down = e.key === 'ArrowDown';
          setTimeout(() => {
            const options = Array.from(sizePopup.current?.querySelectorAll<HTMLButtonElement>('button:enabled') || []);
            const index = options.indexOf(document.activeElement as HTMLButtonElement);
            const start = index < 0 && !down ? 0 : index;
            options[(start + (down ? 1 : -1) + options.length) % options.length]?.focus();
          }, 0);
        }}>
        <button type="button" ref={sizeButton} className="image-edit-tool" aria-label={t.resize} title={t.resize} disabled={editingLocked} aria-pressed={mode === 'resize'} aria-expanded={sizeMenu} aria-controls="image-edit-size-menu" onClick={e => { closeComposer(); if (sizeMenu && sizePinned.current) dismissSize(); else { openSize(true); if (e.detail === 0) setTimeout(() => sizePopup.current?.querySelector<HTMLButtonElement>('button')?.focus(), 0); } }}><Scaling size={19} aria-hidden="true" /><span>{t.resize}</span><ChevronDown size={12} aria-hidden="true" /></button>
        {sizeMenu && <div className="image-edit-size-menu" id="image-edit-size-menu" ref={sizePopup} role="group" aria-label={t.resize}>
          <button type="button" disabled={editingLocked} onClick={() => chooseSize()}>{language === 'en' ? 'Custom dimensions' : language === 'zh_hant' ? '自訂尺寸' : '自定义尺寸'}</button>
          {['original','1:1','3:4','9:16','4:3','16:9'].map(value => <button key={value} type="button" disabled={editingLocked || !dimensions[0]} onClick={() => chooseSize(value)}>{value === 'original' ? language === 'en' ? 'Original ratio' : language === 'zh_hant' ? '原比例' : '原比例' : value}</button>)}
          <p>{language === 'en' ? 'Resize pixels; no crop or outpainting.' : language === 'zh_hant' ? '調整像素尺寸，不裁剪或擴圖。' : '调整像素尺寸，不裁剪或扩图。'}</p>
        </div>}
      </div>
    </div>
    <div className="image-edit-window" data-viewing={viewing} data-hand={view.hand} {...view.windowProps}
      tabIndex={view.hand && !canvasActive ? 0 : undefined} aria-label={view.hand ? detail.pan : undefined}>
    <div className="image-edit-frame" {...view.frameProps}>
      {active && <img src={mediaUrl(path)} alt={item?.title || l.title} onLoad={e => { const next: [number,number] = [e.currentTarget.naturalWidth, e.currentTarget.naturalHeight]; if (next[0]*next[1] > 16_000_000 || Math.max(...next) > 8192) { setDimensions([0,0]); setError(language === 'en' ? 'Image exceeds the editor limit (16 MP / 8,192 px per side).' : language === 'zh_hant' ? '圖片超出編輯上限（1,600 萬像素／每邊 8,192 px）。' : '图片超出编辑上限（1,600 万像素／每边 8,192 px）。'); return; } setDimensions(next); if (!sizeEdited) setSize(next); }} onError={() => { setDimensions([0,0]); setError(l.failed); }} />}
      <canvas ref={canvas} width={overlayWidth} height={overlayHeight} tabIndex={canvasActive && !otherDraft && !editingLocked ? 0 : -1} aria-hidden={!canvasActive} aria-label={canvasHelp} style={{ pointerEvents: canvasActive && !otherDraft && !editingLocked ? 'auto' : 'none', touchAction: canvasActive ? 'none' : 'auto' }}
        onFocus={e => setKeyboardTarget(e.currentTarget.matches(':focus-visible'))} onBlur={() => setKeyboardTarget(false)}
        onPointerDown={e => {
          if (!dimensions[0] || editingLocked || otherDraft || view.hand || gesture.current || !e.isPrimary || e.button !== 0) return;
          // Focus is managed below. A follow-up mouse press can otherwise blur
          // the new note in WebKit and remove it before the first keystroke.
          if (notesMode) e.preventDefault();
          // Only the visible numbered buttons reopen notes. The surrounding
          // canvas remains available for adjacent objects and brush strokes.
          e.currentTarget.focus({ preventScroll: true });
          if (notesMode && writing) { closeComposer(); return; }
          const start = point(e).map(value => Math.min(1, Math.max(0, value)));
          followBrush(e, start);
          if (mode === 'pin' && e.pointerType === 'touch') {
            // Wait for lift so a two-finger zoom never creates a note or opens the keyboard.
            pendingTap.current = { id: e.pointerId, point: start, x: e.clientX, y: e.clientY };
            e.currentTarget.setPointerCapture(e.pointerId);
            return;
          }
          const stroke = startArea(start);
          if (stroke) {
            const used = (notesMode ? notes : strokes).reduce((n, s) => s === retarget ? n : n + s.points.length, 0);
            gesture.current = { id: e.pointerId, stroke, limit: Math.min(notesMode ? 1000 : 10000, 10000 - used) };
            setDrawing(true);
            e.currentTarget.setPointerCapture(e.pointerId);
          }
        }}
        onPointerMove={e => {
          const current = gesture.current, tap = pendingTap.current;
          if (tap?.id === e.pointerId && Math.hypot(tap.x-e.clientX, tap.y-e.clientY) > 9) pendingTap.current = undefined;
          if (editingLocked || view.hand || !e.isPrimary || (current && current.id !== e.pointerId)) return;
          const next = point(e);
          followBrush(e, next);
          if (!current || current.exited) return;
          const points = current.stroke.points;
          if (points.length >= current.limit) return;
          current.exited = next.some(value => value < 0 || value > 1);
          const end = current.exited ? clipStrokePoint(points[points.length - 1], next) : next;
          if ('shape' in current.stroke && current.stroke.shape === 'box') points[1] = end;
          else points.push(end);
          // Retain every point immediately, but only paint once per frame.
          // Commit the keyboard cursor with the gesture, not on every move.
          current.cursor = end;
          if (current.frame === undefined) {
            current.frame = requestAnimationFrame(() => {
              current.frame = undefined;
              if (gesture.current === current) repaint.current?.(true);
            });
          }
        }}
        onPointerLeave={hideBrush}
        onPointerUp={e => {
          const tap = pendingTap.current;
          if (tap?.id === e.pointerId) {
            pendingTap.current = undefined;
            if (mode === 'pin' && !view.hand && Math.hypot(tap.x-e.clientX, tap.y-e.clientY) <= 9) startArea(tap.point);
          }
          const active = gesture.current;
          if (active?.id === e.pointerId && 'shape' in active.stroke && active.stroke.shape === 'box' && !active.exited) {
            active.stroke.points[1] = point(e).map(n => Math.min(1, Math.max(0, n)));
          }
          endGesture(e.pointerId, false);
        }}
        onPointerCancel={e => { pendingTap.current = undefined; endGesture(e.pointerId, true); }}
        onLostPointerCapture={e => {
          if (pendingTap.current?.id === e.pointerId) pendingTap.current = undefined;
          endGesture(e.pointerId, true);
        }}
        onKeyDown={e => {
          if (editingLocked || otherDraft || gesture.current || e.ctrlKey || e.metaKey || e.altKey) return;
          if (e.key === '+' || e.key === '=' || e.key === '-' || e.key === '0') {
            e.preventDefault(); if (e.key === '0') view.fit(); else view.zoomBy(e.key === '-' ? -1 : 1);
            return;
          }
          if (view.hand) { if (e.key === ' ') e.preventDefault(); return; }
          const dx = e.shiftKey ? .02 : 1 / Math.max(1, dimensions[0]-1);
          const dy = e.shiftKey ? .02 : 1 / Math.max(1, dimensions[1]-1);
          const directions: Record<string, number[]> = { ArrowLeft: [-dx,0], ArrowRight: [dx,0], ArrowUp: [0,-dy], ArrowDown: [0,dy] };
          const direction = directions[e.key];
          if (direction || e.key === ' ') {
            e.preventDefault(); hideBrush(); setKeyboardTarget(true);
            if (direction) {
              const next = cursor.map((v,i) => {
                const grid = Math.max(1, dimensions[i]-1);
                const from = e.shiftKey ? v : Math.round(v*grid)/grid;
                return Math.max(0, Math.min(1, from + direction[i]));
              });
              setCursor(next); view.reveal(next);
            }
            else startArea([...cursor], true);
          }
          if (e.key === 'Enter' && notesMode) {
            e.preventDefault();
            if (keyboardMark) commitMark(keyboardMark);
            else if (activeNote && !retarget) focusNote();
          }
          if (e.key === 'Delete' && notesMode && selectedNote !== undefined) {
            e.preventDefault();
            changeNotes(notes.filter(note => note.id !== selectedNote));
          }
        }} />
      {(mode === 'erase' || mode === 'mark' || protecting && protection === 'brush') && !view.hand && !otherDraft && !writing && !editingLocked && dimensions[0] > 0 &&
        <span className="image-edit-pointer" aria-hidden="true">
          <span className="image-edit-brush" ref={brushRing} style={{ width: brushWidth / dimensions[0] * 100 + '%' }} />
        </span>}
      {notesMode && !otherDraft && <svg className="image-edit-pin-links" aria-hidden="true">{pinPositions.map((pin,index) => Math.hypot(pin.x-pin.anchorX,pin.y-pin.anchorY)>2 && <line key={notes[index].id} vectorEffect="non-scaling-stroke" x1={pin.anchorX/view.zoom} y1={pin.anchorY/view.zoom} x2={pin.x/view.zoom} y2={pin.y/view.zoom} />)}</svg>}
      {notesMode && !otherDraft && notes.map((note,index) => <button type="button" key={note.id} ref={el => { if (el) pinButtons.current.set(note.id,el); else pinButtons.current.delete(note.id); }} className={`image-edit-pin${writing && note.id === selectedNote ? ' active' : ''}`} onFocus={() => view.reveal(note.points[0])} style={{ transform: 'translate(-50%, -50%) scale(' + (1/view.zoom) + ')', left: pinPositions[index] ? `${pinPositions[index].x/view.zoom}px` : `${note.points[0][0]*100}%`, top: pinPositions[index] ? `${pinPositions[index].y/view.zoom}px` : `${note.points[0][1]*100}%` }} aria-label={`${t.note} ${index+1}`} title={`${t.note} ${index+1}${note.text ? `: ${note.text}` : ''}`} aria-pressed={writing && note.id === selectedNote} disabled={editingLocked || drawing} onClick={() => { setKeyboardMark(undefined); setRetarget(undefined); setSelectedNote(note.id); setCursor(note.points[0]); focusNote(); }}>{index+1}</button>)}
    </div></div>{!dimensions[0] && !error && <p role="status">{l.loading}</p>}
    {notesMode && writing && activeNote && !otherDraft && <div className="image-edit-note image-edit-composer" ref={composer} role="group" aria-labelledby="image-edit-note-label" onBlur={e => {
      const next = e.relatedTarget;
      if (activeNote.kind === 'pin' && !activeNote.text.trim() && next instanceof Element
        && !e.currentTarget.contains(next) && !next.closest('.image-edit-pin')) closeComposer();
    }}>
      <label id="image-edit-note-label" htmlFor="image-edit-note-input">
        {t.note} {notes.indexOf(activeNote)+1}
        {showPinCost && <span aria-hidden="true" title={t.pinCost}>
          {language === 'en' ? '2 AI requests' : language === 'zh_hant' ? '2 次 AI 請求' : '2 次 AI 请求'}
        </span>}
      </label>
      <textarea key={activeNote.id} id="image-edit-note-input" ref={noteInput} disabled={editingLocked} maxLength={300} rows={1} onKeyDown={e => {
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing && activeNote.text.trim()) {
          e.preventDefault(); closeComposer(true);
        }
      }} placeholder={language === 'en' ? 'Add a note…' : language === 'zh_hant' ? '新增留言…' : '添加留言…'} value={activeNote.text}
        onFocus={() => { typingViewport.current = { width: innerWidth, height: innerHeight }; }}
        onBlur={() => setKeyboardOpen(false)} onChange={e => editInstruction(activeNote.id, e.target.value)} />
      <div className="image-edit-note-actions">
        <button type="button" className="image-edit-delete" aria-label={t.remove} title={t.remove} disabled={editingLocked}
          onClick={() => { changeNotes(notes.filter(note => note.id !== activeNote.id)); canvas.current?.focus({ preventScroll: true }); }}>
          <Trash2 size={17} aria-hidden="true" />
        </button>
        {activeNote.kind === 'pin' && activeNote.text.trim() && <>
          <button type="button" disabled={editingLocked} aria-label={detail.moved} title={detail.moved} onClick={() => reposition('pin')}>
            <LocateFixed size={17} aria-hidden="true" />
          </button>
          <button type="button" disabled={editingLocked} aria-label={detail.restoreMark} title={detail.restoreMark} onClick={() => reposition('mark')}>
            <Pencil size={16} aria-hidden="true" />
          </button>
        </>}
        <button type="button" disabled={editingLocked || !activeNote.text.trim()} onClick={() => closeComposer(true)}>
          <Check size={16} aria-hidden="true" />{detail.done}
        </button>
      </div>
      <span className="image-edit-sr-only" aria-live="polite">{activeNote.text.length} / 300</span>
    </div>}
    </div>
    <div className="image-edit-version-row" inert={drawing}>
      {(revisions.length > 0 || mode !== 'cutout') &&
        <div className="image-edit-versions" role="group" aria-label={language === 'en' ? 'Image versions' : '圖片版本'}>
          {[-1, ...revisions.map((_, i) => i)].map(index =>
            <button type="button" key={index} ref={revision === index ? selectedVersionButton : undefined}
              aria-pressed={revision === index} disabled={editingLocked || pendingEdits}
              onClick={() => changeRevision(index)}>{versionLabel(index)}</button>)}
        </div>}
      {viewing && !otherDraft && <EditViewTools view={view} language={language} disabled={editingLocked} />}
      {active && baseline && baseline !== path && dimensions[0] > 0 &&
        <EditComparison key={path} disabled={editingLocked} language={language} original={baseline} selected={path}
          originalLabel={overlay ? 'Direct' : !direct ? versionName(sourceVersion) : undefined} selectedLabel={versionName(repairJob)} version={revision + 1} />}
      {repairPair && <button type="button" className="image-edit-refine" ref={refineButton} aria-haspopup="dialog"
        title={refinementTitle(language)} aria-label={refinementTitle(language)}
        disabled={editingLocked || pendingEdits || !dimensions[0]}
        onClick={() => openBrush(refineButton.current)}><Paintbrush size={17} aria-hidden="true" /><span>{refinementTitle(language)}</span></button>}
      {repairPair && repairJob && dimensions[0] > 0 && <a className="image-edit-download"
        href={'/api/generation-jobs/' + encodeURIComponent(repairJob.id) + '/cutout.png'}
        aria-label={cutout.t.download} title={cutout.t.download} download={downloadFileName(item?.title || l.title, 'cutout.png')}>
        <Download size={18} aria-hidden="true" />
      </a>}
      {result && <div className="image-edit-destinations">
        {item && result.source_item_id === item.id && result.status !== 'accepted' && !result.accepted_image_id &&
          <button type="button" className="image-edit-attach" disabled={editingLocked || pendingEdits}
            title={saveLabels[language].attach} aria-label={saveLabels[language].attach}
            onClick={() => void save(true)}>{saveLabels[language].short}</button>}
        <button type="button" className="image-edit-save"
          disabled={editingLocked || pendingEdits || result.status === 'accepted' || !!result.accepted_image_id}
          onClick={() => void save(false, retainedReferenceJobId === result.id)}>
          {saving ? l.saving : result.status === 'accepted' || result.accepted_image_id ? l.saved : l.save}
        </button>
      </div>}
      {mode !== 'review' && mode !== 'cutout' && (!notesMode || notes.length > 0) && (!result || pendingEdits) && applyButtonNode}
    </div>
    {paidEdit && !imageApi.ready && (
      <button type="button" className="secondary image-edit-configure" disabled={drawing || editingLocked} onClick={imageApi.configure}>{translate('imageApiSetup')}</button>
    )}
    {!!ratioMiss && <p className="image-edit-help image-edit-actual" role="status">
      {detail.request} {String(requested)} · {detail.actual} {dimensions[0]} × {dimensions[1]} px
    </p>}
    {qualityJob?.provider === 'manual_upload' && dimensions[0] ? null : qualityJob ? <ResultQuality job={qualityJob} t={translate} />
      : active && image?.generation_job_id && <span className="muted" role="status">{translate('queueQuality')} · {translate(savedJob === null ? 'loadFailed' : 'loading')}</span>}
    {revisionBlocked && (editingLocked || pendingEdits) && <div role="status" className="generation-result-quality">
      {language === 'en' ? 'Kept your current edit. Finish it before switching versions.'
        : language === 'zh_hant' ? '已保留目前編輯。完成後可切換版本。' : '已保留当前编辑。完成后可切换版本。'}
    </div>}
    <div className="image-edit-controls" inert={drawing}>
      {direct && repairPair && !pendingEdits && mode !== 'cutout' &&
        <div className="cutout-overlay">
          <button type="button" onClick={showOverlay} disabled={editingLocked || !dimensions[0]}>
            <Layers size={17} aria-hidden="true" />{cutout.t.overlay}
          </button>
          <p className="image-edit-help">{cutout.t.overlayHint}</p>
        </div>}
      {overlay && mode === 'review' &&
        <div className="cutout-overlay">
          {canReturnToDirect && <button type="button" onClick={() => selectCutout(directIndex)}
            disabled={editingLocked || pendingEdits || !dimensions[0]}>
            <Layers size={17} aria-hidden="true" />{cutout.t.showDirect}
          </button>}
          <p className="image-edit-help">{cutout.t.compareHint}</p>
        </div>}
      {result && result.status !== 'accepted' && !result.accepted_image_id && !isRefinement(result) && !isDirectCutout(result) &&
        <label className="image-edit-check"><input type="checkbox" disabled={editingLocked || pendingEdits}
          checked={retainedReferenceJobId === result.id}
          onChange={event => setRetainedReferenceJobId(event.currentTarget.checked ? result.id : undefined)} />
          {saveLabels[language].reference}
        </label>}
      {otherDraft && <div className="image-edit-held"><p>{t.held}</p><button onClick={() => setMode(otherDraft)}>{t.back} · {t[otherDraft]}</button></div>}<fieldset hidden={!!otherDraft || mode === 'review'} disabled={editingLocked || !!otherDraft || ((mode === 'resize' || mode === 'cutout') && !dimensions[0])} className="image-edit-fields">
      {mode === 'whole' && <div className="image-edit-whole">
        <label>{l.ratio}<select value={protectedAreas.length ? 'auto' : ratio} disabled={protectedAreas.length > 0}
          onChange={e => setRatio(e.target.value)}>{['auto','1:1','3:2','2:3','16:9','9:16'].map(v =>
          <option key={v} value={v}>{v === 'auto' ? protectedAreas.length ? detail.lock
            : language === 'en' ? 'Auto' : language === 'zh_hant' ? '自動' : '自动' : v}</option>)}</select>
        </label>
        <label>{l.prompt}<textarea value={prompt} rows={2} onChange={e => setPrompt(e.target.value)} /></label>
        <div className="image-edit-protect-tools">
          <button type="button" aria-pressed={protecting} disabled={!dimensions[0]}
            onClick={() => {
              view.setHand(false);
              setProtection(protecting ? undefined : 'box');
            }} aria-label={detail.protect} aria-expanded={protecting}>
            <Shield size={16} aria-hidden="true" />{detail.protect}{protectedAreas.length > 0 && ' · ' + protectedAreas.length}
          </button>
          {prompt && <button type="button" aria-label={detail.clearText} title={detail.clearText} onClick={() => setPrompt('')}><X size={16} aria-hidden="true" /></button>}
        </div>
      </div>}
      {canvasActive && <div className="image-edit-detail">
        <div className="image-edit-guidance" role="status">
          <p className="image-edit-help">{drawingHint}</p>
          <p className="image-edit-keyhelp">{view.hand || retarget ? drawingHint : canvasHelp}</p>
        </div>
        {protecting && <div className="image-edit-shapes">
          {(['box','brush'] as const).map(kind => {
            const Icon = kind === 'box' ? Square : Paintbrush;
            const name = kind === 'box' ? detail.box : detail.paint;
            return <button type="button" key={kind} title={name} aria-label={name} aria-pressed={protection === kind}
              onClick={() => { view.setHand(false); setProtection(kind); }}><Icon size={16} aria-hidden="true" /></button>;
          })}
        </div>}
        {mode === 'erase' && <div className="image-edit-shapes">
          <button type="button" aria-label={detail.paint} title={detail.paint} aria-pressed={!subtract}
            onClick={() => { view.setHand(false); setSubtracting(false); }}><Paintbrush size={16} aria-hidden="true" /></button>
          <button type="button" aria-label={detail.subtract} title={detail.subtract} aria-pressed={subtract}
            disabled={!eraseStrokes.length} onClick={() => { view.setHand(false); setSubtracting(true); }}><Eraser size={16} aria-hidden="true" /></button>
        </div>}
        {mode !== 'pin' && !boxTool && <label className="image-edit-radius">
          {mode === 'mark' && notes.length > 0 ? detail.newBrush : l.brush}
          <input type="range" min=".001" max=".15" step=".001" value={radius} aria-label={l.brush}
            aria-valuetext={brushWidth + ' px'} onChange={e => setRadius(Number(e.target.value))} />
          <span aria-hidden="true">{brushWidth} px</span>
        </label>}
        {(notesMode ? notes.length > 0 || pastNotes.length > 0 || futureNotes.length > 0 : true) &&
          <div className="image-edit-tools">
            <button type="button" disabled={notesMode ? !pastNotes.length && !keyboardMark : !strokes.length && !boxAnchor} aria-label={notesMode ? detail.undoNote : l.undo}
              title={l.undo} onClick={() => notesMode ? stepNotes(true) : undoErase()} aria-keyshortcuts="Control+z Meta+z">
              <Undo2 size={17} aria-hidden="true" />
            </button>
            <button type="button" disabled={notesMode ? !futureNotes.length || !!keyboardMark : !redo.length || !!boxAnchor} aria-label={notesMode ? detail.redoNote : l.redo}
              title={l.redo} onClick={() => notesMode ? stepNotes(false) : redoErase()} aria-keyshortcuts="Control+Shift+z Meta+Shift+z Control+y">
              <Redo2 size={17} aria-hidden="true" />
            </button>
            {!notesMode && <button type="button" disabled={!strokes.length}
              aria-label={protecting ? detail.clear : l.clear} title={protecting ? detail.clear : l.clear}
              onClick={() => { setBoxAnchor(undefined); setStrokes([]); setRedo([]); }}>{l.clear}</button>}
          </div>}
        {notesMode && <div className="image-edit-notes">
          {notes.length >= 12 && <p role="status">{t.limits}</p>}
          {notes.length > 1 && <button type="button" className="image-edit-clear-all" onClick={() => changeNotes([])}>
            {language === 'en' ? 'Clear all' : '清除全部'}
          </button>}
        </div>}
        {retarget && <button type="button" onClick={() => { setMode(retarget.kind); setKeyboardMark(undefined); setRetarget(undefined); }}>{t.back}</button>}
      </div>}
      {mode === 'resize' && <><div className="image-edit-size">{([0,1] as const).map(axis => <label key={axis}>{axis === 0 ? t.width : t.height}<input type="number" min={1} max={8192} step={1} value={size[axis] || ''} onChange={e => { const value = Number(e.target.value); setSizeEdited(true); setSize(previous => { const next: [number,number] = [...previous]; next[axis] = value; if (keepRatio && dimensions[axis]) next[axis === 0 ? 1 : 0] = Math.max(1, Math.round(value * dimensions[axis === 0 ? 1 : 0] / dimensions[axis])); return next; }); }} /></label>)}</div><label className="image-edit-check"><input type="checkbox" checked={keepRatio} onChange={e => setKeepRatio(e.target.checked)} />{t.linked}</label><button type="button" disabled={!sizeDirty} onClick={() => { setSize([...dimensions]); setSizeEdited(false); }}>{l.clear}</button></>}
      {mode === 'cutout' && <CutoutTools state={cutout} manualRef={manualButton}
        onManual={() => openBrush(manualButton.current)} onSelect={() => setError('')}>
        {applyButtonNode}
      </CutoutTools>}
      {mode === 'resize' && sizeDirty && !canApply && <p role="status">{language === 'en' ? 'Use whole pixels: up to 8,192 per side and 16 megapixels in total.' : language === 'zh_hant' ? '請輸入整數：每邊最多 8,192 px，總像素最多 1,600 萬。' : '请输入整数：每边最多 8,192 px，总像素最多 1,600 万。'}</p>}
      </fieldset>
      {showPinCost && <p className="image-edit-help image-edit-pin-cost">{t.pinCost}</p>}
      {error && <p role="alert">{error}</p>}
      {retryPin && <div className="image-edit-recover-pin">
        <button type="button" onClick={() => reposition('pin', retryPin)}><LocateFixed size={16} aria-hidden="true" />{detail.moved}</button>
        <button type="button" onClick={() => reposition('mark', retryPin)}><Pencil size={16} aria-hidden="true" />{detail.restoreMark}</button>
      </div>}
      <p role="status">{busy ? (localCutout && cutout.method === 'subject' && !refining ? cutout.t.working : l.working) : result?.status === 'accepted' ? l.saved : ''}</p>
      {pollPaused && <button type="button" onClick={retryPoll}>{r.retry}</button>}
      {submissionUncertain && <button type="button" disabled={submitting} onClick={() => void apply()}>{r.retrySubmission}</button>}
      {(pollPaused || submissionUncertain) && <button type="button" disabled={submitting || saving} onClick={() => handleClose(true)}>{r.history}</button>}
      {result && pendingEdits && !otherDraft && <p className="image-edit-help">{t.pending}</p>}
    </div></div>
  </div>
  {brushPair && <CutoutRefiner key={brushPair.current} pair={brushPair} language={language} active={active}
    busy={busy || submitting} error={error} onApply={strokes => void apply(strokes)}
    retry={pollPaused ? { label: r.retry, run: retryPoll } : submissionUncertain ? { label: r.retrySubmission, run: () => void apply() } : undefined}
    onClose={() => { setBrushPair(undefined); requestAnimationFrame(() => brushOpener.current?.focus({ preventScroll: true })); }} />}
  {imageApi.dialog}{closeDestination !== undefined && <CloseConfirmation language={language} onCancel={cancelClose} onDiscard={discardAndClose} />}</div>;
}
