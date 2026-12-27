import type { GalleryDisplay } from './galleryDisplay';

export interface TilePosition { left: number; top: number; width: number; height: number }
export interface GalleryLayout { positions: TilePosition[]; height: number; captionHeight: number }
export type GalleryGeometry = Omit<GalleryDisplay, 'skin'> & { mobile: boolean; paper: boolean };

/** Coordinates are computed in list order. Tab navigation and pagination always
 * follow the sort order, even when neighboring images have different proportions. */
export function layoutGallery(width: number, proportions: readonly number[], options: GalleryGeometry): GalleryLayout {
  const { mobile, paper, arrangement, captions } = options;
  const compact = options.density === 'compact';
  const imagesOnly = captions === 'images';
  const gap = imagesOnly ? (compact ? (mobile ? 5 : 6) : 10)
    : mobile ? (compact ? 7 : 12) : compact ? 10 : 16;
  const captionHeight = imagesOnly ? 0 : (mobile ? 37 : 42) + (captions === 'details' ? (mobile ? 18 : 20) : 0);
  const verticalGap = imagesOnly ? gap : compact ? 6 : paper && !mobile ? 19 : 10;
  const row = verticalGap + captionHeight;
  const positions: TilePosition[] = [];
  if (!Number.isFinite(width) || width < 1 || !proportions.length) return { positions, height: 0, captionHeight };

  // Bound the frame for very long strips. The image itself is contained.
  const ratios = proportions.map(value => Number.isFinite(value) && value > 0 ? Math.max(.32, Math.min(4, value)) : 1);
  let height = 0;
  if (arrangement !== 'rows') {
    const densePhone = compact && width >= 320 && (imagesOnly || arrangement === 'square');
    const columns = mobile ? (width > 510 ? 3 : 2) + Number(densePhone)
      : Math.max(3, Math.min(8, Math.round(width / (compact ? 213 : 264))));
    const tileWidth = Math.max(1, (width - (columns - 1) * gap) / columns);
    const heights: number[] = Array(columns).fill(0);
    for (const ratio of ratios) {
      const column = heights.indexOf(Math.min(...heights));
      const tileHeight = arrangement === 'square' ? tileWidth : tileWidth / ratio;
      positions.push({ left: column * (tileWidth + gap), top: heights[column], width: tileWidth, height: tileHeight });
      heights[column] += tileHeight + row;
    }
    height = Math.max(...heights);
  } else {
    const target = mobile ? Math.min(268, width * .59) : paper && !compact ? Math.min(401, width / 3)
      : Math.min(compact ? 246 : 319, Math.max(218, width / (compact ? 5.5 : 4.27)));
    for (let start = 0; start < ratios.length;) {
      let sum = ratios[start], count = 1;
      while (start + count < ratios.length) {
        const current = (width - (count - 1) * gap) / sum;
        const next = (width - count * gap) / (sum + ratios[start + count]);
        if (current <= target || (Math.abs(next - target) >= Math.abs(current - target) && current < target * 1.28)) break;
        sum += ratios[start + count];
        count++;
      }
      const fit = (width - (count - 1) * gap) / sum;
      const tileHeight = start + count === ratios.length ? Math.min(fit, target * 1.13) : fit;
      let left = 0;
      for (let i = start; i < start + count; i++) {
        const tileWidth = tileHeight * ratios[i];
        positions.push({ left, top: height, width: tileWidth, height: tileHeight });
        left += tileWidth + gap;
      }
      height += tileHeight + row;
      start += count;
    }
  }
  return { positions, height: height - verticalGap, captionHeight };
}
