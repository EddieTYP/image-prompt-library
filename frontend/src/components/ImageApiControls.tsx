import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { ExternalLink, X } from 'lucide-react';
import {
  API_ENABLED, API_LEVELS, IMAGE_API_MODELS, apiCallLimit, checkImageSession, prepareImageRequest, connectImages,
  disconnectImages, imageApiReady, subscribeImageApi, imageKeyState, watchImageKey,
  forgetImageKey, usesSavedKey, type ImageKeyState,
} from '../api/openaiImages';
import type { GenerationJobCreate, GenerationJobRecord, GenerationSetCount } from '../types';
import type { Translator } from '../utils/i18n';
import '../image-api.css';

const levels = {
  auto: 'generationAuto', low: 'generationLow', medium: 'generationMedium',
  high: 'generationHigh', xhigh: 'qualityXHigh', max: 'qualityMax',
} as const;

export function apiLevel(value: unknown) {
  return API_LEVELS.find(level => level === value) || 'medium';
}

export function apiModel(model?: string | null) {
  return IMAGE_API_MODELS.find(name => name === model) || IMAGE_API_MODELS[0];
}

export function apiModelLabel(model: string) {
  return model === IMAGE_API_MODELS[1] ? 'Flare' : 'Sunburst';
}

export function ImageQualityOptions({ t, paid }: { t: Translator; paid: boolean }) {
  return <>{API_LEVELS.filter(level => paid || (level !== 'xhigh' && level !== 'max')).map(level =>
    <option key={level} value={level}>{t(levels[level])}</option>)}</>;
}

type Prepared = ReturnType<typeof prepareImageRequest>;
type Send = Prepared['send'];
type Decision = {
  job: GenerationJobCreate;
  count: GenerationSetCount;
  prepared?: Prepared;
  resolve: (send?: Send) => void;
};

export function useCheckImageSession(job?: GenerationJobRecord) {
  // A failed job may belong to another tab, or an earlier login. Revalidate
  // the active tab locally before invalidating anything.
  const kind = job?.metadata?.error_kind;
  useEffect(() => {
    if (kind === 'api_auth' || kind === 'api_expired') void checkImageSession();
  }, [job?.id, kind]);
}

export function useImageApi(t: Translator) {
  const ready = useSyncExternalStore(subscribeImageApi, imageApiReady);
  const [setup, setSetup] = useState(false);
  const [decision, setDecision] = useState<Decision>();
  const pending = useRef<Decision | undefined>(undefined);
  useEffect(() => {
    void checkImageSession();
    return () => pending.current?.resolve();
  }, []);
  const finish = (send?: Send) => {
    pending.current?.resolve(send);
    pending.current = undefined;
    setDecision(undefined);
    setSetup(false);
  };
  const approve = (job: GenerationJobCreate, count: GenerationSetCount = 1) => {
    if (!imageApiReady()) {
      setSetup(true);
      return Promise.resolve(undefined);
    }
    if (pending.current) return Promise.resolve(undefined);
    return new Promise<Send | undefined>(resolve => {
      let prepared: Prepared | undefined;
      try {
        prepared = prepareImageRequest(job, count);
      } catch {
        // No browser storage means no safe way to recover a lost response.
      }
      pending.current = { job, count, resolve, prepared };
      setDecision(pending.current);
    });
  };
  return {
    ready, approve, configure: () => setSetup(true),
    dialog: (setup || decision) && <ImagesDialog t={t} decision={decision} ready={ready} finish={finish} />,
  };
}

// Only inspect the host key when the relevant controls are open. A dialog
// holds its original revision until the user acts, even if another tab saves.
function useKeyState(active: boolean, watch = false) {
  const [state, setState] = useState<ImageKeyState>();
  const [reload, setReload] = useState(0);
  function refresh() { setReload(n => n + 1); }
  useEffect(() => {
    if (!active) { setState(undefined); return; }
    const controller = new AbortController();
    imageKeyState(controller.signal).then(result => {
      if (!controller.signal.aborted) setState(result);
    }).catch(() => {
      if (!controller.signal.aborted) setState({ local: false });
    });
    return () => controller.abort();
  }, [active, reload]);
  useEffect(() => {
    if (active && watch) return watchImageKey(refresh);
  }, [active, watch]);
  return { state, refresh };
}

function keyError(error: unknown, t: Translator) {
  const code = (error as { status?: number })?.status;
  if (code === 409) return t('imageApiChanged');
  if (code === 503 || code === 403) return t('imageApiVaultError');
  return t('imageApiConnectFailed');
}

function ImagesDialog({ t, decision, ready, finish }: {
  t: Translator; decision?: Decision; ready: boolean; finish: (send?: Send) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const keyField = useRef<HTMLInputElement>(null);
  const [remember, setRemember] = useState(false);
  const [another, setAnother] = useState(false);
  const { state, refresh } = useKeyState(!decision);
  const available = state?.local;
  const reusable = state?.saved && !state.corrupt;
  const reuse = reusable && !another;
  const canSave = Boolean(state?.revision && !state.saved);
  const save = canSave && remember;
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');
  const request = useRef<AbortController | undefined>(undefined);
  const heading = useId();
  const { job, count = 1, prepared } = decision || {};
  const lookup = prepared?.recovering;
  const edit = job?.parameters?.image_edit as { mode?: string } | undefined;
  const calls = job ? apiCallLimit(job, count) : 0;
  const references = job?.parameters?.input_images;
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => {
      request.current?.abort();
      dialog.close();
    };
  }, []);
  useEffect(() => { if (available && !reuse) keyField.current?.focus(); }, [available, reuse]);

  const connect = async () => {
    if (!available || working || (!reuse && !keyField.current)) return;
    const value = keyField.current?.value.trim() || '';
    if (keyField.current) keyField.current.value = '';
    setError('');
    setWorking(true);
    const controller = new AbortController();
    request.current = controller;
    try {
      const op = reuse ? 'restore' : save ? 'save' : 'temporary';
      const ok = await connectImages(value, controller.signal, op, op === 'temporary' ? undefined : state?.revision);
      if (controller.signal.aborted) return;
      if (ok) finish();
      else setError(t('imageApiBadKey'));
    } catch (cause) {
      if (!controller.signal.aborted) {
        setError(keyError(cause, t));
        refresh();
      }
    } finally {
      if (!controller.signal.aborted) setWorking(false);
    }
  };

  return createPortal(
    <dialog className="image-api-dialog" ref={ref} aria-labelledby={heading}
      onCancel={event => { event.preventDefault(); if (!working) finish(); }}
      onKeyDown={event => event.stopPropagation()} onClick={event => event.stopPropagation()}>
      <header>
        <h2 id={heading}>{t(lookup ? 'imageApiLookup' : job ? 'imageApiConfirm' : 'imageApiSetup')}</h2>
        <button className="modal-icon-button" type="button" disabled={working} onClick={() => finish()} aria-label={t('close')}><X size={18} /></button>
      </header>
      {job && <>
        {!prepared ? <p role="alert">{t('imageApiNoStorage')}</p>
          : <strong>{lookup ? t('imageApiLookupOnly') : t('imageApiLimit').replace('${count}', String(calls))}</strong>}
        <dl>
          {!lookup && prepared && <div><dt>{t('imageApiKey')}</dt>
            <dd>{t(prepared.saved ? 'imageApiSaved' : 'imageApiTemporary')}</dd></div>}
          <div><dt>{t('queueModel')}</dt><dd>{job.model}</dd></div>
          <div><dt>{t('queueQuality')}</dt><dd>{t(levels[apiLevel(job.parameters?.quality)])}</dd></div>
          <div><dt>{t('queueAspectRatio')}</dt><dd>{job.parameters?.requested_aspect_ratio === 'auto'
            ? t('generationAuto') : String(job.parameters?.requested_aspect_ratio || 'auto')}</dd></div>
          {Array.isArray(references) && references.length > 0 &&
            <div><dt>{t('generationReferences')}</dt><dd>{references.length}</dd></div>}
        </dl>
        {!lookup && apiLevel(job.parameters?.quality) === 'auto' && <p>{t('imageApiAutoCost')}</p>}
        {!lookup && calls > count && <p>{t('imageApiPins')}</p>}
        {!lookup && edit?.mode === 'cutout' && <p>{t('imageApiCutout')}</p>}
      </>}
      {!lookup && <p>{t('imageApiAbout')}</p>}
      {reuse && <strong>{t('imageApiSaved')}</strong>}
      {reuse && <p>{t('imageApiSavedHelp')}</p>}
      <div className="image-api-links">
        {!job && <a href="https://platform.openai.com/api-keys" target="_blank" rel="noreferrer">{t('imageApiGetKey')} <ExternalLink size={14}/></a>}
        {job && <a href="https://platform.openai.com/usage" target="_blank" rel="noreferrer">{t('imageApiUsage')} <ExternalLink size={14}/></a>}
        <a href="https://platform.openai.com/settings/organization/billing/credit-grants" target="_blank" rel="noreferrer">{t('imageApiCredits')} <ExternalLink size={14}/></a>
      </div>
      {!job && !available && <p role="status">{t(available === undefined ? 'loading' : 'imageApiLocal')}</p>}
      {state?.corrupt && <p role="alert">{t('imageApiCorrupt')}</p>}
      {state?.persistence === 'error' && <p role="alert">{t('imageApiVaultError')}</p>}
      {reusable && <label className="image-api-remember">
        <input type="checkbox" checked={another} disabled={working}
          onChange={event => { setAnother(event.target.checked); setError(''); }} />
        {t('imageApiAnother')}
      </label>}
      {available && !reuse && <label>{t('imageApiKey')}
        <input type="password" aria-invalid={Boolean(error)} ref={keyField} maxLength={520} autoComplete="off"
          spellCheck={false} disabled={working} placeholder="sk-…" onKeyDown={e => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); void connect(); }
          }} />
      </label>}
      {canSave && <label className="image-api-remember">
        <input type="checkbox" checked={remember} disabled={working}
          onChange={event => setRemember(event.target.checked)} />
        {t('imageApiRemember')}
      </label>}
      {available && !reuse && <p className="image-api-scope">{t(save ? 'imageApiSaveHint' : 'imageApiStorage')}</p>}
      {error && <p role="alert">{error}</p>}
      {job && !ready && <p role="alert">{t('imageApiReconnect')}</p>}
      <footer>
        <button className="secondary" type="button" disabled={working} onClick={() => finish()}>{t('cancel')}</button>
        {job
          ? <button type="button" className="primary" disabled={!ready || !prepared} onClick={() => finish(prepared?.send)}>{t(lookup ? 'imageApiLookup' : 'imageApiSend')}</button>
          : <button type="button" className="primary" disabled={!available || working} onClick={connect}>
            {t(working ? 'loading' : reuse ? 'imageApiReuse' : save ? 'imageApiSave' : 'imageApiConnect')}
          </button>}
      </footer>
    </dialog>, document.body,
  );
}

export function ImageApiSettings({ t, active }: { t: Translator; active: boolean }) {
  const connection = useImageApi(t);
  const usingSaved = useSyncExternalStore(subscribeImageApi, usesSavedKey);
  const { state, refresh } = useKeyState(active && API_ENABLED, true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [removing, setRemoving] = useState('');
  const [removed, setRemoved] = useState(false);
  useEffect(() => {
    if (!active) { setRemoving(''); setRemoved(false); setError(''); }
  }, [active]);
  useEffect(() => {
    if (removing && state && removing !== state.revision) {
      setRemoving('');
      setError(t('imageApiChanged'));
    }
  }, [removing, state, t]);

  if (!API_ENABLED) return null;
  const change = async (revision?: string) => {
    if (busy) return;
    setError('');
    setRemoved(false);
    setRemoving('');
    if (!revision && !connection.ready) return connection.configure();
    setBusy(true);
    try {
      if (revision) { await forgetImageKey(revision); setRemoved(true); }
      else await disconnectImages();
    } catch (cause) {
      setError(keyError(cause, t));
    } finally {
      refresh();
      setBusy(false);
    }
  };
  const saved = state?.saved && !state.corrupt;
  return <article className="provider-card image-api-settings" data-active={connection.ready}>
    <div className="provider-card-head">
      <div><strong>OpenAI API</strong><span>{t('imageApiBills')}</span></div>
      <b>{t(usingSaved ? 'imageApiHostActive' : connection.ready ? 'imageApiTab'
        : saved ? 'imageApiSaved' : 'providerStateNotConnected')}</b>
    </div>
    {saved && connection.ready && !usingSaved && <p className="muted">{t('imageApiOtherSaved')}</p>}
    <p className="muted">{t(removing ? 'imageApiRemoveHint' : connection.ready ? 'imageApiEnd'
      : saved ? 'imageApiSavedHelp' : 'imageApiAbout')}</p>
    {state?.corrupt && <p role="alert">{t('imageApiCorrupt')}</p>}
    {state?.persistence === 'error' && <p role="alert">{t('imageApiVaultError')}</p>}
    {state?.persistence === 'unavailable' && <p className="muted">{t('imageApiNoVault')}</p>}
    {error && <p role="alert">{error}</p>}
    {removed && !state?.saved && <p role="status">{t('imageApiRemoved')}</p>}
    <div className="provider-actions">
      {removing ? <>
        <button type="button" className="secondary" onClick={() => setRemoving('')}>{t('cancel')}</button>
        <button type="button" className="secondary image-api-remove" disabled={busy || removing !== state?.revision}
          onClick={() => change(removing)}>{t('imageApiConfirmRemove')}</button>
      </> : <>
        <button className="secondary" type="button" disabled={busy} onClick={() => change()}>
          {t(connection.ready ? 'disconnect' : 'imageApiSetup')}
        </button>
        {state?.saved && state.revision && <button className="secondary image-api-remove" type="button"
          disabled={busy} onClick={() => { setError(''); setRemoving(state.revision!); }}>{t('imageApiRemove')}</button>}
      </>}
    </div>
    {connection.dialog}
  </article>;
}
