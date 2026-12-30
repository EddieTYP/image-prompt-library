import type { GenerationJobRecord } from '../types';
import type { Translator } from './i18n';

export const GENERATION_QUALITY_STORAGE_KEY = 'image-prompt-library.generation_quality';

const qualityLabels = { auto: 'generationAuto', low: 'generationLow', medium: 'generationMedium', high: 'generationHigh', xhigh: 'qualityXHigh', max: 'qualityMax', standard: 'qualityStandard' } as const;

function requestedLevel(value: unknown) {
  // Older Codex requests used standard as an alias for medium. Reports have no such guarantee.
  if (value === 'standard') return 'medium';
  return value === 'auto' || value === 'low' || value === 'medium' || value === 'high' ? value : undefined;
}

export function generationQualityInfo(job: GenerationJobRecord, t: Translator) {
  // metadata.quality is the normalized request, never evidence of a provider response.
  const rawRequest = job.metadata?.quality ?? job.parameters?.quality;
  const requested = job.provider === 'openai_images_api' && (rawRequest === 'xhigh' || rawRequest === 'max')
    ? rawRequest : requestedLevel(job.metadata?.quality) ?? requestedLevel(job.parameters?.quality);
  const rawReport = job.metadata?.reported_quality;
  const reported = rawReport === 'standard' || rawReport === 'xhigh' || rawReport === 'max' ? rawReport : requestedLevel(rawReport);
  const comparable = requested && reported && requested !== 'auto' && reported !== 'auto' && reported !== 'standard';
  const completed = job.status === 'succeeded' || job.status === 'accepted';
  const edit = job.parameters?.image_edit;
  const resize = job.provider === 'openai_codex_oauth_native' && edit && typeof edit === 'object' && 'mode' in edit && edit.mode === 'resize';
  const uploaded = job.provider === 'manual_upload' || job.metadata?.generation_route === 'upload';
  const route = uploaded ? t('qualityUploaded') : resize || job.metadata?.generation_route === 'local' ? t('qualityLocal') : '';
  const from = requested ? t(qualityLabels[requested]) : '—';
  const to = reported ? t(qualityLabels[reported]) : t('qualityUnreported');
  const pixels = job.result_width && job.result_height ? `${job.result_width} × ${job.result_height} px` : '';
  const summary = route || [
    requested && `${t('qualityRequested')} ${from}`,
    completed && (reported ? `${t('qualityReported')} ${to}` : t('reviewNoQuality')),
  ].filter(Boolean).join(' · ');
  const source = job.provider === 'openai_images_api' && !route ? 'OpenAI API' : '';
  const tokens = (usage: unknown) => {
    const value = usage && typeof usage === 'object' && 'output_tokens' in usage ? usage.output_tokens : undefined;
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  };
  const primary = tokens(job.metadata?.usage);
  const matte = tokens(job.metadata?.matte_usage);
  const hasSecond = job.metadata?.api_requests_started === 2 || job.metadata?.matte_usage !== undefined;
  const count = primary !== undefined && (!hasSecond || matte !== undefined) ? primary + (matte || 0) : undefined;
  const usage = completed && !route && count !== undefined ? `${count} ${t('imageOutputTokens')}` : '';
  return {
    detail: [source, summary, pixels, usage].filter(Boolean).join(' · ') || '—',
    short: route || (completed && (requested || reported) ? `${from} → ${to}` : from),
    mismatch: Boolean(!route && completed && comparable && requested !== reported),
  };
}

export function normalizeGenerationQuality(value: string | null): string {
  return requestedLevel(value) ?? 'high';
}

export function loadGenerationQuality(fallback: 'auto' | 'high' = 'high'): string {
  try {
    return requestedLevel(window.localStorage.getItem(GENERATION_QUALITY_STORAGE_KEY)) ?? fallback;
  } catch {
    return fallback;
  }
}

export function saveGenerationQuality(value: string): void {
  try {
    window.localStorage.setItem(GENERATION_QUALITY_STORAGE_KEY, normalizeGenerationQuality(value));
  } catch {
    // A blocked storage area must not prevent generation in this session.
  }
}
