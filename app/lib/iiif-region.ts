/**
 * IIIF regions — what a page shows of a crop
 *
 * This module deals with turning a stored crop of a page image (an
 * IIIF image service and a box on the image, in the image's own pixels)
 * into the image requests a page makes to show it. It is pure: the
 * service's compliance level, the image's size and its tile grid are
 * read from the service's `info.json` when the query is filed and
 * stored with the crop, so no page reads `info.json` itself.
 *
 * IIIF image servers differ in what they answer. A level 1 or 2 server
 * cuts any region on request; a level 0 server (the static tiles on
 * `iiif.zasqua.org`) answers only for the whole image and for the
 * tiles of the grid its `info.json` lists, and refuses every other
 * region or size. `cropView` gives each its view:
 *
 *   - level 1 or 2: one request, `{service}/{x},{y},{w},{h}/{size}/0/default.jpg`,
 *     with `max` as the size for a version 3 service and `full` for
 *     version 2, and the box the page shows it in at the display width;
 *   - level 0: the tiles that cover the region. Among the grid's scale
 *     factors it takes the coarsest (the largest factor, the fewest
 *     pixels) at which the region is still at least the display width
 *     wide, or factor 1 when none is. At factor `s` a tile of the grid
 *     covers `width * s` by `height * s` pixels of the image; a tile at
 *     the right or bottom edge covers only what is left of the image,
 *     and its size is that remainder divided by `s`, rounded up, as the
 *     Image API defines a tile's size. Each tile is given as the server
 *     names it (`{x},{y},{w},{h}/{w'},{h'}/0/default.jpg` for version 3,
 *     `{w'},` alone for version 2, the canonical form of each), with its
 *     place relative to the region's corner, in the pixels of factor
 *     `s`. The page lays the tiles out in the clip box (the region at
 *     factor `s`) and scales the box by `scale` to the display width.
 *     A level 0 service that lists no grid is shown from its whole
 *     image (`full/max`, or `full/full` for version 2) as one tile.
 *
 * A region that runs past the image is cut to the image first; the
 * filing refuses such a region, so this only keeps a page from asking
 * for tiles that do not exist.
 *
 * @version v0.10.0
 */

/** One entry of an `info.json` tile grid; a tile without a height is square. */
export interface TileGrid {
  width: number;
  height: number;
  scaleFactors: number[];
}

/** A box on the image, in the image's pixels, as an IIIF region is. */
export interface Region {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** What a page needs of a crop's image service, as the filing stores it. */
export interface CropImage {
  imageServiceId: string;
  serviceVersion: 2 | 3;
  level: 0 | 1 | 2;
  imageSize: { width: number; height: number };
  tiles: TileGrid[];
}

export interface PlacedTile {
  url: string;
  /** From the region's corner, in the pixels of the chosen scale factor. */
  left: number;
  top: number;
  width: number;
  height: number;
}

export type CropView =
  | { kind: "region"; url: string; display: { width: number; height: number } }
  | {
      kind: "tiles";
      scaleFactor: number;
      /** The region at the chosen scale factor: the box the tiles are clipped to. */
      clip: { width: number; height: number };
      /** Display pixels per pixel of the clip box. */
      scale: number;
      display: { width: number; height: number };
      tiles: PlacedTile[];
    };

const base = (id: string) => id.replace(/\/+$/, "");

/** The region cut to the image. */
function withinImage(r: Region, size: CropImage["imageSize"]): Region {
  const x = Math.min(Math.max(0, r.x), size.width - 1);
  const y = Math.min(Math.max(0, r.y), size.height - 1);
  return { x, y, w: Math.max(1, Math.min(r.w, size.width - x)), h: Math.max(1, Math.min(r.h, size.height - y)) };
}

/** The grid entry and scale factor a level 0 crop is shown at. */
function chooseScale(tiles: TileGrid[], regionWidth: number, displayWidth: number): { grid: TileGrid; s: number } | null {
  let best: { grid: TileGrid; s: number } | null = null;
  let finest: { grid: TileGrid; s: number } | null = null;
  for (const grid of tiles) {
    for (const s of grid.scaleFactors) {
      if (!finest || s < finest.s) finest = { grid, s };
      if (regionWidth / s >= displayWidth && (!best || s > best.s)) best = { grid, s };
    }
  }
  return best ?? finest;
}

/** What a page shows of `crop` at `displayWidth` pixels wide. */
export function cropView(crop: CropImage & { region: Region }, displayWidth: number): CropView {
  const id = base(crop.imageServiceId);
  const r = withinImage(crop.region, crop.imageSize);
  if (crop.level > 0) {
    const size = crop.serviceVersion === 3 ? "max" : "full";
    return {
      kind: "region",
      url: `${id}/${r.x},${r.y},${r.w},${r.h}/${size}/0/default.jpg`,
      display: { width: displayWidth, height: r.h * (displayWidth / r.w) },
    };
  }

  const { width: W, height: H } = crop.imageSize;
  const chosen = chooseScale(crop.tiles, r.w, displayWidth);
  if (!chosen) {
    const scale = displayWidth / r.w;
    return {
      kind: "tiles",
      scaleFactor: 1,
      clip: { width: r.w, height: r.h },
      scale,
      display: { width: displayWidth, height: r.h * scale },
      tiles: [{ url: `${id}/full/${crop.serviceVersion === 3 ? "max" : "full"}/0/default.jpg`, left: -r.x, top: -r.y, width: W, height: H }],
    };
  }

  const { grid, s } = chosen;
  const tw = grid.width * s;
  const th = grid.height * s;
  const tiles: PlacedTile[] = [];
  for (let row = Math.floor(r.y / th); row <= Math.floor((r.y + r.h - 1) / th); row++) {
    for (let col = Math.floor(r.x / tw); col <= Math.floor((r.x + r.w - 1) / tw); col++) {
      const tx = col * tw;
      const ty = row * th;
      const rw = Math.min(tw, W - tx);
      const rh = Math.min(th, H - ty);
      const sw = Math.ceil(rw / s);
      const sh = Math.ceil(rh / s);
      const size = crop.serviceVersion === 3 ? `${sw},${sh}` : `${sw},`;
      tiles.push({ url: `${id}/${tx},${ty},${rw},${rh}/${size}/0/default.jpg`, left: (tx - r.x) / s, top: (ty - r.y) / s, width: sw, height: sh });
    }
  }
  const clip = { width: r.w / s, height: r.h / s };
  const scale = displayWidth / clip.width;
  return { kind: "tiles", scaleFactor: s, clip, scale, display: { width: displayWidth, height: clip.height * scale }, tiles };
}

// @version v0.10.0
