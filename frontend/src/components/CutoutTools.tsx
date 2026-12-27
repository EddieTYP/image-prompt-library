import { useEffect, useState, type ReactNode, type Ref } from 'react';
import { Blend, Cloud, Focus, Paintbrush } from 'lucide-react';
import { api } from '../api/client';
import type { UiLanguage } from '../types';

const copy = {
  en: {
    method: 'Cutout method', subject: 'Subject', solid: 'Solid background', manual: 'Manual cutout', cloud: 'Cloud AI',
    local: 'Local', download: 'Download PNG', working: 'Finding the subject…',
    mask: 'Original colors', overlay: 'Overlay original', showDirect: 'View Direct',
    directHint: 'Send the image to AI for a transparent PNG. Details may change and credits may be used.',
    overlayHint: 'Keep the Direct edges, restore details locally. No extra credits.',
    compareHint: 'Compare the edges and alignment with Direct before saving.',
    hint: {
      subject: 'Find the main subject locally. Refine the edges after removal.',
      solid: 'Remove the border color everywhere, including inside letters. Best for logos and artwork.',
      cloud: 'Complex backgrounds send the image to the selected AI provider and may use credits.',
    },
    noSolid: 'No solid background found. Try the manual brush or another method.',
    noSubject: 'No clear subject found. Use the manual brush to remove the background.',
    unavailable: 'Local subject detection is unavailable. Check the model or use the manual brush.',
  },
  zh_hant: {
    method: '去背方式', subject: '辨認主體', solid: '純色背景', manual: '手動去背', cloud: '雲端 AI',
    local: '本機處理', download: '下載 PNG', working: '正在辨認主體…',
    mask: '保留原色', overlay: '疊回原圖', showDirect: '查看 Direct',
    directHint: '將圖片傳送至 AI，直接生成透明 PNG。細節可能改變，亦可能使用額度。',
    overlayHint: '本機還原主體細節，保留 Direct 邊緣。不另耗額度。',
    compareHint: '儲存前可與 Direct 對照，檢查邊緣及主體有否錯位。',
    hint: {
      subject: '在本機保留主要物件，完成後可用筆刷修邊。',
      solid: '移除與外框相同的底色，包括字母內的空位。適合標誌和插圖。',
      cloud: '遇到複雜背景會傳送圖片至所選 AI 服務，可能使用額度。',
    },
    noSolid: '找不到一致的底色。可改用手動去背或其他方式。',
    noSubject: '未能分辨主體和背景。可改用手動去背。',
    unavailable: '本機暫時無法辨認主體。請檢查模型或改用手動去背。',
  },
  zh_hans: {
    method: '去背方式', subject: '识别主体', solid: '纯色背景', manual: '手动去背', cloud: '云端 AI',
    local: '本地处理', download: '下载 PNG', working: '正在识别主体…',
    mask: '保留原色', overlay: '叠回原图', showDirect: '查看 Direct',
    directHint: '将图片发送至 AI，直接生成透明 PNG。细节可能改变，也可能使用额度。',
    overlayHint: '在本地还原主体细节，保留 Direct 边缘。不额外消耗额度。',
    compareHint: '保存前可与 Direct 对照，检查边缘及主体是否错位。',
    hint: {
      subject: '在本地保留主要物体，完成后可用画笔修边。',
      solid: '移除与外框相同的底色，包括字母内的空白。适合标志和插图。',
      cloud: '遇到复杂背景会将图片发送至所选 AI 服务，可能使用额度。',
    },
    noSolid: '找不到一致的底色。可以改用手动去背或其他方式。',
    noSubject: '未能分辨主体和背景。可以改用手动去背。',
    unavailable: '本地暂时无法识别主体。请检查模型或改用手动去背。',
  },
};

type Method = 'subject' | 'solid' | 'cloud';

export function useCutout(language: UiLanguage, recoveredCloud: boolean, recoveredDirect = false) {
  const [direct, setDirect] = useState(recoveredDirect);
  const [available, setAvailable] = useState<boolean>();
  const [picked, pick] = useState<Method | undefined>(recoveredCloud ? 'cloud' : undefined);
  useEffect(() => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3000);
    let current = true;
    api.localCutout(controller.signal)
      .then(result => { if (current) setAvailable(result.subject === true); })
      .catch(() => { if (current) setAvailable(false); })
      .finally(() => clearTimeout(timeout));
    return () => { current = false; clearTimeout(timeout); controller.abort(); };
  }, []);
  const method: Method = picked ?? (available ? 'subject' : 'solid');
  return { available, method, pick, direct: method === 'cloud' && direct, setDirect,
    ready: picked !== undefined || available !== undefined, t: copy[language] };
}

export function cutoutError(language: UiLanguage, message = '') {
  const t = copy[language];
  if (/No solid background found/i.test(message)) return t.noSolid;
  if (/Local subject extraction is unavailable/i.test(message)) return t.unavailable;
  if (/Background removal (did not return|returned a noisy)/i.test(message)) return t.noSubject;
}

export function CutoutTools({ state, manualRef, onManual, onSelect, children }: {
  state: ReturnType<typeof useCutout>; manualRef: Ref<HTMLButtonElement>;
  onManual: () => void; onSelect: () => void; children: ReactNode;
}) {
  const { method, available, pick, direct, setDirect, t } = state;
  return <div className="cutout-choices">
    <div role="group" aria-label={t.method}>
      {([['subject', Focus], ['solid', Blend], ['cloud', Cloud]] as const).map(([key, Icon]) =>
        (key !== 'subject' || available) &&
        <button type="button" key={key} aria-pressed={method === key} onClick={() => { onSelect(); pick(key); }}>
          <Icon size={16} aria-hidden="true" />{t[key]}
        </button>)}
      <button type="button" ref={manualRef} onClick={onManual} aria-haspopup="dialog">
        <Paintbrush size={16} aria-hidden="true" />{t.manual}
      </button>
    </div>
    {children}
    {method === 'cloud' ? <section className="cutout-cloud">
      <div role="group" aria-label={t.cloud}>
        {[false, true].map(value =>
          <button type="button" key={String(value)} aria-pressed={value === direct}
            onClick={() => { onSelect(); setDirect(value); }}>{value ? 'Direct' : t.mask}</button>)}
      </div>
      <p className="image-edit-help">{direct ? t.directHint : t.hint.cloud}</p>
    </section> : <p className="image-edit-help">{t.hint[method]}</p>}
  </div>;
}
