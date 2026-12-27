import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowUpRight, Check, ChevronsLeftRight, Copy, Download, Pencil, Sparkles, X } from 'lucide-react';
import { demoStories, mediaUrl, type DemoStory } from '../api/client';
import type { ItemDetail, UiLanguage } from '../types';
import { copyTextToClipboard } from '../utils/clipboard';
import { localizedDemoTitle } from '../utils/demoTitles';
import type { Translator } from '../utils/i18n';
import { getPromptCopyLanguageLabel, resolvePromptText } from '../utils/prompts';

const words = {
  zh_hant: {
    install: '安裝本機版', edit: '編輯示範', generate: '生成示範', shortEdit: '編輯',
    pair: '同一段提示詞，兩個結果', photo: '視像通話', stickers: '手繪貼圖', winter: '冬夜棋局', poster: '茶飲燈箱',
    poses: '留意兩組貼圖的表情和動作。',
    framing: '比較兩張圖的取景和構圖。',
    example: '以下為現成作品，試用時不會發送生成請求。', compare: '並排', before: '原圖', after: '修改後',
    drag: '拖動分隔線比較', first: '作品 A', second: '作品 B', prompt: '修改指令',
    preview: '生成提示詞', source: '來源', error: '未能載入示範，請重試。',
  },
  zh_hans: {
    install: '安装本地版', edit: '编辑示例', generate: '生成示例', shortEdit: '编辑',
    pair: '同一段提示词，两个结果', photo: '视频通话', stickers: '手绘贴纸', winter: '冬夜棋局', poster: '茶饮灯箱',
    poses: '留意两组贴纸的表情和动作。',
    framing: '比较两张图的取景和构图。',
    example: '以下为已有作品，试用时不会发送生成请求。', compare: '并排', before: '原图', after: '修改后',
    drag: '拖动分隔线比较', first: '作品 A', second: '作品 B', prompt: '修改指令',
    preview: '生成提示词', source: '来源', error: '无法加载示例，请重试。',
  },
  en: {
    install: 'Install locally', edit: 'Edit demo', generate: 'Generate demo', shortEdit: 'Edit',
    pair: 'One prompt, two results', photo: 'Video call', stickers: 'Hand-drawn stickers', winter: 'Winter chess', poster: 'Tea lightbox',
    poses: 'Compare the poses and expressions in each set.',
    framing: 'Compare the framing and composition of the two images.',
    example: 'These are existing images. No generation request is sent.', compare: 'Side by side',
    before: 'Original', after: 'Edited', drag: 'Drag to compare', first: 'Image A', second: 'Image B',
    prompt: 'Edit instructions', preview: 'Image prompt', source: 'Source', error: 'Couldn’t load this example. Try again.',
  },
};

type Props = { t: Translator; language: UiLanguage };
type Pair = [ItemDetail, ItemDetail];

function Results({ pair, language, onError }: { pair: Pair; language: UiLanguage; onError: () => void }) {
  const [focus, setFocus] = useState<number>();
  const w = words[language];
  return <div className="demo-results">
    <div className="demo-photos">
      {pair.map((item, index) => (focus === undefined || focus === index) && (
        <button type="button" key={item.id} onClick={() => setFocus(focus === index ? undefined : index)}
          aria-label={focus === index ? w.compare : index ? w.second : w.first}>
          <img alt={localizedDemoTitle(item, language)} src={mediaUrl(item.first_image?.preview_path)} onError={onError} />
        </button>
      ))}
    </div>
    <div className="demo-options" role="group" aria-label={w.pair}>
      {[w.first, w.compare, w.second].map((label, i) => {
        const next = [0, undefined, 1][i];
        return <button type="button" key={label} aria-pressed={focus === next} onClick={() => setFocus(next)}>{label}</button>;
      })}
    </div>
  </div>;
}

function Reveal({ pair, language, onError }: { pair: Pair; language: UiLanguage; onError: () => void }) {
  const [split, setSplit] = useState(50);
  const image = pair[0].first_image!;
  const ratio = image.width! / image.height!;
  const w = words[language];
  return <div className="demo-results">
    <div className="edit-comparison-space">
      <div className="edit-comparison-stage" style={{
        width: 'min(100cqw, ' + ratio * 100 + 'cqh)', height: 'min(100cqh, ' + 100 / ratio + 'cqw)',
      }}>
        {pair.map((item, index) => (
          <img alt={index ? w.after : w.before} key={item.id} src={mediaUrl(item.first_image?.preview_path)}
            draggable={false} onError={onError} style={{ clipPath: index ? 'inset(0 0 0 ' + split + '%)' : undefined }} />
        ))}
        <div className="edit-comparison-divider" aria-hidden="true" style={{ left: split + '%' }}>
          <ChevronsLeftRight size={20} />
        </div>
        <input type="range" value={split} aria-label={w.drag} aria-valuetext={split + '% ' + w.before}
          onChange={event => setSplit(event.currentTarget.valueAsNumber)} />
      </div>
    </div>
    <div className="demo-labels">
      <button type="button" onClick={() => setSplit(100)}>{w.before}</button>
      <button type="button" onClick={() => setSplit(50)}><ChevronsLeftRight size={16} aria-hidden="true" />{w.drag}</button>
      <button type="button" onClick={() => setSplit(0)}>{w.after}</button>
    </div>
  </div>;
}

function Instructions({ t, language, pair, editing }: Props & { pair: Pair; editing: boolean }) {
  const w = words[language];
  const [locale, setLocale] = useState<UiLanguage>(editing ? language : 'en');
  const [copied, setCopied] = useState<boolean>();
  const text = resolvePromptText(pair[editing ? 1 : 0].prompts, locale);
  useEffect(() => {
    if (copied === undefined) return;
    const timer = window.setTimeout(() => setCopied(undefined), 2100);
    return () => window.clearTimeout(timer);
  }, [copied]);
  return <div className="demo-script">
    <h3>{editing ? w.prompt : w.preview}</h3>
    <div className="demo-languages" role="group" aria-label={t('promptLanguage')}>
      {(['en', 'zh_hant', 'zh_hans'] as const).map(value => (
        <button type="button" key={value} aria-pressed={locale === value}
          onClick={() => { setLocale(value); setCopied(undefined); }}>{getPromptCopyLanguageLabel(value, language)}</button>
      ))}
    </div>
    <p className="demo-prompt" lang={locale === 'en' ? 'en' : locale === 'zh_hant' ? 'zh-Hant' : 'zh-Hans'} key={locale} tabIndex={0}>{text}</p>
    <button type="button" className="demo-copy" aria-live="polite" onClick={async () => setCopied(await copyTextToClipboard(text))}>
      {copied ? <Check size={17} /> : <Copy size={17} />}
      {copied === undefined ? t('copyPrompt') : copied ? t('copySuccess') : t('copyFailed')}
    </button>
    <div className="demo-credits">
      {pair.map((item, index) => <a key={item.id} href={item.source_url} target="_blank" rel="noreferrer">
        {editing ? index ? w.after : w.before : index ? w.second : w.first} · {w.source}<ArrowUpRight size={13} aria-hidden="true" />
      </a>)}
    </div>
  </div>;
}

type Stories = Awaited<ReturnType<typeof demoStories>>;
let examples: Promise<Stories> | undefined;

function Viewer({ t, language, story, onSelect, onClose }: Props & {
  story: DemoStory; onSelect: (value: DemoStory) => void; onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [data, setData] = useState<Stories>();
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const w = words[language];
  const editing = story === 'winter' || story === 'poster';
  const choices: DemoStory[] = editing ? ['winter', 'poster'] : ['generate', 'stickers'];
  const pair = data?.[story];
  useLayoutEffect(() => {
    const node = ref.current!;
    node.showModal();
    return () => node.close();
  }, []);
  useEffect(() => {
    let current = true;
    examples ??= demoStories().catch(cause => { examples = undefined; throw cause; });
    examples.then(result => { if (current) setData(result); }, () => { if (current) setError(true); });
    return () => { current = false; };
  }, [attempt]);
  return <dialog className="demo-viewer" ref={ref} aria-labelledby="demo-heading" aria-describedby="demo-disclosure"
    onCancel={event => { event.preventDefault(); onClose(); }} onKeyDown={event => event.stopPropagation()}
    onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="demo-workspace">
      <header>
        <div>
          <h2 id="demo-heading">{editing ? w.edit : w.pair}</h2>
          <p id="demo-disclosure">{!editing && (story === 'stickers' ? w.poses : w.framing) + ' '}{w.example}</p>
        </div>
        <button type="button" className="demo-close" aria-label={t('close')} onClick={onClose}><X size={21} /></button>
      </header>
      {data && <div className="demo-tabs" role="group" aria-label={editing ? w.edit : w.generate}>
        {choices.map(value => (
          <button key={value} type="button" aria-pressed={value === story} onClick={() => { setError(false); onSelect(value); }}>
            {value === 'generate' ? w.photo : w[value]}
          </button>
        ))}
      </div>}
      {error ? <div className="demo-status" role="alert">{w.error}<button type="button"
        onClick={() => { setError(false); setAttempt(n => n + 1); }}>{t('retry')}</button></div>
        : pair ? <div className="demo-content" key={story}>
          {editing ? <Reveal pair={pair} language={language} onError={() => setError(true)} />
            : <Results pair={pair} language={language} onError={() => setError(true)} />}
          <Instructions t={t} language={language} pair={pair} editing={editing} />
        </div> : <p className="demo-status" role="status">{t('loading')}</p>}
    </div>
  </dialog>;
}

function linkedStory(): DemoStory | undefined {
  const key = globalThis.location?.hash.slice(1);
  if (key === 'edit') return 'winter';
  if (key === 'generate' || key === 'stickers' || key === 'poster') return key;
}

export default function DemoActions({ t, language, hidden }: Props & { hidden: boolean }) {
  const [story, setStory] = useState<DemoStory | undefined>(linkedStory);
  const generate = useRef<HTMLButtonElement>(null);
  const w = words[language];
  function select(value?: DemoStory) {
    const fragment = value === 'winter' ? 'edit' : value;
    history.replaceState(history.state, '', location.pathname + location.search + (fragment ? '#' + fragment : ''));
    setStory(value);
  }
  useEffect(() => {
    const navigate = () => setStory(linkedStory());
    window.addEventListener('hashchange', navigate);
    return () => window.removeEventListener('hashchange', navigate);
  }, []);
  useEffect(() => {
    if (hidden || story) return;
    function shortcut(event: KeyboardEvent) {
      if (event.key.toLowerCase() !== 'g' || event.repeat || event.defaultPrevented || event.isComposing
        || event.altKey || event.ctrlKey || event.metaKey || document.querySelector('dialog[open]')
        || (event.target as HTMLElement).closest('input,textarea,select,[contenteditable=true],[role=menu]')) return;
      event.preventDefault();
      generate.current?.focus({ preventScroll: true });
      select('generate');
    }
    document.addEventListener('keydown', shortcut);
    return () => document.removeEventListener('keydown', shortcut);
  }, [hidden, story]);
  return <>
    <div role="group" aria-label={t('galleryActions')} className={'app-command-dock demo-dock' + (hidden ? ' is-hidden' : '')} inert={hidden} aria-hidden={hidden}>
      <div className="floating-action-rail">
        <a className="fab select-fab" aria-label={w.install} title={w.install}
          href="https://github.com/EddieTYP/image-prompt-library#quick-start" target="_blank" rel="noreferrer">
          <Download size={18} aria-hidden="true" /><span>{w.install}</span>
        </a>
        <button type="button" className="fab add-fab" onClick={() => select('winter')} aria-label={w.edit} aria-haspopup="dialog">
          <Pencil size={17} aria-hidden="true" /><span>{w.edit}</span><b>{w.shortEdit}</b>
        </button>
        <button type="button" ref={generate} className="fab generate-fab" onClick={() => select('generate')} aria-haspopup="dialog" aria-keyshortcuts="g">
          <Sparkles size={17} aria-hidden="true" /><span>{w.generate}</span>
        </button>
      </div>
    </div>
    {story && <Viewer t={t} language={language} story={story} onSelect={select} onClose={() => select()} />}
  </>;
}
