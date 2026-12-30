/**
 * Tests — checking a query's crops against their manifests and images
 *
 * This suite pins `app/lib/iiif-crops.server.ts`, the crop check
 * for a query's crops, and the manifest and `info.json` reading in
 * `app/lib/iiif.server.ts` it rests on. Every manifest and `info.json`
 * comes from a fixture through the injected fetcher; nothing here
 * reaches the network.
 *
 *   - reading: a version 3 manifest's canvas and its image service, by
 *     the service's `id` and `type` or by version 2's `@id` and
 *     `@type`; a canvas the manifest does not hold; a version 2
 *     manifest; an `info.json` of version 3 and of version 2, with its
 *     level, size and tile grid;
 *   - the check: a crop that passes is stored with the service's level,
 *     the image's size and its tile grid; a manifest and an `info.json`
 *     are fetched once however many crops name them; refused are a crop
 *     whose canvas is not in its manifest, whose service is not the
 *     canvas's, whose version is not the service's, whose region runs
 *     past the image, whose manifest is version 2, whose manifest cannot
 *     be fetched, whose manifest and `info.json` disagree on the
 *     service's version, whose `info.json` names another id (a trailing
 *     slash aside; http and https differ), and whose stored form is out
 *     of shape (too many tile grids or scale factors); a level 0 service
 *     without a tile grid is stored with an empty grid; an `info.json`
 *     with an unsafe integer is not read as one, and a tile whose given
 *     height is not a whole positive number is left out;
 *   - a frame: a box measured on a smaller copy of the image is scaled
 *     to the image's pixels, rounded outward and kept inside the image,
 *     and the scaling is reported; a frame of the image's own size
 *     changes nothing; a box outside its frame and a frame that is not
 *     a scaled copy of the image are refused, scales exactly 1% apart
 *     being taken.
 *
 * The image's size and grid are those of the AHT images on
 * `iiif.zasqua.org`; the identifiers are synthetic.
 *
 * @version v0.12.0
 */
import { describe, it, expect } from "vitest";
import { canvasImageServices, parseImageInfo, presentationVersion } from "../../app/lib/iiif.server";
import { cropCheck, scaleRegion, type FetchJson } from "../../app/lib/iiif-crops.server";
import type { QueryCrop } from "../../app/lib/decisions/queries/schemas";

const MANIFEST = "https://manifests.example.org/iiif/zz-001-d007/manifest.json";
const CANVAS = "https://manifests.example.org/iiif/zz-001-d007/canvas/p147";
const SERVICE = "https://images.example.org/zz-001-d007/img_0147";

const manifestV3 = (service: Record<string, unknown> = { id: SERVICE, type: "ImageService3", profile: "level0" }) => ({
  "@context": "http://iiif.io/api/presentation/3/context.json",
  id: MANIFEST,
  type: "Manifest",
  items: [
    { id: `${CANVAS}-other`, type: "Canvas", items: [] },
    {
      id: CANVAS,
      type: "Canvas",
      width: 3284,
      height: 4079,
      items: [{
        type: "AnnotationPage",
        items: [{ type: "Annotation", motivation: "painting", body: { id: `${SERVICE}/full/max/0/default.jpg`, type: "Image", service: [service] } }],
      }],
    },
  ],
});

const infoV3 = {
  "@context": "http://iiif.io/api/image/3/context.json",
  id: SERVICE,
  type: "ImageService3",
  protocol: "http://iiif.io/api/image",
  profile: "level0",
  width: 3284,
  height: 4079,
  sizes: [{ width: 96, height: 119 }, { width: 200, height: 248 }, { width: 821, height: 1020 }],
  tiles: [{ width: 512, scaleFactors: [1, 2, 4] }],
};

const infoV2 = {
  "@context": "http://iiif.io/api/image/2/context.json",
  "@id": SERVICE,
  protocol: "http://iiif.io/api/image",
  profile: ["http://iiif.io/api/image/2/level0.json", { formats: ["jpg"] }],
  width: 3284,
  height: 4079,
  tiles: [{ width: 256, height: 512, scaleFactors: [1, 2] }],
};

const crop = (over: Partial<QueryCrop> = {}): QueryCrop => ({
  manifestUrl: MANIFEST,
  canvasId: CANVAS,
  imageServiceId: SERVICE,
  serviceVersion: 3,
  region: { x: 120, y: 840, w: 1400, h: 96 },
  label: "img 147, l. 8",
  ...over,
});

function fetcher(docs: Record<string, unknown>): { fetchJson: FetchJson; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    fetchJson: async (url) => {
      calls.push(url);
      if (!(url in docs)) throw new Error(`HTTP 404 from ${url}`);
      return docs[url];
    },
  };
}

const standard = () => fetcher({ [MANIFEST]: manifestV3(), [`${SERVICE}/info.json`]: infoV3 });

describe("reading manifests and info.json", () => {
  it("finds a version 3 canvas's image service by id and type", () => {
    expect(presentationVersion(manifestV3())).toBe(3);
    expect(canvasImageServices(manifestV3(), CANVAS)).toEqual([{ id: SERVICE, version: 3, level: 0 }]);
  });

  it("reads a version 2 service named in a version 3 manifest", () => {
    const m = manifestV3({ "@id": SERVICE, "@type": "ImageService2", profile: "http://iiif.io/api/image/2/level1.json" });
    expect(canvasImageServices(m, CANVAS)).toEqual([{ id: SERVICE, version: 2, level: 1 }]);
  });

  it("gives null for a canvas the manifest does not hold, and knows a version 2 manifest", () => {
    expect(canvasImageServices(manifestV3(), `${CANVAS}-missing`)).toBeNull();
    expect(presentationVersion({ "@context": "http://iiif.io/api/presentation/2/context.json", sequences: [] })).toBe(2);
  });

  it("reads an info.json of version 3 and of version 2", () => {
    expect(parseImageInfo(infoV3)).toEqual({
      id: SERVICE, version: 3, level: 0, width: 3284, height: 4079, tiles: [{ width: 512, height: 512, scaleFactors: [1, 2, 4] }],
    });
    expect(parseImageInfo(infoV2)).toEqual({
      id: SERVICE, version: 2, level: 0, width: 3284, height: 4079, tiles: [{ width: 256, height: 512, scaleFactors: [1, 2] }],
    });
    expect(parseImageInfo({ id: SERVICE, width: "wide" })).toBeNull();
  });
});

describe("the crop check", () => {
  it("stores a crop that passes with the service's level, the image's size and its tile grid", async () => {
    const { fetchJson } = standard();
    const result = await cropCheck(fetchJson)([crop()], "query 1");
    expect(result.problems).toEqual([]);
    expect(result.notes).toEqual([]);
    expect(result.crops).toEqual([{
      ...crop(),
      level: 0,
      imageSize: { width: 3284, height: 4079 },
      tiles: [{ width: 512, height: 512, scaleFactors: [1, 2, 4] }],
    }]);
  });

  it("fetches a manifest and an info.json once however many crops name them", async () => {
    const { fetchJson, calls } = standard();
    const check = cropCheck(fetchJson);
    await check([crop(), crop({ region: { x: 0, y: 0, w: 10, h: 10 } })], "query 1");
    await check([crop()], "query 2");
    expect(calls).toEqual([MANIFEST, `${SERVICE}/info.json`]);
  });

  it("refuses a crop whose canvas is not in its manifest", async () => {
    const { fetchJson } = standard();
    const result = await cropCheck(fetchJson)([crop({ canvasId: `${CANVAS}-missing` })], "query 1");
    expect(result.problems.join(" | ")).toMatch(/canvas .*-missing is not in the manifest/);
  });

  it("refuses a crop whose image service is not the canvas's", async () => {
    const { fetchJson } = standard();
    const result = await cropCheck(fetchJson)([crop({ imageServiceId: `${SERVICE}-other` })], "query 1");
    expect(result.problems.join(" | ")).toMatch(new RegExp(`its image service is ${SERVICE}, not ${SERVICE}-other`));
  });

  it("refuses a crop whose version is not the service's", async () => {
    const { fetchJson } = standard();
    const result = await cropCheck(fetchJson)([crop({ serviceVersion: 2 })], "query 1");
    expect(result.problems.join(" | ")).toMatch(/version 3 image service, not version 2/);
  });

  it("refuses a region that runs past the image", async () => {
    const { fetchJson } = standard();
    const result = await cropCheck(fetchJson)([crop({ region: { x: 3000, y: 4000, w: 300, h: 50 } })], "query 1");
    expect(result.problems.join(" | ")).toMatch(/region 3000,4000,300,50 runs past the image, 3284 by 4079/);
  });

  it("stores a level 0 service that gives no tile grid with an empty grid", async () => {
    const { tiles: _, ...noTiles } = infoV3;
    const { fetchJson } = fetcher({ [MANIFEST]: manifestV3(), [`${SERVICE}/info.json`]: noTiles });
    const result = await cropCheck(fetchJson)([crop()], "query 1");
    expect(result.problems).toEqual([]);
    expect(result.crops[0]).toMatchObject({ level: 0, tiles: [] });
  });

  it("refuses a crop when the manifest and info.json disagree on the service's version", async () => {
    const info = { ...infoV3, type: undefined, "@context": "http://iiif.io/api/image/2/context.json" };
    const { fetchJson } = fetcher({ [MANIFEST]: manifestV3(), [`${SERVICE}/info.json`]: info });
    const result = await cropCheck(fetchJson)([crop()], "query 1");
    expect(result.problems.join(" | ")).toMatch(/the manifest gives a version 3 image service and .*info.json version 2/);
  });

  it("refuses a crop when info.json's id is not the service's, a trailing slash aside", async () => {
    const slash = fetcher({ [MANIFEST]: manifestV3(), [`${SERVICE}/info.json`]: { ...infoV3, id: `${SERVICE}/` } });
    expect((await cropCheck(slash.fetchJson)([crop()], "query 1")).problems).toEqual([]);
    const other = fetcher({ [MANIFEST]: manifestV3(), [`${SERVICE}/info.json`]: { ...infoV3, id: `${SERVICE}-other` } });
    expect((await cropCheck(other.fetchJson)([crop()], "query 1")).problems.join(" | "))
      .toMatch(new RegExp(`info.json gives the id ${SERVICE}-other, not ${SERVICE}`));
    const http = fetcher({ [MANIFEST]: manifestV3(), [`${SERVICE}/info.json`]: { ...infoV3, id: SERVICE.replace("https:", "http:") } });
    expect((await cropCheck(http.fetchJson)([crop()], "query 1")).problems.join(" | ")).toMatch(/info.json gives the id http:/);
    const none = fetcher({ [MANIFEST]: manifestV3(), [`${SERVICE}/info.json`]: { ...infoV3, id: undefined } });
    expect((await cropCheck(none.fetchJson)([crop()], "query 1")).problems.join(" | ")).toMatch(/info.json gives no id/);
  });

  it("refuses a crop whose stored form is out of shape: too many tile grids or scale factors", async () => {
    const grids = { ...infoV3, tiles: Array.from({ length: 21 }, () => ({ width: 512, scaleFactors: [1] })) };
    const many = fetcher({ [MANIFEST]: manifestV3(), [`${SERVICE}/info.json`]: grids });
    expect((await cropCheck(many.fetchJson)([crop()], "query 1")).problems.join(" | ")).toMatch(/stored crop is out of shape: tiles/);
    const factors = { ...infoV3, tiles: [{ width: 512, scaleFactors: Array.from({ length: 21 }, (_, i) => 2 ** i) }] };
    const long = fetcher({ [MANIFEST]: manifestV3(), [`${SERVICE}/info.json`]: factors });
    expect((await cropCheck(long.fetchJson)([crop()], "query 1")).problems.join(" | ")).toMatch(/stored crop is out of shape: tiles/);
  });

  it("reads no info.json with an unsafe integer for a size or tile", () => {
    expect(parseImageInfo({ ...infoV3, width: 2 ** 60 })).toBeNull();
    expect(parseImageInfo({ ...infoV3, tiles: [{ width: 2 ** 60, scaleFactors: [1] }] })?.tiles).toEqual([]);
    expect(parseImageInfo({ ...infoV3, tiles: [{ width: 512, scaleFactors: [1, 2 ** 60] }] })?.tiles).toEqual([
      { width: 512, height: 512, scaleFactors: [1] },
    ]);
  });

  it("leaves out a tile whose given height is not a whole positive number, and reads a missing height as the width", () => {
    expect(parseImageInfo({ ...infoV3, tiles: [{ width: 512, height: 512.5, scaleFactors: [1] }] })?.tiles).toEqual([]);
    expect(parseImageInfo({ ...infoV3, tiles: [{ width: 512, height: 0, scaleFactors: [1] }] })?.tiles).toEqual([]);
    expect(parseImageInfo({ ...infoV3, tiles: [{ width: 512, scaleFactors: [1] }] })?.tiles).toEqual([
      { width: 512, height: 512, scaleFactors: [1] },
    ]);
  });

  it("refuses a version 2 manifest, and a manifest it cannot fetch", async () => {
    const v2 = fetcher({ [MANIFEST]: { "@context": "http://iiif.io/api/presentation/2/context.json", sequences: [] } });
    expect((await cropCheck(v2.fetchJson)([crop()], "query 1")).problems.join(" | ")).toMatch(/version 2 manifest; give its version 3 manifest/);
    const none = fetcher({});
    expect((await cropCheck(none.fetchJson)([crop()], "query 1")).problems.join(" | ")).toMatch(/could not read the manifest .*HTTP 404/);
  });

  it("refuses an info.json it cannot read", async () => {
    const { fetchJson } = fetcher({ [MANIFEST]: manifestV3() });
    const result = await cropCheck(fetchJson)([crop()], "query 1");
    expect(result.problems.join(" | ")).toMatch(/could not read the image's info.json/);
  });
});

describe("a frame", () => {
  it("scales a box measured on a smaller copy to the image's pixels, outward, and reports it", async () => {
    const { fetchJson } = standard();
    const measured = { x: 60, y: 420, w: 700, h: 48 };
    const result = await cropCheck(fetchJson)([crop({ region: measured, frame: { width: 1642, height: 2040 } })], "query 1");
    expect(result.problems).toEqual([]);
    expect(result.crops[0]).toMatchObject({
      region: { x: 120, y: 839, w: 1400, h: 97 },
      frame: { width: 1642, height: 2040 },
      frameRegion: measured,
    });
    expect(result.notes).toEqual([
      "img 147, l. 8: region 60,420,700,48 on a 1642 by 2040 frame scaled to 120,839,1400,97 on the image, 3284 by 4079",
    ]);
  });

  it("keeps a scaled region inside the image", () => {
    expect(scaleRegion({ x: 1600, y: 2000, w: 42, h: 40 }, { width: 1642, height: 2040 }, { width: 3284, height: 4079 }))
      .toEqual({ ok: true, region: { x: 3200, y: 3999, w: 84, h: 80 }, scaled: true });
  });

  it("takes a frame whose two scales are exactly 1% apart, and refuses one further apart", () => {
    // 100 by 100 on a 100 by 99 image: scales 1 and 0.99.
    expect(scaleRegion({ x: 0, y: 0, w: 10, h: 10 }, { width: 100, height: 100 }, { width: 100, height: 99 }))
      .toEqual({ ok: true, region: { x: 0, y: 0, w: 10, h: 10 }, scaled: true });
    expect(scaleRegion({ x: 0, y: 0, w: 10, h: 10 }, { width: 100, height: 100 }, { width: 100, height: 98 }))
      .toMatchObject({ ok: false, problem: expect.stringMatching(/not a scaled copy/) });
  });

  it("changes nothing for a frame of the image's own size", async () => {
    const { fetchJson } = standard();
    const result = await cropCheck(fetchJson)([crop({ frame: { width: 3284, height: 4079 } })], "query 1");
    expect(result.notes).toEqual([]);
    expect(result.crops[0].region).toEqual(crop().region);
    expect(result.crops[0]).not.toHaveProperty("frameRegion");
  });

  it("refuses a box outside its frame, and a frame that is not a scaled copy of the image", async () => {
    const { fetchJson } = standard();
    const outside = await cropCheck(fetchJson)([crop({ region: { x: 1600, y: 0, w: 100, h: 10 }, frame: { width: 1642, height: 2040 } })], "query 1");
    expect(outside.problems.join(" | ")).toMatch(/region 1600,0,100,10 runs past its frame, 1642 by 2040/);
    const skewed = await cropCheck(fetchJson)([crop({ frame: { width: 1642, height: 1642 } })], "query 1");
    expect(skewed.problems.join(" | ")).toMatch(/frame 1642 by 1642 is not a scaled copy of the image, 3284 by 4079/);
  });
});

// @version v0.12.0
