import type { GenerationJobRecord } from '../types';

type Job = GenerationJobRecord | null | undefined;

export function isDirectCutout(job: Job) {
  const edit = job?.parameters?.image_edit as { mode?: string; method?: string } | undefined;
  return edit?.mode === 'cutout' && edit.method === 'direct';
}

// Compare with the exact Direct frame retained when an overlay was created.
// The original Direct job may have since been discarded.
export function overlayInput(job: Job) {
  const edit = job?.parameters?.image_edit as { mode?: string; method?: string } | undefined;
  const images = job?.parameters?.input_images;
  if (!job || edit?.mode !== 'refine' || edit.method !== 'overlay' || !Array.isArray(images)) return;
  const input = images[0];
  if (typeof input?.result_path === 'string' && input.result_path.startsWith('generation-references/' + job.id + '/')) {
    return { path: input.result_path, parent: input.source_result_path as string | undefined };
  }
}
