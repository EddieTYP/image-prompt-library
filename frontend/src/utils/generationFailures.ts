export type GenerationFailureKind =
  | 'policy_violation'
  | 'rate_limited'
  | 'provider_unavailable'
  | 'provider_timeout'
  | 'auth_required'
  | 'api_unconfirmed'
  | 'api_quota'
  | 'api_auth'
  | 'api_access'
  | 'api_expired'
  | 'api_not_sent'
  | 'api_request'
  | 'api_cutout'
  | 'direct_input'
  | 'direct_cutout'
  | 'direct_overlay'
  | 'unknown';

import type { Translator } from './i18n';

type GenerationFailureSource = {
  metadata?: Record<string, unknown>;
};

const FAILURE_GUIDANCE: Record<GenerationFailureKind, { title: string; guidance: string }> = {
  api_unconfirmed: { title: "API outcome uncertain", guidance: "Check API usage first. A new submission may incur another charge." },
  api_quota: { title: "API billing limit reached", guidance: "Check API credits and billing limits for this project. Codex usage is separate." },
  api_auth: { title: "Check your OpenAI key", guidance: "Reconnect with a valid project key, then confirm a new request." },
  api_access: { title: "Model unavailable to this project", guidance: "Check organization verification, project permissions or select another model." },
  api_expired: { title: "API request not sent", guidance: "The local connection expired. Set the project key again." },
  api_not_sent: { title: "API request not sent", guidance: "Check settings and reference images before confirming another request." },
  api_cutout: { title: 'Direct cutout unavailable', guidance: 'No matching transparent PNG. Credits may have been used. Check usage before sending again.' },
  direct_input: { title: 'Direct request not sent', guidance: 'Choose an image with a visible subject and an RGB color profile, or use a local method.' },
  direct_cutout: { title: 'Direct cutout unavailable', guidance: 'No matching transparent PNG. Check usage before sending again or use a local method.' },
  direct_overlay: { title: 'Original could not be overlaid', guidance: 'Could not line up enough of the subject. Keep Direct or use the brush.' },
  api_request: { title: "Image request rejected", guidance: "Check settings and reference images before confirming another request." },
  policy_violation: {
    title: 'Cannot generate this image',
    guidance: 'The provider refused this request because it may violate policy. Try changing the prompt.',
  },
  rate_limited: {
    title: 'Generation is temporarily rate limited',
    guidance: 'Please wait a bit before trying again.',
  },
  provider_unavailable: {
    title: 'Provider is temporarily unavailable',
    guidance: 'The provider is temporarily unavailable. Please try again shortly.',
  },
  auth_required: {
    title: 'Provider connection needs attention',
    guidance: 'Reconnect in Config → Providers before retrying.',
  },
  provider_timeout: {
    title: 'Generation outcome is uncertain',
    guidance: 'The provider timed out. The image may still be processing and a charge may apply. Check provider activity before retrying; a retry may create another image and charge.',
  },
  unknown: {
    title: 'Generation failed',
    guidance: 'You can retry the job or adjust the prompt.',
  },
};

const FAILURE_TRANSLATION_KEYS: Record<GenerationFailureKind, { title: Parameters<Translator>[0]; guidance: Parameters<Translator>[0] }> = {
  api_unconfirmed: { title: 'imageApiUnconfirmed', guidance: 'imageApiNewAttempt' },
  api_quota: { title: 'imageApiQuota', guidance: 'imageApiQuotaHelp' },
  api_auth: { title: 'imageApiAuth', guidance: 'imageApiAuthHelp' },
  api_access: { title: 'imageApiAccess', guidance: 'imageApiAccessHelp' },
  api_expired: { title: 'imageApiNotSent', guidance: 'imageApiReconnect' },
  api_not_sent: { title: 'imageApiNotSent', guidance: 'imageApiInvalid' },
  api_cutout: { title: 'directFailed', guidance: 'directInvalid' },
  direct_input: { title: 'directFailed', guidance: 'directNotSent' },
  direct_cutout: { title: 'directFailed', guidance: 'directInvalid' },
  direct_overlay: { title: 'overlayFailed', guidance: 'overlayInvalid' },
  api_request: { title: 'generationCreateFailed', guidance: 'imageApiInvalid' },
  policy_violation: { title: 'generationFailurePolicyTitle', guidance: 'generationFailurePolicyGuidance' },
  rate_limited: { title: 'generationFailureRateTitle', guidance: 'generationFailureRateGuidance' },
  provider_unavailable: { title: 'generationFailureProviderTitle', guidance: 'generationFailureProviderGuidance' },
  auth_required: { title: 'generationFailureAuthTitle', guidance: 'generationFailureAuthGuidance' },
  provider_timeout: { title: 'generationFailureTimeoutTitle', guidance: 'generationFailureTimeoutGuidance' },
  unknown: { title: 'generationFailureUnknownTitle', guidance: 'generationFailureUnknownGuidance' },
};

export function generationFailure(job: GenerationFailureSource, t?: Translator) {
  const rawKind = job.metadata?.error_kind;
  const kind: GenerationFailureKind = typeof rawKind === 'string' && Object.hasOwn(FAILURE_GUIDANCE, rawKind)
    ? rawKind as GenerationFailureKind
    : 'unknown';
  const fallback = FAILURE_GUIDANCE[kind];
  return {
    kind,
    title: t ? t(FAILURE_TRANSLATION_KEYS[kind].title) : fallback.title,
    guidance: t ? t(FAILURE_TRANSLATION_KEYS[kind].guidance) : fallback.guidance,
  };
}
