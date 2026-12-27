import { AppUpdateSection } from './AppUpdateSection';
import { ImageApiSettings } from './ImageApiControls';
import { DisplayButton } from './GalleryDisplay';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { X } from 'lucide-react';
import { api, isDemoMode } from '../api/client';
import { focusDrawerButton, restoreFocusAfterMotion } from '../hooks/useModalFocus';
import type { AppConfig, AppUpdateStatus, CleanupPreview, GenerationProviderStatus, ProviderDeviceAuthStart, TitleSuggestionProvider } from '../types';
import { UI_LANGUAGE_LABELS, type Translator, type UiLanguage } from '../utils/i18n';
import { getPromptCopyLanguageLabel, type PromptCopyLanguage } from '../utils/prompts';

const LANGUAGE_OPTIONS: PromptCopyLanguage[] = ['origin', 'en', 'zh_hant', 'zh_hans'];
const UI_LANGUAGE_OPTIONS: UiLanguage[] = ['zh_hant', 'zh_hans', 'en'];

function providerStateLabel(provider: GenerationProviderStatus, t: Translator) {
  if (provider.state === 'not_configured') return t('providerStateNotConfigured');
  if (provider.state === 'not_connected') return t('providerStateNotConnected');
  if (provider.state === 'connected') return t('providerStateConnected');
  if (provider.state === 'demo_unavailable') return t('providerStateLocalOnly');
  if (provider.state === 'available') return t('providerStateAvailable');
  if (provider.state === 'expired') return t('providerStateExpired');
  return provider.state || t('providerStateUnavailable');
}

function featureSummary(provider: GenerationProviderStatus, t: Translator) {
  const features = [
    provider.features.text_to_image ? t('providerFeatureTextToImage') : undefined,
    provider.features.text_reference_to_image ? t('providerFeatureTextReferenceToImage') : undefined,
    provider.features.image_edit ? t('providerFeatureImageEdit') : undefined,
    provider.features.manual_result_upload ? t('providerFeatureManualUpload') : undefined,
    provider.features.title_suggestion ? t('providerFeatureTitleSuggestion') : undefined,
  ].filter(Boolean);
  return features.length ? features.join(' · ') : t('providerFeaturesNone');
}

const FOCUSABLE_SELECTOR = 'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

function scrollIntoViewRespectingMotion(element: HTMLElement | null) {
  if (!element) return;
  const behavior: ScrollBehavior = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';
  element.scrollIntoView({ behavior, block: 'start' });
}

const providerFallback: GenerationProviderStatus[] = [
  {
    provider: 'openai_codex_oauth_native',
    display_name: 'ChatGPT / Codex OAuth',
    auth_mode: 'codex_oauth_native',
    optional: true,
    configured: false,
    authenticated: false,
    available: false,
    state: 'not_configured',
    reason: 'provider_status_unavailable',
    features: { text_to_image: false, text_reference_to_image: false, image_edit: false, title_suggestion: false },
    max_input_images: 4,
    token_present: false,
    account_id: null,
  },
  {
    provider: 'xai_grok_oauth',
    display_name: 'Grok OAuth · Experimental',
    auth_mode: 'grok_oauth_device',
    optional: true,
    configured: true,
    authenticated: false,
    available: false,
    state: 'not_connected',
    reason: 'provider_status_unavailable',
    features: { text_to_image: false, text_reference_to_image: false, image_edit: false, title_suggestion: false },
    max_input_images: 3,
    token_present: false,
  },
];

export default function ConfigPanel({
  open,
  focusProviders = false,
  t,
  onClose,
  uiLanguage,
  onUiLanguage,
  preferredLanguage,
  onPreferredLanguage,
  defaultAiProvider,
  onDefaultAiProvider,
  updateStatus,
  onRefreshUpdateStatus,
  onUpdateInstalled,
}: {
  open: boolean;
  focusProviders?: boolean;
  t: Translator;
  onClose: () => void;
  uiLanguage: UiLanguage;
  onUiLanguage: (language: UiLanguage) => void;
  preferredLanguage: PromptCopyLanguage;
  onPreferredLanguage: (language: PromptCopyLanguage) => void;
  defaultAiProvider: TitleSuggestionProvider;
  onDefaultAiProvider: (provider: TitleSuggestionProvider) => void;
  updateStatus?: AppUpdateStatus;
  onRefreshUpdateStatus: (refresh?: boolean) => Promise<AppUpdateStatus | undefined>;
  onUpdateInstalled: (targetVersion: string) => void;
}) {
  const [cfg, setCfg] = useState<AppConfig>();
  const [settingsArea, setSettingsArea] = useState<'general' | 'generation' | 'data'>('general');
  const [providers, setProviders] = useState<GenerationProviderStatus[]>([]);
  const [cleanupPreview, setCleanupPreview] = useState<CleanupPreview>();
  const [cleanupBusy, setCleanupBusy] = useState(false);
  const [cleanupMessage, setCleanupMessage] = useState<string>();
  const [authStarts, setAuthStarts] = useState<Record<string, ProviderDeviceAuthStart | undefined>>({});
  const [providerMessage, setProviderMessage] = useState<string>();
  const [providerActionMessages, setProviderActionMessages] = useState<Record<string, string | undefined>>({});
  const [providerBusy, setProviderBusy] = useState<string>();
  const drawerRef = useRef<HTMLElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const providersSectionRef = useRef<HTMLElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const closeMotionCleanupRef = useRef<(() => void) | undefined>(undefined);
  const cleanupInFlightRef = useRef(false);
  const cleanupRequestRef = useRef(0);
  const providersRequestRef = useRef(0);
  const providerActionRequestRef = useRef(0);

  const loadProviders = useCallback(async () => {
    const requestId = providersRequestRef.current + 1;
    providersRequestRef.current = requestId;
    try {
      const nextProviders = await api.generationProviders();
      if (providersRequestRef.current !== requestId) return;
      setProviders(nextProviders.filter(provider => provider.provider !== 'manual_upload'));
    } catch {
      if (providersRequestRef.current !== requestId) return;
      setProviders(providerFallback);
      setProviderMessage(t('providerStatusLoadFailed'));
    }
  }, [t]);

  const loadCleanupPreview = useCallback(async () => {
    if (isDemoMode || cleanupInFlightRef.current) return;
    cleanupInFlightRef.current = true;
    const requestId = cleanupRequestRef.current + 1;
    cleanupRequestRef.current = requestId;
    setCleanupBusy(true);
    setCleanupPreview(undefined);
    setCleanupMessage(undefined);
    try {
      const preview = await api.cleanupPreview();
      if (cleanupRequestRef.current === requestId) setCleanupPreview(preview);
    } catch {
      if (cleanupRequestRef.current === requestId) setCleanupMessage(t('cleanupPreviewFailed'));
    } finally {
      if (cleanupRequestRef.current === requestId) {
        cleanupInFlightRef.current = false;
        setCleanupBusy(false);
      }
    }
  }, [t]);

  useEffect(() => {
    if (!open) {
      providersRequestRef.current += 1;
      providerActionRequestRef.current += 1;
      setProviderBusy(undefined);
      return;
    }
    if (isDemoMode) return;
    api.config().then(setCfg).catch(() => undefined);
    loadProviders();
  }, [open, loadProviders]);

  useEffect(() => {
    if (open && settingsArea === 'data') void loadCleanupPreview();
    return () => {
      cleanupRequestRef.current += 1;
      cleanupInFlightRef.current = false;
    };
  }, [open, settingsArea, loadCleanupPreview]);

  useLayoutEffect(() => {
    if (!open) return;
    drawerRef.current?.toggleAttribute('data-opened', true);
    closeMotionCleanupRef.current?.();
    setSettingsArea(focusProviders && !isDemoMode ? 'generation' : 'general');
    const activeElement = document.activeElement;
    if (activeElement instanceof HTMLElement && !drawerRef.current?.contains(activeElement)) {
      openerRef.current = activeElement;
    }
    closeButtonRef.current?.focus({ preventScroll: true });
  }, [open, focusProviders]);

  useLayoutEffect(() => {
    // Opening provider settings can first require switching from another tab.
    if (!open || !focusProviders || settingsArea !== 'generation' || document.activeElement !== closeButtonRef.current) return;
    scrollIntoViewRespectingMotion(providersSectionRef.current);
    providersSectionRef.current?.focus({ preventScroll: true });
  }, [open, focusProviders, settingsArea]);

  useEffect(() => () => {
    providersRequestRef.current += 1;
    providerActionRequestRef.current += 1;
    closeMotionCleanupRef.current?.();
  }, []);

  const leaveSettings = () => {
    providersRequestRef.current += 1;
    providerActionRequestRef.current += 1;
    setProviderBusy(undefined);
    closeMotionCleanupRef.current?.();
    onClose();
  };

  const closePanel = () => {
    leaveSettings();
    // WebKit may leave the opener on the body. A combined selector would
    // pick search first in DOM order and open the keyboard on dismissal.
    const fallbacks = [document.querySelector<HTMLElement>('.config-button'), document.querySelector<HTMLElement>('.toolbar-search input')];
    // Connecting a provider removes its launcher. Restore focus inside the open
    // composer so that keyboard input and Escape still reach the right dialog.
    const composer = document.querySelector<HTMLElement>('#generation-prompt-input');
    const owner = document.querySelector<HTMLElement>('.generation-workspace-close');
    closeMotionCleanupRef.current = restoreFocusAfterMotion(drawerRef.current, [composer, owner, openerRef.current, ...fallbacks]);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    const radioGroup = (event.target as HTMLElement).closest('[role="radiogroup"]');
    if (radioGroup && ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) {
      event.preventDefault();
      const options = Array.from(radioGroup.querySelectorAll<HTMLButtonElement>('[role="radio"]:not(:disabled)'));
      const index = options.indexOf(document.activeElement as HTMLButtonElement);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1 : (index + (event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length;
      options[next]?.click();
      options[next]?.focus();
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      closePanel();
      return;
    }
    if (event.key !== 'Tab' || !drawerRef.current) return;
    const focusable = Array.from(drawerRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
      .filter(element => element.getClientRects().length > 0 || element === document.activeElement);
    if (!focusable.length) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus({ preventScroll: true });
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus({ preventScroll: true });
    }
  };

  const startProviderAuth = async (providerId: string) => {
    const requestId = providerActionRequestRef.current + 1;
    providerActionRequestRef.current = requestId;
    setProviderBusy(providerId);
    setProviderActionMessages(current => ({ ...current, [providerId]: undefined }));
    try {
      const started = providerId === 'xai_grok_oauth' ? await api.grokOAuthAuthStart() : await api.codexNativeAuthStart();
      if (providerActionRequestRef.current !== requestId) return;
      setAuthStarts(current => ({ ...current, [providerId]: started }));
    } catch (err) {
      if (providerActionRequestRef.current !== requestId) return;
      setProviderActionMessages(current => ({ ...current, [providerId]: err instanceof Error ? err.message : t('oauthStartFailed') }));
    } finally {
      if (providerActionRequestRef.current === requestId) setProviderBusy(undefined);
    }
  };

  const pollProviderAuth = async (providerId: string) => {
    const authStart = authStarts[providerId];
    if (!authStart) return;
    const requestId = providerActionRequestRef.current + 1;
    providerActionRequestRef.current = requestId;
    setProviderBusy(providerId);
    setProviderActionMessages(current => ({ ...current, [providerId]: undefined }));
    try {
      const pollResult = providerId === 'xai_grok_oauth'
        ? await api.grokOAuthAuthPoll({ device_code: authStart.device_code || '' })
        : await api.codexNativeAuthPoll({ device_auth_id: authStart.device_auth_id || '', user_code: authStart.user_code });
      if (providerActionRequestRef.current !== requestId) return;
      if ('status' in pollResult && pollResult.status === 'pending') {
        setProviderActionMessages(current => ({ ...current, [providerId]: t('oauthPending') }));
        return;
      }
      setAuthStarts(current => ({ ...current, [providerId]: undefined }));
      await loadProviders();
    } catch (err) {
      if (providerActionRequestRef.current !== requestId) return;
      setProviderActionMessages(current => ({ ...current, [providerId]: err instanceof Error ? err.message : t('oauthIncomplete') }));
    } finally {
      if (providerActionRequestRef.current === requestId) setProviderBusy(undefined);
    }
  };

  const disconnectProviderAuth = async (providerId: string) => {
    const requestId = providerActionRequestRef.current + 1;
    providerActionRequestRef.current = requestId;
    setProviderBusy(providerId);
    setProviderActionMessages(current => ({ ...current, [providerId]: undefined }));
    try {
      if (providerId === 'xai_grok_oauth') await api.grokOAuthAuthDisconnect();
      else await api.codexNativeAuthDisconnect();
      if (providerActionRequestRef.current !== requestId) return;
      setAuthStarts(current => ({ ...current, [providerId]: undefined }));
      await loadProviders();
    } catch (err) {
      if (providerActionRequestRef.current !== requestId) return;
      setProviderActionMessages(current => ({ ...current, [providerId]: err instanceof Error ? err.message : t('oauthDisconnectFailed') }));
    } finally {
      if (providerActionRequestRef.current === requestId) setProviderBusy(undefined);
    }
  };

  const providerActionPending = providerBusy !== undefined;
  const readyProviderCount = providers.filter(provider => provider.can_generate ?? Boolean(provider.available && provider.authenticated && provider.configured)).length;
  const generationSetupLabel = readyProviderCount > 0 ? t('readyProviderCount').replace('${count}', String(readyProviderCount)) : t('optionalNotConnected');
  const updateSetupLabel = updateStatus
      ? (updateStatus.error
       ? t('updateStatusFailed')
      : updateStatus.update_capability === 'source'
        ? t('updateSourceManaged')
        : (updateStatus.update_available ? `${t('updateAvailableVersion')}: ${updateStatus.latest_version}` : `${t('upToDate')} ${t('updateCurrentVersion')}: ${updateStatus.current_version}`))
    : t('providerStateUnavailable');
  const brokenImageCount = cleanupPreview?.broken_image_records.length || 0;
  const exportHealthReport = () => {
    if (!cleanupPreview) return;
    const report = new Blob([JSON.stringify(cleanupPreview.broken_image_records, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(report);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'library-health.json';
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  return (
    <>
      {open && <div className="drawer-scrim" aria-hidden="true" onClick={closePanel} />}
      <aside
      ref={drawerRef}
      id="config-drawer"
      className={`config drawer ${open ? 'open' : ''}`}
      role="dialog"
      aria-modal="true"
      aria-label={t('config')}
      aria-hidden={!open}
      inert={!open}
      onClickCapture={focusDrawerButton}
      onKeyDown={handleKeyDown}
    >
      <div className="drawer-head">
        <h2>{t('config')}</h2>
        <DisplayButton leaveSettings={leaveSettings} />
        <button
          ref={closeButtonRef}
          className="panel-close"
          onClick={closePanel}
          aria-label={t('closeConfig')}
          tabIndex={open ? 0 : -1}
        >
          <X size={20} strokeWidth={2.25} />
        </button>
      </div>

      {!isDemoMode && <div className="config-area-switcher" role="group" aria-label={t('config')}>
        {([['general', 'settingsGeneral'], ['generation', 'settingsGeneration'], ['data', 'settingsDataUpdates']] as const).map(([area, label]) => (
          <button key={area} type="button" aria-pressed={settingsArea === area} onClick={() => setSettingsArea(area)}>{t(label)}</button>
        ))}
      </div>}
      <section className="setting-group" hidden={settingsArea !== 'general'}>
        <h3>{t('uiLanguage')}</h3>
        <div className="segmented-control" aria-label={t('uiLanguage')}>
          {UI_LANGUAGE_OPTIONS.map(language => (
            <button
              key={language}
              className={uiLanguage === language ? 'active' : ''}
              aria-pressed={uiLanguage === language}
              onClick={() => onUiLanguage(language)}
            >
              {UI_LANGUAGE_LABELS[language]}
            </button>
          ))}
        </div>
      </section>

      <section className="setting-group" hidden={settingsArea !== 'general'}>
        <h3>{t('promptCopyLanguage')}</h3>
        <p className="muted">{t('promptCopyLanguageHelp')}</p>
        <div className="segmented-control prompt-copy-language-control" aria-label={t('preferredPromptLanguage')}>
          {LANGUAGE_OPTIONS.map(language => (
            <button
              key={language}
              className={preferredLanguage === language ? 'active' : ''}
              aria-pressed={preferredLanguage === language}
              onClick={() => onPreferredLanguage(language)}
            >
              {getPromptCopyLanguageLabel(language, uiLanguage)}
            </button>
          ))}
        </div>
      </section>

      {isDemoMode ? <section className="setting-group">
        <h3>{t('demoAbout')}</h3>
        <p className="muted">{t('localInstallHighlights')}</p>
        <a target="_blank" rel="noreferrer" href={import.meta.env.BASE_URL + 'demo-data/credits.txt'}>{t('demoSources')}</a>
        {import.meta.env.VITE_COMMUNITY_GALLERY && <div className="collection-credits">
          <a href="https://github.com/wuyoscar/GPT-Image2-Skill" target="_blank" rel="noreferrer">wuyoscar/GPT-Image2-Skill</a>
          <a href="https://github.com/freestylefly/awesome-gpt-image-2" target="_blank" rel="noreferrer">freestylefly/awesome-gpt-image-2</a>
          <p className="muted">{t('demoCreditNote')}</p>
          <a href="https://github.com/EddieTYP/image-prompt-library/issues/new" target="_blank" rel="noreferrer">{t('demoCreditRequest')}</a>
        </div>}
      </section> : <>
      <AppUpdateSection t={t} active={open && settingsArea === 'data'} status={updateStatus}
        refresh={onRefreshUpdateStatus} onInstalled={onUpdateInstalled} />

      {!isDemoMode && (cleanupBusy || cleanupMessage || brokenImageCount > 0) && (
        <section className="setting-group cleanup-section" hidden={settingsArea !== 'data'}>
          <h3>{t('cleanupTitle')}</h3>
          {cleanupBusy && <p className="cleanup-precheck-state" role="status">{t('cleanupPrecheck')}</p>}
          {cleanupPreview && brokenImageCount > 0 && <>
            <p role="status">{brokenImageCount} {t('brokenImageRecords')}</p>
            <p className="muted">{t('healthRecovery')}</p>
            <button type="button" className="secondary" onClick={exportHealthReport}>{t('healthExport')}</button>
          </>}
          {cleanupMessage && <>
            <p className="provider-message" role="alert">{cleanupMessage}</p>
            <button className="secondary" type="button" onClick={loadCleanupPreview}>{t('retry')}</button>
          </>}
        </section>
      )}

      <section ref={providersSectionRef} className="setting-group provider-section" hidden={settingsArea !== 'generation'} tabIndex={-1} aria-labelledby="config-providers-title">
        <h3 id="config-providers-title">{t('providers')}</h3>
        <p className="muted">{t('providerConnectionHelp')}</p>
        <fieldset className="default-ai-provider-control">
          <legend>{t('defaultAiProvider')}</legend>
          <div className="segmented-control" role="radiogroup" aria-label={t('defaultAiProvider')}>
            {([
              ['openai_codex_oauth_native', 'ChatGPT'],
              ['xai_grok_oauth', 'Grok'],
            ] as const).map(([providerId, label]) => {
              const status = providers.find(candidate => candidate.provider === providerId);
              const enabled = Boolean(status?.configured && status.authenticated && status.available && status.features.title_suggestion);
              return (
                <button type="button" key={providerId} role="radio" aria-checked={defaultAiProvider === providerId} className={defaultAiProvider === providerId ? 'active' : ''} disabled={!enabled} onClick={() => onDefaultAiProvider(providerId)}>{label}</button>
              );
            })}
          </div>
          <p className="muted">{t('defaultAiProviderHelp')}</p>
        </fieldset>
        <div className="provider-list">
          <ImageApiSettings t={t} active={open && settingsArea === 'generation'} />
          {providers.map(provider => {
            const authStart = authStarts[provider.provider];
            return (
            <article className={`provider-card state-${provider.state}`} key={provider.provider}>
              <div className="provider-card-head">
                <div>
                  <strong>{provider.provider === 'openai_codex_oauth_native' ? 'ChatGPT / Codex OAuth' : provider.display_name}</strong>
                  <span>{provider.optional ? t('providerOptional') : t('providerBuiltIn')}</span>
                </div>
                <b>{providerStateLabel(provider, t)}</b>
              </div>
              <p className="muted">{featureSummary(provider, t)}</p>
              {['openai_codex_oauth_native', 'xai_grok_oauth'].includes(provider.provider) && (
                <div className="provider-actions">
                  {provider.state === 'not_configured' && (
                    <p className="provider-help">{t('providerClientHelp')}</p>
                  )}
                  {provider.account_id && <p className="provider-help">{t('providerAccount')}: <code>{provider.account_id}</code></p>}
                  {authStart && (
                    <div className="provider-auth-box">
                      <p><a href={authStart.verification_url || authStart.verification_uri_complete || authStart.verification_uri} target="_blank" rel="noreferrer">{t('providerVerification')}</a> <code>{authStart.user_code}</code></p>
                      <button className="secondary" onClick={() => pollProviderAuth(provider.provider)} disabled={providerActionPending}>{t('checkAuthorization')}</button>
                    </div>
                  )}
                  {!provider.authenticated && !authStart && (
                    <button className="secondary" onClick={() => startProviderAuth(provider.provider)} disabled={isDemoMode || provider.state === 'not_configured' || providerActionPending}>{t('connect')}</button>
                  )}
                  {provider.authenticated && <button className="secondary" onClick={() => disconnectProviderAuth(provider.provider)} disabled={providerActionPending}>{t('disconnect')}</button>}
                  {providerActionMessages[provider.provider] && <p className="provider-message" role="status">{providerActionMessages[provider.provider]}</p>}
                </div>
              )}
            </article>
          );})}
        </div>
        {providerMessage && <p className="provider-message">{providerMessage}</p>}
      </section>

      {!isDemoMode && (
        <section className="setting-group local-setup-section" hidden={settingsArea !== 'data'}>
          <h3>{t('systemInformation')}</h3>
          <p className="muted">{t('localSetupHelp')}</p>
          <dl className="local-setup-list">
            <div><dt>{t('appVersion')}</dt><dd><code>{cfg?.version || updateStatus?.current_version || 'unknown'}</code></dd></div>
            <div><dt>{t('libraryPath')}</dt><dd><code>{cfg?.library_path || 'unavailable'}</code></dd></div>
            <div><dt>{t('databasePath')}</dt><dd><code>{cfg?.database_path || 'unavailable'}</code></dd></div>
            <div><dt>{t('updateStatusLabel')}</dt><dd>{updateSetupLabel}</dd></div>
            <div><dt>{t('generationStatusLabel')}</dt><dd>{generationSetupLabel}</dd></div>
          </dl>
          <div className="local-setup-commands" aria-label={t('setupCommands')}>
            <p><span>{t('statusCommandHelp')}</span><code>image-prompt-library status</code></p>
            <p><span>{t('doctorCommandHelp')}</span><code>image-prompt-library doctor</code></p>
            <p><span>{t('firstRunSampleHelp')}</span><code>image-prompt-library sample-data en</code></p>
          </div>
        </section>
      )}
      </>}
      </aside>
    </>
  );
}
