/**
 * Tests — what a page shows of a crop
 *
 * This suite pins `app/lib/iiif-region.ts`, the helper that turns a
 * stored crop into the image requests a page makes. The image is the
 * size of the AHT images on `iiif.zasqua.org` (3284 by 4079 pixels,
 * 512-pixel tiles at scale factors 1, 2 and 4).
 *
 *   - a level 1 or 2 service: one region request, at `max` for version
 *     3 and at `full` for version 2, with the box the page shows it in;
 *   - a level 0 service: the coarsest scale factor whose tiles still
 *     give the display width, the tiles that cover the region in the
 *     grid the service gives, each placed by its offset from the
 *     region's corner, and the clip box; a region crossing tile
 *     boundaries; edge tiles, partial in width and height, at scale
 *     factors 1 and 2; a region too narrow for the display width; a
 *     tile grid of non-square tiles; version 2's `w,` tile size; a
 *     level 0 service without a grid, shown from `full/max`.
 *
 * The identifiers are synthetic.
 *
 * @version v0.10.0
 */
import { describe, it, expect } from "vitest";
import { cropView, type CropImage } from "../../app/lib/iiif-region";

const ID = "https://images.example.org/iiif/zz-0147";

const image = (over: Partial<CropImage> = {}): CropImage => ({
  imageServiceId: ID,
  serviceVersion: 3,
  level: 0,
  imageSize: { width: 3284, height: 4079 },
  tiles: [{ width: 512, height: 512, scaleFactors: [1, 2, 4] }],
  ...over,
});

describe("region requests at level 1 and 2", () => {
  it("asks a version 3 service for the region at max", () => {
    const view = cropView({ ...image({ level: 2 }), region: { x: 120, y: 840, w: 1400, h: 96 } }, 700);
    expect(view).toEqual({
      kind: "region",
      url: `${ID}/120,840,1400,96/max/0/default.jpg`,
      display: { width: 700, height: 48 },
    });
  });

  it("asks a version 2 service for the region at full", () => {
    const view = cropView({ ...image({ level: 1, serviceVersion: 2 }), region: { x: 120, y: 840, w: 1400, h: 96 } }, 700);
    expect(view).toMatchObject({ kind: "region", url: `${ID}/120,840,1400,96/full/0/default.jpg` });
  });
});

describe("tiles at level 0", () => {
  it("takes the coarsest scale factor that still gives the display width, and the tiles across a boundary", () => {
    // At 4 the region is 350 pixels wide, under 600; at 2 it is 700.
    const view = cropView({ ...image(), region: { x: 120, y: 840, w: 1400, h: 96 } }, 600);
    expect(view).toEqual({
      kind: "tiles",
      scaleFactor: 2,
      clip: { width: 700, height: 48 },
      scale: 600 / 700,
      display: { width: 600, height: 48 * (600 / 700) },
      tiles: [
        { url: `${ID}/0,0,1024,1024/512,512/0/default.jpg`, left: -60, top: -420, width: 512, height: 512 },
        { url: `${ID}/1024,0,1024,1024/512,512/0/default.jpg`, left: 452, top: -420, width: 512, height: 512 },
      ],
    });
  });

  it("gives edge tiles as the grid defines them, partial in width and height", () => {
    // 284 pixels wide: under 400 at 2 and 4, so scale factor 1.
    const view = cropView({ ...image(), region: { x: 3000, y: 3500, w: 284, h: 579 } }, 280);
    expect(view.kind).toBe("tiles");
    if (view.kind !== "tiles") return;
    expect(view.scaleFactor).toBe(1);
    expect(view.clip).toEqual({ width: 284, height: 579 });
    expect(view.tiles).toEqual([
      { url: `${ID}/2560,3072,512,512/512,512/0/default.jpg`, left: -440, top: -428, width: 512, height: 512 },
      { url: `${ID}/3072,3072,212,512/212,512/0/default.jpg`, left: 72, top: -428, width: 212, height: 512 },
      { url: `${ID}/2560,3584,512,495/512,495/0/default.jpg`, left: -440, top: 84, width: 512, height: 495 },
      { url: `${ID}/3072,3584,212,495/212,495/0/default.jpg`, left: 72, top: 84, width: 212, height: 495 },
    ]);
  });

  it("scales an edge tile's size up to the whole pixel at a coarser scale factor", () => {
    const view = cropView({ ...image(), region: { x: 3000, y: 0, w: 284, h: 100 } }, 100);
    if (view.kind !== "tiles") throw new Error("expected tiles");
    expect(view.scaleFactor).toBe(2);
    expect(view.tiles.map((t) => t.url)).toEqual([
      `${ID}/2048,0,1024,1024/512,512/0/default.jpg`,
      `${ID}/3072,0,212,1024/106,512/0/default.jpg`,
    ]);
    expect(view.tiles[1]).toMatchObject({ left: 36, top: 0, width: 106, height: 512 });
  });

  it("takes scale factor 1 and scales up when the region is narrower than the display width", () => {
    const view = cropView({ ...image(), region: { x: 600, y: 600, w: 300, h: 50 } }, 600);
    if (view.kind !== "tiles") throw new Error("expected tiles");
    expect(view.scaleFactor).toBe(1);
    expect(view.scale).toBe(2);
    expect(view.display).toEqual({ width: 600, height: 100 });
    expect(view.tiles.map((t) => t.url)).toEqual([`${ID}/512,512,512,512/512,512/0/default.jpg`]);
  });

  it("reads a grid of non-square tiles", () => {
    const view = cropView({ ...image({ tiles: [{ width: 256, height: 512, scaleFactors: [1] }] }), region: { x: 200, y: 500, w: 100, h: 20 } }, 100);
    if (view.kind !== "tiles") throw new Error("expected tiles");
    expect(view.tiles.map((t) => t.url)).toEqual([
      `${ID}/0,0,256,512/256,512/0/default.jpg`,
      `${ID}/256,0,256,512/256,512/0/default.jpg`,
      `${ID}/0,512,256,512/256,512/0/default.jpg`,
      `${ID}/256,512,256,512/256,512/0/default.jpg`,
    ]);
  });

  it("writes a version 2 tile's size as its width alone", () => {
    const view = cropView({ ...image({ serviceVersion: 2 }), region: { x: 10, y: 10, w: 400, h: 40 } }, 400);
    if (view.kind !== "tiles") throw new Error("expected tiles");
    expect(view.tiles.map((t) => t.url)).toEqual([`${ID}/0,0,512,512/512,/0/default.jpg`]);
  });

  it("shows a level 0 service without a grid from its full image", () => {
    const v3 = cropView({ ...image({ tiles: [] }), region: { x: 120, y: 840, w: 1400, h: 96 } }, 700);
    expect(v3).toMatchObject({
      kind: "tiles",
      scaleFactor: 1,
      clip: { width: 1400, height: 96 },
      tiles: [{ url: `${ID}/full/max/0/default.jpg`, left: -120, top: -840, width: 3284, height: 4079 }],
    });
    const v2 = cropView({ ...image({ tiles: [], serviceVersion: 2 }), region: { x: 120, y: 840, w: 1400, h: 96 } }, 700);
    expect(v2).toMatchObject({ tiles: [{ url: `${ID}/full/full/0/default.jpg` }] });
  });

  it("keeps the region inside the image", () => {
    const view = cropView({ ...image(), region: { x: 3200, y: 4000, w: 500, h: 500 } }, 84);
    if (view.kind !== "tiles") throw new Error("expected tiles");
    expect(view.clip).toEqual({ width: 84, height: 79 });
  });
});

// @version v0.10.0
