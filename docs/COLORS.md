# Display colors

Open **Config → Display** or press `T` while browsing to switch skins. The public demo also has a **Display** shortcut in the toolbar. Paper is the default. Daylight and Darkroom share a layout. Each skin sets the colors for the gallery, editor, work queue and generation controls together.

## Palette

These are the resolved sRGB values in [gallery.css](../frontend/src/gallery.css). Eight-digit hex includes the alpha channel at the end. The small previews in Display use the canvas and text colors of the skin they represent.

| Role | CSS property | Paper | Darkroom | Daylight |
| --- | --- | --- | --- | --- |
| Gallery canvas | `--ground` | `#FEFDFA` | `#000000` | `#F8FAF9` |
| Panel and queue surface | `--paper` | `#FFFFFF` | `#161616` | `#FFFFFF` |
| Raised surface | `--raised` | `#F3F2ED` | `#292929` | `#EDF1EF` |
| Main text | `--text` | `#252621` | `#F3F3F1` | `#17201D` |
| Secondary text and queue status | `--muted` | `#65645E` | `#B7B7B5` | `#5B6863` |
| Divider | `--line` | `#DDDDD6` | `#303030` | `#DFE4E3` |
| Control border | `--control` | `#CBCCC5` | `#4B4B4B` | `#CFD5D4` |
| Image edge | `--photo-edge` | `transparent` | `#FFFFFF1F` | `#0A181417` |
| Selection and focus on plain surfaces | `--brand` | `#305B55` | `#F2F2EF` | `#165E4E` |
| Selected control background | `--tint` | `#E6EFEB` | `#303030` | `#E4F0EB` |
| Primary panel action | `--action` | `#252621` | `#EEEEEB` | `#165E4E` |
| Primary panel action text | `--on-action` | `#FFFFFF` | `#121212` | `#FFFFFF` |
| Floating toolbar | `--dock-bg` | `#FFFFFF` | `#1A1A1A` | `#1C2623` |
| Toolbar text | `--dock-text` | `#252621` | `#F3F3F1` | `#F7FAF8` |
| Toolbar border and divider | `--dock-line` | `#C8CBC5` | `#474747` | `#45524D` |
| Toolbar hover | `--dock-hover` | `#F0F1ED` | `#303030` | `#343F3B` |
| Generate on the toolbar | `--generate-bg` | `#252621` | `#EEEEEB` | `#C8E5DA` |
| Generate label and icon | `--generate-text` | `#FFFFFF` | `#111111` | `#133B30` |
| New result count | `--counter` | `#305B55` | `#BBDFD0` | `#C8E5DA` |
| New result count text | `--counter-text` | `#FFFFFF` | `#132820` | `#133B30` |
| Provider ready | `--ready-ink` | `#146751` | `#92DABB` | `#146751` |
| Error text and icons | `--danger-ink` | `#AF301E` | `#FFA598` | `#AF301E` |
| Error background | `--danger-fill` | `#FFF0EC` | `#3C221F` | `#FFF0EC` |

## Text contrast

Ratios are for the foreground and solid background shown in each row. The Generate button in the floating toolbar has its own colors on Daylight.

| Text and background | Paper | Darkroom | Daylight |
| --- | ---: | ---: | ---: |
| Generate label on the toolbar button | 15.24:1 | 16.24:1 | 9.24:1 |
| Secondary text on the panel surface | 5.94:1 | 9.01:1 | 5.83:1 |
| Main text on the panel surface | 15.24:1 | 16.29:1 | 16.66:1 |
| Failure count on the panel surface | 6.43:1 | 9.55:1 | 6.43:1 |

## Interaction details

- A selected picture has a check mark and a frame using `--brand` and `--paper`. In selection mode keyboard focus draws two additional lines over the picture, white `#FFFFFF` and near-black `#101010`. This keeps the position visible on both light and dark artwork.
- The selection toolbar uses the focused button's own text color for its outline. In the image editor, the focus ring stays on the visible workspace when zoomed. The active note has an extra ring in `--brand` and `--paper`. Keyboard focus on a note uses the same white and near-black pair as the gallery.
- The work queue uses main text for failure titles and secondary text for counts, saved status and guidance. The failure count and icon use the error color. In [studio.css](../frontend/src/studio.css), the selection toolbar uses `#FFB4A9` for Delete on a dark surface and `#AF301E` on Paper.
- The gallery shadow uses `#0A161427` and `#0A161413` on light skins, and `#00000099` on Darkroom.
- The editor shares the gallery palette. Keep `--studio-ink-rgb`, `--studio-surface-rgb` and `--studio-accent-rgb` in sync with `--text`, `--paper` and `--brand` respectively when changing translucent layers.

## Existing browsers

The browser saves the skin, layout, density and captions in `image-prompt-library.gallery-display.v1` as you choose them. Resetting the layout keeps your skin. Older versions stored a separate accent in `image-prompt-library.appearance.v1`. The new interface leaves that key untouched and ignores it. Returning to an older version in the same browser profile at the same site address restores its previous accent. For library rollback, follow the [backup and restore instructions](BACKUP_AND_RESTORE.md#upgrading-to-migration-013).
