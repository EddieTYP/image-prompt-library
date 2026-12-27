export type GallerySkin = 'paper' | 'darkroom' | 'daylight';
export type GalleryTab = 'library' | 'favorites' | 'archived';
export interface GalleryDisplay {
  skin: GallerySkin;
  arrangement: 'rows' | 'waterfall' | 'square';
  density: 'comfortable' | 'compact';
  captions: 'title' | 'details' | 'images';
}

export const DISPLAY_STORAGE_KEY = 'image-prompt-library.gallery-display.v1';
export const DEFAULT_DISPLAY: GalleryDisplay = {
  skin: 'paper', arrangement: 'rows', density: 'comfortable', captions: 'images',
};

export function loadDisplay(): GalleryDisplay {
  try {
    const saved = JSON.parse(window.localStorage.getItem(DISPLAY_STORAGE_KEY) || '{}');
    return {
      skin: saved?.skin === 'darkroom' || saved?.skin === 'daylight' ? saved.skin : 'paper',
      arrangement: saved?.arrangement === 'waterfall' || saved?.arrangement === 'square' ? saved.arrangement : 'rows',
      density: saved?.density === 'compact' ? 'compact' : 'comfortable',
      captions: saved?.captions === 'title' || saved?.captions === 'details' ? saved.captions : 'images',
    };
  } catch {
    return DEFAULT_DISPLAY;
  }
}

export function applyDisplay({ skin, arrangement, density, captions }: GalleryDisplay) {
  const data = document.documentElement.dataset;
  data.skin = skin;
  data.layout = skin === 'paper' ? 'paper' : 'studio';
  data.arrangement = arrangement;
  data.density = density;
  data.captions = captions;
}

// Keep advanced search operators usable without exposing automatic tab filters
// in the text field. An explicit operator always wins for that dimension.
export function galleryScope(query: string, tab: GalleryTab) {
  const archived = /(?:^|[\s,])archived:(true|false)(?=$|[\s,])/i.exec(query);
  const favorite = /(?:^|[\s,])fav(?:orite)?:(true|false)(?=$|[\s,])/i.exec(query);
  const isArchive = archived ? archived[1].toLowerCase() === 'true' : tab === 'archived';
  const isFavorite = favorite ? favorite[1].toLowerCase() === 'true' : tab === 'favorites';
  const active: GalleryTab = isArchive ? 'archived' : isFavorite ? 'favorites' : 'library';
  const visible = query.trim();
  const filter = active === 'archived' && !archived ? 'archived:true'
    : active === 'favorites' && !favorite ? 'fav:true' : '';
  return { active, query: [visible, filter].filter(Boolean).join(' ') };
}

export function withoutTabOperators(raw: string) {
  return raw.replace(/(^|[\s,])(?:archived|fav(?:orite)?):(?:true|false)(?=$|[\s,])/gi, ' ')
    .replace(/^\s*,|,\s*$/g, '').replace(/\s+/g, ' ').trim();
}
