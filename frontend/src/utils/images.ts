import type { ImageRecord } from '../types';

// The overlay is display-only. Edits keep their original normalized coordinates.
export function editOverlaySize(width: number, height: number, displayWidth: number, pixelRatio: number) {
  if (!(width > 0 && height > 0 && displayWidth > 0)) return [0, 0];
  const scale = Math.min(1, displayWidth * Math.max(1, pixelRatio) / width);
  return [Math.ceil(width * scale), Math.ceil(height * scale)];
}

export function selectPrimaryImage(images: Array<ImageRecord | undefined>) {
  return images.find(image => image?.role === 'result_image') || images.find(Boolean);
}

export function imageDisplayPath(image?: ImageRecord) {
  return image?.preview_path || image?.original_path || image?.thumb_path || '';
}

export function imageThumbnailPath(image?: ImageRecord) {
  return image?.thumb_path || image?.preview_path || '';
}

export function imageHeroPath(image?: ImageRecord) {
  return image?.preview_path || image?.original_path || image?.thumb_path || '';
}

export function imageOriginalPath(image?: ImageRecord) {
  return image?.original_path || image?.preview_path || image?.thumb_path || '';
}

export function downloadFileName(title: string, path?: string | null, position?: number) {
  const extension = path?.split('?')[0]?.split('#')[0]?.split('.').pop() || 'png';
  const safeTitle = title.trim().toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff\u3400-\u4dbf]+/gi, '-').replace(/^-+|-+$/g, '') || 'image';
  const suffix = position ? `-${String(position).padStart(2, '0')}` : '';
  return `${safeTitle}${suffix}.${extension}`;
}

// Stop at the first edge crossed. Clamping each later point independently
// paints a spurious line along the border while the pointer is captured.
export function clipStrokePoint(start: number[], next: number[]): [number, number] {
  const fraction = Math.min(...next.map((value, i) =>
    value < 0 ? -start[i] / (value - start[i]) : value > 1 ? (1 - start[i]) / (value - start[i]) : 1));
  const at = (i: number) => Math.min(1, Math.max(0, start[i] + fraction * (next[i] - start[i])));
  return [at(0), at(1)];
}

type Vertex = [number, number];

// Clip the closed polygon, not individual samples. A trace that passes
// outside two adjacent edges may enclose their entire corner.
export function clipOutline(vertices: Vertex[]): Vertex[] {
  let polygon = vertices;
  for (const [axis, edge] of [[0, 0], [0, 1], [1, 0], [1, 1]] as const) {
    if (!polygon.length) break;
    const inside = (p: Vertex) => edge ? p[axis] <= 1 : p[axis] >= 0;
    const output: Vertex[] = [];
    let previous = polygon[polygon.length - 1];
    for (const current of polygon) {
      if (inside(previous) !== inside(current)) {
        const t = (edge - previous[axis]) / (current[axis] - previous[axis]);
        const other = 1 - axis;
        const value = previous[other] + t * (current[other] - previous[other]);
        output.push(axis === 0 ? [edge, value] : [value, edge]);
      }
      if (inside(current)) output.push(current);
      previous = current;
    }
    polygon = output;
  }
  return polygon;
}
